//! Deterministic content hashing for incremental re-index (the design notes
//! C10: "content-hash based so only changed files re-index"). Not
//! cryptographic — this exists to detect *any* byte-level change in a
//! document between two reindexes, not to resist a deliberate forgery, so a
//! fast non-cryptographic hash is the right tool and keeps this crate free
//! of a `sha2`-shaped dependency it doesn't need.
//!
//! FNV-1a, 64-bit. Public-domain algorithm, a few lines, no dependency —
//! the same "hand-roll the small deterministic thing rather than pull in a
//! crate for it" call `index.rs`'s own ISO-8601 timestamp formatter makes.

const FNV_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

/// A deterministic hex digest of `bytes`. Same input, same output, forever
/// — the byte-for-byte determinism M2's breakpoint checks for (a clean
/// rebuild matching an incrementally-updated index) depends on this being
/// pure and stable across runs and platforms.
pub fn content_hash(bytes: &[u8]) -> String {
    let mut hash = FNV_OFFSET_BASIS;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    format!("{hash:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_content_hashes_the_same() {
        assert_eq!(content_hash(b"hello world"), content_hash(b"hello world"));
    }

    #[test]
    fn different_content_hashes_differently() {
        assert_ne!(content_hash(b"hello world"), content_hash(b"hello world!"));
    }

    #[test]
    fn empty_content_is_stable() {
        assert_eq!(content_hash(b""), content_hash(b""));
        assert_eq!(content_hash(b"").len(), 16);
    }

    #[test]
    fn digest_is_sixteen_hex_characters() {
        let digest = content_hash(b"some markdown content");
        assert_eq!(digest.len(), 16);
        assert!(digest.chars().all(|c| c.is_ascii_hexdigit()));
    }
}
