use crate::wire::MAX_LOGGED_BODY_BYTES;
use serde::{Serialize, Serializer};
use serde_json::Value;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, BufWriter, Write},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering::Relaxed},
    },
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};

/// Finished lines that may wait for the sink. An open request holds none of it: a slot kept from its arrival
/// made this a second ceiling on streams, and past it each request waited and went unlogged
/// (reports/gateway-capacity.md, 2026-12-23).
const LOG_QUEUE: usize = 4096;
const FILE_BUFFER: usize = 64 << 10;
const FULL_QUEUE_WAIT: std::time::Duration = std::time::Duration::from_millis(100);
/// How long the writer lets lines gather after it has caught up. Woken for every line, it cost each request two
/// thread switches and a write of its own (reports/gateway-capacity.md, 2026-12-23).
const GATHER: std::time::Duration = std::time::Duration::from_millis(5);

pub struct Queue {
    sender: mpsc::UnboundedSender<(Line, Option<OwnedSemaphorePermit>)>,
    room: Arc<Semaphore>,
}

impl Queue {
    /// The line of a request that `Log::reserve` admitted. It is never dropped, so a sink that stalled since can
    /// hold as many lines above `LOG_QUEUE` as there were requests open.
    pub fn send(&self, line: Line) {
        let room = self.room.clone().try_acquire_owned().ok();
        let _ = self.sender.send((line, room));
    }

    /// A line a request writes besides its own (`validation.failed`). False when the queue is full.
    pub fn try_send(&self, line: Line) -> bool {
        self.room
            .clone()
            .try_acquire_owned()
            .is_ok_and(|room| self.sender.send((line, Some(room))).is_ok())
    }
}

pub struct Log {
    queue: Arc<Queue>,
    pub lines: Arc<AtomicUsize>,
    pub errors: Arc<AtomicUsize>,
}

pub struct Line {
    pub value: Record,
    pub max_bytes: usize,
    pub keep: usize,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum Record {
    Request(Fields),
    Other(Value),
}

/// The members of a request's line in the order they were set. A JSON map here allocated and hashed some thirty
/// names for every request.
pub struct Fields(Vec<(&'static str, Value)>);

impl Fields {
    pub fn new() -> Self {
        Self(Vec::with_capacity(40))
    }

    pub fn get(&self, name: &str) -> Option<&Value> {
        self.0
            .iter()
            .find_map(|(key, value)| (*key == name).then_some(value))
    }

    pub fn set(&mut self, name: &'static str, value: impl Into<Value>) {
        let value = value.into();
        match self.0.iter_mut().find(|(key, _)| *key == name) {
            Some((_, held)) => *held = value,
            None => self.0.push((name, value)),
        }
    }
}

impl Serialize for Fields {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_map(self.0.iter().map(|(name, value)| (name, value)))
    }
}

impl Log {
    pub fn spawn(path: Option<PathBuf>) -> io::Result<(Self, tokio::task::JoinHandle<()>)> {
        let mut output = Output::new(path)?;
        let (sender, mut receiver) = mpsc::unbounded_channel();
        let queue = Arc::new(Queue {
            sender,
            room: Arc::new(Semaphore::new(LOG_QUEUE)),
        });
        let lines = Arc::new(AtomicUsize::new(0));
        let errors = Arc::new(AtomicUsize::new(0));
        let written = lines.clone();
        let failed = errors.clone();
        let task = tokio::task::spawn_blocking(move || {
            while let Some((mut line, mut _room)) = receiver.blocking_recv() {
                let mut processed = 0;
                let mut batch = 0;
                loop {
                    processed += 1;
                    match output.write(line) {
                        Ok(rotation) => {
                            batch += 1;
                            if let Some(error) = rotation {
                                record_error(&failed, error);
                            }
                        }
                        Err(error) => record_error(&failed, error),
                    }
                    if processed == 128 {
                        break;
                    }
                    match receiver.try_recv() {
                        Ok(next) => (line, _room) = next,
                        Err(_) => break,
                    }
                }
                match output.flush() {
                    Ok(()) => {
                        written.fetch_add(batch, Relaxed);
                    }
                    Err(error) => record_error(&failed, error),
                }
                if processed < 128 {
                    std::thread::sleep(GATHER);
                }
            }
        });
        Ok((
            Self {
                queue,
                lines,
                errors,
            },
            task,
        ))
    }

    /// Admits one request to the log. A stalled sink (a full disk, a blocked stdout pipe)
    /// must not park every request ahead of the instance concurrency limit, so a full queue waits
    /// briefly and then the request goes unlogged, counted as a sink error.
    pub async fn reserve(&self) -> Option<Arc<Queue>> {
        if self.queue.room.available_permits() == 0
            && tokio::time::timeout(FULL_QUEUE_WAIT, self.queue.room.acquire())
                .await
                .is_err()
        {
            self.errors.fetch_add(1, Relaxed);
            return None;
        }
        Some(self.queue.clone())
    }
}

fn record_error(errors: &AtomicUsize, error: io::Error) {
    let count = errors.fetch_add(1, Relaxed) + 1;
    if sink_report_due(count) {
        eprintln!("gateway access log sink failed ({count}): {error}");
    }
}

/// Whether the `count`th sink error is reported on stderr. A sink that fails on every line (a full disk)
/// would otherwise print once per line and flood the container log, so the first, second, fourth,
/// eighth ... errors are reported and the rest are only counted (`accessLog.errors` on `/healthz`).
/// Failed writes are reported on powers of two only, not every time; this is hardening, see
/// openspec/specs/gateway-qualification "A sink failure is reported on powers of two only".
pub(crate) fn sink_report_due(count: usize) -> bool {
    count.is_power_of_two()
}

enum Output {
    Stdout(BufWriter<io::Stdout>),
    File {
        path: PathBuf,
        /// `None` after a rotation that could not reopen the file: the next line tries again.
        writer: Option<BufWriter<File>>,
        bytes: u64,
    },
}

impl Output {
    fn new(path: Option<PathBuf>) -> io::Result<Self> {
        let Some(path) = path else {
            return Ok(Self::Stdout(BufWriter::with_capacity(
                FILE_BUFFER,
                io::stdout(),
            )));
        };
        if let Some(parent) = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            fs::create_dir_all(parent)?;
        }
        let writer = open(&path, false)?;
        let bytes = writer.get_ref().metadata()?.len();
        Ok(Self::File {
            path,
            writer: Some(writer),
            bytes,
        })
    }

    /// The error inside `Ok` is a rotation that failed: the line itself was written.
    fn write(&mut self, line: Line) -> io::Result<Option<io::Error>> {
        let mut bytes = serde_json::to_vec(&line.value)?;
        bytes.push(b'\n');
        match self {
            Self::Stdout(writer) => writer.write_all(&bytes).map(|()| None),
            Self::File {
                path,
                writer,
                bytes: size,
            } => {
                // rotation reopens the file whatever the renames did, and the line is
                // written anyway. A failed rotation is reported, not a reason to drop the line; before this
                // the `?` on the renames skipped the write, so a rotation that kept failing lost every line.
                let mut rotation = None;
                if let Some(full) = writer.as_mut().filter(|_| *size >= line.max_bytes as u64) {
                    full.flush()?;
                    rotation = rotate(path, line.keep).err();
                    // Opened before the old handle is let go. When it cannot be, this line still goes to the
                    // file it filled, and the handle is dropped: kept, every later line would rotate again
                    // and push the history out one generation at a time (review 2026-12-23, round 2).
                    match open(path, false) {
                        Ok(next) => {
                            // After a failed rotation this may be the full file still. It is given another
                            // round of its own, for the reason above: trying at every line moves the older
                            // files on at every line (review 2026-12-23, round 3).
                            *size = if rotation.is_some() {
                                0
                            } else {
                                next.get_ref().metadata()?.len()
                            };
                            *full = next;
                        }
                        Err(error) => {
                            full.write_all(&bytes)?;
                            full.flush()?;
                            *writer = None;
                            return Ok(Some(error));
                        }
                    }
                }
                let live = match writer {
                    Some(live) => live,
                    None => {
                        let next = open(path, false)?;
                        *size = next.get_ref().metadata()?.len();
                        writer.insert(next)
                    }
                };
                live.write_all(&bytes)?;
                *size += bytes.len() as u64;
                Ok(rotation)
            }
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            Self::Stdout(writer) => writer.flush(),
            Self::File { writer, .. } => writer.as_mut().map_or(Ok(()), |live| live.flush()),
        }
    }
}

fn open(path: &Path, truncate: bool) -> io::Result<BufWriter<File>> {
    use std::os::unix::fs::OpenOptionsExt;
    let file = OpenOptions::new()
        .mode(0o600)
        .create(true)
        .write(true)
        .append(!truncate)
        .truncate(truncate)
        .open(path)?;
    Ok(BufWriter::with_capacity(FILE_BUFFER, file))
}

/// `access.log` → `access.log.1` → … → `access.log.<keep>`, the oldest overwritten. With `keep: 0` the
/// live file is still renamed to `.1`; a rename rather than a truncate is what
/// the shipper needs (data-plane-gateway, "The file reaches its rotation size").
fn rotate(path: &Path, keep: usize) -> io::Result<()> {
    for n in (1..keep).rev() {
        rename_if_present(&generation(path, n), &generation(path, n + 1))?;
    }
    rename_if_present(path, &generation(path, 1))
}

fn generation(path: &Path, n: usize) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(format!(".{n}"));
    name.into()
}

fn rename_if_present(from: &Path, to: &Path) -> io::Result<()> {
    match fs::rename(from, to) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

pub fn redact_query(query: Option<&str>, own_key: Option<&str>) -> String {
    // What only a query uses for a credential, besides every name that is one in a body. Read apart, the two
    // lists disagreed, and `?client_secret=` was written down as sent (review 2026-12-23, round 3).
    const KEYS: &[&str] = &["auth", "code", "key", "sig", "signature"];
    let Some(query) = query.filter(|query| !query.is_empty()) else {
        return String::new();
    };
    let secret = |name: &str| {
        own_key.is_some_and(|own| name.eq_ignore_ascii_case(own))
            || KEYS.iter().any(|key| name.eq_ignore_ascii_case(key))
            || credential(name)
    };
    if !form_urlencoded::parse(query.as_bytes()).any(|(key, _)| secret(&key)) {
        return format!("?{query}");
    }
    let mut rendered = form_urlencoded::Serializer::new(String::new());
    for (key, value) in form_urlencoded::parse(query.as_bytes()) {
        rendered.append_pair(&key, if secret(&key) { "***" } else { &value });
    }
    format!("?{}", rendered.finish())
}

pub struct Excerpt {
    prefix: Vec<u8>,
    total: usize,
    limit: usize,
}

impl Excerpt {
    pub fn body() -> Self {
        Self::new(MAX_LOGGED_BODY_BYTES)
    }
    pub fn new(limit: usize) -> Self {
        Self {
            prefix: Vec::new(),
            total: 0,
            limit,
        }
    }

    pub fn extend(&mut self, data: &[u8]) {
        self.total = self.total.saturating_add(data.len());
        let take = data.len().min(self.limit - self.prefix.len());
        self.prefix.extend_from_slice(&data[..take]);
    }

    pub fn complete(&self) -> Option<&[u8]> {
        (self.prefix.len() == self.total).then_some(&self.prefix)
    }

    pub fn decoded(&self, coding: crate::ContentEncoding, limit: usize) -> Option<Self> {
        // A preview is optional. Limit concurrent decoding when a format needs a large window.
        static LARGE_PREVIEW: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _large_preview = if coding.scratch() > 0 {
            Some(LARGE_PREVIEW.try_lock().ok()?)
        } else {
            None
        };
        let mut bytes = Vec::new();
        let result = coding.decode_prefix(&self.prefix, limit + 1, &mut bytes);
        let incomplete = result
            .as_ref()
            .is_err_and(|error| error.kind() == io::ErrorKind::UnexpectedEof);
        if result.is_err() && (!incomplete || bytes.is_empty()) {
            return None;
        }
        let mut preview = Self::new(limit);
        preview.extend(&bytes);
        if incomplete || self.complete().is_none() {
            preview.total = preview.total.max(preview.prefix.len() + 1);
        }
        Some(preview)
    }

    pub fn logged(&self) -> (String, bool) {
        let prefix = &self.prefix[..self.prefix.len().min(MAX_LOGGED_BODY_BYTES)];
        let mut text = redact_body(&String::from_utf8_lossy(prefix));
        let truncated = self.complete().is_none()
            || self.total > MAX_LOGGED_BODY_BYTES
            || text.len() > MAX_LOGGED_BODY_BYTES;
        if text.len() > MAX_LOGGED_BODY_BYTES {
            let end = text.floor_char_boundary(MAX_LOGGED_BODY_BYTES);
            text.truncate(end);
        }
        (text, truncated)
    }
}

/// Whether a member, element, attribute or form field of this name holds a credential. `client_secret`,
/// `client-secret` and `clientSecret` are one name.
fn credential(name: &str) -> bool {
    const KEYS: &[&str] = &[
        "password",
        "passwd",
        "pwd",
        "secret",
        "token",
        "accesstoken",
        "refreshtoken",
        "idtoken",
        "apikey",
        "xapikey",
        "subscriptionkey",
        "authorization",
        "clientsecret",
        "privatekey",
    ];
    let name: String = name
        .chars()
        .filter(|c| !matches!(c, '_' | '-'))
        .map(|c| c.to_ascii_lowercase())
        .collect();
    KEYS.contains(&name.as_str())
}

/// Hides the credentials in a captured body, whatever its format: the capture is a fragment, and its media
/// type is what the sender said it is, so every form is looked for in every body. The three passes over-match,
/// which is the safe direction here (review 2026-12-23 §M11).
pub fn redact_body(text: &str) -> String {
    redact_elements(&redact_assignments(&redact_members(text)))
}

/// Copies `text` with each byte range that `next` finds from a position on replaced by a marker.
fn redact(text: &str, mut next: impl FnMut(usize) -> Option<(usize, usize)>) -> String {
    let mut rendered = String::new();
    let mut keep = 0;
    while let Some((start, end)) = next(keep) {
        rendered.push_str(&text[keep..start]);
        rendered.push_str("***");
        keep = end;
    }
    rendered.push_str(&text[keep..]);
    rendered
}

/// `name=value` of a form body, and `name="value"` of an XML attribute.
fn redact_assignments(text: &str) -> String {
    let bytes = text.as_bytes();
    let blank = |from: usize| {
        from + bytes[from..]
            .iter()
            .take_while(|b| b.is_ascii_whitespace())
            .count()
    };
    redact(text, |from| {
        for equals in memchr::memchr_iter(b'=', &bytes[from..]).map(|offset| from + offset) {
            let before = text[from..equals].trim_ascii_end();
            // A form encodes what a name may not hold, and an XML name may carry a prefix.
            let start = before
                .bytes()
                .rposition(|b| {
                    !(b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'%' | b'.'))
                })
                .map_or(0, |index| index + 1);
            let name = percent_encoding::percent_decode_str(&before[start..]).decode_utf8_lossy();
            if !credential(&name) {
                continue;
            }
            let quoted = blank(equals + 1);
            if let Some(&quote) = bytes.get(quoted).filter(|b| matches!(b, b'"' | b'\'')) {
                let end = memchr::memchr(quote, &bytes[quoted + 1..])
                    .map_or(bytes.len(), |offset| quoted + 1 + offset);
                return Some((quoted + 1, end));
            }
            // Not at a space: a form sent unencoded has them in the name and the value alike.
            let end = bytes[equals + 1..]
                .iter()
                .position(|b| matches!(b, b'&' | b'<' | b'"' | b'\r' | b'\n'))
                .map_or(bytes.len(), |offset| equals + 1 + offset);
            return Some((equals + 1, end));
        }
        None
    })
}

/// The content of an XML element, up to its end tag or the end of the fragment.
fn redact_elements(text: &str) -> String {
    let bytes = text.as_bytes();
    redact(text, |from| {
        for open in memchr::memchr_iter(b'<', &bytes[from..]).map(|offset| from + offset) {
            let name = &text[open + 1..];
            let name = &name[..name
                .find(|c: char| c.is_whitespace() || matches!(c, '>' | '/' | '<'))
                .unwrap_or(name.len())];
            if !credential(name.rsplit(':').next().unwrap_or(name)) {
                continue;
            }
            // The tag's own end, which a quoted attribute value may hide.
            let mut quote = None;
            let Some(close) = bytes[open..].iter().position(|&b| match quote {
                Some(open) => {
                    if b == open {
                        quote = None;
                    }
                    false
                }
                None if matches!(b, b'"' | b'\'') => {
                    quote = Some(b);
                    false
                }
                None => b == b'>',
            }) else {
                // The fragment ends inside the tag and holds no content, unless it is a quote that never ends:
                // then everything after it may be some.
                return quote.map(|_| (open + 1 + name.len(), bytes.len()));
            };
            let content = open + close + 1;
            if bytes[content - 2] == b'/' {
                continue;
            }
            let end = memchr::memmem::find(&bytes[content..], format!("</{name}").as_bytes())
                .map_or(bytes.len(), |offset| content + offset);
            return Some((content, end));
        }
        None
    })
}

fn redact_members(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut rendered = String::new();
    let (mut cursor, mut keep) = (0, 0);
    while let Some(start) = memchr::memchr(b'"', &bytes[cursor..]).map(|offset| cursor + offset) {
        let Some(end) = string_end(bytes, start) else {
            break;
        };
        cursor = end;
        let separator = end
            + bytes[end..]
                .iter()
                .take_while(|b| b.is_ascii_whitespace())
                .count();
        if bytes.get(separator) != Some(&b':') || text[start..end].len() > 256 {
            continue;
        }
        let Ok(name) = serde_json::from_str::<String>(&text[start..end]) else {
            continue;
        };
        if !credential(&name) {
            continue;
        }
        let after = separator + 1;
        let value = after
            + bytes[after..]
                .iter()
                .take_while(|b| b.is_ascii_whitespace())
                .count();
        rendered.push_str(&text[keep..value]);
        rendered.push_str("\"***\"");
        cursor = value_end(bytes, value);
        keep = cursor;
    }
    rendered.push_str(&text[keep..]);
    rendered
}

fn string_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start + 1;
    while let Some(&b) = bytes.get(i) {
        i += 1;
        match b {
            b'\\' => i += 1,
            b'"' => return Some(i),
            _ => {}
        }
    }
    None
}

fn value_end(bytes: &[u8], start: usize) -> usize {
    if bytes.get(start) == Some(&b'"') {
        return string_end(bytes, start).unwrap_or(bytes.len());
    }
    let mut depth = 0usize;
    let mut i = start;
    while let Some(&b) = bytes.get(i) {
        match b {
            b'"' => {
                i = string_end(bytes, i).unwrap_or(bytes.len());
                continue;
            }
            b'[' | b'{' => depth += 1,
            b',' | b'}' | b']' if depth == 0 => break,
            b'}' | b']' => depth -= 1,
            _ => {}
        }
        i += 1;
    }
    i
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gzip_preview_is_bounded_and_redacted() {
        let payload = format!(
            "{{\"password\":\"hidden\",\"payload\":\"{}\"}}",
            "x".repeat(10_000)
        );
        let mut writer = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        writer.write_all(payload.as_bytes()).unwrap();
        let wire = writer.finish().unwrap();
        let mut excerpt = Excerpt::new(64 << 10);
        excerpt.extend(&wire);
        let (body, truncated) = excerpt
            .decoded(crate::ContentEncoding::Gzip, MAX_LOGGED_BODY_BYTES)
            .unwrap()
            .logged();
        assert!(truncated);
        assert!(body.len() <= MAX_LOGGED_BODY_BYTES);
        assert!(!body.contains("hidden"));
        assert!(body.contains("payload"));
    }

    #[test]
    fn redacts_form_fields_and_xml_as_it_does_json() {
        for (body, kept) in [
            (
                "grant_type=password&client_secret=hush&scope=read",
                "scope=read",
            ),
            ("client%5Fsecret=hush%20hush", "client%5Fsecret"),
            ("user=ann&password=hush", "user=ann"),
            ("client_secret= hush&scope=read", "scope=read"),
            ("password=my hush\nuser=ann", "user=ann"),
            ("client_secret =hush", "client_secret"),
            ("<a><Password>hush</Password><b>kept</b></a>", "<b>kept</b>"),
            (
                "<w:Password Type=\"x>y\">hush</w:Password><w:Nonce>kept</w:Nonce>",
                "<w:Nonce>kept</w:Nonce>",
            ),
            (
                "<a><clientSecret><![CDATA[hush]]></clientSecret><b>kept</b>",
                "<b>kept</b>",
            ),
            ("<login password = 'hush hush' user='kept'/>", "user='kept'"),
            // Cut off by the capture limit: inside the value, and inside the end tag.
            ("<user>kept</user><token>hush", "kept"),
            ("user=kept&token=hush", "user=kept"),
            // A quote that never ends does not end the search either (round 4).
            (
                "<a>kept</a><Secret note=\"open>hush</Secret><Token>hush</Token>",
                "kept",
            ),
            (r#"{"clientSecret":"hush","note":"kept"}"#, "kept"),
        ] {
            let shown = redact_body(body);
            assert!(!shown.contains("hush"), "{shown}");
            assert!(shown.contains("***") && shown.contains(kept), "{shown}");
        }
        for plain in [
            "sort_key=public&page=2",
            "<Tokens>3</Tokens><token/>",
            "<token",
            r#"{"sort_key":"a=b"}"#,
        ] {
            assert_eq!(redact_body(plain), plain);
        }
    }

    #[test]
    fn redacts_escaped_keys_non_strings_and_truncated_values() {
        let original = r#"{"pass\u0077ord":"private","sort_key":"public","token":{"inner":["private"]},"apiKey":"private"#;
        let result = redact_body(original);
        assert!(!result.contains("private"), "{result}");
        assert!(result.contains("public"));
        assert_eq!(result.matches("***").count(), 3);
        let query = redact_query(
            Some("ApiKey=abc&custom%5Fkey=abc&sort_key=public"),
            Some("custom_key"),
        );
        assert!(!query.contains("abc"));
        assert!(query.contains("sort_key=public"));
        for name in [
            "client_secret",
            "clientSecret",
            "access-token",
            "accessToken",
            "x-api-key",
            "private_key",
            "Code",
            "subscription-key",
            "sig",
        ] {
            let query = redact_query(Some(&format!("{name}=hush&page=2")), None);
            assert!(
                !query.contains("hush") && query.ends_with("page=2"),
                "{query}"
            );
        }
    }

    #[test]
    fn a_rotation_that_cannot_move_the_file_keeps_its_line_and_the_older_files() {
        let folder = std::env::temp_dir().join(format!("apim-rotation-{}", std::process::id()));
        let path = folder.join("access.log");
        let mut output = Output::new(Some(path.clone())).unwrap();
        let mut write = |text: &str| {
            let value = serde_json::json!(text);
            let line = Line {
                value: Record::Other(value),
                max_bytes: 8,
                keep: 3,
            };
            output.write(line).unwrap().is_some()
        };
        assert!(!write("first line"));
        // A folder that holds something cannot be renamed over, so every rename to `.1` fails.
        fs::create_dir_all(folder.join("access.log.1/held")).unwrap();
        fs::write(folder.join("access.log.2"), "older").unwrap();
        fs::create_dir_all(folder.join("access.log.3/held")).unwrap();
        assert!(write("a"));
        // Not tried again until another round of lines is written.
        assert!(!write("b"));
        output.flush().unwrap();
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "\"first line\"\n\"a\"\n\"b\"\n"
        );
        assert_eq!(
            fs::read_to_string(folder.join("access.log.2")).unwrap(),
            "older"
        );
        fs::remove_dir_all(&folder).unwrap();
    }
}
