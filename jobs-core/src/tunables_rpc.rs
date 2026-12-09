//! The tunables registry over the bridge (the design notes, F1):
//!
//! - `tunables/list` -- `{}` -> `{tunables: [{key, value, default, min, max, doc, overridden}]}`: what the Mechanism view
//!   and a person asking "what is the timeout" read.
//! - `tunables/set` -- `{values: {key: number}}` -> `{applied, rejected: [key]}`: REPLACES the live overrides (an empty
//!   object clears them). Unknown keys are refused by name. The value applies to the next call that reads it, with no
//!   restart: this is the door Agent X's live exposed files use.

use std::collections::BTreeMap;

use jobs_bridge::{error_codes, RpcErrorObject};
use serde_json::{json, Value};

pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "tunables/list" => Some(Ok(list())),
        "tunables/set" => Some(set(params)),
        _ => None,
    }
}

fn list() -> Value {
    let rows: Vec<Value> = jobs_resilience::tunables::describe()
        .into_iter()
        .map(|(t, value, overridden)| {
            json!({ "key": t.key, "value": value, "default": t.default, "min": t.min, "max": t.max, "doc": t.doc, "overridden": overridden })
        })
        .collect();
    json!({ "tunables": rows })
}

fn set(params: &Value) -> Result<Value, RpcErrorObject> {
    let values = params
        .get("values")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            RpcErrorObject::new(
                error_codes::INVALID_PARAMS,
                "'tunables/set' requires an object 'values' of key to number",
            )
        })?;
    let mut map = BTreeMap::new();
    for (k, v) in values {
        let n = v.as_u64().ok_or_else(|| {
            RpcErrorObject::new(
                error_codes::INVALID_PARAMS,
                format!("tunable '{k}' must be a non-negative whole number"),
            )
        })?;
        map.insert(k.clone(), n);
    }
    let rejected = jobs_resilience::tunables::set_overrides(&map);
    Ok(json!({ "applied": map.len() - rejected.len(), "rejected": rejected }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_names_every_key_with_its_doc() {
        let l = list();
        let rows = l["tunables"].as_array().unwrap();
        assert_eq!(rows.len(), jobs_resilience::TUNABLES.len());
        assert!(rows
            .iter()
            .all(|r| r["doc"].as_str().is_some_and(|d| !d.is_empty())));
    }

    #[test]
    fn set_refuses_free_text_and_names_unknown_keys() {
        assert!(set(&json!({"values": {"report.sampleMaxChars": "lots"}})).is_err());
        assert!(set(&json!({})).is_err());
        let ok = set(&json!({"values": {"report.sampleMaxChars": 120, "nope": 1}})).unwrap();
        assert_eq!(ok["rejected"], json!(["nope"]));
        assert_eq!(ok["applied"], json!(1));
        assert_eq!(jobs_resilience::tunable("report.sampleMaxChars"), 120);
        set(&json!({"values": {}})).unwrap();
        assert_eq!(jobs_resilience::tunable("report.sampleMaxChars"), 300);
    }
}
