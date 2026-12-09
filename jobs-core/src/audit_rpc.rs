//! D2 over the bridge (the design notes Stage D): the audit export.
//!
//! - `audit/export` -- `{storagePath, month: "YYYY-MM", outDir?, known?}` ->
//!   `{markdown, json, totals, ...}`. `known` is the optional `{repos, orgs,
//!   persons, branches}` set the sanitizer should redact as whole units.
//!   Writes `audit-<month>.md` and `.json` (default `<storage>/audit/`);
//!   everything in them has been through jobs-incident's `Redactor`.

use std::path::Path;

use jobs_audit::{export_month, write_export};
use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_incident::sanitize::KnownValues;
use serde_json::{json, Value};

const AUDIT_ERROR: i64 = -32060;

fn invalid_params(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}

fn strings(v: &Value, key: &str) -> Vec<String> {
    v.get(key)
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn known_from(params: &Value) -> KnownValues {
    let k = params.get("known").cloned().unwrap_or(Value::Null);
    KnownValues {
        repos: strings(&k, "repos"),
        orgs: strings(&k, "orgs"),
        persons: strings(&k, "persons"),
        branches: strings(&k, "branches"),
        hosts: strings(&k, "hosts"),
    }
}

pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "audit/export" => Some(handle_export(params)),
        _ => None,
    }
}

fn handle_export(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = params
        .get("storagePath")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("'audit/export' requires a string 'storagePath' param"))?;
    let month = params
        .get("month")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("'audit/export' requires a 'month' param like 2026-09"))?;
    let out_dir = params.get("outDir").and_then(Value::as_str);
    let storage = Path::new(storage);
    let summary = export_month(storage, month, known_from(params))
        .map_err(|e| RpcErrorObject::new(AUDIT_ERROR, e.to_string()))?;
    let (md, js) = write_export(storage, month, out_dir.map(Path::new), known_from(params))
        .map_err(|e| RpcErrorObject::new(AUDIT_ERROR, e.to_string()))?;
    let t = &summary.totals;
    Ok(json!({
        "markdown": md.to_string_lossy(),
        "json": js.to_string_lossy(),
        "totals": summary.json["totals"],
        "prs": t.prs,
        "decisions": t.decisions + t.approvals,
        "modelRequests": t.model_requests,
        "traces": t.traces,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use jobs_audit::{SpendLog, SpendRow};

    include!("../tests/support/scratch.rs");

    fn dir(name: &str) -> std::path::PathBuf {
        let d = scratch_register(
            std::env::temp_dir().join(format!("jobs-audit-rpc-{}-{name}", std::process::id())),
        );
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn export_writes_both_files_and_reports_totals() {
        let d = dir("ok");
        let log = SpendLog::for_storage(&d);
        log.append(&SpendRow::run(1_788_220_800 + 10, "r")).unwrap();
        log.append(&SpendRow::call(1_788_220_800 + 11, "r", 4, 6, true))
            .unwrap();
        let v = handle_export(&json!({"storagePath": d.to_string_lossy(), "month": "2026-09"}))
            .unwrap();
        assert_eq!(v["modelRequests"], 1);
        assert!(Path::new(v["markdown"].as_str().unwrap()).is_file());
        assert!(Path::new(v["json"].as_str().unwrap()).is_file());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn bad_month_and_missing_params_are_errors() {
        let d = dir("bad");
        assert!(
            handle_export(&json!({"storagePath": d.to_string_lossy(), "month": "nope"})).is_err()
        );
        assert!(handle_export(&json!({"month": "2026-09"})).is_err());
        assert!(handle_export(&json!({"storagePath": "x"})).is_err());
        let mut disp = dispatch();
        assert!(disp("trace/list", &json!({})).is_none());
    }
}
