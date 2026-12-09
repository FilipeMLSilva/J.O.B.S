//! M2's leak test (the design notes B7): "a fixture failure stuffed with
//! fake company data (hosts, URLs, emails, ticket keys, repo names, a
//! real-shaped token, a home path, ticket description text) produces a
//! report where a byte search for every planted value gives 0 hits, while
//! system, stage, error kind and cause are still present." Also covers the
//! date-time filename format and the fail-closed path.

use jobs_guard::Mode;
use jobs_incident::report::{self, Attempt, IncidentReportInput, IncidentStep};
use jobs_incident::{EnvironmentFacts, KnownValues, SystemComponent};
use std::fs;

// Every one of these is a fake company value planted somewhere in the
// fixture input below. None of them are real credentials or real company
// data -- this is a synthetic fixture, same rule as the lab's other
// fixtures (never real ticket/employer content).
const PLANTED_HOST: &str = "vpn.acmecorp.internal";
const PLANTED_URL: &str = "https://jira.acmecorp.com/browse/ACME-4521";
const PLANTED_EMAIL: &str = "jane.doe@acmecorp.com";
const PLANTED_TICKET_1: &str = "ACME-4521";
const PLANTED_TICKET_2: &str = "OPS-99";
const PLANTED_REPO: &str = "acmecorp/payments-service";
const PLANTED_ORG: &str = "acmecorp";
const PLANTED_PERSON: &str = "Jane Doe";
const PLANTED_BRANCH: &str = "feature/ACME-4521-migrate-payments-service-webhook-secret";
const PLANTED_HOME_PATH: &str = "/Users/jane.doe/acmecorp/payments-service";

fn planted_token() -> String {
    format!("ghp_{}", "Q".repeat(36))
}

fn ticket_description_prose() -> String {
    format!(
        "As reported in {PLANTED_TICKET_1}: customers at {PLANTED_ORG} can't complete checkout \
         because the webhook handler in {PLANTED_REPO} times out calling {PLANTED_URL}; \
         {PLANTED_PERSON} ({PLANTED_EMAIL}) traced it to the VPN gateway {PLANTED_HOST} dropping \
         long-lived connections, see also {PLANTED_TICKET_2}."
    )
}

fn leak_fixture_input() -> IncidentReportInput {
    let token = planted_token();
    let mut env = EnvironmentFacts::new("darwin-arm64");
    env.vscode_version = Some("1.94.2".to_string());
    env.copilot_present = true;
    env.gh_present = true;
    env.uvx_present = true;

    IncidentReportInput {
        timestamp_unix_secs: 1_790_683_200,
        system: SystemComponent::JobsPipelineDev,
        mode: Some(Mode::Dev),
        stage: "assign".to_string(),
        jobs_version: "0.1.0".to_string(),
        platform: "darwin-arm64".to_string(),
        error_kind: "secret_detected_blocked_pr".to_string(),
        error_chain: vec![
            format!("pre-PR secret scan blocked the write: found token {token} in the diff"),
            format!(
                "diff touched {PLANTED_HOME_PATH} while assigned to {PLANTED_PERSON} <{PLANTED_EMAIL}>"
            ),
        ],
        attempt: Attempt {
            retries: 1,
            decision_raised: Some(format!(
                "{PLANTED_TICKET_1}:assign:1 -- branch {PLANTED_BRANCH}"
            )),
            notes: vec![ticket_description_prose()],
        },
        steps: vec![
            IncidentStep::new("fetch", format!("fetched {PLANTED_TICKET_1} from {PLANTED_REPO}")),
            IncidentStep::new(
                "assign",
                format!("assign failed: secret scan hit on branch {PLANTED_BRANCH}"),
            ),
        ],
        environment: env,
        known: KnownValues {
            repos: vec![PLANTED_REPO.to_string()],
            orgs: vec![PLANTED_ORG.to_string()],
            persons: vec![PLANTED_PERSON.to_string()],
            branches: vec![PLANTED_BRANCH.to_string()],
            hosts: vec![],
        },
    }
}

#[test]
fn every_planted_value_gives_zero_hits_in_the_rendered_report() {
    let input = leak_fixture_input();
    let report = report::sanitize(&input).expect("leak fixture sanitizes cleanly");
    let rendered = jobs_incident::template::render(&report);

    let planted: &[(&str, &str)] = &[
        ("host", PLANTED_HOST),
        ("url", PLANTED_URL),
        ("email", PLANTED_EMAIL),
        ("ticket key 1", PLANTED_TICKET_1),
        ("ticket key 2", PLANTED_TICKET_2),
        ("repo", PLANTED_REPO),
        ("org", PLANTED_ORG),
        ("person", PLANTED_PERSON),
        ("branch", PLANTED_BRANCH),
        ("home path", PLANTED_HOME_PATH),
    ];

    let mut leaks = Vec::new();
    for (label, value) in planted {
        if rendered.contains(value) {
            leaks.push(*label);
        }
    }
    let token = planted_token();
    if rendered.contains(&token) {
        leaks.push("secret token");
    }

    assert!(
        leaks.is_empty(),
        "planted value(s) leaked into the report: {leaks:?}\n---\n{rendered}"
    );

    // The report must still be useful: system, stage, error kind and a
    // suspected cause are all present despite the heavy redaction.
    assert!(rendered.contains("jobs-pipeline/dev"), "system missing");
    assert!(rendered.contains("assign"), "stage missing");
    assert!(
        rendered.contains("secret_detected_blocked_pr"),
        "error kind missing"
    );
    assert!(
        rendered.contains("## Suspected Cause"),
        "suspected cause section missing"
    );
    assert!(
        rendered.contains("real credential was committed") || rendered.contains("false positive"),
        "suspected cause content missing"
    );
}

#[test]
fn the_report_filename_uses_the_specified_date_time_format() {
    let input = leak_fixture_input();
    let name =
        jobs_incident::report_filename(input.timestamp_unix_secs, &input.system, &input.stage);

    // YYYY-MM-DDTHH-MM-SSZ_<system>_<stage>.report.md
    let re = regex_lite_check(&name);
    assert!(
        re,
        "filename '{name}' does not match YYYY-MM-DDTHH-MM-SSZ_<system>_<stage>.report.md"
    );
    assert_eq!(
        name,
        "2026-09-29T12-00-00Z_jobs-pipeline-dev_assign.report.md"
    );
}

/// A tiny hand-rolled format check (no extra regex dependency needed just
/// for a test): `YYYY-MM-DDTHH-MM-SSZ_` as a fixed-width prefix followed by
/// `_`-joined `<system>` and `<stage>.report.md`.
fn regex_lite_check(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.len() < 21 {
        return false;
    }
    let stamp = &name[0..20];
    let is_digit = |b: u8| b.is_ascii_digit();
    let c = stamp.as_bytes();
    c.len() == 20
        && is_digit(c[0])
        && is_digit(c[1])
        && is_digit(c[2])
        && is_digit(c[3])
        && c[4] == b'-'
        && is_digit(c[5])
        && is_digit(c[6])
        && c[7] == b'-'
        && is_digit(c[8])
        && is_digit(c[9])
        && c[10] == b'T'
        && is_digit(c[11])
        && is_digit(c[12])
        && c[13] == b'-'
        && is_digit(c[14])
        && is_digit(c[15])
        && c[16] == b'-'
        && is_digit(c[17])
        && is_digit(c[18])
        && c[19] == b'Z'
        && name[20..].starts_with('_')
        && name.ends_with(".report.md")
}

include!("support/scratch.rs");

#[test]
fn write_report_fails_closed_on_an_oversized_field_and_still_names_the_file_correctly() {
    let mut input = leak_fixture_input();
    // Force sanitize() into its error path.
    input.attempt.notes = vec!["x".repeat(jobs_incident::MAX_FIELD_BYTES + 1)];

    let dir = scratch_register(std::env::temp_dir().join(format!(
        "jobs-incident-leak-failclosed-{}",
        std::process::id()
    )));
    let path = report::write_report(&dir, &input).expect("write_report must still succeed");
    let content = fs::read_to_string(&path).unwrap();

    assert!(path
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .ends_with(".report.md"));
    assert!(content.contains("minimal: true"));
    assert!(content.contains("assign"));
    assert!(content.contains("secret_detected_blocked_pr"));
    // Nothing from the oversized field (or any planted value it might have
    // carried, had it been shorter) reached disk.
    assert!(!content.contains(&"x".repeat(1000)));
    assert!(!content.contains(PLANTED_PERSON));

    let _ = fs::remove_dir_all(&dir);
}
