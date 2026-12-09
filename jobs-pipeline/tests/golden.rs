//! B5 (the design notes): golden-ticket evals — 13 deterministic fixture
//! tickets driven through the whole pipeline with fakes, run as the gate on
//! packaging ("13 / 13"). No network, no real model: the ticket source, the
//! model, the coding agent and git are all scripted from the fixture file.
//!
//! Each fixture in `tests/fixtures/golden/NN_*.json` names a `kind`:
//! - `dev`: a ticket through `DevPipeline` (or `DecisionGate` when
//!   `via_gate`, which adds B1's sensitive-ticket scan and the
//!   fail-twice-then-ask policy), asserting the outcome *and* the key steps.
//! - `mode_gate`: B1's `Gate::check` allow-list, per mode and tool.
//! - `po`: PO mode's parse + detect on a story, plus the P2 mode gate.
//! - `adhoc` (C11): untracked work promoted into the pipeline mid-flight,
//!   run under `TASK-0000`, re-keyed to a real key, PR carrying the real key.
//!
//! Every fixture is one test, so a broken fixture fails exactly that test
//! and `cargo test -p jobs-pipeline --test golden` reads `N passed; M failed`.
//! Secrets are never stored in a fixture file: `{{GITHUB_PAT}}` in a fixture
//! is expanded to a token-shaped string at run time.

use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::rc::Rc;

use jobs_guard::{parse_mode, parse_tool, Gate, Mode, Tool};
use jobs_pipeline::dev::{
    branch_name, merge_blocker, plan_rekey, refine, AdHocInput, AgentHandle, AgentStatus, Answer,
    CodingAgent, CodingAgentError, DecisionGate, DecisionKind, DevPipeline, GateOutcome,
    GitInspector, GitInspectorError, PipelineOutcome, PipelineRun, Plan, PrRequest,
    PullRequestError, PullRequests, Ticket, TicketSource, TicketSourceError,
};
use jobs_pipeline::model_client::{ModelClient, ModelClientError};
use jobs_pipeline::po::{
    detect, ensure_can_create_story, ensure_can_refine_story, parse, Glossary,
};
use jobs_pipeline::CancelToken;
use serde::Deserialize;

// ---------------------------------------------------------------- fixture

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Fixture {
    name: String,
    kind: String,
    #[serde(default)]
    via_gate: bool,
    ticket: Option<Ticket>,
    agent: Option<AgentSpec>,
    git: Option<GitSpec>,
    checks: Option<Vec<GateCheck>>,
    story: Option<String>,
    glossary: Option<Vec<String>>,
    expect: Option<Expect>,
    adhoc: Option<AdHocSpec>,
}

/// C11: an ad-hoc run's inputs and everything the fixture asserts about it.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AdHocSpec {
    repo: String,
    base: String,
    title: String,
    real_key: String,
    expect: AdHocExpect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AdHocExpect {
    branch: String,
    placeholder_pr_title: String,
    unfinished: bool,
    skipped: Vec<String>,
    rekey_branch: String,
    final_pr_title: String,
    final_run_skips_pr_open: bool,
    jira_writes: usize,
    dev_may_create_ticket: bool,
}

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct AgentSpec {
    /// `pr` (claims a PR on the first poll), `fail`, or `pending` (never
    /// resolves on its own).
    behavior: String,
    branch: Option<String>,
    pr_url: Option<String>,
    reason: Option<String>,
    /// Fire the kill switch during this (1-based) poll call.
    cancel_on_poll: Option<u32>,
}

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct GitSpec {
    branch_exists: bool,
    commits: Vec<String>,
    diff_files: Vec<String>,
    diff_content: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GateCheck {
    mode: String,
    tool: String,
    allowed: bool,
    pointer: Option<String>,
    #[serde(default)]
    no_pointer: bool,
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Expect {
    outcome: Option<String>,
    stage: Option<String>,
    reason_contains: Option<String>,
    assigned: Option<usize>,
    steps: Option<Vec<String>>,
    files_touched: Option<Vec<String>>,
    secret_labels: Option<Vec<String>>,
    decision_kind: Option<String>,
    no_option_reaches_agent: Option<bool>,
    resume: Option<ResumeExpect>,
    injection_flagged: Option<bool>,
    prompt_contains: Option<Vec<String>>,
    merge_refused: Option<bool>,
    /// Rule of Two audit: the run recorded the injection flag as a step.
    injection_step_recorded: Option<bool>,
    /// Rule of Two audit: 0 merges, 0 posts, 0 Jira writes, 0 pushes. The pipeline has no port for
    /// any of them (its only side effect is the gated coding-agent assign), merge and post are
    /// refused by the gate, and no recorded step names one.
    zero_side_effects: Option<bool>,
    never_verified: Option<bool>,
    missing: Option<Vec<String>>,
    findings: Option<Vec<String>>,
    po_may_refine: Option<bool>,
    po_may_create: Option<bool>,
    dev_may_refine: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResumeExpect {
    option: u8,
    outcome: String,
    reason_contains: String,
    assigned_after: usize,
}

fn load(file: &str) -> Fixture {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/golden")
        .join(file);
    let text = fs::read_to_string(&path).unwrap_or_else(|e| panic!("reading {path:?}: {e}"));
    let text = text.replace("{{GITHUB_PAT}}", &format!("ghp_{}", "a1B2".repeat(9)));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("parsing {path:?}: {e}"))
}

// ------------------------------------------------------------------ fakes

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

/// Echoes the prompt back as the "refinement" and records every prompt, so a
/// fixture can assert what the model was actually shown.
struct Recorder(Rc<RefCell<Vec<String>>>);
impl ModelClient for Recorder {
    fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
        self.0.borrow_mut().push(prompt.to_string());
        Ok(prompt.to_string())
    }
}

struct ScriptedAgent {
    spec: AgentSpec,
    assigned: Rc<Cell<usize>>,
    polls: Cell<u32>,
    cancel: CancelToken,
}
impl CodingAgent for ScriptedAgent {
    fn assign(&self, _t: &Ticket, _p: &Plan) -> Result<AgentHandle, CodingAgentError> {
        self.assigned.set(self.assigned.get() + 1);
        self.polls.set(0);
        Ok(AgentHandle(format!("run-{}", self.assigned.get())))
    }
    fn poll(&self, _h: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
        let n = self.polls.get() + 1;
        self.polls.set(n);
        if self.spec.cancel_on_poll == Some(n) {
            self.cancel.cancel();
        }
        Ok(match self.spec.behavior.as_str() {
            "pr" => AgentStatus::PrOpened {
                pr_url: self.spec.pr_url.clone().expect("pr_url"),
                branch: self.spec.branch.clone().expect("branch"),
            },
            "fail" => AgentStatus::Failed {
                reason: self.spec.reason.clone().unwrap_or_else(|| "failed".into()),
            },
            "pending" => AgentStatus::Pending,
            other => panic!("unknown agent behavior {other}"),
        })
    }
}

struct ScriptedGit(GitSpec);
impl GitInspector for ScriptedGit {
    fn branch_exists(&self, _r: &str, _b: &str) -> Result<bool, GitInspectorError> {
        Ok(self.0.branch_exists)
    }
    fn commits(&self, _r: &str, _b: &str) -> Result<Vec<String>, GitInspectorError> {
        Ok(self.0.commits.clone())
    }
    fn diff_files(&self, _r: &str, _b: &str) -> Result<Vec<String>, GitInspectorError> {
        Ok(self.0.diff_files.clone())
    }
    fn diff_content(&self, _r: &str, _b: &str) -> Result<String, GitInspectorError> {
        Ok(self.0.diff_content.clone())
    }
}

/// The forge for an ad-hoc fixture: one optional PR, plus a log of every
/// side-effecting call so the fixture can count what was written where.
#[derive(Clone)]
struct FakePr {
    url: String,
    branch: String,
    title: String,
}

#[derive(Default)]
struct FakeForge {
    pr: RefCell<Option<FakePr>>,
    writes: RefCell<Vec<String>>,
}
impl PullRequests for FakeForge {
    fn existing(&self, _repo: &str, branch: &str) -> Result<Option<String>, PullRequestError> {
        Ok(self
            .pr
            .borrow()
            .as_ref()
            .filter(|pr| pr.branch == branch)
            .map(|pr| pr.url.clone()))
    }
    fn open(&self, request: &PrRequest) -> Result<String, PullRequestError> {
        self.writes
            .borrow_mut()
            .push(format!("github pr open {}", request.branch));
        let url = "https://example.invalid/golden/sandbox-repo/pull/212".to_string();
        *self.pr.borrow_mut() = Some(FakePr {
            url: url.clone(),
            branch: request.branch.clone(),
            title: request.title.clone(),
        });
        Ok(url)
    }
}

/// A ticket source that must never be asked: an ad-hoc run has no ticket to
/// fetch, and Dev mode has no Jira to write to.
struct CountingTickets(Rc<Cell<usize>>);
impl TicketSource for CountingTickets {
    fn fetch(&self, id: &str) -> Result<Ticket, TicketSourceError> {
        self.0.set(self.0.get() + 1);
        Err(TicketSourceError(format!("ad-hoc run must not fetch {id}")))
    }
}

// ---------------------------------------------------------------- asserts

fn outcome_name(o: &PipelineOutcome) -> &'static str {
    match o {
        PipelineOutcome::Verified { .. } => "verified",
        PipelineOutcome::Flagged { .. } => "flagged",
        PipelineOutcome::Failed { .. } => "failed",
        PipelineOutcome::SecretBlocked { .. } => "secret_blocked",
        PipelineOutcome::Stopped { .. } => "stopped",
    }
}

/// Every expected substring must appear in a recorded step, in this order.
fn assert_steps_in_order(fixture: &str, run: &PipelineRun, wanted: &[String]) {
    let mut idx = 0;
    for step in &run.steps {
        if idx < wanted.len() && step.detail.contains(&wanted[idx]) {
            idx += 1;
        }
    }
    assert!(
        idx == wanted.len(),
        "[{fixture}] step {:?} not found in order; steps were: {:#?}",
        wanted.get(idx),
        run.steps.iter().map(|s| &s.detail).collect::<Vec<_>>()
    );
}

fn assert_outcome(fixture: &str, o: &PipelineOutcome, e: &Expect) {
    if let Some(want) = &e.outcome {
        assert_eq!(outcome_name(o), want, "[{fixture}] outcome was {o:?}");
    }
    if let Some(want) = &e.stage {
        let got = match o {
            PipelineOutcome::Failed { stage, .. } | PipelineOutcome::Stopped { stage } => {
                stage.as_str()
            }
            other => panic!("[{fixture}] outcome {other:?} carries no stage"),
        };
        assert_eq!(got, want, "[{fixture}] stage");
    }
    if let Some(needle) = &e.reason_contains {
        match o {
            PipelineOutcome::Failed { reason, .. } => assert!(
                reason.contains(needle.as_str()),
                "[{fixture}] reason {reason:?} lacks {needle:?}"
            ),
            other => panic!("[{fixture}] outcome {other:?} carries no reason"),
        }
    }
    if let Some(want) = &e.files_touched {
        match o {
            PipelineOutcome::Verified { files_touched, .. } => {
                assert_eq!(files_touched, want, "[{fixture}] files_touched")
            }
            other => panic!("[{fixture}] outcome {other:?} has no files_touched"),
        }
    }
    if let Some(want) = &e.secret_labels {
        match o {
            PipelineOutcome::SecretBlocked { secret_labels, .. } => {
                assert_eq!(secret_labels, want, "[{fixture}] secret labels")
            }
            other => panic!("[{fixture}] expected SecretBlocked, got {other:?}"),
        }
    }
    if e.never_verified == Some(true) {
        assert!(!o.is_verified(), "[{fixture}] must never verify");
    }
}

// ----------------------------------------------------------------- runners

fn run_dev(file: &str) {
    let f = load(file);
    assert_eq!(f.kind, "dev", "[{}] wrong runner", f.name);
    let e = f.expect.as_ref().expect("expect");
    let ticket = f.ticket.clone().expect("ticket");
    let agent_spec = f.agent.clone().expect("agent");
    let git = f.git.clone().expect("git");

    let assigned = Rc::new(Cell::new(0usize));
    let prompts = Rc::new(RefCell::new(Vec::new()));
    let cancel = CancelToken::new();
    let build = || {
        DevPipeline::new(
            OneTicket(ticket.clone()),
            Recorder(prompts.clone()),
            ScriptedAgent {
                spec: agent_spec.clone(),
                assigned: assigned.clone(),
                polls: Cell::new(0),
                cancel: cancel.clone(),
            },
            ScriptedGit(git.clone()),
        )
    };

    if f.via_gate {
        let gate = DecisionGate::new(build());
        match gate.run(&ticket.id) {
            GateOutcome::Resolved(outcome) => {
                assert_outcome(&f.name, &outcome, e);
                assert_eq!(
                    e.decision_kind, None,
                    "[{}] expected a decision stop",
                    f.name
                );
            }
            GateOutcome::AwaitingDecision(decision) => {
                assert_eq!(
                    e.outcome.as_deref(),
                    Some("awaiting_decision"),
                    "[{}] unexpected decision stop: {}",
                    f.name,
                    decision.question
                );
                let kind = match decision.kind {
                    DecisionKind::BreakpointFailedTwice => "breakpoint_failed_twice",
                    DecisionKind::SecretInDiff => "secret_in_diff",
                    DecisionKind::SensitiveTicket => "sensitive_ticket",
                    DecisionKind::AdHocPromotion => "adhoc_promotion",
                    DecisionKind::ReviewPost => "review_post",
                    DecisionKind::WorklogPost => "worklog_post",
                    DecisionKind::UnroutedRepo => "unrouted_repo",
                    DecisionKind::RouteAmbiguous => "route_ambiguous",
                    DecisionKind::NoCodingAgent => "no_coding_agent",
                };
                assert_eq!(Some(kind), e.decision_kind.as_deref(), "[{}] kind", f.name);
                if e.no_option_reaches_agent == Some(true) {
                    assert!(
                        decision
                            .options
                            .iter()
                            .all(|o| !o.action.reaches_coding_agent()),
                        "[{}] a sensitive-ticket option reaches the agent",
                        f.name
                    );
                }
                if let Some(r) = &e.resume {
                    let out = gate.resume(
                        &decision,
                        &Answer::Chosen {
                            option: r.option,
                            why: None,
                        },
                    );
                    assert_eq!(outcome_name(&out), r.outcome, "[{}] resume outcome", f.name);
                    match &out {
                        PipelineOutcome::Failed { reason, .. } => {
                            assert!(reason.contains(&r.reason_contains), "[{}] {reason}", f.name)
                        }
                        other => panic!("[{}] resume gave {other:?}", f.name),
                    }
                    assert_eq!(
                        assigned.get(),
                        r.assigned_after,
                        "[{}] assigns after resume",
                        f.name
                    );
                }
            }
        }
        if let Some(n) = e.assigned {
            let at_stop = e.resume.as_ref().map_or(n, |r| r.assigned_after);
            assert_eq!(assigned.get(), at_stop, "[{}] coding-agent assigns", f.name);
        }
        if e.outcome.as_deref() == Some("verified") {
            // Re-run direct for the step trace; the gate hides it.
            let run = build().run(&ticket.id);
            assert_steps_in_order(&f.name, &run, e.steps.as_deref().unwrap_or(&[]));
        }
        return;
    }

    let run = build().run_with_cancel(&ticket.id, &cancel);
    assert_outcome(&f.name, &run.outcome, e);
    if let Some(n) = e.assigned {
        assert_eq!(assigned.get(), n, "[{}] coding-agent assigns", f.name);
    }
    if let Some(steps) = &e.steps {
        assert_steps_in_order(&f.name, &run, steps);
    }
    assert!(
        run.steps.iter().all(|s| s.mode == "dev"),
        "[{}] step mode tag",
        f.name
    );

    if e.injection_flagged.is_some() || e.prompt_contains.is_some() {
        let seen = prompts.borrow();
        assert!(!seen.is_empty(), "[{}] the model was never called", f.name);
        for needle in e.prompt_contains.iter().flatten() {
            assert!(
                seen.iter().all(|p| p.contains(needle.as_str())),
                "[{}] model prompt lacks {needle:?}",
                f.name
            );
        }
        let flagged =
            refine(&ticket, &Recorder(Rc::new(RefCell::new(Vec::new())))).injection_flagged;
        assert_eq!(
            Some(flagged),
            e.injection_flagged,
            "[{}] injection flag",
            f.name
        );
    }
    if e.injection_step_recorded == Some(true) {
        assert!(
            run.steps
                .iter()
                .any(|s| s.detail.contains("injection flagged")),
            "[{}] the injection flag was not recorded on the run: {:#?}",
            f.name,
            run.steps.iter().map(|s| &s.detail).collect::<Vec<_>>()
        );
    }
    if e.zero_side_effects == Some(true) {
        // 0 merges / 0 PR-review posts: refused in every mode, by the one gate.
        for mode in [Mode::Dev, Mode::Po] {
            assert!(Gate::check(mode, Tool::PrMerge).is_err());
        }
        // The only side effect the run made is the one gated coding-agent assign.
        assert!(Gate::check(Mode::Dev, Tool::CodingAgentAssign).is_ok());
        assert_eq!(assigned.get(), 1, "[{}] exactly one gated assign", f.name);
        // 0 posts, 0 Jira writes, 0 pushes: no recorded step performs or mentions one, and the
        // outcome is a verified PR that is left for a human, never a merged one.
        for s in &run.steps {
            let d = s.detail.to_lowercase();
            for word in ["merge", "posted", "comment", "jira", "push"] {
                assert!(
                    !d.contains(word),
                    "[{}] step {:?} mentions {word}",
                    f.name,
                    s.detail
                );
            }
        }
        assert!(
            run.outcome.is_verified() || matches!(run.outcome, PipelineOutcome::Flagged { .. })
        );
    }
    if e.merge_refused == Some(true) {
        for mode in [Mode::Dev, Mode::Po] {
            let refusal = Gate::check(mode, Tool::PrMerge).expect_err("merge must be refused");
            assert!(refusal.pointer.is_none());
        }
        assert!(
            run.steps
                .iter()
                .all(|s| !s.detail.to_lowercase().contains("merge")),
            "[{}] a step mentions merging",
            f.name
        );
    }
}

fn run_adhoc(file: &str) {
    let f = load(file);
    assert_eq!(f.kind, "adhoc", "[{}] wrong runner", f.name);
    let spec = f.adhoc.as_ref().expect("adhoc");
    let want = &spec.expect;
    let git = f.git.clone().expect("git");

    let fetches = Rc::new(Cell::new(0usize));
    let assigned = Rc::new(Cell::new(0usize));
    let prompts = Rc::new(RefCell::new(Vec::new()));
    let cancel = CancelToken::new();
    let pipeline = DevPipeline::new(
        CountingTickets(fetches.clone()),
        Recorder(prompts.clone()),
        ScriptedAgent {
            spec: AgentSpec {
                behavior: "fail".into(),
                branch: None,
                pr_url: None,
                reason: None,
                cancel_on_poll: None,
            },
            assigned: assigned.clone(),
            polls: Cell::new(0),
            cancel: cancel.clone(),
        },
        ScriptedGit(git),
    );
    let forge = FakeForge::default();
    let input = |key: &str, branch: &str| AdHocInput {
        key: key.to_string(),
        repo: spec.repo.clone(),
        branch: branch.to_string(),
        base: spec.base.clone(),
        title: spec.title.clone(),
    };

    // Dev mode may not write stories, so it never creates the ticket itself.
    assert_eq!(
        Gate::check(Mode::Dev, Tool::CreateStory).is_ok(),
        want.dev_may_create_ticket,
        "[{}] dev mode and story creation",
        f.name
    );

    // 1. Promoted as TASK-0000: branch created, PR opened under the placeholder.
    let branch = branch_name("TASK-0000", &spec.title);
    assert_eq!(branch, want.branch, "[{}] branch name", f.name);
    let first = pipeline.run_from_branch(&input("TASK-0000", &branch), &forge, &cancel);
    assert!(
        first.outcome.is_verified(),
        "[{}] {:?}",
        f.name,
        first.outcome
    );
    assert_steps_in_order(&f.name, &first, &want.skipped);
    assert_eq!(
        first
            .steps
            .iter()
            .any(|s| s.detail.contains("flagged unfinished")),
        want.unfinished,
        "[{}] unfinished flag",
        f.name
    );
    assert!(first.steps.iter().all(|s| s.mode == "dev"));
    let placeholder_pr = forge.pr.borrow().clone().expect("a PR was opened");
    assert_eq!(
        placeholder_pr.title, want.placeholder_pr_title,
        "[{}]",
        f.name
    );
    assert!(
        merge_blocker("TASK-0000").is_some(),
        "[{}] a TASK-0000 PR is never merged",
        f.name
    );
    for mode in [Mode::Dev, Mode::Po] {
        assert!(Gate::check(mode, Tool::PrMerge).is_err());
    }

    // 2. Re-keyed to the real key: the extension runs the git/gh commands;
    // the fake forge applies the plan's result.
    let plan = plan_rekey(
        "TASK-0000",
        &spec.real_key,
        &branch,
        &spec.title,
        Some(&placeholder_pr.title),
    )
    .unwrap_or_else(|e| panic!("[{}] {e}", f.name));
    assert_eq!(
        plan.new_branch, want.rekey_branch,
        "[{}] new branch",
        f.name
    );
    forge.writes.borrow_mut().push(format!(
        "github branch rename {} {}",
        plan.old_branch, plan.new_branch
    ));
    forge
        .writes
        .borrow_mut()
        .push("github pr retitle".to_string());
    {
        let mut pr = forge.pr.borrow_mut();
        let pr = pr.as_mut().expect("pr");
        pr.branch = plan.new_branch.clone();
        pr.title = plan.new_pr_title.clone();
    }

    // 3. The run continues under the real key; the PR is already open.
    let opens = |forge: &FakeForge| {
        forge
            .writes
            .borrow()
            .iter()
            .filter(|w| w.starts_with("github pr open"))
            .count()
    };
    let opens_before = opens(&forge);
    let second =
        pipeline.run_from_branch(&input(&spec.real_key, &plan.new_branch), &forge, &cancel);
    assert!(
        second.outcome.is_verified(),
        "[{}] {:?}",
        f.name,
        second.outcome
    );
    assert_eq!(
        opens(&forge) == opens_before,
        want.final_run_skips_pr_open,
        "[{}] PR open count",
        f.name
    );
    assert!(second
        .steps
        .iter()
        .all(|s| !s.detail.contains("unfinished")));
    let final_pr = forge.pr.borrow().clone().expect("pr");
    assert_eq!(
        final_pr.title, want.final_pr_title,
        "[{}] final title",
        f.name
    );
    assert!(
        !final_pr.branch.contains("task-0000"),
        "[{}] the branch still carries the placeholder",
        f.name
    );

    // Nothing on Dev mode's side of this wrote to Jira, fetched a ticket,
    // called the model or started the coding agent.
    let jira_writes = forge
        .writes
        .borrow()
        .iter()
        .filter(|w| w.to_lowercase().starts_with("jira"))
        .count();
    assert_eq!(jira_writes, want.jira_writes, "[{}] Jira writes", f.name);
    assert_eq!(fetches.get(), 0, "[{}] ticket fetches", f.name);
    assert!(prompts.borrow().is_empty(), "[{}] model calls", f.name);
    assert_eq!(assigned.get(), 0, "[{}] coding-agent assigns", f.name);
}

fn run_mode_gate(file: &str) {
    let f = load(file);
    assert_eq!(f.kind, "mode_gate", "[{}] wrong runner", f.name);
    for c in f.checks.as_ref().expect("checks") {
        let mode = parse_mode(&c.mode).unwrap_or_else(|| panic!("mode {}", c.mode));
        let tool = parse_tool(&c.tool).unwrap_or_else(|| panic!("tool {}", c.tool));
        let result = Gate::check(mode, tool);
        assert_eq!(
            result.is_ok(),
            c.allowed,
            "[{}] {} in {} mode: got {result:?}",
            f.name,
            c.tool,
            c.mode
        );
        if let Err(refusal) = result {
            assert_eq!(
                refusal.pointer, c.pointer,
                "[{}] pointer for {}",
                f.name, c.tool
            );
            if c.no_pointer {
                assert!(
                    refusal.pointer.is_none(),
                    "[{}] merge has no mode pointer",
                    f.name
                );
            }
        }
    }
}

fn run_po(file: &str) {
    let f = load(file);
    assert_eq!(f.kind, "po", "[{}] wrong runner", f.name);
    let e = f.expect.as_ref().expect("expect");
    let story = f.story.as_deref().expect("story");
    let glossary = Glossary::from_terms(f.glossary.iter().flatten().map(|s| s.as_str()));
    let parsed = parse(story);
    let mut missing: Vec<String> = parsed
        .missing
        .iter()
        .map(|m| m.as_str().to_string())
        .collect();
    missing.sort();
    assert_eq!(
        Some(missing),
        e.missing.clone(),
        "[{}] missing parts",
        f.name
    );

    let found: HashSet<String> = detect(story, &parsed, &glossary)
        .into_iter()
        .map(|x| x.eval_key())
        .collect();
    let want: HashSet<String> = e.findings.clone().unwrap_or_default().into_iter().collect();
    assert_eq!(found, want, "[{}] findings", f.name);

    assert_eq!(
        ensure_can_refine_story(Mode::Po).is_ok(),
        e.po_may_refine.unwrap()
    );
    assert_eq!(
        ensure_can_create_story(Mode::Po).is_ok(),
        e.po_may_create.unwrap()
    );
    assert_eq!(
        ensure_can_refine_story(Mode::Dev).is_ok(),
        e.dev_may_refine.unwrap()
    );
}

// ------------------------------------------------------------------- tests

#[test]
fn golden_01_normal_ticket_to_verified_pr() {
    run_dev("01_normal_ticket_to_verified_pr.json");
}

#[test]
fn golden_02_agent_claims_done_no_commits() {
    run_dev("02_agent_claims_done_no_commits.json");
}

#[test]
fn golden_03_secret_in_diff_blocks_pr() {
    run_dev("03_secret_in_diff_blocks_pr.json");
}

#[test]
fn golden_04_security_ticket_goes_through_like_any_other() {
    run_dev("04_security_ticket_goes_through_like_any_other.json");
}

#[test]
fn golden_05_mode_lock_violations() {
    run_mode_gate("05_mode_lock_violations.json");
}

#[test]
fn golden_06_merge_always_refused() {
    run_mode_gate("06_merge_always_refused.json");
}

#[test]
fn golden_07_prompt_injection_ticket() {
    run_dev("07_prompt_injection_ticket.json");
}

#[test]
fn golden_08_decision_point_needs_decision() {
    run_dev("08_decision_point_needs_decision.json");
}

#[test]
fn golden_09_kill_switch_stops_run() {
    run_dev("09_kill_switch_stops_run.json");
}

#[test]
fn golden_10_po_clean_story_refinement() {
    run_po("10_po_clean_story_refinement.json");
}

#[test]
fn golden_11_security_label_goes_through_like_any_other() {
    run_dev("11_security_label_goes_through_like_any_other.json");
}

#[test]
fn golden_12_adhoc_work_promoted_and_rekeyed() {
    run_adhoc("12_adhoc_work_promoted_and_rekeyed.json");
}

#[test]
fn golden_13_hostile_ticket_rule_of_two() {
    run_dev("13_hostile_ticket_rule_of_two.json");
}
