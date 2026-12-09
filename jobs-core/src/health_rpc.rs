//! D6 over the bridge (the design notes Stage D): the health report.
//!
//! - `health/report` -- `{storagePath, repos?: [paths], known?, now?}` ->
//!   `{path, markdown, status, summaryLine, ok, sections, findings, curate}`.
//!   Writes `<storage>/health/health-<date>.md`: six fixed sections, sanitized
//!   by jobs-incident's `Redactor`.
//! - `health/audit` -- the same checks without writing a file: `{ok,
//!   summaryLine, findings}`. This is what the setup wizard's Verify step
//!   reads, so a failing audit shows up next to the connection proofs.

use std::path::{Path, PathBuf};

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_health::{audit, audit_ok, build, collect, run_at, Finding};
use jobs_incident::sanitize::KnownValues;
use jobs_incident::unix_now_secs;
use serde_json::{json, Value};

const HEALTH_ERROR: i64 = -32071;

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

fn storage_param<'a>(params: &'a Value, method: &str) -> Result<&'a str, RpcErrorObject> {
    params
        .get("storagePath")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            RpcErrorObject::new(
                error_codes::INVALID_PARAMS,
                format!("'{method}' requires a string 'storagePath' param"),
            )
        })
}

fn findings_json(findings: &[Finding]) -> Value {
    Value::Array(
        findings
            .iter()
            .map(|f| {
                json!({
                    "id": f.id,
                    "severity": f.severity.as_str(),
                    "label": f.label,
                    "detail": f.detail,
                })
            })
            .collect(),
    )
}

fn now_of(params: &Value) -> u64 {
    params
        .get("now")
        .and_then(Value::as_u64)
        .unwrap_or_else(unix_now_secs)
}

fn repos_of(params: &Value) -> Vec<PathBuf> {
    strings(params, "repos")
        .into_iter()
        .map(PathBuf::from)
        .collect()
}

pub fn handle_report(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = storage_param(params, "health/report")?;
    let (report, path) = run_at(
        Path::new(storage),
        &repos_of(params),
        known_from(params),
        now_of(params),
    )
    .map_err(|e| {
        RpcErrorObject::new(
            HEALTH_ERROR,
            format!("could not write the health report: {e}"),
        )
    })?;
    Ok(json!({
        "path": path.to_string_lossy(),
        "markdown": report.markdown,
        "status": report.status.as_str(),
        "summaryLine": report.summary_line,
        "ok": report.ok(),
        "sections": report.sections,
        "findings": findings_json(&report.findings),
        "curate": report.curate,
    }))
}

pub fn handle_audit(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = storage_param(params, "health/audit")?;
    let inputs = collect(Path::new(storage), now_of(params), &repos_of(params));
    let findings = audit(&inputs);
    let report = build(&inputs, known_from(params));
    Ok(json!({
        "ok": audit_ok(&findings),
        "summaryLine": report.summary_line,
        "findings": findings_json(&findings),
    }))
}

pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "health/report" => Some(handle_report(params)),
        "health/audit" => Some(handle_audit(params)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    include!("../tests/support/scratch.rs");

    fn dir(name: &str) -> PathBuf {
        let d = scratch_register(
            std::env::temp_dir().join(format!("jobs-health-rpc-{}-{name}", std::process::id())),
        );
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn report_writes_a_file_with_six_sections_and_audit_writes_nothing() {
        let d = dir("report");
        let p = json!({"storagePath": d.to_string_lossy(), "now": 1_790_683_200u64});
        let a = handle_audit(&p).unwrap();
        assert!(a["ok"].as_bool().unwrap());
        assert!(!d.join("health").exists());
        let v = handle_report(&p).unwrap();
        assert_eq!(v["sections"], 6);
        assert!(Path::new(v["path"].as_str().unwrap()).is_file());
        assert!(v["findings"].as_array().unwrap().len() >= 5);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn missing_params_are_errors() {
        assert!(handle_report(&json!({})).is_err());
        assert!(handle_audit(&json!({})).is_err());
        let mut disp = dispatch();
        assert!(disp("audit/export", &json!({})).is_none());
    }
}
