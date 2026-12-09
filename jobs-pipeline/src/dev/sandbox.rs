//! Fixture-backed trait implementations for the walking-skeleton sandbox
//! path (the design notes milestone A6: "sandbox fixture ticket reaches an
//! opened PR"). Deliberately deterministic and free of the network, a
//! subprocess, or the filesystem — no MCP, no `gh`, no real git — so it can
//! run anywhere this crate runs, including inside `jobs-core`'s own
//! `pipeline/run` RPC handler (milestone A6/M3) ahead of the real
//! MCP/`gh`-relayed implementations, which land at a later, Stage B
//! milestone once `jobs-bridge` grows the outbound methods they need
//! (`ticket/fetch`, `agent/assign`, etc.).
//!
//! This is a real (non-`#[cfg(test)]`) module on purpose: `jobs-core` is a
//! separate crate and can only reuse these fakes — rather than each crate
//! growing its own copy — if they are ordinary library code. `jobs-pipeline`
//! itself also uses this module from `tests/dev_fixture.rs` for the M2
//! end-to-end breakpoint.

use std::cell::Cell;

use super::coding_agent::{AgentHandle, AgentStatus, CodingAgent, CodingAgentError};
use super::decision_gate::DecisionGate;
use super::git_inspector::{GitInspector, GitInspectorError};
use super::pipeline::DevPipeline;
use super::plan::Plan;
use super::ticket::{Ticket, TicketSource, TicketSourceError};
use crate::model_client::{ModelClient, ModelClientError};

/// The only ticket id `FixtureTicketSource` answers.
pub const SANDBOX_TICKET_ID: &str = "JOBS-SANDBOX-1";

const SANDBOX_BRANCH: &str = "jobs/sandbox-1";
const SANDBOX_PR_URL: &str = "https://example.invalid/sandbox/demo-repo/pull/1";

/// Always answers with the one bundled sandbox ticket, naming two files in
/// its description for the plan builder to pick up.
pub struct FixtureTicketSource;

impl TicketSource for FixtureTicketSource {
    fn fetch(&self, ticket_id: &str) -> Result<Ticket, TicketSourceError> {
        if ticket_id != SANDBOX_TICKET_ID {
            return Err(TicketSourceError(format!(
                "no sandbox ticket named '{ticket_id}'; the sandbox only answers '{SANDBOX_TICKET_ID}'"
            )));
        }
        Ok(Ticket {
            id: SANDBOX_TICKET_ID.to_string(),
            title: "Add a health-check endpoint".to_string(),
            description: "Add a handler in `src/health.rs` that returns 200, and cover it in \
                 `tests/health_test.rs`."
                .to_string(),
            repo: "sandbox/demo-repo".to_string(),
            labels: Vec::new(),
        })
    }
}

/// Deterministic stand-in for a real model call: confirms the scope named
/// in the prompt without adding anything to it, so the sandbox plan is
/// predictable across runs.
pub struct EchoRefineModelClient;

impl ModelClient for EchoRefineModelClient {
    fn complete(&self, _prompt: &str) -> Result<String, ModelClientError> {
        Ok(
            "Confirmed scope: implement `src/health.rs` and cover it in \
            `tests/health_test.rs`. No hidden scope found."
                .to_string(),
        )
    }
}

/// Reports `Pending` once, then `PrOpened` — enough to exercise
/// `DevPipeline`'s poll loop without a real coding agent or real timing.
pub struct ScriptedCodingAgent {
    polls_seen: Cell<usize>,
}

impl ScriptedCodingAgent {
    pub fn new() -> Self {
        Self {
            polls_seen: Cell::new(0),
        }
    }
}

impl Default for ScriptedCodingAgent {
    fn default() -> Self {
        Self::new()
    }
}

impl CodingAgent for ScriptedCodingAgent {
    fn assign(&self, _ticket: &Ticket, _plan: &Plan) -> Result<AgentHandle, CodingAgentError> {
        Ok(AgentHandle("sandbox-run-1".to_string()))
    }

    fn poll(&self, _handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
        let seen = self.polls_seen.get();
        self.polls_seen.set(seen + 1);
        if seen == 0 {
            Ok(AgentStatus::Pending)
        } else {
            Ok(AgentStatus::PrOpened {
                pr_url: SANDBOX_PR_URL.to_string(),
                branch: SANDBOX_BRANCH.to_string(),
            })
        }
    }
}

/// A git state that matches `ScriptedCodingAgent`'s claim exactly, so the
/// sandbox's default run reaches `PipelineOutcome::Verified`.
pub struct FixtureGitInspector;

impl GitInspector for FixtureGitInspector {
    fn branch_exists(&self, _repo: &str, branch: &str) -> Result<bool, GitInspectorError> {
        Ok(branch == SANDBOX_BRANCH)
    }

    fn commits(&self, _repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
        Ok(if branch == SANDBOX_BRANCH {
            vec!["a1b2c3d add health endpoint".to_string()]
        } else {
            Vec::new()
        })
    }

    fn diff_files(&self, _repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
        Ok(if branch == SANDBOX_BRANCH {
            vec![
                "src/health.rs".to_string(),
                "tests/health_test.rs".to_string(),
            ]
        } else {
            Vec::new()
        })
    }
}

/// Build a `DevPipeline` wired entirely from this module's fixtures — the
/// sandbox path both `tests/dev_fixture.rs` and `jobs-core`'s `pipeline/run`
/// handler run.
pub fn sandbox_pipeline(
) -> DevPipeline<FixtureTicketSource, EchoRefineModelClient, ScriptedCodingAgent, FixtureGitInspector>
{
    DevPipeline::new(
        FixtureTicketSource,
        EchoRefineModelClient,
        ScriptedCodingAgent::new(),
        FixtureGitInspector,
    )
}

/// Deterministic "the coding agent always reports failure" fixture — used
/// to exercise A7's decision-stop path end to end (jobs-core's
/// `pipeline/runGuarded` RPC method and its restart-breakpoint test), the
/// same way `ScriptedCodingAgent` exercises A6's plain happy path. Always
/// fails at the same stage (`DevStage::Poll`), so two attempts always land
/// on the same stage and `DecisionGate::run` always raises a Decision.
pub struct AlwaysFailingCodingAgent;

impl CodingAgent for AlwaysFailingCodingAgent {
    fn assign(&self, _ticket: &Ticket, _plan: &Plan) -> Result<AgentHandle, CodingAgentError> {
        Ok(AgentHandle("sandbox-run-decision-demo".to_string()))
    }

    fn poll(&self, _handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
        Ok(AgentStatus::Failed {
            reason: "sandbox coding agent always fails (A7 decision-stop demo)".to_string(),
        })
    }
}

/// Build a `DecisionGate` wired from the sandbox ticket plus
/// `AlwaysFailingCodingAgent`, for exercising A7's decision-stop path.
pub fn decision_gate_sandbox_pipeline() -> DecisionGate<
    FixtureTicketSource,
    EchoRefineModelClient,
    AlwaysFailingCodingAgent,
    FixtureGitInspector,
> {
    DecisionGate::new(DevPipeline::new(
        FixtureTicketSource,
        EchoRefineModelClient,
        AlwaysFailingCodingAgent,
        FixtureGitInspector,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sandbox_pipeline_reaches_a_verified_pr() {
        let pipeline = sandbox_pipeline();
        let run = pipeline.run(SANDBOX_TICKET_ID);
        assert!(
            run.outcome.is_verified(),
            "expected a verified outcome, got {:?}",
            run.outcome
        );
    }

    #[test]
    fn sandbox_ticket_source_rejects_an_unknown_id() {
        assert!(FixtureTicketSource.fetch("not-the-sandbox-ticket").is_err());
    }
}
