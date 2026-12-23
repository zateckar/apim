use std::{
    fs::{self, File, OpenOptions},
    io::{self, ErrorKind},
    os::{
        fd::AsRawFd,
        unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    },
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::net::{UnixListener, UnixStream};

pub struct UnixIngress {
    listener: UnixListener,
    path: PathBuf,
    identity: (u64, u64),
    _lock: File,
}

impl UnixIngress {
    pub async fn bind(path: PathBuf) -> io::Result<Self> {
        let parent = path
            .parent()
            .filter(|_| path.is_absolute())
            .ok_or_else(|| {
                io::Error::new(
                    ErrorKind::InvalidInput,
                    "DP_UNIX_SOCKET needs an absolute socket path",
                )
            })?;
        let directory = fs::metadata(parent)?;
        // SAFETY: geteuid takes no arguments and returns the process identity.
        let uid = unsafe { libc::geteuid() };
        if !directory.is_dir() || directory.uid() != uid || directory.mode() & 0o027 != 0 {
            return Err(io::Error::new(
                ErrorKind::PermissionDenied,
                "DP_UNIX_SOCKET needs a gateway-owned directory with no group write or other access",
            ));
        }
        let lock = lock_path(&path, uid)?;
        let listener = match UnixListener::bind(&path) {
            Ok(listener) => listener,
            Err(error) if error.kind() == ErrorKind::AddrInUse => {
                let stale = fs::symlink_metadata(&path)?;
                let identity = (stale.dev(), stale.ino());
                if stale.uid() != uid || !stale.file_type().is_socket() {
                    return Err(error);
                }
                let connection =
                    tokio::time::timeout(Duration::from_secs(1), UnixStream::connect(&path)).await;
                if !matches!(connection, Ok(Err(ref err)) if err.kind() == ErrorKind::ConnectionRefused)
                    || !is_bound_socket(&path, identity)
                {
                    return Err(error);
                }
                fs::remove_file(&path)?;
                UnixListener::bind(&path)?
            }
            Err(error) => return Err(error),
        };
        let metadata = fs::symlink_metadata(&path)?;
        let ingress = Self {
            listener,
            path,
            identity: (metadata.dev(), metadata.ino()),
            _lock: lock,
        };
        fs::set_permissions(&ingress.path, fs::Permissions::from_mode(0o660))?;
        Ok(ingress)
    }

    pub async fn accept(&self) -> io::Result<UnixStream> {
        self.listener.accept().await.map(|(socket, _)| socket)
    }
}

fn lock_path(path: &Path, uid: u32) -> io::Result<File> {
    let mut name = path.as_os_str().to_os_string();
    name.push(".lock");
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(name)?;
    let metadata = lock.metadata()?;
    if !metadata.is_file() || metadata.uid() != uid || metadata.mode() & 0o077 != 0 {
        return Err(io::Error::new(
            ErrorKind::PermissionDenied,
            "Unsafe Unix socket lock file",
        ));
    }
    // SAFETY: the live File owns a valid descriptor for the lifetime of the lock.
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(lock)
}

impl Drop for UnixIngress {
    fn drop(&mut self) {
        if is_bound_socket(&self.path, self.identity) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn is_bound_socket(path: &Path, identity: (u64, u64)) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| {
        metadata.file_type().is_socket() && (metadata.dev(), metadata.ino()) == identity
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{os::unix::fs::DirBuilderExt, time::SystemTime};

    #[tokio::test]
    async fn recovers_a_stale_socket_but_preserves_live_and_unrelated_paths() {
        let unique = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory =
            std::env::temp_dir().join(format!("apim-socket-{}-{unique}", std::process::id()));
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&directory)
            .unwrap();
        let socket = directory.join("gateway.sock");
        fs::write(&socket, b"preserve").unwrap();
        assert!(UnixIngress::bind(socket.clone()).await.is_err());
        assert_eq!(fs::read(&socket).unwrap(), b"preserve");
        fs::remove_file(&socket).unwrap();

        let listener = UnixListener::bind(&socket).unwrap();
        assert!(UnixIngress::bind(socket.clone()).await.is_err());
        assert!(UnixStream::connect(&socket).await.is_ok());
        drop(listener);
        let restored = UnixIngress::bind(socket.clone()).await.unwrap();
        assert!(UnixStream::connect(&socket).await.is_ok());
        assert!(UnixIngress::bind(socket.clone()).await.is_err());
        drop(restored);
        assert!(!socket.exists());
        fs::remove_file(directory.join("gateway.sock.lock")).unwrap();
        fs::remove_dir(directory).unwrap();
    }
}
