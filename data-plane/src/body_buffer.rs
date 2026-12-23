use bytes::{Bytes, BytesMut};
use std::{
    mem,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering::Relaxed},
    },
};

const MIN_CAPACITY: usize = 64 << 10;
const MAX_CAPACITY: usize = 1 << 20;
const MAX_IDLE: usize = 16;

#[derive(Default)]
pub struct Pool {
    idle: Mutex<Vec<BytesMut>>,
    requests: AtomicUsize,
    hits: AtomicUsize,
}

impl Pool {
    pub fn counts(&self) -> (usize, usize) {
        (self.requests.load(Relaxed), self.hits.load(Relaxed))
    }
}

pub struct Buffer {
    bytes: BytesMut,
    pool: Option<Arc<Pool>>,
}

impl Buffer {
    pub fn new(capacity: usize, pool: Option<&Arc<Pool>>) -> Self {
        let pool = pool.filter(|_| (MIN_CAPACITY..=MAX_CAPACITY).contains(&capacity));
        let reused = pool.and_then(|pool| {
            pool.requests.fetch_add(1, Relaxed);
            let mut idle = pool.idle.try_lock().ok()?;
            let index = idle.iter().position(|bytes| bytes.capacity() == capacity)?;
            pool.hits.fetch_add(1, Relaxed);
            Some(idle.swap_remove(index))
        });
        Self {
            bytes: reused.unwrap_or_else(|| BytesMut::with_capacity(capacity)),
            pool: pool.cloned(),
        }
    }

    pub fn append(&mut self, data: &[u8]) {
        self.bytes.extend_from_slice(data);
    }

    pub fn finish(mut self) -> Bytes {
        if self.pool.is_some() {
            Bytes::from_owner(self)
        } else {
            mem::take(&mut self.bytes).freeze()
        }
    }
}

impl AsRef<[u8]> for Buffer {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}

impl Drop for Buffer {
    fn drop(&mut self) {
        if let Some(pool) = &self.pool
            && self.bytes.capacity() <= MAX_CAPACITY
            && let Ok(mut idle) = pool.idle.try_lock()
            && idle.len() < MAX_IDLE
        {
            self.bytes.clear();
            idle.push(mem::take(&mut self.bytes));
        }
    }
}

/// A fixed-capacity body buffer in a private anonymous mapping. Pages are faulted in only as
/// they are written and returned to the kernel on drop, whatever the allocator, so resident
/// memory follows the bytes received rather than the declared length. That is what lets a large
/// body be charged incrementally.
pub struct Mapped {
    ptr: std::ptr::NonNull<u8>,
    capacity: usize,
    len: usize,
}

// SAFETY: the mapping is owned exclusively; it is written only through `&mut self` and becomes
// read-only once frozen into `Bytes`.
unsafe impl Send for Mapped {}
unsafe impl Sync for Mapped {}

impl Mapped {
    pub fn new(capacity: usize) -> Option<Self> {
        if capacity == 0 {
            return None;
        }
        // SAFETY: a fresh anonymous mapping with no address hint; the result is checked.
        let ptr = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                capacity,
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_PRIVATE | libc::MAP_ANONYMOUS,
                -1,
                0,
            )
        };
        if ptr == libc::MAP_FAILED {
            return None;
        }
        Some(Self {
            ptr: std::ptr::NonNull::new(ptr.cast())?,
            capacity,
            len: 0,
        })
    }

    pub fn len(&self) -> usize {
        self.len
    }

    /// Appends `data`; false when it does not fit, leaving the buffer unchanged.
    pub fn append(&mut self, data: &[u8]) -> bool {
        if data.len() > self.capacity - self.len {
            return false;
        }
        // SAFETY: bounds checked above; the source cannot overlap a private mapping we own.
        unsafe {
            std::ptr::copy_nonoverlapping(
                data.as_ptr(),
                self.ptr.as_ptr().add(self.len),
                data.len(),
            );
        }
        self.len += data.len();
        true
    }

    pub fn finish(self) -> Bytes {
        Bytes::from_owner(self)
    }
}

impl AsRef<[u8]> for Mapped {
    fn as_ref(&self) -> &[u8] {
        // SAFETY: the first `len` bytes were written by `append`.
        unsafe { std::slice::from_raw_parts(self.ptr.as_ptr(), self.len) }
    }
}

impl Drop for Mapped {
    fn drop(&mut self) {
        // SAFETY: unmaps exactly the region returned by `mmap`.
        unsafe {
            libc::munmap(self.ptr.as_ptr().cast(), self.capacity);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mapped_buffer_appends_within_capacity_and_outlives_slices() {
        let mut buffer = Mapped::new(8).unwrap();
        assert!(buffer.append(b"abcd"));
        assert!(buffer.append(b"efgh"));
        assert!(!buffer.append(b"i"));
        assert_eq!(buffer.len(), 8);
        let bytes = buffer.finish();
        let tail = bytes.slice(4..);
        drop(bytes);
        assert_eq!(tail.as_ref(), b"efgh");
        assert!(Mapped::new(0).is_none());
    }

    #[test]
    fn reuse_waits_for_the_last_reference_and_bounds_idle_capacity() {
        let pool = Arc::new(Pool::default());
        let mut first = Buffer::new(MIN_CAPACITY, Some(&pool));
        first.append(b"first");
        let pointer = first.as_ref().as_ptr();
        let bytes = first.finish();
        let remaining = bytes.clone();
        drop(bytes);
        let mut second = Buffer::new(MIN_CAPACITY, Some(&pool));
        second.append(b"second");
        assert_ne!(second.as_ref().as_ptr(), pointer);
        assert_eq!(remaining.as_ref(), b"first");
        drop(remaining);
        let mut recycled = Buffer::new(MIN_CAPACITY, Some(&pool));
        assert_eq!(recycled.as_ref().as_ptr(), pointer);
        assert!(recycled.as_ref().is_empty());
        recycled.append(b"third");
        assert_eq!(recycled.finish().as_ref(), b"third");
        assert_eq!(pool.counts(), (3, 1));

        let buffers: Vec<_> = (0..MAX_IDLE + 3)
            .map(|_| Buffer::new(MAX_CAPACITY, Some(&pool)))
            .collect();
        drop(buffers);
        assert_eq!(pool.idle.lock().unwrap().len(), MAX_IDLE);
        assert!(Buffer::new(MAX_CAPACITY + 1, Some(&pool)).pool.is_none());
    }
}
