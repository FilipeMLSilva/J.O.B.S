//! D5 over the bridge (the design notes Stage D): the budget for model
//! requests, enforced by `jobs_audit::BudgetGuard` (a `ModelClient` decorator
//! that trips the run's `CancelToken` on breach) and shown by `budget/status`.
//!
//! - `budget/status` -- `{storagePath, maxModelRequestsPerRun?,
//!   maxModelRequestsPerDay?, now?}` -> today's counted usage next to the
//!   limits. Spend is counted units only (requests, characters); `cost` is
//!   always "unavailable" because `vscode.lm` reports no dollar figure.
//!
//! - `budget/record` -- `{storagePath, inChars?, outChars?, ok?, runId?, now?}`
//!   -> appends one model-request entry (a `call` row, the same shape the
//!   guarded runs write) to `spend.jsonl` and answers today's request count.
//!   The `@jobs` chat calls it after each model request it sends.
//!
//! Wiring into a run (see [`guard_for_run`] and [`finish`]) is a few lines in
//! the run handler; the limits travel in the run's own params, from the
//! `jobs.budget.*` settings.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

use jobs_audit::{
    day_usage, write_breach_report, BreachScope, BudgetGuard, BudgetLimits, SpendLog, SpendRow,
    DEFAULT_MAX_REQUESTS_PER_DAY, DEFAULT_MAX_REQUESTS_PER_RUN,
};
use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_core::control::incident_reports_dir;
use jobs_incident::unix_now_secs;
use jobs_pipeline::CancelToken;
use serde_json::{json, Value};

/// Limits from a params object. A missing or non-numeric key takes the
/// default; an explicit 0 means "no limit".
pub fn limits_from_params(params: &Value) -> BudgetLimits {
    let pick = |key: &str, default: u64| params.get(key).and_then(Value::as_u64).unwrap_or(default);
    BudgetLimits {
        max_requests_per_run: pick("maxModelRequestsPerRun", DEFAULT_MAX_REQUESTS_PER_RUN),
        max_requests_per_day: pick("maxModelRequestsPerDay", DEFAULT_MAX_REQUESTS_PER_DAY),
    }
}

static RUN_COUNTER: AtomicU64 = AtomicU64::new(1);

/// A budget guard for one run, logging to `<storage>/spend.jsonl`. The run id
/// is generated (never the ticket key), so the spend log holds no company data.
pub fn guard_for_run(params: &Value, storage_path: &str, cancel: &CancelToken) -> BudgetGuard {
    let run_id = format!(
        "run-{}-{}",
        unix_now_secs(),
        RUN_COUNTER.fetch_add(1, Ordering::SeqCst)
    );
    BudgetGuard::new(
        limits_from_params(params),
        SpendLog::for_storage(storage_path),
        &run_id,
        cancel,
    )
}

/// Call after the run returns. If the budget stopped it, writes the incident
/// report and returns `{reason, scope, limit, used, incidentReport}` for the
/// run's answer; `None` when the budget did not stop the run.
pub fn finish(guard: &BudgetGuard, storage_path: &str) -> Option<Value> {
    let breach = guard.breach()?;
    let report = write_breach_report(
        &incident_reports_dir(storage_path),
        &breach,
        &format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
        env!("CARGO_PKG_VERSION"),
        unix_now_secs(),
    )
    .ok()
    .map(|p| p.to_string_lossy().to_string());
    Some(json!({
        "reason": breach.reason(),
        "scope": match breach.scope {
            BreachScope::Run => "run",
            BreachScope::Day => "day",
        },
        "limit": breach.limit,
        "used": breach.used,
        "incidentReport": report,
    }))
}

pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "budget/status" => Some(handle_status(params)),
        "budget/record" => Some(handle_record(params)),
        _ => None,
    }
}

fn handle_record(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = params
        .get("storagePath")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            RpcErrorObject::new(
                error_codes::INVALID_PARAMS,
                "'budget/record' requires a string 'storagePath' param",
            )
        })?;
    let now = params
        .get("now")
        .and_then(Value::as_u64)
        .unwrap_or_else(unix_now_secs);
    let num = |key: &str| params.get(key).and_then(Value::as_u64).unwrap_or(0);
    let ok = params.get("ok").and_then(Value::as_bool).unwrap_or(true);
    let run_id = params
        .get("runId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!(
                "chat-{}-{}",
                now,
                RUN_COUNTER.fetch_add(1, Ordering::SeqCst)
            )
        });
    let log = SpendLog::for_storage(Path::new(storage));
    log.append(&SpendRow::call(
        now,
        &run_id,
        num("inChars"),
        num("outChars"),
        ok,
    ))
    .map_err(|e| {
        RpcErrorObject::new(
            -32603, // JSON-RPC internal error
            format!("could not write the spend log: {e}"),
        )
    })?;
    let usage = day_usage(&log, now);
    Ok(
        json!({"recorded": true, "requests": usage.requests, "inputChars": usage.in_chars, "outputChars": usage.out_chars}),
    )
}

fn handle_status(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = params
        .get("storagePath")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            RpcErrorObject::new(
                error_codes::INVALID_PARAMS,
                "'budget/status' requires a string 'storagePath' param",
            )
        })?;
    let now = params
        .get("now")
        .and_then(Value::as_u64)
        .unwrap_or_else(unix_now_secs);
    let limits = limits_from_params(params);
    let log = SpendLog::for_storage(Path::new(storage));
    let usage = day_usage(&log, now);
    let (rows, unreadable) = log.read_all();
    let breaches_today = rows
        .iter()
        .filter(|r| r.kind == "breach" && r.at / 86_400 == usage.day)
        .count();
    Ok(json!({
        "day": usage.day,
        "runs": usage.runs,
        "requests": usage.requests,
        "inputChars": usage.in_chars,
        "outputChars": usage.out_chars,
        "breachesToday": breaches_today,
        "limits": {
            "perRun": limits.max_requests_per_run,
            "perDay": limits.max_requests_per_day,
        },
        "unit": "model requests and characters",
        "cost": "unavailable",
        "unreadableLines": unreadable,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use jobs_pipeline::model_client::{ModelClient, ModelClientError};

    include!("../tests/support/scratch.rs");

    fn dir(name: &str) -> std::path::PathBuf {
        let d = scratch_register(
            std::env::temp_dir().join(format!("jobs-budget-rpc-{}-{name}", std::process::id())),
        );
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    struct Fine;
    impl ModelClient for Fine {
        fn complete(&self, _: &str) -> Result<String, ModelClientError> {
            Ok("x".into())
        }
    }

    #[test]
    fn defaults_apply_and_zero_means_unlimited() {
        let l = limits_from_params(&json!({}));
        assert_eq!(l, BudgetLimits::default());
        let l =
            limits_from_params(&json!({"maxModelRequestsPerRun": 0, "maxModelRequestsPerDay": 7}));
        assert_eq!((l.max_requests_per_run, l.max_requests_per_day), (0, 7));
    }

    #[test]
    fn status_reports_todays_counted_usage_against_the_limits() {
        let d = dir("status");
        let log = SpendLog::for_storage(&d);
        let now = 1_788_224_400;
        log.append(&SpendRow::run(now - 10, "r")).unwrap();
        log.append(&SpendRow::call(now - 9, "r", 12, 30, true))
            .unwrap();
        log.append(&SpendRow::call(now - 86_400, "old", 5, 5, true))
            .unwrap();
        let v = handle_status(&json!({
            "storagePath": d.to_string_lossy(), "now": now, "maxModelRequestsPerDay": 50
        }))
        .unwrap();
        assert_eq!(v["requests"], 1);
        assert_eq!(v["inputChars"], 12);
        assert_eq!(v["outputChars"], 30);
        assert_eq!(v["limits"]["perDay"], 50);
        assert_eq!(v["limits"]["perRun"], DEFAULT_MAX_REQUESTS_PER_RUN);
        assert_eq!(v["cost"], "unavailable");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_breached_guard_writes_an_incident_report_and_describes_the_stop() {
        let d = dir("finish");
        let cancel = CancelToken::new();
        let guard = guard_for_run(
            &json!({"maxModelRequestsPerRun": 1}),
            &d.to_string_lossy(),
            &cancel,
        );
        let m = guard.model(Fine);
        assert!(m.complete("a").is_ok());
        assert!(m.complete("b").is_err());
        assert!(cancel.is_cancelled());
        let v = finish(&guard, &d.to_string_lossy()).expect("stopped by budget");
        assert_eq!(v["scope"], "run");
        assert_eq!(v["limit"], 1);
        let p = v["incidentReport"].as_str().expect("report path");
        assert!(Path::new(p).is_file());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn record_adds_a_request_to_the_day_count_and_a_low_limit_then_shows_reached() {
        let d = dir("record");
        let now = 1_788_224_400;
        let sp = d.to_string_lossy().to_string();
        let mut disp = dispatch();
        let r = disp(
            "budget/record",
            &json!({"storagePath": sp, "now": now, "inChars": 40, "outChars": 9}),
        )
        .expect("handled")
        .unwrap();
        assert_eq!(r["requests"], 1);
        let st = handle_status(&json!({
            "storagePath": sp, "now": now, "maxModelRequestsPerDay": 1
        }))
        .unwrap();
        assert_eq!(st["requests"], 1);
        assert_eq!(st["inputChars"], 40);
        assert_eq!(st["outputChars"], 9);
        // The planted daily limit of 1 is now reached: used >= perDay.
        assert!(st["requests"].as_u64().unwrap() >= st["limits"]["perDay"].as_u64().unwrap());
        assert!(handle_record(&json!({})).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn missing_storage_path_is_rejected_and_other_methods_ignored() {
        assert!(handle_status(&json!({})).is_err());
        let mut d = dispatch();
        assert!(d("control/status", &json!({})).is_none());
    }
}
