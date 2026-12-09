//! Wires B2's kill switch onto `jobs_bridge::Bridge::serve_with`'s `extra`
//! seam (the design notes milestone B2). The mechanism itself
//! (`KillSwitch`) lives in the library (`jobs_core::control`) since both
//! this binary module and `pipeline_run.rs` (a library module) need the
//! same registry; this file is only the JSON-RPC framing on top of it.
//!
//! Three methods:
//! - `control/stopAll` — cancels every registered operation and latches the
//!   switch stopped. Returns how many were cancelled.
//! - `control/start` — clears the latch. Nothing runs between a stopAll and
//!   a start (the design notes: "after a stop, nothing runs until the user
//!   starts it again").
//! - `control/status` — `{stopped, runningCount}`, for the status bar and
//!   for a pipeline-starting handler's own refusal message.

use jobs_bridge::RpcErrorObject;
use jobs_core::control::KillSwitch;
use serde_json::{json, Value};

/// Build the `extra` closure for `Bridge::serve_with`. `switch` is shared
/// (cheap `Clone`) with every other RPC module that needs to register or
/// check it — constructed once in `serve.rs` and passed to every dispatcher
/// that needs it, so `pipeline_run.rs`/`decision_rpc.rs`/`po_rpc.rs` all see
/// the same registry.
pub fn dispatch(
    switch: KillSwitch,
) -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, _params| match method {
        "control/stopAll" => Some(handle_stop_all(&switch)),
        "control/start" => Some(handle_start(&switch)),
        "control/status" => Some(handle_status(&switch)),
        _ => None,
    }
}

fn handle_stop_all(switch: &KillSwitch) -> Result<Value, RpcErrorObject> {
    let cancelled = switch.stop_all();
    Ok(json!({ "ok": true, "stopped": true, "cancelledCount": cancelled }))
}

fn handle_start(switch: &KillSwitch) -> Result<Value, RpcErrorObject> {
    switch.start();
    Ok(json!({ "ok": true, "stopped": false }))
}

fn handle_status(switch: &KillSwitch) -> Result<Value, RpcErrorObject> {
    Ok(json!({
        "stopped": switch.is_stopped(),
        "runningCount": switch.registered_count(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispatch_handles_stop_all_start_and_status() {
        let switch = KillSwitch::new();
        let mut d = dispatch(switch.clone());

        let status = d("control/status", &json!({})).unwrap().unwrap();
        assert_eq!(status["stopped"], json!(false));

        let stopped = d("control/stopAll", &json!({})).unwrap().unwrap();
        assert_eq!(stopped["ok"], json!(true));
        assert!(switch.is_stopped());

        let status_after = d("control/status", &json!({})).unwrap().unwrap();
        assert_eq!(status_after["stopped"], json!(true));

        let started = d("control/start", &json!({})).unwrap().unwrap();
        assert_eq!(started["stopped"], json!(false));
        assert!(!switch.is_stopped());
    }

    #[test]
    fn dispatch_ignores_methods_outside_this_namespace() {
        let mut d = dispatch(KillSwitch::new());
        assert!(d("pipeline/run", &json!({})).is_none());
        assert!(d("ping", &json!({})).is_none());
    }
}
