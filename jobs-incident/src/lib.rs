//!
//! **Scope of this dispatch:** the crate, its fixed template, and its
//! sanitizer — a clean, fully-tested public API. Wiring it into the
//! pipelines' actual failure paths (`jobs-pipeline`'s `dev`/`po` modules,
//! `jobs-core`'s sidecar) is explicitly a later dispatch; see
//! `report`'s module doc for exactly where that plugs in.
//!
//! **The five moving pieces:**
//! - [`system::SystemComponent`] — which part of J.O.B.S broke.
//! - [`environment::EnvironmentFacts`] — OS/VS Code/tool-presence facts,
//!   never tool values.
//! - [`cause::suspected_cause`] — a deterministic, total `error_kind ->
//!   known causes` lookup. No model calls anywhere in this crate.
//! - [`sanitize::Redactor`] — the pure redaction pass, run before anything
//!   is ever written to disk.
//! - [`report`] — [`report::IncidentReportInput`] (raw) ->
//!   [`report::sanitize`] (pure) -> [`report::IncidentReport`] (sanitized)
//!   -> [`report::write_report`] (the one function that touches the
//!   filesystem), plus [`filename::report_filename`]'s
//!   `YYYY-MM-DDTHH-MM-SSZ_<system>_<stage>.report.md` naming and
//!   [`template::render`]'s fixed markdown shape.

pub mod cause;
pub mod environment;
pub mod filename;
pub mod report;
pub mod sanitize;
pub mod system;
pub mod template;
pub mod timestamp;

pub use cause::{suspected_cause, SuspectedCause};
pub use environment::EnvironmentFacts;
pub use filename::report_filename;
// `report::sanitize` (the function) is deliberately *not* re-exported at
// the crate root: this crate already has a top-level `sanitize` module
// (the redaction pass), and colliding a function name with a module name
// at the same scope is exactly the kind of ambiguity this crate's own
// design rules elsewhere (stable placeholders, total lookups) exist to
// avoid. Call it as `jobs_incident::report::sanitize` or reach for
// `write_report` below, which calls it internally.
pub use report::{
    write_report, Attempt, IncidentReport, IncidentReportInput, IncidentStep, SanitizeError,
    MAX_FIELD_BYTES, MAX_RECENT_STEPS,
};
pub use sanitize::{KnownValues, Redactor};
pub use system::SystemComponent;
pub use timestamp::{format_filename_stamp, format_iso8601, unix_now_secs};
