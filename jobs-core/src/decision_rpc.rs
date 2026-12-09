//! Wires A7's decision stop onto `jobs_bridge::Bridge::serve_with`'s `extra`
//! seam (the design notes milestone A7), the same composition pattern
//! `record_rpc.rs` uses for `record/*`: one piece of shared state, opened
//! lazily on an `/init` call, reused across every call this connection
//! makes, and returning `None` for anything outside this module's own
//! method namespace so it composes cleanly with `record_rpc`'s dispatch and
//! `pipeline_run`'s in `serve.rs`.
//!
//! Three methods:
//! - `pipeline/runGuarded` — runs the A7 decision-stop demo pipeline
//!   (`jobs_pipeline::dev::sandbox::decision_gate_sandbox_pipeline`, a
//!   coding agent that deterministically always fails, so two attempts
//!   always raise a Decision) through `DecisionGate`. A resolved outcome
//!   comes back in the same shape `pipeline_run::outcome_to_json` produces;
//!   a paused run comes back as `{"status":"awaiting_decision","decision":
//!   {...}}` and the Decision is persisted to the pending store.
//! - `decision/list` — every currently pending decision/approval, read
//!   straight off the persisted store (so it works right after a restart,
//!   before any `pipeline/runGuarded` call in this process).
//! - `decision/answer` — resolves a pending decision: builds a fresh
//!   `DecisionGate`, calls `resume`, appends the answer and outcome to the
//!   per-ticket ledger, and removes the item from the pending store.
//!
//! **Scope note**, mirroring `pipeline_run.rs`'s own: this always drives the
//! sandbox fixture pipeline, not a real ticket. The real MCP/`gh`-backed
//! wiring is Stage B work, same as `pipeline/run`. What this module proves
//! end to end is the mechanism — raise, persist, survive a restart, answer,
//! ledger — which stays identical once the real pipeline is wired in later.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_core::control::{KillSwitch, STOPPED_REFUSAL};
use jobs_core::pipeline_run::outcome_to_json;
use jobs_decision::{
    Ledger, LedgerOption, LedgerRow, PendingItem, PendingStore, DECIDED_BY_HUMAN, DECIDED_BY_MODEL,
    OUTCOME_UNDONE,
};
use jobs_pipeline::dev::decision::{Answer, Decision, DecisionAction};
use jobs_pipeline::dev::sandbox::{decision_gate_sandbox_pipeline, SANDBOX_TICKET_ID};
use jobs_pipeline::dev::{DevStage, GateOutcome, PipelineOutcome};
use jobs_rlcd::{decide_and_log, Config, DecisionRequest, Engine, ReqOption, Verdict};
use serde_json::{json, Value};

/// Reserved server-error range (JSON-RPC 2.0 spec: -32000 to -32099),
/// disjoint from `record_rpc.rs`'s -3201x codes.
const DECISION_STORE_ERROR: i64 = -32020;
const NOT_INITIALIZED: i64 = -32021;
const DECISION_NOT_FOUND: i64 = -32022;

pub(crate) struct DecisionState {
    pending: PendingStore,
    ledger: Ledger,
}

pub(crate) type SharedState = Arc<Mutex<Option<DecisionState>>>;

/// A fresh, not-yet-initialised decision state (opened by `decision/init`).
/// `serve.rs` builds one and shares it between this module's dispatch and
/// `live_rpc`, so a decision raised by a live run is the same one
/// `decision/list` and `decision/answer` see.
pub(crate) fn new_state() -> SharedState {
    Arc::new(Mutex::new(None))
}

fn invalid_params(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}

fn store_error(err: impl std::fmt::Display) -> RpcErrorObject {
    RpcErrorObject::new(DECISION_STORE_ERROR, err.to_string())
}

fn not_initialized() -> RpcErrorObject {
    RpcErrorObject::new(
        NOT_INITIALIZED,
        "decision store not initialized -- call 'decision/init' with a storagePath first",
    )
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Build the `extra` closure for `Bridge::serve_with`. Mirrors
/// `record_rpc::dispatch`'s shape exactly, plus B2's shared [`KillSwitch`]
/// (the same registry `pipeline/run` and `control/*` use), which
/// `pipeline/runGuarded` registers with exactly as `pipeline/run` does.
#[cfg(test)]
pub fn dispatch(
    kill_switch: KillSwitch,
) -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    dispatch_with_state(new_state(), kill_switch)
}

/// [`dispatch`] over a caller-supplied state (see [`new_state`]).
pub(crate) fn dispatch_with_state(
    state: SharedState,
    kill_switch: KillSwitch,
) -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "decision/init" => Some(handle_init(&state, params)),
        "decision/list" => Some(handle_list(&state)),
        "decision/answer" => Some(handle_answer(&state, params)),
        "decision/undoLast" => Some(handle_undo_last(&state)),
        "pipeline/runGuarded" => Some(handle_run_guarded(&state, params, &kill_switch)),
        _ => None,
    }
}

fn handle_init(state: &SharedState, params: &Value) -> Result<Value, RpcErrorObject> {
    let storage_path = params
        .get("storagePath")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("'decision/init' requires a string 'storagePath' param"))?;

    let dir = PathBuf::from(storage_path);
    let pending = PendingStore::open(dir.join("decision-pending.json")).map_err(store_error)?;
    let ledger = Ledger::open(dir.join("decision-ledger.jsonl")).map_err(store_error)?;
    let pending_count = pending.list().len();
    let ledger_count = ledger.len();

    *state.lock().expect("decision state mutex poisoned") = Some(DecisionState { pending, ledger });
    Ok(json!({ "ok": true, "pendingCount": pending_count, "ledgerCount": ledger_count }))
}

fn pending_item_to_json(item: &PendingItem) -> Value {
    json!({
        "id": item.id,
        "ticketId": item.ticket_id,
        "kind": item.kind,
        "payload": item.payload,
        "raisedAt": item.raised_at,
    })
}

fn handle_list(state: &SharedState) -> Result<Value, RpcErrorObject> {
    let guard = state.lock().expect("decision state mutex poisoned");
    let st = guard.as_ref().ok_or_else(not_initialized)?;
    let items: Vec<Value> = st.pending.list().iter().map(pending_item_to_json).collect();
    Ok(json!({ "pending": items }))
}

fn handle_run_guarded(
    state: &SharedState,
    params: &Value,
    kill_switch: &KillSwitch,
) -> Result<Value, RpcErrorObject> {
    let ticket_id = params
        .get("ticket_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .unwrap_or(SANDBOX_TICKET_ID);

    // B2: same contract as `pipeline/run` -- refuse while stopped (without
    // registering anything), otherwise register for the duration of the run
    // so `control/stopAll` can cancel it mid-flight.
    if kill_switch.is_stopped() {
        return Ok(json!({
            "status": "refused",
            "mode": "dev",
            "outcome": { "status": "refused", "reason": STOPPED_REFUSAL },
        }));
    }
    let registered = kill_switch.register();
    let gate = decision_gate_sandbox_pipeline();
    let gated = gate.run_with_cancel(ticket_id, registered.token());
    drop(registered);
    match gated {
        GateOutcome::Resolved(outcome) => Ok(json!({
            "status": "resolved",
            "mode": "dev",
            "outcome": outcome_to_json(&outcome),
        })),
        GateOutcome::AwaitingDecision(decision) => {
            match route_decision(state, &decision, &local_decisions_from_params(params))? {
                Routed::Asked(payload) => Ok(json!({
                    "status": "awaiting_decision",
                    "mode": "dev",
                    "decision": payload,
                })),
                Routed::Auto(auto) => Ok(json!({
                    "status": "auto_decided",
                    "mode": "dev",
                    "decision": serde_json::to_value(&decision).unwrap_or(Value::Null),
                    "autoDecision": auto,
                })),
            }
        }
    }
}

/// Persist a freshly raised `Decision` to the pending store (so it survives
/// a restart and shows up in `decision/list`) and return its JSON payload.
/// Shared by `pipeline/runGuarded` and the live run (`live_rpc.rs`).
pub(crate) fn persist_decision(
    state: &SharedState,
    decision: &Decision,
) -> Result<Value, RpcErrorObject> {
    let mut guard = state.lock().expect("decision state mutex poisoned");
    let st = guard.as_mut().ok_or_else(not_initialized)?;
    persist_locked(st, decision)
}

fn persist_locked(st: &mut DecisionState, decision: &Decision) -> Result<Value, RpcErrorObject> {
    let payload = serde_json::to_value(decision).map_err(|e| store_error(e.to_string()))?;
    st.pending
        .insert(PendingItem {
            id: decision.id.clone(),
            ticket_id: decision.ticket_id.clone(),
            kind: "decision".to_string(),
            payload: payload.clone(),
            raised_at: now_ms(),
        })
        .map_err(store_error)?;
    Ok(payload)
}

/// C9's switches for one run, as the extension sends them (`localDecisions`
/// param: `{enabled, pinned}`). Off unless explicitly on.
#[derive(Debug, Clone, Default)]
pub(crate) struct LocalDecisions {
    pub enabled: bool,
    pub pinned: Vec<String>,
}

pub(crate) fn local_decisions_from_params(params: &Value) -> LocalDecisions {
    let Some(v) = params.get("localDecisions") else {
        return LocalDecisions::default();
    };
    LocalDecisions {
        enabled: v.get("enabled").and_then(Value::as_bool) == Some(true),
        pinned: v
            .get("pinned")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default(),
    }
}

/// What the gate did with a freshly raised decision.
pub(crate) enum Routed {
    /// Asked: persisted to the pending store, this is its payload.
    Asked(Value),
    /// C9 decided alone (already logged `decided_by: model`): the resume
    /// outcome and the model's numbers.
    Auto(Value),
}

fn snake<T: serde::Serialize>(v: &T) -> Option<String> {
    serde_json::to_value(v)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
}

/// The C9 request for a decision: typed `stage`/`attempt` metadata only
/// (never `question`/`context`), options as label + confidence + action.
fn request_for(decision: &Decision, local: &LocalDecisions) -> DecisionRequest {
    let mut features = std::collections::BTreeMap::new();
    if let Some(stage) = &decision.stage {
        features.insert("stage".to_string(), stage.clone());
    }
    if let Some(attempt) = decision.attempt {
        features.insert("attempt".to_string(), attempt.to_string());
    }
    DecisionRequest {
        id: decision.id.clone(),
        ticket_id: decision.ticket_id.clone(),
        kind: snake(&decision.kind).unwrap_or_default(),
        features,
        options: decision
            .options
            .iter()
            .map(|o| ReqOption {
                label: o.label.clone(),
                confidence: Some(o.confidence),
                action: snake(&o.action),
            })
            .collect(),
        enabled: local.enabled,
        pinned: local.pinned.clone(),
        guard_flagged: false,
    }
}

/// The gate hookup (rlcd_rpc.rs header): where a gate is about to raise a
/// popup, ask C9 first. `Act` resumes with the model's option and appends no
/// second ledger row (`decide_and_log` already wrote the `decided_by: model`
/// one); `Ask` is `persist_decision` exactly as before. With `enabled` false
/// this never reads the ledger or trains anything.
pub(crate) fn route_decision(
    state: &SharedState,
    decision: &Decision,
    local: &LocalDecisions,
) -> Result<Routed, RpcErrorObject> {
    let mut guard = state.lock().expect("decision state mutex poisoned");
    let st = guard.as_mut().ok_or_else(not_initialized)?;
    if !local.enabled {
        return persist_locked(st, decision).map(Routed::Asked);
    }
    let engine = Engine::from_ledger(&st.ledger, Config::default());
    let request = request_for(decision, local);
    let (verdict, row_id) = decide_and_log(&engine, &mut st.ledger, &request, now_ms());
    let (
        Verdict::Act {
            option_index,
            probability,
            threshold,
            ..
        },
        Some(row_id),
    ) = (verdict, row_id)
    else {
        return persist_locked(st, decision).map(Routed::Asked);
    };
    // Keep the decision so an undo can put the popup back.
    remember_auto(st, &row_id, decision);
    let answer = Answer::Chosen {
        option: option_index as u8 + 1,
        why: None,
    };
    let outcome_json = outcome_to_json(&resume_outcome(decision, &answer));
    Ok(Routed::Auto(json!({
        "decidedBy": DECIDED_BY_MODEL,
        "outcome": outcome_json,
        "ledgerRowId": row_id,
        "optionIndex": option_index,
        "option": decision.options[option_index].label,
        "probability": probability,
        "threshold": threshold,
    })))
}

/// Resume `decision` with `answer` exactly as a human answer would, minus
/// the ledger write (shared by `decision/answer` and the auto path).
fn resume_outcome(decision: &Decision, answer: &Answer) -> PipelineOutcome {
    // A decision raised by a *live* run (a real ticket id, `live_rpc.rs`)
    // cannot be retried from here: this path has no bridge to the shell, and
    // running the sandbox pipeline under a real ticket id would be wrong. The
    // retry is a fresh `J.O.B.S: Run ticket` (the coding-agent assign is
    // idempotent per ticket, so it will not start a second agent).
    let live_retry = decision.ticket_id != SANDBOX_TICKET_ID
        && matches!(answer, Answer::Chosen { option, .. }
            if usize::from(*option)
                .checked_sub(1)
                .and_then(|i| decision.options.get(i))
                .is_some_and(|o| matches!(o.action, DecisionAction::RetryPipeline)));
    if live_retry {
        return PipelineOutcome::Failed {
            stage: DevStage::Failed,
            reason: "retrying a live ticket is done by running 'J.O.B.S: Run ticket' again"
                .to_string(),
        };
    }
    // `resume` is given the exact persisted `Decision` (never reconstructed
    // by hand), so it dispatches on each option's persisted `action` rather
    // than the answer's bare index -- the B1 fix.
    decision_gate_sandbox_pipeline().resume(decision, answer)
}

const AUTO_FILE: &str = "decision-auto.jsonl";

fn auto_path(st: &DecisionState) -> PathBuf {
    st.ledger
        .path()
        .parent()
        .map(|p| p.join(AUTO_FILE))
        .unwrap_or_else(|| PathBuf::from(AUTO_FILE))
}

/// Append `{row_id, decision}` so an undo can re-raise the popup. Best
/// effort: a failed write only costs the re-raise, never the decision.
fn remember_auto(st: &DecisionState, row_id: &str, decision: &Decision) {
    use std::io::Write;
    let line = json!({ "row_id": row_id, "decision": decision }).to_string();
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(auto_path(st))
    {
        let _ = writeln!(f, "{line}");
    }
}

fn remembered_auto(st: &DecisionState, row_id: &str) -> Option<Decision> {
    let text = std::fs::read_to_string(auto_path(st)).ok()?;
    text.lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .rfind(|v| v["row_id"] == row_id)
        .and_then(|v| serde_json::from_value(v["decision"].clone()).ok())
}

/// `decision/undoLast`: take back the newest automatic decision. Appends an
/// `outcome: "undone"` row (C9 trains on it as a wrong pick; the ledger is
/// append-only so this is a new row, id `undo:<model row id>`, that the
/// engine reads in place of the original) and re-raises the decision as a
/// popup when the run can still use it: nothing else is pending for the
/// ticket and no later answer or decision for it has been recorded.
fn handle_undo_last(state: &SharedState) -> Result<Value, RpcErrorObject> {
    let mut guard = state.lock().expect("decision state mutex poisoned");
    let st = guard.as_mut().ok_or_else(not_initialized)?;
    let rows = st.ledger.all();
    let undone: std::collections::HashSet<&str> = rows
        .iter()
        .filter(|r| r.outcome.as_deref() == Some(OUTCOME_UNDONE))
        .filter_map(|r| r.id.strip_prefix("undo:"))
        .collect();
    let Some((pos, target)) = rows.iter().enumerate().rev().find(|(_, r)| {
        r.decided_by() == DECIDED_BY_MODEL
            && r.outcome.as_deref() != Some(OUTCOME_UNDONE)
            && !undone.contains(r.id.as_str())
    }) else {
        return Ok(json!({
            "undone": false,
            "message": "There is no automatic decision to undo.",
        }));
    };
    let target = target.clone();
    let moved_on = rows[pos + 1..]
        .iter()
        .any(|r| r.ticket_id == target.ticket_id && r.outcome.as_deref() != Some(OUTCOME_UNDONE));
    let already_pending = !st.pending.for_ticket(&target.ticket_id).is_empty();

    let mut undo = target.clone();
    undo.id = format!("undo:{}", target.id);
    undo.outcome = Some(OUTCOME_UNDONE.to_string());
    undo.at = now_ms();
    st.ledger.append(undo).map_err(store_error)?;

    let remembered = remembered_auto(st, &target.id);
    let (payload, why_not) = match (remembered, moved_on, already_pending) {
        (Some(d), false, false) => (Some(persist_locked(st, &d)?), ""),
        (None, ..) => (None, "the decision was not kept"),
        (_, true, _) => (None, "the run has moved on"),
        (_, _, true) => (None, "another decision is already waiting for that ticket"),
    };
    let re_raised = payload.is_some();
    Ok(json!({
        "undone": true,
        "ledgerRowId": target.id,
        "ticketId": target.ticket_id,
        "reRaised": re_raised,
        "decision": payload,
        "message": if re_raised {
            "Undone. The decision is waiting for you again.".to_string()
        } else {
            format!("Undone and counted as a wrong pick; not re-asked because {why_not}.")
        },
    }))
}

/// A claim on one decision while it is being answered: a file next to the pending store, created exclusively, removed when
/// the answer is done. A claim older than [`CLAIM_STALE_SECS`] belongs to a process that died and is taken over.
struct AnswerClaim(PathBuf);

const CLAIM_STALE_SECS: u64 = 120;

impl AnswerClaim {
    fn take(pending_path: &std::path::Path, id: &str) -> Result<Self, String> {
        let mut h: u64 = 0xcbf29ce484222325;
        for b in id.bytes() {
            h = (h ^ u64::from(b)).wrapping_mul(0x100000001b3);
        }
        let path = pending_path
            .parent()
            .unwrap_or_else(|| std::path::Path::new("."))
            .join(format!("decision-claim-{h:016x}.lock"));
        for attempt in 0..2 {
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(_) => return Ok(Self(path)),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    let age = std::fs::metadata(&path)
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|t| t.elapsed().ok())
                        .map_or(0, |d| d.as_secs());
                    if attempt == 0 && age > CLAIM_STALE_SECS {
                        let _ = std::fs::remove_file(&path);
                        continue;
                    }
                    return Err("it is being answered by another J.O.B.S window".to_string());
                }
                // A storage folder that cannot hold a claim must not stop the answer: the single-process path still works.
                Err(_) => return Ok(Self(PathBuf::new())),
            }
        }
        Err("it is being answered by another J.O.B.S window".to_string())
    }
}

impl Drop for AnswerClaim {
    fn drop(&mut self) {
        if !self.0.as_os_str().is_empty() {
            let _ = std::fs::remove_file(&self.0);
        }
    }
}

fn handle_answer(state: &SharedState, params: &Value) -> Result<Value, RpcErrorObject> {
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("'decision/answer' requires a string 'id' param"))?;
    let answer_value = params
        .get("answer")
        .ok_or_else(|| invalid_params("'decision/answer' requires an 'answer' object param"))?;
    let answer: Answer = serde_json::from_value(answer_value.clone())
        .map_err(|e| invalid_params(format!("invalid 'answer': {e}")))?;

    let mut guard = state.lock().expect("decision state mutex poisoned");
    let st = guard.as_mut().ok_or_else(not_initialized)?;

    // Another J.O.B.S process on the same storage (a second window, the headless CLI) may be answering this very
    // decision. Claim it on disk first, then re-read the store: whoever answered before us has removed it by now.
    let _claim = AnswerClaim::take(st.pending.path(), id).map_err(|reason| {
        RpcErrorObject::new(
            DECISION_NOT_FOUND,
            format!("no pending decision '{id}' ({reason})"),
        )
    })?;
    if let Ok(fresh) = PendingStore::open(st.pending.path()) {
        st.pending = fresh;
    }

    let item = st.pending.get(id).cloned().ok_or_else(|| {
        RpcErrorObject::new(DECISION_NOT_FOUND, format!("no pending decision '{id}'"))
    })?;

    let decision: Decision = serde_json::from_value(item.payload.clone()).map_err(|e| {
        store_error(format!(
            "stored decision payload for '{id}' is malformed: {e}"
        ))
    })?;

    let outcome = resume_outcome(&decision, &answer);
    let outcome_json = outcome_to_json(&outcome);
    let outcome_summary = outcome_json["status"]
        .as_str()
        .map(|s| s.to_string())
        .unwrap_or_else(|| "unknown".to_string());

    // Features/options here describe the *decision*, never the ticket's own
    // title/description/body (the design notes "Kinks ironed out" #18: "no
    // raw ticket text") — `question`/`context` are this module's own
    // synthetic stage/reason text (`decision_gate::build_decision`), not
    // anything pulled from a `Ticket`. `kind` is recorded too, now that a
    // Decision carries one, so the ledger says what *kind* of stop this
    // was, not only what its question/context text happened to say.
    let mut features = std::collections::BTreeMap::new();
    features.insert("question".to_string(), decision.question.clone());
    features.insert("context".to_string(), decision.context.clone());
    features.insert(
        "decision_kind".to_string(),
        serde_json::to_value(decision.kind)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_else(|| "unknown".to_string()),
    );
    if let Some(stage) = &decision.stage {
        features.insert("stage".to_string(), stage.clone());
    }
    if let Some(attempt) = decision.attempt {
        features.insert("attempt".to_string(), attempt.to_string());
    }

    let row = LedgerRow {
        id: item.id.clone(),
        ticket_id: item.ticket_id.clone(),
        kind: item.kind.clone(),
        features,
        options: decision
            .options
            .iter()
            .map(|o| LedgerOption {
                label: o.label.clone(),
                confidence: Some(o.confidence),
            })
            .collect(),
        choice: answer.choice_label(),
        why: answer.why().map(str::to_string),
        outcome: Some(outcome_summary),
        decided_by: Some(DECIDED_BY_HUMAN.to_string()),
        at: now_ms(),
    };
    st.ledger.append(row).map_err(store_error)?;
    st.pending.remove(id).map_err(store_error)?;

    Ok(json!({
        "outcome": outcome_json,
        "ledgerRowId": item.id,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> SharedState {
        Arc::new(Mutex::new(None))
    }

    include!("../tests/support/scratch.rs");

    fn temp_dir(name: &str) -> PathBuf {
        scratch_register(std::env::temp_dir().join(format!(
            "jobs-decision-rpc-test-{}-{name}",
            std::process::id()
        )))
    }

    #[test]
    fn init_opens_empty_stores_at_a_fresh_path() {
        let s = state();
        let dir = temp_dir("init");
        let result = handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        assert_eq!(result["ok"], json!(true));
        assert_eq!(result["pendingCount"], json!(0));
        assert_eq!(result["ledgerCount"], json!(0));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_before_init_is_a_clear_error_not_a_panic() {
        let s = state();
        let err = handle_list(&s).unwrap_err();
        assert_eq!(err.code, NOT_INITIALIZED);
    }

    #[test]
    fn run_guarded_before_init_is_a_clear_error_once_it_needs_to_persist_a_decision() {
        // Only the AwaitingDecision branch touches `state` at all — an
        // unknown ticket id fails at Fetch on both attempts (deterministic,
        // same stage both times), so this reaches the "persist the pending
        // decision" step and finds no store, a clear error rather than a
        // panic.
        let s = state();
        let err = handle_run_guarded(
            &s,
            &json!({ "ticket_id": "not-the-sandbox-ticket" }),
            &KillSwitch::new(),
        )
        .unwrap_err();
        assert_eq!(err.code, NOT_INITIALIZED);
    }

    #[test]
    fn run_guarded_on_the_always_failing_fixture_raises_and_persists_a_decision() {
        let s = state();
        let dir = temp_dir("raise");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();

        let result = handle_run_guarded(&s, &json!({}), &KillSwitch::new()).unwrap();
        assert_eq!(result["status"], json!("awaiting_decision"));
        let decision = &result["decision"];
        assert_eq!(decision["options"].as_array().unwrap().len(), 3);

        let listed = handle_list(&s).unwrap();
        assert_eq!(listed["pending"].as_array().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn answering_an_unknown_id_is_a_clear_error() {
        let s = state();
        let dir = temp_dir("unknown");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        let err = handle_answer(
            &s,
            &json!({ "id": "nope", "answer": { "kind": "chosen", "option": 1, "why": null } }),
        )
        .unwrap_err();
        assert_eq!(err.code, DECISION_NOT_FOUND);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn full_round_trip_raise_then_answer_writes_the_ledger_and_clears_pending() {
        let s = state();
        let dir = temp_dir("roundtrip");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();

        let raised = handle_run_guarded(&s, &json!({}), &KillSwitch::new()).unwrap();
        let id = raised["decision"]["id"].as_str().unwrap().to_string();

        let answered = handle_answer(
            &s,
            &json!({ "id": id, "answer": { "kind": "chosen", "option": 3, "why": "let's park it" } }),
        )
        .unwrap();
        assert_eq!(answered["outcome"]["status"], json!("failed"));

        let listed = handle_list(&s).unwrap();
        assert!(listed["pending"].as_array().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dispatch_ignores_methods_outside_this_namespace() {
        let mut d = dispatch(KillSwitch::new());
        assert!(d("record/init", &json!({})).is_none());
        assert!(d("ping", &json!({})).is_none());
    }

    /// A7's M3 breakpoint: "VS Code killed mid-stop, resumes correctly
    /// 3/3." `state` (the `SharedState`, holding the live `PendingStore` +
    /// `Ledger`) stands in for everything that lives only in the sidecar
    /// process's memory; dropping it and building a brand new one from the
    /// same on-disk path is "the sidecar died and a fresh one started" —
    /// nothing here carries anything across but the files at `storagePath`.
    /// Run 3 times with 3 different answers (retry, take-over, park) so it
    /// isn't one example standing in for the breakpoint's "3/3".
    fn kill_and_resume(answer: Value, expected_choice: &str, dir_slug: &str) {
        // `expected_choice` (e.g. "option:2") isn't itself a valid path
        // component on Windows (`:` is reserved), hence the separate slug.
        let dir = temp_dir(&format!("kill-resume-{dir_slug}"));

        // --- before the "kill": raise a decision and let it pause. ---
        let before = state();
        handle_init(&before, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        let raised = handle_run_guarded(&before, &json!({}), &KillSwitch::new()).unwrap();
        assert_eq!(raised["status"], json!("awaiting_decision"));
        let id = raised["decision"]["id"].as_str().unwrap().to_string();

        // --- the "kill": `before` (and everything it held in memory) is
        // dropped here. A brand new SharedState, with nothing carried over
        // but `dir` on disk, plays the restarted sidecar. ---
        drop(before);
        let after = state();
        let reinit = handle_init(&after, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        assert_eq!(
            reinit["pendingCount"],
            json!(1),
            "the pending decision must have survived the restart"
        );

        // The restarted process can list the decision before it's ever
        // answered again — proof the popup can render "Waiting on me" right
        // after a restart, before any new pipeline/runGuarded call.
        let listed = handle_list(&after).unwrap();
        assert_eq!(listed["pending"][0]["id"], json!(id));

        // --- answer it on the restarted state. ---
        let answered = handle_answer(&after, &json!({ "id": id, "answer": answer })).unwrap();
        assert_eq!(answered["outcome"]["status"], json!("failed"));

        // The pending item is gone and the ledger row landed, still using
        // only what `dir` holds.
        assert!(handle_list(&after).unwrap()["pending"]
            .as_array()
            .unwrap()
            .is_empty());
        let guard = after.lock().unwrap();
        let ledger_rows = guard.as_ref().unwrap().ledger.for_ticket(SANDBOX_TICKET_ID);
        assert_eq!(ledger_rows.len(), 1);
        assert_eq!(ledger_rows[0].choice, expected_choice);
        assert_eq!(ledger_rows[0].id, id);
        drop(guard);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn kill_mid_stop_and_resume_1_of_3_take_over_option() {
        kill_and_resume(
            json!({ "kind": "chosen", "option": 2, "why": "I'll take it from here" }),
            "option:2",
            "take-over",
        );
    }

    #[test]
    fn kill_mid_stop_and_resume_2_of_3_park_option() {
        kill_and_resume(
            json!({ "kind": "chosen", "option": 3, "why": null }),
            "option:3",
            "park",
        );
    }

    #[test]
    fn kill_mid_stop_and_resume_3_of_3_other_answer() {
        kill_and_resume(
            json!({ "kind": "other", "text": "rebase onto main first", "why": "found the real cause" }),
            "other",
            "other-answer",
        );
    }

    /// B2 M1 (runGuarded half): while stopped, `pipeline/runGuarded` refuses
    /// rather than running -- and never registers a token or touches the
    /// (here uninitialised) pending store.
    #[test]
    fn run_guarded_refuses_while_the_kill_switch_is_stopped() {
        let switch = KillSwitch::new();
        switch.stop_all();
        let result = handle_run_guarded(&state(), &json!({}), &switch).unwrap();
        assert_eq!(result["status"], json!("refused"));
        assert_eq!(result["outcome"]["reason"], json!(STOPPED_REFUSAL));
        assert_eq!(switch.registered_count(), 0);
    }

    /// A finished run unregisters itself, so a later `stopAll` reports 0
    /// cancelled rather than cancelling a token nothing is checking.
    #[test]
    fn run_guarded_unregisters_when_the_run_finishes() {
        let s = state();
        let dir = temp_dir("unregister");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        let switch = KillSwitch::new();
        handle_run_guarded(&s, &json!({}), &switch).unwrap();
        assert_eq!(switch.registered_count(), 0);
        assert_eq!(switch.stop_all(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Cancellation reaches the gate's pipeline: a token cancelled before
    /// the run makes the gate resolve to `Stopped` (no retry, no Decision
    /// raised) through the very same `run_with_cancel` path the handler
    /// uses with its registered token.
    #[test]
    fn a_cancelled_token_stops_the_guarded_run_without_raising_a_decision() {
        let switch = KillSwitch::new();
        let registered = switch.register();
        switch.stop_all();
        let gate = decision_gate_sandbox_pipeline();
        match gate.run_with_cancel(SANDBOX_TICKET_ID, registered.token()) {
            GateOutcome::Resolved(jobs_pipeline::dev::PipelineOutcome::Stopped { .. }) => {}
            other => panic!("expected Resolved(Stopped), got {other:?}"),
        }
    }

    // ---- M1/M2/M3: decided_by, the C9 gate hookup and undo ----

    /// A fixture ledger of `n` answered breakpoint decisions in which the
    /// person always took option 1 (what the model will learn), under
    /// `decision_kind`.
    fn write_fixture_ledger(dir: &std::path::Path, decision_kind: &str, n: usize) {
        std::fs::create_dir_all(dir).unwrap();
        let mut text = String::new();
        for i in 0..n {
            let stage = ["poll", "fetch", "verify"][i % 3];
            let row = json!({
                "id": format!("fx{i}"),
                "ticket_id": format!("T-{i}"),
                "kind": "decision",
                "features": {"decision_kind": decision_kind, "stage": stage, "attempt": "2"},
                "options": [
                    {"label": "Retry once more", "confidence": 0.71},
                    {"label": "Take over this step yourself", "confidence": 0.18},
                    {"label": "Park the ticket and write it up", "confidence": 0.11},
                ],
                "choice": "option:1",
                "outcome": "failed",
                "at": i,
            });
            text.push_str(&row.to_string());
            text.push('\n');
        }
        std::fs::write(dir.join("decision-ledger.jsonl"), text).unwrap();
    }

    fn on() -> Value {
        json!({ "localDecisions": { "enabled": true } })
    }

    fn run_with(s: &SharedState, params: Value) -> Value {
        handle_run_guarded(s, &params, &KillSwitch::new()).unwrap()
    }

    #[test]
    fn an_answered_decision_records_decided_by_human_and_the_typed_stage_and_attempt() {
        let s = state();
        let dir = temp_dir("typed-features");
        let _ = std::fs::remove_dir_all(&dir);
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        let raised = handle_run_guarded(&s, &json!({}), &KillSwitch::new()).unwrap();
        let id = raised["decision"]["id"].as_str().unwrap().to_string();
        handle_answer(
            &s,
            &json!({ "id": id, "answer": { "kind": "chosen", "option": 3, "why": null } }),
        )
        .unwrap();
        let guard = s.lock().unwrap();
        let row = guard.as_ref().unwrap().ledger.all().last().unwrap().clone();
        assert_eq!(row.decided_by.as_deref(), Some("human"));
        assert!(row.features.get("stage").is_some_and(|v| !v.is_empty()));
        assert_eq!(row.features.get("attempt").map(String::as_str), Some("2"));
        assert!(!row.features.contains_key("decided_by"));
        drop(guard);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn with_local_decisions_off_a_trained_ledger_still_raises_the_popup() {
        let s = state();
        let dir = temp_dir("gate-off");
        write_fixture_ledger(&dir, "breakpoint_failed_twice", 900);
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        for params in [json!({}), json!({ "localDecisions": { "enabled": false } })] {
            let r = run_with(&s, params);
            assert_eq!(r["status"], json!("awaiting_decision"));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn with_local_decisions_on_and_enough_data_a_breakpoint_is_auto_decided_and_logged_by_the_model(
    ) {
        let dir = temp_dir("gate-on");
        write_fixture_ledger(&dir, "breakpoint_failed_twice", 900);
        let s = state();
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        let before = s.lock().unwrap().as_ref().unwrap().ledger.len();
        let r = run_with(&s, on());
        assert_eq!(r["status"], json!("auto_decided"), "{r}");
        assert_eq!(r["autoDecision"]["decidedBy"], json!("model"));
        assert_eq!(r["autoDecision"]["optionIndex"], json!(0));
        // Nothing waits in the popup, and exactly one row was added: the
        // model's, with no second row from the answer path.
        assert!(handle_list(&s).unwrap()["pending"]
            .as_array()
            .unwrap()
            .is_empty());
        let guard = s.lock().unwrap();
        let ledger = &guard.as_ref().unwrap().ledger;
        assert_eq!(ledger.len(), before + 1);
        let row = ledger.all().last().unwrap();
        assert_eq!(row.decided_by.as_deref(), Some("model"));
        assert_eq!(row.choice, "option:1");
        assert!(row.features.contains_key("model_probability"));
        assert!(row.features.contains_key("model_threshold"));
        drop(guard);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_forbidden_kind_still_asks_however_certain_the_ledger_looks() {
        use jobs_pipeline::dev::decision::{DecisionKind, DecisionOption};
        let dir = temp_dir("gate-forbidden");
        write_fixture_ledger(&dir, "secret_in_diff", 900);
        let s = state();
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        let decision = Decision::build(
            "T-9:secret".into(),
            "T-9".into(),
            DecisionKind::SecretInDiff,
            "q".into(),
            "c".into(),
            [
                DecisionOption::new("Retry", 0.71, true, DecisionAction::RetryPipeline),
                DecisionOption::new("Take over", 0.18, false, DecisionAction::TakeOver),
                DecisionOption::new("Park", 0.11, false, DecisionAction::Park),
            ],
        )
        .unwrap()
        .with_run_context("poll", 2);
        let local = local_decisions_from_params(&on());
        assert!(local.enabled);
        assert!(matches!(
            route_decision(&s, &decision, &local).unwrap(),
            Routed::Asked(_)
        ));
        assert_eq!(
            handle_list(&s).unwrap()["pending"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_writes_an_undone_row_that_trains_as_a_wrong_label_and_re_raises_the_popup() {
        let dir = temp_dir("undo");
        write_fixture_ledger(&dir, "breakpoint_failed_twice", 900);
        let s = state();
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        let r = run_with(&s, on());
        assert_eq!(r["status"], json!("auto_decided"), "{r}");
        let model_row = r["autoDecision"]["ledgerRowId"]
            .as_str()
            .unwrap()
            .to_string();

        let undone = handle_undo_last(&s).unwrap();
        assert_eq!(undone["undone"], json!(true));
        assert_eq!(undone["reRaised"], json!(true), "{undone}");
        assert_eq!(
            handle_list(&s).unwrap()["pending"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        {
            let guard = s.lock().unwrap();
            let last = guard.as_ref().unwrap().ledger.all().last().unwrap().clone();
            assert_eq!(last.id, format!("undo:{model_row}"));
            assert_eq!(last.outcome.as_deref(), Some("undone"));
            assert_eq!(last.decided_by(), "model");
        }
        // The undone row is a (wrong) training example; the model's original
        // row never was one. 900 human rows + 1 undone = 901 labels.
        {
            let guard = s.lock().unwrap();
            let engine = Engine::from_ledger(&guard.as_ref().unwrap().ledger, Config::default());
            let status = engine.status();
            let retry = status.iter().find(|k| k.kind == "retry_or_stop").unwrap();
            assert_eq!(retry.labelled, 901);
        }
        // A second undo has nothing left to take back.
        assert_eq!(handle_undo_last(&s).unwrap()["undone"], json!(false));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_with_nothing_automatic_says_so() {
        let s = state();
        let dir = temp_dir("undo-none");
        let _ = std::fs::remove_dir_all(&dir);
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        assert_eq!(handle_undo_last(&s).unwrap()["undone"], json!(false));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
