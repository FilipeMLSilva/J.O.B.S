//! `inbox/*` (the design notes milestone C1): the PR and ticket inbox. The
//! decisions stay here in Rust (grouping, the `TASK-0000` flag, the mode
//! rule); fetching is the TS extension's job (`gh` for pull requests, the
//! Atlassian MCP for tickets), so this process still never touches the
//! network.
//!
//! - `inbox/group { storagePath, prs, tickets, unfinished? }`: groups the
//!   fetched PRs by the `[TICKET-XXXX]` prefix of their title. PRs with no
//!   key are kept in an unlinked group, and `unfinished` (the result of
//!   `adhoc/unfinished`) is merged into the `TASK-0000` group, flagged. In PO
//!   mode pull requests are out of reach (the mode lock), so only tickets are
//!   grouped and `prsHidden` says why.

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_guard::{Gate, Tool};
use jobs_pipeline::review::inbox::{group, prs_from_json, tickets_from_json, PrItem};
use serde_json::{json, Value};

use crate::mode_rpc::persisted_mode;

pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "inbox/group" => Some(handle_group(params)),
        "inbox/diff" => Some(crate::inbox_diff::diff(params)),
        _ => None,
    }
}

fn invalid_params(message: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, message)
}

/// `params[key]` as a JSON array (absent or null is empty).
fn array(params: &Value, key: &str) -> Result<Vec<Value>, RpcErrorObject> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => Ok(items.clone()),
        Some(_) => Err(invalid_params(format!(
            "'inbox/group' param '{key}' must be an array"
        ))),
    }
}

/// One `adhoc/unfinished` entry as a PR item under the placeholder key.
fn unfinished_item(entry: &Value) -> PrItem {
    let text = |key: &str| {
        entry
            .get(key)
            .and_then(Value::as_str)
            .map(str::to_string)
            .filter(|s| !s.is_empty())
    };
    let branch = text("branch");
    PrItem {
        number: 0,
        title: format!(
            "[TASK-0000] unfinished ad-hoc run on {}",
            branch.as_deref().unwrap_or("an unknown branch")
        ),
        url: text("prUrl").unwrap_or_default(),
        repo: text("repo").unwrap_or_default(),
        branch,
        author: None,
        source: "ledger".to_string(),
    }
}

fn handle_group(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage_path = params
        .get("storagePath")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid_params("'inbox/group' requires a string 'storagePath'"))?;
    let mode = persisted_mode(storage_path);
    let hidden = Gate::check(mode, Tool::PrReviewPost)
        .err()
        .map(|refusal| refusal.to_string());

    let malformed = |key: &str, e: String| {
        invalid_params(format!("'inbox/group' param '{key}' is malformed: {e}"))
    };
    let tickets =
        tickets_from_json(&array(params, "tickets")?).map_err(|e| malformed("tickets", e))?;
    let (prs, ledger) = if hidden.is_some() {
        (Vec::new(), Vec::new())
    } else {
        let prs = prs_from_json(&array(params, "prs")?).map_err(|e| malformed("prs", e))?;
        let entries = array(params, "unfinished")?;
        (prs, entries.iter().map(unfinished_item).collect())
    };
    let inbox = group(prs, tickets, ledger);
    let mut answer =
        serde_json::to_value(&inbox).map_err(|e| RpcErrorObject::new(-32603, e.to_string()))?;
    answer["mode"] = json!(mode.as_str());
    answer["prsHidden"] = json!(hidden);
    Ok(answer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    include!("../tests/support/scratch.rs");

    fn dir(name: &str, mode: Option<&str>) -> PathBuf {
        let d = scratch_register(
            std::env::temp_dir().join(format!("jobs-inbox-rpc-{}-{name}", std::process::id())),
        );
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        if let Some(mode) = mode {
            std::fs::write(d.join("mode.json"), json!({ "mode": mode }).to_string()).unwrap();
        }
        d
    }

    fn pr(n: u64, title: &str) -> Value {
        json!({"number": n, "title": title, "url": format!("https://example.invalid/pull/{n}"), "repo": "o/r"})
    }

    #[test]
    fn groups_prs_keeps_unlinked_and_flags_unfinished_ledger_runs() {
        let d = dir("group", Some("dev"));
        let result = handle_group(&json!({
            "storagePath": d.to_string_lossy(),
            "prs": [pr(1, "[ABC-1] a"), pr(2, "no key here"), pr(3, "[ABC-1] b")],
            "tickets": [{"key": "ABC-1", "summary": "s", "kind": "assigned"}, {"key": "ABC-2", "summary": "t", "kind": "new"}],
            "unfinished": [{"key": "TASK-0000", "branch": "jobs/task-0000-x", "prUrl": null, "repo": "o/r"}],
        }))
        .unwrap();
        assert_eq!(result["counts"]["prs_in"], 4);
        assert_eq!(result["counts"]["prs_grouped"], 4);
        let groups = result["groups"].as_array().unwrap();
        assert_eq!(groups[0]["key"], "TASK-0000");
        assert_eq!(groups[0]["unfinished"], true);
        assert!(groups[0]["flag"].as_str().unwrap().contains("TASK-0000"));
        assert_eq!(groups.last().unwrap()["key"], Value::Null);
        assert_eq!(groups.last().unwrap()["prs"].as_array().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn po_mode_hides_pull_requests_but_keeps_tickets() {
        let d = dir("po", Some("po"));
        let result = handle_group(&json!({
            "storagePath": d.to_string_lossy(),
            "prs": [pr(1, "[ABC-1] a")],
            "tickets": [{"key": "ABC-1", "summary": "s", "kind": "assigned"}],
            "unfinished": [{"key": "TASK-0000", "branch": "b", "prUrl": "u", "repo": "o/r"}],
        }))
        .unwrap();
        assert_eq!(result["counts"]["prs_in"], 0);
        assert_eq!(result["counts"]["tickets"], 1);
        assert!(result["prsHidden"].is_string());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn malformed_params_are_invalid_params_not_a_panic() {
        assert!(handle_group(&json!({})).is_err());
        let d = dir("bad", None);
        assert!(handle_group(&json!({"storagePath": d.to_string_lossy(), "prs": 5})).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn dispatch_ignores_other_namespaces() {
        let mut d = dispatch();
        assert!(d("review/draft", &json!({})).is_none());
    }
}
