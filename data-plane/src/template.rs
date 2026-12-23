use crate::{
    client_mtls::TemplateCertificate,
    config::{ActiveSubscription, Operation, Route},
};
use hyper::header::{HeaderMap, HeaderName};
use serde_json::Value;
use std::fmt::Write as _;
use std::{borrow::Cow, net::IpAddr};
use time::{OffsetDateTime, macros::format_description};

pub(crate) struct Context<'a> {
    pub route: &'a Route,
    pub environment: &'a str,
    pub subscription: Option<&'a ActiveSubscription>,
    pub operation: Option<(&'a Operation, &'a str)>,
    pub request_id: &'a str,
    pub trace_id: Option<[u8; 32]>,
    pub client_ip: IpAddr,
    pub query: Option<&'a str>,
    /// The caller's headers as they arrived, for `${header.<name>}`. Only a route whose policy names
    /// one takes the copy (`Route::reads_headers`); everywhere else this is `None` and the family
    /// renders empty, which no such route can observe.
    pub headers: Option<&'a HeaderMap>,
    pub claims: Option<&'a Value>,
    pub jwt: bool,
    pub certificate: Option<TemplateCertificate>,
    pub now: OffsetDateTime,
}

impl Context<'_> {
    fn get(&self, name: &str) -> Cow<'_, str> {
        use Cow::{Borrowed, Owned};
        let value = match name {
            "subscription.id" => self.subscription.map(|sub| sub.id.as_str()),
            "subscription.name" => self.subscription.and_then(|sub| sub.subscription_name.as_deref()),
            "application.id" => self.subscription.and_then(|sub| sub.application_id.as_deref()),
            "application.name" => self.subscription.and_then(|sub| sub.application_name.as_deref()),
            "product.id" => self.subscription.map(|sub| sub.product_id.as_str()),
            "product.name" => self.subscription.and_then(|sub| sub.product_name.as_deref()),
            "resource.name" => self.route.log.name.as_deref(),
            "revision.rev" => return Owned(self.route.log.rev.map_or(String::new(), |rev| rev.to_string())),
            "environment" => Some(self.environment),
            "route.basePath" => Some(self.route.base.as_str()),
            "operation.id" => self.operation.map(|(op, _)| op.id.as_str()),
            "operation.method" => self.operation.map(|(op, _)| op.method.as_str()),
            "operation.template" => self.operation.and_then(|(op, _)| op.method_template.split_once(' ').map(|(_, template)| template)),
            "request.id" => Some(self.request_id),
            "trace.id" => Some(self.trace_id.as_ref().and_then(|id| std::str::from_utf8(id).ok()).unwrap_or(self.request_id)),
            "client.ip" => return Owned(self.client_ip.to_string()),
            "jwt.sub" => self.claims.filter(|_| self.jwt).and_then(|claims| claims["sub"].as_str()),
            "cert.subject.cn" => self.certificate.as_ref().map(|cert| cert.cn.as_str()),
            "cert.issuer" => self.certificate.as_ref().map(|cert| cert.issuer.as_str()),
            "cert.thumbprint" => self.certificate.as_ref().map(|cert| cert.thumbprint.as_str()),
            "now.epoch" => return Owned(self.now.unix_timestamp().to_string()),
            "now.iso8601" => return Owned(self.now
                .format(format_description!("[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z")).unwrap_or_default()),
            "now.rfc1123" => return Owned(self.now
                .format(format_description!("[weekday repr:short], [day] [month repr:short] [year] [hour]:[minute]:[second] GMT")).unwrap_or_default()),
            _ => {
                if let Some(name) = name.strip_prefix("path.") {
                    return self.operation.and_then(|(op, path)| op.parameter(path, name)).unwrap_or_default();
                }
                if let Some(name) = name.strip_prefix("query.") {
                    return self.query.and_then(|query| first_query_value(query, name)).unwrap_or_default();
                }
                if let Some(name) = name.strip_prefix("header.") {
                    return self
                        .headers
                        .zip(HeaderName::from_bytes(name.as_bytes()).ok())
                        .and_then(|(headers, name)| crate::parameters::header_value(headers, &name))
                        .unwrap_or_default();
                }
                if let Some(value) = name.strip_prefix("jwt.claim.").and_then(|name| self.claims?.get(name)) {
                    return match value {
                        Value::String(value) => Borrowed(value),
                        Value::Number(_) | Value::Bool(_) => Owned(value.to_string()),
                        _ => Borrowed(""),
                    };
                }
                None
            }
        };
        Borrowed(value.unwrap_or_default())
    }
}

// A repeated query key reads its first occurrence. Request validation and the precondition checks
// hold every occurrence to the same rule, so the one a template reads has passed them.
pub(crate) fn first_query_value<'a>(query: &'a str, name: &str) -> Option<Cow<'a, str>> {
    form_urlencoded::parse(query.as_bytes())
        .find(|(key, _)| key == name)
        .map(|(_, value)| value)
}

pub(crate) fn render<'a>(input: &'a str, context: &Context<'_>) -> Cow<'a, str> {
    let Some((literal, rest)) = input.split_once("${") else {
        return Cow::Borrowed(input);
    };
    let mut rendered = String::with_capacity(input.len());
    rendered.push_str(literal);
    let mut rest = rest;
    loop {
        let Some((variable, tail)) = rest.split_once('}') else {
            rendered.push_str("${");
            rendered.push_str(rest);
            break;
        };
        rendered.push_str(&context.get(variable.trim()));
        let Some((literal, next)) = tail.split_once("${") else {
            rendered.push_str(tail);
            break;
        };
        rendered.push_str(literal);
        rest = next;
    }
    Cow::Owned(rendered)
}

/// Every request header a policy value reads through `${header.<name>}`, lowercased, by walking every
/// string in it the way `render` finds a placeholder. Read once at activation: it decides whether
/// the route copies the caller's headers at all, and which names the route refuses to read.
pub(crate) fn referenced_headers(value: &Value, found: &mut Vec<String>) {
    match value {
        Value::String(raw) => {
            let mut rest = raw.as_str();
            while let Some((_, tail)) = rest.split_once("${") {
                let Some((variable, next)) = tail.split_once('}') else {
                    break;
                };
                if let Some(name) = variable.trim().strip_prefix("header.")
                    && !name.is_empty()
                {
                    found.push(name.to_ascii_lowercase());
                }
                rest = next;
            }
        }
        Value::Array(values) => values
            .iter()
            .for_each(|value| referenced_headers(value, found)),
        Value::Object(values) => values
            .values()
            .for_each(|value| referenced_headers(value, found)),
        _ => {}
    }
}

pub(crate) fn render_json(value: &Value, context: &Context<'_>) -> Value {
    match value {
        Value::String(raw) => Value::String(render(raw, context).into_owned()),
        Value::Array(values) => Value::Array(
            values
                .iter()
                .map(|value| render_json(value, context))
                .collect(),
        ),
        Value::Object(values) => Value::Object(
            values
                .iter()
                .map(|(key, value)| {
                    (
                        render(key, context).into_owned(),
                        render_json(value, context),
                    )
                })
                .collect(),
        ),
        _ => value.clone(),
    }
}

fn path_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

fn rewrite_path<'a, 'p>(
    input: &'a str,
    parameter: impl Fn(&str) -> Option<Cow<'p, str>>,
) -> Cow<'a, str> {
    if !input.contains('{') {
        return Cow::Borrowed(input);
    }
    let mut rendered = String::new();
    let mut rest = input;
    while let Some((before, after)) = rest.split_once('{') {
        rendered.push_str(before);
        if let Some((name, tail)) = after.split_once('}')
            && path_name(name)
        {
            for byte in parameter(name).unwrap_or_default().bytes() {
                if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
                    rendered.push(char::from(byte));
                } else {
                    write!(rendered, "%{byte:02X}").expect("writing to String is infallible");
                }
            }
            rest = tail;
        } else {
            rendered.push('{');
            rest = after;
        }
    }
    rendered.push_str(rest);
    Cow::Owned(rendered)
}

pub(crate) fn validate_path(path: &str) -> Result<(), &'static str> {
    let literal = rewrite_path(path, |_| Some(Cow::Borrowed("parameter")));
    if !literal.starts_with('/')
        || literal.starts_with("//")
        || literal.contains(['{', '}', '?', '#', '\\'])
        || literal.split('/').any(|part| matches!(part, "." | ".."))
        || literal.parse::<hyper::http::uri::PathAndQuery>().is_err()
    {
        return Err("unsupported rewrite path");
    }
    Ok(())
}

pub(crate) fn render_path<'a>(input: &'a str, path: &str, operation: &Operation) -> Cow<'a, str> {
    rewrite_path(input, |name| operation.parameter(path, name))
}

#[cfg(test)]
mod tests {
    use super::first_query_value;

    #[test]
    fn a_repeated_query_key_reads_its_first_occurrence() {
        assert_eq!(first_query_value("a=1&a=2", "a").as_deref(), Some("1"));
        assert_eq!(first_query_value("b=0&a=1&a=2", "a").as_deref(), Some("1"));
        assert_eq!(first_query_value("b=0", "a"), None);
    }
}
