//! The incident report's data model and the two operations that build one:
//! [`sanitize`] (pure) and [`write_report`] (the one place this crate
//! touches the filesystem).
//!
//! **Wiring note for the later dispatch** (the design notes B7 says this
//! crate exposes a clean API now and gets plugged into the pipelines'
//! failure paths in a later dispatch): the natural call site is wherever
//! `jobs-pipeline`'s `dev::pipeline::DevPipeline::run` (or its PO-mode
//! counterpart) reaches a terminal `Failed`/error state, and wherever
//! `jobs-core`'s `serve.rs` catches a sidecar-level error. That caller
//! builds one [`IncidentReportInput`] — classifying whatever error it has
//! into one of `cause::suspected_cause`'s `error_kind` strings, converting
//! its own step log into `IncidentStep`s, and supplying `KnownValues` from
//! whatever it knows about the current ticket/repo — and calls
//! [`write_report`] with the extension's `<globalStorage>/incident-reports/`
//! directory. This crate does not depend on `jobs-pipeline` or `jobs-core`
//! itself, so that classification step lives entirely in the calling code.

use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use jobs_guard::Mode;

use crate::cause::{suspected_cause, SuspectedCause};
use crate::environment::EnvironmentFacts;
use crate::filename::report_filename;
use crate::sanitize::{KnownValues, Redactor};
use crate::system::SystemComponent;
use crate::template;
use crate::timestamp::format_iso8601;

/// How many of the most recent step records a report keeps — an incident
/// report is a snapshot for a human to read, not the full run log.
pub const MAX_RECENT_STEPS: usize = 20;

/// A single text field larger than this is treated as unsafe to run the
/// full sanitizer over (the design notes B7's fail-closed requirement) —
/// see [`SanitizeError::FieldTooLarge`].
pub const MAX_FIELD_BYTES: usize = 50_000;

/// One step of whatever ran, already reduced to a short summary by the
/// caller (mirrors the shape of `jobs_pipeline::dev::stage::StepRecord`
/// without this crate depending on that crate — see the module doc).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IncidentStep {
    pub stage: String,
    pub detail: String,
}

impl IncidentStep {
    pub fn new(stage: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            stage: stage.into(),
            detail: detail.into(),
        }
    }
}

/// Expose goes live: when the sidecar runs from the exposed source, every report says so, with the hash of the edits
/// (`LIVE: running from exposed source (diff sha256 ...)`). Set by `jobs-core` whenever the exposed folder is loaded.
static LIVE_MARK: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

pub fn set_live_mark(mark: Option<String>) {
    if let Ok(mut m) = LIVE_MARK.lock() {
        *m = mark;
    }
}

pub fn live_mark() -> Option<String> {
    LIVE_MARK.lock().ok().and_then(|m| m.clone())
}

/// "What it tried" — retries attempted and, if the run stopped at a
/// decision stop rather than an outright failure, which one.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Attempt {
    pub retries: u32,
    pub decision_raised: Option<String>,
    pub notes: Vec<String>,
}

/// Raw, unsanitized input to a breakage report. Deliberately carries no
/// field for a full ticket/PR/doc body — see `sanitize`'s module doc for
/// why that's a hard API boundary, not a convention a caller has to
/// remember.
#[derive(Debug, Clone)]
pub struct IncidentReportInput {
    pub timestamp_unix_secs: u64,
    pub system: SystemComponent,
    pub mode: Option<Mode>,
    pub stage: String,
    pub jobs_version: String,
    pub platform: String,
    /// A stable identifier (`"coding_agent_poll_timeout"`, ...) — see
    /// `cause::suspected_cause` for the closed-ish set this crate knows
    /// about. An unrecognised value still produces a valid report; it just
    /// falls back to the `"unknown"` cause row.
    pub error_kind: String,
    /// Outer-to-inner error chain, each entry a short message.
    pub error_chain: Vec<String>,
    pub attempt: Attempt,
    /// Every step the run took; only the most recent [`MAX_RECENT_STEPS`]
    /// are kept in the final report.
    pub steps: Vec<IncidentStep>,
    pub environment: EnvironmentFacts,
    pub known: KnownValues,
}

/// The sanitized report — everything in here has already been through
/// [`Redactor::redact`] (or is a plain enum/number never subject to
/// redaction), and is safe to write to disk and hand to the maintainers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IncidentReport {
    pub timestamp_utc: String,
    pub system: SystemComponent,
    pub mode: Option<Mode>,
    pub stage: String,
    pub jobs_version: String,
    pub platform: String,
    pub error_kind: String,
    pub error_chain: Vec<String>,
    pub attempt: Attempt,
    pub steps: Vec<IncidentStep>,
    pub environment: EnvironmentFacts,
    pub suspected_cause: SuspectedCauseData,
}

/// Owned copy of [`SuspectedCause`] so [`IncidentReport`] can derive
/// `PartialEq`/`Clone` without `cause`'s type needing to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SuspectedCauseData {
    pub summary: String,
    pub likely_causes: Vec<String>,
}

impl From<SuspectedCause> for SuspectedCauseData {
    fn from(c: SuspectedCause) -> Self {
        Self {
            summary: c.summary,
            likely_causes: c.likely_causes,
        }
    }
}

#[derive(Debug)]
pub enum SanitizeError {
    /// One text field was larger than [`MAX_FIELD_BYTES`] — refused rather
    /// than run through the sanitizer, since an oversized field (a runaway
    /// log dump, a pathological stack trace) is exactly the shape most
    /// likely to defeat a pattern-based redactor by accident.
    FieldTooLarge { field: &'static str },
    /// The sanitizer itself panicked. Caught via `catch_unwind` so a bug in
    /// the redaction pipeline degrades to a minimal report instead of
    /// losing the incident (or, worse, writing something unsanitized).
    Internal,
}

impl fmt::Display for SanitizeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SanitizeError::FieldTooLarge { field } => {
                write!(
                    f,
                    "field '{field}' exceeds {MAX_FIELD_BYTES} bytes; refusing to sanitize"
                )
            }
            SanitizeError::Internal => write!(f, "sanitizer failed internally"),
        }
    }
}

impl std::error::Error for SanitizeError {}

/// The pure redaction-and-build step (the design notes B7: "Redaction
/// BEFORE writing, as a separate pure `sanitize()` step"). No filesystem,
/// no clock — `input.timestamp_unix_secs` is the only time information
/// used, and it's only formatted, never read fresh.
pub fn sanitize(input: &IncidentReportInput) -> Result<IncidentReport, SanitizeError> {
    check_size("stage", &input.stage)?;
    check_size("jobs_version", &input.jobs_version)?;
    check_size("platform", &input.platform)?;
    check_size("error_kind", &input.error_kind)?;
    for c in &input.error_chain {
        check_size("error_chain", c)?;
    }
    if let Some(d) = &input.attempt.decision_raised {
        check_size("attempt.decision_raised", d)?;
    }
    for n in &input.attempt.notes {
        check_size("attempt.notes", n)?;
    }
    for s in &input.steps {
        check_size("steps.stage", &s.stage)?;
        check_size("steps.detail", &s.detail)?;
    }
    check_size("environment.os", &input.environment.os)?;
    if let Some(v) = &input.environment.vscode_version {
        check_size("environment.vscode_version", v)?;
    }

    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| build_sanitized(input)))
        .map_err(|_| SanitizeError::Internal)
}

fn check_size(field: &'static str, text: &str) -> Result<(), SanitizeError> {
    if text.len() > MAX_FIELD_BYTES {
        Err(SanitizeError::FieldTooLarge { field })
    } else {
        Ok(())
    }
}

fn build_sanitized(input: &IncidentReportInput) -> IncidentReport {
    let mut redactor = Redactor::new(input.known.clone());

    let stage = redactor.redact(&input.stage);
    // The suspected-cause lookup uses the *raw* error_kind (it's a stable
    // internal identifier, never free text) so an unrelated redaction pass
    // can never change which cause row it resolves to; the displayed
    // error_kind is still run through the redactor defensively.
    let cause = suspected_cause(&input.error_kind);
    let error_kind = redactor.redact(&input.error_kind);
    let error_chain = input
        .error_chain
        .iter()
        .map(|c| redactor.redact(c))
        .collect();

    let decision_raised = input
        .attempt
        .decision_raised
        .as_ref()
        .map(|d| redactor.redact(d));
    let mut notes: Vec<String> = input
        .attempt
        .notes
        .iter()
        .map(|n| redactor.redact(n))
        .collect();
    if let Some(mark) = live_mark() {
        // Our own string (a label and a hex hash): not run through the redactor.
        notes.insert(0, mark);
    }
    let attempt = Attempt {
        retries: input.attempt.retries,
        decision_raised,
        notes,
    };

    let recent = recent_steps(&input.steps, MAX_RECENT_STEPS);
    let steps = recent
        .iter()
        .map(|s| IncidentStep::new(redactor.redact(&s.stage), redactor.redact(&s.detail)))
        .collect();

    let jobs_version = redactor.redact(&input.jobs_version);
    let platform = redactor.redact(&input.platform);
    let environment = EnvironmentFacts {
        os: redactor.redact(&input.environment.os),
        vscode_version: input
            .environment
            .vscode_version
            .as_ref()
            .map(|v| redactor.redact(v)),
        copilot_present: input.environment.copilot_present,
        gh_present: input.environment.gh_present,
        uvx_present: input.environment.uvx_present,
    };

    IncidentReport {
        timestamp_utc: format_iso8601(input.timestamp_unix_secs),
        system: input.system.clone(),
        mode: input.mode,
        stage,
        jobs_version,
        platform,
        error_kind,
        error_chain,
        attempt,
        steps,
        environment,
        suspected_cause: cause.into(),
    }
}

fn recent_steps(steps: &[IncidentStep], n: usize) -> Vec<IncidentStep> {
    if steps.len() <= n {
        steps.to_vec()
    } else {
        steps[steps.len() - n..].to_vec()
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

/// Sanitize `input` and write the report to `dir` (the extension's
/// `<globalStorage>/incident-reports/`, created if missing), returning the
/// path written. **Fails closed**: if [`sanitize`] returns an error, this
/// still writes a report — just a minimal one carrying only system, stage,
/// time and error kind (each length-capped defensively, since the very
/// condition that failed sanitization might be an oversized stage/error_kind
/// itself) — rather than either writing unsanitized content or writing
/// nothing at all and losing the incident.
pub fn write_report(dir: &Path, input: &IncidentReportInput) -> io::Result<PathBuf> {
    fs::create_dir_all(dir)?;
    let name = report_filename(input.timestamp_unix_secs, &input.system, &input.stage);
    let path = dir.join(&name);

    let content = match sanitize(input) {
        Ok(report) => template::render(&report),
        Err(_) => template::render_minimal(
            &input.system,
            &truncate_chars(&input.stage, 200),
            input.timestamp_unix_secs,
            &truncate_chars(&input.error_kind, 200),
        ),
    };

    fs::write(&path, content)?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sanitize::KnownValues;

    fn small_input() -> IncidentReportInput {
        IncidentReportInput {
            timestamp_unix_secs: 1_790_683_200,
            system: SystemComponent::JobsPipelineDev,
            mode: Some(Mode::Dev),
            stage: "poll".to_string(),
            jobs_version: "0.1.0".to_string(),
            platform: "darwin-arm64".to_string(),
            error_kind: "coding_agent_poll_timeout".to_string(),
            error_chain: vec!["coding agent never resolved within the poll budget".to_string()],
            attempt: Attempt {
                retries: 20,
                decision_raised: None,
                notes: vec![],
            },
            steps: vec![IncidentStep::new("poll", "poll 20: pending")],
            environment: EnvironmentFacts::new("darwin-arm64"),
            known: KnownValues::default(),
        }
    }

    #[test]
    fn sanitize_succeeds_on_ordinary_input() {
        let report = sanitize(&small_input()).expect("sanitize should succeed");
        assert_eq!(report.system, SystemComponent::JobsPipelineDev);
        assert_eq!(report.error_kind, "coding_agent_poll_timeout");
        assert!(!report.suspected_cause.likely_causes.is_empty());
    }

    #[test]
    fn sanitize_keeps_only_the_most_recent_steps() {
        let mut input = small_input();
        input.steps = (1..=25)
            .map(|i| IncidentStep::new("poll", format!("poll {i}: pending")))
            .collect();
        let report = sanitize(&input).unwrap();
        assert_eq!(report.steps.len(), MAX_RECENT_STEPS);
        assert!(report.steps[0].detail.contains("poll 6:"));
        assert!(report.steps.last().unwrap().detail.contains("poll 25:"));
    }

    #[test]
    fn an_oversized_field_fails_sanitize() {
        let mut input = small_input();
        input.error_chain = vec!["x".repeat(MAX_FIELD_BYTES + 1)];
        match sanitize(&input) {
            Err(SanitizeError::FieldTooLarge { field }) => assert_eq!(field, "error_chain"),
            other => panic!("expected FieldTooLarge, got {other:?}"),
        }
    }

    include!("../tests/support/scratch.rs");

    #[test]
    fn write_report_falls_back_to_a_minimal_report_on_an_oversized_field() {
        let dir = scratch_register(
            std::env::temp_dir().join(format!("jobs-incident-test-{}", std::process::id())),
        );
        let mut input = small_input();
        input.error_chain = vec!["x".repeat(MAX_FIELD_BYTES + 1)];

        let path = write_report(&dir, &input).expect("write_report should still succeed");
        let content = fs::read_to_string(&path).unwrap();

        assert!(content.contains("minimal: true"));
        assert!(content.contains("jobs-pipeline/dev") || content.contains("jobs-pipeline-dev"));
        assert!(content.contains("poll"));
        assert!(content.contains("coding_agent_poll_timeout"));
        // The oversized field's content must never reach disk.
        assert!(!content.contains(&"x".repeat(100)));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_report_creates_the_directory_and_uses_the_expected_filename() {
        let dir = scratch_register(
            std::env::temp_dir().join(format!("jobs-incident-test2-{}", std::process::id())),
        );
        let path = write_report(&dir, &small_input()).unwrap();
        assert!(path.exists());
        assert_eq!(
            path.file_name().unwrap().to_str().unwrap(),
            "2026-09-29T12-00-00Z_jobs-pipeline-dev_poll.report.md"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
