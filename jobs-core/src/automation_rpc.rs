//! E7 (the design notes Stage E): the one sidecar method the automation
//! building blocks need. Scheduling, catch-up, approval and the run log all
//! live in the extension (`extension/src/automations/`); the sidecar's part is
//! the sanitized breakage report, so an automation failure reaches the maintainers in
//! the same fixed format as every other failure.
//!
//! - `automation/incident` -- `{storagePath, kind, stage}` with `kind` and
//!   `stage` closed enums, so no free text (no recipe name, no ticket key, no
//!   tool output) can ride into the report. Returns `{incidentReport: <path>}`.

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_core::control::incident_reports_dir;
use jobs_core::incident_classify::{now_unix_secs, platform_slug, write_report};
use jobs_incident::report::{Attempt, IncidentReportInput, IncidentStep};
use jobs_incident::sanitize::KnownValues;
use jobs_incident::{EnvironmentFacts, SystemComponent};
use serde_json::{json, Value};

/// Same reserved server-error code the other incident writer uses.
const INCIDENT_WRITE_ERROR: i64 = -32040;

const KINDS: &[(&str, &str, &str)] = &[
    (
        "action_failed",
        "automation_action_failed",
        "an automation's behaviour failed or reported that it did not complete",
    ),
    (
        "output_failed",
        "automation_output_failed",
        "an automation ran but could not deliver its output",
    ),
    (
        "approval_error",
        "automation_approval_error",
        "the approval popup for an automation's write could not be shown; nothing was written",
    ),
    (
        "guard_error",
        "automation_guard_error",
        "a guard (kill switch or budget) could not be read; the automation did not run",
    ),
    (
        "recipe_unreadable",
        "automation_recipe_unreadable",
        "the automation recipes file could not be read; the last good recipes stay in use",
    ),
];

const STAGES: &[&str] = &["trigger", "guard", "approval", "action", "output"];

fn invalid_params(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}

pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "automation/incident" => Some(handle_incident(params)),
        _ => None,
    }
}

fn handle_incident(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = params
        .get("storagePath")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            invalid_params("'automation/incident' requires a string 'storagePath' param")
        })?;
    let kind = params
        .get("kind")
        .and_then(Value::as_str)
        .and_then(|k| KINDS.iter().find(|(name, _, _)| *name == k))
        .ok_or_else(|| {
            invalid_params(
                "'kind' must be action_failed, output_failed, approval_error, guard_error or recipe_unreadable",
            )
        })?;
    let stage = params
        .get("stage")
        .and_then(Value::as_str)
        .and_then(|s| STAGES.iter().find(|name| **name == s))
        .ok_or_else(|| {
            invalid_params("'stage' must be trigger, guard, approval, action or output")
        })?;

    let platform = platform_slug();
    let input = IncidentReportInput {
        timestamp_unix_secs: now_unix_secs(),
        system: SystemComponent::Other("automation".to_string()),
        mode: None,
        stage: (*stage).to_string(),
        jobs_version: env!("CARGO_PKG_VERSION").to_string(),
        platform: platform.clone(),
        error_kind: kind.1.to_string(),
        error_chain: vec![kind.2.to_string()],
        attempt: Attempt::default(),
        steps: vec![IncidentStep::new(*stage, kind.2)],
        environment: EnvironmentFacts::new(platform),
        known: KnownValues::default(),
    };
    let path = write_report(&incident_reports_dir(storage), &input)
        .map_err(|e| RpcErrorObject::new(INCIDENT_WRITE_ERROR, e.to_string()))?;
    Ok(json!({ "incidentReport": path.to_string_lossy() }))
}

#[cfg(test)]
mod tests {
    use super::*;

    include!("../tests/support/scratch.rs");

    fn dir(name: &str) -> std::path::PathBuf {
        scratch_register(
            std::env::temp_dir().join(format!("jobs-automation-rpc-{}-{name}", std::process::id())),
        )
    }

    #[test]
    fn every_kind_and_stage_writes_a_report_that_names_them() {
        let d = dir("kinds");
        for (kind, error_kind, _) in KINDS {
            let result = handle_incident(
                &json!({"storagePath": d.to_string_lossy(), "kind": kind, "stage": "action"}),
            )
            .unwrap();
            let p = result["incidentReport"].as_str().unwrap();
            let text = std::fs::read_to_string(p).unwrap();
            assert!(text.contains(error_kind), "{error_kind} missing");
            assert!(text.contains("automation"));
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn free_text_kind_or_stage_is_rejected() {
        assert!(handle_incident(
            &json!({"storagePath": "x", "kind": "Jane Doe", "stage": "action"})
        )
        .is_err());
        assert!(handle_incident(
            &json!({"storagePath": "x", "kind": "action_failed", "stage": "ACME-1"})
        )
        .is_err());
        assert!(handle_incident(&json!({"kind": "action_failed", "stage": "action"})).is_err());
    }

    /// Leak test: a recipe name or ticket key sent as extra params never reaches disk.
    #[test]
    fn planted_company_values_in_extra_params_never_reach_the_report() {
        let d = dir("leak");
        let planted = ["ACME-4521", "Jane Doe", "acmecorp/payments-service"];
        let result = handle_incident(&json!({
            "storagePath": d.to_string_lossy(), "kind": "action_failed", "stage": "action",
            "recipeId": planted[0], "name": planted[1], "repo": planted[2]
        }))
        .unwrap();
        let bytes = std::fs::read(result["incidentReport"].as_str().unwrap()).unwrap();
        for value in planted {
            assert!(
                !bytes.windows(value.len()).any(|w| w == value.as_bytes()),
                "{value} leaked"
            );
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn dispatch_ignores_other_namespaces() {
        let mut d = dispatch();
        assert!(d("incident/report", &json!({})).is_none());
    }
}
