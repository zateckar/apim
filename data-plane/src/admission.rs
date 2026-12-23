//! Independent of the cached snapshot. Only the live poll loop can confirm a configuration.
use std::{
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

#[derive(Default)]
pub struct Admission {
    incompatible: AtomicBool,
    limit: Option<Duration>,
    confirmed: Mutex<Option<Instant>>,
}

impl Admission {
    pub fn sensitive(limit: Duration) -> Self {
        Self {
            limit: Some(limit),
            ..Self::default()
        }
    }

    pub fn block(&self) {
        self.incompatible.store(true, Ordering::Release);
    }

    pub fn confirm(&self) {
        if self.limit.is_some()
            && let Ok(mut at) = self.confirmed.lock()
        {
            *at = Some(Instant::now());
        }
        self.incompatible.store(false, Ordering::Release);
    }

    pub fn refusal(&self) -> Option<&'static str> {
        if self.incompatible.load(Ordering::Acquire) {
            return Some("gateway configuration version incompatible");
        }
        let limit = self.limit?;
        let confirmed = self.confirmed.lock().ok().and_then(|at| *at);
        confirmed
            .is_none_or(|at| at.elapsed() >= limit)
            .then_some("gateway configuration needs live confirmation")
    }
}

#[test]
fn disk_or_failure_cannot_extend_admission() {
    let gate = Admission::sensitive(Duration::from_secs(60));
    assert!(gate.refusal().is_some());
    gate.confirm();
    assert!(gate.refusal().is_none());
    *gate.confirmed.lock().unwrap() = Some(Instant::now() - Duration::from_secs(60));
    assert!(gate.refusal().is_some());
    gate.confirm();
    gate.block();
    assert!(gate.refusal().is_some());
    gate.confirm();
    assert!(gate.refusal().is_none());
}
