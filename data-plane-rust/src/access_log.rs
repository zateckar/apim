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
use tokio::sync::mpsc;

const MAX_LOGGED_BODY_BYTES: usize = 8192;
const LOG_QUEUE: usize = 4096;
const FILE_BUFFER: usize = 64 << 10;
const FULL_QUEUE_WAIT: std::time::Duration = std::time::Duration::from_millis(100);

pub struct Log {
    sender: mpsc::Sender<Line>,
    pub lines: Arc<AtomicUsize>,
    pub errors: Arc<AtomicUsize>,
}

pub struct Line {
    pub value: Value,
    pub max_bytes: usize,
    pub keep: usize,
}

impl Log {
    pub fn spawn(path: Option<PathBuf>) -> io::Result<(Self, tokio::task::JoinHandle<()>)> {
        let mut output = Output::new(path)?;
        let (sender, mut receiver) = mpsc::channel::<Line>(LOG_QUEUE);
        let lines = Arc::new(AtomicUsize::new(0));
        let errors = Arc::new(AtomicUsize::new(0));
        let written = lines.clone();
        let failed = errors.clone();
        let task = tokio::task::spawn_blocking(move || {
            while let Some(mut line) = receiver.blocking_recv() {
                let mut processed = 0;
                let mut batch = 0;
                loop {
                    processed += 1;
                    match output.write(line) {
                        Ok(()) => batch += 1,
                        Err(error) => record_error(&failed, error),
                    }
                    if processed == 128 {
                        break;
                    }
                    match receiver.try_recv() {
                        Ok(next) => line = next,
                        Err(_) => break,
                    }
                }
                match output.flush() {
                    Ok(()) => {
                        written.fetch_add(batch, Relaxed);
                    }
                    Err(error) => record_error(&failed, error),
                }
            }
        });
        Ok((
            Self {
                sender,
                lines,
                errors,
            },
            task,
        ))
    }

    /// A second way into the queue, for lines a request writes besides its own: the
    /// `validation.failed` records (`exchange::Exchange::observe`). Those are sent without
    /// waiting, and a full queue counts them as sink errors rather than delaying the request.
    pub fn sender(&self) -> mpsc::Sender<Line> {
        self.sender.clone()
    }

    /// Reserves a queue slot for one line. A stalled sink (a full disk, a blocked stdout pipe)
    /// must not park every request ahead of the instance concurrency limit, so a full queue waits
    /// briefly and then drops the line, counting it as a sink error.
    pub async fn reserve(&self) -> Option<mpsc::OwnedPermit<Line>> {
        match self.sender.clone().try_reserve_owned() {
            Ok(permit) => Some(permit),
            Err(mpsc::error::TrySendError::Closed(_)) => None,
            Err(mpsc::error::TrySendError::Full(sender)) => {
                match tokio::time::timeout(FULL_QUEUE_WAIT, sender.reserve_owned()).await {
                    Ok(Ok(permit)) => Some(permit),
                    Ok(Err(_)) => None,
                    Err(_) => {
                        self.errors.fetch_add(1, Relaxed);
                        None
                    }
                }
            }
        }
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
/// The Bun gateway prints every failed write (`data-plane/src/accesslog.ts`); this is hardening, see
/// openspec/specs/rust-gateway-qualification "A sink failure is reported on powers of two only".
pub(crate) fn sink_report_due(count: usize) -> bool {
    count.is_power_of_two()
}

enum Output {
    Stdout(BufWriter<io::Stdout>),
    File {
        path: PathBuf,
        writer: BufWriter<File>,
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
            writer,
            bytes,
        })
    }

    fn write(&mut self, line: Line) -> io::Result<()> {
        let mut bytes = serde_json::to_vec(&line.value)?;
        bytes.push(b'\n');
        match self {
            Self::Stdout(writer) => writer.write_all(&bytes),
            Self::File {
                path,
                writer,
                bytes: size,
            } => {
                // accesslog.ts `rotate`: the file is reopened whatever the renames did, and the line is
                // written anyway. A failed rotation is reported, not a reason to drop the line; before this
                // the `?` on the renames skipped the write, so a rotation that kept failing lost every line.
                let mut rotation = Ok(());
                if *size >= line.max_bytes as u64 {
                    writer.flush()?;
                    rotation = rotate(path, line.keep);
                    *writer = open(path, false)?;
                    *size = writer.get_ref().metadata()?.len();
                }
                writer.write_all(&bytes)?;
                *size += bytes.len() as u64;
                rotation
            }
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            Self::Stdout(writer) => writer.flush(),
            Self::File { writer, .. } => writer.flush(),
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
/// live file is still renamed to `.1`, as `accesslog.ts` does; a rename rather than a truncate is what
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
    const KEYS: &[&str] = &[
        "access_token",
        "api_key",
        "apikey",
        "auth",
        "code",
        "id_token",
        "key",
        "password",
        "refresh_token",
        "secret",
        "sig",
        "signature",
        "subscription_key",
        "token",
    ];
    let Some(query) = query.filter(|query| !query.is_empty()) else {
        return String::new();
    };
    let secret = |name: &str| {
        own_key.is_some_and(|own| name.eq_ignore_ascii_case(own))
            || KEYS.iter().any(|key| name.eq_ignore_ascii_case(key))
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

pub fn redact_body(text: &str) -> String {
    const KEYS: &[&str] = &[
        "password",
        "passwd",
        "pwd",
        "secret",
        "token",
        "access_token",
        "refresh_token",
        "id_token",
        "apikey",
        "api_key",
        "authorization",
        "client_secret",
        "private_key",
    ];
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
        if !KEYS.iter().any(|key| name.eq_ignore_ascii_case(key)) {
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
    }
}
