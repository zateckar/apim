//! `transform.reshape`: a declarative edit of a JSON response body (api-policy-controls, "Reshape a
//! JSON response"). It replaces the predecessor's `set-body` expressions that picked one element out
//! of an envelope, stamped constants into it, shortened a field and renamed another — the whole of what
//! the migrated estate did with response code — without a language: every edit names a JSON Pointer
//! (RFC 6901) and a value, and they run in one fixed order.
//!
//! The order is `select`, `remove`, `rename`, `set`, `truncate`, and every pointer after `select`
//! is relative to what `select` chose. An edit whose target is absent changes nothing; a body that is
//! not JSON, or whose `select` names nothing, is sent as it was read, as a SOAP body the transform
//! cannot read is (rust-gateway-qualification, "A body the transform cannot read").

use hyper::StatusCode;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

/// At most this many edits in one unit, as shared/policy.ts bounds them.
pub const MAX_EDITS: usize = 64;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireReshape {
    #[serde(default)]
    on_status: Vec<u16>,
    select: Option<String>,
    #[serde(default)]
    remove: Vec<String>,
    #[serde(default)]
    rename: BTreeMap<String, String>,
    #[serde(default)]
    set: BTreeMap<String, Value>,
    #[serde(default)]
    truncate: BTreeMap<String, usize>,
}

pub struct Reshape {
    /// Empty means every 2xx: an error body is the backend's account of a failure, not the contract.
    on_status: Vec<u16>,
    select: Option<String>,
    remove: Vec<String>,
    rename: Vec<(String, String)>,
    set: Vec<(String, Value)>,
    truncate: Vec<(String, usize)>,
}

fn pointer(raw: &str) -> Result<(), &'static str> {
    if raw.is_empty() || raw.starts_with('/') {
        Ok(())
    } else {
        Err("invalid JSON reshape pointer")
    }
}

/// A pointer naming a member: not the root, which has no parent to hold it.
fn member_pointer(raw: &str) -> Result<(), &'static str> {
    pointer(raw)?;
    if raw.is_empty() {
        return Err("invalid JSON reshape pointer");
    }
    Ok(())
}

/// `/a/b~1c` → (`/a`, `b/c`): the parent's pointer and the last token, unescaped.
fn split(raw: &str) -> (&str, String) {
    let (parent, last) = raw.rsplit_once('/').unwrap_or(("", raw));
    (parent, last.replace("~1", "/").replace("~0", "~"))
}

impl Reshape {
    pub fn compile(raw: &Value) -> Result<Self, &'static str> {
        let wire: WireReshape =
            serde_json::from_value(raw.clone()).map_err(|_| "unsupported JSON reshape")?;
        if wire
            .on_status
            .iter()
            .any(|status| !(100..=599).contains(status))
        {
            return Err("invalid JSON reshape status");
        }
        if let Some(select) = &wire.select {
            pointer(select)?;
        }
        for target in wire
            .remove
            .iter()
            .chain(wire.rename.keys())
            .chain(wire.set.keys())
            .chain(wire.truncate.keys())
        {
            member_pointer(target)?;
        }
        if wire.rename.values().any(String::is_empty) {
            return Err("invalid JSON reshape name");
        }
        let edits = wire.remove.len() + wire.rename.len() + wire.set.len() + wire.truncate.len();
        if edits > MAX_EDITS {
            return Err("too many JSON reshape edits");
        }
        if edits == 0 && wire.select.is_none() {
            return Err("empty JSON reshape");
        }
        Ok(Self {
            on_status: wire.on_status,
            select: wire.select,
            remove: wire.remove,
            rename: wire.rename.into_iter().collect(),
            set: wire.set.into_iter().collect(),
            truncate: wire.truncate.into_iter().collect(),
        })
    }

    pub fn applies(&self, status: StatusCode) -> bool {
        if self.on_status.is_empty() {
            status.is_success()
        } else {
            self.on_status.contains(&status.as_u16())
        }
    }

    /// The reshaped body, or `None` when `select` names nothing and the body must go as it was.
    pub fn apply(&self, value: Value) -> Option<Value> {
        let mut value = match &self.select {
            None => value,
            Some(select) => {
                let mut value = value;
                value.pointer_mut(select)?.take()
            }
        };
        for target in &self.remove {
            let (parent, last) = split(target);
            match value.pointer_mut(parent) {
                Some(Value::Object(object)) => {
                    object.remove(&last);
                }
                Some(Value::Array(array)) => {
                    if let Ok(index) = last.parse::<usize>()
                        && index < array.len()
                    {
                        array.remove(index);
                    }
                }
                _ => {}
            }
        }
        for (target, name) in &self.rename {
            let (parent, last) = split(target);
            if let Some(Value::Object(object)) = value.pointer_mut(parent)
                && let Some(moved) = object.remove(&last)
            {
                object.insert(name.clone(), moved);
            }
        }
        for (target, replacement) in &self.set {
            let (parent, last) = split(target);
            match value.pointer_mut(parent) {
                Some(Value::Object(object)) => {
                    object.insert(last, replacement.clone());
                }
                Some(Value::Array(array)) => {
                    if let Some(slot) = last.parse::<usize>().ok().and_then(|i| array.get_mut(i)) {
                        *slot = replacement.clone();
                    }
                }
                _ => {}
            }
        }
        for (target, limit) in &self.truncate {
            if let Some(Value::String(text)) = value.pointer_mut(target)
                && let Some((cut, _)) = text.char_indices().nth(*limit)
            {
                text.truncate(cut);
            }
        }
        Some(value)
    }
}

/// An object from its members, for the tests' brevity.
#[cfg(test)]
fn object(pairs: &[(&str, Value)]) -> Value {
    Value::Object(
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), v.clone()))
            .collect::<serde_json::Map<_, _>>(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn reshape(raw: Value) -> Reshape {
        Reshape::compile(&raw).unwrap()
    }

    /// The migrated vehicle lookup (`set-body` over `Body.As<JObject>()["data"][0]`), as units.
    #[test]
    fn the_vehicle_lookup_is_selected_stamped_shortened_and_renamed() {
        let rule = reshape(json!({
            "select": "/data/0",
            "set": {"/brandId": "C", "/brandName": "SKODA"},
            "truncate": {"/country": 2},
            "rename": {"/motorNumber": "motorNr"}
        }));
        let body = json!({"data": [{"vin": "TMB1", "country": "CZE", "motorNumber": "M-1"}, {"vin": "x"}]});
        assert_eq!(
            rule.apply(body),
            Some(object(&[
                ("vin", json!("TMB1")),
                ("country", json!("CZ")),
                ("motorNr", json!("M-1")),
                ("brandId", json!("C")),
                ("brandName", json!("SKODA")),
            ]))
        );
    }

    #[test]
    fn an_absent_target_changes_nothing_and_an_absent_selection_refuses() {
        let rule = reshape(
            json!({"remove": ["/missing/deep"], "truncate": {"/n": 1}, "rename": {"/gone": "x"}}),
        );
        assert_eq!(rule.apply(json!({"n": 5})), Some(json!({"n": 5})));
        let select = reshape(json!({"select": "/data/3"}));
        assert_eq!(select.apply(json!({"data": []})), None);
    }

    #[test]
    fn truncation_counts_characters_not_bytes() {
        let rule = reshape(json!({"truncate": {"/name": 3}}));
        assert_eq!(
            rule.apply(json!({"name": "Škoda"})),
            Some(json!({"name": "Ško"}))
        );
    }

    #[test]
    fn an_escaped_token_names_a_member_with_a_slash() {
        let rule = reshape(json!({"remove": ["/a~1b"]}));
        assert_eq!(rule.apply(json!({"a/b": 1, "a": 2})), Some(json!({"a": 2})));
    }

    #[test]
    fn statuses_default_to_success_and_bad_units_are_refused() {
        assert!(reshape(json!({"select": ""})).applies(StatusCode::CREATED));
        assert!(!reshape(json!({"select": ""})).applies(StatusCode::NOT_FOUND));
        assert!(reshape(json!({"select": "", "onStatus": [404]})).applies(StatusCode::NOT_FOUND));
        for bad in [
            json!({}),
            json!({"select": "data"}),
            json!({"set": {"": 1}}),
            json!({"rename": {"/a": ""}}),
            json!({"select": "", "onStatus": [99]}),
            json!({"select": "", "other": true}),
        ] {
            assert!(Reshape::compile(&bad).is_err(), "{bad}");
        }
    }
}
