//! The Dev-mode orchestrator (the design notes milestone A6): fetch the
//! ticket → refine → build the fixed plan → assign to the coding agent →
//! poll for the PR → verify against git. All I/O is through the four
//! injected traits (`TicketSource`, `ModelClient`, `CodingAgent`,
//! `GitInspector`) — this module itself never touches the network, a
//! subprocess, or the filesystem, so it stays fully unit-testable with
//! fakes and is the same code path in the sandbox demo and in production.
//!
//! The one rule everything else here serves: **the coding agent's word is
//! never trusted on its own.** `AgentStatus::PrOpened` is a claim; the
//! `verify` step re-derives branch existence, commit presence, and which
//! files the diff actually touches from `GitInspector`, and only a run that
//! passes all three becomes [`PipelineOutcome::Verified`].

use super::coding_agent::{AgentHandle, AgentStatus, CodingAgent, CodingAgentError};
use super::git_inspector::{GitInspector, GitInspectorError};
use super::plan::build_plan;
use super::refine::refine;
use super::stage::{DevStage, StepRecord};
use super::ticket::{Ticket, TicketSource, TicketSourceError};
use crate::cancel::CancelToken;
use crate::model_client::ModelClient;
use jobs_guard::{secrets, Gate, Mode, Tool};

/// Default number of times `run` polls the coding agent before giving up
/// and treating the run as failed. The live path overrides it via
/// [`DevPipeline::with_max_poll_attempts`], deriving the count from a
/// configured total wait and poll interval ([`poll_attempts_for_wait`]);
/// this bound only exists so a `CodingAgent` that never resolves can't hang
/// the pipeline forever.
const MAX_POLL_ATTEMPTS: usize = 20;

/// Poll attempts that cover `wait_minutes` of total waiting when each poll
/// waits `interval_seconds` — rounded up, and never fewer than one attempt
/// (a zero interval or zero wait still polls once).
pub fn poll_attempts_for_wait(wait_minutes: u64, interval_seconds: u64) -> usize {
    let wait_s = wait_minutes.saturating_mul(60);
    let interval = interval_seconds.max(1);
    let attempts = wait_s.div_ceil(interval).max(1);
    usize::try_from(attempts).unwrap_or(usize::MAX)
}

/// How one pipeline run ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PipelineOutcome {
    /// The coding agent's PR claim was independently confirmed: the branch
    /// exists, it has real commits, and the diff touches every file the
    /// plan named.
    Verified {
        pr_url: String,
        branch: String,
        commits: Vec<String>,
        files_touched: Vec<String>,
    },
    /// The branch is real and has commits, but the diff doesn't cover every
    /// planned file — not a silent success, and not the "agent lied about
    /// there being any work at all" failure either, so it gets its own
    /// outcome rather than being folded into `Failed`.
    Flagged {
        pr_url: String,
        branch: String,
        commits: Vec<String>,
        files_touched: Vec<String>,
        missing_planned_files: Vec<String>,
    },
    /// The run stopped before reaching a verified PR. Covers every earlier
    /// stage's own error *and* the case that matters most: the agent
    /// reports success but git shows no branch or no commits at all.
    Failed { stage: DevStage, reason: String },
    /// B1's pre-PR secret scan (the design notes: "secret scan on every
    /// diff before PR open; a hit blocks the PR with a Decision") found
    /// something probable-secret-shaped in the diff. Deliberately its own
    /// outcome rather than folded into `Failed`: `decision_gate` escalates
    /// this straight to a Decision on the *first* occurrence — unlike an
    /// ordinary `Failed`, which only escalates after the same stage fails
    /// twice — because retrying the same agent is unlikely to un-leak a
    /// secret it already wrote once.
    SecretBlocked {
        pr_url: String,
        branch: String,
        secret_labels: Vec<String>,
    },
    /// B2's kill switch: `control/stopAll` cancelled the token this run was
    /// registered under. `stage` is whichever stage the cancellation was
    /// noticed at — the run stops at the next cooperative checkpoint, never
    /// mid-step. Deliberately its own outcome rather than folded into
    /// `Failed`: a user-requested stop is not a breakage, so it must never
    /// trip `decision_gate`'s "same stage failed twice" escalation or a B7
    /// incident report.
    Stopped { stage: DevStage },
}

impl PipelineOutcome {
    pub fn is_verified(&self) -> bool {
        matches!(self, PipelineOutcome::Verified { .. })
    }

    pub fn is_flagged(&self) -> bool {
        matches!(self, PipelineOutcome::Flagged { .. })
    }

    pub fn is_failed(&self) -> bool {
        matches!(self, PipelineOutcome::Failed { .. })
    }

    pub fn is_secret_blocked(&self) -> bool {
        matches!(self, PipelineOutcome::SecretBlocked { .. })
    }

    pub fn is_stopped(&self) -> bool {
        matches!(self, PipelineOutcome::Stopped { .. })
    }
}

/// The full trace of one run: every step it took (each tagged with its
/// mode, per `StepRecord`) and how it ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PipelineRun {
    pub ticket_id: String,
    pub steps: Vec<StepRecord>,
    pub outcome: PipelineOutcome,
}

/// Dev mode's pipeline, generic over its four injected dependencies so
/// production (real MCP/`gh`/git, wired in `jobs-core`) and tests (fakes)
/// share this exact orchestration code.
pub struct DevPipeline<T, M, C, G> {
    ticket_source: T,
    model_client: M,
    coding_agent: C,
    pub(super) git_inspector: G,
    max_poll_attempts: usize,
}

impl<T, M, C, G> DevPipeline<T, M, C, G>
where
    T: TicketSource,
    M: ModelClient,
    C: CodingAgent,
    G: GitInspector,
{
    pub fn new(ticket_source: T, model_client: M, coding_agent: C, git_inspector: G) -> Self {
        Self {
            ticket_source,
            model_client,
            coding_agent,
            git_inspector,
            max_poll_attempts: MAX_POLL_ATTEMPTS,
        }
    }

    /// Override how many polls the run makes before it reports the coding
    /// agent as unresolved (at least one).
    pub fn with_max_poll_attempts(mut self, attempts: usize) -> Self {
        self.max_poll_attempts = attempts.max(1);
        self
    }

    /// The poll budget this pipeline will use.
    pub fn max_poll_attempts(&self) -> usize {
        self.max_poll_attempts
    }

    /// Fetch `ticket_id` without running anything else. Exists for
    /// `decision_gate::DecisionGate::run` (B1: "security, PII and auth
    /// tickets never routed to the agent") — it needs the ticket's text
    /// *before* deciding whether to run the pipeline at all, and
    /// `ticket_source` is otherwise private to this struct.
    pub fn fetch_ticket(&self, ticket_id: &str) -> Result<Ticket, TicketSourceError> {
        self.ticket_source.fetch(ticket_id)
    }

    /// Run one ticket through the whole stage machine end to end. Never
    /// cancellable — equivalent to [`Self::run_with_cancel`] with a token
    /// that is never cancelled, which is also how every pre-B2 caller and
    /// test keeps working unchanged.
    pub fn run(&self, ticket_id: &str) -> PipelineRun {
        self.run_with_cancel(ticket_id, &CancelToken::new())
    }

    /// Run one ticket through the whole stage machine end to end,
    /// cooperatively checking `cancel` between stages and inside the poll
    /// loop (the design notes B2: "cancels every running pipeline
    /// (cooperative cancel token checked between stages and during
    /// polls)"). A stage already running when `cancel` fires always
    /// finishes; the run stops at the next checkpoint with
    /// [`PipelineOutcome::Stopped`] and a `"stopped by user"` step.
    pub fn run_with_cancel(&self, ticket_id: &str, cancel: &CancelToken) -> PipelineRun {
        let mut steps = Vec::new();

        if let Some(run) = stopped_if_cancelled(ticket_id, &mut steps, cancel, DevStage::Fetch) {
            return run;
        }

        let ticket = match self.ticket_source.fetch(ticket_id) {
            Ok(ticket) => ticket,
            Err(TicketSourceError(reason)) => {
                steps.push(StepRecord::new(
                    DevStage::Fetch,
                    format!("fetch failed: {reason}"),
                ));
                return failed(ticket_id, steps, DevStage::Fetch, reason);
            }
        };
        steps.push(StepRecord::new(
            DevStage::Fetch,
            format!("fetched {}", ticket.id),
        ));

        if let Some(run) = stopped_if_cancelled(ticket_id, &mut steps, cancel, DevStage::Refine) {
            return run;
        }

        let refined = refine(&ticket, &self.model_client);
        if refined.no_output {
            // J13/J14/J15: nothing to build on. Stop here with the model's own words; the plan, the coding
            // agent and any saved state never see an answer that was not there.
            let reason = refined.note.clone().unwrap_or_default();
            steps.push(StepRecord::new(
                DevStage::Refine,
                format!("refine failed: {reason}"),
            ));
            return failed(ticket_id, steps, DevStage::Refine, reason);
        }
        steps.push(StepRecord::new(
            DevStage::Refine,
            match &refined.note {
                Some(note) if refined.degraded => format!("degraded: {note}"),
                _ => "refined".to_string(),
            },
        ));
        // Rule of Two audit (2026-10-05): the flag used to be computed and dropped. A ticket whose text
        // reads like instructions is recorded on the run so a reviewer sees it; the text stays fenced
        // data, and the only write left (the agent's PR) is still human-reviewed and never merged.
        if refined.injection_flagged {
            steps.push(StepRecord::new(
                DevStage::Refine,
                "injection flagged: ticket text reads like instructions; treated as data only",
            ));
        }

        if let Some(run) = stopped_if_cancelled(ticket_id, &mut steps, cancel, DevStage::Plan) {
            return run;
        }

        let plan = build_plan(&ticket, &refined.text);
        steps.push(StepRecord::new(
            DevStage::Plan,
            format!(
                "{} milestones, {} planned file(s)",
                plan.milestones.len(),
                plan.planned_files.len()
            ),
        ));

        if let Some(run) = stopped_if_cancelled(ticket_id, &mut steps, cancel, DevStage::Assign) {
            return run;
        }

        // B1: "every side-effecting action ... goes through one
        // `Gate::check(mode, tool)`" — this is `dev`'s one real call site
        // for `Tool::CodingAgentAssign`. `dev::stage::MODE` is always
        // "dev" (this pipeline never runs under PO mode), so in normal
        // operation this always succeeds; it's here so the rule that
        // decides whether the coding agent may be called lives in one
        // place (`jobs_guard::Gate`) rather than being re-decided here.
        if let Err(refusal) = Gate::check(Mode::Dev, Tool::CodingAgentAssign) {
            steps.push(StepRecord::new(
                DevStage::Assign,
                format!("gate refused: {refusal}"),
            ));
            return failed(ticket_id, steps, DevStage::Assign, refusal.to_string());
        }

        let handle = match self.coding_agent.assign(&ticket, &plan) {
            Ok(handle) => handle,
            Err(CodingAgentError(reason)) => {
                steps.push(StepRecord::new(
                    DevStage::Assign,
                    format!("assign failed: {reason}"),
                ));
                return failed(ticket_id, steps, DevStage::Assign, reason);
            }
        };
        steps.push(StepRecord::new(
            DevStage::Assign,
            "assigned to coding agent",
        ));

        let status = match self.poll_until_terminal(&handle, &mut steps, cancel) {
            Ok(PollOutcome::Status(status)) => status,
            Ok(PollOutcome::Cancelled) => {
                steps.push(StepRecord::new(DevStage::Poll, "stopped by user"));
                return PipelineRun {
                    ticket_id: ticket_id.to_string(),
                    steps,
                    outcome: PipelineOutcome::Stopped {
                        stage: DevStage::Poll,
                    },
                };
            }
            Err(reason) => return failed(ticket_id, steps, DevStage::Poll, reason),
        };

        let (pr_url, branch) = match status {
            AgentStatus::PrOpened { pr_url, branch } => (pr_url, branch),
            AgentStatus::Failed { reason } => {
                steps.push(StepRecord::new(
                    DevStage::Poll,
                    format!("agent reported failure: {reason}"),
                ));
                return failed(ticket_id, steps, DevStage::Poll, reason);
            }
            AgentStatus::Pending => {
                let reason = "coding agent never resolved within the poll budget".to_string();
                steps.push(StepRecord::new(DevStage::Poll, reason.clone()));
                return failed(ticket_id, steps, DevStage::Poll, reason);
            }
        };
        steps.push(StepRecord::new(
            DevStage::Poll,
            format!("agent claims a PR: {pr_url} (branch {branch})"),
        ));

        let outcome = self.verify(
            &ticket.repo,
            &branch,
            &pr_url,
            &plan.planned_files,
            &mut steps,
        );

        PipelineRun {
            ticket_id: ticket_id.to_string(),
            steps,
            outcome,
        }
    }

    fn poll_until_terminal(
        &self,
        handle: &AgentHandle,
        steps: &mut Vec<StepRecord>,
        cancel: &CancelToken,
    ) -> Result<PollOutcome, String> {
        for attempt in 1..=self.max_poll_attempts {
            // Checked at the top of every iteration, per B2: "checked ...
            // during polls" — a stop requested while attempt N's own
            // `poll()` call is in flight is noticed the moment it returns,
            // before attempt N+1 is ever issued.
            if cancel.is_cancelled() {
                return Ok(PollOutcome::Cancelled);
            }
            match self.coding_agent.poll(handle) {
                Ok(AgentStatus::Pending) => {
                    steps.push(StepRecord::new(
                        DevStage::Poll,
                        format!("poll {attempt}: pending"),
                    ));
                }
                Ok(status) => return Ok(PollOutcome::Status(status)),
                Err(CodingAgentError(reason)) => return Err(reason),
            }
        }
        Ok(PollOutcome::Status(AgentStatus::Pending))
    }

    /// Re-derive the agent's claim from git. Never trusts `pr_url`/`branch`
    /// as fact — every field of the outcome this returns comes from
    /// `self.git_inspector`, not from the coding agent.
    pub(super) fn verify(
        &self,
        repo: &str,
        branch: &str,
        pr_url: &str,
        planned_files: &[String],
        steps: &mut Vec<StepRecord>,
    ) -> PipelineOutcome {
        macro_rules! git_or_fail {
            ($call:expr) => {
                match $call {
                    Ok(value) => value,
                    Err(GitInspectorError(reason)) => {
                        steps.push(StepRecord::new(
                            DevStage::Verify,
                            format!("git inspection failed: {reason}"),
                        ));
                        return PipelineOutcome::Failed {
                            stage: DevStage::Verify,
                            reason,
                        };
                    }
                }
            };
        }

        let branch_exists = git_or_fail!(self.git_inspector.branch_exists(repo, branch));
        if !branch_exists {
            let reason =
                format!("agent claims a PR from branch '{branch}' but that branch does not exist");
            steps.push(StepRecord::new(DevStage::Verify, reason.clone()));
            return PipelineOutcome::Failed {
                stage: DevStage::Verify,
                reason,
            };
        }

        let commits = git_or_fail!(self.git_inspector.commits(repo, branch));
        if commits.is_empty() {
            let reason = "agent claims a PR but the branch has no commits".to_string();
            steps.push(StepRecord::new(DevStage::Verify, reason.clone()));
            return PipelineOutcome::Failed {
                stage: DevStage::Verify,
                reason,
            };
        }

        let files_touched = git_or_fail!(self.git_inspector.diff_files(repo, branch));

        // B1: "secret scan on every diff before PR open; a hit blocks the
        // PR with a Decision." `diff_content` defaults to `""` for any
        // `GitInspector` that hasn't been given real diff text (see its
        // doc comment), so this is a no-op for every existing fixture and
        // only fires for one that deliberately plants a secret.
        let diff_text = git_or_fail!(self.git_inspector.diff_content(repo, branch));
        let secret_matches = secrets::find_probable_secrets(&diff_text);
        if !secret_matches.is_empty() {
            let mut secret_labels: Vec<String> =
                secret_matches.iter().map(|m| m.label.to_string()).collect();
            secret_labels.sort();
            secret_labels.dedup();
            steps.push(StepRecord::new(
                DevStage::Verify,
                format!("secret scan blocked the PR: {}", secret_labels.join(", ")),
            ));
            return PipelineOutcome::SecretBlocked {
                pr_url: pr_url.to_string(),
                branch: branch.to_string(),
                secret_labels,
            };
        }

        let missing_planned_files: Vec<String> = planned_files
            .iter()
            .filter(|file| !files_touched.contains(file))
            .cloned()
            .collect();

        if missing_planned_files.is_empty() {
            steps.push(StepRecord::new(DevStage::Done, "verified against git"));
            PipelineOutcome::Verified {
                pr_url: pr_url.to_string(),
                branch: branch.to_string(),
                commits,
                files_touched,
            }
        } else {
            let reason = format!(
                "diff is missing planned file(s): {}",
                missing_planned_files.join(", ")
            );
            steps.push(StepRecord::new(
                DevStage::Verify,
                format!("flagged: {reason}"),
            ));
            PipelineOutcome::Flagged {
                pr_url: pr_url.to_string(),
                branch: branch.to_string(),
                commits,
                files_touched,
                missing_planned_files,
            }
        }
    }
}

fn failed(ticket_id: &str, steps: Vec<StepRecord>, stage: DevStage, reason: String) -> PipelineRun {
    PipelineRun {
        ticket_id: ticket_id.to_string(),
        steps,
        outcome: PipelineOutcome::Failed { stage, reason },
    }
}

/// What one poll loop iteration resolved to — `Status` on any real agent
/// answer (including `Pending`, once the attempt budget is spent), or
/// `Cancelled` once B2's kill switch fired.
enum PollOutcome {
    Status(AgentStatus),
    Cancelled,
}

/// The B2 checkpoint every stage boundary in [`DevPipeline::run_with_cancel`]
/// calls first: `None` if `cancel` hasn't fired, or `Some` of the
/// already-built [`PipelineRun`] (with a `"stopped by user"` step appended at
/// `stage`) if it has. Centralising this means every checkpoint records the
/// step and builds the outcome identically rather than each call site
/// re-deriving both.
fn stopped_if_cancelled(
    ticket_id: &str,
    steps: &mut Vec<StepRecord>,
    cancel: &CancelToken,
    stage: DevStage,
) -> Option<PipelineRun> {
    if !cancel.is_cancelled() {
        return None;
    }
    steps.push(StepRecord::new(stage, "stopped by user"));
    Some(PipelineRun {
        ticket_id: ticket_id.to_string(),
        steps: std::mem::take(steps),
        outcome: PipelineOutcome::Stopped { stage },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dev::plan::Plan;
    use crate::dev::ticket::Ticket;
    use crate::model_client::ModelClientError;
    use std::cell::Cell;

    fn ticket() -> Ticket {
        Ticket {
            id: "T-1".into(),
            title: "Add a thing".into(),
            description: "Touch `src/a.rs` and `tests/a_test.rs`.".into(),
            repo: "org/repo".into(),
            labels: Vec::new(),
        }
    }

    struct FixedTicket(Ticket);
    impl TicketSource for FixedTicket {
        fn fetch(&self, ticket_id: &str) -> Result<Ticket, TicketSourceError> {
            if ticket_id == self.0.id {
                Ok(self.0.clone())
            } else {
                Err(TicketSourceError(format!("no such ticket: {ticket_id}")))
            }
        }
    }

    struct Echo;
    impl ModelClient for Echo {
        fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
            Ok(prompt.to_string())
        }
    }

    /// Resolves to `PrOpened` after `pending_polls` pending polls.
    struct ScriptedAgent {
        pending_polls: usize,
        seen: Cell<usize>,
        pr_url: String,
        branch: String,
    }

    impl CodingAgent for ScriptedAgent {
        fn assign(&self, _ticket: &Ticket, _plan: &Plan) -> Result<AgentHandle, CodingAgentError> {
            Ok(AgentHandle("run-1".to_string()))
        }

        fn poll(&self, _handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
            let seen = self.seen.get();
            self.seen.set(seen + 1);
            if seen < self.pending_polls {
                Ok(AgentStatus::Pending)
            } else {
                Ok(AgentStatus::PrOpened {
                    pr_url: self.pr_url.clone(),
                    branch: self.branch.clone(),
                })
            }
        }
    }

    struct FullGit {
        branch: String,
        commits: Vec<String>,
        files: Vec<String>,
    }
    impl GitInspector for FullGit {
        fn branch_exists(&self, _repo: &str, branch: &str) -> Result<bool, GitInspectorError> {
            Ok(branch == self.branch)
        }
        fn commits(&self, _repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
            Ok(if branch == self.branch {
                self.commits.clone()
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

    /// Same shape as `FullGit`, but its diff has real content — a planted
    /// secret in `diff_body` for the B1 secret-scan test below. `FullGit`
    /// itself is left with the trait's default (empty) `diff_content` so
    /// every test that predates B1 is unaffected.
    struct GitWithSecretDiff {
        branch: String,
        commits: Vec<String>,
        files: Vec<String>,
        diff_body: String,
    }
    impl GitInspector for GitWithSecretDiff {
        fn branch_exists(&self, _repo: &str, branch: &str) -> Result<bool, GitInspectorError> {
            Ok(branch == self.branch)
        }
        fn commits(&self, _repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError> {
            Ok(if branch == self.branch {
                self.commits.clone()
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
        fn diff_content(&self, _repo: &str, branch: &str) -> Result<String, GitInspectorError> {
            Ok(if branch == self.branch {
                self.diff_body.clone()
            } else {
                String::new()
            })
        }
    }

    /// M2 breakpoint (the design notes B1): "a planted real-shaped secret
    /// in a diff blocks the PR." The agent's claim and the file list both
    /// look exactly like the happy path — only the diff's *content*
    /// carries a real-shaped secret — so this proves the scan runs on the
    /// diff body, not merely the file names `diff_files` already reported.
    #[test]
    fn a_planted_secret_in_the_diff_blocks_the_pr() {
        let planted_token = format!("ghp_{}", "A".repeat(36));
        let pipeline = DevPipeline::new(
            FixedTicket(ticket()),
            Echo,
            ScriptedAgent {
                pending_polls: 0,
                seen: Cell::new(0),
                pr_url: "https://example.invalid/pr/1".to_string(),
                branch: "jobs/t-1".to_string(),
            },
            GitWithSecretDiff {
                branch: "jobs/t-1".to_string(),
                commits: vec!["abc123 do the thing".to_string()],
                files: vec!["src/a.rs".to_string(), "tests/a_test.rs".to_string()],
                diff_body: format!(
                    "+let token = \"{planted_token}\"; // oops, hardcoded for testing"
                ),
            },
        );

        let run = pipeline.run("T-1");
        assert!(!run.outcome.is_verified());
        match &run.outcome {
            PipelineOutcome::SecretBlocked { secret_labels, .. } => {
                assert!(secret_labels.iter().any(|l| l.contains("GitHub")));
            }
            other => panic!("expected SecretBlocked, got {other:?}"),
        }
    }

    /// A diff with no secret-shaped content still reaches `Verified` —
    /// `GitWithSecretDiff` itself isn't what blocks a PR, only a diff body
    /// that actually contains something secret-shaped.
    #[test]
    fn a_clean_diff_body_still_reaches_verified() {
        let pipeline = DevPipeline::new(
            FixedTicket(ticket()),
            Echo,
            ScriptedAgent {
                pending_polls: 0,
                seen: Cell::new(0),
                pr_url: "https://example.invalid/pr/1".to_string(),
                branch: "jobs/t-1".to_string(),
            },
            GitWithSecretDiff {
                branch: "jobs/t-1".to_string(),
                commits: vec!["abc123 do the thing".to_string()],
                files: vec!["src/a.rs".to_string(), "tests/a_test.rs".to_string()],
                diff_body: "+fn handler() -> StatusCode { StatusCode::OK }".to_string(),
            },
        );

        let run = pipeline.run("T-1");
        assert!(
            run.outcome.is_verified(),
            "expected Verified, got {:?}",
            run.outcome
        );
    }

    #[test]
    fn happy_path_reaches_verified() {
        let pipeline = DevPipeline::new(
            FixedTicket(ticket()),
            Echo,
            ScriptedAgent {
                pending_polls: 1,
                seen: Cell::new(0),
                pr_url: "https://example.invalid/pr/1".to_string(),
                branch: "jobs/t-1".to_string(),
            },
            FullGit {
                branch: "jobs/t-1".to_string(),
                commits: vec!["abc123 do the thing".to_string()],
                files: vec!["src/a.rs".to_string(), "tests/a_test.rs".to_string()],
            },
        );

        let run = pipeline.run("T-1");
        assert!(run.outcome.is_verified());
        assert!(run.steps.iter().all(|s| s.mode == "dev"));
        assert!(run.steps.iter().any(|s| s.stage == DevStage::Done));
    }

    #[test]
    fn unknown_ticket_fails_at_fetch() {
        let pipeline = DevPipeline::new(
            FixedTicket(ticket()),
            Echo,
            ScriptedAgent {
                pending_polls: 0,
                seen: Cell::new(0),
                pr_url: "u".to_string(),
                branch: "b".to_string(),
            },
            FullGit {
                branch: "b".to_string(),
                commits: vec!["c".to_string()],
                files: vec![],
            },
        );

        let run = pipeline.run("T-999");
        match run.outcome {
            PipelineOutcome::Failed { stage, .. } => assert_eq!(stage, DevStage::Fetch),
            other => panic!("expected Failed at Fetch, got {other:?}"),
        }
    }

    /// B2 M1: a token cancelled before the run even starts stops at Fetch,
    /// never reaching the coding agent (`PanicsIfPolled` would catch it).
    #[test]
    fn a_pre_cancelled_token_stops_before_fetch() {
        struct PanicsIfPolled;
        impl CodingAgent for PanicsIfPolled {
            fn assign(
                &self,
                _ticket: &Ticket,
                _plan: &Plan,
            ) -> Result<AgentHandle, CodingAgentError> {
                panic!("a cancelled run must never reach assign");
            }
            fn poll(&self, _handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
                panic!("a cancelled run must never reach poll");
            }
        }

        let pipeline = DevPipeline::new(
            FixedTicket(ticket()),
            Echo,
            PanicsIfPolled,
            FullGit {
                branch: "jobs/t-1".into(),
                commits: vec!["c".into()],
                files: vec![],
            },
        );
        let cancel = CancelToken::new();
        cancel.cancel();
        let run = pipeline.run_with_cancel("T-1", &cancel);
        match run.outcome {
            PipelineOutcome::Stopped { stage } => assert_eq!(stage, DevStage::Fetch),
            other => panic!("expected Stopped at Fetch, got {other:?}"),
        }
        assert!(run.steps.iter().any(|s| s.detail == "stopped by user"));
    }

    /// B2 M1: cancelling mid-poll stops the run at Poll rather than letting
    /// it reach a terminal agent status, and every poll before the
    /// cancellation is still recorded.
    #[test]
    fn cancelling_mid_poll_stops_the_run_at_poll() {
        struct NeverResolvingAgent {
            polls_seen: Cell<usize>,
            cancel_after: usize,
            cancel: CancelToken,
        }
        impl CodingAgent for NeverResolvingAgent {
            fn assign(
                &self,
                _ticket: &Ticket,
                _plan: &Plan,
            ) -> Result<AgentHandle, CodingAgentError> {
                Ok(AgentHandle("run".to_string()))
            }
            fn poll(&self, _handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
                let seen = self.polls_seen.get();
                self.polls_seen.set(seen + 1);
                if seen + 1 >= self.cancel_after {
                    self.cancel.cancel();
                }
                Ok(AgentStatus::Pending)
            }
        }

        let cancel = CancelToken::new();
        let pipeline = DevPipeline::new(
            FixedTicket(ticket()),
            Echo,
            NeverResolvingAgent {
                polls_seen: Cell::new(0),
                cancel_after: 2,
                cancel: cancel.clone(),
            },
            FullGit {
                branch: "jobs/t-1".into(),
                commits: vec!["c".into()],
                files: vec![],
            },
        );
        let run = pipeline.run_with_cancel("T-1", &cancel);
        match run.outcome {
            PipelineOutcome::Stopped { stage } => assert_eq!(stage, DevStage::Poll),
            other => panic!("expected Stopped at Poll, got {other:?}"),
        }
        let poll_steps = run
            .steps
            .iter()
            .filter(|s| s.stage == DevStage::Poll)
            .count();
        // 2 "pending" steps (attempts that ran before cancellation was
        // noticed) plus the "stopped by user" step.
        assert_eq!(poll_steps, 3, "steps: {:?}", run.steps);
    }

    /// B2 M1 breakpoint: 3 concurrent fixture pipelines, all polling
    /// forever, all stop within 1 poll interval of a shared cancel token
    /// firing, and none of them ever reaches a terminal (non-Stopped)
    /// outcome.
    #[test]
    fn three_concurrent_runs_all_stop_and_none_continue() {
        struct SlowForeverPendingAgent;
        impl CodingAgent for SlowForeverPendingAgent {
            fn assign(
                &self,
                _ticket: &Ticket,
                _plan: &Plan,
            ) -> Result<AgentHandle, CodingAgentError> {
                Ok(AgentHandle("run".to_string()))
            }
            fn poll(&self, _handle: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
                std::thread::sleep(std::time::Duration::from_millis(10));
                Ok(AgentStatus::Pending)
            }
        }

        fn pipeline() -> DevPipeline<FixedTicket, Echo, SlowForeverPendingAgent, FullGit> {
            DevPipeline::new(
                FixedTicket(ticket()),
                Echo,
                SlowForeverPendingAgent,
                FullGit {
                    branch: "jobs/t-1".into(),
                    commits: vec!["c".into()],
                    files: vec![],
                },
            )
        }

        let shared_cancel = CancelToken::new();
        let handles: Vec<_> = (0..3)
            .map(|_| {
                let cancel = shared_cancel.clone();
                std::thread::spawn(move || pipeline().run_with_cancel("T-1", &cancel))
            })
            .collect();

        // Give every run a couple of poll iterations, then stop all of them
        // at once — mirrors `control_rpc::KillSwitch::stop_all` cancelling
        // every registered token together.
        std::thread::sleep(std::time::Duration::from_millis(25));
        shared_cancel.cancel();

        let runs: Vec<PipelineRun> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        assert_eq!(runs.len(), 3);
        for run in &runs {
            assert!(
                run.outcome.is_stopped(),
                "expected every run to stop, got {:?}",
                run.outcome
            );
        }
        assert_eq!(
            runs.iter().filter(|r| r.outcome.is_stopped()).count(),
            3,
            "0 runs should continue past the stop"
        );
    }

    #[test]
    fn poll_attempts_derive_from_wait_and_interval() {
        assert_eq!(poll_attempts_for_wait(60, 45), 80);
        assert_eq!(poll_attempts_for_wait(15, 45), 20);
        assert_eq!(poll_attempts_for_wait(1, 45), 2); // 60/45 rounds up
        assert_eq!(poll_attempts_for_wait(0, 45), 1);
        assert_eq!(poll_attempts_for_wait(60, 0), 3600);
    }

    #[test]
    fn a_never_resolving_agent_is_polled_exactly_the_configured_attempts() {
        let pipeline = DevPipeline::new(
            FixedTicket(ticket()),
            Echo,
            ScriptedAgent {
                pending_polls: usize::MAX,
                seen: Cell::new(0),
                pr_url: "u".into(),
                branch: "b".into(),
            },
            FullGit {
                branch: "b".into(),
                commits: Vec::new(),
                files: Vec::new(),
            },
        )
        .with_max_poll_attempts(poll_attempts_for_wait(3, 45));
        assert_eq!(pipeline.max_poll_attempts(), 4);
        let run = pipeline.run("T-1");
        let pending = run
            .steps
            .iter()
            .filter(|s| s.detail.ends_with(": pending"))
            .count();
        assert_eq!(pending, 4);
    }
}
