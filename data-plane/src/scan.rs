//! Byte-class scans for the body validators.
//!
//! The shape follows simdutf8 (rusticstuff/simdutf8, after Keiser & Lemire, "Validating UTF-8 In
//! Less Than One Instruction Per Byte") and modulovalue's "Vectorizing ASCII decoding": read 64
//! bytes as four SSE2 vectors, OR their classes together and branch once per block rather than
//! once per vector; stay on an ASCII-only loop until the first block that needs more, and resume
//! the slower check from that block instead of from the start; and run a short tail through the
//! same block code from a padded copy instead of a second, scalar loop. UTF-8 itself is checked by
//! simdutf8, which picks AVX2 or SSE4.2 at run time. Czech text, one byte in eight non-ASCII, left
//! every earlier scan on its per-character fallback: 5x slower for JSON, 12x for XML text.
//!
//! The scans are fixed to SSE2 because every x86_64 target has it and it needs no run-time
//! dispatch, which would cost more than it saves on strings of a few hundred bytes. Elsewhere
//! they compile to the plain loops the baseline mode uses.

/// The UTF-8 text in `bytes`, validated by simdutf8. Callers never need the error position.
pub fn utf8(bytes: &[u8]) -> Option<&str> {
    simdutf8::basic::from_utf8(bytes).ok()
}

/// Where a JSON string body stops: the offset of its first quote, backslash or control byte, and
/// whether every byte before it is ASCII. `None` when the input ends first.
pub fn json_string_stop(text: &[u8]) -> Option<(usize, bool)> {
    #[cfg(all(target_arch = "x86_64", target_feature = "sse2"))]
    // SAFETY: compiled only for targets that enable SSE2.
    return unsafe { sse2::json_string_stop(text) };
    #[cfg(not(all(target_arch = "x86_64", target_feature = "sse2")))]
    {
        let stop = text
            .iter()
            .position(|&b| matches!(b, b'"' | b'\\' | 0..=0x1f))?;
        Some((stop, text[..stop].is_ascii()))
    }
}

/// The length of the longest prefix of `bytes`, in whole 64-byte blocks or all of it, that is
/// ASCII with no control byte but tab, line feed and carriage return: XML text that needs no
/// decoding. A pretty-printed document has one of those three in most blocks, so they are
/// excluded in the vector rather than sending the block to a bytewise check.
pub fn xml_ascii_prefix(bytes: &[u8]) -> usize {
    #[cfg(all(target_arch = "x86_64", target_feature = "sse2"))]
    // SAFETY: compiled only for targets that enable SSE2.
    return unsafe { sse2::xml_ascii_prefix(bytes) };
    #[cfg(not(all(target_arch = "x86_64", target_feature = "sse2")))]
    bytes
        .iter()
        .position(|&b| !(b.is_ascii() && (b >= 0x20 || matches!(b, b'\t' | b'\n' | b'\r'))))
        .unwrap_or(bytes.len())
}

/// Whether `bytes` holds a control byte XML 1.0 forbids: below 0x20 and not tab, line feed or
/// carriage return. Non-ASCII bytes are left to the UTF-8 check.
pub fn xml_forbidden_control(bytes: &[u8]) -> bool {
    #[cfg(all(target_arch = "x86_64", target_feature = "sse2"))]
    // SAFETY: compiled only for targets that enable SSE2.
    return unsafe { sse2::xml_forbidden_control(bytes) };
    #[cfg(not(all(target_arch = "x86_64", target_feature = "sse2")))]
    bytes
        .iter()
        .any(|&b| b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r'))
}

#[cfg(all(target_arch = "x86_64", target_feature = "sse2"))]
mod sse2 {
    use std::arch::x86_64::*;

    #[target_feature(enable = "sse2")]
    pub fn json_string_stop(text: &[u8]) -> Option<(usize, bool)> {
        let (quote, slash, control) = (
            _mm_set1_epi8(b'"' as i8),
            _mm_set1_epi8(b'\\' as i8),
            _mm_set1_epi8(0x1f),
        );
        // Unsigned `v <= 0x1f` as `min(v, 0x1f) == v`: the signed compare would also stop on
        // every non-ASCII byte, which is exactly the fallback this replaced.
        let stops = |lanes: &[__m128i; 4]| {
            lanes.map(|v| {
                let special = _mm_or_si128(_mm_cmpeq_epi8(v, quote), _mm_cmpeq_epi8(v, slash));
                _mm_or_si128(special, _mm_cmpeq_epi8(_mm_min_epu8(v, control), v))
            })
        };
        let mut high = _mm_setzero_si128();
        let mut scan = |offset: usize, block: &[u8; 64]| {
            let lanes = load(block);
            let found = stops(&lanes);
            if _mm_movemask_epi8(any(&found)) == 0 {
                // The whole block precedes the stop: fold its high bits in and test them once.
                high = _mm_or_si128(high, any(&lanes));
                return None;
            }
            let stop = mask(&found).trailing_zeros() as usize;
            let before = mask(&lanes) & ((1u64 << stop) - 1);
            Some((offset + stop, before == 0 && _mm_movemask_epi8(high) == 0))
        };
        let (blocks, tail) = text.as_chunks::<64>();
        for (index, block) in blocks.iter().enumerate() {
            if let Some(found) = scan(index * 64, block) {
                return Some(found);
            }
        }
        // Zero padding is a control byte, so a stop at or past the tail's end means the input
        // held none.
        let mut padded = [0u8; 64];
        padded[..tail.len()].copy_from_slice(tail);
        scan(blocks.len() * 64, &padded).filter(|&(stop, _)| stop < text.len())
    }

    #[target_feature(enable = "sse2")]
    pub fn xml_ascii_prefix(bytes: &[u8]) -> usize {
        // Signed `v < 0x20` holds for control bytes and for every byte >= 0x80 alike.
        let below = _mm_set1_epi8(0x20);
        let plain = |block: &[u8; 64]| {
            let bad =
                load(block).map(|v| _mm_andnot_si128(xml_whitespace(v), _mm_cmplt_epi8(v, below)));
            _mm_movemask_epi8(any(&bad)) == 0
        };
        let (blocks, tail) = bytes.as_chunks::<64>();
        if let Some(index) = blocks.iter().position(|block| !plain(block)) {
            return index * 64;
        }
        let mut padded = [b' '; 64];
        padded[..tail.len()].copy_from_slice(tail);
        if plain(&padded) {
            bytes.len()
        } else {
            blocks.len() * 64
        }
    }

    #[target_feature(enable = "sse2")]
    pub fn xml_forbidden_control(bytes: &[u8]) -> bool {
        let control = _mm_set1_epi8(0x1f);
        let forbidden = |block: &[u8; 64]| {
            let bad = load(block).map(|v| {
                let low = _mm_cmpeq_epi8(_mm_min_epu8(v, control), v);
                _mm_andnot_si128(xml_whitespace(v), low)
            });
            _mm_movemask_epi8(any(&bad)) != 0
        };
        let (blocks, tail) = bytes.as_chunks::<64>();
        let mut padded = [b' '; 64];
        padded[..tail.len()].copy_from_slice(tail);
        blocks.iter().any(forbidden) || forbidden(&padded)
    }

    #[target_feature(enable = "sse2")]
    fn load(block: &[u8; 64]) -> [__m128i; 4] {
        let (lanes, _) = block.as_chunks::<16>();
        // SAFETY: each lane has 16 bytes and the unaligned load accepts any address.
        std::array::from_fn(|i| unsafe { _mm_loadu_si128(lanes[i].as_ptr().cast()) })
    }

    #[target_feature(enable = "sse2")]
    fn any(lanes: &[__m128i; 4]) -> __m128i {
        _mm_or_si128(
            _mm_or_si128(lanes[0], lanes[1]),
            _mm_or_si128(lanes[2], lanes[3]),
        )
    }

    /// One bit per byte of the block: the sign bit of each byte of the four lanes, in order.
    #[target_feature(enable = "sse2")]
    fn mask(lanes: &[__m128i; 4]) -> u64 {
        lanes.iter().enumerate().fold(0, |mask, (index, &lane)| {
            mask | (_mm_movemask_epi8(lane) as u16 as u64) << (index * 16)
        })
    }

    #[target_feature(enable = "sse2")]
    fn xml_whitespace(v: __m128i) -> __m128i {
        let tab = _mm_cmpeq_epi8(v, _mm_set1_epi8(b'\t' as i8));
        let line = _mm_cmpeq_epi8(v, _mm_set1_epi8(b'\n' as i8));
        let carriage = _mm_cmpeq_epi8(v, _mm_set1_epi8(b'\r' as i8));
        _mm_or_si128(tab, _mm_or_si128(line, carriage))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Every byte value at every position of a 64-byte block and of the tail after it, against the
    // scalar definition, for each scan.
    #[test]
    fn scans_match_scalar_for_every_byte_and_position() {
        for length in [1, 15, 63, 64, 65, 127, 130] {
            for index in 0..length {
                for byte in 0..=u8::MAX {
                    let mut bytes = vec![b'x'; length];
                    bytes[index] = byte;
                    let stop = bytes
                        .iter()
                        .position(|&b| matches!(b, b'"' | b'\\' | 0..=0x1f));
                    let expected = stop.map(|stop| (stop, bytes[..stop].is_ascii()));
                    assert_eq!(
                        json_string_stop(&bytes),
                        expected,
                        "{length}, {index}, {byte}"
                    );

                    let plain =
                        |b: &u8| b.is_ascii() && (*b >= 0x20 || matches!(b, b'\t' | b'\n' | b'\r'));
                    let prefix = match bytes.iter().position(|b| !plain(b)) {
                        None => length,
                        Some(bad) => bad / 64 * 64,
                    };
                    assert_eq!(
                        xml_ascii_prefix(&bytes),
                        prefix,
                        "{length}, {index}, {byte}"
                    );

                    let forbidden = byte < 0x20 && !matches!(byte, b'\t' | b'\n' | b'\r');
                    assert_eq!(
                        xml_forbidden_control(&bytes),
                        forbidden,
                        "{length}, {index}, {byte}"
                    );
                }
            }
        }
    }

    #[test]
    fn json_stop_reports_non_ascii_only_before_the_stop() {
        let mut bytes = vec![b'x'; 200];
        bytes[70] = b'"';
        bytes[100] = 0xc3;
        assert_eq!(json_string_stop(&bytes), Some((70, true)));
        bytes[20] = 0xc3;
        assert_eq!(json_string_stop(&bytes), Some((70, false)));
        bytes[70] = b'x';
        assert_eq!(json_string_stop(&bytes), None);
        assert_eq!(json_string_stop(b""), None);
    }
}
