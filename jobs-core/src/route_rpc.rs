//! C4 over the bridge (the design notes Stage C): multi-repo routing, the
//! fleet view, the dependency drift check and the probe for unrouted repos.
//! Everything is deterministic and local: no model, no network.
//!
//! - `route/route` -- `{config: {repos, defaultRepo?}, ticket: {id, title,
//!   description, labels}, storagePath?, searchRoots?}` -> `{routing, plan?,
//!   planError?, planSaved, proposals}`. With `storagePath` the per-repo plan
//!   is saved as the ticket's living plan (an existing plan is never
//!   overwritten). Each repo the ticket names that is not in the config is
//!   probed (looked up as `<searchRoot>/<short name>`) and answered with a
//!   proposed agent and skill. Nothing is written for a proposal.
//! - `route/fleet` -- `{storagePath, ticketId}` -> `{ticketId, version,
//!   repos: [{repo, state, passed, total, blockedOn}]}`
//! - `route/drift` -- `{repos: [{name, path}]}` -> `{drift: [...], checked}`
//! - `route/probe` -- `{repo, path}` -> `{probe, proposal}`
//!
//! - `route/applyProposals` -- `{storagePath, searchRoots?}` -> `{written,
//!   needsExpose}`: for every unrouted-repo popup (`DecisionKind::UnroutedRepo`)
//!   whose option 1 the human chose (read from the decision ledger), adds the
//!   repo to the exposed folder: an entry in `repos.json` and its profile in
//!   `repos/<owner>__<repo>.md`, plus the profile in the checkout's `AGENTS.md`
//!   managed block when the checkout is found in `searchRoots`. Nothing is
//!   written under `<storagePath>` any more (`repo-proposals/` is gone). When
//!   Expose Mechanism is not on, nothing is written and `needsExpose` is true.
//!   Idempotent.
//!
//! Live-pipeline hookup: `live_rpc.rs` calls [`route_and_plan`] at the ticket
//! fetch, runs one pipeline per routed repo in landing order and reports each
//! milestone transition through `plan_rpc::{load_plan, save_plan}`
//! (`start`/`pass` after each verified step, `reopen` on a re-planned step).

use std::path::Path;

use jobs_bridge::RpcErrorObject;
use jobs_route::{
    build_plan, drift, fleet_view, probe, propose, read_manifest, route, RouteConfig, RouteTicket,
    Routing,
};
use serde_json::{json, Value};

use crate::plan_rpc::{invalid_params, load_plan, save_plan, str_param, PLAN_ERROR};

pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "route/route" => Some(handle_route(params)),
        "route/fleet" => Some(handle_fleet(params)),
        "route/drift" => Some(handle_drift(params)),
        "route/probe" => Some(handle_probe(params)),
        "route/applyProposals" => Some(handle_apply_proposals(params)),
        _ => None,
    }
}

fn decode<T: serde::de::DeserializeOwned>(
    params: &Value,
    key: &str,
    method: &str,
) -> Result<T, RpcErrorObject> {
    let v = params
        .get(key)
        .ok_or_else(|| invalid_params(format!("'{method}' requires a '{key}' param")))?;
    serde_json::from_value(v.clone())
        .map_err(|e| invalid_params(format!("'{key}' is malformed: {e}")))
}

/// Route a ticket, build its per-repo plan and (when `storage` is given) save
/// it as the ticket's living plan unless one already exists. This is the entry
/// the live pipeline would call.
pub fn route_and_plan(
    config: &RouteConfig,
    ticket: &RouteTicket,
    storage: Option<&str>,
) -> Result<(Routing, Option<jobs_plan::Plan>, Option<String>, bool), RpcErrorObject> {
    let routing = route(config, ticket);
    match build_plan(config, &routing) {
        Ok(mut plan) => {
            let mut saved = false;
            if let Some(s) = storage {
                match load_plan(s, &ticket.id)? {
                    Some(existing) => plan = existing,
                    None => {
                        save_plan(s, &ticket.id, &plan)?;
                        saved = true;
                    }
                }
            }
            Ok((routing, Some(plan), None, saved))
        }
        Err(e) => Ok((routing, None, Some(e.to_string()), false)),
    }
}

/// F5: the repo a human (or C9) already picked for this ticket's routing tie,
/// read from the decision ledger: the newest `route_ambiguous` row for the
/// ticket whose chosen option label is one of `tied` (a "Park" choice, a
/// repo no longer tied, and a row the person undid all read as no choice).
pub fn chosen_route(storage: &str, ticket: &str, tied: &[String]) -> Option<String> {
    let ledger =
        jobs_decision::Ledger::open(Path::new(storage).join("decision-ledger.jsonl")).ok()?;
    let rows = ledger.all();
    let undone: std::collections::HashSet<&str> = rows
        .iter()
        .filter(|r| r.outcome.as_deref() == Some(jobs_decision::OUTCOME_UNDONE))
        .filter_map(|r| r.id.strip_prefix("undo:"))
        .collect();
    rows.iter()
        .rev()
        .filter(|r| {
            r.ticket_id == ticket
                && r.id.contains(":route_ambiguous:")
                && r.outcome.as_deref() != Some(jobs_decision::OUTCOME_UNDONE)
                && !undone.contains(r.id.as_str())
        })
        .find_map(|r| {
            let n: usize = r.choice.strip_prefix("option:")?.parse().ok()?;
            let label = &r.options.get(n.checked_sub(1)?)?.label;
            tied.iter().find(|t| *t == label).cloned()
        })
}

/// F5: aim a tied routing at the repo the human picked: the routing keeps only
/// that route and the ticket's living plan is rebuilt for it alone (the plan
/// saved when the tie was raised listed every tied repo).
pub fn apply_route_choice(
    config: &RouteConfig,
    routing: &mut Routing,
    chosen: &str,
    storage: &str,
    ticket: &str,
) -> Result<(Option<jobs_plan::Plan>, Option<String>), RpcErrorObject> {
    routing.routes.retain(|r| r.repo == chosen);
    match build_plan(config, routing) {
        Ok(plan) => {
            save_plan(storage, ticket, &plan)?;
            Ok((Some(plan), None))
        }
        Err(e) => Ok((None, Some(e.to_string()))),
    }
}

pub fn roots_param(params: &Value) -> Vec<&str> {
    params
        .get("searchRoots")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

/// A probe and a proposed agent/skill for each repo the ticket names that is
/// not in the config, looked up as `<searchRoot>/<short name>`. Writes nothing.
pub fn proposals_for(routing: &Routing, roots: &[&str]) -> Vec<Value> {
    routing
        .unrouted
        .iter()
        .map(|name| {
            let short = jobs_route::short_name(name);
            let dir = roots
                .iter()
                .map(|r| Path::new(r).join(short))
                .find(|p| p.is_dir())
                .unwrap_or_else(|| Path::new("").join("<not found>").join(short));
            let p = probe(name, &dir);
            json!({ "probe": p, "proposal": propose(&p) })
        })
        .collect()
}

/// Label of the option that approves writing the proposal files.
pub const WRITE_LABEL: &str =
    "Add this repo to J.O.B.S (repos.json, its profile and its AGENTS.md block)";
/// The label older popups carry; still honoured when read back from the ledger.
const LEGACY_WRITE_LABEL: &str = "Write the proposed agent and skill files";

/// Decision id for the unrouted repos of one ticket; the repo names ride in it
/// (after the last `:unrouted:`, comma separated) so `route/applyProposals`
/// knows what was approved from the ledger alone.
pub fn unrouted_decision_id(ticket: &str, repos: &[String]) -> String {
    format!("{ticket}:unrouted:{}", repos.join(","))
}

fn repos_of_decision_id(id: &str) -> Vec<String> {
    id.rsplit_once(":unrouted:")
        .map(|(_, r)| {
            r.split(',')
                .filter(|x| !x.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn handle_apply_proposals(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = str_param(params, "storagePath", "route/applyProposals")?;
    let roots = roots_param(params);
    let ledger = jobs_decision::Ledger::open(Path::new(storage).join("decision-ledger.jsonl"))
        .map_err(|e| RpcErrorObject::new(PLAN_ERROR, format!("cannot read the ledger: {e}")))?;
    let mut written: Vec<String> = Vec::new();
    let mut needs_expose = false;
    for row in ledger.all() {
        let approved = row.features.get("decision_kind").map(String::as_str)
            == Some("unrouted_repo")
            && row.choice == "option:1"
            && matches!(
                row.options.first().map(|o| o.label.as_str()),
                Some(WRITE_LABEL) | Some(LEGACY_WRITE_LABEL)
            );
        if !approved {
            continue;
        }
        for repo in repos_of_decision_id(&row.id) {
            let short = jobs_route::short_name(&repo);
            let dir = roots
                .iter()
                .map(|r| Path::new(r).join(short))
                .find(|p| p.is_dir());
            let p = probe(&repo, dir.as_deref().unwrap_or(Path::new("<not found>")));
            match crate::expose_rpc::land_proposal(&repo, dir.as_deref(), &p) {
                Ok(None) => needs_expose = true,
                Ok(Some(landed)) => {
                    if landed.added.repos_json {
                        written.push(landed.root.join("repos.json").to_string_lossy().to_string());
                    }
                    if let Some(rel) = landed.added.profile {
                        written.push(landed.root.join(rel).to_string_lossy().to_string());
                    }
                    if let (Some(files), Some(d)) = (landed.agents_md, dir.as_deref()) {
                        written.extend(
                            files
                                .iter()
                                .map(|f| d.join(f).to_string_lossy().to_string()),
                        );
                    }
                }
                Err(e) => {
                    return Err(RpcErrorObject::new(
                        PLAN_ERROR,
                        format!("cannot add '{repo}' to the exposed folder: {e}"),
                    ))
                }
            }
        }
    }
    Ok(json!({ "written": written, "needsExpose": needs_expose }))
}

fn handle_route(params: &Value) -> Result<Value, RpcErrorObject> {
    let config: RouteConfig = decode(params, "config", "route/route")?;
    // Expose Mechanism: an exposed repos.json, when it lists repos, is the source of truth.
    let config = crate::expose_rpc::effective_route_config(Some(config)).unwrap_or_default();
    let ticket: RouteTicket = decode(params, "ticket", "route/route")?;
    let storage = params.get("storagePath").and_then(Value::as_str);
    let (routing, plan, plan_error, saved) = route_and_plan(&config, &ticket, storage)?;
    let roots: Vec<&str> = roots_param(params);
    let proposals = proposals_for(&routing, &roots);
    Ok(json!({
        "routing": routing,
        "plan": plan.map(|p| p.to_json()),
        "planError": plan_error,
        "planSaved": saved,
        "proposals": proposals,
    }))
}

fn handle_fleet(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = str_param(params, "storagePath", "route/fleet")?;
    let ticket = str_param(params, "ticketId", "route/fleet")?;
    let plan = load_plan(storage, ticket)?
        .ok_or_else(|| RpcErrorObject::new(PLAN_ERROR, format!("no plan for '{ticket}'")))?;
    Ok(json!({
        "ticketId": ticket,
        "version": plan.version,
        "repos": fleet_view(&plan),
    }))
}

fn handle_drift(params: &Value) -> Result<Value, RpcErrorObject> {
    let repos = params
        .get("repos")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid_params("'route/drift' requires a 'repos' array"))?;
    let mut manifests = Vec::new();
    for r in repos {
        let name = str_param(r, "name", "route/drift repo")?;
        let path = str_param(r, "path", "route/drift repo")?;
        manifests.push(read_manifest(name, Path::new(path)));
    }
    Ok(json!({
        "drift": drift(&manifests),
        "checked": manifests.iter().map(|m| json!({"repo": m.repo, "packages": m.deps.len()})).collect::<Vec<_>>(),
    }))
}

fn handle_probe(params: &Value) -> Result<Value, RpcErrorObject> {
    let repo = str_param(params, "repo", "route/probe")?;
    let path = str_param(params, "path", "route/probe")?;
    let p = probe(repo, Path::new(path));
    let proposal = propose(&p);
    Ok(json!({ "probe": p, "proposal": proposal }))
}

#[cfg(test)]
mod tests {
    use super::*;

    include!("../tests/support/scratch.rs");

    fn dir(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("jobs-route-rpc-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        scratch_register(d)
    }

    fn cfg() -> Value {
        json!({"repos": [
            {"name": "acme/api", "pathPrefixes": ["api/"], "dependsOn": ["acme/lib"]},
            {"name": "acme/lib", "pathPrefixes": ["lib/"]},
        ]})
    }

    #[test]
    fn route_saves_the_plan_once_and_fleet_reads_it() {
        let s = dir("save");
        let params = json!({
            "config": cfg(),
            "storagePath": s.to_string_lossy(),
            "ticket": {"id": "T-9", "title": "x", "description": "`api/a.rs` and `lib/b.rs`", "labels": []},
        });
        let r = handle_route(&params).unwrap();
        assert_eq!(r["planSaved"], json!(true));
        assert_eq!(r["plan"]["milestones"].as_array().unwrap().len(), 6);
        let again = handle_route(&params).unwrap();
        assert_eq!(again["planSaved"], json!(false));
        let f =
            handle_fleet(&json!({"storagePath": s.to_string_lossy(), "ticketId": "T-9"})).unwrap();
        assert_eq!(f["repos"][0]["repo"], json!("acme/lib"));
        assert_eq!(f["repos"][1]["state"], json!("blocked"));
        let _ = std::fs::remove_dir_all(&s);
    }

    #[test]
    fn an_unrouted_repo_gets_a_probe_and_proposal() {
        let root = dir("roots");
        let repo = root.join("billing");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::write(repo.join("go.mod"), "module x\n").unwrap();
        let r = handle_route(&json!({
            "config": cfg(),
            "ticket": {"id": "T-1", "title": "fix repo:acme/billing", "description": "", "labels": []},
            "searchRoots": [root.to_string_lossy()],
        }))
        .unwrap();
        assert_eq!(r["routing"]["unrouted"], json!(["acme/billing"]));
        assert!(r["planError"].as_str().unwrap().contains("no repo"));
        assert_eq!(
            r["proposals"][0]["probe"]["testCommand"],
            json!("go test ./...")
        );
        assert_eq!(
            r["proposals"][0]["proposal"]["agentName"],
            json!("billing-agent")
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn drift_and_probe_methods_answer() {
        let a = dir("da");
        let b = dir("db");
        std::fs::write(
            a.join("package.json"),
            r#"{"dependencies":{"react":"18.0.0"}}"#,
        )
        .unwrap();
        std::fs::write(
            b.join("package.json"),
            r#"{"dependencies":{"react":"17.0.0"}}"#,
        )
        .unwrap();
        let r = handle_drift(&json!({"repos": [
            {"name": "a", "path": a.to_string_lossy()},
            {"name": "b", "path": b.to_string_lossy()},
        ]}))
        .unwrap();
        assert_eq!(r["drift"][0]["package"], json!("npm:react"));
        assert_eq!(r["drift"][0]["kind"], json!("major"));
        let p = handle_probe(&json!({"repo": "x/a", "path": a.to_string_lossy()})).unwrap();
        assert_eq!(p["probe"]["exists"], json!(true));
        let _ = std::fs::remove_dir_all(&a);
        let _ = std::fs::remove_dir_all(&b);
    }

    #[test]
    fn dispatch_ignores_other_namespaces() {
        let mut d = dispatch();
        assert!(d("plan/get", &json!({})).is_none());
    }
}
