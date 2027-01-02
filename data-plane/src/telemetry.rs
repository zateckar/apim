use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    sync::Mutex,
    time::Duration,
};
use time::OffsetDateTime;

const BOUNDS_US: [u64; 16] = [
    250, 500, 1000, 2000, 5000, 10_000, 25_000, 50_000, 100_000, 250_000, 500_000, 1_000_000,
    2_500_000, 5_000_000, 10_000_000, 30_000_000,
];
const BUCKETS: usize = BOUNDS_US.len() + 1;
const DEFAULT_REPORT_BYTES: usize = 768 << 10;

#[derive(Default)]
pub struct Telemetry {
    state: Mutex<State>,
    pub usage: crate::usage::Ledger,
}

/// The validation counters a poll reports (design section 5.1). Each field is a running total; what
/// a poll sends is the part not yet acknowledged, `since` the last accepted poll's totals.
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationTotals {
    pub rejected: u64,
    pub observed: u64,
    pub sample_dropped: u64,
    pub unavailable: u64,
    pub budget_shed: u64,
    pub response_too_large: u64,
}

impl ValidationTotals {
    /// What was counted after `acknowledged` was read: the counters only grow, so this is a difference
    /// and never wraps.
    pub fn since(self, acknowledged: ValidationTotals) -> ValidationTotals {
        ValidationTotals {
            rejected: self.rejected.saturating_sub(acknowledged.rejected),
            observed: self.observed.saturating_sub(acknowledged.observed),
            sample_dropped: self
                .sample_dropped
                .saturating_sub(acknowledged.sample_dropped),
            unavailable: self.unavailable.saturating_sub(acknowledged.unavailable),
            budget_shed: self.budget_shed.saturating_sub(acknowledged.budget_shed),
            response_too_large: self
                .response_too_large
                .saturating_sub(acknowledged.response_too_large),
        }
    }
}

#[derive(Default)]
struct State {
    sealed_before: i64,
    windows: BTreeMap<i64, HashMap<Key, Cell>>,
    dropped_series: u64,
    dropped_windows: u64,
    validation: ValidationTotals,
    /// The validation totals the last accepted poll reported. A poll sends only what was counted after
    /// them, and they move only when the control plane has accepted the report (`Counters.lean`, `Deltas`:
    /// the snapshot is taken back on acknowledgement, not on sending). `/healthz` reports the same difference.
    validation_acked: ValidationTotals,
}

#[derive(Clone, PartialEq, Eq, Hash, Default)]
pub struct Key {
    pub resource_id: String,
    pub subscription_id: String,
    pub outcome: &'static str,
    pub status: u16,
}

pub struct Sample {
    pub key: Key,
    pub duration: Duration,
    pub backend: Option<Duration>,
    pub bytes_in: usize,
    pub bytes_out: usize,
}

#[derive(Default)]
struct Cell {
    count: u64,
    duration_sum: u64,
    duration_max: u64,
    backend_sum: u64,
    backend_count: u64,
    bytes_in: usize,
    bytes_out: usize,
    buckets: [u64; BUCKETS],
    gateway_buckets: [u64; BUCKETS],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Series<'a> {
    resource_id: &'a str,
    subscription_id: &'a str,
    outcome: &'static str,
    status: u16,
    count: u64,
    duration_ms_sum: f64,
    duration_ms_max: f64,
    bytes_in: usize,
    bytes_out: usize,
    buckets: &'a [u64; BUCKETS],
    gateway_buckets: &'a [u64; BUCKETS],
    backend_ms_sum: f64,
    backend_count: u64,
}

pub struct Report {
    pub held_series: usize,
    pub value: Value,
    sent: Vec<SentWindow>,
}

struct SentWindow {
    minute: i64,
    stamp: String,
    keys: Vec<Key>,
}

pub fn timestamp(at: OffsetDateTime) -> String {
    let prefix = time::macros::format_description!(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
    );
    at.format(prefix).expect("UTC timestamp")
}

fn minute(at: OffsetDateTime) -> i64 {
    at.unix_timestamp().div_euclid(60) * 60
}

fn micros(d: Duration) -> u64 {
    u64::try_from(d.as_micros()).unwrap_or(u64::MAX)
}

fn bucket(us: u64) -> usize {
    BOUNDS_US.partition_point(|bound| *bound < us)
}

impl Cell {
    fn add(&mut self, sample: &Sample, stream_closed: bool) {
        let duration = micros(sample.duration);
        let backend = sample.backend.map_or(0, micros);
        self.count += 1;
        self.duration_max = self.duration_max.max(duration);
        self.duration_sum = self.duration_sum.saturating_add(duration);
        self.bytes_in = self.bytes_in.saturating_add(sample.bytes_in);
        self.bytes_out = self.bytes_out.saturating_add(sample.bytes_out);
        self.buckets[bucket(duration)] += 1;
        // How long a WebSocket or SSE connection stayed open is neither this gateway's cost nor the backend's:
        // it counts toward requests, bytes and total latency, and is absent from both attributions (the
        // same rule the backend clock follows).
        if stream_closed {
            return;
        }
        self.backend_sum = self.backend_sum.saturating_add(backend);
        self.backend_count += u64::from(sample.backend.is_some());
        self.gateway_buckets[bucket(duration.saturating_sub(backend))] += 1;
    }

    fn wire<'a>(&'a self, key: &'a Key) -> Series<'a> {
        Series {
            resource_id: &key.resource_id,
            subscription_id: &key.subscription_id,
            outcome: key.outcome,
            status: key.status,
            count: self.count,
            duration_ms_sum: self.duration_sum as f64 / 1000.0,
            duration_ms_max: self.duration_max as f64 / 1000.0,
            bytes_in: self.bytes_in,
            bytes_out: self.bytes_out,
            buckets: &self.buckets,
            gateway_buckets: &self.gateway_buckets,
            backend_ms_sum: self.backend_sum as f64 / 1000.0,
            backend_count: self.backend_count,
        }
    }
}

fn overflow() -> Key {
    Key {
        outcome: "overflow",
        ..Key::default()
    }
}

impl Telemetry {
    pub fn record(
        &self,
        mut sample: Sample,
        at: OffsetDateTime,
        max_series: usize,
        max_windows: usize,
    ) {
        let mut state = self.state.lock().unwrap();
        match sample.key.outcome {
            "validation-rejected" => state.validation.rejected += 1,
            "validation-unavailable" => state.validation.unavailable += 1,
            "validate-budget" => state.validation.budget_shed += 1,
            "response-too-large" => state.validation.response_too_large += 1,
            _ => {}
        }
        let at = minute(at).max(state.sealed_before);
        // The ceiling is on everything held, not per minute (the `seriesCount` bound): a per-minute
        // ceiling let max_windows x max_series series reach one report.
        let held: usize = state.windows.values().map(HashMap::len).sum();
        let present = state
            .windows
            .get(&at)
            .is_some_and(|window| window.contains_key(&sample.key));
        let window = state.windows.entry(at).or_default();
        let stream_closed = sample.key.outcome == "stream-closed";
        if held >= max_series && !present {
            window
                .entry(overflow())
                .or_default()
                .add(&sample, stream_closed);
            state.dropped_series += 1;
        } else {
            let key = std::mem::take(&mut sample.key);
            window.entry(key).or_default().add(&sample, stream_closed);
        }
        while state.windows.len() > max_windows.max(2) {
            state.windows.pop_first();
            state.dropped_windows += 1;
        }
    }

    pub fn report(&self, at: OffsetDateTime, max_windows: usize, max_bytes: usize) -> Report {
        let mut state = self.state.lock().unwrap();
        state.sealed_before = state.sealed_before.max(minute(at));
        let budget = max_bytes.min(DEFAULT_REPORT_BYTES);
        let mut used = 0;
        let mut windows = Vec::new();
        let mut sent = Vec::new();
        for (&time, cells) in state.windows.range(..state.sealed_before).take(max_windows) {
            let stamp = timestamp(
                OffsetDateTime::from_unix_timestamp(time).expect("minute fits UTC timestamp"),
            );
            let mut rows = Vec::new();
            let mut keys = Vec::new();
            let mut size = used + 100;
            // Acknowledgements name minutes. Keep the exact series sent for each minute so a
            // bounded poll can ship a large minute in several independently replaceable parts.
            for (key, cell) in cells {
                let row = serde_json::to_value(cell.wire(key)).expect("finite telemetry");
                let row_size = row.to_string().len() + 1;
                if size + row_size > budget {
                    break;
                }
                size += row_size;
                rows.push(row);
                keys.push(key.clone());
            }
            if keys.is_empty() {
                break;
            }
            used = size;
            windows.push(json!({"windowStart": stamp, "series": rows}));
            sent.push(SentWindow {
                minute: time,
                stamp,
                keys,
            });
        }
        // Acknowledging a partial minute must not authorize inactivity enforcement.
        // The current open minute can still have series, so held_series alone cannot tell.
        let closed: usize = state
            .windows
            .range(..state.sealed_before)
            .map(|(_, rows)| rows.len())
            .sum();
        let drained = sent.iter().map(|batch| batch.keys.len()).sum::<usize>() == closed;
        let complete_before = drained.then_some(state.sealed_before * 1000);
        Report {
            held_series: state.windows.values().map(HashMap::len).sum(),
            value: json!({"completeBeforeMs": complete_before, "droppedSeries": state.dropped_series, "droppedWindows": state.dropped_windows, "windows": windows}),
            sent,
        }
    }

    /// The running validation totals. The gateway's warning counters are passed in, since they are
    /// counted where the sampler runs, not here.
    pub fn validation(&self, observed: u64, sample_dropped: u64) -> ValidationTotals {
        let state = self.state.lock().unwrap();
        ValidationTotals {
            observed,
            sample_dropped,
            ..state.validation
        }
    }

    /// The totals the last accepted poll reported, taken back from what is counted now.
    pub fn validation_acked(&self) -> ValidationTotals {
        self.state.lock().unwrap().validation_acked
    }

    /// Records the totals an accepted poll carried (`Control::poll_document`).
    pub fn acknowledge_validation(&self, counted: ValidationTotals) {
        self.state.lock().unwrap().validation_acked = counted;
    }

    pub fn acknowledge(&self, report: Report, accepted: &[String]) {
        let mut state = self.state.lock().unwrap();
        for sent in report.sent {
            if accepted.contains(&sent.stamp)
                && let Some(cells) = state.windows.get_mut(&sent.minute)
            {
                for key in sent.keys {
                    cells.remove(&key);
                }
                if cells.is_empty() {
                    state.windows.remove(&sent.minute);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn at(seconds: i64) -> OffsetDateTime {
        OffsetDateTime::from_unix_timestamp(seconds).unwrap()
    }

    fn sample(id: String) -> Sample {
        Sample {
            key: Key {
                resource_id: id,
                outcome: "ok",
                status: 200,
                ..Key::default()
            },
            duration: Duration::from_micros(1100),
            backend: Some(Duration::from_micros(700)),
            bytes_in: 3,
            bytes_out: 7,
        }
    }

    fn resources(report: &Report) -> HashSet<String> {
        report.value["windows"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|window| window["series"].as_array().unwrap())
            .map(|row| row["resourceId"].as_str().unwrap().to_owned())
            .collect()
    }

    #[test]
    fn partial_acknowledgement_preserves_unsent_series_and_retransmits_without_mutation() {
        let telemetry = Telemetry::default();
        for n in 0..10 {
            telemetry.record(sample(format!("route-{n}")), at(60), 100, 5);
        }
        assert!(resources(&telemetry.report(at(119), 5, 2048)).is_empty());
        let first = telemetry.report(at(120), 5, 2048);
        assert!(first.value["completeBeforeMs"].is_null());
        let sent = resources(&first);
        assert!(!sent.is_empty() && sent.len() < 10);
        assert_eq!(first.value, telemetry.report(at(120), 5, 2048).value);
        telemetry.acknowledge(first, &["unrelated".to_owned()]);
        assert_eq!(sent, resources(&telemetry.report(at(120), 5, 2048)));
        let first = telemetry.report(at(120), 5, 2048);
        telemetry.acknowledge(first, &[timestamp(at(60))]);
        telemetry.record(sample("still-open".into()), at(120), 100, 5);
        let last = telemetry.report(at(120), 5, DEFAULT_REPORT_BYTES);
        assert_eq!(last.value["completeBeforeMs"], 120_000);
        let rest = resources(&last);
        assert!(rest.is_disjoint(&sent));
        assert_eq!(rest.len() + sent.len(), 10);
    }

    #[test]
    fn fleet_validation_counters_keep_rejections_observations_and_budget_separate() {
        let telemetry = Telemetry::default();
        for outcome in [
            "validation-rejected",
            "ok",
            "validate-budget",
            "validation-unavailable",
            "validate-budget",
            "response-too-large",
        ] {
            let mut item = sample("route".into());
            item.key.outcome = outcome;
            telemetry.record(item, at(60), 100, 5);
        }
        assert_eq!(
            serde_json::to_value(telemetry.validation(7, 3)).unwrap(),
            json!({
                "rejected": 1, "observed": 7, "sampleDropped": 3, "unavailable": 1, "budgetShed": 2,
                "responseTooLarge": 1
            })
        );
    }

    #[test]
    fn what_was_acknowledged_is_taken_away_and_what_came_after_is_kept() {
        let read = ValidationTotals {
            rejected: 1,
            observed: 4,
            ..ValidationTotals::default()
        };
        let later = ValidationTotals {
            rejected: 3,
            observed: 4,
            budget_shed: 2,
            ..ValidationTotals::default()
        };
        assert_eq!(
            later.since(read),
            ValidationTotals {
                rejected: 2,
                budget_shed: 2,
                ..ValidationTotals::default()
            }
        );
        // A baseline past the running total (never reached, but never wraps) leaves nothing to send.
        assert_eq!(read.since(later), ValidationTotals::default());
    }

    #[test]
    fn a_backwards_clock_does_not_reopen_an_already_sealed_minute() {
        let telemetry = Telemetry::default();
        telemetry.record(sample("closed".into()), at(60), 100, 5);
        let closed = telemetry.report(at(120), 5, 2048);
        telemetry.record(sample("later".into()), at(110), 100, 5);
        assert_eq!(closed.value, telemetry.report(at(125), 5, 2048).value);
        telemetry.acknowledge(closed, &[timestamp(at(60))]);
        let report = telemetry.report(at(180), 5, 2048);
        assert_eq!(resources(&report), HashSet::from(["later".to_owned()]));
        let row = &report.value["windows"][0]["series"][0];
        assert_eq!(row["buckets"][3], 1);
        assert_eq!(row["gatewayBuckets"][1], 1);
        assert_eq!(row["bytesIn"], 3);
        assert_eq!(row["bytesOut"], 7);
    }
}
