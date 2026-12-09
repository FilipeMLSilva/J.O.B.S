//! D1 over the bridge (the design notes Stage D): run traces recorded by
//! `jobs-trace` live in `<globalStorage>/traces/`; these methods list them
//! and replay one from its trace alone (no ports, no network, no model).
//!
//! - `trace/list` -- `{storagePath}` -> `{traces: [runId]}`
//! - `trace/replay` -- `{storagePath, runId}` -> `{identical, outcomeMatches,
//!   stepsMatch, redacted, problems: [string]}`. A trace sanitized on disk
//!   replays only while nothing in it was redacted; otherwise `identical` is
//!   false and `problems` says which event was withheld.
//!
//! Recording itself is done by wrapping a run's four ports with one
//! `jobs_trace::Recorder` (see jobs-trace's lib.rs) and saving the result
//! with [`save`].

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_incident::unix_now_secs;
use jobs_pipeline::dev::StepRecord;
use jobs_trace::trace::{hash_text, AdhocMeta};
use jobs_trace::{replay, Recorder, RunResult, Trace, TraceStore};
use serde_json::{json, Value};

/// Reserved server-error range, disjoint from the record/decision/incident codes.
const TRACE_ERROR: i64 = -32050;

fn invalid_params(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}

fn storage(params: &Value, method: &str) -> Result<String, RpcErrorObject> {
    params
        .get("storagePath")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| invalid_params(format!("'{method}' requires a string 'storagePath' param")))
}

/// Persist a finished run's trace (sanitized form only) under `storage_path`.
pub fn save(storage_path: &str, trace: &Trace) -> Result<PathBuf, RpcErrorObject> {
    TraceStore::for_storage(storage_path)
        .save(trace)
        .map_err(|e| RpcErrorObject::new(TRACE_ERROR, e.to_string()))
}

static TRACE_COUNTER: AtomicU64 = AtomicU64::new(1);

/// A generated trace id (never the ticket key, so file names hold no company data).
pub fn new_trace_id(prefix: &str) -> String {
    format!(
        "{prefix}-{}-{}",
        unix_now_secs(),
        TRACE_COUNTER.fetch_add(1, Ordering::SeqCst)
    )
}

/// Seal a recorded run and save it. A trace is evidence, never a gate: a
/// failed save returns `None` and the run's answer is unaffected.
#[allow(clippy::too_many_arguments)]
pub fn seal_and_save(
    rec: &Recorder,
    storage_path: &str,
    run_id: &str,
    ticket_id: &str,
    max_poll_attempts: usize,
    cancelled_at_start: bool,
    kind: &str,
    outcome: String,
    steps: Vec<String>,
    adhoc: Option<AdhocMeta>,
) -> Option<String> {
    seal_and_save_with_notes(
        rec,
        storage_path,
        run_id,
        ticket_id,
        max_poll_attempts,
        cancelled_at_start,
        kind,
        outcome,
        steps,
        adhoc,
        Vec::new(),
    )
}

/// [`seal_and_save`] plus trace notes (how the run started: the ticket lock was reclaimed, for one).
#[allow(clippy::too_many_arguments)]
pub fn seal_and_save_with_notes(
    rec: &Recorder,
    storage_path: &str,
    run_id: &str,
    ticket_id: &str,
    max_poll_attempts: usize,
    cancelled_at_start: bool,
    kind: &str,
    outcome: String,
    steps: Vec<String>,
    adhoc: Option<AdhocMeta>,
    notes: Vec<String>,
) -> Option<String> {
    let result = RunResult {
        kind: kind.to_string(),
        outcome_hash: hash_text(&outcome),
        outcome,
        step_hashes: steps.iter().map(|s| hash_text(s)).collect(),
        steps,
        resume_outcome: None,
        resume_hash: None,
    };
    let mut trace = rec.finish(
        run_id,
        ticket_id,
        max_poll_attempts,
        cancelled_at_start,
        None,
        result,
    );
    trace.adhoc = adhoc;
    trace.notes = notes;
    save(storage_path, &trace)
        .ok()
        .map(|p| p.to_string_lossy().to_string())
}

/// `stage: detail` lines of a run's steps, as jobs-trace records them.
pub fn step_lines(steps: &[StepRecord]) -> Vec<String> {
    steps
        .iter()
        .map(|s| format!("{}: {}", s.stage.as_str(), s.detail))
        .collect()
}

pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "trace/list" => Some(handle_list(params)),
        "trace/replay" => Some(handle_replay(params)),
        _ => None,
    }
}

fn handle_list(params: &Value) -> Result<Value, RpcErrorObject> {
    let s = storage(params, "trace/list")?;
    Ok(json!({ "traces": TraceStore::for_storage(&s).list() }))
}

fn handle_replay(params: &Value) -> Result<Value, RpcErrorObject> {
    let s = storage(params, "trace/replay")?;
    let run_id = params
        .get("runId")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("'trace/replay' requires a string 'runId' param"))?;
    let trace = TraceStore::for_storage(&s)
        .load(run_id)
        .map_err(|e| RpcErrorObject::new(TRACE_ERROR, e.to_string()))?;
    let report = replay(&trace);
    Ok(json!({
        "identical": report.is_identical(),
        "outcomeMatches": report.outcome_matches,
        "stepsMatch": report.steps_match,
        "redacted": trace.redacted_events(),
        "problems": report.problems.iter().map(|p| p.to_string()).collect::<Vec<_>>(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use jobs_trace::record_checks;

    include!("../tests/support/scratch.rs");

    fn dir(name: &str) -> std::path::PathBuf {
        scratch_register(
            std::env::temp_dir().join(format!("jobs-trace-rpc-{}-{name}", std::process::id())),
        )
    }

    #[test]
    fn saved_traces_are_listed_and_replay_identically() {
        let d = dir("roundtrip");
        let trace = record_checks(
            "run-1",
            "label",
            &[(
                "gate".into(),
                "dev/pr_merge".into(),
                "dev/pr_merge:refused".into(),
            )],
        );
        save(&d.to_string_lossy(), &trace).unwrap();
        let p = json!({"storagePath": d.to_string_lossy()});
        assert_eq!(handle_list(&p).unwrap()["traces"], json!(["run-1"]));
        let r =
            handle_replay(&json!({"storagePath": d.to_string_lossy(), "runId": "run-1"})).unwrap();
        assert_eq!(r["identical"], json!(true));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn replay_of_a_missing_trace_is_an_error() {
        let d = dir("missing");
        assert!(
            handle_replay(&json!({"storagePath": d.to_string_lossy(), "runId": "nope"})).is_err()
        );
    }

    #[test]
    fn missing_params_are_rejected() {
        assert!(handle_list(&json!({})).is_err());
        assert!(handle_replay(&json!({"storagePath": "x"})).is_err());
    }

    #[test]
    fn dispatch_ignores_other_namespaces() {
        let mut d = dispatch();
        assert!(d("control/status", &json!({})).is_none());
    }
}
