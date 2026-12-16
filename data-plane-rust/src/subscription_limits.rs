use crate::config::ActiveSubscription;
use hyper::{HeaderMap, StatusCode, header::HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Mutex};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const QUOTA_CAP: usize = 200_000;
const REPORT_BATCH: usize = 1000;

/// A subscriber limit's refusal: the status, the sentence written as `detail`, and the fields added
/// to the body (`limit`, `periodSec`, `resetSec`, `scope`), which the caller puts beside the five.
#[derive(Debug)]
pub struct Refusal {
    pub status: StatusCode,
    pub detail: String,
    pub extra: Value,
}

impl Refusal {
    fn plain(status: StatusCode, detail: &str) -> Self {
        Self {
            status,
            detail: detail.to_owned(),
            extra: Value::Null,
        }
    }
}

#[derive(Clone, Copy, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Scope {
    Route,
    Product,
    Operation,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Limit {
    calls: u64,
    period_sec: u64,
    per: String,
    by: String,
    scope: Scope,
    #[serde(default)]
    emit_headers: bool,
}

impl Limit {
    pub fn compile(value: &Value, quota: bool) -> Result<Self, &'static str> {
        let rule: Self =
            serde_json::from_value(value.clone()).map_err(|_| "invalid subscriber limit")?;
        let (per, min, max) = if quota {
            ("fleet", 60, 366 * 86_400)
        } else {
            ("instance", 1, 86_400)
        };
        if rule.calls == 0
            || rule.per != per
            || rule.by != "subscription"
            || rule.scope == Scope::Operation
            || !(min..=max).contains(&rule.period_sec)
        {
            return Err("unsupported subscriber limit");
        }
        Ok(rule)
    }
}

#[derive(Default)]
pub struct Limits {
    pub rate: Option<Limit>,
    pub quota: Option<Limit>,
}

#[derive(Clone, Eq, Hash, PartialEq)]
struct Key {
    subscription: String,
    scope: Scope,
    id: String,
}

struct RateWindow {
    start: i64,
    period: i64,
    used: u64,
}

#[derive(Clone, Eq, Hash, PartialEq)]
struct QuotaKey {
    key: Key,
    start: i64,
    period: i64,
}

#[derive(Default)]
struct QuotaWindow {
    local: u64,
    fleet: u64,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WireQuota {
    subscription_id: String,
    scope_kind: Scope,
    scope_id: String,
    period_sec: i64,
    window_start: String,
    count: u64,
}

#[derive(Default)]
pub struct Counters {
    pub incomplete: std::sync::atomic::AtomicBool,
    rate: Mutex<HashMap<Key, RateWindow>>,
    quota: Mutex<HashMap<QuotaKey, QuotaWindow>>,
}

impl Counters {
    /// The number of quota windows held, reported on `/healthz` as `quotaKeys`.
    pub fn quota_keys(&self) -> usize {
        self.quota.lock().map_or(0, |quota| quota.len())
    }

    pub fn check(
        &self,
        limits: &Limits,
        subscription: &ActiveSubscription,
        route: &str,
        operation: Option<&str>,
        headers: &mut HeaderMap,
    ) -> Result<(), Refusal> {
        if limits.rate.is_none() && limits.quota.is_none() {
            return Ok(());
        }
        if subscription.id.is_empty() || route.is_empty() {
            return Err(Refusal::plain(
                StatusCode::SERVICE_UNAVAILABLE,
                "Subscriber limit identity is unavailable",
            ));
        }
        let now = OffsetDateTime::now_utc().unix_timestamp();
        let key = |limit: &Limit| {
            let (scope, id) = match operation {
                Some(operation) => (Scope::Operation, format!("{route}:{operation}")),
                None if limit.scope == Scope::Product => {
                    (Scope::Product, subscription.product_id.clone())
                }
                None => (Scope::Route, route.to_owned()),
            };
            Key {
                subscription: subscription.id.clone(),
                scope,
                id,
            }
        };
        if let Some(rate) = &limits.rate {
            let period = rate.period_sec as i64;
            let start = now.div_euclid(period) * period;
            let used = {
                let mut rates = self.rate.lock().unwrap();
                let counter = rates.entry(key(rate)).or_insert(RateWindow {
                    start,
                    period,
                    used: 0,
                });
                if counter.start != start {
                    *counter = RateWindow {
                        start,
                        period,
                        used: 0,
                    };
                }
                counter.used = counter.used.saturating_add(1);
                counter.used
            };
            if rate.emit_headers && operation.is_none() {
                headers.insert("x-ratelimit-limit", HeaderValue::from(rate.calls));
                headers.insert(
                    "x-ratelimit-remaining",
                    HeaderValue::from(rate.calls.saturating_sub(used)),
                );
                headers.insert("x-ratelimit-reset", HeaderValue::from(start + period));
            }
            if used > rate.calls {
                headers.insert("retry-after", HeaderValue::from(start + period - now));
                // The sentence and fields for the same refusal.
                let refusal = if operation.is_some() {
                    Refusal {
                        status: StatusCode::TOO_MANY_REQUESTS,
                        detail: format!(
                            "rate limit of {} calls per {}s exceeded for this operation",
                            rate.calls, rate.period_sec
                        ),
                        extra: json!({"limit": rate.calls, "scope": "operation"}),
                    }
                } else {
                    Refusal {
                        status: StatusCode::TOO_MANY_REQUESTS,
                        detail: format!(
                            "rate limit of {} calls per {}s exceeded for this subscription",
                            rate.calls, rate.period_sec
                        ),
                        extra: json!({"limit": rate.calls, "periodSec": rate.period_sec}),
                    }
                };
                return Err(refusal);
            }
        }
        if let Some(quota) = &limits.quota {
            if self.incomplete.load(std::sync::atomic::Ordering::Acquire) {
                return Err(Refusal::plain(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Fleet quota information is incomplete",
                ));
            }
            let period = quota.period_sec as i64;
            let start = now.div_euclid(period) * period;
            let mut windows = self.quota.lock().unwrap();
            let Some(counter) = quota_window(
                &mut windows,
                QuotaKey {
                    key: key(quota),
                    start,
                    period,
                },
                now,
            ) else {
                return Err(Refusal::plain(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Subscriber quota state is at capacity",
                ));
            };
            let allowed = counter.fleet.saturating_add(counter.local) < quota.calls;
            counter.local += u64::from(allowed);
            let remaining = quota
                .calls
                .saturating_sub(counter.fleet.saturating_add(counter.local));
            drop(windows);
            if quota.emit_headers && operation.is_none() {
                headers.insert("x-quota-limit", HeaderValue::from(quota.calls));
                headers.insert("x-quota-remaining", HeaderValue::from(remaining));
                headers.insert("x-quota-reset", HeaderValue::from(start + period - now));
            }
            if !allowed {
                let reset = start + period - now;
                let refusal = if operation.is_some() {
                    Refusal {
                        status: StatusCode::FORBIDDEN,
                        detail: "the fleet quota for this operation is exhausted".into(),
                        extra: json!({"limit": quota.calls, "resetSec": reset}),
                    }
                } else {
                    Refusal {
                        status: StatusCode::FORBIDDEN,
                        detail: format!(
                            "the fleet quota of {} calls per {}s is exhausted for this subscription",
                            quota.calls, quota.period_sec
                        ),
                        extra: json!({"limit": quota.calls, "periodSec": quota.period_sec, "resetSec": reset}),
                    }
                };
                return Err(refusal);
            }
        }
        Ok(())
    }

    pub fn take_deltas(&self) -> Vec<WireQuota> {
        let now = OffsetDateTime::now_utc().unix_timestamp();
        self.rate
            .lock()
            .unwrap()
            .retain(|_, value| value.start + value.period + 3_600 >= now);
        let mut windows = self.quota.lock().unwrap();
        // A window with unreported admissions is kept even after it expires, so a poll that
        // could not be sent for a while still carries its count.
        windows.retain(|key, value| value.local > 0 || key.start + key.period + 60 >= now);
        windows
            .iter_mut()
            .filter(|(_, counter)| counter.local > 0)
            .filter_map(|(key, counter)| {
                let iso = OffsetDateTime::from_unix_timestamp(key.start)
                    .ok()?
                    .format(&Rfc3339)
                    .ok()?;
                // Move spent calls into the lower bound while holding the admission lock.
                // Retries reuse this report. A reply takes max(floor, aggregate), so neither
                // losing the answer nor receiving it can spend these calls twice.
                let count = std::mem::take(&mut counter.local);
                counter.fleet = counter.fleet.saturating_add(count);
                Some(WireQuota {
                    subscription_id: key.key.subscription.clone(),
                    scope_kind: key.key.scope,
                    scope_id: key.key.id.clone(),
                    period_sec: key.period,
                    window_start: format!("{}.000Z", iso.strip_suffix('Z')?),
                    count,
                })
            })
            .collect()
    }

    pub fn apply_aggregates(&self, reported: Vec<WireQuota>) -> bool {
        let complete = reported.len() <= QUOTA_CAP;
        let now = OffsetDateTime::now_utc().unix_timestamp();
        // Parse away from the admission lock. A malformed entry can never certify a
        // reusable snapshot, even if every other entry fits.
        let mut parsed = Vec::with_capacity(reported.len().min(QUOTA_CAP));
        for wire in reported.into_iter().take(QUOTA_CAP) {
            if !(60..=366 * 86_400).contains(&wire.period_sec)
                || wire.subscription_id.is_empty()
                || wire.scope_id.is_empty()
            {
                return false;
            }
            let Ok(start) = OffsetDateTime::parse(&wire.window_start, &Rfc3339) else {
                return false;
            };
            if start.nanosecond() != 0 || start.unix_timestamp().rem_euclid(wire.period_sec) != 0 {
                return false;
            }
            let start = start.unix_timestamp();
            // A window that starts after this gateway's clock is kept: the control plane's clock may be
            // ahead at a window boundary, and the count is stored at once.
            if start + wire.period_sec <= now || wire.count == 0 {
                continue;
            }
            let key = Key {
                subscription: wire.subscription_id,
                scope: wire.scope_kind,
                id: wire.scope_id,
            };
            parsed.push((
                QuotaKey {
                    key,
                    start,
                    period: wire.period_sec,
                },
                wire.count,
            ));
        }
        let mut windows = self.quota.lock().unwrap();
        for (key, count) in parsed {
            let Some(counter) = quota_window(&mut windows, key, now) else {
                // No safe eviction. Avoid repeating a full scan for every remaining key.
                return false;
            };
            // Never lowered within the window (review 2026-12-11 §Q2). The fleet count only grows while
            // its window is open, so a lower figure is a stale or mis-summed reply, and taking it would
            // hand back admissions this window has already spent. `RustQuota.lean`, `aggregate_never_lowers`.
            counter.fleet = counter.fleet.max(count);
        }
        complete
    }
}

/// The quota reports this gateway has sent and the control plane has not yet acknowledged
/// (review 2026-12-11 §Q3, `formal/Formal/RustQuota.lean`).
///
/// A report is numbered, and the control plane counts each `(run, sequence)` once and acknowledges
/// it on every answer. So a poll whose answer was lost, or refused after the control plane had
/// already counted the report, is sent again unchanged under the same sequence. The counts are not
/// put back into the counters, which is what the earlier restore did: the control plane may already
/// have counted them, and a count taken twice is a consumer refused with a 403 for spending nothing.
///
/// One report is outstanding at a time. Admissions made meanwhile stay in the counters and go out
/// in the next report, under the next sequence, so a retransmission never grows.
#[derive(Default)]
pub struct QuotaReports {
    backlog: std::collections::VecDeque<WireQuota>,
    sequence: u64,
    unacknowledged: Option<(u64, Vec<WireQuota>)>,
}

impl QuotaReports {
    /// The report this poll carries: the outstanding one, unchanged, or a new one that takes what the
    /// counters hold. `None` when there is nothing to report.
    pub fn outgoing(&mut self, counters: &Counters) -> Option<(u64, &[WireQuota])> {
        if self.unacknowledged.is_none() {
            // Drain the previous collection first. Iterating the same hot prefix each time
            // would starve less busy subscriptions behind the first batch.
            if self.backlog.is_empty() {
                self.backlog = counters.take_deltas().into();
            }
            let mut deltas = Vec::new();
            let mut bytes = 0;
            while let Some(next) = self.backlog.front() {
                let size = serde_json::to_vec(next).expect("quota sample").len() + 1;
                if !deltas.is_empty() && (bytes + size > 256 * 1024 || deltas.len() == REPORT_BATCH)
                {
                    break;
                }
                bytes += size;
                deltas.push(self.backlog.pop_front().unwrap());
            }
            if deltas.is_empty() {
                return None;
            }
            self.sequence += 1;
            self.unacknowledged = Some((self.sequence, deltas));
        }
        self.unacknowledged
            .as_ref()
            .map(|(seq, deltas)| (*seq, deltas.as_slice()))
    }

    /// The control plane's answer to the report sent as `sent`. `ack` is the sequence it applied
    /// (`quotaAck`). An answer without one comes from a control plane that predates sequences, which
    /// counts every report it receives, so the report is done either way.
    pub fn acknowledge(&mut self, sent: u64, ack: Option<u64>) {
        if ack.is_none_or(|applied| applied >= sent) {
            self.unacknowledged = None;
        }
    }
}

// Returns None when the store is full of windows that must not be reset, and the caller denies
// the new key. A window is evictable only when it holds no unreported admissions and either has no
// fleet count or has expired, so eviction never resets a live quota. At rollover
// reclaim all safe slots in one pass. The usual 60s housekeeping grace must
// not block a complete replacement set of live counters.
fn quota_window(
    windows: &mut HashMap<QuotaKey, QuotaWindow>,
    key: QuotaKey,
    now: i64,
) -> Option<&mut QuotaWindow> {
    if windows.len() >= QUOTA_CAP && !windows.contains_key(&key) {
        windows.retain(|key, value| {
            value.local > 0 || (value.fleet > 0 && key.start + key.period > now)
        });
        if windows.len() >= QUOTA_CAP {
            return None;
        }
    }
    Some(windows.entry(key).or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_reports_once_and_retains_concurrent_admissions() {
        let rule = Limits {
            quota: Some(
                Limit::compile(
                    &serde_json::json!({
                        "calls": 3, "periodSec": 31_622_400, "per": "fleet",
                        "by": "subscription", "scope": "route", "emitHeaders": true
                    }),
                    true,
                )
                .unwrap(),
            ),
            rate: None,
        };
        let subscriber = ActiveSubscription {
            application_id: None,
            id: "subscriber".into(),
            product_id: "product".into(),
            subscription_name: None,
            application_name: None,
            product_name: None,
        };
        let a = Counters::default();
        let b = Counters::default();
        let mut headers = HeaderMap::new();
        a.check(&rule, &subscriber, "route", None, &mut headers)
            .unwrap();
        let mut deltas = a.take_deltas();
        assert_eq!(deltas[0].count, 1);
        assert!(deltas[0].window_start.ends_with(".000Z"));
        assert!(a.take_deltas().is_empty());
        a.check(&rule, &subscriber, "route", None, &mut headers)
            .unwrap();
        b.check(&rule, &subscriber, "route", None, &mut headers)
            .unwrap();
        deltas[0].count += b.take_deltas()[0].count;
        a.apply_aggregates(deltas);
        assert_eq!(
            a.check(&rule, &subscriber, "route", None, &mut headers)
                .unwrap_err()
                .status,
            StatusCode::FORBIDDEN
        );
        assert_eq!(headers["x-quota-remaining"], "0");
        assert_eq!(a.take_deltas()[0].count, 1);
    }

    fn sample_rule() -> Limits {
        Limits {
            quota: Some(
                Limit::compile(
                    &serde_json::json!({
                        "calls": 3, "periodSec": 31_622_400, "per": "fleet",
                        "by": "subscription", "scope": "route"
                    }),
                    true,
                )
                .unwrap(),
            ),
            rate: None,
        }
    }

    fn sample_subscriber() -> ActiveSubscription {
        ActiveSubscription {
            application_id: None,
            id: "subscriber".into(),
            product_id: "product".into(),
            subscription_name: None,
            application_name: None,
            product_name: None,
        }
    }

    #[test]
    fn report_backlog_drains_once_and_incomplete_totals_fail_closed() {
        let rule = sample_rule();
        let counters = Counters::default();
        let mut reports = QuotaReports::default();
        for i in 0..2500 {
            let mut subscriber = sample_subscriber();
            subscriber.id = i.to_string();
            counters
                .check(&rule, &subscriber, "route", None, &mut HeaderMap::new())
                .unwrap();
        }
        let mut seen = std::collections::HashSet::new();
        while let Some((seq, batch)) = reports.outgoing(&counters) {
            assert!(batch.len() <= REPORT_BATCH);
            let copy = serde_json::to_vec(batch).unwrap();
            assert!(copy.len() <= 256 * 1024 + 1);
            for sample in batch {
                assert!(seen.insert(sample.subscription_id.clone()));
            }
            assert_eq!(
                copy,
                serde_json::to_vec(reports.outgoing(&counters).unwrap().1).unwrap()
            );
            reports.acknowledge(seq, Some(seq));
        }
        assert_eq!(seen.len(), 2500);
        counters
            .incomplete
            .store(true, std::sync::atomic::Ordering::Release);
        assert_eq!(
            counters
                .check(
                    &rule,
                    &sample_subscriber(),
                    "route",
                    None,
                    &mut HeaderMap::new()
                )
                .unwrap_err()
                .status,
            StatusCode::SERVICE_UNAVAILABLE
        );
    }

    #[test]
    fn report_preserves_spent_calls_until_and_after_ack() {
        let rule = sample_rule();
        let subscriber = sample_subscriber();
        let counters = Counters::default();
        let mut reports = QuotaReports::default();
        let check = || counters.check(&rule, &subscriber, "route", None, &mut HeaderMap::new());
        check().unwrap();
        check().unwrap();
        let (_, sent) = reports.outgoing(&counters).unwrap();
        let reply = sent.to_vec();
        check().unwrap();
        assert_eq!(check().unwrap_err().status, StatusCode::FORBIDDEN);
        assert_eq!(reports.outgoing(&counters).unwrap().1[0].count, 2);
        assert_eq!(check().unwrap_err().status, StatusCode::FORBIDDEN);
        reports.acknowledge(1, Some(1));
        counters.apply_aggregates(reply);
        assert_eq!(check().unwrap_err().status, StatusCode::FORBIDDEN);
        assert_eq!(reports.outgoing(&counters).unwrap().1[0].count, 1);
    }

    #[test]
    fn unacknowledged_report_is_sent_again_under_its_sequence() {
        let rule = sample_rule();
        let subscriber = sample_subscriber();
        let counters = Counters::default();
        let mut headers = HeaderMap::new();
        let mut reports = QuotaReports::default();

        counters
            .check(&rule, &subscriber, "route", None, &mut headers)
            .unwrap();
        let (seq, deltas) = reports.outgoing(&counters).unwrap();
        assert_eq!((seq, deltas[0].count), (1, 1));

        // Admitted while the report is out: it waits for the next report, not this one.
        counters
            .check(&rule, &subscriber, "route", None, &mut headers)
            .unwrap();
        // The answer was lost: the same report goes again, under the same sequence.
        let (again, deltas) = reports.outgoing(&counters).unwrap();
        assert_eq!((again, deltas[0].count), (1, 1));

        reports.acknowledge(1, Some(1));
        let (next, deltas) = reports.outgoing(&counters).unwrap();
        assert_eq!((next, deltas[0].count), (2, 1));

        // An answer with no acknowledgement is an older control plane: the report is done.
        reports.acknowledge(2, None);
        assert!(reports.outgoing(&counters).is_none());
    }

    #[test]
    fn an_acknowledgement_below_the_sent_sequence_does_not_clear_it() {
        let rule = sample_rule();
        let counters = Counters::default();
        let mut headers = HeaderMap::new();
        counters
            .check(&rule, &sample_subscriber(), "route", None, &mut headers)
            .unwrap();
        let mut reports = QuotaReports::default();
        assert_eq!(reports.outgoing(&counters).unwrap().0, 1);
        reports.acknowledge(1, Some(0));
        assert_eq!(reports.outgoing(&counters).unwrap().0, 1);
    }

    #[test]
    fn a_fleet_count_is_never_lowered_within_its_window() {
        let rule = sample_rule();
        let subscriber = sample_subscriber();
        let counters = Counters::default();
        let mut headers = HeaderMap::new();
        let start = OffsetDateTime::now_utc()
            .unix_timestamp()
            .div_euclid(31_622_400)
            * 31_622_400;
        let window = |count| WireQuota {
            subscription_id: "subscriber".into(),
            scope_kind: Scope::Route,
            scope_id: "route".into(),
            period_sec: 31_622_400,
            window_start: OffsetDateTime::from_unix_timestamp(start)
                .unwrap()
                .format(&Rfc3339)
                .unwrap(),
            count,
        };
        for bad in [
            "invalid",
            "2026-01-01T00:00:01.000Z",
            "1970-01-01T00:00:00.001Z",
        ] {
            let mut invalid = window(1);
            invalid.window_start = bad.into();
            assert!(!counters.apply_aggregates(vec![window(3), invalid]));
        }
        let mut invalid = window(1);
        invalid.period_sec = 0;
        assert!(!counters.apply_aggregates(vec![invalid]));
        assert!(counters.apply_aggregates(vec![window(2)]));
        // A lower figure for the same window must not hand back one of the two spent admissions.
        counters.apply_aggregates(vec![window(1)]);
        // Two of three are spent: one more is allowed, and then the third is refused.
        counters
            .check(&rule, &subscriber, "route", None, &mut headers)
            .unwrap();
        counters
            .check(&rule, &subscriber, "route", None, &mut headers)
            .unwrap_err();
    }

    #[test]
    fn full_store_denies_a_new_key_rather_than_resetting_a_live_window() {
        let now = 1_000_000;
        let window = |id: usize, local: u64, fleet: u64| {
            (
                QuotaKey {
                    key: Key {
                        subscription: id.to_string(),
                        scope: Scope::Route,
                        id: "route".into(),
                    },
                    start: now,
                    period: 86_400,
                },
                QuotaWindow { local, fleet },
            )
        };
        let mut windows: HashMap<QuotaKey, QuotaWindow> =
            (0..QUOTA_CAP).map(|id| window(id, 1, 0)).collect();
        let newcomer = window(QUOTA_CAP, 0, 0).0;
        assert!(quota_window(&mut windows, newcomer.clone(), now).is_none());

        // A live fleet count is not evictable even with nothing unreported.
        windows.get_mut(&window(0, 0, 0).0).unwrap().local = 0;
        windows.get_mut(&window(0, 0, 0).0).unwrap().fleet = 5;
        assert!(quota_window(&mut windows, newcomer.clone(), now).is_none());

        // An empty window with no fleet count may go, and only it.
        windows.get_mut(&window(1, 0, 0).0).unwrap().local = 0;
        assert!(quota_window(&mut windows, newcomer, now).is_some());
        assert_eq!(windows.len(), QUOTA_CAP);
        assert!(!windows.contains_key(&window(1, 0, 0).0));
        assert!(windows.contains_key(&window(0, 0, 0).0));

        // Replace a full period at its exact boundary. Preserve the one slot
        // still holding local admissions and clear the rest with a single scan.
        for value in windows.values_mut() {
            value.fleet = 5;
            value.local = 0;
        }
        windows.get_mut(&window(2, 0, 0).0).unwrap().local = 1;
        let mut next = window(0, 0, 0).0;
        next.start += next.period;
        assert!(quota_window(&mut windows, next.clone(), next.start).is_some());
        assert_eq!(windows.len(), 2);
        assert!(windows.contains_key(&window(2, 0, 0).0));
        assert!(windows.contains_key(&next));
    }
}
