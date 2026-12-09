//! The fixed markdown template (the design notes B7: "One fixed markdown
//! template with the same sections every time, plus a machine-readable
//! front-matter block"). [`render`] always produces every section in the
//! same order, even when a section has nothing to say (it prints an
//! explicit placeholder line rather than omitting itself) — so a reader,
//! or a later tool parsing many of these reports, never has to guess
//! whether a missing section means "empty" or "this report is an older
//! shape".

use jobs_guard::Mode;

use crate::report::IncidentReport;
use crate::system::SystemComponent;
use crate::timestamp::format_iso8601;

const FOOTER: &str = "_This report was generated automatically by J.O.B.S and sanitized before being written to disk. Nothing in it was sent anywhere; it is saved locally for hand delivery to the maintainers._";

fn mode_slug(mode: Option<Mode>) -> &'static str {
    match mode {
        Some(Mode::Dev) => "dev",
        Some(Mode::Po) => "po",
        None => "n/a",
    }
}

fn mode_display(mode: Option<Mode>) -> String {
    match mode {
        Some(m) => m.to_string(),
        None => "n/a".to_string(),
    }
}

fn yes_no(b: bool) -> &'static str {
    if b {
        "yes"
    } else {
        "no"
    }
}

/// The full, sanitized report as markdown.
pub fn render(report: &IncidentReport) -> String {
    let mut out = String::new();

    out.push_str("---\n");
    out.push_str("report_version: 1\n");
    out.push_str(&format!("timestamp_utc: {}\n", report.timestamp_utc));
    out.push_str(&format!("system: {}\n", report.system.slug()));
    out.push_str(&format!("mode: {}\n", mode_slug(report.mode)));
    out.push_str(&format!("stage: {}\n", report.stage));
    out.push_str(&format!("jobs_version: {}\n", report.jobs_version));
    out.push_str(&format!("platform: {}\n", report.platform));
    out.push_str(&format!("error_kind: {}\n", report.error_kind));
    out.push_str("---\n\n");

    out.push_str("# J.O.B.S Breakage Report\n\n");
    out.push_str("**For:** the maintainers\n");
    out.push_str(&format!("**Timestamp (UTC):** {}\n", report.timestamp_utc));
    out.push_str(&format!("**System:** {}\n", report.system.label()));
    out.push_str(&format!("**Mode:** {}\n", mode_display(report.mode)));
    out.push_str(&format!("**Stage:** {}\n", report.stage));
    out.push_str(&format!("**J.O.B.S version:** {}\n", report.jobs_version));
    out.push_str(&format!("**Platform:** {}\n\n", report.platform));

    out.push_str("## Error\n\n");
    out.push_str(&format!("**Kind:** {}\n\n", report.error_kind));
    out.push_str("**Chain:**\n\n");
    if report.error_chain.is_empty() {
        out.push_str("_(no chain recorded)_\n\n");
    } else {
        for (i, c) in report.error_chain.iter().enumerate() {
            out.push_str(&format!("{}. {}\n", i + 1, c));
        }
        out.push('\n');
    }

    out.push_str("## What It Tried\n\n");
    out.push_str(&format!("**Retries:** {}\n", report.attempt.retries));
    out.push_str(&format!(
        "**Decision raised:** {}\n\n",
        report
            .attempt
            .decision_raised
            .as_deref()
            .unwrap_or("_(none)_")
    ));
    if report.attempt.notes.is_empty() {
        out.push_str("_(no additional notes)_\n\n");
    } else {
        for n in &report.attempt.notes {
            out.push_str(&format!("- {n}\n"));
        }
        out.push('\n');
    }

    out.push_str("## Recent Steps\n\n");
    if report.steps.is_empty() {
        out.push_str("_(no steps recorded)_\n\n");
    } else {
        out.push_str("| Stage | Detail |\n");
        out.push_str("|---|---|\n");
        for s in &report.steps {
            out.push_str(&format!("| {} | {} |\n", s.stage, s.detail));
        }
        out.push('\n');
    }

    out.push_str("## Environment\n\n");
    out.push_str(&format!("- OS: {}\n", report.environment.os));
    out.push_str(&format!(
        "- VS Code version: {}\n",
        report
            .environment
            .vscode_version
            .as_deref()
            .unwrap_or("unavailable")
    ));
    out.push_str(&format!(
        "- Copilot present: {}\n",
        yes_no(report.environment.copilot_present)
    ));
    out.push_str(&format!(
        "- gh present: {}\n",
        yes_no(report.environment.gh_present)
    ));
    out.push_str(&format!(
        "- uvx present: {}\n\n",
        yes_no(report.environment.uvx_present)
    ));

    out.push_str("## Suspected Cause\n\n");
    out.push_str(&format!("{}\n\n", report.suspected_cause.summary));
    for c in &report.suspected_cause.likely_causes {
        out.push_str(&format!("- {c}\n"));
    }
    out.push('\n');

    out.push_str("---\n");
    out.push_str(FOOTER);
    out.push('\n');

    out
}

/// The fail-closed shape: only the four fields the write path trusts
/// without running the sanitizer — system, stage, time, error kind — each
/// already length-capped by the caller (`report::write_report`).
pub fn render_minimal(
    system: &SystemComponent,
    stage: &str,
    timestamp_unix_secs: u64,
    error_kind: &str,
) -> String {
    let ts = format_iso8601(timestamp_unix_secs);
    let mut out = String::new();

    out.push_str("---\n");
    out.push_str("report_version: 1\n");
    out.push_str(&format!("timestamp_utc: {ts}\n"));
    out.push_str(&format!("system: {}\n", system.slug()));
    out.push_str(&format!("stage: {stage}\n"));
    out.push_str(&format!("error_kind: {error_kind}\n"));
    out.push_str("minimal: true\n");
    out.push_str("---\n\n");

    out.push_str("# J.O.B.S Breakage Report (minimal)\n\n");
    out.push_str("**For:** the maintainers\n");
    out.push_str(&format!("**Timestamp (UTC):** {ts}\n"));
    out.push_str(&format!("**System:** {}\n", system.label()));
    out.push_str(&format!("**Stage:** {stage}\n"));
    out.push_str(&format!("**Error kind:** {error_kind}\n\n"));

    out.push_str(
        "_Sanitisation could not complete safely for this incident, so this report was \
         reduced to only the fields known not to carry free text: system, stage, time and \
         error kind. No other detail was written._\n",
    );

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::report::{Attempt, IncidentReport, IncidentStep, SuspectedCauseData};

    fn sample_report() -> IncidentReport {
        IncidentReport {
            timestamp_utc: "2026-09-29T12:00:00Z".to_string(),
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
            environment: crate::environment::EnvironmentFacts::new("darwin-arm64"),
            suspected_cause: SuspectedCauseData {
                summary: "test summary".to_string(),
                likely_causes: vec!["test cause".to_string()],
            },
        }
    }

    #[test]
    fn render_includes_every_fixed_section_in_order() {
        let md = render(&sample_report());
        let sections = [
            "## Error",
            "## What It Tried",
            "## Recent Steps",
            "## Environment",
            "## Suspected Cause",
        ];
        let mut last_pos = 0;
        for s in sections {
            let pos = md.find(s).unwrap_or_else(|| panic!("missing section {s}"));
            assert!(pos >= last_pos, "section {s} out of order");
            last_pos = pos;
        }
    }

    #[test]
    fn render_front_matter_carries_the_machine_readable_fields() {
        let md = render(&sample_report());
        assert!(md.starts_with("---\n"));
        assert!(md.contains("timestamp_utc: 2026-09-29T12:00:00Z"));
        assert!(md.contains("system: jobs-pipeline-dev"));
        assert!(md.contains("error_kind: coding_agent_poll_timeout"));
    }

    #[test]
    fn render_never_drops_a_section_even_when_empty() {
        let mut report = sample_report();
        report.error_chain = vec![];
        report.attempt.notes = vec![];
        report.steps = vec![];
        let md = render(&report);
        assert!(md.contains("_(no chain recorded)_"));
        assert!(md.contains("_(no additional notes)_"));
        assert!(md.contains("_(no steps recorded)_"));
    }

    #[test]
    fn minimal_render_carries_only_the_four_trusted_fields() {
        let md = render_minimal(
            &SystemComponent::Bridge,
            "handshake",
            1_790_683_200,
            "bridge_frame_error",
        );
        assert!(md.contains("minimal: true"));
        assert!(md.contains("bridge"));
        assert!(md.contains("handshake"));
        assert!(md.contains("bridge_frame_error"));
        assert!(!md.contains("## Suspected Cause"));
        assert!(!md.contains("## Recent Steps"));
    }
}
