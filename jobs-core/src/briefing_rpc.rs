//! Wires `briefing/*` (milestone B4, the design notes) onto
//! `jobs_bridge::Bridge::serve_with`'s `extra` seam, the same composition
//! pattern `record_rpc.rs` and `decision_rpc.rs` use. Unlike those two,
//! this module keeps no state between calls: `briefing/build` opens a
//! fresh `jobs_record::RecordStore` and `jobs_decision::PendingStore` at
//! the given `storagePath` on every call -- the same directory
//! `record/init` and `decision/init` already open their own files in
//! (`record.jsonl` and `decision-pending.json` respectively), so nothing
//! here needs those modules' own running state, and a briefing always
//! reflects whatever is on disk at the moment it is asked for. A briefing
//! is requested once per VS Code open, so re-reading two small files on
//! each call costs nothing worth caching for.
//!
//! `jobs_record::briefing::build_briefing` does all the actual work --
//! entirely pure, zero model calls (B4's own breakpoint). This module's
//! only job is opening the two stores read-only, reading the
//! caller-supplied window (`sinceMs`/`nowMs`/`sidecarDownMs` -- see
//! `jobs_record::briefing`'s doc comment for why those two are supplied
//! rather than derived), and shaping the JSON response.

use std::path::PathBuf;

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_decision::PendingStore;
use jobs_record::briefing::{build_briefing, Briefing, NotRecordedReason};
use jobs_record::RecordStore;
use serde_json::{json, Value};

/// Reserved server-error range (JSON-RPC 2.0 spec: -32000 to -32099),
/// disjoint from record_rpc's -3201x and decision_rpc's -3202x codes.
const BRIEFING_STORE_ERROR: i64 = -32030;

fn invalid_params(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}

fn store_error(err: impl std::fmt::Display) -> RpcErrorObject {
    RpcErrorObject::new(BRIEFING_STORE_ERROR, err.to_string())
}

/// Build the `extra` closure for `Bridge::serve_with`. Stateless (see the
/// module doc), so unlike `record_rpc::dispatch`/`decision_rpc::dispatch`
/// this one closes over nothing -- still returned as `impl FnMut` so it
/// composes identically at the one call site (`serve.rs`).
pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "briefing/build" => Some(handle_build(params)),
        _ => None,
    }
}

fn handle_build(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage_path = params
        .get("storagePath")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("'briefing/build' requires a string 'storagePath' param"))?;
    let since_ms = params
        .get("sinceMs")
        .and_then(Value::as_u64)
        .ok_or_else(|| invalid_params("'briefing/build' requires a numeric 'sinceMs' param"))?;
    let now_ms = params
        .get("nowMs")
        .and_then(Value::as_u64)
        .ok_or_else(|| invalid_params("'briefing/build' requires a numeric 'nowMs' param"))?;
    let sidecar_down_ms = params
        .get("sidecarDownMs")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let idle_threshold_secs = params
        .get("idleThresholdSecs")
        .and_then(Value::as_u64)
        .unwrap_or(15 * 60);

    let dir = PathBuf::from(storage_path);
    let record = RecordStore::open(dir.join("record.jsonl")).map_err(store_error)?;
    let pending = PendingStore::open(dir.join("decision-pending.json")).map_err(store_error)?;

    let briefing = build_briefing(
        record.all(),
        since_ms,
        now_ms,
        sidecar_down_ms,
        pending.list().len() as u64,
        idle_threshold_secs,
    );
    Ok(briefing_to_json(&briefing))
}

fn briefing_to_json(b: &Briefing) -> Value {
    json!({
        "sinceMs": b.since_ms,
        "nowMs": b.now_ms,
        "leftOff": b.left_off.as_ref().map(|lo| json!({
            "project": lo.project,
            "file": lo.file,
            "branch": lo.branch,
            "at": lo.at,
        })),
        "projectTime": b.project_time.iter().map(|p| json!({
            "project": p.project,
            "ms": p.ms,
        })).collect::<Vec<_>>(),
        "notRecorded": b.not_recorded.iter().map(|g| json!({
            "reason": match g.reason {
                NotRecordedReason::Paused => "paused",
                NotRecordedReason::SidecarDown => "sidecar_down",
            },
            "ms": g.ms,
        })).collect::<Vec<_>>(),
        "openThreads": b.open_threads.iter().map(|t| json!({
            "project": t.project,
            "lastAt": t.last_at,
            "idleMs": t.idle_ms,
        })).collect::<Vec<_>>(),
        "pendingCount": b.pending_count,
        "eventCount": b.event_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    include!("../tests/support/scratch.rs");

    fn temp_dir(name: &str) -> PathBuf {
        scratch_register(std::env::temp_dir().join(format!(
            "jobs-briefing-rpc-test-{}-{name}",
            std::process::id()
        )))
    }

    #[test]
    fn missing_storage_path_is_a_clear_error() {
        let err = handle_build(&json!({ "sinceMs": 0, "nowMs": 1 })).unwrap_err();
        assert_eq!(err.code, error_codes::INVALID_PARAMS);
    }

    #[test]
    fn missing_since_ms_is_a_clear_error() {
        let dir = temp_dir("missing-since");
        let err =
            handle_build(&json!({ "storagePath": dir.to_string_lossy(), "nowMs": 1 })).unwrap_err();
        assert_eq!(err.code, error_codes::INVALID_PARAMS);
    }

    #[test]
    fn missing_now_ms_is_a_clear_error() {
        let dir = temp_dir("missing-now");
        let err = handle_build(&json!({ "storagePath": dir.to_string_lossy(), "sinceMs": 0 }))
            .unwrap_err();
        assert_eq!(err.code, error_codes::INVALID_PARAMS);
    }

    #[test]
    fn a_never_initialized_directory_produces_the_honest_empty_briefing() {
        let dir = temp_dir("fresh");
        let result = handle_build(&json!({
            "storagePath": dir.to_string_lossy(),
            "sinceMs": 0,
            "nowMs": 1_000,
        }))
        .unwrap();
        assert_eq!(result["leftOff"], Value::Null);
        assert_eq!(result["eventCount"], json!(0));
        assert_eq!(result["pendingCount"], json!(0));
        assert!(result["projectTime"].as_array().unwrap().is_empty());
        assert!(result["notRecorded"].as_array().unwrap().is_empty());
        assert!(result["openThreads"].as_array().unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_events_already_on_disk_and_reports_pending_count() {
        let dir = temp_dir("seeded");
        {
            let mut record = RecordStore::open(dir.join("record.jsonl")).unwrap();
            record
                .append(jobs_record::Event::new(
                    jobs_record::Source::File,
                    jobs_record::EventKind::FileSave,
                    "/repo/orders-api/src/export.ts",
                    500,
                ))
                .unwrap();
        }
        {
            let mut pending = PendingStore::open(dir.join("decision-pending.json")).unwrap();
            pending
                .insert(jobs_decision::PendingItem {
                    id: "d1".to_string(),
                    ticket_id: "T-1".to_string(),
                    kind: "decision".to_string(),
                    payload: json!({}),
                    raised_at: 500,
                })
                .unwrap();
        }

        let result = handle_build(&json!({
            "storagePath": dir.to_string_lossy(),
            "sinceMs": 0,
            "nowMs": 1_000,
        }))
        .unwrap();

        assert_eq!(result["leftOff"]["project"], json!("orders-api"));
        assert_eq!(result["leftOff"]["at"], json!(500));
        assert_eq!(result["pendingCount"], json!(1));
        assert_eq!(result["eventCount"], json!(1));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sidecar_down_ms_and_idle_threshold_are_forwarded() {
        let dir = temp_dir("sidecar-down");
        {
            let mut record = RecordStore::open(dir.join("record.jsonl")).unwrap();
            record
                .append(jobs_record::Event::new(
                    jobs_record::Source::File,
                    jobs_record::EventKind::FileSave,
                    "/repo/docs/README.md",
                    0,
                ))
                .unwrap();
        }
        let result = handle_build(&json!({
            "storagePath": dir.to_string_lossy(),
            "sinceMs": 0,
            "nowMs": 1_000,
            "sidecarDownMs": 5_000,
        }))
        .unwrap();
        let not_recorded = result["notRecorded"].as_array().unwrap();
        assert_eq!(not_recorded.len(), 1);
        assert_eq!(not_recorded[0]["reason"], json!("sidecar_down"));
        assert_eq!(not_recorded[0]["ms"], json!(5_000));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn dispatch_ignores_methods_outside_the_briefing_namespace() {
        let mut d = dispatch();
        assert!(d("record/init", &json!({})).is_none());
        assert!(d("decision/list", &json!({})).is_none());
        assert!(d("ping", &json!({})).is_none());
    }
}
