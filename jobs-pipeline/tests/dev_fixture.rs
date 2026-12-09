//! M2 breakpoint (the design notes milestone A6, JOBS batch): the sandbox
//! fixture ticket goes end to end with fakes and reaches "PR opened +
//! verified against git" — plus the two negative cases that matter most:
//! the coding agent claims success but git shows no commits (must stop as
//! a failure, never a success), and the diff misses a planned file (must
//! be flagged, never a silent success).
//!
//! The positive case loads its ticket from `tests/fixtures/dev/` on disk
//! (`happy-path-ticket.json`), exercising a real file-backed
//! `TicketSource` rather than only the in-crate `dev::sandbox` literals —
//! `dev::sandbox` (exercised separately by its own unit test) is what
//! `jobs-core`'s `pipeline/run` handler reuses in production for the same
//! reason; this file's fixture is the one this milestone's own file
//! territory (`jobs-pipeline/tests/fixtures/dev/`) asks for.

use std::fs;
use std::path::PathBuf;

use jobs_pipeline::dev::{
    AgentHandle, AgentStatus, CodingAgent, CodingAgentError, DevPipeline, GitInspector,
    GitInspectorError, PipelineOutcome, Plan, Ticket, TicketSource, TicketSourceError,
};
use jobs_pipeline::model_client::{ModelClient, ModelClientError};

fn fixture_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/dev")
        .join(name)
}

/// Reads one ticket from a JSON fixture file on disk. Test-only stand-in
/// for the real MCP-backed `TicketSource` `jobs-core` wires in production.
struct JsonFileTicketSource {
    path: PathBuf,
}

impl TicketSource for JsonFileTicketSource {
    fn fetch(&self, ticket_id: &str) -> Result<Ticket, TicketSourceError> {
        let text = fs::read_to_string(&self.path)
            .map_err(|e| TicketSourceError(format!("reading fixture {:?}: {e}", self.path)))?;
        let ticket: Ticket = serde_json::from_str(&text)
            .map_err(|e| TicketSourceError(format!("parsing fixture {:?}: {e}", self.path)))?;
        if ticket.id != ticket_id {
            return Err(TicketSourceError(format!(
                "fixture ticket id '{}' does not match requested '{ticket_id}'",
                ticket.id
            )));
        }
        Ok(ticket)
    }
}

struct Echo;
impl ModelClient for Echo {
    fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
        Ok(prompt.to_string())
    }
}

/// Claims a PR immediately on the first poll, every time — used both for
/// the happy path (paired with git state that backs the claim up) and for
/// negative case 1 (paired with git state that doesn't).
struct ImmediateAgent {
    pr_url: String,
    branch: String,
}

impl CodingAgent for ImmediateAgent {
    fn assign(&self, _ticket: &Ticket, _plan: &Plan) -> Result<AgentHandle, CodingAgentError> {
        Ok(AgentHandle("run-1".to_string()))
    }

    fn poll(&self, _handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
        Ok(AgentStatus::PrOpened {
            pr_url: self.pr_url.clone(),
            branch: self.branch.clone(),
        })
    }
}

/// A fully consistent git state: the claimed branch exists, has commits,
/// and its diff touches exactly `files`.
struct ConsistentGit {
    branch: String,
    files: Vec<String>,
}

impl GitInspector for ConsistentGit {
    fn branch_exists(&self, _repo: &str, branch: &str) -> Result<bool, GitInspectorError> {
        Ok(branch == self.branch)
    }
    fn commits(&self, _repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
        Ok(if branch == self.branch {
            vec!["f00d1e0 add rate limiter".to_string()]
        } else {
            Vec::new()
        })
    }
    fn diff_files(&self, _repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
        Ok(if branch == self.branch {
            self.files.clone()
        } else {
            Vec::new()
        })
    }
}

/// Negative case 1: the branch is real, but nothing was ever committed to
/// it — the shape of "the agent claims success but git shows no commits".
struct BranchWithNoCommits {
    branch: String,
}

impl GitInspector for BranchWithNoCommits {
    fn branch_exists(&self, _repo: &str, branch: &str) -> Result<bool, GitInspectorError> {
        Ok(branch == self.branch)
    }
    fn commits(&self, _repo: &str, _branch: &str) -> Result<Vec<String>, GitInspectorError> {
        Ok(Vec::new())
    }
    fn diff_files(&self, _repo: &str, _branch: &str) -> Result<Vec<String>, GitInspectorError> {
        Ok(Vec::new())
    }
}

/// Negative case 2: real branch, real commits, but the diff only covers one
/// of the two files the plan named.
struct DiffMissingAPlannedFile {
    branch: String,
}

impl GitInspector for DiffMissingAPlannedFile {
    fn branch_exists(&self, _repo: &str, branch: &str) -> Result<bool, GitInspectorError> {
        Ok(branch == self.branch)
    }
    fn commits(&self, _repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
        Ok(if branch == self.branch {
            vec!["f00d1e0 add rate limiter".to_string()]
        } else {
            Vec::new()
        })
    }
    fn diff_files(&self, _repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
        Ok(if branch == self.branch {
            // Only the source file — `tests/rate_limit_test.rs` is planned
            // but missing from this diff.
            vec!["src/auth/rate_limit.rs".to_string()]
        } else {
            Vec::new()
        })
    }
}

const TICKET_ID: &str = "JOBS-204";
const BRANCH: &str = "jobs/204-rate-limit";
const PR_URL: &str = "https://example.invalid/jobs-sandbox/rate-limit-repo/pull/204";

fn fixture_ticket_source() -> JsonFileTicketSource {
    JsonFileTicketSource {
        path: fixture_path("happy-path-ticket.json"),
    }
}

#[test]
fn fixture_ticket_reaches_a_verified_pr_end_to_end() {
    let pipeline = DevPipeline::new(
        fixture_ticket_source(),
        Echo,
        ImmediateAgent {
            pr_url: PR_URL.to_string(),
            branch: BRANCH.to_string(),
        },
        ConsistentGit {
            branch: BRANCH.to_string(),
            files: vec![
                "src/auth/rate_limit.rs".to_string(),
                "tests/rate_limit_test.rs".to_string(),
            ],
        },
    );

    let run = pipeline.run(TICKET_ID);

    match &run.outcome {
        PipelineOutcome::Verified {
            pr_url,
            branch,
            commits,
            files_touched,
        } => {
            assert_eq!(pr_url, PR_URL);
            assert_eq!(branch, BRANCH);
            assert!(!commits.is_empty());
            assert!(files_touched.contains(&"src/auth/rate_limit.rs".to_string()));
            assert!(files_touched.contains(&"tests/rate_limit_test.rs".to_string()));
        }
        other => panic!("expected a verified PR, got {other:?}"),
    }

    // Every recorded step is tagged with the dev mode, on every step, not
    // just the run as a whole.
    assert!(!run.steps.is_empty());
    assert!(run.steps.iter().all(|s| s.mode == "dev"));
}

#[test]
fn agent_claims_success_but_git_shows_no_commits_stops_as_a_failure() {
    let pipeline = DevPipeline::new(
        fixture_ticket_source(),
        Echo,
        ImmediateAgent {
            pr_url: PR_URL.to_string(),
            branch: BRANCH.to_string(),
        },
        BranchWithNoCommits {
            branch: BRANCH.to_string(),
        },
    );

    let run = pipeline.run(TICKET_ID);

    assert!(
        !run.outcome.is_verified(),
        "an agent claim with no backing commits must never verify"
    );
    match &run.outcome {
        PipelineOutcome::Failed { reason, .. } => {
            assert!(
                reason.contains("no commits"),
                "expected the failure reason to mention no commits, got: {reason}"
            );
        }
        other => panic!("expected Failed (no commits), got {other:?}"),
    }
}

#[test]
fn diff_missing_a_planned_file_is_flagged_not_verified() {
    let pipeline = DevPipeline::new(
        fixture_ticket_source(),
        Echo,
        ImmediateAgent {
            pr_url: PR_URL.to_string(),
            branch: BRANCH.to_string(),
        },
        DiffMissingAPlannedFile {
            branch: BRANCH.to_string(),
        },
    );

    let run = pipeline.run(TICKET_ID);

    assert!(
        !run.outcome.is_verified(),
        "a diff missing a planned file must never verify"
    );
    match &run.outcome {
        PipelineOutcome::Flagged {
            missing_planned_files,
            ..
        } => {
            assert_eq!(
                missing_planned_files,
                &vec!["tests/rate_limit_test.rs".to_string()]
            );
        }
        other => panic!("expected Flagged (missing planned file), got {other:?}"),
    }
}

// A sanity check that the fixture file itself parses into the ticket
// id/files the three tests above assume, so a future edit to the fixture
// can't silently desync from them.
#[test]
fn fixture_file_matches_the_ids_the_other_tests_assume() {
    let source = fixture_ticket_source();
    let ticket = source.fetch(TICKET_ID).expect("fixture parses");
    assert_eq!(ticket.id, TICKET_ID);
    assert!(ticket.description.contains("src/auth/rate_limit.rs"));
    assert!(ticket.description.contains("tests/rate_limit_test.rs"));
}
