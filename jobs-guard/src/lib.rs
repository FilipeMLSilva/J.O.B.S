//! jobs-guard: the runtime guard (the design notes, B1 + P2). Two
//! generations of scope live here now:
//!
//! - The original secret scanner (`secrets`): matches full token shapes —
//!   a GitHub token's 36-character body, an AWS key's 16-character body,
//!   a whole PEM block — rather than a bare prefix, and is built so its
//!   own detection-pattern strings can never satisfy the patterns they
//!   define (see secrets.rs's module doc for exactly how).
//!
//! - B1/P2's mode gate and its supporting checks: `mode` and `tool` name
//!   the two closed sets `gate::Gate::check(mode, tool)` gates against —
//!   "every side-effecting action ... goes through one `Gate::check(mode,
//!   tool)`", never a prompt instruction the model could be talked out
//!   of. `injection` is B1's "untrusted text fenced as data" plus its
//!   instruction-like-text detector. (B1's "security, PII and auth tickets never routed to the agent" check was
//!   removed on 2026-10-19: such a ticket goes through like any other.) `jobs-pipeline`
//!   (`dev`/`po`) calls these at its real tool-call sites; `jobs-core`'s
//!   `mode_rpc.rs` exposes `gate`/`mode`/`tool` to the extension over the
//!   bridge.
//!
//! That property (no lab-identifying data, pattern tables that can't
//! satisfy themselves) is the whole reason this crate stays small: `jobs-
//! core` statically links it, and anything this crate contains ends up
//! verbatim in jobs-core's own rodata. A bare-prefix table (the old shape)
//! made jobs-core's packaged binary trip its own package scan just by
//! existing; a full-shape table with no lab paths in it does not. Every
//! module added since keeps that same discipline: no lab paths, no
//! `serde` derive (JSON framing of these types is `jobs-core`'s job, done
//! by matching `as_str()`/`parse_*()` strings rather than growing this
//! crate's dependency surface).
//!
//! The build-time lint this crate used to also host — the no-network
//! source scan and the packaged-output lab-path scan — moved out to the
//! dev-only `jobs-lint` crate, which `jobs-core` never depends on. See
//! `jobs-lint/src/lib.rs` and this workspace's root `Cargo.toml` comment
//! for the split and why it was necessary.

pub mod gate;
pub mod injection;
pub mod mode;
pub mod secrets;
pub mod tool;

pub use gate::{Gate, GateRefusal};
pub use mode::{parse_mode, Mode};
pub use tool::{parse_tool, Tool, DEV_ONLY_TOOLS, MODE_INDEPENDENT_TOOLS, PO_ONLY_TOOLS};
