//! D6 check (the design notes Stage D): "Report has its 6 fixed sections every
//! run", over several fixture states, plus the leak test (0 hits for every
//! planted company value). Fixture data is synthetic.

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use jobs_audit::{SpendLog, SpendRow};
use jobs_decision::{Ledger, LedgerRow};
use jobs_health::{
    audit, audit_ok, build, collect, curate, report_filename, run_at, Inputs, LedgerState,
    RepoState, Severity, Status, SECTION_TITLES,
};
use jobs_incident::sanitize::KnownValues;

const NOW: u64 = 1_790_683_200; // 2026-09-29T12:00:00Z
const DAY: u64 = 86_400;

include!("support/scratch.rs");

fn storage(name: &str) -> PathBuf {
    let d = scratch_register(
        std::env::temp_dir().join(format!("jobs-health-{}-{name}", std::process::id())),
    );
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
}

fn assert_six_sections(md: &str) {
    let mut at = 0;
    for title in SECTION_TITLES {
        assert_eq!(
            md.lines().filter(|l| *l == title).count(),
            1,
            "{title}\n{md}"
        );
        let pos = md.find(&format!("\n{title}\n")).expect(title);
        assert!(pos >= at, "sections out of order at {title}");
        at = pos;
    }
    // Exactly six second-level headings, and none of them is empty.
    let h2: Vec<&str> = md.lines().filter(|l| l.starts_with("## ")).collect();
    assert_eq!(h2.len(), 6, "{h2:?}");
    let parts: Vec<&str> = md.split("\n## ").skip(1).collect();
    for p in parts {
        let body = p.split_once('\n').map(|x| x.1).unwrap_or("").trim();
        assert!(!body.is_empty(), "empty section: {p}");
    }
}

fn busy_inputs() -> Inputs {
    let mut i = Inputs::empty(NOW);
    i.storage_present = true;
    i.runs_30d = 12;
    i.requests_30d = 90;
    i.failed_requests_30d = 3;
    i.in_chars_30d = 400_000;
    i.out_chars_30d = 52_000;
    i.requests_today = 7;
    i.ledger = LedgerState::Readable {
        decisions_30d: 9,
        approvals_30d: 4,
        open_old: 0,
    };
    i.traces = 12;
    i
}

#[test]
fn the_six_sections_are_present_in_every_fixture_state() {
    let mut states: Vec<(&str, Inputs, Status)> = Vec::new();
    states.push(("fresh install", Inputs::empty(NOW), Status::Attention));
    states.push(("healthy and busy", busy_inputs(), Status::Healthy));

    let mut warn = busy_inputs();
    warn.spend_unreadable = 2;
    warn.breaches_30d = 1;
    warn.breaches_today = 1;
    warn.incidents = vec![
        (NOW - DAY, "jobs-pipeline-dev".into()),
        (NOW - 40 * DAY, "bridge".into()),
    ];
    warn.ledger = LedgerState::Readable {
        decisions_30d: 9,
        approvals_30d: 4,
        open_old: 3,
    };
    warn.traces = 500;
    warn.repos = vec![
        RepoState {
            stale: true,
            ..Default::default()
        },
        RepoState {
            conflict: true,
            ..Default::default()
        },
        RepoState {
            missing: true,
            ..Default::default()
        },
    ];
    states.push(("warnings everywhere", warn, Status::Attention));

    let mut broken = busy_inputs();
    broken.ledger = LedgerState::Unreadable;
    broken.incidents = (0..6)
        .map(|n| (NOW - n * 3600, "wizard".to_string()))
        .collect();
    states.push(("broken", broken, Status::Broken));

    let mut failing_model = busy_inputs();
    failing_model.failed_requests_30d = 60;
    states.push(("model failing", failing_model, Status::Attention));

    for (label, inputs, expected) in states {
        let r = build(&inputs, KnownValues::default());
        assert_six_sections(&r.markdown);
        assert_eq!(r.sections, 6, "{label}");
        assert_eq!(r.status, expected, "{label}: {}", r.summary_line);
        assert!(!r.findings.is_empty(), "{label}");
    }
}

#[test]
fn audit_findings_feed_verify_warnings_pass_failures_do_not() {
    let healthy = audit(&busy_inputs());
    assert!(audit_ok(&healthy));
    assert!(healthy.iter().all(|f| f.severity == Severity::Ok));

    let mut warn = busy_inputs();
    warn.breaches_30d = 2;
    assert!(audit_ok(&audit(&warn)), "a warning must not fail Verify");

    let mut broken = busy_inputs();
    broken.ledger = LedgerState::Unreadable;
    let f = audit(&broken);
    assert!(!audit_ok(&f));
    assert!(f
        .iter()
        .any(|x| x.id == "ledger" && x.severity == Severity::Fail));
    assert!(curate(&broken).iter().any(|c| c.contains("ledger")));
}

#[test]
fn collect_reads_a_real_storage_dir_and_never_creates_files() {
    let s = storage("collect");
    let log = SpendLog::for_storage(&s);
    log.append(&SpendRow::run(NOW - 100, "r1")).unwrap();
    log.append(&SpendRow::call(NOW - 90, "r1", 100, 40, true))
        .unwrap();
    log.append(&SpendRow::call(NOW - 80, "r1", 100, 0, false))
        .unwrap();
    log.append(&SpendRow::breach(NOW - 70, "r1", "budget"))
        .unwrap();
    log.append(&SpendRow::call(NOW - 60 * DAY, "old", 5, 5, true))
        .unwrap();
    fs::write(
        log.path(),
        format!("{}not json\n", fs::read_to_string(log.path()).unwrap()),
    )
    .unwrap();
    let ir = s.join("incident-reports");
    fs::create_dir_all(&ir).unwrap();
    fs::write(
        ir.join("2026-09-28T10-00-00Z_jobs-pipeline-po_refine.report.md"),
        "x",
    )
    .unwrap();
    fs::write(ir.join("2026-07-01T10-00-00Z_bridge_poll.report.md"), "x").unwrap();
    fs::write(ir.join("notes.txt"), "x").unwrap();

    let i = collect(&s, NOW, &[]);
    assert_eq!(
        (
            i.runs_30d,
            i.requests_30d,
            i.failed_requests_30d,
            i.breaches_30d
        ),
        (1, 2, 1, 1)
    );
    assert_eq!(i.spend_unreadable, 1);
    assert_eq!(i.incidents.len(), 2);
    assert_eq!(i.ledger, LedgerState::Absent);
    assert!(
        !s.join("decision-ledger.jsonl").exists(),
        "collect must not create the ledger"
    );
    assert!(!s.join("traces").exists());

    let (report, path) = run_at(&s, &[], KnownValues::default(), NOW).unwrap();
    assert!(path.ends_with(report_filename(NOW)));
    assert_eq!(report_filename(NOW), "health-2026-09-29.md");
    assert_six_sections(&fs::read_to_string(path).unwrap());
    assert!(report
        .curate
        .iter()
        .any(|c| c.contains("older than 30 days")));
    let _ = fs::remove_dir_all(&s);
}

#[test]
fn ledger_rows_count_and_old_open_decisions_are_flagged() {
    let s = storage("ledger");
    let mut l = Ledger::open(s.join("decision-ledger.jsonl")).unwrap();
    let row = |id: &str, kind: &str, at: u64, outcome: Option<&str>| LedgerRow {
        id: id.into(),
        ticket_id: "T-1".into(),
        kind: kind.into(),
        features: BTreeMap::new(),
        options: vec![],
        choice: "a".into(),
        why: None,
        outcome: outcome.map(str::to_string),
        decided_by: None,
        at,
    };
    l.append(row("1", "decision", NOW - 20 * DAY, None))
        .unwrap();
    l.append(row("2", "decision", NOW - DAY, None)).unwrap();
    l.append(row("3", "approval", NOW - DAY, Some("merged")))
        .unwrap();
    let i = collect(&s, NOW, &[]);
    assert_eq!(
        i.ledger,
        LedgerState::Readable {
            decisions_30d: 2,
            approvals_30d: 1,
            open_old: 1
        }
    );
    let _ = fs::remove_dir_all(&s);
}

#[test]
fn leak_test_no_planted_company_value_reaches_the_report() {
    // A storage dir whose every readable-from-disk string is company data.
    let s = storage("leak-acmecorp-payments-service");
    let log = SpendLog::for_storage(&s);
    log.append(&SpendRow::run(NOW - 50, "run-for-ACME-4521"))
        .unwrap();
    log.append(&SpendRow::breach(
        NOW - 40,
        "run-for-ACME-4521",
        "ACME-4521 acmecorp budget",
    ))
    .unwrap();
    let mut l = Ledger::open(s.join("decision-ledger.jsonl")).unwrap();
    l.append(LedgerRow {
        id: "d1".into(),
        ticket_id: "ACME-4521".into(),
        kind: "decision".into(),
        features: BTreeMap::new(),
        options: vec![],
        choice: "ship it for jane.doe@acmecorp.com".into(),
        why: Some("vpn.acmecorp.internal is flaky".into()),
        outcome: None,
        decided_by: None,
        at: NOW - 30 * DAY / 2,
    })
    .unwrap();
    let ir = s.join("incident-reports");
    fs::create_dir_all(&ir).unwrap();
    for name in [
        "2026-09-28T10-00-00Z_acmecorp-payments-service_poll.report.md",
        "2026-09-28T11-00-00Z_vpn-acmecorp-internal_ACME-4521.report.md",
        "2026-09-28T12-00-00Z_jobs-pipeline-dev_ACME-4521.report.md",
    ] {
        fs::write(ir.join(name), "body").unwrap();
    }
    let repo = storage("repo-acmecorp-payments-service");
    fs::write(
        repo.join("package.json"),
        r#"{"name":"@acmecorp/payments-service"}"#,
    )
    .unwrap();

    let known = KnownValues {
        repos: vec!["acmecorp/payments-service".into()],
        orgs: vec!["acmecorp".into()],
        persons: vec!["Jane Doe".into()],
        branches: vec![],
        hosts: vec![],
    };
    let (report, path) = run_at(&s, std::slice::from_ref(&repo), known, NOW).unwrap();
    let on_disk = fs::read_to_string(path).unwrap();
    assert_eq!(on_disk, report.markdown);
    assert_six_sections(&on_disk);

    let tmp = std::env::temp_dir().to_string_lossy().to_string();
    let planted = [
        "acmecorp",
        "payments-service",
        "ACME-4521",
        "ACME",
        "jane.doe",
        "Jane Doe",
        "vpn.acmecorp.internal",
        "vpn-acmecorp-internal",
        "run-for",
        "jobs-health-",
        "leak-",
        tmp.as_str(),
    ];
    for needle in planted {
        let hits = on_disk
            .to_lowercase()
            .matches(&needle.to_lowercase())
            .count();
        assert_eq!(
            hits, 0,
            "planted value '{needle}' leaked into the report:\n{on_disk}"
        );
    }
    // The report is still informative: the known component survived, the
    // unknown ones collapsed to "other".
    assert!(on_disk.contains("jobs-pipeline-dev: 1 report(s)"));
    assert!(on_disk.contains("other: 2 report(s)"));
    assert!(on_disk.contains("Repo 1"));
    let _ = fs::remove_dir_all(&s);
    let _ = fs::remove_dir_all(&repo);
}
