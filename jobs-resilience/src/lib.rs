//! jobs-resilience: the Rust half of the 2026-10-09 resilience pass (the design notes).
//!
//! The user's rule: retry a bounded number of times and only on transient errors; take an alternative route; fall back
//! mechanically; raise an error that names the cause and the next step; and write a sanitised report every time any of
//! these fires, even when the fallback succeeded.
//!
//! - [`tunables`]: every timeout, retry count and cap the Rust side uses, in ONE registry (key, default, range, doc), read
//!   through one accessor at call time. A value can be replaced while the process runs (`tunables/set`), which is how
//!   exposed files will drive it live. The TS twin is `extension/src/resilience/tunables.ts`.
//! - [`retry`]: `retry_io`, the bounded retry for a storage write that was refused for a moment.
//! - [`notes`]: a crate cannot write a report itself (the writer lives in jobs-core, which depends on this crate), so a
//!   retry or a fallback leaves a note here and jobs-core turns each note into a sanitised report after the request.

pub mod notes;
pub mod retry;
pub mod tunables;

pub use notes::{drain as drain_notes, note, Note};
pub use retry::{is_transient_io, retry_io};
pub use tunables::{tunable, Tunable, TUNABLES};
