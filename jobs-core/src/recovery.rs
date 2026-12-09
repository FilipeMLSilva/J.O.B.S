//!
//! One report for every recovery that fires: a retry that worked, a retry that ran out, an alternative route, a mechanical
//! fallback (template, deterministic order, "ask instead of act"). A fallback that leaves no report is silent degradation.
//! The TS side asks for it over `incident/recovery` (see `extension/src/resilience/report.ts`); the Rust side calls
//! [`write_recovery_report`] directly.
//!
//! The request is a CLOSED description: `kind`, `outcome` and `via` are enums, `attempts` is a number, `subject` must look
//! like a command word or a model id, and `sample` (the raw error text, where its wording is what the maintainers needs: a model the
//! CLI refused) is cut to 300 characters and goes through the same redactor every report goes through. No ticket, PR or
//! document body has a field to ride in.

use std::path::{Path, PathBuf};

use jobs_incident::report::{Attempt, IncidentReportInput, IncidentStep};
use jobs_incident::sanitize::KnownValues;
use jobs_incident::{EnvironmentFacts, SystemComponent};

use crate::incident_classify::{now_unix_secs, platform_slug, write_report};

/// The recoveries a report can describe. Mirrors `RESILIENCE_KINDS` in `extension/src/resilience/report.ts`.
pub const KINDS: &[(&str, &str)] = &[
    ("gh_transient", "a gh call failed with a transient error"),
    ("git_transient", "a git call failed with a transient error"),
    (
        "mcp_tool_retry",
        "an Atlassian connector tool call failed with a transient error",
    ),
    (
        "mcp_restart",
        "the Atlassian connector died or failed its handshake and was restarted",
    ),
    (
        "mcp_unavailable",
        "the Atlassian connector could not be used",
    ),
    (
        "model_transient",
        "a Copilot call failed with a transient error",
    ),
    (
        "model_fallback",
        "the wanted Copilot model was not available and another route was taken",
    ),
    (
        "model_dev_decision",
        "the development model was not available, so the person was asked",
    ),
    (
        "summary_template",
        "the summary model failed and the deterministic template was used",
    ),
    (
        "prescreen_skipped",
        "the light pre-screen failed and the run went on without it",
    ),
    ("sidecar_restart", "the sidecar exited and was restarted"),
    (
        "sidecar_crash_loop",
        "the sidecar kept exiting and was not restarted again",
    ),
    (
        "sidecar_request_retry",
        "a request to the sidecar was repeated after a restart",
    ),
    (
        "storage_write_retry",
        "a write to J.O.B.S storage was refused and repeated",
    ),
    (
        "inbox_poll_backoff",
        "an Inbox poll failed, so the last good snapshot is shown and the next poll waits longer",
    ),
    (
        "viewer_write_retry",
        "a viewer could not save its state and tried again",
    ),
    (
        "hook_timeout",
        "a repository hook or check did not finish in time",
    ),
    (
        "jira_transient",
        "a Jira call failed with a transient error (a 5xx, a timeout, a dropped connection) and was repeated",
    ),
    (
        "jira_rate_limit",
        "Jira rate-limited J.O.B.S, so the calls backed off and the last good data is shown",
    ),
    (
        "jira_html",
        "Jira answered with a web page where JSON was expected (a proxy, a VPN portal or a sign-in page)",
    ),
    (
        "jira_access",
        "Jira refused the credential or the account may not do this (401, 403, CAPTCHA)",
    ),
    (
        "confluence_transient",
        "a Confluence call failed with a transient error (a 5xx, a timeout, a dropped connection) and was repeated",
    ),
    (
        "confluence_rate_limit",
        "Confluence rate-limited J.O.B.S, so the calls backed off",
    ),
    (
        "confluence_html",
        "Confluence answered with a web page where JSON was expected (a proxy, a VPN portal, a sign-in page or a wrong context path)",
    ),
    (
        "confluence_access",
        "Confluence refused the credential or the account may not do this (401, 403)",
    ),
    (
        "github_transient",
        "a GitHub call failed with a transient error (a 5xx, a timeout, a dropped connection) and was repeated",
    ),
    (
        "github_rate_limit",
        "GitHub rate-limited J.O.B.S, so the calls backed off and the last good data is shown",
    ),
    (
        "github_html",
        "GitHub answered with a web page where JSON was expected (a proxy, a VPN portal or a sign-in page)",
    ),
    (
        "github_access",
        "GitHub refused the credential or the account may not do this (401, 403, CAPTCHA)",
    ),
    (
        "credential_fallback",
        "the first credential source had nothing or was refused, so the next source in the chain was used",
    ),
];

pub const OUTCOMES: &[&str] = &["recovered", "fell-back", "gave-up"];
pub const VIAS: &[&str] = &[
    "retry",
    "restart",
    "next-model",
    "cli-default",
    "picker-model",
    "template",
    "deterministic-order",
    "ask",
    "stale-cache",
    "skip",
    "next-source",
    "none",
];

/// The sample of raw error text a report keeps, in characters: the tunable `report.sampleMaxChars`, read at call time
/// (300 by default).
pub fn sample_max_chars() -> usize {
    jobs_resilience::tunable("report.sampleMaxChars") as usize
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoveryEvent {
    pub kind: &'static str,
    pub outcome: &'static str,
    pub attempts: u32,
    pub subject: Option<String>,
    pub via: &'static str,
    pub stage: Option<String>,
    pub sample: Option<String>,
}

fn pick(list: &'static [&'static str], value: &str) -> Option<&'static str> {
    list.iter().copied().find(|v| *v == value)
}

/// A subject is a command word or a model id: letters, digits, `.`, `-`, `_`, `:` and spaces, at most 60 characters.
fn clean_subject(s: &str) -> Option<String> {
    let t = s.trim();
    let ok = !t.is_empty()
        && t.chars().count() <= 60
        && t.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | ' '));
    ok.then(|| t.to_string())
}

fn clean_stage(s: &str) -> Option<String> {
    let t = s.trim();
    let ok = !t.is_empty()
        && t.len() <= 40
        && t.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    ok.then(|| t.to_string())
}

impl RecoveryEvent {
    /// Parse an `incident/recovery` request. `Err` names the bad field (a closed set: free text is refused, not stored).
    pub fn parse(params: &serde_json::Value) -> Result<Self, String> {
        let text = |k: &str| params.get(k).and_then(|v| v.as_str());
        let kind = text("kind")
            .and_then(|k| KINDS.iter().map(|(n, _)| *n).find(|n| *n == k))
            .ok_or_else(|| "'kind' is not one of the known recovery kinds".to_string())?;
        let outcome = text("outcome")
            .and_then(|o| pick(OUTCOMES, o))
            .ok_or_else(|| "'outcome' must be recovered, fell-back or gave-up".to_string())?;
        let via = match text("via") {
            None => "none",
            Some(v) => {
                pick(VIAS, v).ok_or_else(|| "'via' is not one of the known ways out".to_string())?
            }
        };
        let attempts = params
            .get("attempts")
            .and_then(|v| v.as_u64())
            .map(|n| n.min(1000) as u32)
            .unwrap_or(1);
        Ok(Self {
            kind,
            outcome,
            attempts,
            subject: text("subject").and_then(clean_subject),
            via,
            stage: text("stage").and_then(clean_stage),
            sample: text("sample").map(cut_sample).filter(|s| !s.is_empty()),
        })
    }
}

fn cut_sample(s: &str) -> String {
    let one_line: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    one_line.chars().take(sample_max_chars()).collect()
}

fn label_of(kind: &str) -> &'static str {
    KINDS
        .iter()
        .find(|(n, _)| *n == kind)
        .map(|(_, l)| *l)
        .unwrap_or("a recovery")
}

/// The `error_kind` a recovery report carries: `recovery_<kind>`. Every one has a cause row (a test pins it).
pub fn error_kind_of(kind: &str) -> String {
    format!("recovery_{kind}")
}

fn system_of(kind: &str) -> SystemComponent {
    if kind.starts_with("sidecar") {
        return SystemComponent::JobsCoreSidecar;
    }
    let name = if kind.starts_with("mcp") {
        "mcp"
    } else if kind.starts_with("jira") {
        "jira"
    } else if kind.starts_with("confluence") {
        "confluence"
    } else if kind.starts_with("github") || kind == "credential_fallback" {
        "github"
    } else if kind.starts_with("model") || kind == "summary_template" || kind == "prescreen_skipped"
    {
        "copilot"
    } else if kind.starts_with("gh_") || kind.starts_with("git_") {
        "gh-git"
    } else if kind.starts_with("inbox") {
        "inbox"
    } else {
        "jobs-resilience"
    };
    SystemComponent::Other(name.to_string())
}

fn outcome_words(e: &RecoveryEvent) -> String {
    let tries = if e.attempts == 1 {
        "1 try".to_string()
    } else {
        format!("{} tries", e.attempts)
    };
    match e.outcome {
        "recovered" => format!("recovered after {tries} (way out: {})", e.via),
        "fell-back" => format!("fell back after {tries} (way out: {})", e.via),
        _ => format!(
            "gave up after {tries}; the error was raised to the person (way out tried: {})",
            e.via
        ),
    }
}

/// Build the raw input for a recovery report. `seq` > 1 keeps two reports of one second apart.
pub fn build_input(e: &RecoveryEvent, seq: u32) -> IncidentReportInput {
    let platform = platform_slug();
    let subject = e
        .subject
        .as_deref()
        .map(|s| format!(" [{s}]"))
        .unwrap_or_default();
    let headline = format!("{}{}: {}", label_of(e.kind), subject, outcome_words(e));
    let mut chain = vec![headline.clone()];
    if let Some(sample) = &e.sample {
        chain.push(format!(
            "raw error text (sanitised, cut to {} characters): {sample}",
            sample_max_chars()
        ));
    }
    // The file name carries the kind (a reader scanning the folder sees what fired); the caller's stage word is a note.
    let stage_word = e.kind.replace('_', "-");
    let stage = if seq > 1 {
        format!("{stage_word}-{seq}")
    } else {
        stage_word
    };
    IncidentReportInput {
        timestamp_unix_secs: now_unix_secs(),
        system: system_of(e.kind),
        mode: None,
        stage,
        jobs_version: env!("CARGO_PKG_VERSION").to_string(),
        platform: platform.clone(),
        error_kind: error_kind_of(e.kind),
        error_chain: chain,
        attempt: Attempt {
            retries: e.attempts.saturating_sub(1),
            decision_raised: (e.via == "ask")
                .then(|| "asked the person instead of acting".to_string()),
            notes: [
                Some(format!("outcome: {}", e.outcome)),
                Some(format!("way out: {}", e.via)),
                e.stage.as_ref().map(|s| format!("stage: {s}")),
            ]
            .into_iter()
            .flatten()
            .collect(),
        },
        steps: vec![IncidentStep::new(e.kind, headline)],
        environment: EnvironmentFacts::new(platform),
        known: KnownValues::default(),
    }
}

/// Write the report; two recoveries in the same second never overwrite each other. Returns the path.
pub fn write_recovery_report(dir: &Path, e: &RecoveryEvent) -> std::io::Result<PathBuf> {
    let mut seq = 1;
    loop {
        let input = build_input(e, seq);
        let name =
            jobs_incident::report_filename(input.timestamp_unix_secs, &input.system, &input.stage);
        if seq < 500 && dir.join(&name).exists() {
            seq += 1;
            continue;
        }
        return write_report(dir, &input);
    }
}

// ---- notes left by crates that cannot write a report themselves (jobs-resilience) ---------------------------------------

static STORAGE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// Remember where J.O.B.S storage is, from any request that names it, so a note left outside a request that carries the
/// path (a store retry, say) can still be written next to the others.
pub fn remember_storage(params: &serde_json::Value) {
    if let Some(path) = params
        .get("storagePath")
        .and_then(|v| v.as_str())
        .filter(|p| !p.is_empty())
    {
        if let Ok(mut s) = STORAGE.lock() {
            if s.as_deref() != Some(path) {
                *s = Some(path.to_string());
            }
        }
    }
}

fn kind_of(name: &str) -> Option<&'static str> {
    KINDS.iter().map(|(n, _)| *n).find(|n| *n == name)
}

/// Turn the notes left so far into reports. Returns the paths written. A note whose storage is unknown is dropped, and a
/// report that cannot be written is not a reason to fail the request that left the note.
pub fn flush_notes() -> Vec<PathBuf> {
    let notes = jobs_resilience::drain_notes();
    if notes.is_empty() {
        return Vec::new();
    }
    let Some(storage) = STORAGE.lock().ok().and_then(|s| s.clone()) else {
        return Vec::new();
    };
    let dir = crate::control::incident_reports_dir(&storage);
    notes
        .into_iter()
        .filter_map(|n| {
            let event = RecoveryEvent {
                kind: kind_of(n.kind)?,
                outcome: pick(OUTCOMES, n.outcome)?,
                attempts: n.attempts,
                subject: clean_subject(&n.subject),
                via: pick(VIAS, n.via).unwrap_or("none"),
                stage: None,
                sample: Some(cut_sample(&n.sample)).filter(|s| !s.is_empty()),
            };
            write_recovery_report(&dir, &event).ok()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    include!("../tests/support/scratch.rs");

    fn dir(name: &str) -> PathBuf {
        scratch_register(
            std::env::temp_dir().join(format!("jobs-recovery-{}-{name}", std::process::id())),
        )
    }

    #[test]
    fn every_kind_has_a_cause_row() {
        let unknown = jobs_incident::suspected_cause("__never__").summary;
        for (kind, _) in KINDS {
            assert_ne!(
                jobs_incident::suspected_cause(&error_kind_of(kind)).summary,
                unknown,
                "{kind}"
            );
        }
    }

    #[test]
    fn the_kinds_match_the_ts_list() {
        let ts = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../extension/src/resilience/report.ts"
        ))
        .unwrap();
        let listed = ts
            .split("RESILIENCE_KINDS = [")
            .nth(1)
            .unwrap()
            .split("] as const")
            .next()
            .unwrap();
        assert_eq!(listed.matches('\'').count() / 2, KINDS.len());
        for (kind, _) in KINDS {
            assert!(
                listed.contains(&format!("'{kind}'")),
                "{kind} missing from report.ts"
            );
        }
        let vias = ts
            .split("RESILIENCE_VIAS = [")
            .nth(1)
            .unwrap()
            .split("] as const")
            .next()
            .unwrap();
        assert_eq!(vias.matches('\'').count() / 2, VIAS.len());
        for v in VIAS {
            assert!(
                vias.contains(&format!("'{v}'")),
                "via {v} missing from report.ts"
            );
        }
    }

    #[test]
    fn free_text_kind_outcome_and_via_are_refused() {
        assert!(
            RecoveryEvent::parse(&json!({"kind": "Jane Doe", "outcome": "recovered"})).is_err()
        );
        assert!(
            RecoveryEvent::parse(&json!({"kind": "gh_transient", "outcome": "ACME-1"})).is_err()
        );
        assert!(RecoveryEvent::parse(
            &json!({"kind": "gh_transient", "outcome": "recovered", "via": "jane@acme.com"})
        )
        .is_err());
        let ok = RecoveryEvent::parse(&json!({"kind": "gh_transient", "outcome": "recovered", "attempts": 2, "subject": "pr list"})).unwrap();
        assert_eq!(
            (ok.attempts, ok.subject.as_deref(), ok.via),
            (2, Some("pr list"), "none")
        );
    }

    #[test]
    fn a_subject_that_is_not_a_command_word_or_model_id_is_dropped() {
        let e = RecoveryEvent::parse(&json!({"kind": "gh_transient", "outcome": "recovered", "subject": "acme/payments-service"})).unwrap();
        assert_eq!(e.subject, None);
        let e = RecoveryEvent::parse(&json!({"kind": "model_fallback", "outcome": "fell-back", "subject": "claude-sonnet-5.5"})).unwrap();
        assert_eq!(e.subject.as_deref(), Some("claude-sonnet-5.5"));
    }

    #[test]
    fn a_report_is_written_for_a_recovered_call_and_keeps_the_sample_but_not_company_values() {
        let d = dir("sample");
        let _ = std::fs::remove_dir_all(&d);
        let token = format!("ghp_{}", "Q".repeat(36));
        let e = RecoveryEvent::parse(&json!({
            "kind": "model_fallback", "outcome": "fell-back", "attempts": 1, "via": "cli-default", "subject": "claude-sonnet-5.5",
            "sample": format!("the Copilot CLI exited with code 1: error: model 'claude-sonnet-5.5' is not available for jane.doe@acmecorp.com {token} at https://ghe.acmecorp.com/x"),
        }))
        .unwrap();
        let path = write_recovery_report(&d, &e).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("recovery_model_fallback"));
        assert!(
            text.contains("model 'claude-sonnet-5.5' is not available"),
            "the CLI's own wording is the point"
        );
        assert!(text.contains("fell back after 1 try"));
        for planted in ["jane.doe@acmecorp.com", token.as_str(), "ghe.acmecorp.com"] {
            assert!(!text.contains(planted), "{planted} leaked");
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn two_recoveries_in_one_second_make_two_files() {
        let d = dir("twice");
        let _ = std::fs::remove_dir_all(&d);
        let e = RecoveryEvent::parse(
            &json!({"kind": "gh_transient", "outcome": "recovered", "attempts": 2}),
        )
        .unwrap();
        let a = write_recovery_report(&d, &e).unwrap();
        let b = write_recovery_report(&d, &e).unwrap();
        assert_ne!(a, b);
        assert_eq!(std::fs::read_dir(&d).unwrap().count(), 2);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_note_left_by_a_store_retry_becomes_a_report_next_to_the_others() {
        let d = dir("notes");
        let _ = std::fs::remove_dir_all(&d);
        remember_storage(&json!({"storagePath": d.to_string_lossy()}));
        jobs_resilience::drain_notes();
        jobs_resilience::note(jobs_resilience::Note {
            kind: "storage_write_retry",
            outcome: "recovered",
            attempts: 3,
            subject: "pending decisions".into(),
            via: "retry",
            sample: "Acesso negado. (os error 5)".into(),
        });
        let written = flush_notes();
        assert_eq!(written.len(), 1);
        let text = std::fs::read_to_string(&written[0]).unwrap();
        assert!(
            text.contains("recovery_storage_write_retry")
                && text.contains("[pending decisions]")
                && text.contains("recovered after 3 tries"),
            "{text}"
        );
        assert!(written[0].starts_with(d.join("incident-reports")));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_registry_defaults_are_the_documented_ones() {
        assert_eq!(jobs_resilience::tunable("agent.maxWaitMinutes"), 60);
        assert_eq!(jobs_resilience::tunable("agent.pollIntervalSeconds"), 45);
        assert_eq!(sample_max_chars(), 300);
    }

    #[test]
    fn a_long_sample_is_cut() {
        let e = RecoveryEvent::parse(
            &json!({"kind": "model_transient", "outcome": "gave-up", "sample": "x ".repeat(1000)}),
        )
        .unwrap();
        assert!(e.sample.unwrap().chars().count() <= sample_max_chars());
    }

    // ---- 2.0.0 tech debt T5: the nine Jira/GitHub/credential kinds and the `next-source` way out ----

    const NEW_KINDS: [&str; 9] = [
        "jira_transient",
        "jira_rate_limit",
        "jira_html",
        "jira_access",
        "github_transient",
        "github_rate_limit",
        "github_html",
        "github_access",
        "credential_fallback",
    ];

    #[test]
    fn there_are_30_kinds_and_the_nine_new_ones_are_among_them() {
        assert_eq!(KINDS.len(), 30);
        for k in NEW_KINDS {
            assert!(KINDS.iter().any(|(n, _)| *n == k), "{k} missing from KINDS");
        }
        let mut names: Vec<&str> = KINDS.iter().map(|(n, _)| *n).collect();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), 30, "kind names are unique");
        assert!(KINDS.iter().all(|(_, label)| !label.trim().is_empty()));
    }

    #[test]
    fn error_kind_of_prefixes_recovery_for_the_nine_new_kinds() {
        for k in NEW_KINDS {
            assert_eq!(error_kind_of(k), format!("recovery_{k}"));
        }
    }

    #[test]
    fn system_of_puts_jira_and_github_kinds_on_their_own_system_not_gh_git() {
        let other = |s: &str| SystemComponent::Other(s.to_string());
        for k in [
            "jira_transient",
            "jira_rate_limit",
            "jira_html",
            "jira_access",
        ] {
            assert_eq!(system_of(k), other("jira"), "{k}");
        }
        for k in [
            "github_transient",
            "github_rate_limit",
            "github_html",
            "github_access",
            "credential_fallback",
        ] {
            assert_eq!(system_of(k), other("github"), "{k}");
        }
        // the old `gh_` / `git_` kinds are untouched
        for k in [
            "confluence_transient",
            "confluence_rate_limit",
            "confluence_html",
            "confluence_access",
        ] {
            assert_eq!(system_of(k), other("confluence"), "{k}");
        }
        assert_eq!(system_of("gh_transient"), other("gh-git"));
        assert_eq!(system_of("git_transient"), other("gh-git"));
    }

    #[test]
    fn the_way_out_next_source_parses_and_a_made_up_one_does_not() {
        assert!(VIAS.contains(&"next-source"));
        assert_eq!(VIAS.len(), 12);
        let ev = RecoveryEvent::parse(
            &json!({"kind": "github_access", "outcome": "recovered", "via": "next-source", "attempts": 2}),
        )
        .unwrap();
        assert_eq!(ev.via, "next-source");
        assert_eq!(ev.kind, "github_access");
        assert!(RecoveryEvent::parse(
            &json!({"kind": "github_access", "outcome": "recovered", "via": "next_source"})
        )
        .is_err());
    }

    #[test]
    fn each_new_kind_parses_as_a_request() {
        for k in NEW_KINDS {
            let ev = RecoveryEvent::parse(&json!({"kind": k, "outcome": "gave-up"})).unwrap();
            assert_eq!(ev.kind, k);
        }
    }
}
