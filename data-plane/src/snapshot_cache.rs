use base64::{Engine as _, display::Base64Display, engine::general_purpose::STANDARD};
use bytes::Bytes;
use ring::hmac;
use serde::{Deserialize, Serialize, Serializer};
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, BufWriter, Read, Seek, SeekFrom, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::Arc,
};

const MAGIC: &[u8] = b"APIM Rust cache 1\0";
const TAG_SIZE: usize = 32;
const FILE_LIMIT: u64 = 1024 << 20;
pub const CONFIG_LIMIT: usize = 512 << 20;
pub const ARTIFACT_LIMIT: usize = 64 << 20;

pub type Assets = HashMap<String, Bytes>;

#[derive(Clone)]
pub struct SnapshotCache(Arc<Inner>);

struct Inner {
    path: PathBuf,
    temporary: PathBuf,
    key: hmac::Key,
    _lock: File,
}

#[derive(Deserialize)]
pub struct Saved<'a> {
    #[serde(borrow)]
    pub config: &'a RawValue,
    #[serde(borrow)]
    assets: HashMap<&'a str, &'a str>,
}

impl Saved<'_> {
    pub fn asset(&self, key: &str, cap: usize) -> io::Result<Bytes> {
        let encoded = self.assets.get(key).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "saved snapshot is missing an asset",
            )
        })?;
        if encoded.len() > cap.div_ceil(3) * 4 {
            return Err(invalid("saved snapshot asset exceeds its limit"));
        }
        let value = STANDARD
            .decode(encoded)
            .map_err(|_| invalid("invalid saved snapshot asset"))?;
        if value.len() > cap {
            return Err(invalid("saved snapshot asset exceeds its limit"));
        }
        Ok(value.into())
    }
}

#[derive(Serialize)]
struct ToSave<'a> {
    config: &'a RawValue,
    assets: HashMap<&'a str, Encoded<'a>>,
}

struct Encoded<'a>(&'a [u8]);

impl Serialize for Encoded<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(&Base64Display::new(self.0, &STANDARD))
    }
}

impl SnapshotCache {
    pub fn new(path: PathBuf, url: &str, name: &str, token: &[u8]) -> io::Result<Self> {
        let filename = path
            .file_name()
            .ok_or_else(|| invalid("invalid snapshot cache path"))?;
        let root = parent(&path);
        DirBuilder::new().mode(0o700).recursive(true).create(root)?;
        if fs::metadata(root)?.permissions().mode() & 0o077 != 0 {
            eprintln!("snapshot cache directory is accessible to other users");
        }
        let mut lock_path = filename.to_os_string();
        lock_path.push(".lock");
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(root.join(lock_path))?;
        lock.try_lock().map_err(io::Error::other)?;
        let mut temporary = filename.to_os_string();
        temporary.push(".tmp");
        let temporary = root.join(temporary);
        match fs::remove_file(&temporary) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        let mut binding = Sha256::new();
        binding.update(b"APIM Rust snapshot cache v1");
        for field in [url.as_bytes(), name.as_bytes(), token] {
            binding.update((field.len() as u64).to_le_bytes());
            binding.update(field);
        }
        Ok(Self(Arc::new(Inner {
            temporary,
            path,
            key: hmac::Key::new(hmac::HMAC_SHA256, &binding.finalize()),
            _lock: lock,
        })))
    }

    /// Whether anything is saved. Not whether it can be served: only `read` and what follows it say that.
    pub fn exists(&self) -> bool {
        self.0.path.exists()
    }

    pub async fn read(&self) -> io::Result<Option<Vec<u8>>> {
        let this = self.clone();
        tokio::task::spawn_blocking(move || {
            let file = match OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&this.0.path)
            {
                Ok(file) => file,
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
                Err(error) => return Err(error),
            };
            let metadata = file.metadata()?;
            if !metadata.is_file() || metadata.len() > FILE_LIMIT {
                return Err(invalid("invalid snapshot cache size or file type"));
            }
            let mut raw = Vec::new();
            file.take(FILE_LIMIT + 1).read_to_end(&mut raw)?;
            let header = MAGIC.len() + TAG_SIZE;
            if raw.len() < header || raw.len() as u64 > FILE_LIMIT || !raw.starts_with(MAGIC) {
                return Err(invalid("invalid snapshot cache header"));
            }
            hmac::verify(&this.0.key, &raw[header..], &raw[MAGIC.len()..header])
                .map_err(|_| invalid("snapshot cache authentication failed"))?;
            Ok(Some(raw))
        })
        .await
        .map_err(io::Error::other)?
    }

    pub fn decode(raw: &[u8]) -> io::Result<Saved<'_>> {
        serde_json::from_slice(&raw[MAGIC.len() + TAG_SIZE..]).map_err(io::Error::other)
    }

    pub async fn write(&self, config: Box<RawValue>, assets: Assets) -> io::Result<()> {
        let this = self.clone();
        tokio::task::spawn_blocking(move || {
            let bytes = assets
                .values()
                .try_fold(config.get().len(), |total, asset| {
                    total.checked_add(asset.len().div_ceil(3) * 4)
                })
                .ok_or_else(|| invalid("snapshot cache size overflow"))?;
            if config.get().len() > CONFIG_LIMIT || bytes as u64 > FILE_LIMIT - (1 << 20) {
                return Err(invalid("snapshot cache exceeds its storage limit"));
            }
            let result = this.0.write(&config, &assets);
            if result.is_err() {
                let _ = fs::remove_file(&this.0.temporary);
            }
            result
        })
        .await
        .map_err(io::Error::other)?
    }

    pub async fn invalidate(&self) -> io::Result<()> {
        let this = self.clone();
        tokio::task::spawn_blocking(move || match fs::remove_file(&this.0.path) {
            Ok(()) => File::open(parent(&this.0.path))?.sync_all(),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        })
        .await
        .map_err(io::Error::other)?
    }
}

impl Inner {
    fn write(&self, config: &RawValue, assets: &Assets) -> io::Result<()> {
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&self.temporary)?;
        file.write_all(MAGIC)?;
        file.write_all(&[0; TAG_SIZE])?;
        let mut digest = hmac::Context::with_key(&self.key);
        {
            let mut output = BufWriter::new(Signed {
                file: &mut file,
                digest: &mut digest,
            });
            let assets = assets
                .iter()
                .map(|(key, value)| (key.as_str(), Encoded(value)))
                .collect();
            serde_json::to_writer(&mut output, &ToSave { config, assets })
                .map_err(io::Error::other)?;
            output.flush()?;
        }
        if file.stream_position()? > FILE_LIMIT {
            return Err(invalid("snapshot cache exceeds its storage limit"));
        }
        file.seek(SeekFrom::Start(MAGIC.len() as u64))?;
        file.write_all(digest.sign().as_ref())?;
        file.sync_all()?;
        fs::rename(&self.temporary, &self.path)?;
        File::open(parent(&self.path))?.sync_all()
    }
}

struct Signed<'a> {
    file: &'a mut File,
    digest: &'a mut hmac::Context,
}

impl Write for Signed<'_> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        let written = self.file.write(data)?;
        self.digest.update(&data[..written]);
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

fn parent(path: &Path) -> &Path {
    path.parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cache_requires_the_same_gateway_token_and_rejects_changed_bytes() {
        let dir = std::env::temp_dir().join(format!(
            "apim-rust-cache-test-{}-{}",
            std::process::id(),
            time::OffsetDateTime::now_utc().unix_timestamp_nanos()
        ));
        let path = dir.join("config.json");
        let make =
            |token: &[u8]| SnapshotCache::new(path.clone(), "https://control", "instance", token);
        let cache = make(b"initial").unwrap();
        let config = RawValue::from_string(r#"{"digest":"original"}"#.into()).unwrap();
        let artifacts =
            Assets::from([("schema".into(), Bytes::from_static(b" \"exact bytes\"\n"))]);
        cache.write(config, artifacts).await.unwrap();
        let raw = cache.read().await.unwrap().unwrap();
        let saved = SnapshotCache::decode(&raw).unwrap();
        assert_eq!(saved.config.get(), r#"{"digest":"original"}"#);
        assert_eq!(saved.asset("schema", 128).unwrap(), " \"exact bytes\"\n");
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(
            make(b"initial").is_err(),
            "a second gateway must not share the writer"
        );
        drop(cache);

        let wrong = make(b"rotated").unwrap();
        assert!(wrong.read().await.is_err());
        drop(wrong);

        let cache = make(b"initial").unwrap();
        let mut tampered = raw;
        *tampered.last_mut().unwrap() ^= 1;
        fs::write(&path, tampered).unwrap();
        assert!(cache.read().await.is_err());
        cache.invalidate().await.unwrap();
        assert!(cache.read().await.unwrap().is_none());
        drop(cache);
        fs::remove_dir_all(dir).unwrap();
    }
}
