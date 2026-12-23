//! SHA-256 digests as the hexadecimal the configuration, the caches and the certificate headers write.
//! `sha2` returns a plain array of bytes, which has no hexadecimal form of its own.

use sha2::{Digest as _, Sha256};
use std::fmt;

/// A SHA-256 digest that formats with `{:x}` and `{:X}`.
pub(crate) struct Digest([u8; 32]);

/// The digest of `bytes`.
pub(crate) fn sha256(bytes: impl AsRef<[u8]>) -> Digest {
    Digest(Sha256::digest(bytes.as_ref()).into())
}

impl From<Sha256> for Digest {
    fn from(hash: Sha256) -> Self {
        Self(hash.finalize().into())
    }
}

impl Digest {
    /// One `write_str` of the whole text: every request with a key hashes one (`policies.rs`).
    fn write(&self, f: &mut fmt::Formatter<'_>, digits: &[u8; 16]) -> fmt::Result {
        let mut text = [0; 64];
        for (pair, byte) in text.as_chunks_mut::<2>().0.iter_mut().zip(self.0) {
            pair[0] = digits[usize::from(byte >> 4)];
            pair[1] = digits[usize::from(byte & 15)];
        }
        f.write_str(std::str::from_utf8(&text).expect("hexadecimal digits are ASCII"))
    }
}

impl fmt::LowerHex for Digest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.write(f, b"0123456789abcdef")
    }
}

impl fmt::UpperHex for Digest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.write(f, b"0123456789ABCDEF")
    }
}

#[test]
fn a_digest_is_written_in_either_case() {
    let empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    assert_eq!(format!("{:x}", sha256("")), empty);
    assert_eq!(format!("{:X}", sha256("")), empty.to_uppercase());
}
