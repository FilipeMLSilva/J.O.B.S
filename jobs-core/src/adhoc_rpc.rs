//! `adhoc/*` (the design notes milestone C11): ad-hoc work promoted into the
//! ticket pipeline. Same shape as `live_rpc.rs`: the decisions stay in Rust
//! (mode gate, kill switch, `DevPipeline::run_from_branch`, the re-key plan),
//! and everything that touches git, GitHub or VS Code is asked of the TS
//! extension over the bridge, so this process still never touches the network.
//!
//! Methods (all take `storagePath`, where the mode is read and the ad-hoc
//! ledger lives):
//! - `adhoc/promote { branch, title }`: Dev mode only. Raises the A7 popup's
//!   three-way question (link a ticket / create it in Jira / continue as
//!   `TASK-0000`) and persists it, so the answer goes through `decision/answer`
//!   and the ordinary ledger.
//! - `adhoc/branchName { key, title }`: the one place branch names are made.
//! - `adhoc/run { key, repo, branch, base, title }`: enters the Dev pipeline
//!   mid-flight (see `DevPipeline::run_from_branch`). Asks the shell for
//!   `adhoc/git/*` and `adhoc/pr/*`.
//! - `adhoc/rekeyPlan { oldKey, newKey, branch, title, currentPrTitle? }`: the
//!   new branch name and PR title. The extension runs the `git`/`gh` commands.
//! - `adhoc/rekeyRecord { oldKey, newKey, oldBranch, newBranch, prUrl? }`:
//!   writes the re-key to the ad-hoc ledger (`adhoc-ledger.jsonl`).
//! - `adhoc/unfinished {}`: runs still under `TASK-0000` that have not been
//!   re-keyed. This is what the inbox (C1) reads to flag them.
//!
//! Dev mode never writes to Jira from here: there is no Jira call in this file.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use jobs_bridge::{error_codes, Outbound, RpcErrorObject};
use jobs_core::control::{incident_reports_dir, KillSwitch, STOPPED_REFUSAL};
use jobs_core::incident_classify::{known_for_repo, write_dev_report_with_known};
use jobs_core::live_ports::{RemoteBranchGit, RemoteLink, RemotePullRequests};
use jobs_core::pipeline_run::outcome_to_json;
use jobs_decision::{Ledger, LedgerRow};
use jobs_guard::{Gate, Mode, Tool};
use jobs_pipeline::dev::{
    build_promotion_decision, is_placeholder_key, is_real_key, merge_blocker,
    plan_rekey_with_pattern, pr_title, render_branch, AdHocInput, DevPipeline, PipelineOutcome,
};
use serde_json::{json, Value};

use crate::decision_rpc::{persist_decision, SharedState};
use crate::mode_rpc::persisted_mode;

const LEDGER_FILE: &str = "adhoc-ledger.jsonl";
const KIND_RUN: &str = "adhoc_run";
const KIND_REKEY: &str = "adhoc_rekey";
const LEDGER_ERROR: i64 = -32030;

/// Build the `extra` closure for `Bridge::serve_with_outbound`.
pub fn dispatch(
    state: SharedState,
    kill_switch: KillSwitch,
) -> impl FnMut(&str, &Value, &mut dyn Outbound) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params, out| match method {
        "adhoc/promote" => Some(handle_promote(&state, params, &kill_switch)),
        "adhoc/branchName" => Some(handle_branch_name(params)),
        "adhoc/run" => Some(handle_run(params, &kill_switch, out)),
        "adhoc/rekeyPlan" => Some(handle_rekey_plan(params)),
        "adhoc/rekeyRecord" => Some(handle_rekey_record(params)),
        "adhoc/unfinished" => Some(handle_unfinished(params)),
        _ => None,
    }
}

fn invalid_params(message: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, message)
}

fn required<'a>(params: &'a Value, method: &str, key: &str) -> Result<&'a str, RpcErrorObject> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| invalid_params(format!("'{method}' requires a string '{key}'")))
}

fn refused(mode: Mode, reason: impl Into<String>) -> Value {
    json!({
        "status": "refused",
        "mode": mode.as_str(),
        "outcome": { "status": "refused", "reason": reason.into() },
        "incidentReport": Value::Null,
    })
}

/// The Dev-mode and kill-switch checks every state-changing `adhoc/*` call
/// starts with; `Some` is the refusal to hand back.
fn refusal_for(mode: Mode, kill_switch: &KillSwitch) -> Option<Value> {
    // BranchCreate is a Dev-only tool, so this is the mode lock's own answer.
    if let Err(refusal) = Gate::check(mode, Tool::BranchCreate) {
        return Some(refused(mode, refusal.to_string()));
    }
    if kill_switch.is_stopped() {
        return Some(refused(mode, STOPPED_REFUSAL));
    }
    None
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn open_ledger(storage_path: &str) -> Result<Ledger, RpcErrorObject> {
    let path: PathBuf = Path::new(storage_path).join(LEDGER_FILE);
    Ledger::open(path).map_err(|e| RpcErrorObject::new(LEDGER_ERROR, e.to_string()))
}

fn append_row(
    storage_path: &str,
    kind: &str,
    ticket_id: &str,
    features: BTreeMap<String, String>,
    choice: &str,
    outcome: &str,
) -> Result<(), RpcErrorObject> {
    let mut ledger = open_ledger(storage_path)?;
    let at = now_ms();
    ledger
        .append(LedgerRow {
            id: format!("{kind}:{ticket_id}:{at}"),
            ticket_id: ticket_id.to_string(),
            kind: kind.to_string(),
            features,
            options: Vec::new(),
            choice: choice.to_string(),
            why: None,
            outcome: Some(outcome.to_string()),
            decided_by: None,
            at,
        })
        .map_err(|e| RpcErrorObject::new(LEDGER_ERROR, e.to_string()))
}

fn handle_promote(
    state: &SharedState,
    params: &Value,
    kill_switch: &KillSwitch,
) -> Result<Value, RpcErrorObject> {
    let branch = required(params, "adhoc/promote", "branch")?;
    let title = required(params, "adhoc/promote", "title")?;
    let storage_path = required(params, "adhoc/promote", "storagePath")?;
    let mode = persisted_mode(storage_path);
    if let Some(answer) = refusal_for(mode, kill_switch) {
        return Ok(answer);
    }
    let decision = build_promotion_decision(branch, title);
    let payload = persist_decision(state, &decision)?;
    Ok(json!({
        "status": "awaiting_decision",
        "mode": mode.as_str(),
        "decision": payload,
    }))
}

/// `jobs.git.branchPattern` as an optional `pattern` param; empty or absent is the default, a bad one is refused.
fn optional_pattern(params: &Value) -> Result<String, RpcErrorObject> {
    let pattern = params
        .get("pattern")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .unwrap_or(jobs_pipeline::dev::DEFAULT_BRANCH_PATTERN)
        .to_string();
    match jobs_pipeline::dev::branch_pattern_problem(&pattern) {
        Some(problem) => Err(invalid_params(problem)),
        None => Ok(pattern),
    }
}

fn handle_branch_name(params: &Value) -> Result<Value, RpcErrorObject> {
    let key = required(params, "adhoc/branchName", "key")?;
    let title = required(params, "adhoc/branchName", "title")?;
    if !jobs_pipeline::dev::adhoc::is_valid_key(key) {
        return Err(invalid_params(format!("'{key}' is not a ticket key")));
    }
    let pattern = optional_pattern(params)?;
    Ok(json!({ "branch": render_branch(&pattern, key, title), "prTitle": pr_title(key, title) }))
}

fn handle_run(
    params: &Value,
    kill_switch: &KillSwitch,
    out: &mut dyn Outbound,
) -> Result<Value, RpcErrorObject> {
    let m = "adhoc/run";
    let input = AdHocInput {
        key: required(params, m, "key")?.to_string(),
        repo: required(params, m, "repo")?.to_string(),
        branch: required(params, m, "branch")?.to_string(),
        base: required(params, m, "base")?.to_string(),
        title: required(params, m, "title")?.to_string(),
    };
    let storage_path = required(params, m, "storagePath")?;

    let mode = persisted_mode(storage_path);
    if let Some(answer) = refusal_for(mode, kill_switch) {
        return Ok(answer);
    }

    let registered = kill_switch.register();
    let guard = crate::budget_rpc::guard_for_run(params, storage_path, registered.token());
    let cap = crate::context_rpc::cap_for_run(params);
    let rec = jobs_trace::Recorder::new(registered.token());
    let trace_id = crate::trace_rpc::new_trace_id("adhoc");
    let started_cancelled = registered.token().is_cancelled();
    let link = RemoteLink::new(out);
    // The ticket source, model and coding agent are never reached from an
    // ad-hoc run (`run_from_branch` skips those stages); these refuse loudly
    // instead of reaching out if that ever changes. They are still wrapped
    // (budget guard on the model, recorder on every port), so a call that
    // slipped through would be counted and show in the trace.
    let pipeline = DevPipeline::new(
        rec.ticket_source(adhoc_unused::NoTickets),
        rec.model(cap.model(guard.model(adhoc_unused::NoModel))),
        rec.agent(adhoc_unused::NoAgent),
        rec.git(RemoteBranchGit(&link)),
    );
    let remote_prs = RemotePullRequests(&link);
    let prs = rec.pull_requests(&remote_prs);
    let run = pipeline.run_from_branch(&input, &prs, registered.token());
    drop(registered);
    let budget_stop = crate::budget_rpc::finish(&guard, storage_path);
    let cap_note = crate::context_rpc::finish(&cap, storage_path);
    let trace_path = crate::trace_rpc::seal_and_save(
        &rec,
        storage_path,
        &trace_id,
        &input.key,
        pipeline.max_poll_attempts(),
        started_cancelled,
        "adhoc",
        format!("{:?}", run.outcome),
        crate::trace_rpc::step_lines(&run.steps),
        Some(jobs_trace::trace::AdhocMeta {
            key: input.key.clone(),
            repo: input.repo.clone(),
            branch: input.branch.clone(),
            base: input.base.clone(),
            title: input.title.clone(),
        }),
    );

    let incident_report = write_dev_report_with_known(
        &incident_reports_dir(storage_path),
        &run.steps,
        &run.outcome,
        Some(mode),
        known_for_repo(&input.repo),
    )
    .and_then(|result| result.ok());

    let unfinished = is_placeholder_key(&input.key) && run.outcome.is_verified();
    if let PipelineOutcome::Verified { pr_url, branch, .. } = &run.outcome {
        let mut features = BTreeMap::new();
        features.insert("branch".to_string(), branch.clone());
        features.insert("pr_url".to_string(), pr_url.clone());
        features.insert("repo".to_string(), input.repo.clone());
        features.insert("title".to_string(), input.title.clone());
        append_row(
            storage_path,
            KIND_RUN,
            &input.key,
            features,
            if unfinished { "placeholder" } else { "keyed" },
            "verified",
        )?;
    }

    Ok(json!({
        "status": "resolved",
        "mode": mode.as_str(),
        "key": input.key,
        "outcome": outcome_to_json(&run.outcome),
        "unfinished": unfinished,
        "mergeBlocker": merge_blocker(&input.key),
        "prTitle": pr_title(&input.key, &input.title),
        "incidentReport": incident_report.map(|p| p.to_string_lossy().to_string()),
        "budgetStop": budget_stop.unwrap_or(Value::Null),
        "contextCap": cap_note.unwrap_or(Value::Null),
        "tracePath": trace_path.map_or(Value::Null, Value::String),
    }))
}

fn handle_rekey_plan(params: &Value) -> Result<Value, RpcErrorObject> {
    let m = "adhoc/rekeyPlan";
    let storage_path = required(params, m, "storagePath")?;
    let old_key = required(params, m, "oldKey")?;
    let new_key = required(params, m, "newKey")?;
    let branch = required(params, m, "branch")?;
    let title = required(params, m, "title")?;
    let current = params
        .get("currentPrTitle")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty());
    let mode = persisted_mode(storage_path);
    if let Err(refusal) = Gate::check(mode, Tool::BranchCreate) {
        return Ok(refused(mode, refusal.to_string()));
    }
    let pattern = optional_pattern(params)?;
    match plan_rekey_with_pattern(&pattern, old_key, new_key, branch, title, current) {
        Ok(plan) => Ok(json!({
            "status": "planned",
            "oldKey": plan.old_key,
            "newKey": plan.new_key,
            "oldBranch": plan.old_branch,
            "newBranch": plan.new_branch,
            "newPrTitle": plan.new_pr_title,
        })),
        Err(reason) => Ok(refused(mode, reason)),
    }
}

fn handle_rekey_record(params: &Value) -> Result<Value, RpcErrorObject> {
    let m = "adhoc/rekeyRecord";
    let storage_path = required(params, m, "storagePath")?;
    let old_key = required(params, m, "oldKey")?;
    let new_key = required(params, m, "newKey")?;
    if !is_placeholder_key(old_key) || !is_real_key(new_key) {
        return Err(invalid_params(
            "a re-key goes from the placeholder to a real ticket key",
        ));
    }
    let mut features = BTreeMap::new();
    features.insert("old_key".to_string(), old_key.to_string());
    features.insert(
        "old_branch".to_string(),
        required(params, m, "oldBranch")?.to_string(),
    );
    features.insert(
        "new_branch".to_string(),
        required(params, m, "newBranch")?.to_string(),
    );
    if let Some(url) = params.get("prUrl").and_then(Value::as_str) {
        features.insert("pr_url".to_string(), url.to_string());
    }
    append_row(
        storage_path,
        KIND_REKEY,
        new_key,
        features,
        "rekeyed",
        "done",
    )?;
    Ok(json!({ "ok": true }))
}

/// Runs still under the placeholder: every `adhoc_run` row keyed `TASK-0000`
/// whose branch has not been the `old_branch` of a later `adhoc_rekey` row.
fn unfinished_runs(rows: &[LedgerRow]) -> Vec<&LedgerRow> {
    let rekeyed: HashSet<&str> = rows
        .iter()
        .filter(|r| r.kind == KIND_REKEY)
        .filter_map(|r| r.features.get("old_branch").map(String::as_str))
        .collect();
    let mut seen = HashSet::new();
    let mut out: Vec<&LedgerRow> = Vec::new();
    for row in rows.iter().rev() {
        if row.kind != KIND_RUN || !is_placeholder_key(&row.ticket_id) {
            continue;
        }
        let Some(branch) = row.features.get("branch") else {
            continue;
        };
        if rekeyed.contains(branch.as_str()) || !seen.insert(branch.as_str()) {
            continue;
        }
        out.push(row);
    }
    out.reverse();
    out
}

fn handle_unfinished(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage_path = required(params, "adhoc/unfinished", "storagePath")?;
    let ledger = open_ledger(storage_path)?;
    let items: Vec<Value> = unfinished_runs(ledger.all())
        .into_iter()
        .map(|r| {
            json!({
                "key": r.ticket_id,
                "branch": r.features.get("branch"),
                "prUrl": r.features.get("pr_url"),
                "repo": r.features.get("repo"),
                "at": r.at,
                "reason": merge_blocker(&r.ticket_id),
            })
        })
        .collect();
    Ok(json!({ "unfinished": items }))
}

/// Stand-ins for the three `DevPipeline` dependencies an ad-hoc run never
/// uses. Each fails the call rather than reaching anywhere.
mod adhoc_unused {
    use jobs_pipeline::dev::{
        AgentHandle, AgentStatus, CodingAgent, CodingAgentError, Plan, Ticket, TicketSource,
        TicketSourceError,
    };
    use jobs_pipeline::model_client::{ModelClient, ModelClientError};

    pub struct NoTickets;
    impl TicketSource for NoTickets {
        fn fetch(&self, _id: &str) -> Result<Ticket, TicketSourceError> {
            Err(TicketSourceError(
                "an ad-hoc run never fetches a ticket".into(),
            ))
        }
    }

    pub struct NoModel;
    impl ModelClient for NoModel {
        fn complete(&self, _prompt: &str) -> Result<String, ModelClientError> {
            Err(ModelClientError(
                "an ad-hoc run never calls the model".into(),
            ))
        }
    }

    pub struct NoAgent;
    impl CodingAgent for NoAgent {
        fn assign(&self, _t: &Ticket, _p: &Plan) -> Result<AgentHandle, CodingAgentError> {
            Err(CodingAgentError(
                "an ad-hoc run never assigns the coding agent".into(),
            ))
        }
        fn poll(&self, _h: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
            Err(CodingAgentError(
                "an ad-hoc run never polls the coding agent".into(),
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decision_rpc::new_state;
    use jobs_bridge::BridgeError;
    use jobs_core::live_ports::testing::FakeOutbound;

    include!("../tests/support/scratch.rs");

    fn temp_dir(name: &str) -> PathBuf {
        let dir = scratch_register(
            std::env::temp_dir().join(format!("jobs-adhoc-rpc-test-{}-{name}", std::process::id())),
        );
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn init_state(dir: &Path) -> SharedState {
        let state = new_state();
        let mut d = crate::decision_rpc::dispatch_with_state(state.clone(), KillSwitch::new());
        d(
            "decision/init",
            &json!({"storagePath": dir.to_string_lossy()}),
        )
        .unwrap()
        .unwrap();
        state
    }

    fn run_params(dir: &Path, key: &str) -> Value {
        json!({
            "key": key, "repo": "o/r", "branch": format!("jobs/{}-add-limiter", key.to_lowercase()),
            "base": "main", "title": "Add limiter", "storagePath": dir.to_string_lossy(),
        })
    }

    fn shell(
        log: std::rc::Rc<std::cell::RefCell<Vec<String>>>,
    ) -> impl FnMut(&str, &Value) -> Result<Value, BridgeError> {
        move |method, params| {
            log.borrow_mut().push(method.to_string());
            match method {
                "adhoc/git/branchExists" => Ok(json!({"exists": true})),
                "adhoc/git/commits" => Ok(json!({"commits": ["a1 add limiter"]})),
                "adhoc/git/diffFiles" => Ok(json!({"files": ["src/limit.rs"]})),
                "adhoc/git/diffContent" => Ok(json!({"content": "+fn limit() {}"})),
                "adhoc/pr/existing" => Ok(json!({"url": null})),
                "adhoc/pr/open" => Ok(
                    json!({"url": format!("https://example.invalid/pr/1?t={}", params["title"])}),
                ),
                other => panic!("an ad-hoc run must not reach '{other}'"),
            }
        }
    }

    #[test]
    fn promote_raises_the_three_way_decision_and_persists_it() {
        let dir = temp_dir("promote");
        let state = init_state(&dir);
        let result = handle_promote(
            &state,
            &json!({"branch": "jobs/task-0000-x", "title": "Add limiter", "storagePath": dir.to_string_lossy()}),
            &KillSwitch::new(),
        )
        .unwrap();
        assert_eq!(result["status"], "awaiting_decision");
        assert_eq!(result["decision"]["kind"], "ad_hoc_promotion");
        assert_eq!(result["decision"]["options"].as_array().unwrap().len(), 3);
        let mut d = crate::decision_rpc::dispatch_with_state(state, KillSwitch::new());
        let pending = d("decision/list", &json!({})).unwrap().unwrap();
        assert_eq!(pending["pending"].as_array().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn answering_the_promotion_decision_goes_through_decision_answer_and_the_ledger() {
        let dir = temp_dir("promote-answer");
        let state = init_state(&dir);
        let promoted = handle_promote(
            &state,
            &json!({"branch": "jobs/task-0000-x", "title": "Add limiter", "storagePath": dir.to_string_lossy()}),
            &KillSwitch::new(),
        )
        .unwrap();
        let id = promoted["decision"]["id"].as_str().unwrap().to_string();
        let mut d = crate::decision_rpc::dispatch_with_state(state, KillSwitch::new());
        let answered = d(
            "decision/answer",
            &json!({"id": id, "answer": {"kind": "chosen", "option": 3, "why": null}}),
        )
        .unwrap()
        .unwrap();
        assert!(answered["outcome"]["reason"]
            .as_str()
            .unwrap()
            .contains("promotion answered: J.O.B.S creates a new ticket in Jira"));
        let pending = d("decision/list", &json!({})).unwrap().unwrap();
        assert!(pending["pending"].as_array().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn promote_and_run_are_refused_in_po_mode_and_when_stopped() {
        let dir = temp_dir("refused");
        let state = init_state(&dir);
        std::fs::write(dir.join("mode.json"), r#"{"mode":"po"}"#).unwrap();
        let p = json!({"branch": "b", "title": "t", "storagePath": dir.to_string_lossy()});
        let r = handle_promote(&state, &p, &KillSwitch::new()).unwrap();
        assert_eq!(r["status"], "refused");
        let mut out = FakeOutbound::new(|m, _| panic!("no call expected, got {m}"));
        let r = handle_run(&run_params(&dir, "ABC-1"), &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(r["status"], "refused");
        assert!(out.calls.is_empty());

        std::fs::write(dir.join("mode.json"), r#"{"mode":"dev"}"#).unwrap();
        let switch = KillSwitch::new();
        switch.stop_all();
        let r = handle_run(&run_params(&dir, "ABC-1"), &switch, &mut out).unwrap();
        assert_eq!(r["status"], "refused");
        assert!(out.calls.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_adhoc_run_writes_one_trace_matching_its_calls_and_never_trips_the_budget() {
        let dir = temp_dir("trace");
        let log = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let mut out = FakeOutbound::new(shell(log.clone()));
        let mut p = run_params(&dir, "TASK-0000");
        // A model-request limit of 1 is armed, yet the model is unreachable
        // from an ad-hoc run, so the budget cannot stop it.
        p["maxModelRequestsPerRun"] = json!(1);
        let r = handle_run(&p, &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(r["budgetStop"], Value::Null);
        assert_eq!(r["contextCap"], Value::Null);
        let store = jobs_trace::TraceStore::for_storage(&dir.to_string_lossy());
        let ids = store.list();
        assert_eq!(ids.len(), 1);
        let trace = store.load(&ids[0]).unwrap();
        assert_eq!(trace.events.len(), log.borrow().len());
        assert_eq!(trace.events.last().unwrap().port, "pr.open");
        assert_eq!(trace.result.kind, "adhoc");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_placeholder_run_opens_a_flagged_pr_and_is_listed_as_unfinished() {
        let dir = temp_dir("placeholder");
        let log = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let mut out = FakeOutbound::new(shell(log.clone()));
        let r = handle_run(&run_params(&dir, "TASK-0000"), &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(r["outcome"]["status"], "verified");
        assert_eq!(r["unfinished"], true);
        assert!(r["mergeBlocker"].as_str().unwrap().contains("re-key"));
        assert_eq!(r["prTitle"], "[TASK-0000] - Add limiter");
        // Order: diff files for the plan, the commit pre-check, the verify reads, then the PR.
        assert_eq!(
            *log.borrow(),
            [
                "adhoc/git/diffFiles",
                "adhoc/git/branchExists",
                "adhoc/git/commits",
                "adhoc/git/branchExists",
                "adhoc/git/commits",
                "adhoc/git/diffFiles",
                "adhoc/git/diffContent",
                "adhoc/pr/existing",
                "adhoc/pr/open",
            ]
        );
        let listed = handle_unfinished(&json!({"storagePath": dir.to_string_lossy()})).unwrap();
        assert_eq!(listed["unfinished"].as_array().unwrap().len(), 1);
        assert_eq!(listed["unfinished"][0]["key"], "TASK-0000");

        // Re-keying clears it from the list.
        handle_rekey_record(&json!({
            "storagePath": dir.to_string_lossy(), "oldKey": "TASK-0000", "newKey": "ABC-9",
            "oldBranch": "jobs/task-0000-add-limiter", "newBranch": "jobs/abc-9-add-limiter",
        }))
        .unwrap();
        let listed = handle_unfinished(&json!({"storagePath": dir.to_string_lossy()})).unwrap();
        assert!(listed["unfinished"].as_array().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_keyed_run_is_not_unfinished_and_writes_nothing_to_the_tracker() {
        let dir = temp_dir("keyed");
        let log = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let mut out = FakeOutbound::new(shell(log.clone()));
        let r = handle_run(&run_params(&dir, "ABC-5"), &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(r["unfinished"], false);
        assert!(r["mergeBlocker"].is_null());
        assert!(
            log.borrow()
                .iter()
                .all(|m| !m.contains("jira") && !m.contains("ticket")),
            "{:?}",
            log.borrow()
        );
        let listed = handle_unfinished(&json!({"storagePath": dir.to_string_lossy()})).unwrap();
        assert!(listed["unfinished"].as_array().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rekey_plan_and_branch_name_answer_from_one_place() {
        let dir = temp_dir("rekey");
        let plan = handle_rekey_plan(&json!({
            "storagePath": dir.to_string_lossy(), "oldKey": "TASK-0000", "newKey": "ABC-123",
            "branch": "jobs/task-0000-add-limiter", "title": "Add limiter",
            "currentPrTitle": "[TASK-0000] Add limiter",
        }))
        .unwrap();
        assert_eq!(plan["status"], "planned");
        assert_eq!(plan["newBranch"], "jobs/abc-123-add-limiter");
        assert_eq!(plan["newPrTitle"], "[ABC-123] Add limiter");
        let upper = handle_rekey_plan(&json!({
            "storagePath": dir.to_string_lossy(), "oldKey": "TASK-0000", "newKey": "ABC-123",
            "branch": "feature/TASK-0000-add-limiter", "title": "Add limiter",
            "pattern": "feature/{TICKET}-{slug}",
        }))
        .unwrap();
        assert_eq!(upper["newBranch"], "feature/ABC-123-add-limiter");
        let bad = handle_rekey_plan(&json!({
            "storagePath": dir.to_string_lossy(), "oldKey": "ABC-1", "newKey": "ABC-2",
            "branch": "b", "title": "t",
        }))
        .unwrap();
        assert_eq!(bad["status"], "refused");
        let name =
            handle_branch_name(&json!({"key": "TASK-0000", "title": "Add limiter"})).unwrap();
        assert_eq!(name["branch"], "feature/TASK-0000-add-limiter");
        // jobs.git.branchPattern is applied by the one renderer; a pattern that cannot name a branch is refused.
        let custom = handle_branch_name(
            &json!({"key": "ABC-7", "title": "Fix it now", "pattern": "users/{ticket}/{slug}"}),
        )
        .unwrap();
        assert_eq!(custom["branch"], "users/abc-7/fix-it-now");
        assert!(
            handle_branch_name(&json!({"key": "ABC-7", "title": "t", "pattern": "no-ticket"}))
                .is_err()
        );
        assert!(handle_branch_name(&json!({"key": "nope", "title": "t"})).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rekey_record_refuses_anything_but_placeholder_to_real() {
        let dir = temp_dir("rekey-record");
        let bad = handle_rekey_record(&json!({
            "storagePath": dir.to_string_lossy(), "oldKey": "ABC-1", "newKey": "ABC-2",
            "oldBranch": "a", "newBranch": "b",
        }));
        assert!(bad.is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
