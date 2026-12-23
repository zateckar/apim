use crate::validation::{Issues, Validation};
use hyper::{HeaderMap, Uri, header::HeaderName};
use serde::Deserialize;
use serde_json::Value;
use std::{borrow::Cow, sync::Arc};

#[derive(Deserialize)]
pub(crate) struct WireParameter {
    name: String,
    #[serde(rename = "in")]
    location: String,
    required: bool,
    #[serde(rename = "ref")]
    schema: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct WireResponseHeader {
    name: String,
    #[serde(default)]
    required: bool,
    #[serde(rename = "ref")]
    schema: Option<String>,
}

enum Location {
    Path(Option<usize>),
    Query(String),
    Header(HeaderName),
}

impl Location {
    fn label(&self) -> &'static str {
        match self {
            Self::Path(_) => "path",
            Self::Query(_) => "query",
            Self::Header(_) => "header",
        }
    }
}

enum Coercion {
    Text,
    Number,
    Boolean,
    Array(Box<Coercion>),
    Null,
}

impl Coercion {
    fn for_schema(schema: &Value) -> Self {
        let wants = |kind: &str| {
            schema["type"]
                .as_array()
                .is_some_and(|types| types.iter().any(|entry| entry.as_str() == Some(kind)))
        };
        if wants("string") {
            Self::Text
        } else if wants("integer") || wants("number") {
            Self::Number
        } else if wants("boolean") {
            Self::Boolean
        } else if wants("array") {
            Self::Array(Box::new(Self::for_schema(&schema["items"])))
        } else if wants("null") {
            Self::Null
        } else {
            Self::Text
        }
    }

    fn convert(&self, raw: &str) -> Value {
        match self {
            Self::Number => parse_number(raw)
                .and_then(serde_json::Number::from_f64)
                .map(Value::Number)
                .unwrap_or_else(|| Value::String(raw.into())),
            Self::Boolean if raw == "true" || raw == "false" => Value::Bool(raw == "true"),
            Self::Array(items) => Value::Array(if raw.is_empty() {
                Vec::new()
            } else {
                raw.split(',').map(|value| items.convert(value)).collect()
            }),
            Self::Null if raw.is_empty() => Value::Null,
            _ => Value::String(raw.into()),
        }
    }

    /// The one list a parameter sent several times makes (`ids=1&ids=2`, OpenAPI's default for a
    /// query array), or `None` when the declared type is not a list and each value stands alone. An
    /// empty occurrence is an item here: the origin is sent it.
    fn list(&self, occurrences: &[&str]) -> Option<Value> {
        let Self::Array(items) = self else {
            return None;
        };
        Some(Value::Array(
            occurrences
                .iter()
                .flat_map(|raw| raw.split(','))
                .map(|value| items.convert(value))
                .collect(),
        ))
    }
}

fn parse_number(raw: &str) -> Option<f64> {
    let raw = raw.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    for (lower, upper, radix) in [("0x", "0X", 16), ("0o", "0O", 8), ("0b", "0B", 2)] {
        if let Some(digits) = raw.strip_prefix(lower).or_else(|| raw.strip_prefix(upper)) {
            if digits.is_empty() {
                return None;
            }
            return digits.chars().try_fold(0.0, |value, digit| {
                Some(value * f64::from(radix) + f64::from(digit.to_digit(radix)?))
            });
        }
    }
    raw.parse().ok()
}

pub(crate) struct Parameter {
    location: Location,
    name: String,
    required: bool,
    schema: Option<(Coercion, Validation)>,
}

impl Parameter {
    fn new(
        location: Location,
        name: &str,
        required: bool,
        schema: Option<&str>,
        defs: &Arc<Value>,
        depth: usize,
        array: usize,
    ) -> Result<Self, &'static str> {
        let schema = schema
            .map(|name| {
                Validation::json(defs, name, depth, array)
                    .map(|validator| (Coercion::for_schema(&defs[name]), validator))
            })
            .transpose()?;
        Ok(Self {
            location,
            name: name.into(),
            required,
            schema,
        })
    }

    fn check(&self, raw: Option<Cow<'_, str>>, optimized: bool) -> bool {
        let Some(raw) = raw else {
            return !self.required;
        };
        self.schema.as_ref().is_none_or(|(coercion, validator)| {
            if optimized
                && matches!(coercion, Coercion::Number)
                && let Some(valid) =
                    validator.check_coerced_number(parse_number(&raw).unwrap_or(f64::NAN))
            {
                return valid;
            }
            accepts(validator, &coercion.convert(&raw), optimized)
        })
    }

    /// The parameter's values beyond the usual one, when the query repeats it. Every occurrence is
    /// forwarded and an origin may read any of them, so a check of the first alone is passed by
    /// adding a second (rust-gateway-qualification, "An operation declares request parameters").
    fn repeated<'a>(&self, query: &'a [(Cow<'_, str>, Cow<'_, str>)]) -> Option<Vec<&'a str>> {
        let Location::Query(name) = &self.location else {
            return None;
        };
        let values = || {
            query
                .iter()
                .filter(|(key, _)| key == name.as_str())
                .map(|(_, value)| value.as_ref())
        };
        values().nth(1).is_some().then(|| values().collect())
    }

    fn check_repeated(&self, occurrences: &[&str], optimized: bool) -> bool {
        if let Some((coercion, validator)) = &self.schema
            && let Some(list) = coercion.list(occurrences)
        {
            return accepts(validator, &list, optimized);
        }
        occurrences
            .iter()
            .all(|raw| self.check(Some(Cow::Borrowed(raw)), optimized))
    }

    fn repeated_issues(&self, occurrences: &[&str], result: &mut Issues) {
        if let Some((coercion, validator)) = &self.schema
            && let Some(list) = coercion.list(occurrences)
        {
            self.value_issues(validator, &list, false, result);
            return;
        }
        for raw in occurrences {
            self.issues(Some(Cow::Borrowed(raw)), false, false, result);
            if result.full(Issues::LIMIT) {
                return;
            }
        }
    }

    // A header that is present but whose value is not visible text is invalid, not absent.
    // Treating it as absent let an optional enum or pattern parameter pass unvalidated.
    fn undecodable(&self, headers: &HeaderMap) -> bool {
        matches!(&self.location, Location::Header(name)
            if headers.contains_key(name) && header_value(headers, name).is_none())
    }

    fn raw<'a>(
        &self,
        headers: &'a HeaderMap,
        query: &'a [(Cow<'_, str>, Cow<'_, str>)],
        path: &'a str,
    ) -> Option<Cow<'a, str>> {
        match &self.location {
            Location::Path(idx) => idx
                .and_then(|idx| segments(path).nth(idx))
                .map(decode_segment),
            Location::Query(name) => query.iter().find_map(|(key, value)| {
                (key == name.as_str()).then(|| Cow::Borrowed(value.as_ref()))
            }),
            Location::Header(name) => header_value(headers, name),
        }
    }

    fn issues(
        &self,
        raw: Option<Cow<'_, str>>,
        undecodable: bool,
        response: bool,
        result: &mut Issues,
    ) {
        let location = self.location.label();
        let path = format!("{location}/{}", self.name);
        let limit = if response { usize::MAX } else { Issues::LIMIT };
        if undecodable {
            result.push(
                &path,
                "encoding",
                format!("header \"{}\" is not valid visible text", self.name),
                limit,
            );
            return;
        }
        let Some(raw) = raw else {
            if self.required {
                let message = if response {
                    format!(
                        "the contract declares response header \"{}\" as required",
                        self.name
                    )
                } else {
                    format!("required {location} parameter \"{}\" is missing", self.name)
                };
                result.push(&path, "required", message, limit);
            }
            return;
        };
        if let Some((coercion, validator)) = &self.schema {
            self.value_issues(validator, &coercion.convert(&raw), response, result);
        }
    }

    fn value_issues(
        &self,
        validator: &Validation,
        value: &Value,
        response: bool,
        result: &mut Issues,
    ) {
        let path = format!("{}/{}", self.location.label(), self.name);
        let limit = if response {
            5
        } else {
            Issues::LIMIT - result.items.len()
        };
        let issues = validator.value_issues(value, limit);
        result
            .items
            .extend(issues.items.into_iter().map(|mut issue| {
                issue.path = if response || issue.path == "/" {
                    path.clone()
                } else {
                    format!("{path}{}", issue.path)
                };
                issue
            }));
    }
}

fn accepts(validator: &Validation, value: &Value, optimized: bool) -> bool {
    serde_json::to_vec(value).is_ok_and(|bytes| validator.check(&bytes, optimized).is_ok())
}

#[derive(Default)]
pub(crate) struct Parameters {
    entries: Vec<Parameter>,
    has_query: bool,
}

impl Parameters {
    pub fn compile(
        parameters: &[WireParameter],
        defs: &Arc<Value>,
        template: &str,
        depth: usize,
        array: usize,
    ) -> Result<Self, &'static str> {
        let mut result = Self::default();
        for wire in parameters {
            let location = match wire.location.as_str() {
                "path" => Location::Path(
                    segments(template)
                        .enumerate()
                        .filter_map(|(idx, part)| {
                            (part
                                .strip_prefix('{')
                                .and_then(|part| part.strip_suffix('}'))
                                == Some(wire.name.as_str()))
                            .then_some(idx)
                        })
                        .last(),
                ),
                "query" => {
                    result.has_query = true;
                    Location::Query(wire.name.clone())
                }
                "header" => Location::Header(
                    HeaderName::from_bytes(wire.name.as_bytes())
                        .map_err(|_| "invalid parameter header")?,
                ),
                // The parameter validator accepts cookie declarations without enforcing them.
                "cookie" => continue,
                _ => return Err("unsupported parameter location"),
            };
            result.entries.push(Parameter::new(
                location,
                &wire.name,
                wire.required,
                wire.schema.as_deref(),
                defs,
                depth,
                array,
            )?);
        }
        Ok(result)
    }

    pub fn response_headers(
        headers: &[WireResponseHeader],
        defs: &Arc<Value>,
        depth: usize,
        array: usize,
    ) -> Result<Self, &'static str> {
        let entries = headers
            .iter()
            .map(|wire| {
                let name = HeaderName::from_bytes(wire.name.as_bytes())
                    .map_err(|_| "invalid response contract header")?;
                Parameter::new(
                    Location::Header(name),
                    &wire.name,
                    wire.required,
                    wire.schema.as_deref(),
                    defs,
                    depth,
                    array,
                )
            })
            .collect::<Result<_, _>>()?;
        Ok(Self {
            entries,
            has_query: false,
        })
    }

    pub fn check(
        &self,
        headers: &HeaderMap,
        uri: &Uri,
        relative_path: &str,
        optimized: bool,
    ) -> bool {
        let query = self.has_query.then(|| {
            form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes()).collect::<Vec<_>>()
        });
        let query = query.as_deref().unwrap_or_default();
        self.entries.iter().all(|parameter| {
            if let Some(occurrences) = parameter.repeated(query) {
                return parameter.check_repeated(&occurrences, optimized);
            }
            !parameter.undecodable(headers)
                && parameter.check(parameter.raw(headers, query, relative_path), optimized)
        })
    }

    pub fn check_response(&self, headers: &HeaderMap, optimized: bool) -> bool {
        self.entries.iter().all(|parameter| {
            let Location::Header(name) = &parameter.location else {
                unreachable!("response headers use header locations")
            };
            !parameter.undecodable(headers)
                && parameter.check(header_value(headers, name), optimized)
        })
    }

    pub fn request_issues(&self, headers: &HeaderMap, uri: &Uri, relative_path: &str) -> Issues {
        let query = self.has_query.then(|| {
            form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes()).collect::<Vec<_>>()
        });
        let query = query.as_deref().unwrap_or_default();
        let mut result = Issues::default();
        for parameter in &self.entries {
            if let Some(occurrences) = parameter.repeated(query) {
                parameter.repeated_issues(&occurrences, &mut result);
            } else {
                parameter.issues(
                    parameter.raw(headers, query, relative_path),
                    parameter.undecodable(headers),
                    false,
                    &mut result,
                );
            }
            if result.full(Issues::LIMIT) {
                break;
            }
        }
        result
    }

    pub fn response_issues(&self, headers: &HeaderMap) -> Issues {
        let mut result = Issues::default();
        for parameter in &self.entries {
            parameter.issues(
                parameter.raw(headers, &[], ""),
                parameter.undecodable(headers),
                true,
                &mut result,
            );
        }
        result
    }
}

pub(crate) fn header_value<'a>(headers: &'a HeaderMap, name: &HeaderName) -> Option<Cow<'a, str>> {
    let mut values = headers.get_all(name).iter();
    let first = values.next()?.to_str().ok()?;
    let Some(second) = values.next() else {
        return Some(Cow::Borrowed(first));
    };
    let mut result = String::from(first);
    for next in std::iter::once(second).chain(values) {
        result.push_str(", ");
        result.push_str(next.to_str().ok()?);
    }
    Some(Cow::Owned(result))
}

pub(crate) fn segments(path: &str) -> impl Iterator<Item = &str> {
    path.split('/').filter(|segment| !segment.is_empty())
}

pub(crate) fn decode_segment(value: &str) -> Cow<'_, str> {
    let bytes = value.as_bytes();
    if !bytes.contains(&b'%')
        || bytes.iter().enumerate().any(|(index, byte)| {
            *byte == b'%'
                && !bytes
                    .get(index + 1..index + 3)
                    .is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
        })
    {
        return Cow::Borrowed(value);
    }
    percent_encoding::percent_decode(bytes)
        .decode_utf8()
        .unwrap_or(Cow::Borrowed(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::header::HeaderValue;

    fn optional_header() -> Parameters {
        Parameters {
            entries: vec![Parameter {
                location: Location::Header(HeaderName::from_static("x-mode")),
                name: "x-mode".into(),
                required: false,
                schema: None,
            }],
            has_query: false,
        }
    }

    #[test]
    fn present_undecodable_header_is_invalid_while_an_absent_optional_one_passes() {
        let params = optional_header();
        let uri: Uri = "/".parse().unwrap();
        let mut headers = HeaderMap::new();
        assert!(params.check(&headers, &uri, "", false));
        assert!(params.request_issues(&headers, &uri, "").items.is_empty());

        headers.insert("x-mode", HeaderValue::from_bytes(b"caf\xe9").unwrap());
        assert!(!params.check(&headers, &uri, "", false));
        assert_eq!(params.request_issues(&headers, &uri, "").items.len(), 1);
        assert_eq!(params.response_issues(&headers).items.len(), 1);
    }

    /// One query parameter `v` with `schema`, checked and explained: the two must agree.
    fn query_passes(schema: Value, query: &str) -> bool {
        let defs = Arc::new(serde_json::json!({ "V": schema }));
        let wire: WireParameter = serde_json::from_value(
            serde_json::json!({"name": "v", "in": "query", "required": true, "ref": "V"}),
        )
        .unwrap();
        let params = Parameters::compile(&[wire], &defs, "/", 32, 1000).unwrap();
        let uri: Uri = format!("/?{query}").parse().unwrap();
        let headers = HeaderMap::new();
        let passed = params.check(&headers, &uri, "", true);
        assert_eq!(passed, params.check(&headers, &uri, "", false), "{query}");
        assert_eq!(
            passed,
            params.request_issues(&headers, &uri, "").items.is_empty(),
            "{query}"
        );
        passed
    }

    #[test]
    fn every_occurrence_of_a_repeated_query_parameter_is_checked() {
        let channel = || serde_json::json!({"type": ["string"], "enum": ["web", "app"]});
        assert!(query_passes(channel(), "v=web"));
        assert!(query_passes(channel(), "v=web&v=app"));
        assert!(!query_passes(channel(), "v=web&v=fax"));
        assert!(!query_passes(channel(), "v=web&x=1&%76=fax"));
        let count = || serde_json::json!({"type": ["integer"], "maximum": 9});
        assert!(query_passes(count(), "v=1&v=9"));
        assert!(!query_passes(count(), "v=1&v=10"));
        assert!(!query_passes(count(), "v=1&v="));
        assert!(!query_passes(count(), "x=1"));
    }

    #[test]
    fn a_repeated_array_parameter_is_one_list() {
        let ids = || {
            serde_json::json!({"type": ["array"], "minItems": 2, "maxItems": 3,
                "items": {"type": ["integer"]}})
        };
        assert!(query_passes(ids(), "v=1,2"));
        assert!(query_passes(ids(), "v=1&v=2"));
        assert!(query_passes(ids(), "v=1,2&v=3"));
        assert!(!query_passes(ids(), "v=1"));
        assert!(!query_passes(ids(), "v=1&v=2&v=3&v=4"));
        assert!(!query_passes(ids(), "v=1&v=2&v=x"));
        assert!(!query_passes(ids(), "v=1&v=2&v="));
    }

    #[test]
    fn a_declared_type_coerces_the_raw_parameter_and_a_string_is_left_alone() {
        let number = Coercion::for_schema(&serde_json::json!({"type": ["integer"]}));
        assert_eq!(number.convert("42").as_f64(), Some(42.0));
        assert_eq!(number.convert("abc"), Value::String("abc".into()));
        let flag = Coercion::for_schema(&serde_json::json!({"type": ["boolean"]}));
        assert_eq!(flag.convert("true"), Value::Bool(true));
        let list = Coercion::for_schema(
            &serde_json::json!({"type": ["array"], "items": {"type": ["integer"]}}),
        );
        let items: Vec<_> = list
            .convert("1,2")
            .as_array()
            .unwrap()
            .iter()
            .map(Value::as_f64)
            .collect();
        assert_eq!(items, vec![Some(1.0), Some(2.0)]);
        let text = Coercion::for_schema(&serde_json::json!({"type": ["string"]}));
        assert_eq!(text.convert("a,b"), Value::String("a,b".into()));
    }
}
