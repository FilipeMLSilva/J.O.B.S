//! C9 over the bridge (the design notes C9): the embedded local decision
//! model, `jobs-rlcd`, as three methods. No model call, no network.
//!
//! - `rlcd/status` -- `{storagePath, enabled?, pinned?}` -> `{enabled,
//!   target, minEvaluated, allowList, kinds: [{kind, state, labelled, ...,
//!   reliability}]}`. `state` is `not_enough_data` (with the derived
//!   `needed`), `always_ask` or `calibrated` (with `threshold`,
//!   `wilsonLower`...). Every allow-listed kind is always listed.
//! - `rlcd/retrain` -- same params; drops the cached model and retrains from
//!   the ledger (`<storagePath>/decision-ledger.jsonl`, PO rows excluded).
//! - `rlcd/decide` -- `{storagePath, id, ticketId, kind, features, options:
//!   [{label, confidence, action?}], enabled?, pinned?, guardFlagged?}` ->
//!   `{verdict: "ask"|"act", reason, message, optionIndex?, probability?,
//!   threshold?, ledgerRowId?}`. On `act` the ledger row (`decided_by:
//!   "model"`, with `model_probability`) is already written when this
//!   returns. `enabled` is `jobs.localDecisions.enabled` and defaults to off.
//!
//! **Gate hookup (made in `decision_rpc::route_decision`).** The gate calls
//! it where it used to call `persist_decision`, for a decision built by
//! `decision_gate::build_decision` (live run `pipeline/runLive` and
//! `pipeline/runGuarded`; the route/ambiguity/split decisions of the other
//! engines map to forbidden kinds today and keep calling `persist_decision`):
//!
//! ```text
//! let (verdict, row_id) = jobs_rlcd::decide_and_log(&engine, &mut ledger, &request, now_ms);
//! match verdict {
//!     Verdict::Act { option_index, .. } => resume with
//!         Answer::Chosen { option: option_index as u8 + 1, why: None }
//!         // the `decided_by: model` row is already in the ledger; no second
//!         // one is appended from handle_answer;
//!     Verdict::Ask(_) => persist_decision(...) exactly as before,
//! }
//! ```
//!
//! `enabled` is the run's `localDecisions.enabled` param (the extension sends
//! it from `jobs.localDecisions.enabled`, default off; absent means off and
//! the ledger is never read). The request carries the decision kind
//! (`DecisionKind` snake_case), typed `stage` / `attempt` features and never
//! `question`/`context`, and each option's label, confidence and
//! `DecisionAction`. A `SensitiveTicket`, `SecretInDiff`, `AdHocPromotion` or
//! `ReviewPost` decision maps to no allowed kind and always asks.
//!
//! **Undo** is `decision/undoLast` (decision_rpc.rs): the ledger is
//! append-only, so it appends an `undo:<row id>` row with `outcome: "undone"`
//! (still `decided_by: model`), which C9 training reads as a wrong label in
//! place of the original row. `rlcd/status` reports the newest un-undone
//! automatic row as `lastAutomatic`.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_decision::{Ledger, LedgerOption, LedgerRow, DECIDED_BY_HUMAN};
use jobs_rlcd::{
    canonical_kind, decide_and_log, Config, DecisionRequest, Engine, KindStatus, ReqOption,
    Verdict, ALLOWED_KINDS, ASK_ONLY, MAPPED, PO_ASK_ONLY_WHY,
};
use serde_json::{json, Value};

const RLCD_ERROR: i64 = -32100;

fn invalid_params(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

struct Cached {
    storage: String,
    rows: usize,
    engine: Engine,
}

pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    let mut cache: Option<Cached> = None;
    move |method, params| match method {
        "rlcd/status" => Some(handle_status(&mut cache, params, false)),
        "rlcd/retrain" => Some(handle_status(&mut cache, params, true)),
        "rlcd/decide" => Some(handle_decide(&mut cache, params)),
        "rlcd/label" => Some(handle_label(params)),
        _ => None,
    }
}

fn storage(params: &Value, method: &str) -> Result<String, RpcErrorObject> {
    params
        .get("storagePath")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| invalid_params(format!("'{method}' requires a string 'storagePath'")))
}

fn open_ledger(storage: &str) -> Result<Ledger, RpcErrorObject> {
    Ledger::open(PathBuf::from(storage).join("decision-ledger.jsonl"))
        .map_err(|e| RpcErrorObject::new(RLCD_ERROR, e.to_string()))
}

/// The engine for the ledger as it stands now: the cached one when the row
/// count has not changed since it was trained and `force` is false.
fn engine<'a>(
    cache: &'a mut Option<Cached>,
    storage: &str,
    ledger: &Ledger,
    force: bool,
) -> &'a Engine {
    let stale =
        force || !matches!(cache, Some(c) if c.storage == storage && c.rows == ledger.len());
    if stale {
        *cache = Some(Cached {
            storage: storage.to_string(),
            rows: ledger.len(),
            engine: Engine::from_ledger(ledger, Config::default()),
        });
    }
    &cache.as_ref().expect("just set").engine
}

fn kind_json(k: &KindStatus) -> Value {
    let mut v = serde_json::to_value(k).unwrap_or(Value::Null);
    if let Some(o) = v.as_object_mut() {
        let accepts: &[&str] = MAPPED
            .iter()
            .find(|(c, _)| *c == k.kind)
            .map_or(&[], |(_, raws)| raws);
        o.insert("accepts".into(), json!(accepts));
    }
    v
}

fn handle_status(
    cache: &mut Option<Cached>,
    params: &Value,
    force: bool,
) -> Result<Value, RpcErrorObject> {
    let method = if force { "rlcd/retrain" } else { "rlcd/status" };
    let storage = storage(params, method)?;
    let ledger = open_ledger(&storage)?;
    let eng = engine(cache, &storage, &ledger, force);
    let cfg = eng.config();
    Ok(json!({
        "enabled": params.get("enabled").and_then(Value::as_bool).unwrap_or(false),
        "target": cfg.target,
        "minEvaluated": jobs_rlcd::stats::min_evaluated(cfg.target, cfg.z),
        "allowList": ALLOWED_KINDS,
        "askOnly": ASK_ONLY.iter().map(|(k, why)| json!({"kind": k, "why": why})).collect::<Vec<_>>(),
        "poAskOnly": PO_ASK_ONLY_WHY,
        "ledgerRows": ledger.len(),
        "kinds": eng.status().iter().map(kind_json).collect::<Vec<_>>(),
        "lastAutomatic": last_automatic(&ledger),
    }))
}

/// The newest `decided_by: model` row nobody has undone (`decision/undoLast`
/// writes an `undo:<id>` row for each take-back), or null.
fn last_automatic(ledger: &Ledger) -> Value {
    let undone: std::collections::HashSet<&str> = ledger
        .all()
        .iter()
        .filter(|r| r.outcome.as_deref() == Some(jobs_decision::OUTCOME_UNDONE))
        .filter_map(|r| r.id.strip_prefix("undo:"))
        .collect();
    ledger
        .all()
        .iter()
        .rev()
        .find(|r| {
            r.decided_by() == jobs_decision::DECIDED_BY_MODEL
                && r.outcome.as_deref() != Some(jobs_decision::OUTCOME_UNDONE)
                && !undone.contains(r.id.as_str())
        })
        .map_or(
            Value::Null,
            |r| json!({ "ledgerRowId": r.id, "ticketId": r.ticket_id, "at": r.at }),
        )
}

fn str_map(v: Option<&Value>) -> BTreeMap<String, String> {
    v.and_then(Value::as_object)
        .map(|o| {
            o.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                .collect()
        })
        .unwrap_or_default()
}

fn parse_request(params: &Value) -> Result<DecisionRequest, RpcErrorObject> {
    let s = |key: &str| {
        params
            .get(key)
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| invalid_params(format!("'rlcd/decide' requires a string '{key}'")))
    };
    let options = params
        .get("options")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid_params("'rlcd/decide' requires an 'options' array"))?
        .iter()
        .map(|o| ReqOption {
            label: o
                .get("label")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            confidence: o.get("confidence").and_then(Value::as_f64),
            action: o.get("action").and_then(Value::as_str).map(str::to_string),
        })
        .collect();
    Ok(DecisionRequest {
        id: s("id")?,
        ticket_id: s("ticketId")?,
        kind: s("kind")?,
        features: str_map(params.get("features")),
        options,
        enabled: params
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        pinned: params
            .get("pinned")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default(),
        guard_flagged: params
            .get("guardFlagged")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

/// `rlcd/label` -- `{storagePath, id, ticketId, kind, features, options: [{label, confidence, action?}], choice: "option:N"|"other", why?}` -> `{ledgerRowId}`.
/// B6: the PERSON's answer to a disputed finding (or any allow-listed decision) as a training label: a `decided_by: "human"` ledger row. Only an allow-listed
/// kind, only a choice that names one of the options (or "other"), and one row per id (a second click is a no-op). The caller sends the person's own answer
/// and never a proposer's or a model's: this method has no way to write a model row.
fn handle_label(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = storage(params, "rlcd/label")?;
    let req = parse_request(params)?;
    if canonical_kind(&req.kind).is_none() {
        return Err(invalid_params(format!(
            "'rlcd/label': '{}' is not a kind the local model learns from",
            req.kind
        )));
    }
    let choice = params
        .get("choice")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let named = choice
        .strip_prefix("option:")
        .and_then(|n| n.parse::<usize>().ok())
        .is_some_and(|n| n >= 1 && n <= req.options.len());
    if !named && choice != "other" {
        return Err(invalid_params("'rlcd/label' requires 'choice' to be \"option:N\" (an option that exists) or \"other\""));
    }
    let mut ledger = open_ledger(&storage)?;
    if ledger.all().iter().any(|r| r.id == req.id) {
        return Ok(json!({ "ledgerRowId": req.id, "duplicate": true }));
    }
    let row = LedgerRow {
        id: req.id.clone(),
        ticket_id: req.ticket_id,
        kind: "decision".to_string(),
        features: req.features,
        options: req
            .options
            .iter()
            .map(|o| LedgerOption {
                label: o.label.clone(),
                confidence: o.confidence,
            })
            .collect(),
        choice,
        why: params
            .get("why")
            .and_then(Value::as_str)
            .map(str::to_string),
        outcome: Some("answered".to_string()),
        decided_by: Some(DECIDED_BY_HUMAN.to_string()),
        at: now_ms(),
    };
    ledger
        .append(row)
        .map_err(|e| RpcErrorObject::new(RLCD_ERROR, e.to_string()))?;
    Ok(json!({ "ledgerRowId": req.id }))
}

fn handle_decide(cache: &mut Option<Cached>, params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = storage(params, "rlcd/decide")?;
    let req = parse_request(params)?;
    let mut ledger = open_ledger(&storage)?;
    let eng = engine(cache, &storage, &ledger, false);
    let (verdict, row_id) = decide_and_log(eng, &mut ledger, &req, now_ms());
    Ok(match verdict {
        Verdict::Act {
            kind,
            option_index,
            probability,
            threshold,
        } => json!({
            "verdict": "act",
            "kind": kind,
            "optionIndex": option_index + 1,
            "probability": probability,
            "threshold": threshold,
            "ledgerRowId": row_id,
        }),
        Verdict::Ask(reason) => json!({
            "verdict": "ask",
            "reason": reason.code(),
            "message": reason.message(),
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    include!("../tests/support/scratch.rs");

    fn dir(name: &str) -> String {
        let d = std::env::temp_dir().join(format!("jobs-rlcd-rpc-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        scratch_register(d).to_string_lossy().to_string()
    }

    fn decide_params(storage: &str, kind: &str) -> Value {
        json!({
            "storagePath": storage, "id": "d1", "ticketId": "T-1", "kind": kind,
            "features": {"stage": "poll", "attempt": "2"},
            "options": [{"label": "a", "confidence": 0.9}, {"label": "b", "confidence": 0.1}],
            "enabled": true
        })
    }

    #[test]
    fn dispatch_ignores_methods_outside_its_namespace() {
        let mut d = dispatch();
        assert!(d("decision/list", &json!({})).is_none());
    }

    #[test]
    fn status_on_an_empty_ledger_lists_every_allowed_kind_as_not_enough_data() {
        let s = dir("status");
        let mut d = dispatch();
        let v = d("rlcd/status", &json!({"storagePath": s}))
            .unwrap()
            .unwrap();
        assert_eq!(v["enabled"], false);
        assert_eq!(v["minEvaluated"], 73);
        let kinds = v["kinds"].as_array().unwrap();
        assert_eq!(kinds.len(), ALLOWED_KINDS.len());
        assert!(kinds.iter().all(|k| k["state"] == "not_enough_data"));
        let retry = kinds.iter().find(|k| k["kind"] == "retry_or_stop").unwrap();
        assert!(retry["accepts"]
            .as_array()
            .unwrap()
            .contains(&json!("retry_or_park")));
        let ask_only = v["askOnly"].as_array().unwrap();
        assert!(ask_only.iter().any(|k| k["kind"] == "unrouted_repo"));
        assert!(v["poAskOnly"]
            .as_str()
            .unwrap()
            .contains("no stated confidence"));
        let r = d("rlcd/retrain", &json!({"storagePath": s}))
            .unwrap()
            .unwrap();
        assert_eq!(r["kinds"], v["kinds"]);
    }

    #[test]
    fn decide_with_no_data_asks_not_enough_data_and_writes_nothing() {
        let s = dir("nodata");
        let mut d = dispatch();
        let v = d("rlcd/decide", &decide_params(&s, "retry_or_stop"))
            .unwrap()
            .unwrap();
        assert_eq!(v["verdict"], "ask");
        assert_eq!(v["reason"], "not_enough_data");
        assert_eq!(v["message"], "not enough data yet");
        assert_eq!(open_ledger(&s).unwrap().len(), 0);
    }

    #[test]
    fn decide_outside_the_allow_list_asks_and_off_by_default_asks() {
        let s = dir("allow");
        let mut d = dispatch();
        let v = d("rlcd/decide", &decide_params(&s, "review_post"))
            .unwrap()
            .unwrap();
        assert_eq!(v["reason"], "not_allow_listed");
        let mut p = decide_params(&s, "retry_or_stop");
        p.as_object_mut().unwrap().remove("enabled");
        let v = d("rlcd/decide", &p).unwrap().unwrap();
        assert_eq!(v["reason"], "disabled");
    }

    #[test]
    fn missing_params_are_clear_errors() {
        let mut d = dispatch();
        assert!(d("rlcd/status", &json!({})).unwrap().is_err());
        assert!(d("rlcd/decide", &json!({"storagePath": "x"}))
            .unwrap()
            .is_err());
    }

    #[test]
    fn status_reports_the_newest_automatic_decision_until_it_is_undone() {
        let s = dir("last-auto");
        let mut ledger = open_ledger(&s).unwrap();
        let row = |id: &str, by: Option<&str>, outcome: Option<&str>| jobs_decision::LedgerRow {
            id: id.into(),
            ticket_id: "T-1".into(),
            kind: "decision".into(),
            features: BTreeMap::new(),
            options: vec![],
            choice: "option:1".into(),
            why: None,
            outcome: outcome.map(str::to_string),
            decided_by: by.map(str::to_string),
            at: 1,
        };
        ledger.append(row("h1", Some("human"), None)).unwrap();
        let mut d = dispatch();
        let mut status = || {
            d("rlcd/status", &json!({"storagePath": s}))
                .unwrap()
                .unwrap()
        };
        assert_eq!(status()["lastAutomatic"], Value::Null);
        ledger
            .append(row("model:T-1:poll", Some("model"), None))
            .unwrap();
        assert_eq!(status()["lastAutomatic"]["ledgerRowId"], "model:T-1:poll");
        ledger
            .append(row("undo:model:T-1:poll", Some("model"), Some("undone")))
            .unwrap();
        assert_eq!(status()["lastAutomatic"], Value::Null);
    }

    fn label_params(s: &str, choice: &str) -> Value {
        json!({
            "storagePath": s, "id": "dispute:T-1:a", "ticketId": "T-1", "kind": "review-dispute", "choice": choice,
            "features": {"severity": "blocking", "decision_kind": "review-dispute"},
            "options": [{"label": "fix_now", "confidence": 0.7}, {"label": "follow_up", "confidence": 0.15, "action": "create_story"}, {"label": "disregard", "confidence": 0.15}],
        })
    }

    #[test]
    fn b6_label_writes_one_human_row_that_counts_as_a_labelled_example() {
        let s = dir("label");
        let mut d = dispatch();
        let v = d("rlcd/label", &label_params(&s, "option:3"))
            .unwrap()
            .unwrap();
        assert_eq!(v["ledgerRowId"], "dispute:T-1:a");
        let ledger = open_ledger(&s).unwrap();
        assert_eq!(ledger.len(), 1);
        let row = &ledger.all()[0];
        assert_eq!(row.decided_by(), "human");
        assert_eq!(row.choice, "option:3");
        let st = d("rlcd/status", &json!({"storagePath": s}))
            .unwrap()
            .unwrap();
        let k = st["kinds"]
            .as_array()
            .unwrap()
            .iter()
            .find(|k| k["kind"] == "review-dispute")
            .unwrap()
            .clone();
        assert_eq!(k["labelled"], 1);
        // "Other" is a label too: every option was wrong
        d("rlcd/label", &json!({"storagePath": s, "id": "dispute:T-1:b", "ticketId": "T-1", "kind": "review-dispute", "choice": "other",
            "features": {"severity": "minor"}, "options": [{"label": "fix_now", "confidence": 0.7}, {"label": "disregard", "confidence": 0.3}]})).unwrap().unwrap();
        assert_eq!(open_ledger(&s).unwrap().len(), 2);
    }

    #[test]
    fn b6_label_refuses_what_is_not_a_person_tie_break_on_an_allowed_kind() {
        let s = dir("label-refuse");
        let mut d = dispatch();
        // a kind outside the allow-list, a choice that names no option, and a missing id
        assert!(d("rlcd/label", &json!({"storagePath": s, "id": "x", "ticketId": "T", "kind": "review_post", "choice": "option:1", "options": [{"label": "a", "confidence": 0.5}, {"label": "b", "confidence": 0.5}]})).unwrap().is_err());
        assert!(d("rlcd/label", &label_params(&s, "option:9"))
            .unwrap()
            .is_err());
        assert!(d("rlcd/label", &label_params(&s, "whatever"))
            .unwrap()
            .is_err());
        let mut p = label_params(&s, "option:1");
        p.as_object_mut().unwrap().remove("id");
        assert!(d("rlcd/label", &p).unwrap().is_err());
        // the same id twice writes ONE row (a double click does not double the label)
        d("rlcd/label", &label_params(&s, "option:1"))
            .unwrap()
            .unwrap();
        d("rlcd/label", &label_params(&s, "option:1"))
            .unwrap()
            .unwrap();
        assert_eq!(open_ledger(&s).unwrap().len(), 1);
    }
}
