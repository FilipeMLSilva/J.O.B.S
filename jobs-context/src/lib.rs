//! jobs-context: D4 and D7 of the design notes Stage D.
//!
//! - [`instructions`] (D4): a deterministic generator for a repo's
//!   `AGENTS.md` and `.github/copilot-instructions.md`. It owns one marked
//!   block per file and never touches anything outside it; a file with
//!   hand-written content gets the block appended (a merge the user
//!   approves), a hand-edited block or broken markers is proposed, never
//!   overwritten.
//! - [`cap`] (D7): `ContextGuard`, a `ModelClient` decorator that keeps every
//!   model input under a configurable cap by trimming the untrusted data
//!   blocks first, and says so in the prompt.
//! - [`scratchpad`] (D7): the per-run memory that records what the cap
//!   dropped (labels, sizes, hashes -- never the dropped text).

pub mod cap;
pub mod instructions;
pub mod scratchpad;

pub use cap::{
    cap_prompt, Capped, ContextCap, ContextGuard, DroppedItem, DEFAULT_MAX_CONTEXT_CHARS,
    MIN_CAP_CHARS,
};
pub use scratchpad::Scratchpad;
