//! M1 gate (the design notes D2): the export of a fixture month matches the
//! ledger's totals, and a leak search for planted company values finds 0.
//! Prints `audit export: totals match ledger` and `audit leak: 0 hits`.

use std::fs;
use std::path::{Path, PathBuf};

use jobs_audit::{export_month, write_export, SpendLog, SpendRow};
use jobs_decision::{Ledger, LedgerOption, LedgerRow};
use jobs_incident::sanitize::KnownValues;
use jobs_pipeline::dev::sandbox::{
    EchoRefineModelClient, FixtureGitInspector, FixtureTicketSource, ScriptedCodingAgent,
    SANDBOX_TICKET_ID,
};
use jobs_pipeline::dev::{
    AgentHandle, AgentStatus, CodingAgent, CodingAgentError, Plan, Ticket, TicketSource,
    TicketSourceError,
};
use jobs_pipeline::CancelToken;
use jobs_trace::{record_dev_run, TraceStore};

// 2026-09-01T00:00:00Z
const SEP: u64 = 1_788_220_800;
const DAY: u64 = 86_400;

include!("support/scratch.rs");

fn fresh(name: &str) -> PathBuf {
    let d = scratch_register(
        std::env::temp_dir().join(format!("jobs-audit-{}-{name}", std::process::id())),
    );
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
}

fn row(id: &str, ticket: &str, kind: &str, choice: &str, at: u64) -> LedgerRow {
    LedgerRow {
        id: id.to_string(),
        ticket_id: ticket.to_string(),
        kind: kind.to_string(),
        features: Default::default(),
        options: vec![
            LedgerOption {
                label: "Retry".to_string(),
                confidence: Some(0.6),
            },
            LedgerOption {
                label: "Stop".to_string(),
                confidence: Some(0.4),
            },
        ],
        choice: choice.to_string(),
        why: None,
        outcome: Some("done".to_string()),
        decided_by: None,
        at,
    }
}

struct CompanyTicket;
impl TicketSource for CompanyTicket {
    fn fetch(&self, id: &str) -> Result<Ticket, TicketSourceError> {
        Ok(Ticket {
            id: id.to_string(),
            title: "Fix checkout at acmecorp".to_string(),
            description:
                "Edit `src/pay.rs` for ACME-4521 (see https://jira.acmecorp.com/browse/ACME-4521)"
                    .to_string(),
            repo: "acmecorp/payments-service".to_string(),
            labels: vec![],
        })
    }
}

struct CompanyAgent;
impl CodingAgent for CompanyAgent {
    fn assign(&self, _t: &Ticket, _p: &Plan) -> Result<AgentHandle, CodingAgentError> {
        Ok(AgentHandle("h-1".to_string()))
    }
    fn poll(&self, _h: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
        Ok(AgentStatus::PrOpened {
            pr_url: "https://github.acmecorp.com/acmecorp/payments-service/pull/9".to_string(),
            branch: "feature/ACME-4521-webhook".to_string(),
        })
    }
}

fn save_sandbox_trace(dir: &Path, run_id: &str) {
    let (_run, trace) = record_dev_run(
        run_id,
        SANDBOX_TICKET_ID,
        (
            FixtureTicketSource,
            EchoRefineModelClient,
            ScriptedCodingAgent::new(),
            FixtureGitInspector,
        ),
        &CancelToken::new(),
        None,
    );
    TraceStore::for_storage(&dir.to_string_lossy())
        .save(&trace)
        .unwrap();
}

#[test]
fn a_fixture_months_export_totals_equal_the_ledger_and_spend_totals() {
    let dir = fresh("totals");
    // Ledger: 3 rows in September (2 decisions, 1 approval), 1 in August, 1 in October.
    let mut ledger = Ledger::open(dir.join("decision-ledger.jsonl")).unwrap();
    for r in [
        row("d0", "T-0", "decision", "Retry", SEP - DAY),
        row("d1", "T-1", "decision", "Retry", SEP + DAY),
        row("d2", "T-2", "approval", "Approve", SEP + 5 * DAY),
        row("d3", "T-3", "decision", "Stop", SEP + 29 * DAY),
        row("d4", "T-4", "decision", "Stop", SEP + 30 * DAY),
    ] {
        ledger.append(r).unwrap();
    }
    // Spend: two September runs (3 + 2 requests), one August run (1 request).
    let log = SpendLog::for_storage(&dir);
    let mut expect = (0u64, 0u64, 0u64, 0u64); // runs, requests, in, out
    for (run, at, calls) in [("run-a", SEP + DAY, 3u64), ("run-b", SEP + 2 * DAY, 2)] {
        log.append(&SpendRow::run(at, run)).unwrap();
        expect.0 += 1;
        for i in 0..calls {
            let (inc, outc) = (100 + i * 10, 40 + i);
            log.append(&SpendRow::call(at + 1 + i, run, inc, outc, true))
                .unwrap();
            expect.1 += 1;
            expect.2 += inc;
            expect.3 += outc;
        }
        save_sandbox_trace(&dir, run);
    }
    log.append(&SpendRow::run(SEP - DAY, "run-aug")).unwrap();
    log.append(&SpendRow::call(SEP - DAY, "run-aug", 999, 999, true))
        .unwrap();
    save_sandbox_trace(&dir, "run-aug");

    let ex = export_month(&dir, "2026-09", KnownValues::default()).unwrap();
    let t = &ex.totals;

    // Totals the ledger itself reports for the month.
    let ledger = Ledger::open(dir.join("decision-ledger.jsonl")).unwrap();
    let month: Vec<_> = ledger
        .all()
        .iter()
        .filter(|r| r.at >= SEP && r.at < SEP + 30 * DAY)
        .collect();
    assert_eq!(t.ledger_rows, month.len() as u64);
    assert_eq!(
        t.decisions,
        month.iter().filter(|r| r.kind == "decision").count() as u64
    );
    assert_eq!(
        t.approvals,
        month.iter().filter(|r| r.kind == "approval").count() as u64
    );
    assert_eq!((t.decisions, t.approvals), (2, 1));
    assert_eq!(ex.json["decisions"].as_array().unwrap().len(), 3);

    // Spend units equal the sum of the log's rows.
    assert_eq!(t.runs, expect.0);
    assert_eq!(t.model_requests, expect.1);
    assert_eq!(t.input_chars, expect.2);
    assert_eq!(t.output_chars, expect.3);
    let per_run_requests: u64 = ex.json["spend"]["perRun"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["requests"].as_u64().unwrap())
        .sum();
    assert_eq!(per_run_requests, t.model_requests);
    assert_eq!(ex.json["spend"]["cost"], "unavailable");

    // Traces: the two September runs only; one PR each.
    assert_eq!(t.traces, 2);
    assert_eq!(ex.json["traceIds"].as_array().unwrap().len(), 2);
    assert_eq!(t.prs, 2);

    // The JSON totals block says the same as the struct.
    assert_eq!(ex.json["totals"]["decisions"], 2);
    assert_eq!(ex.json["totals"]["modelRequests"], 5);
    assert_eq!(ex.json["totals"]["prs"], 2);
    assert!(ex.markdown.contains("| Model requests | 5 |"));

    // A different month sees none of it.
    let oct = export_month(&dir, "2026-10", KnownValues::default()).unwrap();
    assert_eq!((oct.totals.ledger_rows, oct.totals.model_requests), (1, 0));

    println!("audit export: totals match ledger");
    let _ = fs::remove_dir_all(&dir);
}

const PLANTED: &[&str] = &[
    "acmecorp",
    "ACME-4521",
    "jane.doe@acmecorp.com",
    "jira.acmecorp.com",
    "github.acmecorp.com",
    "payments-service",
    "/Users/jane.doe",
];

#[test]
fn planted_company_values_do_not_reach_the_export() {
    let dir = fresh("leak");
    let token = format!("ghp_{}", "Q".repeat(36));
    let mut ledger = Ledger::open(dir.join("decision-ledger.jsonl")).unwrap();
    let mut r = row(
        "d1",
        "ACME-4521",
        "decision",
        "Retry on https://jira.acmecorp.com/browse/ACME-4521",
        SEP + DAY,
    );
    r.why = Some(format!(
        "jane.doe@acmecorp.com said so, see /Users/jane.doe/acmecorp/payments-service, key {token}"
    ));
    r.outcome = Some("merged into acmecorp/payments-service".to_string());
    ledger.append(r).unwrap();

    let log = SpendLog::for_storage(&dir);
    log.append(&SpendRow::run(SEP + DAY, "run-leak")).unwrap();
    log.append(&SpendRow::call(SEP + DAY, "run-leak", 10, 10, true))
        .unwrap();
    let (_run, trace) = record_dev_run(
        "run-leak",
        "ACME-4521",
        (
            CompanyTicket,
            EchoRefineModelClient,
            CompanyAgent,
            FixtureGitInspector,
        ),
        &CancelToken::new(),
        None,
    );
    TraceStore::for_storage(&dir.to_string_lossy())
        .save(&trace)
        .unwrap();

    let known = KnownValues {
        repos: vec!["acmecorp/payments-service".into()],
        orgs: vec!["acmecorp".into()],
        persons: vec!["Jane Doe".into()],
        branches: vec!["feature/ACME-4521-webhook".into()],
        hosts: vec![],
    };
    let out = dir.join("out");
    let (md, js) = write_export(&dir, "2026-09", Some(&out), known).unwrap();
    let md = fs::read_to_string(md).unwrap();
    let js = fs::read_to_string(js).unwrap();

    let mut hits = 0;
    for needle in PLANTED.iter().copied().chain([token.as_str()]) {
        for (name, hay) in [("md", &md), ("json", &js)] {
            if hay.contains(needle) {
                hits += 1;
                eprintln!("LEAK in {name}: {needle}");
            }
        }
    }
    assert_eq!(hits, 0);
    // The export is still useful: it counted the PR and the decision.
    assert!(js.contains("\"prs\": 1"));
    assert!(js.contains("\"decisions\": 1"));
    println!("audit leak: 0 hits");
    let _ = fs::remove_dir_all(&dir);
}
