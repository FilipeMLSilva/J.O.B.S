//! C3 over the bridge (the design notes Stage C): the living plan, kept as one
//! JSON file per ticket under `<storagePath>/plans/<ticketId>.json`. The state
//! machine itself is `jobs_plan::Plan`; this file only decodes params and
//! persists.
//!
//! - `plan/create` -- `{storagePath, ticketId, reason, milestones: [{id, name,
//!   breakpoint, repo?, deps?}]}` -> `{plan}`
//! - `plan/get` -- `{storagePath, ticketId}` -> `{plan}`
//! - `plan/list` -- `{storagePath}` -> `{plans: [{ticketId, version,
//!   milestones, passed, needsRerun}]}`
//! - `plan/apply` -- `{storagePath, ticketId, op: {kind, id?, reason, ...}}`
//!   -> `{plan, marked}`; `kind` is one of `edit` (`name?`, `breakpoint?`,
//!   `deps?`), `add` (`milestone`), `remove`, `start`, `pass`, `reopen`.
//!   A refused change (frozen milestone, missing reason, ...) is an error
//!   with the rule's message and the stored plan is left as it was.
//!
//! Hookup for the live pipeline (not made here): see `route_rpc.rs`.

use std::fs;
use std::path::PathBuf;

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_plan::{Edit, NewMilestone, Plan, State};
use serde_json::{json, Value};

/// Reserved server-error range for plan/route, disjoint from the others.
pub const PLAN_ERROR: i64 = -32080;

pub fn invalid_params(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}

pub fn str_param<'a>(
    params: &'a Value,
    key: &str,
    method: &str,
) -> Result<&'a str, RpcErrorObject> {
    params
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params(format!("'{method}' requires a string '{key}' param")))
}

/// A ticket id becomes a file name, so only plain characters are allowed.
fn valid_ticket_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn plans_dir(storage: &str) -> PathBuf {
    PathBuf::from(storage).join("plans")
}

pub fn plan_path(storage: &str, ticket_id: &str) -> Result<PathBuf, RpcErrorObject> {
    if !valid_ticket_id(ticket_id) {
        return Err(invalid_params(
            "'ticketId' may only contain letters, digits, '-' and '_'",
        ));
    }
    Ok(plans_dir(storage).join(format!("{ticket_id}.json")))
}

pub fn load_plan(storage: &str, ticket_id: &str) -> Result<Option<Plan>, RpcErrorObject> {
    let path = plan_path(storage, ticket_id)?;
    if !path.is_file() {
        return Ok(None);
    }
    let text = fs::read_to_string(&path)
        .map_err(|e| RpcErrorObject::new(PLAN_ERROR, format!("cannot read plan: {e}")))?;
    let v: Value = serde_json::from_str(&text)
        .map_err(|e| RpcErrorObject::new(PLAN_ERROR, format!("plan file is not JSON: {e}")))?;
    Plan::from_json(&v)
        .map(Some)
        .map_err(|e| RpcErrorObject::new(PLAN_ERROR, format!("plan file is malformed: {e}")))
}

pub fn save_plan(storage: &str, ticket_id: &str, plan: &Plan) -> Result<(), RpcErrorObject> {
    let path = plan_path(storage, ticket_id)?;
    fs::create_dir_all(plans_dir(storage))
        .map_err(|e| RpcErrorObject::new(PLAN_ERROR, format!("cannot create plans dir: {e}")))?;
    let text = serde_json::to_string_pretty(&plan.to_json()).expect("plan serializes");
    // Write beside, then rename, so a crash never leaves half a plan.
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, text)
        .and_then(|_| fs::rename(&tmp, &path))
        .map_err(|e| RpcErrorObject::new(PLAN_ERROR, format!("cannot save plan: {e}")))
}

fn new_milestone(v: &Value) -> Result<NewMilestone, RpcErrorObject> {
    let s = |k: &str| {
        v.get(k)
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| invalid_params(format!("a milestone needs a string '{k}'")))
    };
    Ok(NewMilestone {
        id: s("id")?,
        name: s("name")?,
        breakpoint: s("breakpoint")?,
        repo: v.get("repo").and_then(Value::as_str).map(str::to_string),
        deps: string_list(v.get("deps")),
    })
}

fn string_list(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "plan/create" => Some(handle_create(params)),
        "plan/get" => Some(handle_get(params)),
        "plan/list" => Some(handle_list(params)),
        "plan/apply" => Some(handle_apply(params)),
        _ => None,
    }
}

fn handle_create(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = str_param(params, "storagePath", "plan/create")?;
    let ticket = str_param(params, "ticketId", "plan/create")?;
    let reason = str_param(params, "reason", "plan/create")?;
    let ms = params
        .get("milestones")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid_params("'plan/create' requires a 'milestones' array"))?
        .iter()
        .map(new_milestone)
        .collect::<Result<Vec<_>, _>>()?;
    if load_plan(storage, ticket)?.is_some() {
        return Err(RpcErrorObject::new(
            PLAN_ERROR,
            format!("a plan for '{ticket}' already exists; change it with plan/apply"),
        ));
    }
    let plan =
        Plan::create(ms, reason).map_err(|e| RpcErrorObject::new(PLAN_ERROR, e.to_string()))?;
    save_plan(storage, ticket, &plan)?;
    Ok(json!({ "plan": plan.to_json() }))
}

fn handle_get(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = str_param(params, "storagePath", "plan/get")?;
    let ticket = str_param(params, "ticketId", "plan/get")?;
    match load_plan(storage, ticket)? {
        Some(p) => Ok(json!({ "plan": p.to_json() })),
        None => Err(RpcErrorObject::new(
            PLAN_ERROR,
            format!("no plan for '{ticket}'"),
        )),
    }
}

fn handle_list(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = str_param(params, "storagePath", "plan/list")?;
    let mut plans = Vec::new();
    if let Ok(rd) = fs::read_dir(plans_dir(storage)) {
        let mut names: Vec<String> = rd
            .filter_map(Result::ok)
            .filter_map(|e| {
                e.file_name()
                    .to_string_lossy()
                    .strip_suffix(".json")
                    .map(str::to_string)
            })
            .collect();
        names.sort();
        for t in names {
            if let Ok(Some(p)) = load_plan(storage, &t) {
                plans.push(json!({
                    "ticketId": t,
                    "version": p.version,
                    "milestones": p.milestones.len(),
                    "passed": p.milestones.iter().filter(|m| m.state == State::Passed).count(),
                    "needsRerun": p.needs_rerun().len(),
                }));
            }
        }
    }
    Ok(json!({ "plans": plans }))
}

fn handle_apply(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = str_param(params, "storagePath", "plan/apply")?;
    let ticket = str_param(params, "ticketId", "plan/apply")?;
    let op = params
        .get("op")
        .ok_or_else(|| invalid_params("'plan/apply' requires an 'op' object"))?;
    let kind = str_param(op, "kind", "plan/apply op")?;
    let reason = str_param(op, "reason", "plan/apply op")?;
    let mut plan = load_plan(storage, ticket)?
        .ok_or_else(|| RpcErrorObject::new(PLAN_ERROR, format!("no plan for '{ticket}'")))?;
    let id = || str_param(op, "id", "plan/apply op");
    let mut marked: Vec<String> = Vec::new();
    let result = match kind {
        "edit" => plan.edit(
            id()?,
            Edit {
                name: op.get("name").and_then(Value::as_str).map(str::to_string),
                breakpoint: op
                    .get("breakpoint")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                deps: op.get("deps").map(|d| string_list(Some(d))),
            },
            reason,
        ),
        "add" => {
            let m = op
                .get("milestone")
                .ok_or_else(|| invalid_params("op 'add' requires a 'milestone' object"))?;
            plan.add(new_milestone(m)?, reason)
        }
        "remove" => plan.remove(id()?, reason),
        "start" => plan.start(id()?, reason),
        "pass" => plan.pass(id()?, reason),
        "reopen" => plan.reopen(id()?, reason).map(|m| marked = m),
        other => return Err(invalid_params(format!("unknown plan op '{other}'"))),
    };
    result.map_err(|e| RpcErrorObject::new(PLAN_ERROR, e.to_string()))?;
    save_plan(storage, ticket, &plan)?;
    Ok(json!({ "plan": plan.to_json(), "marked": marked }))
}

#[cfg(test)]
mod tests {
    use super::*;

    include!("../tests/support/scratch.rs");

    fn dir(name: &str) -> String {
        let d = scratch_register(
            std::env::temp_dir().join(format!("jobs-plan-rpc-{}-{name}", std::process::id())),
        );
        let _ = fs::remove_dir_all(&d);
        d.to_string_lossy().to_string()
    }

    fn create(s: &str) {
        handle_create(&json!({
            "storagePath": s, "ticketId": "T-1", "reason": "first cut",
            "milestones": [
                {"id": "a", "name": "A", "breakpoint": "a done"},
                {"id": "b", "name": "B", "breakpoint": "b done", "deps": ["a"]},
            ]
        }))
        .unwrap();
    }

    fn apply(s: &str, op: Value) -> Result<Value, RpcErrorObject> {
        handle_apply(&json!({"storagePath": s, "ticketId": "T-1", "op": op}))
    }

    #[test]
    fn plan_lifecycle_persists_and_cascades() {
        let s = dir("life");
        create(&s);
        for id in ["a", "b"] {
            apply(&s, json!({"kind": "start", "id": id, "reason": "go"})).unwrap();
            apply(&s, json!({"kind": "pass", "id": id, "reason": "ok"})).unwrap();
        }
        let r = apply(
            &s,
            json!({"kind": "reopen", "id": "a", "reason": "spec moved"}),
        )
        .unwrap();
        assert_eq!(r["marked"], json!(["b"]));
        let got = handle_get(&json!({"storagePath": s, "ticketId": "T-1"})).unwrap();
        assert_eq!(got["plan"]["version"], json!(6));
        assert_eq!(got["plan"]["milestones"][1]["state"], json!("needsRerun"));
        let list = handle_list(&json!({"storagePath": s})).unwrap();
        assert_eq!(list["plans"][0]["needsRerun"], json!(1));
        let _ = fs::remove_dir_all(&s);
    }

    #[test]
    fn a_refused_change_leaves_the_stored_plan_alone() {
        let s = dir("refuse");
        create(&s);
        apply(&s, json!({"kind": "start", "id": "a", "reason": "go"})).unwrap();
        let err = apply(
            &s,
            json!({"kind": "edit", "id": "a", "name": "X", "reason": "r"}),
        );
        assert!(err.unwrap_err().message.contains("reopen it"));
        let err = apply(&s, json!({"kind": "pass", "id": "a", "reason": " "}));
        assert!(err.is_err());
        let got = handle_get(&json!({"storagePath": s, "ticketId": "T-1"})).unwrap();
        assert_eq!(got["plan"]["version"], json!(2));
        assert_eq!(got["plan"]["milestones"][0]["name"], json!("A"));
        let _ = fs::remove_dir_all(&s);
    }

    #[test]
    fn ticket_ids_cannot_escape_the_plans_folder() {
        let s = dir("path");
        let err = handle_get(&json!({"storagePath": s, "ticketId": "../x"}));
        assert!(err.is_err());
    }

    #[test]
    fn dispatch_ignores_other_namespaces() {
        let mut d = dispatch();
        assert!(d("trace/list", &json!({})).is_none());
    }
}
