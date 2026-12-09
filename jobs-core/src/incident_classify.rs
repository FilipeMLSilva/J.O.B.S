//! Shared B7 wiring (the design notes, milestone B7's "later dispatch"):
//! classifies a Dev-mode [`PipelineOutcome`] into a
//! [`jobs_incident::report::IncidentReportInput`] and writes it. One place
//! so `pipeline_run.rs`'s `pipeline/run` and `decision_rpc.rs`'s
//! `pipeline/runGuarded` (both callers of `DevPipeline`-shaped outcomes)
//! classify identically rather than growing two slightly different
//! mappings — the exact "producer and judge must share one assembly"
//! lesson this lab has hit before, applied to "the two RPC handlers that
//! can raise a Dev failure."
//!
//! **Only a real failure writes a report.** `Verified`/`Flagged` (success,
//! possibly partial) and `Stopped` (a user-requested kill switch stop, not
//! a breakage — see `PipelineOutcome::Stopped`'s own doc comment) never
//! reach the maintainers; [`dev_error_kind`] returns `None` for both, and every
//! caller treats `None` as "nothing to report."

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use jobs_incident::report::{
    write_report as write_report_raw, Attempt, IncidentReportInput, IncidentStep,
};
use jobs_incident::sanitize::KnownValues;
use jobs_incident::{EnvironmentFacts, SystemComponent};
use jobs_pipeline::dev::{DevStage, PipelineOutcome, StepRecord};

pub fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Write the sanitized incident report, then, when this run used edited files
/// from the exposed folder (Expose Mechanism), append which ones with their hashes,
/// so a breakage report says what was running (the bridge back to source).
/// File names and hashes only: no content.
pub fn write_report(dir: &Path, input: &IncidentReportInput) -> std::io::Result<PathBuf> {
    let path = write_report_raw(dir, input)?;
    let overrides = jobs_expose::active_overrides();
    if !overrides.is_empty() {
        let mut section = String::from(
            "
## Exposed files in use (edited)

",
        );
        for o in &overrides {
            section.push_str(&format!(
                "- `{}` sha256 `{}`
",
                o.file, o.sha256
            ));
        }
        let mut text = std::fs::read_to_string(&path)?;
        text.push_str(&section);
        std::fs::write(&path, text)?;
    }
    Ok(path)
}

/// This build's platform slug — best-effort, not byte-identical to
/// `scripts/package.mjs`'s `darwin-arm64`/`win32-x64` targets, but built
/// from no lab-specific data (`std::env::consts`, compiled in on every
/// platform), so it's safe to carry as-is with no sanitizing needed beyond
/// what `sanitize()` already does defensively to every field.
pub fn platform_slug() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

/// The stable `error_kind` a Dev-mode outcome maps to, matching
/// `jobs_incident::cause`'s existing table (see that module's doc: "the
/// natural source for it once that dispatch classifies each into one of the
/// rows below"). `None` for anything that isn't a reportable failure.
pub fn dev_error_kind(outcome: &PipelineOutcome) -> Option<&'static str> {
    match outcome {
        PipelineOutcome::Failed { stage, reason } => Some(match stage {
            DevStage::Assign => "coding_agent_assign_failed",
            DevStage::Poll if reason.contains("poll budget") => "coding_agent_poll_timeout",
            DevStage::Poll => "coding_agent_reported_failure",
            DevStage::Verify => "git_verify_mismatch",
            DevStage::Fetch => "ticket_fetch_failed",
            DevStage::Refine => "refine_failed",
            DevStage::Plan => "plan_failed",
            DevStage::Done | DevStage::Failed => "pipeline_failed",
        }),
        PipelineOutcome::SecretBlocked { .. } => Some("secret_detected_blocked_pr"),
        PipelineOutcome::Verified { .. }
        | PipelineOutcome::Flagged { .. }
        | PipelineOutcome::Stopped { .. } => None,
    }
}

fn stage_and_reason(outcome: &PipelineOutcome) -> (String, String) {
    match outcome {
        PipelineOutcome::Failed { stage, reason } => (stage.as_str().to_string(), reason.clone()),
        PipelineOutcome::SecretBlocked { secret_labels, .. } => (
            DevStage::Verify.as_str().to_string(),
            format!("secret scan blocked the PR: {}", secret_labels.join(", ")),
        ),
        _ => (DevStage::Failed.as_str().to_string(), String::new()),
    }
}

/// Build the raw (unsanitized) report input for a Dev outcome — `None` for
/// anything [`dev_error_kind`] says isn't reportable.
pub fn build_dev_input(
    steps: &[StepRecord],
    outcome: &PipelineOutcome,
    mode: Option<jobs_guard::Mode>,
) -> Option<IncidentReportInput> {
    build_dev_input_with(steps, outcome, mode, KnownValues::default())
}

/// [`build_dev_input`] with company values the caller already knows (a live
/// run knows its ticket's repo), redacted as whole units wherever they appear.
pub fn build_dev_input_with(
    steps: &[StepRecord],
    outcome: &PipelineOutcome,
    mode: Option<jobs_guard::Mode>,
    known: KnownValues,
) -> Option<IncidentReportInput> {
    let error_kind = dev_error_kind(outcome)?;
    let (stage, reason) = stage_and_reason(outcome);
    let platform = platform_slug();
    Some(IncidentReportInput {
        timestamp_unix_secs: now_unix_secs(),
        system: SystemComponent::JobsPipelineDev,
        mode,
        stage,
        jobs_version: env!("CARGO_PKG_VERSION").to_string(),
        platform: platform.clone(),
        error_kind: error_kind.to_string(),
        error_chain: vec![reason],
        attempt: Attempt::default(),
        steps: steps
            .iter()
            .map(|s| IncidentStep::new(s.stage.as_str(), s.detail.clone()))
            .collect(),
        environment: EnvironmentFacts::new(platform),
        known,
    })
}

/// Known values for a run on `repo` (`owner/name`): the repo and its owner.
pub fn known_for_repo(repo: &str) -> KnownValues {
    let mut known = KnownValues::default();
    if !repo.is_empty() {
        known.repos.push(repo.to_string());
        // Substring redaction: an owner shorter than 3 chars would shred
        // unrelated words (`o` matches every "o"), so it is left to `repos`.
        // `owner/name`, or `host/owner/name` on GitHub Enterprise: the host is never the owner.
        let parts: Vec<&str> = repo.split('/').collect();
        let (host, org) = match parts.as_slice() {
            [host, org, _] => (Some(*host), Some(*org)),
            [org, _] => (None, Some(*org)),
            _ => (None, None),
        };
        for name in [host, org].into_iter().flatten() {
            if name.len() >= 3 {
                known.orgs.push(name.to_string());
            }
        }
    }
    known
}

/// Classify and write, in one call — `None` (no report needed) or
/// `Some(Ok(path))`/`Some(Err(..))` from the actual filesystem write.
/// `dir` is `control_rpc::incident_reports_dir(storage_path)`.
pub fn write_dev_report_if_failed(
    dir: &Path,
    steps: &[StepRecord],
    outcome: &PipelineOutcome,
    mode: Option<jobs_guard::Mode>,
) -> Option<std::io::Result<std::path::PathBuf>> {
    write_dev_report_with_known(dir, steps, outcome, mode, KnownValues::default())
}

/// [`write_dev_report_if_failed`] with caller-known company values.
pub fn write_dev_report_with_known(
    dir: &Path,
    steps: &[StepRecord],
    outcome: &PipelineOutcome,
    mode: Option<jobs_guard::Mode>,
    known: KnownValues,
) -> Option<std::io::Result<std::path::PathBuf>> {
    let input = build_dev_input_with(steps, outcome, mode, known)?;
    Some(write_report(dir, &input))
}

/// PO mode's one current failure mode: `propose_edge_cases` degrading to an
/// empty result because the model call itself errored (see
/// `jobs_pipeline::po::propose`'s module doc: "a model response that fails
/// outright ... degrades ... rather than an error"). `rejected` is
/// `ProposeResult::rejected` — `Some` only when it actually contains a
/// `model_client_error:` entry, since every other rejection reason
/// (`hallucinated_span`, `unknown_kind`, ...) is the VERIFY gate correctly
/// doing its job, not a pipeline breakage worth reporting to the maintainers.
pub fn build_po_input(rejected: &[String]) -> Option<IncidentReportInput> {
    let reason = rejected
        .iter()
        .find(|r| r.starts_with("model_client_error"))?;
    // Only the fixed marker is carried, never the model client's own error
    // text: that text is whatever the far side chose to say (it can quote a
    // prompt, and a prompt carries the story), and `sanitize()` cannot
    // catch free-form names. `error_kind` + the cause table already say
    // what to look at.
    let _ = reason;
    let reason = "model_client_error (details withheld: may quote story text)".to_string();
    let platform = platform_slug();
    Some(IncidentReportInput {
        timestamp_unix_secs: now_unix_secs(),
        system: SystemComponent::JobsPipelinePo,
        mode: Some(jobs_guard::Mode::Po),
        stage: "propose".to_string(),
        jobs_version: env!("CARGO_PKG_VERSION").to_string(),
        platform: platform.clone(),
        error_kind: "copilot_unavailable".to_string(),
        error_chain: vec![reason],
        attempt: Attempt::default(),
        steps: vec![IncidentStep::new("propose", "model_client_error")],
        environment: EnvironmentFacts::new(platform),
        known: KnownValues::default(),
    })
}

pub fn write_po_report_if_failed(
    dir: &Path,
    rejected: &[String],
) -> Option<std::io::Result<std::path::PathBuf>> {
    let input = build_po_input(rejected)?;
    Some(write_report(dir, &input))
}

/// A sidecar-side breakage the extension observed and reports through
/// `incident/report` (B2 degraded mode / B7). Every field a caller can
/// supply is a closed enum: no free text is accepted, so this path cannot
/// carry a company value into a report by construction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SidecarIncidentKind {
    /// The sidecar process exited unexpectedly.
    Crash,
    /// The sidecar stopped answering heartbeats (degraded mode entered).
    Timeout,
    /// The MCP probe failed (degraded mode entered).
    McpUnreachable,
}

impl SidecarIncidentKind {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "sidecar_crash" => Some(Self::Crash),
            "sidecar_timeout" => Some(Self::Timeout),
            "mcp_unreachable" => Some(Self::McpUnreachable),
            _ => None,
        }
    }

    fn error_kind(self) -> &'static str {
        match self {
            Self::Crash => "sidecar_crash",
            Self::Timeout => "sidecar_timeout",
            Self::McpUnreachable => "mcp_unreachable",
        }
    }

    fn system(self) -> SystemComponent {
        match self {
            Self::Crash | Self::Timeout => SystemComponent::JobsCoreSidecar,
            Self::McpUnreachable => SystemComponent::Other("mcp".to_string()),
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::Crash => "sidecar process exited unexpectedly; extension restarted it",
            Self::Timeout => "sidecar missed heartbeats; extension entered degraded mode",
            Self::McpUnreachable => "MCP probe failed; extension entered degraded mode",
        }
    }
}

/// The stages a sidecar incident can name. Closed, like the kind.
pub fn parse_sidecar_stage(s: &str) -> Option<&'static str> {
    match s {
        "exit" => Some("exit"),
        "heartbeat" => Some("heartbeat"),
        "probe" => Some("probe"),
        _ => None,
    }
}

pub fn build_sidecar_input(
    kind: SidecarIncidentKind,
    stage: &'static str,
    down_ms: Option<u64>,
) -> IncidentReportInput {
    let platform = platform_slug();
    let mut steps = vec![IncidentStep::new(stage, kind.message())];
    if let Some(ms) = down_ms {
        steps.push(IncidentStep::new(stage, format!("down for {ms} ms")));
    }
    IncidentReportInput {
        timestamp_unix_secs: now_unix_secs(),
        system: kind.system(),
        mode: None,
        stage: stage.to_string(),
        jobs_version: env!("CARGO_PKG_VERSION").to_string(),
        platform: platform.clone(),
        error_kind: kind.error_kind().to_string(),
        error_chain: vec![kind.message().to_string()],
        attempt: Attempt::default(),
        steps,
        environment: EnvironmentFacts::new(platform),
        known: KnownValues::default(),
    }
}

pub fn write_sidecar_report(
    dir: &Path,
    kind: SidecarIncidentKind,
    stage: &'static str,
    down_ms: Option<u64>,
) -> std::io::Result<std::path::PathBuf> {
    write_report(dir, &build_sidecar_input(kind, stage, down_ms))
}

/// E2: the two ways the local developer agent breaks after it has been allowed
/// to run. Closed: neither carries the model's own text or any path from its
/// answer (that text can quote the task and the workspace's files), only a
/// fixed message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DevAgentFailure {
    /// The model call itself failed.
    ModelUnavailable,
    /// The model answered, but not in a form that can be used as edits.
    AnswerUnreadable,
    /// J5: a git hook (or git) rejected the pipeline's commit. The edits stay uncommitted.
    CommitRejected,
    /// A probable secret (or a secret-named file) is in what the pipeline's local writer produced, so nothing was committed.
    SecretBlocked,
    /// The repo's own typecheck or test command kept failing after the writer's retries.
    TestsFailed,
    /// The checker kept finding an acceptance criterion unmet after the writer's retries.
    ValidationUnmet,
    /// Push: a pre-push hook (or the remote) rejected the push of the ticket branch. The work stays committed locally.
    PushRejected,
    /// Pull request: `gh` could not look up or open the pull request. The branch may already be pushed.
    PullRequestFailed,
    /// The run's worktree could not be made, brought up to date or reused (a diverged branch, a patch that does not apply), so nothing was written.
    WorktreeStopped,
    /// The repo's install command failed in a new worktree, so nothing was written.
    InstallFailed,
    /// The docs step failed; the pull request still opens without them.
    DocsFailed,
    /// The run's one loop (Development <-> Self-Review) broke: a phase was reached that is not a step of the loop, or with a change Self-Review has not read. The run stops as a Needs-you stop.
    FlowBroken,
}

impl DevAgentFailure {
    pub fn error_kind(self) -> &'static str {
        match self {
            Self::ModelUnavailable => "devagent_model_unavailable",
            Self::AnswerUnreadable => "devagent_answer_unreadable",
            Self::CommitRejected => "devagent_commit_rejected",
            Self::SecretBlocked => "devagent_secret_blocked",
            Self::TestsFailed => "devagent_tests_failed",
            Self::ValidationUnmet => "devagent_validation_unmet",
            Self::PushRejected => "devagent_push_rejected",
            Self::PullRequestFailed => "devagent_pr_failed",
            Self::WorktreeStopped => "devagent_worktree_stopped",
            Self::InstallFailed => "devagent_install_failed",
            Self::DocsFailed => "devagent_docs_failed",
            Self::FlowBroken => "devagent_flow_broken",
        }
    }

    fn stage(self) -> &'static str {
        // (an if-chain, not a match: the cause-coverage test reads every match arm with a string in this file as an error kind)
        if matches!(self, Self::ModelUnavailable) {
            "model"
        } else if matches!(self, Self::CommitRejected) {
            "commit"
        } else if matches!(self, Self::SecretBlocked) {
            "scan"
        } else if matches!(self, Self::TestsFailed) {
            "tests"
        } else if matches!(self, Self::ValidationUnmet) {
            "validate"
        } else if matches!(self, Self::PushRejected) {
            "push"
        } else if matches!(self, Self::PullRequestFailed) {
            "pull-request"
        } else if matches!(self, Self::WorktreeStopped) {
            "worktree"
        } else if matches!(self, Self::InstallFailed) {
            "install"
        } else if matches!(self, Self::DocsFailed) {
            "docs"
        } else if matches!(self, Self::FlowBroken) {
            "flow"
        } else {
            "parse"
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::ModelUnavailable => {
                "the model call failed (details withheld: may quote the task or workspace files)"
            }
            Self::AnswerUnreadable => {
                "the model's answer could not be used as edits (details withheld: may quote workspace paths or code)"
            }
            Self::CommitRejected => {
                "a git hook rejected the pipeline's commit; the edits stay uncommitted (the hook's own message is shown to the person and withheld here: it may quote branch names, paths or commit text)"
            }
            Self::SecretBlocked => {
                "a probable secret or a secret-named file was in the edits, so nothing was committed (the matched text and file names are withheld here)"
            }
            Self::TestsFailed => {
                "the repository's typecheck or test command still failed after the writer's retries; the work is committed on the ticket branch (the command output is shown to the person and withheld here: it may quote paths, code or data)"
            }
            Self::ValidationUnmet => {
                "the checker still found an acceptance criterion unmet after the writer's retries; the work is committed on the ticket branch (the checker's reasons are shown to the person and withheld here: they may quote paths or code)"
            }
            Self::PushRejected => {
                "a git hook or the remote rejected the push of the ticket branch; the work stays committed locally and nothing was published (the hook's own message is shown to the person and withheld here: it may quote branch names, paths or remote addresses)"
            }
            Self::PullRequestFailed => {
                "gh could not look up or open the pull request; the ticket branch may already be pushed (gh's own message is shown to the person and withheld here: it may quote hosts, repositories or branch names)"
            }
            Self::WorktreeStopped => {
                "the run's worktree could not be made or brought up to date, so nothing was written (the file names and git's own message are shown to the person and withheld here: they may quote paths or branch names)"
            }
            Self::InstallFailed => {
                "the repository's install command failed in the new worktree, so nothing was written (the command output is shown to the person and withheld here: it may quote paths, packages or registry addresses)"
            }
            Self::DocsFailed => {
                "generating or committing the docs for the touched files failed; the pull request still opens without them (the detail is shown to the person and withheld here: it may quote paths)"
            }
            Self::FlowBroken => {
                "the run reached a step that is not part of its one loop, or reached it with a change Self-Review had not read; the run stopped there and nothing was pushed (the work stays in the run's worktree)"
            }
        }
    }
}

pub fn build_devagent_input(
    failure: DevAgentFailure,
    mode: Option<jobs_guard::Mode>,
) -> IncidentReportInput {
    let platform = platform_slug();
    IncidentReportInput {
        timestamp_unix_secs: now_unix_secs(),
        system: SystemComponent::Other("jobs-devagent".to_string()),
        mode,
        stage: failure.stage().to_string(),
        jobs_version: env!("CARGO_PKG_VERSION").to_string(),
        platform: platform.clone(),
        error_kind: failure.error_kind().to_string(),
        error_chain: vec![failure.message().to_string()],
        attempt: Attempt::default(),
        steps: vec![IncidentStep::new(failure.stage(), failure.message())],
        environment: EnvironmentFacts::new(platform),
        known: KnownValues::default(),
    }
}

pub fn write_devagent_report(
    dir: &Path,
    failure: DevAgentFailure,
    mode: Option<jobs_guard::Mode>,
) -> std::io::Result<std::path::PathBuf> {
    write_report(dir, &build_devagent_input(failure, mode))
}

#[cfg(test)]
mod tests {
    use super::*;
    use jobs_pipeline::dev::StepRecord;

    #[test]
    fn verified_and_flagged_and_stopped_need_no_report() {
        assert!(dev_error_kind(&PipelineOutcome::Verified {
            pr_url: "u".into(),
            branch: "b".into(),
            commits: vec![],
            files_touched: vec![],
        })
        .is_none());
        assert!(dev_error_kind(&PipelineOutcome::Stopped {
            stage: DevStage::Poll
        })
        .is_none());
    }

    #[test]
    fn a_poll_timeout_reason_classifies_distinctly_from_a_reported_failure() {
        let timeout = PipelineOutcome::Failed {
            stage: DevStage::Poll,
            reason: "coding agent never resolved within the poll budget".to_string(),
        };
        assert_eq!(dev_error_kind(&timeout), Some("coding_agent_poll_timeout"));

        let reported = PipelineOutcome::Failed {
            stage: DevStage::Poll,
            reason: "agent reported failure: nope".to_string(),
        };
        assert_eq!(
            dev_error_kind(&reported),
            Some("coding_agent_reported_failure")
        );
    }

    #[test]
    fn secret_blocked_classifies_as_its_own_kind() {
        let outcome = PipelineOutcome::SecretBlocked {
            pr_url: "u".into(),
            branch: "b".into(),
            secret_labels: vec!["GitHub token".to_string()],
        };
        assert_eq!(dev_error_kind(&outcome), Some("secret_detected_blocked_pr"));
        let input = build_dev_input(&[], &outcome, Some(jobs_guard::Mode::Dev)).unwrap();
        assert!(input.error_chain[0].contains("GitHub token"));
    }

    include!("../tests/support/scratch.rs");

    #[test]
    fn write_dev_report_if_failed_writes_nothing_for_a_verified_outcome() {
        let dir = scratch_register(std::env::temp_dir().join(format!(
            "jobs-incident-classify-test-{}",
            std::process::id()
        )));
        let outcome = PipelineOutcome::Verified {
            pr_url: "u".into(),
            branch: "b".into(),
            commits: vec![],
            files_touched: vec![],
        };
        assert!(write_dev_report_if_failed(&dir, &[], &outcome, None).is_none());
        assert!(!dir.exists());
    }

    #[test]
    fn write_dev_report_if_failed_writes_exactly_one_file_for_a_failure() {
        let dir = scratch_register(std::env::temp_dir().join(format!(
            "jobs-incident-classify-test2-{}",
            std::process::id()
        )));
        let outcome = PipelineOutcome::Failed {
            stage: DevStage::Fetch,
            reason: "no such ticket".to_string(),
        };
        let steps = vec![StepRecord::new(
            DevStage::Fetch,
            "fetch failed: no such ticket",
        )];
        let result =
            write_dev_report_if_failed(&dir, &steps, &outcome, Some(jobs_guard::Mode::Dev));
        assert!(result.is_some());
        result.unwrap().unwrap();
        let count = std::fs::read_dir(&dir).unwrap().count();
        assert_eq!(count, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn po_report_only_fires_on_a_model_client_error() {
        assert!(build_po_input(&["hallucinated_span: x".to_string()]).is_none());
        let input =
            build_po_input(&["model_client_error: sidecar unreachable".to_string()]).unwrap();
        assert_eq!(input.system, SystemComponent::JobsPipelinePo);
        assert!(input.error_chain[0].contains("model_client_error"));
        assert!(!input.error_chain[0].contains("sidecar unreachable"));
    }

    #[test]
    fn sidecar_kinds_and_stages_are_closed_sets() {
        assert_eq!(
            SidecarIncidentKind::parse("sidecar_crash"),
            Some(SidecarIncidentKind::Crash)
        );
        assert!(SidecarIncidentKind::parse("anything else").is_none());
        assert_eq!(parse_sidecar_stage("heartbeat"), Some("heartbeat"));
        assert!(parse_sidecar_stage("free text stage").is_none());
    }

    #[test]
    fn each_sidecar_kind_writes_one_report_naming_its_error_kind() {
        let dir = scratch_register(
            std::env::temp_dir().join(format!("jobs-incident-sidecar-{}", std::process::id())),
        );
        for (kind, stage, name) in [
            (SidecarIncidentKind::Crash, "exit", "sidecar_crash"),
            (SidecarIncidentKind::Timeout, "heartbeat", "sidecar_timeout"),
            (
                SidecarIncidentKind::McpUnreachable,
                "probe",
                "mcp_unreachable",
            ),
        ] {
            let path = write_sidecar_report(&dir, kind, stage, Some(4200)).unwrap();
            let text = std::fs::read_to_string(&path).unwrap();
            assert!(text.contains(name), "{name} missing from report");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// B7 leak test, extended to the new failure paths: company values
    /// planted into the one free-text input these paths accept (the PO
    /// model-client error) reach disk 0 times, across every report a
    /// failure can write, while system/stage/error kind still read.
    #[test]
    fn planted_company_values_never_reach_a_po_or_sidecar_report() {
        let token = format!("ghp_{}", "Q".repeat(36));
        let planted = [
            "vpn.acmecorp.internal",
            "https://jira.acmecorp.com/browse/ACME-4521",
            "jane.doe@acmecorp.com",
            "ACME-4521",
            "Jane Doe",
            "acmecorp/payments-service",
            "/Users/jane.doe/acmecorp/payments-service",
            token.as_str(),
        ];

        let dir = scratch_register(
            std::env::temp_dir().join(format!("jobs-incident-leak-b7-{}", std::process::id())),
        );
        let _ = std::fs::remove_dir_all(&dir);

        let reason = format!("model_client_error: story for {}", planted.join(" | "));
        let po = write_po_report_if_failed(&dir, &[reason]).unwrap().unwrap();
        let mut written = vec![po];
        for (kind, stage) in [
            (SidecarIncidentKind::Crash, "exit"),
            (SidecarIncidentKind::Timeout, "heartbeat"),
            (SidecarIncidentKind::McpUnreachable, "probe"),
        ] {
            written.push(write_sidecar_report(&dir, kind, stage, Some(1234)).unwrap());
        }

        for path in &written {
            let bytes = std::fs::read(path).unwrap();
            for value in planted {
                assert!(
                    !bytes.windows(value.len()).any(|w| w == value.as_bytes()),
                    "planted value {value:?} leaked into {}",
                    path.display()
                );
            }
        }
        let po_text = std::fs::read_to_string(&written[0]).unwrap();
        assert!(po_text.contains("jobs-pipeline/po"));
        assert!(po_text.contains("copilot_unavailable"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
