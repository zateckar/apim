//! Dedicated positive evidence. One open journal collects new admissions while a
//! frozen round drains in retryable pages. Neither chart limits nor UTC minutes
//! participate. No request contents, credentials or client addresses are stored.
//! The journal belongs to a thread of its own: requests and polls hand it entries and
//! never wait for the disk (review 2026-12-23 §M18).
use base64::{Engine as _, engine::general_purpose::STANDARD};
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed},
        mpsc,
    },
    time::Duration,
};

const LIMIT: usize = 65536;
const PAGE: usize = 1024;
/// Lines waiting for a disk that does not answer. Past it a line is dropped and the loss signalled.
const QUEUE: usize = 8192;
const FLUSH_PATIENCE: Duration = Duration::from_secs(5);

enum Entry {
    Line(Vec<u8>),
    /// The open journal becomes the one a report is being sent from.
    Rotate,
    /// The report was acknowledged.
    Discard,
    Flush(mpsc::Sender<()>),
}

#[derive(Default)]
struct Health {
    waiting: AtomicUsize,
    /// A write, rename or removal failed. The next frozen round carries it as a loss.
    failed: AtomicBool,
    /// A line was dropped, so the file must say it is incomplete before it says anything else.
    dropped: AtomicBool,
}

/// The two journal files, written in the order the ledger changed.
struct Journal {
    entries: mpsc::Sender<Entry>,
    health: Arc<Health>,
}

impl Journal {
    fn start(open: PathBuf, sending: PathBuf) -> Self {
        let (entries, queue) = mpsc::channel();
        let health = Arc::new(Health::default());
        let shared = health.clone();
        let started = std::thread::Builder::new()
            .name("usage-journal".into())
            .spawn(move || write_journal(&queue, &open, &sending, &shared));
        if started.is_err() {
            health.failed.store(true, Relaxed);
        }
        Self { entries, health }
    }

    fn line(&self, line: Vec<u8>) {
        if self.health.waiting.fetch_add(1, Relaxed) >= QUEUE {
            self.health.waiting.fetch_sub(1, Relaxed);
            self.health.dropped.store(true, Relaxed);
            self.health.failed.store(true, Relaxed);
        } else {
            self.send(Entry::Line(line));
        }
    }

    fn send(&self, entry: Entry) {
        if self.entries.send(entry).is_err() {
            self.health.failed.store(true, Relaxed);
        }
    }
}

impl Drop for Journal {
    fn drop(&mut self) {
        flush(&self.entries);
    }
}

fn flush(entries: &mpsc::Sender<Entry>) {
    let (done, wait) = mpsc::channel();
    if entries.send(Entry::Flush(done)).is_ok() {
        let _ = wait.recv_timeout(FLUSH_PATIENCE);
    }
}

fn write_journal(queue: &mpsc::Receiver<Entry>, open: &Path, sending: &Path, health: &Health) {
    let mut writer: Option<File> = None;
    // A line this round could not be written. The round may be frozen before that is known, so the file says
    // so itself, and a restart that reads it back reports the loss (review 2026-12-23, round 3).
    let mut broken = false;
    let append = |writer: &mut Option<File>, line: &[u8]| {
        if writer.is_none() {
            *writer = OpenOptions::new()
                .append(true)
                .create(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW)
                .open(open)
                .ok();
        }
        let written = writer.as_mut().is_some_and(|f| f.write_all(line).is_ok());
        if !written {
            health.failed.store(true, Relaxed);
        }
        written
    };
    for entry in queue {
        match entry {
            Entry::Line(line) => {
                health.waiting.fetch_sub(1, Relaxed);
                if health.dropped.swap(false, Relaxed) {
                    broken |= !append(&mut writer, b"!\n");
                }
                broken |= !append(&mut writer, &line);
            }
            Entry::Rotate => {
                if std::mem::take(&mut broken) {
                    // On a line of its own, after whatever part of the failed one was written.
                    append(&mut writer, b"\n!\n");
                }
                let written = writer.take().is_some();
                if let Err(error) = fs::rename(open, sending)
                    && (written || error.kind() != std::io::ErrorKind::NotFound)
                {
                    health.failed.store(true, Relaxed);
                }
            }
            Entry::Discard => {
                if let Err(error) = fs::remove_file(sending)
                    && error.kind() != std::io::ErrorKind::NotFound
                {
                    health.failed.store(true, Relaxed);
                }
            }
            Entry::Flush(done) => {
                let _ = done.send(());
            }
        }
    }
}

#[derive(Clone, Hash, Eq, PartialEq, Serialize, Deserialize)]
struct Hit {
    api: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    subscription: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    product: Option<String>,
}

#[derive(Default)]
struct State {
    pending: HashSet<Hit>,
    active: HashMap<Hit, usize>,
    frozen: Vec<Hit>,
    lost: bool,
    sending_loss: bool,
    check: u64,
    round: u64,
    seq: u64,
    sent: Option<Value>,
    journal: Option<Journal>,
    key: Option<hmac::Key>,
    page: usize,
}

impl State {
    fn mark(&mut self, hit: &Hit) {
        if self.pending.contains(hit) {
            return;
        }
        if self.pending.len() >= LIMIT {
            if !self.lost
                && let Some(journal) = &self.journal
            {
                journal.line(b"!\n".to_vec());
            }
            self.lost = true;
            return;
        }
        if let (Some(key), Some(journal)) = (&self.key, &self.journal) {
            let record = serde_json::to_vec(hit).unwrap();
            let mut line = STANDARD.encode(hmac::sign(key, &record)).into_bytes();
            line.extend(record);
            line.push(b'\n');
            journal.line(line);
        }
        self.pending.insert(hit.clone());
    }

    fn freeze(&mut self) {
        // Long-running HTTP bodies, SSE and upgraded sockets remain live across rounds. Each round marks
        // them again, journal included, so a restart before the acknowledgement keeps their use as well.
        let active = std::mem::take(&mut self.active);
        for hit in active.keys() {
            self.mark(hit);
        }
        self.active = active;
        if let Some(journal) = &self.journal {
            self.lost |= journal.health.failed.swap(false, Relaxed);
            if !self.pending.is_empty() || self.lost {
                journal.send(Entry::Rotate);
            }
        }
        self.sending_loss = std::mem::take(&mut self.lost);
        self.frozen.extend(self.pending.drain());
        self.round = self.check;
    }
}

#[derive(Clone, Default)]
pub struct Ledger(Arc<Mutex<State>>);

pub struct Admission {
    ledger: Ledger,
    hit: Hit,
}

impl Drop for Admission {
    fn drop(&mut self) {
        let mut s = self.ledger.0.lock().unwrap();
        if let Some(n) = s.active.get_mut(&self.hit) {
            *n -= 1;
            if *n == 0 {
                s.active.remove(&self.hit);
                s.mark(&self.hit);
            }
        }
    }
}

impl Ledger {
    // Only trust journal entries written by this replica. A rotated token or
    // malformed entry is an explicit loss incident, never a fabricated admission.
    pub fn recover(&self, cache: &std::path::Path, token: &[u8]) {
        let root = hmac::Key::new(hmac::HMAC_SHA256, token);
        let key = hmac::Key::new(
            hmac::HMAC_SHA256,
            hmac::sign(&root, b"APIM gateway usage v1").as_ref(),
        );
        let mut s = self.0.lock().unwrap();
        let adjacent = |suffix: &str| {
            let mut p = cache.as_os_str().to_os_string();
            p.push(suffix);
            PathBuf::from(p)
        };
        let paths = (adjacent(".usage"), adjacent(".usage.sending"));
        for path in [&paths.1, &paths.0] {
            match OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW)
                .open(path)
            {
                Ok(f) => {
                    let mut reader = BufReader::new(f.take((LIMIT * 1024 + 1) as u64));
                    let mut line = Vec::new();
                    loop {
                        line.clear();
                        match reader.read_until(b'\n', &mut line) {
                            Ok(0) => break,
                            Ok(_) if line.len() <= 1024 && line.ends_with(b"\n") => {
                                if line.len() > 45
                                    && let Ok(tag) = STANDARD.decode(&line[..44])
                                    && hmac::verify(&key, &line[44..line.len() - 1], &tag).is_ok()
                                    && let Ok(hit) = serde_json::from_slice::<Hit>(&line[44..])
                                {
                                    if path == &paths.1 {
                                        s.frozen.push(hit)
                                    } else {
                                        s.pending.insert(hit);
                                    }
                                    if s.frozen.len() > LIMIT || s.pending.len() > LIMIT {
                                        s.lost = true;
                                        break;
                                    }
                                } else {
                                    s.lost = true
                                }
                            }
                            _ => {
                                s.lost = true;
                                break;
                            }
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => s.lost = true,
            }
        }
        s.key = Some(key);
        s.journal = Some(Journal::start(paths.0, paths.1));
        if !s.frozen.is_empty() {
            s.sending_loss = s.lost
        }
    }

    pub fn admit(&self, api: &str, grant: Option<(&str, &str)>) -> Option<Admission> {
        let hit = Hit {
            api: api.to_owned(),
            subscription: grant.map(|v| v.0.to_owned()),
            product: grant.map(|v| v.1.to_owned()),
        };
        let mut s = self.0.lock().unwrap();
        s.mark(&hit);
        if s.active.len() >= LIMIT && !s.active.contains_key(&hit) {
            s.lost = true;
            return None;
        }
        *s.active.entry(hit.clone()).or_default() += 1;
        Some(Admission {
            ledger: self.clone(),
            hit,
        })
    }

    // Observed after freezing the poll, so the final report with hits is
    // followed by a confirmed empty observation before managed replacement.
    pub fn queued(&self) -> usize {
        let s = self.0.lock().unwrap();
        let failed = s
            .journal
            .as_ref()
            .is_some_and(|journal| journal.health.failed.load(Relaxed));
        s.pending.len() + s.frozen.len() + usize::from(s.lost || s.sending_loss || failed)
    }

    /// Waits, for a bounded time, until what was journalled so far is in the files.
    pub fn flush(&self) {
        let entries = {
            let s = self.0.lock().unwrap();
            s.journal.as_ref().map(|journal| journal.entries.clone())
        };
        if let Some(entries) = entries {
            flush(&entries);
        }
    }

    pub fn backlog_ready(&self) -> bool {
        let s = self.0.lock().unwrap();
        s.sent.is_none() && (!s.frozen.is_empty() || s.check > s.round)
    }

    // An explicit 413 refused the entire envelope. Retry a smaller suffix
    // under the same sequence and keep the remainder in this frozen round.
    pub fn too_large(&self) {
        let mut s = self.0.lock().unwrap();
        if s.page > 1 {
            s.page /= 2;
            s.sent = None;
            s.seq -= 1;
        }
    }

    pub fn report(&self) -> Value {
        let mut s = self.0.lock().unwrap();
        if let Some(sent) = &s.sent {
            return sent.clone();
        }
        if s.frozen.is_empty() {
            s.freeze()
        }
        if s.page == 0 {
            s.page = PAGE
        }
        s.seq += 1;
        let n = s.frozen.len();
        let report = json!({"seq":s.seq,"check":s.round,"lost":s.sending_loss,"more":n>s.page,"calls":&s.frozen[n.saturating_sub(s.page)..]});
        s.sent = Some(report.clone());
        report
    }

    pub fn acknowledge(&self, seq: Option<u64>, check: Option<u64>) {
        let mut s = self.0.lock().unwrap();
        if seq != Some(s.seq) || s.sent.is_none() {
            return;
        }
        s.sent = None;
        s.check = check.unwrap_or_default();
        let remaining = s.frozen.len().saturating_sub(s.page);
        if remaining == 0 {
            s.page = PAGE
        }
        s.frozen.truncate(remaining);
        if remaining == 0
            && let Some(journal) = &s.journal
        {
            journal.send(Entry::Discard);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retry_preserves_new_calls_and_active_streams() {
        let l = Ledger::default();
        let stream = l.admit("api", Some(("sub", "product")));
        let first = l.report();
        assert_eq!(first["calls"][0]["subscription"], "sub");
        drop(l.admit("new", None));
        l.acknowledge(Some(2), Some(9));
        assert_eq!(l.report(), first);
        l.acknowledge(Some(1), Some(7));
        let calls = l.report();
        assert_eq!(calls["check"], 7);
        assert_eq!(calls["calls"].as_array().unwrap().len(), 2);
        drop(stream);
        l.acknowledge(Some(2), None);
        assert_eq!(l.report()["calls"][0]["api"], "api");
        l.acknowledge(Some(3), None);
        assert_eq!(l.report()["calls"], json!([]));
    }
    #[test]
    fn restart_recovers_both_journals() {
        let path = std::env::temp_dir().join(format!("apim-usage-{}", std::process::id()));
        let l = Ledger::default();
        l.recover(&path, b"test");
        drop(l.admit("first", None));
        assert_eq!(l.report()["calls"][0]["api"], "first");
        drop(l.admit("second", None));
        drop(l);
        let next = Ledger::default();
        next.recover(&path, b"test");
        for (seq, id) in [(1, "first"), (2, "second")] {
            assert_eq!(next.report()["calls"][0]["api"], id);
            next.acknowledge(Some(seq), None);
        }
        next.flush();
        let empty = Ledger::default();
        empty.recover(&path, b"test");
        assert_eq!(empty.report()["calls"], json!([]));
    }
    #[test]
    fn a_stream_open_across_rounds_is_journalled_in_each() {
        let path = std::env::temp_dir().join(format!("apim-usage-stream-{}", std::process::id()));
        let l = Ledger::default();
        l.recover(&path, b"test");
        let stream = l.admit("stream", None);
        l.report();
        l.acknowledge(Some(1), None);
        // The second round holds nothing but the stream. The process ends before it is acknowledged.
        assert_eq!(l.report()["calls"][0]["api"], "stream");
        l.flush();
        let next = Ledger::default();
        next.recover(&path, b"test");
        let recovered = next.report();
        assert_eq!(recovered["calls"][0]["api"], "stream");
        assert_eq!(recovered["lost"], false);
        next.acknowledge(Some(1), None);
        next.flush();
        std::mem::forget(stream);
    }
    #[test]
    fn a_disk_that_does_not_answer_holds_up_no_request() {
        let path = std::env::temp_dir().join(format!("apim-usage-stall-{}", std::process::id()));
        let l = Ledger::default();
        l.recover(&path, b"test");
        // Opening a FIFO nobody reads blocks, as a write to a stalled disk does.
        let mut open = path.into_os_string();
        open.push(".usage");
        let name = std::ffi::CString::new(open.clone().into_encoded_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        let started = std::time::Instant::now();
        for i in 0..=QUEUE + 1 {
            drop(l.admit(&i.to_string(), None));
        }
        let report = l.report();
        assert!(started.elapsed() < Duration::from_secs(4));
        // Every admission is still reported; the journal's own gap is what is signalled.
        assert_eq!(report["calls"].as_array().unwrap().len(), PAGE);
        assert_eq!(report["lost"], true);
        fs::remove_file(open).unwrap();
        std::mem::forget(l); // Its drop would wait for the disk.
    }
    #[test]
    fn smaller_pages_retry_all_calls() {
        let l = Ledger::default();
        for i in 0..PAGE {
            drop(l.admit(&i.to_string(), None))
        }
        let first = l.report();
        l.too_large();
        assert_eq!(l.report()["seq"], first["seq"]);
        assert_eq!(l.report()["more"], true);
        l.acknowledge(Some(1), None);
        assert!(l.backlog_ready());
        assert_eq!(l.report()["calls"].as_array().unwrap().len(), PAGE / 2);
        l.acknowledge(Some(2), None);
        assert!(!l.backlog_ready());
    }
    #[test]
    fn journal_with_a_different_identity_signals_loss() {
        let path = std::env::temp_dir().join(format!("apim-usage-rotated-{}", std::process::id()));
        let l = Ledger::default();
        l.recover(&path, b"test");
        drop(l.admit("first", None));
        drop(l);
        let next = Ledger::default();
        next.recover(&path, b"rotated");
        assert_eq!(next.report()["lost"], true);
        assert_eq!(next.report()["calls"], json!([]));
        next.acknowledge(Some(1), None);
    }
    #[test]
    fn bounded_pages_keep_the_original_check_and_signal_loss() {
        let l = Ledger::default();
        for i in 0..=LIMIT {
            drop(l.admit(&i.to_string(), None))
        }
        assert_eq!(l.report()["lost"], true);
        for seq in 1..=LIMIT / PAGE {
            assert_eq!(l.report()["check"], 0);
            assert_eq!(l.report()["more"], seq < LIMIT / PAGE);
            l.acknowledge(Some(seq as u64), Some(9));
        }
        assert_eq!(l.report()["check"], 9);
        assert_eq!(l.report()["lost"], false);
    }
}
