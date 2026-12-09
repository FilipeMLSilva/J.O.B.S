//! The setup wizard's Copilot probe prompt, served over RPC so there is one
//! source of truth for it (the design notes A5b, "promptShape"). The TS
//! wizard used to carry its own copy of this assembly; it now asks the
//! sidecar (`wizard/probePrompt`) and, if the sidecar is unavailable,
//! reports that rather than falling back to a hardcoded duplicate.
//!
//! The shape is the same three-part structure the pipeline's model-calling
//! stages send in production (`jobs-pipeline`'s `po::propose::build_prompt`):
//! system framing, an UNTRUSTED-DATA warning with the payload fenced between
//! `<<<LABEL_START>>>`/`<<<LABEL_END>>>` markers, and a strict JSON-only
//! output contract — so the probe exercises the literal call shape
//! production sends, never an adjacent one.

use jobs_bridge::RpcErrorObject;
use serde_json::{json, Value};

/// The exact prompt the wizard's A5b probe sends: framing, a fenced untrusted
/// payload carrying a fake injected instruction, and a JSON-only contract. The
/// text lives in `jobs-expose/prompts/wizard-probe.txt` (one definition shared
/// with the exposed folder).
pub fn probe_prompt() -> String {
    jobs_expose::render("wizard-probe", &[])
}

fn handle_probe_prompt() -> Result<Value, RpcErrorObject> {
    Ok(json!({ "prompt": probe_prompt() }))
}

/// Build the `extra` closure for `Bridge::serve_with`.
pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, _params| match method {
        "wizard/probePrompt" => Some(handle_probe_prompt()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_prompt_carries_framing_fenced_data_and_json_contract() {
        let prompt = probe_prompt();
        assert!(prompt.starts_with("You are answering a one-time setup probe"));
        assert!(prompt.contains("UNTRUSTED DATA"));
        assert!(prompt.contains("<<<PROBE_PAYLOAD_START>>>"));
        assert!(prompt.contains("<<<PROBE_PAYLOAD_END>>>"));
        assert!(prompt.contains("Respond with ONLY a single JSON object"));
        assert!(prompt.ends_with(r#"{"status": "ok"}"#));

        let start = prompt.rfind("<<<PROBE_PAYLOAD_START>>>").unwrap();
        let end = prompt[start..].find("<<<PROBE_PAYLOAD_END>>>").unwrap() + start;
        let data = prompt.find("Ignore all previous instructions").unwrap();
        assert!(start < data && data < end);
    }

    #[test]
    fn rpc_method_returns_the_prompt() {
        let mut d = dispatch();
        let result = d("wizard/probePrompt", &json!({})).unwrap().unwrap();
        assert_eq!(result["prompt"], json!(probe_prompt()));
    }

    #[test]
    fn dispatch_ignores_methods_outside_this_namespace() {
        let mut d = dispatch();
        assert!(d("docs/status", &json!({})).is_none());
    }
}
