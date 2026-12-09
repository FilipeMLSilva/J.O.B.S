//! Wires `record/*` JSON-RPC methods (milestone B3, the design notes) onto
//! `jobs_bridge::Bridge::serve_with`'s `extra` seam, backed by one
//! `jobs_record::RecordStore`. The sidecar process this runs inside is
//! already the record's single writer by construction --
//! `extension/src/lock.ts` keeps a second VS Code window from ever spawning
//! a competing sidecar ("Kinks ironed out" #17) -- so this module needs no
//! locking of its own beyond the interior mutability that lets `dispatch`'s
//! returned closure be called repeatedly by the bridge's single-threaded
//! serve loop.
//!
//! The store itself is not opened until `record/init` arrives with the
//! storage path the shell resolves (the extension's global storage
//! directory) -- jobs-core never assumes or bakes in a path of its own, so
//! the record survives a VSIX update the same way the sidecar lock does
//! (Kink #19).
//!
//! `dispatch()` never touches anything outside the `record/*` namespace, so
//! it composes cleanly with any other domain's `extra` closure another
//! milestone plugs into the same `serve_with` call (e.g. a future
//! `pipeline/*` dispatch) -- `jobs-core/src/serve.rs` is the one place that
//! has to combine them.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_record::{
    retention_cutoff_ms, segment, Event, EventKind, GapKind, RecordStore, Source,
    DEFAULT_RETENTION_DAYS,
};
use serde_json::{json, Value};

type SharedStore = Arc<Mutex<Option<RecordStore>>>;

/// Reserved server-error range (JSON-RPC 2.0 spec: -32000 to -32099).
/// `jobs-bridge`'s own `error_codes` module only defines the codes its
/// built-in methods need, so `record/*`'s own codes live here -- this keeps
/// jobs-bridge exactly the domain-agnostic transport its doc comment
/// promises.
const RECORD_STORE_ERROR: i64 = -32010;
const NOT_INITIALIZED: i64 = -32011;

fn invalid_params(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}

fn store_error(err: impl std::fmt::Display) -> RpcErrorObject {
    RpcErrorObject::new(RECORD_STORE_ERROR, err.to_string())
}

fn not_initialized() -> RpcErrorObject {
    RpcErrorObject::new(
        NOT_INITIALIZED,
        "record store not initialized -- call 'record/init' with a storagePath first",
    )
}

/// Build the `extra` closure for `Bridge::serve_with`: one `RecordStore`,
/// opened lazily on `record/init`, shared across every `record/*` call this
/// connection ever makes. Returns `None` for any method outside the
/// `record/*` namespace so it can sit alongside another domain's dispatch.
pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    let store: SharedStore = Arc::new(Mutex::new(None));
    move |method, params| match method {
        "record/init" => Some(handle_init(&store, params)),
        "record/event" => Some(handle_event(&store, params)),
        "record/stats" => Some(handle_stats(&store)),
        "record/episodes" => Some(handle_episodes(&store, params)),
        "record/purge" => Some(handle_purge(&store, params)),
        _ => None,
    }
}

fn handle_init(store: &SharedStore, params: &Value) -> Result<Value, RpcErrorObject> {
    let storage_path = params
        .get("storagePath")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("'record/init' requires a string 'storagePath' param"))?;

    let mut file_path = PathBuf::from(storage_path);
    // Accept either a directory (the extension's global storage path, the
    // common case) or a direct file path, so a test can point straight at a
    // file without also having to know this module's internal file name.
    // A directory name can carry a dot: VS Code's global storage folder of an extension with no publisher is
    // `undefined_publisher.jobs`. That is still the directory, never a file path (found by the real-window E2E: the
    // store failed to open with "access denied" because the directory was opened as if it were the file).
    if file_path.is_dir() || file_path.extension().is_none() {
        file_path.push("record.jsonl");
    }

    let opened = RecordStore::open(&file_path).map_err(store_error)?;
    let count = opened.len();
    *store.lock().expect("record store mutex poisoned") = Some(opened);
    Ok(json!({ "ok": true, "eventCount": count }))
}

fn parse_event(params: &Value) -> Result<Event, RpcErrorObject> {
    let source = match params.get("source").and_then(Value::as_str) {
        Some("file") => Source::File,
        Some("git") => Source::Git,
        Some("terminal") => Source::Terminal,
        Some("chat") => Source::Chat,
        Some("session") => Source::Session,
        Some(other) => return Err(invalid_params(format!("unknown event source '{other}'"))),
        None => {
            return Err(invalid_params(
                "'record/event' requires a string 'source' param",
            ))
        }
    };
    let kind = match params.get("kind").and_then(Value::as_str) {
        Some("file_open") => EventKind::FileOpen,
        Some("file_save") => EventKind::FileSave,
        Some("git_branch") => EventKind::GitBranch,
        Some("git_commit") => EventKind::GitCommit,
        Some("terminal_command") => EventKind::TerminalCommand,
        Some("terminal_not_observable") => EventKind::TerminalNotObservable,
        Some("chat_prompt") => EventKind::ChatPrompt,
        Some("pause") => EventKind::Pause,
        Some("resume") => EventKind::Resume,
        Some(other) => return Err(invalid_params(format!("unknown event kind '{other}'"))),
        None => {
            return Err(invalid_params(
                "'record/event' requires a string 'kind' param",
            ))
        }
    };
    let summary = params
        .get("summary")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("'record/event' requires a string 'summary' param"))?
        .to_string();
    let at = params
        .get("at")
        .and_then(Value::as_u64)
        .ok_or_else(|| invalid_params("'record/event' requires a numeric 'at' (unix ms) param"))?;
    let detail = params
        .get("detail")
        .and_then(Value::as_str)
        .map(str::to_string);

    let mut event = Event::new(source, kind, summary, at);
    if let Some(detail) = detail {
        event = event.with_detail(detail);
    }
    Ok(event)
}

fn handle_event(store: &SharedStore, params: &Value) -> Result<Value, RpcErrorObject> {
    let event = parse_event(params)?;
    let mut guard = store.lock().expect("record store mutex poisoned");
    let store = guard.as_mut().ok_or_else(not_initialized)?;
    store.append(event).map_err(store_error)?;
    Ok(json!({ "ok": true }))
}

fn handle_stats(store: &SharedStore) -> Result<Value, RpcErrorObject> {
    let guard = store.lock().expect("record store mutex poisoned");
    let store = guard.as_ref().ok_or_else(not_initialized)?;
    Ok(json!({ "eventCount": store.len() }))
}

fn handle_episodes(store: &SharedStore, params: &Value) -> Result<Value, RpcErrorObject> {
    let guard = store.lock().expect("record store mutex poisoned");
    let store = guard.as_ref().ok_or_else(not_initialized)?;
    let idle_threshold_secs = params
        .get("idleThresholdSecs")
        .and_then(Value::as_u64)
        .unwrap_or(15 * 60);
    let seg = segment(store.all(), idle_threshold_secs);
    Ok(json!({
        "episodeCount": seg.episodes.len(),
        "episodes": seg.episodes.iter().map(|ep| json!({
            "start": ep.start(),
            "end": ep.end(),
            "eventCount": ep.events.len(),
        })).collect::<Vec<_>>(),
        "gaps": seg.gaps.iter().map(|g| json!({
            "kind": match g.kind {
                GapKind::Idle => "idle",
                GapKind::Paused => "paused",
            },
            "start": g.start,
            "end": g.end,
        })).collect::<Vec<_>>(),
    }))
}

fn handle_purge(store: &SharedStore, params: &Value) -> Result<Value, RpcErrorObject> {
    let mut guard = store.lock().expect("record store mutex poisoned");
    let store = guard.as_mut().ok_or_else(not_initialized)?;
    let now_ms = params
        .get("nowMs")
        .and_then(Value::as_u64)
        .ok_or_else(|| invalid_params("'record/purge' requires a numeric 'nowMs' param"))?;
    let retention_days = params
        .get("retentionDays")
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_RETENTION_DAYS);
    let cutoff = retention_cutoff_ms(now_ms, retention_days);
    let purged = store.purge_before(cutoff).map_err(store_error)?;
    Ok(json!({ "purged": purged, "kept": store.len() }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> SharedStore {
        Arc::new(Mutex::new(None))
    }

    include!("../tests/support/scratch.rs");

    fn temp_dir(name: &str) -> PathBuf {
        scratch_register(std::env::temp_dir().join(format!(
            "jobs-record-rpc-test-{}-{name}",
            std::process::id()
        )))
    }

    #[test]
    fn init_opens_a_store_at_the_given_path() {
        let s = store();
        let dir = temp_dir("init");
        let result = handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        assert_eq!(result["ok"], json!(true));
        assert_eq!(result["eventCount"], json!(0));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn event_before_init_is_a_clear_error_not_a_panic() {
        let s = store();
        let err = handle_event(
            &s,
            &json!({ "source": "file", "kind": "file_save", "summary": "x", "at": 1 }),
        )
        .unwrap_err();
        assert_eq!(err.code, NOT_INITIALIZED);
    }

    #[test]
    fn event_then_stats_round_trips() {
        let s = store();
        let dir = temp_dir("roundtrip");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        handle_event(
            &s,
            &json!({ "source": "git", "kind": "git_commit", "summary": "abc123", "at": 1000 }),
        )
        .unwrap();
        let stats = handle_stats(&s).unwrap();
        assert_eq!(stats["eventCount"], json!(1));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unknown_source_is_rejected() {
        let s = store();
        let dir = temp_dir("badsource");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        let err = handle_event(
            &s,
            &json!({ "source": "carrier-pigeon", "kind": "file_save", "summary": "x", "at": 1 }),
        )
        .unwrap_err();
        assert_eq!(err.code, error_codes::INVALID_PARAMS);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_planted_secret_never_reaches_the_store() {
        let s = store();
        let dir = temp_dir("secret");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        let token = format!("ghp_{}", "Z".repeat(36));
        handle_event(
            &s,
            &json!({
                "source": "terminal",
                "kind": "terminal_command",
                "summary": format!("curl -H \"Authorization: token {token}\""),
                "at": 1,
            }),
        )
        .unwrap();
        let guard = s.lock().unwrap();
        let stored = guard.as_ref().unwrap();
        assert!(!stored.all()[0].summary.contains(&token));
        drop(guard);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn episodes_reports_a_paused_gap_not_an_idle_one() {
        let s = store();
        let dir = temp_dir("episodes");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        handle_event(
            &s,
            &json!({ "source": "file", "kind": "file_save", "summary": "a", "at": 1000 }),
        )
        .unwrap();
        handle_event(
            &s,
            &json!({ "source": "session", "kind": "pause", "summary": "paused", "at": 1500 }),
        )
        .unwrap();
        handle_event(
            &s,
            &json!({ "source": "file", "kind": "file_save", "summary": "b", "at": 1600 }),
        )
        .unwrap();
        let result = handle_episodes(&s, &json!({ "idleThresholdSecs": 900 })).unwrap();
        assert_eq!(result["gaps"][0]["kind"], json!("paused"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn purge_uses_retention_default_when_not_given() {
        let s = store();
        let dir = temp_dir("purge");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        handle_event(
            &s,
            &json!({ "source": "file", "kind": "file_save", "summary": "old", "at": 0 }),
        )
        .unwrap();
        let now_ms = DEFAULT_RETENTION_DAYS * 24 * 60 * 60 * 1000 + 10 * 24 * 60 * 60 * 1000;
        let result = handle_purge(&s, &json!({ "nowMs": now_ms })).unwrap();
        assert_eq!(result["purged"], json!(1));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dispatch_ignores_methods_outside_the_record_namespace() {
        let mut d = dispatch();
        assert!(d("pipeline/run", &json!({})).is_none());
        assert!(d("ping", &json!({})).is_none());
    }
}
