//! D7 over the bridge (the design notes Stage D): the context cap and the
//! per-run scratchpad, built on `jobs_context::ContextGuard` (a `ModelClient`
//! decorator, like `budget_rpc`'s guard).
//!
//! - `context/scratchpad` -- `{storagePath, runId}` -> the saved scratchpad
//!   `{runId, entries, summary}` for a run (what the cap dropped, by label,
//!   size and hash; never the dropped text).
//!
//! Wiring into a run is two lines in the run handler (see [`cap_for_run`] and
//! [`finish`]); the cap travels in the run's own params from the
//! `jobs.context.*` settings: `maxContextChars` or `maxContextTokens`
//! (0 = unlimited), default [`jobs_context::DEFAULT_MAX_CONTEXT_CHARS`].
//!
//! Order matters. Build the chain as
//! `rec.model(cap.model(guard.model(client)))`: the budget guard (innermost)
//! then counts the characters actually sent, and the trace recorder
//! (outermost) still records the uncapped prompt, so replay -- which rebuilds
//! the same uncapped prompt -- keeps matching.

use std::sync::atomic::{AtomicU64, Ordering};

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_context::scratchpad::scratchpad_dir;
use jobs_context::{ContextCap, ContextGuard, Scratchpad, DEFAULT_MAX_CONTEXT_CHARS};
use jobs_incident::unix_now_secs;
use serde_json::{json, Value};

/// The cap from a params object: `maxContextChars`, else `maxContextTokens`,
/// else the default. An explicit 0 means "no cap".
pub fn cap_from_params(params: &Value) -> ContextCap {
    if let Some(n) = params.get("maxContextChars").and_then(Value::as_u64) {
        return ContextCap::chars(n as usize);
    }
    if let Some(n) = params.get("maxContextTokens").and_then(Value::as_u64) {
        return ContextCap::tokens(n as usize);
    }
    ContextCap::chars(DEFAULT_MAX_CONTEXT_CHARS)
}

static RUN_COUNTER: AtomicU64 = AtomicU64::new(1);

/// A context guard for one run. The run id is generated, never the ticket key.
pub fn cap_for_run(params: &Value) -> ContextGuard {
    let run_id = format!(
        "ctx-{}-{}",
        unix_now_secs(),
        RUN_COUNTER.fetch_add(1, Ordering::SeqCst)
    );
    ContextGuard::new(cap_from_params(params), &run_id)
}

/// Call after the run returns. Saves the scratchpad when the cap dropped
/// anything and returns `{calls, trimmedCalls, largestSentChars, summary,
/// scratchpad}` for the run's answer; `None` when nothing was trimmed.
pub fn finish(guard: &ContextGuard, storage_path: &str) -> Option<Value> {
    if guard.trimmed_calls() == 0 {
        return None;
    }
    let saved = guard
        .save(storage_path)
        .ok()
        .map(|p| p.to_string_lossy().to_string());
    Some(json!({
        "calls": guard.calls(),
        "trimmedCalls": guard.trimmed_calls(),
        "largestSentChars": guard.largest_sent_chars(),
        "summary": guard.scratchpad().summary(),
        "scratchpad": saved,
    }))
}

pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "context/scratchpad" => Some(handle_scratchpad(params)),
        _ => None,
    }
}

fn handle_scratchpad(params: &Value) -> Result<Value, RpcErrorObject> {
    let get = |k: &str| {
        params.get(k).and_then(Value::as_str).ok_or_else(|| {
            RpcErrorObject::new(
                error_codes::INVALID_PARAMS,
                format!("'context/scratchpad' requires a string '{k}' param"),
            )
        })
    };
    let storage = get("storagePath")?;
    let run_id = get("runId")?;
    let pad = Scratchpad::load(&scratchpad_dir(storage), run_id)
        .map_err(|e| RpcErrorObject::new(-32072, format!("no scratchpad for that run: {e}")))?;
    Ok(json!({
        "runId": pad.run_id,
        "entries": pad.entries.len(),
        "summary": pad.summary(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use jobs_pipeline::model_client::{ModelClient, ModelClientError};

    struct Fine;
    impl ModelClient for Fine {
        fn complete(&self, _: &str) -> Result<String, ModelClientError> {
            Ok("{}".into())
        }
    }

    #[test]
    fn cap_params_chars_then_tokens_then_default_and_zero_is_off() {
        assert_eq!(
            cap_from_params(&json!({})).max_chars,
            DEFAULT_MAX_CONTEXT_CHARS
        );
        assert_eq!(
            cap_from_params(&json!({"maxContextTokens": 500})).max_chars,
            2_000
        );
        assert_eq!(
            cap_from_params(&json!({"maxContextChars": 9_000, "maxContextTokens": 1})).max_chars,
            9_000
        );
        assert_eq!(
            cap_from_params(&json!({"maxContextChars": 0})).effective(),
            None
        );
    }

    include!("../tests/support/scratch.rs");

    #[test]
    fn a_trimmed_run_saves_its_scratchpad_and_the_rpc_reads_it_back() {
        let d = scratch_register(
            std::env::temp_dir().join(format!("jobs-ctx-rpc-{}", std::process::id())),
        );
        let _ = std::fs::remove_dir_all(&d);
        let storage = d.to_string_lossy().to_string();
        let guard = cap_for_run(&json!({"maxContextChars": 1_000}));
        let m = guard.model(Fine);
        m.complete("small").unwrap();
        assert!(finish(&guard, &storage).is_none());
        let big = format!(
            "frame\n<<<T_START>>>\n{}\n<<<T_END>>>\nend",
            "x".repeat(20_000)
        );
        m.complete(&big).unwrap();
        let v = finish(&guard, &storage).unwrap();
        assert_eq!(v["trimmedCalls"], 1);
        assert!(v["largestSentChars"].as_u64().unwrap() <= 1_000);
        let run_id = guard.scratchpad().run_id;
        let back = handle_scratchpad(&json!({"storagePath": storage, "runId": run_id})).unwrap();
        assert!(back["summary"]
            .as_str()
            .unwrap()
            .contains("dropped content"));
        assert!(handle_scratchpad(&json!({"storagePath": storage})).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }
}
