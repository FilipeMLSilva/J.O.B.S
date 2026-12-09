//! Dev mode's pipeline (the design notes milestone A6): one ticket, one
//! repo, fetch → refine → fixed plan → assign to the coding agent → poll
//! for the PR → verify against git. Every step is behind an injected trait
//! (`ticket::TicketSource`, `crate::model_client::ModelClient`,
//! `coding_agent::CodingAgent`, `git_inspector::GitInspector`) so this crate
//! stays free of the network, a subprocess and the filesystem — production
//! implementations of those traits are wired in `jobs-core`, relayed
//! through the shell; tests and the sandbox demo use `sandbox`'s
//! fixture-backed ones.
//!
//! Sibling module `po` (Stage P) is PO mode's pipeline; the two share the
//! platform but not the thinking (the design notes "Modes: Dev and PO"),
//! and this module never depends on `po`.

pub mod adhoc;
pub mod coding_agent;
pub mod decision;
pub mod decision_gate;
pub mod git_inspector;
pub mod pipeline;
pub mod plan;
pub mod refine;
pub mod sandbox;
pub mod stage;
pub mod ticket;

pub use adhoc::{
    branch_name, branch_pattern_problem, build_promotion_decision, is_placeholder_key, is_real_key,
    merge_blocker, plan_rekey, plan_rekey_with_pattern, pr_title, render_branch, slug_words,
    slugify, AdHocInput, PrRequest, PullRequestError, PullRequests, RekeyPlan,
    DEFAULT_BRANCH_PATTERN, PLACEHOLDER_KEY,
};
pub use coding_agent::{
    is_no_coding_agent, AgentHandle, AgentStatus, CodingAgent, CodingAgentError,
    NO_CODING_AGENT_PREFIX,
};
pub use decision::{
    Answer, Approval, ApprovalChoice, Decision, DecisionAction, DecisionBuildError, DecisionKind,
    DecisionOption,
};
pub use decision_gate::{DecisionGate, GateOutcome, GateRun};
pub use git_inspector::{GitInspector, GitInspectorError};
pub use pipeline::{poll_attempts_for_wait, DevPipeline, PipelineOutcome, PipelineRun};
pub use plan::{build_plan, extract_planned_files, Milestone, Plan};
pub use refine::{build_refine_prompt, refine, RefineOutcome};
pub use stage::{DevStage, StepRecord, MODE};
pub use ticket::{Ticket, TicketSource, TicketSourceError};
