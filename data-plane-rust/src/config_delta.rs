//! A gateway document's digest, checked, and a delta applied to one (incremental-config,
//! `shared/config-delta.ts`).
//!
//! Both work on the document's *text*. The control plane sends canonical JSON — sorted keys, no
//! whitespace, and every nested value exactly `canonicalJson` of itself — so each member, and each
//! element of `routes` and `subscriptions`, arrives as the very bytes the digest was taken over.
//! Joining borrowed slices rebuilds the canonical text without re-serialising a single value, which
//! is what makes the check exact: there is no number formatting or string escaping here that could
//! disagree with JavaScript's.
//!
//! What activates is therefore byte for byte the document the control plane built, or nothing: a
//! delta that does not reproduce its digest is refused, and so is a whole document that does not.

use serde::{
    Deserialize, Deserializer,
    de::{MapAccess, Visitor},
};
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    fmt,
};

/// The members that travel element by element, and the field that names an element.
const KEYED: [(&str, &str); 2] = [("routes", "resourceId"), ("subscriptions", "id")];
/// The members a digest does not cover.
const UNDIGESTED: [&str; 2] = ["digest", "generatedAt"];

/// An object's members in the order the text has them, values unparsed.
struct Members<'a>(Vec<(String, &'a RawValue)>);

impl<'de: 'a, 'a> Deserialize<'de> for Members<'a> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Ordered<'a>(std::marker::PhantomData<&'a ()>);
        impl<'de: 'a, 'a> Visitor<'de> for Ordered<'a> {
            type Value = Members<'a>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a JSON object")
            }
            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
                let mut members = Vec::new();
                while let Some((key, value)) = map.next_entry::<String, &'de RawValue>()? {
                    members.push((key, value));
                }
                Ok(Members(members))
            }
        }
        deserializer.deserialize_map(Ordered(std::marker::PhantomData))
    }
}

/// `canonicalize`'s key order: `Array.prototype.sort` on strings compares UTF-16 code units.
fn sort_members(members: &mut [(String, Cow<'_, str>)]) {
    members.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
}

/// `{"key":value,…}` from members already in canonical order.
fn object(members: &[(String, Cow<'_, str>)]) -> Result<String, String> {
    let mut text = String::with_capacity(
        members
            .iter()
            .map(|(k, v)| k.len() + v.len() + 4)
            .sum::<usize>()
            + 2,
    );
    text.push('{');
    for (index, (key, value)) in members.iter().enumerate() {
        if index > 0 {
            text.push(',');
        }
        text.push_str(&serde_json::to_string(key).map_err(|e| e.to_string())?);
        text.push(':');
        text.push_str(value);
    }
    text.push('}');
    Ok(text)
}

fn digest_of(body: &str) -> String {
    format!("sha256:{:x}", Sha256::digest(body.as_bytes()))
}

fn duplicate_free(members: &[(String, Cow<'_, str>)]) -> Result<(), String> {
    let mut seen = HashSet::new();
    for (key, _) in members {
        if !seen.insert(key.as_str()) {
            return Err(format!("member {key} appears twice"));
        }
    }
    Ok(())
}

/// The digest the document's own members hash to, checked against the one it states.
pub fn verify(text: &str) -> Result<String, String> {
    let Members(members) =
        serde_json::from_str(text).map_err(|e| format!("not a JSON object: {e}"))?;
    let stated = members
        .iter()
        .find(|(key, _)| key == "digest")
        .ok_or("the document states no digest")?;
    let stated: String =
        serde_json::from_str(stated.1.get()).map_err(|_| "the digest is not a string")?;
    let mut body: Vec<(String, Cow<str>)> = members
        .into_iter()
        .filter(|(key, _)| !UNDIGESTED.contains(&key.as_str()))
        .map(|(key, value)| (key, Cow::Borrowed(value.get())))
        .collect();
    duplicate_free(&body)?;
    sort_members(&mut body);
    let computed = digest_of(&object(&body)?);
    if computed != stated {
        return Err(format!(
            "its members hash to {computed}, not the stated {stated}"
        ));
    }
    Ok(stated)
}

#[derive(Deserialize)]
struct Keyed<'a> {
    order: Vec<String>,
    #[serde(default, rename = "reuseOrder")]
    reuse_order: bool,
    #[serde(borrow)]
    upsert: Vec<&'a RawValue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Delta<'a> {
    base: String,
    digest: String,
    #[serde(borrow)]
    generated_at: &'a RawValue,
    #[serde(borrow)]
    set: Members<'a>,
    // Required, as every member is: the TypeScript gateway refuses a delta without it, and the two
    // must refuse the same deltas.
    unset: Vec<String>,
    #[serde(borrow)]
    routes: Keyed<'a>,
    #[serde(borrow)]
    subscriptions: Keyed<'a>,
}

#[derive(Deserialize)]
struct RouteKey<'a> {
    #[serde(rename = "resourceId", borrow)]
    key: Cow<'a, str>,
}

#[derive(Deserialize)]
struct SubscriptionKey<'a> {
    #[serde(rename = "id", borrow)]
    key: Cow<'a, str>,
}

fn element_key(member: &str, element: &RawValue) -> Result<String, String> {
    let text = element.get();
    let key = match member {
        "routes" => serde_json::from_str::<RouteKey>(text).map(|k| k.key.into_owned()),
        _ => serde_json::from_str::<SubscriptionKey>(text).map(|k| k.key.into_owned()),
    };
    key.map_err(|_| format!("an element of {member} has no key"))
}

/// The canonical text of the document `delta` turns `base` (whose digest is `base_digest`) into —
/// or why it does not reproduce `delta.digest`.
pub fn apply(base: &str, base_digest: &str, delta: &RawValue) -> Result<String, String> {
    let delta: Delta =
        serde_json::from_str(delta.get()).map_err(|e| format!("malformed delta: {e}"))?;
    if delta.base != base_digest {
        return Err(format!(
            "it is against {}, not the active {base_digest}",
            delta.base
        ));
    }
    let Members(held) =
        serde_json::from_str(base).map_err(|e| format!("held document unreadable: {e}"))?;
    let reserved =
        |key: &str| UNDIGESTED.contains(&key) || KEYED.iter().any(|(member, _)| *member == key);

    let mut keyed_base: HashMap<&str, &RawValue> = HashMap::new();
    let mut members: Vec<(String, Cow<str>)> = Vec::new();
    for (key, value) in held {
        if let Some((member, _)) = KEYED.iter().find(|(member, _)| *member == key) {
            keyed_base.insert(member, value);
        } else if !UNDIGESTED.contains(&key.as_str()) {
            members.push((key, Cow::Borrowed(value.get())));
        }
    }
    members.retain(|(key, _)| !delta.unset.contains(key));
    for (key, value) in delta.set.0 {
        if reserved(&key) {
            return Err(format!("it sets the reserved member {key}"));
        }
        members.retain(|(existing, _)| *existing != key);
        members.push((key, Cow::Borrowed(value.get())));
    }

    for ((member, _), keyed) in KEYED.iter().zip([&delta.routes, &delta.subscriptions]) {
        if keyed.reuse_order && !keyed.order.is_empty() {
            return Err("ambiguous delta order".into());
        }
        let mut held_order = Vec::new();
        let mut known: HashMap<String, &RawValue> = HashMap::new();
        if let Some(raw) = keyed_base.get(member) {
            let elements: Vec<&RawValue> = serde_json::from_str(raw.get())
                .map_err(|_| format!("held {member} is not an array"))?;
            for element in elements {
                let key = element_key(member, element)?;
                if keyed.reuse_order {
                    held_order.push(key.clone());
                }
                known.insert(key, element);
            }
        }
        for element in &keyed.upsert {
            known.insert(element_key(member, element)?, element);
        }
        let mut seen = HashSet::new();
        let mut text = String::from("[");
        let order = if keyed.reuse_order {
            &held_order
        } else {
            &keyed.order
        };
        for (index, key) in order.iter().enumerate() {
            if !seen.insert(key.as_str()) {
                return Err(format!("it lists {member} {key} twice"));
            }
            let element = known
                .get(key)
                .ok_or_else(|| format!("it names {member} {key}, which neither document holds"))?;
            if index > 0 {
                text.push(',');
            }
            text.push_str(element.get());
        }
        text.push(']');
        members.push(((*member).to_owned(), Cow::Owned(text)));
    }

    duplicate_free(&members)?;
    sort_members(&mut members);
    let computed = digest_of(&object(&members)?);
    if computed != delta.digest {
        return Err(format!("it reproduced {computed}, not {}", delta.digest));
    }
    let digest = serde_json::to_string(&delta.digest).map_err(|e| e.to_string())?;
    members.push(("digest".to_owned(), Cow::Owned(digest)));
    members.push((
        "generatedAt".to_owned(),
        Cow::Borrowed(delta.generated_at.get()),
    ));
    sort_members(&mut members);
    object(&members)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Made by the control plane's own code: `test/incremental-config.test.ts` regenerates it and
    /// fails if a byte differs, so this side is held to what that side actually sends.
    const FIXTURE: &str = include_str!("testdata/config_delta.json");

    #[derive(Deserialize)]
    struct Fixture<'a> {
        base: String,
        #[serde(borrow)]
        delta: &'a RawValue,
        expected: String,
        #[serde(rename = "baseDigest")]
        base_digest: String,
        #[serde(rename = "expectedDigest")]
        expected_digest: String,
    }

    fn fixture() -> Fixture<'static> {
        serde_json::from_str(FIXTURE).unwrap()
    }

    #[test]
    fn a_whole_document_hashes_to_the_digest_it_states() {
        let f = fixture();
        assert_eq!(verify(&f.base).unwrap(), f.base_digest);
        assert_eq!(verify(&f.expected).unwrap(), f.expected_digest);
        let tampered = f.base.replacen("/a", "/z", 1);
        assert!(verify(&tampered).unwrap_err().contains("hash to"));
    }

    #[test]
    fn a_delta_rebuilds_the_document_byte_for_byte() {
        let f = fixture();
        assert_eq!(apply(&f.base, &f.base_digest, f.delta).unwrap(), f.expected);
    }

    #[test]
    fn a_delta_that_does_not_reproduce_its_digest_is_refused() {
        let f = fixture();
        let wrong_base = apply(&f.base, "sha256:other", f.delta).unwrap_err();
        assert!(wrong_base.contains("not the active"));

        let edited = f.delta.get().replacen("\"/b2\"", "\"/b3\"", 1);
        assert_ne!(edited, f.delta.get());
        let edited = RawValue::from_string(edited).unwrap();
        assert!(
            apply(&f.base, &f.base_digest, &edited)
                .unwrap_err()
                .contains("reproduced")
        );

        let unknown = f
            .delta
            .get()
            .replacen("\"order\":[", "\"order\":[\"res_nobody\",", 1);
        let unknown = RawValue::from_string(unknown).unwrap();
        assert!(
            apply(&f.base, &f.base_digest, &unknown)
                .unwrap_err()
                .contains("res_nobody")
        );
    }

    #[test]
    fn a_delta_missing_a_member_or_mistyping_one_is_refused() {
        let f = fixture();
        let whole: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(f.delta.get()).unwrap();
        let mangled: [fn(&mut serde_json::Map<String, serde_json::Value>); 5] = [
            |d| drop(d.remove("routes")),
            |d| drop(d.remove("unset")),
            |d| drop(d.insert("subscriptions".into(), serde_json::Value::Null)),
            |d| drop(d.insert("set".into(), serde_json::json!([]))),
            |d| {
                drop(
                    d["routes"]
                        .as_object_mut()
                        .unwrap()
                        .insert("order".into(), serde_json::json!([1])),
                )
            },
        ];
        for mangle in mangled {
            let mut delta = whole.clone();
            mangle(&mut delta);
            let delta = RawValue::from_string(serde_json::to_string(&delta).unwrap()).unwrap();
            assert!(
                apply(&f.base, &f.base_digest, &delta)
                    .unwrap_err()
                    .contains("malformed delta")
            );
        }
    }
}
