use crate::{Charge, Failure};
use serde::Serialize;
use std::{
    collections::VecDeque,
    sync::{
        Arc, Mutex,
        atomic::{
            AtomicBool, AtomicU64, AtomicUsize,
            Ordering::{Relaxed, SeqCst},
        },
    },
    time::{Duration, Instant},
};
use tokio::{sync::Notify, time::timeout};

tokio::task_local! {
    /// Set once this exchange's response has had to wait for budget, so an exchange that then runs out of time
    /// is answered as this gateway's fullness and not as a slow backend.
    pub(crate) static HELD_UP: Arc<AtomicBool>;
}

// Waiting requests hold no budget bytes; each one is an HTTP stream whose sender is stalled by
// flow control. The cap bounds their bookkeeping, not memory. Responses and growth are not
// counted against it: their number is bounded by the exchanges already admitted.
const MAX_WAITERS: usize = 4096;
/// The longest a response, or the growth of a body that already holds budget bytes, waits. The
/// exchange or request-body deadline of the caller ends the wait sooner: by then the origin has
/// done the work, so a 503 for momentary fullness would discard it (review: response refusal).
const EXCHANGE_WAIT: Duration = Duration::from_secs(240);
const PHASE_COUNT: usize = Phase::LargeRequestValidate as usize + 1;
/// Known request bodies at least this large are charged for the bytes received rather than the
/// declared length, in a lazily faulted mapping (see `body_buffer::Mapped`).
pub(crate) const LARGE_BODY: usize = 4 << 20;
/// Resident growth of a large body is charged in steps, so transparent huge pages faulted ahead of
/// the write position are always covered and the shared counter is touched once per step.
pub(crate) const GROWTH_STEP: usize = 2 << 20;

/// Order in which waiting reservations are served. Work already holding budget bytes finishes
/// before an exchange that has started a response, which finishes before a new request is
/// admitted, so the budget drains under overload instead of filling with partial exchanges.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Priority {
    Growth,
    Response,
    Request,
}

const PRIORITIES: usize = Priority::Request as usize + 1;

/// Whose bytes a growing charge holds, which decides how long its growth may wait.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Patience {
    /// A request body still arriving: refusing it costs the origin nothing, so it waits only
    /// `APIM_RUST_VALIDATION_WAIT_MS`.
    Request,
    /// A response: the origin has already acted, so it waits up to the exchange deadline.
    Response,
}

#[derive(Default)]
pub(crate) struct Budget {
    used: Arc<AtomicUsize>,
    // `None` only in tests that want immediate admission without any queue.
    queue: Option<Arc<Queue>>,
    request_wait: Duration,
    // Declared lengths of large request bodies still being received. Bounded at half the budget
    // so partially received large bodies can never hold the whole budget while each waits to grow.
    large: Arc<AtomicUsize>,
    large_queue: Option<Arc<Queue>>,
    residency: Option<Arc<[PhaseCounters; PHASE_COUNT]>>,
    rejections: [AtomicUsize; Reservation::OtherResponse as usize + 1],
}

#[derive(Clone, Copy)]
pub(crate) enum Reservation {
    Request,
    ResponseWire,
    GzipScratch,
    GzipFrame,
    GzipOutput,
    OtherResponse,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Phase {
    RequestInspect,
    RequestForward,
    ResponseInspect,
    ResponseForward,
    RequestValidate,
    LargeRequestInspect,
    LargeRequestValidate,
}

#[derive(Default)]
struct PhaseCounters {
    bytes: AtomicUsize,
    active: AtomicUsize,
    completed: AtomicU64,
    hold_micros: AtomicU64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Residency {
    phase: Phase,
    bytes: usize,
    active: usize,
    completed: u64,
    hold_micros: u64,
}

pub(crate) struct Occupancy {
    counters: Arc<[PhaseCounters; PHASE_COUNT]>,
    phase: Phase,
    started: Instant,
    bytes: usize,
}

impl Occupancy {
    fn begin(&self) {
        let current = &self.counters[self.phase as usize];
        current.active.fetch_add(1, Relaxed);
        current.bytes.fetch_add(self.bytes, Relaxed);
    }

    fn end(&self) {
        let current = &self.counters[self.phase as usize];
        current.bytes.fetch_sub(self.bytes, Relaxed);
        current.active.fetch_sub(1, Relaxed);
        current.completed.fetch_add(1, Relaxed);
        current
            .hold_micros
            .fetch_add(self.started.elapsed().as_micros() as u64, Relaxed);
    }

    pub(crate) fn grow(&mut self, added: usize) {
        self.bytes += added;
        self.counters[self.phase as usize]
            .bytes
            .fetch_add(added, Relaxed);
    }

    pub(crate) fn shrink(&mut self, removed: usize) {
        self.bytes -= removed;
        self.counters[self.phase as usize]
            .bytes
            .fetch_sub(removed, Relaxed);
    }

    pub(crate) fn enter(&mut self, phase: Phase) {
        self.end();
        self.phase = phase;
        self.started = Instant::now();
        self.begin();
    }
}

impl Drop for Occupancy {
    fn drop(&mut self) {
        self.end();
    }
}

struct Waiter {
    wake: Notify,
}

/// FIFO waiters per priority. Only the head of the most urgent non-empty class may charge, and a
/// release wakes only that head, so a release costs O(1) wakeups and a large body cannot be
/// starved by a stream of smaller ones.
pub(crate) struct Queue {
    waiters: Mutex<[VecDeque<Arc<Waiter>>; PRIORITIES]>,
    // Waiters per class, maintained under the lock and read without it on the fast path.
    counts: [AtomicUsize; PRIORITIES],
    waiting: AtomicUsize,
    admitted: AtomicUsize,
    timed_out: AtomicUsize,
    full: AtomicUsize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Stats {
    waiting: usize,
    admitted_after_wait: usize,
    timed_out: usize,
    queue_full: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Usage {
    reserved_bytes: usize,
    request_rejections: usize,
    response_wire_rejections: usize,
    gzip_scratch_rejections: usize,
    gzip_frame_rejections: usize,
    gzip_output_rejections: usize,
    other_response_rejections: usize,
}

impl Queue {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            waiters: Mutex::default(),
            counts: Default::default(),
            waiting: AtomicUsize::new(0),
            admitted: AtomicUsize::new(0),
            timed_out: AtomicUsize::new(0),
            full: AtomicUsize::new(0),
        })
    }

    pub(crate) fn release(&self) {
        // Paired with the SeqCst registration in `wait`: either the waiter sees the freed bytes
        // on its first attempt, or this load sees the waiter and wakes the head.
        if self.waiting.load(SeqCst) != 0 {
            let waiters = self.waiters.lock().expect("admission queue");
            Self::wake_head(&waiters);
        }
    }

    fn wake_head(waiters: &[VecDeque<Arc<Waiter>>; PRIORITIES]) {
        if let Some(head) = waiters.iter().find_map(VecDeque::front) {
            // A stored permit covers a head that is between attempts.
            head.wake.notify_one();
        }
    }

    /// True when nobody at this priority or a more urgent one is waiting.
    fn clear_through(&self, priority: Priority) -> bool {
        self.counts[..=priority as usize]
            .iter()
            .all(|count| count.load(SeqCst) == 0)
    }

    fn is_head(&self, waiter: &Arc<Waiter>, priority: Priority) -> bool {
        let waiters = self.waiters.lock().expect("admission queue");
        waiters[..priority as usize].iter().all(VecDeque::is_empty)
            && waiters[priority as usize]
                .front()
                .is_some_and(|head| Arc::ptr_eq(head, waiter))
    }

    async fn wait(
        self: &Arc<Self>,
        priority: Priority,
        limit: Duration,
        mut attempt: impl FnMut() -> Option<Charge>,
    ) -> Option<Charge> {
        let waiter = Arc::new(Waiter {
            wake: Notify::new(),
        });
        {
            let mut waiters = self.waiters.lock().expect("admission queue");
            if priority == Priority::Request && self.waiting.load(SeqCst) >= MAX_WAITERS {
                self.full.fetch_add(1, Relaxed);
                return None;
            }
            waiters[priority as usize].push_back(waiter.clone());
            self.counts[priority as usize].fetch_add(1, SeqCst);
            self.waiting.fetch_add(1, SeqCst);
        }
        let _registered = Registration {
            queue: self,
            waiter: &waiter,
            priority,
        };
        if priority != Priority::Request {
            let _ = HELD_UP.try_with(|held| held.store(true, Relaxed));
        }
        let waited = timeout(limit, async {
            loop {
                let woken = waiter.wake.notified();
                if self.is_head(&waiter, priority)
                    && let Some(charge) = attempt()
                {
                    return charge;
                }
                woken.await;
            }
        })
        .await;
        match waited {
            Ok(charge) => {
                self.admitted.fetch_add(1, Relaxed);
                Some(charge)
            }
            Err(_) => {
                self.timed_out.fetch_add(1, Relaxed);
                None
            }
        }
    }
}

/// Removes a waiter on admission, timeout or cancellation and hands the turn to the next head.
struct Registration<'a> {
    queue: &'a Queue,
    waiter: &'a Arc<Waiter>,
    priority: Priority,
}

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        let mut waiters = self.queue.waiters.lock().expect("admission queue");
        let class = &mut waiters[self.priority as usize];
        if let Some(index) = class.iter().position(|w| Arc::ptr_eq(w, self.waiter)) {
            class.remove(index);
            self.queue.counts[self.priority as usize].fetch_sub(1, SeqCst);
            self.queue.waiting.fetch_sub(1, SeqCst);
        }
        Queue::wake_head(&waiters);
    }
}

/// A large request body's claim on the bounded share for bodies still being received.
pub(crate) struct Commitment(#[allow(dead_code)] Charge);

impl Budget {
    /// `request_wait` bounds a new request's wait; zero refuses requests at once. Responses and
    /// growth always queue, so the queues exist even when requests never wait.
    pub(crate) fn new(request_wait: Duration) -> Self {
        Self {
            queue: Some(Queue::new()),
            large_queue: Some(Queue::new()),
            request_wait,
            ..Self::default()
        }
    }

    fn limit(&self, priority: Priority) -> Duration {
        match priority {
            Priority::Request => self.request_wait,
            Priority::Response | Priority::Growth => EXCHANGE_WAIT,
        }
    }

    pub(crate) fn with_residency(mut self, enabled: bool) -> Self {
        self.residency = enabled.then(Arc::default);
        self
    }

    pub(crate) fn track(&self, charge: &mut Charge, phase: Phase) {
        if let Some(counters) = &self.residency {
            let occupancy = Occupancy {
                counters: counters.clone(),
                phase,
                started: Instant::now(),
                bytes: charge.amount,
            };
            occupancy.begin();
            charge.occupancy = Some(Box::new(occupancy));
        }
    }

    pub(crate) fn residency(&self) -> Option<[Residency; PHASE_COUNT]> {
        let counters = self.residency.as_ref()?;
        Some(
            [
                Phase::RequestInspect,
                Phase::RequestForward,
                Phase::ResponseInspect,
                Phase::ResponseForward,
                Phase::RequestValidate,
                Phase::LargeRequestInspect,
                Phase::LargeRequestValidate,
            ]
            .map(|phase| {
                let current = &counters[phase as usize];
                Residency {
                    phase,
                    bytes: current.bytes.load(Relaxed),
                    active: current.active.load(Relaxed),
                    completed: current.completed.load(Relaxed),
                    hold_micros: current.hold_micros.load(Relaxed),
                }
            }),
        )
    }

    pub(crate) fn used(&self) -> usize {
        self.used.load(Relaxed)
    }

    pub(crate) fn usage(&self) -> Usage {
        let count = |phase: Reservation| self.rejections[phase as usize].load(Relaxed);
        Usage {
            reserved_bytes: self.used(),
            request_rejections: count(Reservation::Request),
            response_wire_rejections: count(Reservation::ResponseWire),
            gzip_scratch_rejections: count(Reservation::GzipScratch),
            gzip_frame_rejections: count(Reservation::GzipFrame),
            gzip_output_rejections: count(Reservation::GzipOutput),
            other_response_rejections: count(Reservation::OtherResponse),
        }
    }

    pub(crate) fn reject(&self, phase: Reservation) -> Failure {
        self.rejections[phase as usize].fetch_add(1, Relaxed);
        Failure::Budget
    }

    pub(crate) fn stats(&self) -> Option<Stats> {
        let queue = self.queue.as_ref()?;
        Some(Stats {
            waiting: queue.waiting.load(Relaxed),
            admitted_after_wait: queue.admitted.load(Relaxed),
            timed_out: queue.timed_out.load(Relaxed),
            queue_full: queue.full.load(Relaxed),
        })
    }

    /// Charges immediately or not at all, ignoring waiters. For optional work and for secondary
    /// allocations whose failure has a fallback.
    pub(crate) fn try_charge(&self, amount: usize, cap: usize) -> Option<Charge> {
        let mut charge = Charge::new(&self.used, amount, cap)?;
        charge.body_queue = self.queue.clone();
        Some(charge)
    }

    /// Charges `amount`, waiting in priority order while the budget is full. A request fails at
    /// once when the amount can never fit or requests may not wait, and after
    /// `APIM_RUST_VALIDATION_WAIT_MS`; a response waits until its exchange deadline cancels it.
    pub(crate) async fn admit(
        &self,
        amount: usize,
        cap: usize,
        priority: Priority,
    ) -> Option<Charge> {
        let Some(queue) = &self.queue else {
            return self.try_charge(amount, cap);
        };
        if amount > cap {
            return None;
        }
        let cap = match priority {
            Priority::Request => request_share(amount, cap),
            Priority::Response | Priority::Growth => cap,
        };
        // Overtaking a waiter of the same or a more urgent class would starve it, even when
        // requests are configured never to wait.
        if queue.clear_through(priority)
            && let Some(charge) = self.try_charge(amount, cap)
        {
            return Some(charge);
        }
        let limit = self.limit(priority);
        if limit.is_zero() {
            return None;
        }
        queue
            .wait(priority, limit, || self.try_charge(amount, cap))
            .await
    }

    /// Grows an admitted charge to `target` bytes, waiting ahead of every new admission for as
    /// long as `patience` allows.
    pub(crate) async fn grow(
        &self,
        charge: &mut Charge,
        target: usize,
        cap: usize,
        patience: Patience,
    ) -> bool {
        if target <= charge.amount || charge.grow(target, cap) {
            return true;
        }
        let Some(queue) = &self.queue else {
            return false;
        };
        let limit = match patience {
            Patience::Request => self.request_wait,
            Patience::Response => EXCHANGE_WAIT,
        };
        if target > cap || limit.is_zero() {
            return false;
        }
        let more = target - charge.amount;
        // The extra bytes are charged as a separate reservation and then folded into `charge`,
        // so the closure does not need to borrow it.
        let Some(mut extra) = queue
            .wait(Priority::Growth, limit, || self.try_charge(more, cap))
            .await
        else {
            return false;
        };
        extra.amount = 0;
        charge.amount += more;
        if let Some(occupancy) = &mut charge.occupancy {
            occupancy.grow(more);
        }
        true
    }

    /// Claims room to receive a large request body of `declared` bytes. The claim is held only
    /// while the body arrives; its resident bytes are charged separately as they are written.
    pub(crate) async fn commit_large(
        &self,
        declared: usize,
        cap: usize,
        priority: Priority,
    ) -> Option<Commitment> {
        let share = cap / 2;
        let charge = |pool: &Arc<AtomicUsize>| {
            let mut charge = Charge::new(pool, declared, share)?;
            charge.body_queue = self.large_queue.clone();
            Some(charge)
        };
        let Some(queue) = &self.large_queue else {
            return charge(&self.large).map(Commitment);
        };
        if declared > share {
            return None;
        }
        if queue.clear_through(priority)
            && let Some(claim) = charge(&self.large)
        {
            return Some(Commitment(claim));
        }
        let limit = self.limit(priority);
        if limit.is_zero() {
            return None;
        }
        queue
            .wait(priority, limit, || charge(&self.large))
            .await
            .map(Commitment)
    }
}

/// How full the budget may be for a new request to be admitted: a quarter is kept for answers. Requests hold
/// their bytes until the backend has them, so with none kept, slow backends' requests took it all and the
/// answers that would have freed it ran out of time waiting (reports/gateway-capacity.md, "Large bodies and
/// slow backends"). A request larger than the share may still have the budget to itself.
fn request_share(amount: usize, cap: usize) -> usize {
    let share = cap - cap / 4;
    if amount <= share { share } else { cap }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{future::poll_fn, pin::Pin, task::Poll};

    async fn poll_once<F: Future>(mut future: Pin<&mut F>) -> Poll<F::Output> {
        poll_fn(|context| Poll::Ready(future.as_mut().poll(context))).await
    }

    #[test]
    fn residency_tracks_growing_allocations_through_the_last_body_reference() {
        use bytes::Bytes;

        assert!(Budget::default().residency().is_none());
        let budget = Budget::default().with_residency(true);
        let mut charge = budget.try_charge(3, 10).unwrap();
        budget.track(&mut charge, Phase::ResponseInspect);
        assert!(charge.grow(8, 10));
        assert!(!charge.grow(11, 10));
        let inspect = Phase::ResponseInspect as usize;
        let forward = Phase::ResponseForward as usize;
        assert_eq!(budget.residency().unwrap()[inspect].bytes, 8);
        charge.enter(Phase::ResponseForward);
        let body = Bytes::from_owner(crate::ChargedBytes {
            bytes: Bytes::from_static(b"response"),
            _charge: charge,
        });
        let slice = body.slice(1..);
        drop(body);
        let current = budget.residency().unwrap();
        assert_eq!(current[inspect].bytes, 0);
        assert_eq!(current[inspect].completed, 1);
        assert_eq!(current[forward].active, 1);
        assert_eq!(current[forward].bytes, 8);
        drop(slice);
        let current = budget.residency().unwrap();
        assert_eq!(current[forward].bytes, 0);
        assert_eq!(current[forward].active, 0);
        assert_eq!(current[forward].completed, 1);
        assert_eq!(budget.used(), 0);
    }

    #[test]
    fn residency_separates_large_collection_validation_and_forwarding() {
        let budget = Budget::default().with_residency(true);
        let mut charge = budget.try_charge(8, 10).unwrap();
        budget.track(&mut charge, Phase::LargeRequestInspect);
        charge.enter(Phase::LargeRequestValidate);
        let collect = Phase::LargeRequestInspect as usize;
        let validate = Phase::LargeRequestValidate as usize;
        let forward = Phase::RequestForward as usize;
        let current = budget.residency().unwrap();
        assert_eq!(current[collect].completed, 1);
        assert_eq!(current[collect].bytes, 0);
        assert_eq!(current[validate].active, 1);
        assert_eq!(current[validate].bytes, 8);
        charge.enter(Phase::RequestForward);
        let current = budget.residency().unwrap();
        assert_eq!(current[validate].completed, 1);
        assert_eq!(current[forward].bytes, 8);
        drop(charge);
        assert_eq!(budget.used(), 0);
    }

    #[tokio::test]
    async fn a_waiter_acquires_only_after_release_and_cancellation_leaves_the_queue() {
        let budget = Budget::new(Duration::from_secs(1));
        let held = budget.try_charge(8, 10).unwrap();
        {
            let mut canceled = std::pin::pin!(budget.admit(8, 10, Priority::Request));
            assert!(poll_once(canceled.as_mut()).await.is_pending());
            assert_eq!(budget.stats().unwrap().waiting, 1);
        }
        assert_eq!(budget.stats().unwrap().waiting, 0);

        let mut waiter = std::pin::pin!(budget.admit(8, 10, Priority::Request));
        assert!(poll_once(waiter.as_mut()).await.is_pending());
        assert_eq!(budget.used(), 8);
        drop(held);
        let admitted = waiter.await.unwrap();
        assert_eq!(budget.stats().unwrap().admitted_after_wait, 1);
        assert_eq!(budget.used(), 8);
        drop(admitted);
        assert_eq!(budget.used(), 0);
    }

    #[tokio::test]
    async fn impossible_and_disabled_requests_fail_immediately_and_waits_expire() {
        let budget = Budget::new(Duration::from_millis(1));
        assert!(budget.admit(11, 10, Priority::Request).await.is_none());
        assert_eq!(budget.stats().unwrap().timed_out, 0);
        let _held = budget.try_charge(8, 10).unwrap();
        assert!(budget.admit(8, 10, Priority::Request).await.is_none());
        assert_eq!(budget.stats().unwrap().timed_out, 1);
        assert_eq!(budget.stats().unwrap().waiting, 0);
        let disabled = Budget::default();
        let _held = disabled.try_charge(8, 10).unwrap();
        assert!(disabled.admit(8, 10, Priority::Request).await.is_none());
        assert!(disabled.stats().is_none());
    }

    #[tokio::test]
    async fn a_response_waits_even_when_requests_are_refused_at_once() {
        let budget = Budget::new(Duration::ZERO);
        let held = budget.try_charge(10, 10).unwrap();
        assert!(budget.admit(4, 10, Priority::Request).await.is_none());
        let mut response = std::pin::pin!(budget.admit(4, 10, Priority::Response));
        assert!(poll_once(response.as_mut()).await.is_pending());
        // Two bytes are free, but a request may not overtake the waiting response.
        let mut partial = held;
        partial.shrink_to(8);
        assert!(poll_once(response.as_mut()).await.is_pending());
        assert!(budget.admit(1, 10, Priority::Request).await.is_none());
        let mut growing = budget.try_charge(0, 10).unwrap();
        assert!(!budget.grow(&mut growing, 4, 10, Patience::Request).await);
        drop(partial);
        assert_eq!(response.await.unwrap().amount, 4);
        assert_eq!(budget.stats().unwrap().timed_out, 0);
    }

    #[tokio::test]
    async fn requests_leave_a_quarter_of_the_budget_to_responses() {
        let budget = Budget::new(Duration::ZERO);
        let _first = budget.admit(5, 8, Priority::Request).await.unwrap();
        assert!(budget.admit(2, 8, Priority::Request).await.is_none());
        let held = Arc::new(AtomicBool::new(false));
        let answered = HELD_UP
            .scope(held.clone(), budget.admit(3, 8, Priority::Response))
            .await;
        assert!(answered.is_some() && !held.load(Relaxed));
        let late = budget.admit(1, 8, Priority::Response);
        let mut late = std::pin::pin!(HELD_UP.scope(held.clone(), late));
        assert!(poll_once(late.as_mut()).await.is_pending());
        assert!(held.load(Relaxed));
        // One request larger than the share still has the whole budget to itself.
        let alone = Budget::new(Duration::ZERO);
        assert!(alone.admit(8, 8, Priority::Request).await.is_some());
    }

    #[tokio::test]
    async fn waiters_are_served_in_order_so_a_large_body_is_not_starved() {
        let budget = Budget::new(Duration::from_secs(1));
        let first = budget.try_charge(6, 10).unwrap();
        let second = budget.try_charge(4, 10).unwrap();
        let mut large = std::pin::pin!(budget.admit(8, 10, Priority::Request));
        assert!(poll_once(large.as_mut()).await.is_pending());
        let mut small = std::pin::pin!(budget.admit(4, 10, Priority::Request));
        assert!(poll_once(small.as_mut()).await.is_pending());
        // Four bytes are free, but the earlier large body still holds the turn.
        drop(second);
        assert!(poll_once(small.as_mut()).await.is_pending());
        // A new arrival cannot overtake the queue either.
        assert!(
            poll_once(std::pin::pin!(budget.admit(1, 10, Priority::Request)))
                .await
                .is_pending()
        );
        drop(first);
        let large = large.await.unwrap();
        assert!(poll_once(small.as_mut()).await.is_pending());
        drop(large);
        assert_eq!(small.await.unwrap().amount, 4);
    }

    #[tokio::test]
    async fn exchanges_in_progress_are_served_before_new_requests() {
        let budget = Arc::new(Budget::new(Duration::from_secs(1)));
        let held = budget.try_charge(10, 10).unwrap();
        let mut request = std::pin::pin!(budget.admit(4, 10, Priority::Request));
        assert!(poll_once(request.as_mut()).await.is_pending());
        let mut response = std::pin::pin!(budget.admit(4, 10, Priority::Response));
        assert!(poll_once(response.as_mut()).await.is_pending());
        let mut growing = budget.try_charge(0, 10).unwrap();
        let shared = budget.clone();
        let growth = tokio::spawn(async move {
            assert!(shared.grow(&mut growing, 4, 10, Patience::Response).await);
            growing
        });
        tokio::task::yield_now().await;
        drop(held);
        let growing = growth.await.unwrap();
        assert_eq!(growing.amount, 4);
        let response = response.await.unwrap();
        assert!(poll_once(request.as_mut()).await.is_pending());
        drop((growing, response));
        let request = request.await.unwrap();
        assert_eq!(budget.used(), 4);
        drop(request);
        assert_eq!(budget.used(), 0);
    }

    #[tokio::test]
    async fn large_bodies_share_half_the_budget_and_shrinking_releases_waiters() {
        let budget = Budget::new(Duration::from_secs(1));
        assert!(
            budget
                .commit_large(6, 10, Priority::Request)
                .await
                .is_none()
        );
        let first = budget.commit_large(3, 10, Priority::Request).await.unwrap();
        let mut second = std::pin::pin!(budget.commit_large(3, 10, Priority::Request));
        assert!(poll_once(second.as_mut()).await.is_pending());
        // The claim does not charge resident bytes.
        assert_eq!(budget.used(), 0);
        drop(first);
        assert!(second.await.is_some());

        let mut held = budget.try_charge(10, 10).unwrap();
        let mut waiter = std::pin::pin!(budget.admit(3, 10, Priority::Response));
        assert!(poll_once(waiter.as_mut()).await.is_pending());
        held.shrink_to(7);
        assert_eq!(budget.used(), 7);
        let admitted = waiter.await.unwrap();
        assert_eq!(budget.used(), 10);
        drop((held, admitted));
        assert_eq!(budget.used(), 0);
    }

    #[tokio::test]
    async fn a_full_queue_rejects_without_reserving_body_bytes() {
        let budget = Budget::new(Duration::from_secs(1));
        let _held = budget.try_charge(8, 10).unwrap();
        let mut waiters = (0..MAX_WAITERS)
            .map(|_| Box::pin(budget.admit(8, 10, Priority::Request)))
            .collect::<Vec<_>>();
        for waiter in &mut waiters {
            assert!(poll_once(waiter.as_mut()).await.is_pending());
        }
        assert!(budget.admit(8, 10, Priority::Request).await.is_none());
        let stats = budget.stats().unwrap();
        assert_eq!(stats.waiting, MAX_WAITERS);
        assert_eq!(stats.queue_full, 1);
        assert_eq!(budget.used(), 8);
        drop(waiters);
        assert_eq!(budget.stats().unwrap().waiting, 0);
    }
}
