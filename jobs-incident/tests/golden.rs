//! M1's golden test (the design notes B7): "a golden test: a fixture
//! failure yields the exact expected report." One fixed
//! [`IncidentReportInput`], run through the real `sanitize` + `render`
//! pipeline, compared byte-for-byte against a checked-in expected file —
//! so a change to the template or the sanitizer that alters the output
//! shape shows up as a diff here, not as a surprise later.

use jobs_guard::Mode;
use jobs_incident::report::{self, Attempt, IncidentReportInput, IncidentStep};
use jobs_incident::{EnvironmentFacts, KnownValues, SystemComponent};
use std::fs;
use std::path::PathBuf;

fn fixture_input() -> IncidentReportInput {
    let mut env = EnvironmentFacts::new("darwin-arm64");
    env.vscode_version = Some("1.94.2".to_string());
    env.copilot_present = true;
    env.gh_present = true;
    env.uvx_present = false;

    IncidentReportInput {
        timestamp_unix_secs: 1_790_683_200, // 2026-09-29T12:00:00Z
        system: SystemComponent::JobsPipelineDev,
        mode: Some(Mode::Dev),
        stage: "poll".to_string(),
        jobs_version: "0.1.0".to_string(),
        platform: "darwin-arm64".to_string(),
        error_kind: "coding_agent_poll_timeout".to_string(),
        error_chain: vec![
            "coding agent never resolved within the poll budget".to_string(),
            "poll attempt 20 of 20 exhausted".to_string(),
        ],
        attempt: Attempt {
            retries: 20,
            decision_raised: Some("T-1:poll:1".to_string()),
            notes: vec![
                "escalated to the decision popup after the poll budget ran out".to_string(),
            ],
        },
        steps: vec![
            IncidentStep::new("fetch", "fetched T-1"),
            IncidentStep::new("refine", "refined"),
            IncidentStep::new("plan", "2 milestones, 2 planned file(s)"),
            IncidentStep::new("assign", "assigned to coding agent"),
            IncidentStep::new("poll", "poll 20: pending"),
        ],
        environment: env,
        known: KnownValues::default(),
    }
}

fn golden_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/golden/dev_poll_timeout.report.md")
}

#[test]
fn a_fixture_failure_yields_the_exact_expected_report() {
    let input = fixture_input();
    let report = report::sanitize(&input).expect("fixture input sanitizes cleanly");
    let rendered = jobs_incident::template::render(&report);

    let expected = fs::read_to_string(golden_path())
        .unwrap_or_else(|err| panic!("reading golden fixture: {err}"));

    assert_eq!(
        rendered,
        expected,
        "rendered report no longer matches the golden fixture at {}",
        golden_path().display()
    );
}

/// Not a real test: run once with `cargo test -p jobs-incident --test
/// golden -- --ignored generate_golden_fixture` to (re)write the golden
/// fixture from the real render pipeline after a deliberate template
/// change. Never run as part of the normal suite.
#[test]
#[ignore]
fn generate_golden_fixture() {
    let input = fixture_input();
    let report = report::sanitize(&input).expect("fixture input sanitizes cleanly");
    let rendered = jobs_incident::template::render(&report);
    fs::write(golden_path(), rendered).expect("writing golden fixture");
}

#[test]
fn the_golden_fixtures_filename_matches_what_write_report_would_produce() {
    let input = fixture_input();
    let name =
        jobs_incident::report_filename(input.timestamp_unix_secs, &input.system, &input.stage);
    assert_eq!(
        name,
        "2026-09-29T12-00-00Z_jobs-pipeline-dev_poll.report.md"
    );
}
