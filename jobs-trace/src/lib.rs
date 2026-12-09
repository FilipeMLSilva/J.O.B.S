//! jobs-trace: D1 of the design notes Stage D, "run traces and replay --
//! every fixture run replays to the same result".
//!
//! - [`record`]: decorators over the pipeline's ports (ticket source, model
//!   client, coding agent, git inspector). Every call is appended to a trace
//!   with SHA-256 input/output hashes and a sanitized preview.
//! - [`trace`]: the trace model, [`trace::Trace::sanitized`] (the only form
//!   that reaches disk, via jobs-incident's `Redactor`) and
//!   [`trace::TraceStore`] (`<globalStorage>/traces/`).
//! - [`replay`]: ports that answer only from the trace. No network, no model,
//!   no real port; an out-of-order or changed call is a reported divergence.
//! - [`run`]: `record_dev_run` / `record_gate_run` / `replay`.
//!
//! Nothing here edits `jobs-pipeline`: recording is done by wrapping the
//! ports at construction, so a live run opts in by wrapping its four ports
//! with one [`record::Recorder`].

pub mod hash;
pub mod record;
pub mod replay;
pub mod run;
pub mod trace;

pub use record::Recorder;
pub use replay::{Replay, ReplayError};
pub use run::{
    record_adhoc_run, record_checks, record_dev_run, record_gate_run, replay, ReplayReport,
};
pub use trace::{traces_dir, RunResult, StoreError, Trace, TraceEvent, TraceStore};
