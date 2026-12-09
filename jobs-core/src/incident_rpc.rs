//! B7's remaining failure paths over the bridge (the design notes B2/B7):
//! the extension observes things the sidecar cannot report about itself — it
//! crashed, it stopped answering heartbeats, the MCP probe failed — and asks
//! a live sidecar to write the sanitized report via `jobs-incident`.
//!
//! - `incident/report` — `{storagePath, kind, stage, downMs?}` with `kind`
//!   and `stage` closed enums (see `incident_classify::SidecarIncidentKind`),
//!   so no free text can ride in. Returns `{incidentReport: <path>}`.
//! - `incident/reportPo` — `{storagePath, rejected: [string]}`: PO mode's
//!   `ProposeResult::rejected`. Writes only when it holds a
//!   `model_client_error`; returns `{incidentReport: <path>|null}`.
//!
//! Writing is fail-closed inside `jobs-incident` itself; an I/O failure
//! here is a write error, never a silent skip.

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_core::control::incident_reports_dir;
use jobs_core::incident_classify::{
    parse_sidecar_stage, write_po_report_if_failed, write_sidecar_report, SidecarIncidentKind,
};
use serde_json::{json, Value};

/// Reserved server-error range, disjoint from the -3201x/-3202x codes the
/// record and decision modules use.
const INCIDENT_WRITE_ERROR: i64 = -32040;

fn invalid_params(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}

pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "incident/report" => Some(handle_report(params)),
        "incident/reportPo" => Some(handle_report_po(params)),
        "incident/recovery" => Some(handle_recovery(params)),
        _ => None,
    }
}

/// The incident methods that are answered while the sidecar waits on an outbound call (a model, gh or git answer): a recovery
/// report, and the crash report the host asks for the moment a restarted sidecar is busy again with the repeated request.
pub fn recovery_only(method: &str, params: &Value) -> Option<Result<Value, RpcErrorObject>> {
    match method {
        "incident/recovery" => Some(handle_recovery(params)),
        "incident/report" => Some(handle_report(params)),
        _ => None,
    }
}

fn storage_path(params: &Value, method: &str) -> Result<String, RpcErrorObject> {
    params
        .get("storagePath")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| invalid_params(format!("'{method}' requires a string 'storagePath' param")))
}

fn handle_report(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = storage_path(params, "incident/report")?;
    let kind = params
        .get("kind")
        .and_then(Value::as_str)
        .and_then(SidecarIncidentKind::parse)
        .ok_or_else(|| {
            invalid_params("'kind' must be sidecar_crash, sidecar_timeout or mcp_unreachable")
        })?;
    let stage = params
        .get("stage")
        .and_then(Value::as_str)
        .and_then(parse_sidecar_stage)
        .ok_or_else(|| invalid_params("'stage' must be exit, heartbeat or probe"))?;
    let down_ms = params.get("downMs").and_then(Value::as_u64);
    let path = write_sidecar_report(&incident_reports_dir(&storage), kind, stage, down_ms)
        .map_err(|e| RpcErrorObject::new(INCIDENT_WRITE_ERROR, e.to_string()))?;
    Ok(json!({ "incidentReport": path.to_string_lossy() }))
}

fn handle_recovery(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = storage_path(params, "incident/recovery")?;
    let event = jobs_core::recovery::RecoveryEvent::parse(params).map_err(invalid_params)?;
    let path = jobs_core::recovery::write_recovery_report(&incident_reports_dir(&storage), &event)
        .map_err(|e| RpcErrorObject::new(INCIDENT_WRITE_ERROR, e.to_string()))?;
    Ok(json!({ "incidentReport": path.to_string_lossy() }))
}

fn handle_report_po(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = storage_path(params, "incident/reportPo")?;
    let rejected: Vec<String> = params
        .get("rejected")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid_params("'incident/reportPo' requires a 'rejected' string array"))?
        .iter()
        .filter_map(|v| v.as_str().map(str::to_string))
        .collect();
    let path = match write_po_report_if_failed(&incident_reports_dir(&storage), &rejected) {
        None => None,
        Some(result) => {
            Some(result.map_err(|e| RpcErrorObject::new(INCIDENT_WRITE_ERROR, e.to_string()))?)
        }
    };
    Ok(json!({ "incidentReport": path.map(|p| p.to_string_lossy().to_string()) }))
}

#[cfg(test)]
mod tests {
    use super::*;

    include!("../tests/support/scratch.rs");

    fn dir(name: &str) -> std::path::PathBuf {
        scratch_register(
            std::env::temp_dir().join(format!("jobs-incident-rpc-{}-{name}", std::process::id())),
        )
    }

    #[test]
    fn report_writes_a_file_and_returns_its_path() {
        let d = dir("report");
        let result = handle_report(&json!({
            "storagePath": d.to_string_lossy(), "kind": "sidecar_timeout",
            "stage": "heartbeat", "downMs": 3000
        }))
        .unwrap();
        let p = result["incidentReport"].as_str().unwrap();
        assert!(std::path::Path::new(p).exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn report_rejects_free_text_kind_and_stage() {
        let bad_kind =
            handle_report(&json!({"storagePath": "x", "kind": "Jane Doe", "stage": "exit"}));
        assert!(bad_kind.is_err());
        let bad_stage =
            handle_report(&json!({"storagePath": "x", "kind": "sidecar_crash", "stage": "ACME-1"}));
        assert!(bad_stage.is_err());
    }

    #[test]
    fn report_po_only_writes_on_a_model_client_error() {
        let d = dir("po");
        let none = handle_report_po(
            &json!({"storagePath": d.to_string_lossy(), "rejected": ["hallucinated_span: x"]}),
        )
        .unwrap();
        assert!(none["incidentReport"].is_null());
        let some = handle_report_po(
            &json!({"storagePath": d.to_string_lossy(), "rejected": ["model_client_error: boom"]}),
        )
        .unwrap();
        assert!(some["incidentReport"].is_string());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn dispatch_ignores_other_namespaces() {
        let mut d = dispatch();
        assert!(d("control/status", &json!({})).is_none());
    }
}
