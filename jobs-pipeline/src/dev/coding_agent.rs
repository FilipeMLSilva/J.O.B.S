//! The coding-agent seam. Production is a `gh` invocation relayed through
//! the shell — jobs-core wires the real implementation over `jobs-bridge`,
//! never a direct subprocess here, same no-shell-out discipline as
//! `dev::ticket::TicketSource`'s no-network rule. Tests and the sandbox
//! demo use scripted fakes (see `dev::sandbox` and `tests/dev_fixture.rs`).
//!
//! `dev::pipeline::DevPipeline` never trusts an [`AgentStatus::PrOpened`] on
//! its own word — every claim here is re-checked against real git through
//! [`super::git_inspector::GitInspector`] before the pipeline calls anything
//! verified.

use std::fmt;

use super::plan::Plan;
use super::ticket::Ticket;

/// Prefix of the `CodingAgentError` the extension's capability probe raises when
/// the host has no `copilot` assignable actor (J1). The decision gate turns it
/// into a `NoCodingAgent` decision at once, with no retry: a second attempt asks
/// the same host the same question.
pub const NO_CODING_AGENT_PREFIX: &str = "no coding agent: ";

/// True when `reason` is the probe's "no copilot actor on this host" answer.
pub fn is_no_coding_agent(reason: &str) -> bool {
    reason.starts_with(NO_CODING_AGENT_PREFIX)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodingAgentError(pub String);

impl fmt::Display for CodingAgentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "coding agent error: {}", self.0)
    }
}

impl std::error::Error for CodingAgentError {}

/// Opaque handle to one in-flight coding-agent run, returned by `assign`
/// and passed back into `poll`. Production wraps whatever `gh`'s own run id
/// is; fakes can put anything in it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentHandle(pub String);

/// What one `poll` call found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentStatus {
    /// Still working; the caller polls again.
    Pending,
    /// The agent says it opened a PR from `branch`. A claim, not a fact —
    /// `dev::pipeline` verifies it against git before trusting it.
    PrOpened { pr_url: String, branch: String },
    /// The agent gave up or errored out on its own terms (distinct from a
    /// `CodingAgentError`, which means the poll call itself failed).
    Failed { reason: String },
}

/// Assign a ticket and its fixed plan to the coding agent, then poll it for
/// a result. One `poll` call never blocks or sleeps — the caller
/// (`dev::pipeline::DevPipeline::run`) owns the retry loop and its budget.
pub trait CodingAgent {
    fn assign(&self, ticket: &Ticket, plan: &Plan) -> Result<AgentHandle, CodingAgentError>;
    fn poll(&self, handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_displays_the_message() {
        let err = CodingAgentError("gh not found".to_string());
        assert_eq!(err.to_string(), "coding agent error: gh not found");
    }

    #[test]
    fn the_no_actor_marker_is_recognised() {
        assert!(is_no_coding_agent(&format!(
            "{NO_CODING_AGENT_PREFIX}<host> offers no copilot actor"
        )));
        assert!(!is_no_coding_agent("gh issue create failed"));
    }

    #[test]
    fn agent_status_variants_are_distinguishable() {
        assert_ne!(
            AgentStatus::Pending,
            AgentStatus::Failed { reason: "x".into() }
        );
        assert_eq!(
            AgentStatus::PrOpened {
                pr_url: "u".into(),
                branch: "b".into()
            },
            AgentStatus::PrOpened {
                pr_url: "u".into(),
                branch: "b".into()
            }
        );
    }
}
