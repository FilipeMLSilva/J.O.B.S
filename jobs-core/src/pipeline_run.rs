//! Wires Dev mode's `pipeline/run` JSON-RPC method onto `jobs-bridge`
//! (the design notes milestone A6/M3). The handler builds a
//! `jobs_pipeline::dev::DevPipeline` from the fixture-backed
//! implementations in `jobs_pipeline::dev::sandbox` and runs it for the
//! ticket id the caller asks for.
//!
//! **Scope note:** the real MCP-backed `TicketSource` and `gh`-backed
//! `CodingAgent`/`GitInspector` this method is ultimately for — both
//! "relayed through the shell", per A6's brief — need outbound bridge
//! methods (`ticket/fetch`, `agent/assign`, ...) that don't exist yet; only
//! `model/request` does (A2). Wiring those is later, Stage B work. Until
//! then, this handler runs the sandbox path A6's own breakpoint names
//! ("sandbox fixture ticket reaches an opened PR") reachable over the
//! bridge, so the extension side has something real to call end to end.

use jobs_bridge::RpcErrorObject;
use jobs_guard::Mode;
use jobs_pipeline::dev::sandbox::{sandbox_pipeline, SANDBOX_TICKET_ID};
use jobs_pipeline::dev::{DevStage, PipelineOutcome, PipelineRun};
use serde_json::{json, Value};

use crate::control::{incident_reports_dir, KillSwitch, STOPPED_REFUSAL};
use crate::incident_classify::write_dev_report_if_failed;

/// Handle one `pipeline/run` request. `params` may carry `{"ticket_id":
/// "..."}`; omitted, non-string, or empty falls back to the bundled
/// sandbox ticket id, so a caller can exercise the walking skeleton with no
/// arguments at all. `params.storagePath`, if given, is where a B7 incident
/// report gets written on a failure — omitted (e.g. the existing direct-call
/// tests below) simply skips that step, same as every other RPC handler in
/// this crate that treats a missing optional param as "nothing to do here."
///
/// B2: refuses to start (rather than running) while `kill_switch.is_stopped()`
/// is true, and registers this run's [`jobs_pipeline::CancelToken`] with it
/// for the duration of the run so `control/stopAll` can reach it.
pub fn handle(params: &Value, kill_switch: &KillSwitch) -> Result<Value, RpcErrorObject> {
    let ticket_id = params
        .get("ticket_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .unwrap_or(SANDBOX_TICKET_ID);

    if kill_switch.is_stopped() {
        return Ok(json!({
            "ticket_id": ticket_id,
            "mode": "dev",
            "steps": [],
            "outcome": { "status": "refused", "reason": STOPPED_REFUSAL },
        }));
    }

    let registered = kill_switch.register();
    let pipeline = sandbox_pipeline();
    let run = pipeline.run_with_cancel(ticket_id, registered.token());
    drop(registered);

    let incident_report = params
        .get("storagePath")
        .and_then(Value::as_str)
        .and_then(|storage_path| {
            write_dev_report_if_failed(
                &incident_reports_dir(storage_path),
                &run.steps,
                &run.outcome,
                Some(Mode::Dev),
            )
        })
        .and_then(|result| result.ok());

    Ok(run_to_json(&run, incident_report.as_deref()))
}

fn run_to_json(run: &PipelineRun, incident_report: Option<&std::path::Path>) -> Value {
    let steps: Vec<Value> = run
        .steps
        .iter()
        .map(|step| {
            json!({
                "stage": step.stage.as_str(),
                "mode": step.mode,
                "detail": step.detail,
            })
        })
        .collect();

    json!({
        "ticket_id": run.ticket_id,
        "mode": "dev",
        "steps": steps,
        "outcome": outcome_to_json(&run.outcome),
        // B7: the path `notifyIncidentReportReady` is called with, or
        // `null` when nothing was written (the run succeeded, was stopped
        // by the user, or no `storagePath` was supplied at all).
        "incidentReport": incident_report.map(|p| p.to_string_lossy().to_string()),
    })
}

/// `pub` rather than private: `jobs-core`'s binary target (`decision_rpc.rs`'s
/// `pipeline/runGuarded` and `decision/answer` handlers) reuses this exact
/// shape for the non-paused outcomes a `DecisionGate` produces, so a caller
/// sees the same JSON whether a run went through the plain `pipeline/run`
/// path or the decision-aware one. The binary target is a separate crate
/// from this library even within the same package, so `pub(crate)` would
/// not have been visible to it — this has to be a real public API of the
/// `jobs_core` library crate.
pub fn outcome_to_json(outcome: &PipelineOutcome) -> Value {
    match outcome {
        PipelineOutcome::Verified {
            pr_url,
            branch,
            commits,
            files_touched,
        } => json!({
            "status": "verified",
            "pr_url": pr_url,
            "branch": branch,
            "commits": commits,
            "files_touched": files_touched,
        }),
        PipelineOutcome::Flagged {
            pr_url,
            branch,
            commits,
            files_touched,
            missing_planned_files,
        } => json!({
            "status": "flagged",
            "pr_url": pr_url,
            "branch": branch,
            "commits": commits,
            "files_touched": files_touched,
            "missing_planned_files": missing_planned_files,
        }),
        PipelineOutcome::Failed { stage, reason } => json!({
            "status": "failed",
            "stage": stage_name(*stage),
            "reason": reason,
        }),
        // B1: a secret-shaped match in the diff blocked the PR before this
        // outcome could ever become `Verified` — see
        // `jobs_pipeline::dev::pipeline::PipelineOutcome::SecretBlocked`'s
        // own doc comment. `decision_gate.rs` escalates this straight to a
        // Decision rather than letting it reach `pipeline/run`'s plain
        // caller as a bare status, but the JSON shape still needs to exist
        // for `pipeline/run`'s own non-decision-aware callers and for this
        // match to stay exhaustive.
        PipelineOutcome::SecretBlocked {
            pr_url,
            branch,
            secret_labels,
        } => json!({
            "status": "secret_blocked",
            "pr_url": pr_url,
            "branch": branch,
            "secret_labels": secret_labels,
        }),
        // B2: the kill switch cancelled this run's token. Not a failure —
        // see `PipelineOutcome::Stopped`'s own doc comment — so it gets its
        // own status rather than being folded into "failed".
        PipelineOutcome::Stopped { stage } => json!({
            "status": "stopped",
            "stage": stage_name(*stage),
        }),
    }
}

fn stage_name(stage: DevStage) -> &'static str {
    stage.as_str()
}

#[cfg(test)]
mod tests {
    use super::*;
    use jobs_bridge::Bridge;
    use serde_json::Value as JsonValue;
    use std::cell::RefCell;
    use std::io::{Cursor, Write};
    use std::rc::Rc;

    /// A `Write` sink the test can still read from after handing it to
    /// `Bridge::new` by value — `Bridge`'s own writer field is private to
    /// its crate, so a shared buffer is how a caller outside `jobs-bridge`
    /// inspects what got written.
    #[derive(Clone, Default)]
    struct SharedBuf(Rc<RefCell<Vec<u8>>>);

    impl Write for SharedBuf {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.borrow_mut().write(buf)
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn bridge_over(input: &str) -> (Bridge<Cursor<Vec<u8>>, SharedBuf>, SharedBuf) {
        let out = SharedBuf::default();
        let bridge = Bridge::new(Cursor::new(input.as_bytes().to_vec()), out.clone());
        (bridge, out)
    }

    fn written_response(out: &SharedBuf) -> JsonValue {
        // The test frames send exactly one request, so exactly one framed
        // response comes back; strip the Content-Length header the same
        // way jobs_bridge::frame::decode does.
        let bytes = out.0.borrow().clone();
        let text = String::from_utf8(bytes).expect("utf8 output");
        let (body, _) = jobs_bridge::decode(&text).expect("one full frame in the output");
        serde_json::from_str(&body).expect("valid JSON response")
    }

    #[test]
    fn handle_runs_the_sandbox_ticket_to_a_verified_pr() {
        let result = handle(&json!({}), &KillSwitch::new()).expect("sandbox run succeeds");
        assert_eq!(result["mode"], "dev");
        assert_eq!(result["outcome"]["status"], "verified");
        assert!(result["steps"]
            .as_array()
            .expect("steps array")
            .iter()
            .all(|s| s["mode"] == "dev"));
        assert_eq!(result["incidentReport"], Value::Null);
    }

    #[test]
    fn handle_rejects_an_unknown_ticket_id() {
        let result = handle(
            &json!({"ticket_id": "not-a-real-ticket"}),
            &KillSwitch::new(),
        )
        .expect("handler itself doesn't error");
        assert_eq!(result["outcome"]["status"], "failed");
        assert_eq!(result["outcome"]["stage"], "fetch");
    }

    include!("../tests/support/scratch.rs");

    /// B7/M3 groundwork: a failure with a `storagePath` writes exactly one
    /// incident report and returns its path.
    #[test]
    fn a_failure_with_a_storage_path_writes_one_incident_report() {
        let dir = scratch_register(std::env::temp_dir().join(format!(
            "jobs-pipeline-run-incident-test-{}",
            std::process::id()
        )));
        let result = handle(
            &json!({"ticket_id": "not-a-real-ticket", "storagePath": dir.to_string_lossy()}),
            &KillSwitch::new(),
        )
        .unwrap();
        assert_eq!(result["outcome"]["status"], "failed");
        let report_path = result["incidentReport"]
            .as_str()
            .expect("a failure with storagePath must report an incident path");
        assert!(std::path::Path::new(report_path).exists());
        let reports_dir = dir.join("incident-reports");
        assert_eq!(std::fs::read_dir(&reports_dir).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// B2 M1 breakpoint: while the kill switch is stopped, `pipeline/run`
    /// refuses with a clear reason rather than running anything.
    #[test]
    fn handle_refuses_to_start_while_the_kill_switch_is_stopped() {
        let switch = KillSwitch::new();
        switch.stop_all();
        let result = handle(&json!({}), &switch).expect("a refusal is not an RPC error");
        assert_eq!(result["outcome"]["status"], "refused");
        assert_eq!(
            switch.registered_count(),
            0,
            "a refused run must not register a token"
        );
    }

    /// M3 integration test: `pipeline/run` exposed over the bridge, using
    /// the sandbox fakes end to end through the same JSON-RPC framing the
    /// TS extension speaks — not calling `handle` directly.
    #[test]
    fn pipeline_run_is_reachable_over_the_bridge() {
        let frame =
            jobs_bridge::encode(r#"{"jsonrpc":"2.0","id":1,"method":"pipeline/run","params":{}}"#);
        let (mut bridge, out) = bridge_over(&frame);
        let switch = KillSwitch::new();

        bridge
            .serve_with(|method, params| match method {
                "pipeline/run" => Some(handle(params, &switch)),
                _ => None,
            })
            .expect("serve_with runs to completion on EOF");

        let response = written_response(&out);
        assert_eq!(response["result"]["mode"], "dev");
        assert_eq!(response["result"]["outcome"]["status"], "verified");
        assert!(response.get("error").is_none());
    }

    #[test]
    fn an_unregistered_method_over_the_same_bridge_still_gets_method_not_found() {
        let frame = jobs_bridge::encode(r#"{"jsonrpc":"2.0","id":1,"method":"bogus","params":{}}"#);
        let (mut bridge, out) = bridge_over(&frame);
        let switch = KillSwitch::new();

        bridge
            .serve_with(|method, params| match method {
                "pipeline/run" => Some(handle(params, &switch)),
                _ => None,
            })
            .unwrap();

        let response = written_response(&out);
        assert_eq!(response["error"]["code"], -32601);
    }
}
