use crate::{Body, full};
use bytes::Bytes;
use hyper::{
    HeaderMap, Method, Request, Response, StatusCode,
    header::{self, HeaderName, HeaderValue},
};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    sync::Mutex,
    time::Duration,
};
use tokio::time::Instant;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireCache {
    ttl_sec: u64,
    #[serde(default)]
    vary: Vec<String>,
    #[serde(default)]
    vary_by_subscription: bool,
    #[serde(default)]
    must_revalidate: bool,
    downstream: Option<String>,
    max_body_bytes: Option<usize>,
}

pub struct CacheRule {
    ttl: Duration,
    pub body_cap: usize,
    control: Option<HeaderValue>,
    vary: Vec<HeaderName>,
    vary_by_subscription: bool,
}

#[derive(Clone, Hash, PartialEq, Eq)]
pub struct CacheKey {
    route: String,
    host: HeaderValue,
    method: Method,
    path: String,
    vary: Vec<Vec<HeaderValue>>,
    subscription: Option<String>,
}

impl CacheRule {
    pub fn compile(value: &Value) -> Result<Self, &'static str> {
        let wire: WireCache =
            serde_json::from_value(value.clone()).map_err(|_| "invalid response cache policy")?;
        let control = match wire.downstream.as_deref() {
            None | Some("none") => None,
            Some(profile @ ("public" | "private")) => {
                let revalidate = if wire.must_revalidate {
                    ", must-revalidate"
                } else {
                    ""
                };
                Some(
                    HeaderValue::from_str(&format!(
                        "{profile}, max-age={}{revalidate}",
                        wire.ttl_sec
                    ))
                    .map_err(|_| "invalid response cache control")?,
                )
            }
            _ => return Err("unsupported response cache profile"),
        };
        Ok(Self {
            ttl: Duration::from_secs(wire.ttl_sec),
            body_cap: wire.max_body_bytes.unwrap_or(1024 * 1024),
            control,
            vary_by_subscription: wire.vary_by_subscription,
            vary: wire
                .vary
                .iter()
                .map(|name| {
                    HeaderName::from_bytes(name.as_bytes())
                        .map_err(|_| "invalid response cache vary header")
                })
                .collect::<Result<_, _>>()?,
        })
    }

    pub fn key(
        &self,
        resource: &str,
        request: &Request<()>,
        subscription: Option<&str>,
        query: Option<&str>,
    ) -> Option<CacheKey> {
        let headers = request.headers();
        if !matches!(*request.method(), Method::GET | Method::HEAD)
            || [
                "authorization",
                "cookie",
                "range",
                "cache-control",
                "pragma",
                "if-match",
                "if-none-match",
                "if-modified-since",
                "if-unmodified-since",
                "if-range",
            ]
            .iter()
            .any(|name| headers.contains_key(*name))
        {
            return None;
        }
        Some(CacheKey {
            route: resource.into(),
            host: headers
                .get(header::HOST)
                .cloned()
                .or_else(|| HeaderValue::from_str(request.uri().authority()?.as_str()).ok())?,
            method: request.method().clone(),
            path: match query {
                Some(query) => format!("{}?{query}", request.uri().path()),
                None => request.uri().path().into(),
            },
            vary: self
                .vary
                .iter()
                .map(|name| headers.get_all(name).iter().cloned().collect())
                .collect(),
            subscription: subscription
                .filter(|_| self.vary_by_subscription)
                .map(str::to_owned),
        })
    }

    pub fn accepts(&self, status: StatusCode, headers: &HeaderMap) -> bool {
        status.is_success()
            && status != StatusCode::PARTIAL_CONTENT
            && !headers.contains_key(header::SET_COOKIE)
            && matches!(
                crate::encoding(headers),
                Some(crate::ContentEncoding::Identity)
            )
            && !crate::matches_media(headers, &["text/event-stream"])
            && headers.get_all(header::CACHE_CONTROL).iter().all(|value| {
                value.to_str().is_ok_and(|value| {
                    !value.split(',').any(|directive| {
                        let name = directive.split('=').next().unwrap_or_default().trim();
                        ["no-store", "no-cache", "private"]
                            .iter()
                            .any(|item| name.eq_ignore_ascii_case(item))
                    })
                })
            })
            && headers.get_all(header::VARY).iter().all(|value| {
                value.to_str().is_ok_and(|value| {
                    value.split(',').all(|name| {
                        self.vary
                            .iter()
                            .any(|allowed| name.trim().eq_ignore_ascii_case(allowed.as_str()))
                    })
                })
            })
    }
}

struct Entry {
    status: StatusCode,
    headers: HeaderMap,
    body: Bytes,
    stored: Instant,
    /// The seconds it was old when it was stored, where the caller is told the origin's own freshness.
    age: u64,
    expires: Instant,
    sequence: u64,
    size: usize,
}

#[derive(Default)]
struct Entries {
    data: HashMap<CacheKey, Entry>,
    recency: BTreeMap<u64, CacheKey>,
    bytes: usize,
    sequence: u64,
}

impl Entries {
    fn remove(&mut self, key: &CacheKey) -> Option<Entry> {
        let entry = self.data.remove(key)?;
        self.recency.remove(&entry.sequence);
        self.bytes -= entry.size;
        Some(entry)
    }

    fn insert(&mut self, key: CacheKey, mut entry: Entry) {
        entry.sequence = self.sequence;
        self.sequence += 1;
        self.bytes += entry.size;
        self.recency.insert(entry.sequence, key.clone());
        self.data.insert(key, entry);
    }
}

pub struct Cache {
    entries: Mutex<Entries>,
    max_entries: usize,
    max_bytes: usize,
}

impl Cache {
    pub fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            entries: Mutex::default(),
            max_entries,
            max_bytes,
        }
    }

    pub fn enabled(&self) -> bool {
        self.max_entries > 0 && self.max_bytes > 0
    }

    /// The occupancy `/healthz` reports under `responseCache`. Hits and misses are not counted
    /// here, so the body omits the `hits` and `misses` counters.
    pub fn stats(&self) -> serde_json::Value {
        let (entries, bytes) = self
            .entries
            .lock()
            .map(|entries| (entries.data.len(), entries.bytes))
            .unwrap_or_default();
        serde_json::json!({
            "entries": entries, "bytes": bytes,
            "maxEntries": self.max_entries, "maxBytes": self.max_bytes,
        })
    }

    pub fn get(&self, key: &CacheKey) -> Option<Response<Body>> {
        let mut entries = self.entries.lock().ok()?;
        let entry = entries.remove(key)?;
        let now = Instant::now();
        if now >= entry.expires {
            return None;
        }
        let mut response = Response::new(full(entry.body.clone()));
        *response.status_mut() = entry.status;
        *response.headers_mut() = entry.headers.clone();
        response.headers_mut().insert(
            header::AGE,
            HeaderValue::from(
                entry
                    .age
                    .saturating_add(now.duration_since(entry.stored).as_secs()),
            ),
        );
        response
            .headers_mut()
            .insert("x-cache", HeaderValue::from_static("hit"));
        entries.insert(key.clone(), entry);
        Some(response)
    }

    pub fn put(
        &self,
        key: CacheKey,
        rule: &CacheRule,
        status: StatusCode,
        headers: &mut HeaderMap,
        body: &Bytes,
    ) {
        // A zero TTL writes an entry that is expired from the moment it is written and still
        // answers `x-cache: miss` (data-plane-gateway spec). Nothing is kept, so nothing can be hit.
        if rule.ttl.is_zero() {
            if let Some(value) = &rule.control {
                headers.insert(header::CACHE_CONTROL, value.clone());
            }
            headers.insert("x-cache", HeaderValue::from_static("miss"));
            return;
        }
        let header_size = headers
            .iter()
            .map(|(key, value)| key.as_str().len() + value.len())
            .sum::<usize>();
        let key_size = key.path.len()
            + key.route.len()
            + key.host.len()
            + key.subscription.as_ref().map_or(0, String::len)
            + key
                .vary
                .iter()
                .flatten()
                .map(HeaderValue::len)
                .sum::<usize>();
        let size = body
            .len()
            .saturating_add(2 * key_size)
            .saturating_add(header_size)
            .saturating_add(256);
        let now = Instant::now();
        let Some(expires) = now.checked_add(rule.ttl) else {
            return;
        };
        let Ok(mut entries) = self.entries.lock() else {
            return;
        };
        if !self.enabled() || size > self.max_bytes {
            return;
        }
        entries.remove(&key);
        while entries.data.len() >= self.max_entries || entries.bytes > self.max_bytes - size {
            let Some((_, oldest)) = entries.recency.first_key_value() else {
                return;
            };
            let oldest = oldest.clone();
            entries.remove(&oldest);
        }
        if let Some(value) = &rule.control {
            headers.insert(header::CACHE_CONTROL, value.clone());
        }
        let mut saved = headers.clone();
        // The origin's max-age counts from when the answer was made, so its Age goes on counting here: one of 55
        // seconds under a max-age of 60 left as 1 (review 2027-01-01). A downstream profile states a max-age of
        // the gateway's own, which counts from now. The policy's TTL decides what is kept in either case.
        let age = saved
            .remove(header::AGE)
            .filter(|_| rule.control.is_none())
            .and_then(|value| value.to_str().ok()?.trim().parse().ok())
            .unwrap_or(0);
        saved.remove("x-cache");
        entries.insert(
            key,
            Entry {
                status,
                headers: saved,
                // A copy of its own: the body the caller is sent carries its share of the blocking body budget,
                // which would stay taken for as long as the entry is kept (soak, 2026-12-27).
                body: Bytes::copy_from_slice(body),
                stored: now,
                age,
                expires,
                sequence: 0,
                size,
            },
        );
        headers.insert("x-cache", HeaderValue::from_static("miss"));
    }
}

#[cfg(test)]
mod age_tests {
    use super::*;
    use serde_json::json;

    /// The Age of a hit one second after an answer with `age` was stored under `rule`.
    async fn age_of_hit(rule: Value, age: &'static str) -> String {
        let rule = CacheRule::compile(&rule).unwrap();
        let cache = Cache::new(8, 1 << 20);
        let request = Request::get("/orders")
            .header("host", "api.test")
            .body(())
            .unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("max-age=60"),
        );
        headers.insert(header::AGE, HeaderValue::from_static(age));
        let key = || rule.key("r", &request, None, None).unwrap();
        cache.put(
            key(),
            &rule,
            StatusCode::OK,
            &mut headers,
            &Bytes::from_static(b"{}"),
        );
        assert_eq!(headers[header::AGE], age);
        tokio::time::advance(Duration::from_secs(1)).await;
        let hit = cache.get(&key()).unwrap();
        hit.headers()[header::AGE].to_str().unwrap().to_owned()
    }

    /// Qualification spec, "A cached answer was already old when it came".
    #[tokio::test(start_paused = true)]
    async fn a_hit_goes_on_from_the_origins_age_unless_the_policy_states_its_own_freshness() {
        assert_eq!(age_of_hit(json!({"ttlSec": 60}), "55").await, "56");
        assert_eq!(
            age_of_hit(json!({"ttlSec": 60, "downstream": "public"}), "55").await,
            "1"
        );
        assert_eq!(age_of_hit(json!({"ttlSec": 60}), "soon").await, "1");
    }
}

#[cfg(test)]
mod event_stream_tests {
    use super::*;
    use hyper::{
        HeaderMap, StatusCode,
        header::{CONTENT_TYPE, HeaderValue},
    };
    use serde_json::json;

    /// Hardening (qualification spec, "Cache bounded REST responses within one snapshot"): an event stream is never
    /// stored, whatever its status; the same answer with a JSON body is.
    #[test]
    fn an_event_stream_is_never_stored() {
        let rule = CacheRule::compile(&json!({"ttlSec": 60})).unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("text/event-stream"));
        assert!(!rule.accepts(StatusCode::OK, &headers));
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        assert!(rule.accepts(StatusCode::OK, &headers));
    }
}
