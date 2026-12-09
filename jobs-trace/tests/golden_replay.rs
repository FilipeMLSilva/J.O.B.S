//! D1 gate: every golden fixture (`jobs-pipeline/tests/fixtures/golden/`)
//! is recorded, then replayed from the trace alone, and must reproduce the
//! same outcome and step list. Prints `golden replay: N/N`.
//!
//! The fakes below mirror `jobs-pipeline/tests/golden.rs`'s scripted ones
//! (that file's are private to its test crate). The replay half builds its
//! ports only from the trace -- none of these fakes exist on that side.

use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;

use jobs_guard::{parse_mode, parse_tool, Gate};
use jobs_pipeline::dev::{
    branch_name, plan_rekey, AdHocInput, AgentHandle, AgentStatus, CodingAgent, CodingAgentError,
    GitInspector, GitInspectorError, Plan, PrRequest, PullRequestError, PullRequests, Ticket,
    TicketSource, TicketSourceError,
};
use jobs_pipeline::model_client::{ModelClient, ModelClientError};
use jobs_pipeline::po::{
    detect, ensure_can_create_story, ensure_can_refine_story, parse, Glossary,
};
use jobs_pipeline::CancelToken;
use jobs_trace::{
    record_adhoc_run, record_checks, record_dev_run, record_gate_run, replay, ReplayError, Trace,
    TraceStore,
};
use serde_json::Value;

fn golden_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../jobs-pipeline/tests/fixtures/golden")
}

fn load(path: &PathBuf) -> Value {
    let text = fs::read_to_string(path)
        .unwrap()
        .replace("{{GITHUB_PAT}}", &format!("ghp_{}", "a1B2".repeat(9)));
    serde_json::from_str(&text).unwrap()
}

struct OneTicket(Ticket);
impl TicketSource for OneTicket {
    fn fetch(&self, id: &str) -> Result<Ticket, TicketSourceError> {
        if id == self.0.id {
            Ok(self.0.clone())
        } else {
            Err(TicketSourceError(format!("no such ticket: {id}")))
        }
    }
}

struct Echo;
impl ModelClient for Echo {
    fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
        Ok(prompt.to_string())
    }
}

struct Agent {
    spec: Value,
    assigned: Cell<usize>,
    polls: Cell<u32>,
    cancel: CancelToken,
}
impl CodingAgent for Agent {
    fn assign(&self, _t: &Ticket, _p: &Plan) -> Result<AgentHandle, CodingAgentError> {
        self.assigned.set(self.assigned.get() + 1);
        self.polls.set(0);
        Ok(AgentHandle(format!("run-{}", self.assigned.get())))
    }
    fn poll(&self, _h: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
        let n = self.polls.get() + 1;
        self.polls.set(n);
        if self.spec["cancel_on_poll"].as_u64() == Some(u64::from(n)) {
            self.cancel.cancel();
        }
        let s = |k: &str| self.spec[k].as_str().unwrap_or_default().to_string();
        Ok(match self.spec["behavior"].as_str().unwrap() {
            "pr" => AgentStatus::PrOpened {
                pr_url: s("pr_url"),
                branch: s("branch"),
            },
            "fail" => AgentStatus::Failed {
                reason: s("reason"),
            },
            _ => AgentStatus::Pending,
        })
    }
}

struct Git(Value);
fn list(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_str().unwrap().to_string())
        .collect()
}
impl GitInspector for Git {
    fn branch_exists(&self, _r: &str, _b: &str) -> Result<bool, GitInspectorError> {
        Ok(self.0["branch_exists"].as_bool().unwrap())
    }
    fn commits(&self, _r: &str, _b: &str) -> Result<Vec<String>, GitInspectorError> {
        Ok(list(&self.0["commits"]))
    }
    fn diff_files(&self, _r: &str, _b: &str) -> Result<Vec<String>, GitInspectorError> {
        Ok(list(&self.0["diff_files"]))
    }
    fn diff_content(&self, _r: &str, _b: &str) -> Result<String, GitInspectorError> {
        Ok(self.0["diff_content"].as_str().unwrap().to_string())
    }
}

struct FakeForge {
    pr: RefCell<Option<(String, String, String)>>, // (url, branch, title)
}
impl PullRequests for FakeForge {
    fn existing(&self, _repo: &str, branch: &str) -> Result<Option<String>, PullRequestError> {
        Ok(self
            .pr
            .borrow()
            .as_ref()
            .filter(|p| p.1 == branch)
            .map(|p| p.0.clone()))
    }
    fn open(&self, r: &PrRequest) -> Result<String, PullRequestError> {
        let url = "https://example.invalid/golden/sandbox-repo/pull/212".to_string();
        *self.pr.borrow_mut() = Some((url.clone(), r.branch.clone(), r.title.clone()));
        Ok(url)
    }
}

struct NoTickets;
impl TicketSource for NoTickets {
    fn fetch(&self, id: &str) -> Result<Ticket, TicketSourceError> {
        Err(TicketSourceError(format!("ad-hoc run must not fetch {id}")))
    }
}

/// The two runs of an ad-hoc fixture: promoted as TASK-0000, then re-keyed.
fn record_adhoc(name: &str, f: &Value) -> Vec<Trace> {
    let a = &f["adhoc"];
    let s = |k: &str| a[k].as_str().unwrap().to_string();
    let forge = FakeForge {
        pr: RefCell::new(None),
    };
    let cancel = CancelToken::new();
    let ports = || {
        (
            NoTickets,
            Echo,
            Agent {
                spec: serde_json::json!({"behavior": "fail"}),
                assigned: Cell::new(0),
                polls: Cell::new(0),
                cancel: cancel.clone(),
            },
            Git(f["git"].clone()),
        )
    };
    let input = |key: &str, branch: &str| AdHocInput {
        key: key.to_string(),
        repo: s("repo"),
        branch: branch.to_string(),
        base: s("base"),
        title: s("title"),
    };
    let branch = branch_name("TASK-0000", &s("title"));
    let (_, first) = record_adhoc_run(
        &format!("{name}-1"),
        &input("TASK-0000", &branch),
        ports(),
        &forge,
        &cancel,
    );
    let title = forge.pr.borrow().as_ref().unwrap().2.clone();
    let plan = plan_rekey(
        "TASK-0000",
        &s("real_key"),
        &branch,
        &s("title"),
        Some(&title),
    )
    .unwrap();
    {
        let mut pr = forge.pr.borrow_mut();
        let pr = pr.as_mut().unwrap();
        pr.1 = plan.new_branch.clone();
        pr.2 = plan.new_pr_title.clone();
    }
    let (_, second) = record_adhoc_run(
        &format!("{name}-2"),
        &input(&s("real_key"), &plan.new_branch),
        ports(),
        &forge,
        &cancel,
    );
    vec![first, second]
}

fn record_fixture(name: &str, f: &Value) -> Trace {
    match f["kind"].as_str().unwrap() {
        "dev" => {
            let ticket: Ticket = serde_json::from_value(f["ticket"].clone()).unwrap();
            let cancel = CancelToken::new();
            let ports = (
                OneTicket(ticket.clone()),
                Echo,
                Agent {
                    spec: f["agent"].clone(),
                    assigned: Cell::new(0),
                    polls: Cell::new(0),
                    cancel: cancel.clone(),
                },
                Git(f["git"].clone()),
            );
            if f["via_gate"].as_bool() == Some(true) {
                let resume = f["expect"]["resume"]["option"].as_u64().map(|n| n as u8);
                record_gate_run(name, &ticket.id, ports, &cancel, None, resume).1
            } else {
                record_dev_run(name, &ticket.id, ports, &cancel, None).1
            }
        }
        "mode_gate" => {
            let checks: Vec<(String, String, String)> = f["checks"]
                .as_array()
                .unwrap()
                .iter()
                .map(|c| {
                    let (m, t) = (c["mode"].as_str().unwrap(), c["tool"].as_str().unwrap());
                    let r = Gate::check(parse_mode(m).unwrap(), parse_tool(t).unwrap());
                    (
                        "gate".to_string(),
                        format!("{m}/{t}"),
                        format!("{m}/{t}:{}", if r.is_ok() { "allowed" } else { "refused" }),
                    )
                })
                .collect();
            record_checks(name, name, &checks)
        }
        "po" => {
            let story = f["story"].as_str().unwrap();
            let glossary = Glossary::from_terms(
                f["glossary"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|s| s.as_str().unwrap()),
            );
            let parsed = parse(story);
            let mut missing: Vec<String> = parsed
                .missing
                .iter()
                .map(|m| m.as_str().to_string())
                .collect();
            missing.sort();
            let mut found: Vec<String> = detect(story, &parsed, &glossary)
                .into_iter()
                .map(|x| x.eval_key())
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            found.sort();
            let checks = vec![
                (
                    "parse".to_string(),
                    "missing".to_string(),
                    missing.join(","),
                ),
                (
                    "detect".to_string(),
                    "findings".to_string(),
                    found.join(","),
                ),
                (
                    "gate".to_string(),
                    "po/refine".to_string(),
                    ensure_can_refine_story(jobs_guard::Mode::Po)
                        .is_ok()
                        .to_string(),
                ),
                (
                    "gate".to_string(),
                    "po/create".to_string(),
                    ensure_can_create_story(jobs_guard::Mode::Po)
                        .is_ok()
                        .to_string(),
                ),
            ];
            record_checks(name, name, &checks)
        }
        other => panic!("unknown fixture kind {other}"),
    }
}

fn fixtures() -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = fs::read_dir(golden_dir())
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .collect();
    v.sort();
    v
}

#[test]
fn every_golden_fixture_records_then_replays_identically() {
    let files = fixtures();
    let mut passed = 0;
    let mut failures = Vec::new();
    for path in &files {
        let name = path.file_stem().unwrap().to_string_lossy().to_string();
        let f = load(path);
        let traces = if f["kind"] == "adhoc" {
            record_adhoc(&name, &f)
        } else {
            vec![record_fixture(&name, &f)]
        };
        let reports: Vec<_> = traces.iter().map(replay).collect();
        if reports.iter().all(|r| r.is_identical()) {
            passed += 1;
        } else {
            failures.push(format!("{name}: {reports:?}"));
        }
    }
    println!("golden replay: {passed}/{}", files.len());
    assert!(failures.is_empty(), "replay mismatch: {failures:#?}");
    assert_eq!(passed, files.len());
    assert!(files.len() >= 11);
}

include!("support/scratch.rs");

#[test]
fn a_trace_that_survives_disk_replays_when_nothing_was_redacted() {
    let dir = scratch_register(
        std::env::temp_dir().join(format!("jobs-trace-test-{}", std::process::id())),
    );
    let store = TraceStore::new(&dir);
    let f = load(&golden_dir().join("05_mode_lock_violations.json"));
    let trace = record_fixture("05_mode", &f);
    let path = store.save(&trace).unwrap();
    assert!(path.exists());
    let loaded = store.load("05_mode").unwrap();
    assert!(loaded.sanitized);
    assert_eq!(store.list(), vec!["05_mode".to_string()]);
    if loaded.redacted_events() == 0 {
        assert!(replay(&loaded).is_identical());
    }
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn secrets_never_reach_disk_and_a_redacted_trace_refuses_to_replay() {
    let f = load(&golden_dir().join("03_secret_in_diff_blocks_pr.json"));
    let trace = record_fixture("03_secret", &f);
    let secret = format!("ghp_{}", "a1B2".repeat(9));
    assert!(trace.events.iter().any(|e| e
        .output
        .as_ref()
        .is_some_and(|o| o.to_string().contains(&secret))));
    let disk = serde_json::to_string(&trace.sanitized()).unwrap();
    assert!(
        !disk.contains(&secret),
        "raw secret leaked into the sanitized trace"
    );
    let on_disk = trace.sanitized();
    assert!(on_disk.redacted_events() > 0);
    let report = replay(&on_disk);
    assert!(!report.is_identical());
    assert!(report
        .problems
        .iter()
        .any(|p| matches!(p, ReplayError::Redacted { .. })));
    // In memory the same trace still replays exactly.
    assert!(replay(&trace).is_identical());
}

#[test]
fn a_changed_pipeline_behaviour_is_a_reported_divergence() {
    let f = load(&golden_dir().join("01_normal_ticket_to_verified_pr.json"));
    let mut trace = record_fixture("01", &f);
    // Drop the final recorded git call: the run will now ask for more than the trace holds.
    trace.events.pop();
    let report = replay(&trace);
    assert!(!report.is_identical());
    assert!(!report.problems.is_empty());
    // And the reverse: an extra unconsumed event.
    let mut trace = record_fixture("01", &f);
    let extra = trace.events.last().unwrap().clone();
    trace.events.push(extra);
    assert!(!replay(&trace).is_identical());
}

#[test]
fn every_port_call_is_recorded() {
    let f = load(&golden_dir().join("01_normal_ticket_to_verified_pr.json"));
    let trace = record_fixture("01", &f);
    let ports: Vec<&str> = trace.events.iter().map(|e| e.port.as_str()).collect();
    for want in [
        "ticket.fetch",
        "model.complete",
        "agent.assign",
        "agent.poll",
        "git.branch_exists",
        "git.commits",
        "git.diff_files",
    ] {
        assert!(ports.contains(&want), "missing {want} in {ports:?}");
    }
    assert!(trace
        .events
        .iter()
        .all(|e| e.input_hash.starts_with("sha256:") && e.output_hash.starts_with("sha256:")));
}
