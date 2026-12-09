//! jobs-learn: E6 of the design notes, the local record learns behaviour.
//!
//! - [`analyze`] (M2): a deterministic pass over `jobs_record`'s usage log that
//!   proposes preference rules, with thresholds derived from the data and a
//!   plain "not enough data yet" below them.
//! - [`rules`] (M3): the store of approved and removed rules. Writing them into
//!   the global Copilot instructions file or a repo's D4 block is
//!   `jobs_context::instructions`; the sidecar glue is `jobs-core/src/learn_rpc.rs`.

pub mod analyze;
pub mod rules;

pub use analyze::{analyze, poisson_tail, rule_id, Analysis, Proposal, Scope, Status};
pub use rules::{LearnState, Rule, RuleError, RuleStore, Status as RuleStatus};
