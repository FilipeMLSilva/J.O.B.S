//! Wires B1/P2's mode gate onto `jobs_bridge::Bridge::serve_with`'s `extra`
//! seam (the design notes milestones B1 + P2), the same composition
//! pattern `record_rpc.rs`/`decision_rpc.rs` use: one piece of shared
//! state, opened lazily on `mode/init`, reused across every call this
//! connection makes, returning `None` for anything outside this module's
//! own method namespace.
//!
//! Five methods:
//! - `mode/init` — opens (creating if absent) the persisted mode file at
//!   `<storagePath>/mode.json`. Returns the current mode plus the current
//!   pending-decision count and running-task count.
//! - `mode/get` — the same triple, without re-opening anything. Re-reads
//!   the pending-decisions file fresh from disk on every call (see
//!   [`current_pending_count`]'s doc comment for why), so it stays
//!   accurate even though `decision_rpc.rs` writes that file through a
//!   completely separate `PendingStore` instance.
//! - `mode/set` — switch mode. Refused (never auto-switches — the caller
//!   gets `{"ok": false, "reason": ..., "message": ...}`, not an RPC
//!   error, and `mode` does not change) while a task is running
//!   (`mode/taskStarted` outstanding) or a decision is pending (the
//!   `jobs-decision` pending store, at the same `storagePath`, is
//!   non-empty). With `"byPerson": true` (the person's own Dev/PO toggle)
//!   a pending decision does not refuse: the person switches by their own
//!   priority, and every side-effecting call site still re-checks the
//!   persisted mode through `Gate::check`, so a Dev decision answered in
//!   PO mode is refused there with a "Switch to Dev mode" pointer. A
//!   running task still refuses either way. Switching to the mode already
//!   active is always a no-op success — nothing is actually changing.
//! - `mode/taskStarted` / `mode/taskFinished` — the extension calls these
//!   around invoking a pipeline run so `mode/set` knows whether one is in
//!   flight. A plain in-memory counter (not persisted): "is a task
//!   running in *this* sidecar process" doesn't need to survive a
//!   restart the way a pending decision does — a restarted sidecar has no
//!   task running by definition.
//! - `mode/checkTool` — exposes `jobs_guard::Gate::check` for the current
//!   mode over the bridge, so the extension can pre-flight a command
//!   before ever reaching a real tool-call site. The real enforcement
//!   lives at each side-effecting call site in `jobs-pipeline`
//!   (`dev::pipeline`'s call before `coding_agent.assign`, `po::gate`'s
//!   guard functions) — this method exists for the UI, not as the only
//!   place the gate is checked.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_decision::PendingStore;
use jobs_guard::{parse_mode, parse_tool, Gate, Mode};
use serde_json::{json, Value};

/// Reserved server-error range (JSON-RPC 2.0 spec: -32000 to -32099),
/// disjoint from `record_rpc.rs`'s -3201x and `decision_rpc.rs`'s -3202x.
const MODE_STORE_ERROR: i64 = -32030;
const NOT_INITIALIZED: i64 = -32031;

struct ModeState {
    storage_path: PathBuf,
    mode: Mode,
    tasks_running: u32,
}

type SharedState = Arc<Mutex<Option<ModeState>>>;

fn invalid_params(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}

fn store_error(err: impl std::fmt::Display) -> RpcErrorObject {
    RpcErrorObject::new(MODE_STORE_ERROR, err.to_string())
}

fn not_initialized() -> RpcErrorObject {
    RpcErrorObject::new(
        NOT_INITIALIZED,
        "mode store not initialized -- call 'mode/init' with a storagePath first",
    )
}

fn mode_file_path(storage_path: &Path) -> PathBuf {
    storage_path.join("mode.json")
}

/// Same path `decision_rpc.rs`'s `handle_init` opens its own `PendingStore`
/// at — deliberately, so both modules answer "is anything pending?" about
/// the same on-disk truth without one having to call into the other.
fn pending_file_path(storage_path: &Path) -> PathBuf {
    storage_path.join("decision-pending.json")
}

fn read_mode_file(path: &Path) -> Mode {
    let Ok(raw) = fs::read_to_string(path) else {
        return Mode::DEFAULT;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return Mode::DEFAULT;
    };
    parsed
        .get("mode")
        .and_then(Value::as_str)
        .and_then(parse_mode)
        .unwrap_or(Mode::DEFAULT)
}

/// The persisted mode for `storage_path`, read fresh from disk (default Dev
/// when nothing is persisted yet). `live_rpc.rs` calls this at the start of a
/// live run so the sidecar — not the extension's cached label — decides
/// which mode the run's gate check uses.
pub(crate) fn persisted_mode(storage_path: &str) -> Mode {
    read_mode_file(&mode_file_path(Path::new(storage_path)))
}

fn write_mode_file(path: &Path, mode: Mode) -> Result<(), RpcErrorObject> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(store_error)?;
    }
    let body = json!({ "mode": mode.as_str() }).to_string();
    jobs_resilience::retry_io("mode", || fs::write(path, &body)).map_err(store_error)
}

/// Re-opens the pending-decisions store fresh from disk rather than
/// keeping a cached count. `decision_rpc.rs` owns its own `PendingStore`
/// instance in its own `SharedState`, written to independently of this
/// module's state — the only shared truth between the two is the file on
/// disk, so that file is what `mode/set` has to re-check every time,
/// never a value cached from whenever `mode/init` last ran.
fn current_pending_count(storage_path: &Path) -> Result<usize, RpcErrorObject> {
    let store = PendingStore::open(pending_file_path(storage_path)).map_err(store_error)?;
    Ok(store.list().len())
}

/// Build the `extra` closure for `Bridge::serve_with`. Mirrors
/// `decision_rpc::dispatch`'s shape exactly.
pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    let state: SharedState = Arc::new(Mutex::new(None));
    move |method, params| match method {
        "mode/init" => Some(handle_init(&state, params)),
        "mode/get" => Some(handle_get(&state)),
        "mode/set" => Some(handle_set(&state, params)),
        "mode/taskStarted" => Some(handle_task_started(&state)),
        "mode/taskFinished" => Some(handle_task_finished(&state)),
        "mode/checkTool" => Some(handle_check_tool(&state, params)),
        _ => None,
    }
}

fn handle_init(state: &SharedState, params: &Value) -> Result<Value, RpcErrorObject> {
    let storage_path = params
        .get("storagePath")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("'mode/init' requires a string 'storagePath' param"))?;
    let storage_path = PathBuf::from(storage_path);

    let mode_path = mode_file_path(&storage_path);
    let mode = if mode_path.exists() {
        read_mode_file(&mode_path)
    } else {
        write_mode_file(&mode_path, Mode::DEFAULT)?;
        Mode::DEFAULT
    };
    let pending_count = current_pending_count(&storage_path)?;

    *state.lock().expect("mode state mutex poisoned") = Some(ModeState {
        storage_path,
        mode,
        tasks_running: 0,
    });

    Ok(json!({
        "mode": mode.as_str(),
        "pendingCount": pending_count,
        "tasksRunning": 0,
    }))
}

fn handle_get(state: &SharedState) -> Result<Value, RpcErrorObject> {
    let guard = state.lock().expect("mode state mutex poisoned");
    let st = guard.as_ref().ok_or_else(not_initialized)?;
    let pending_count = current_pending_count(&st.storage_path)?;
    Ok(json!({
        "mode": st.mode.as_str(),
        "pendingCount": pending_count,
        "tasksRunning": st.tasks_running,
    }))
}

fn handle_set(state: &SharedState, params: &Value) -> Result<Value, RpcErrorObject> {
    let mode_str = params
        .get("mode")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("'mode/set' requires a string 'mode' param"))?;
    let requested = parse_mode(mode_str).ok_or_else(|| {
        invalid_params(format!(
            "unknown mode '{mode_str}' — expected 'dev' or 'po'"
        ))
    })?;

    let by_person = params
        .get("byPerson")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let mut guard = state.lock().expect("mode state mutex poisoned");
    let st = guard.as_mut().ok_or_else(not_initialized)?;

    if requested == st.mode {
        return Ok(json!({ "ok": true, "mode": st.mode.as_str() }));
    }

    // B1/P2: "Switching mode while a task is running is blocked ... a
    // Decision pending (the jobs-decision pending store)." Never
    // auto-switches: both branches below return a normal (non-error)
    // typed refusal, and `st.mode` is left untouched either way.
    if st.tasks_running > 0 {
        return Ok(json!({
            "ok": false,
            "reason": "task_running",
            "message": "a task is running — finish or park it before switching mode",
            "mode": st.mode.as_str(),
        }));
    }

    // The automatic PO windows (hand-off, backlog refine) still wait for an
    // empty pending store; only the person's own toggle goes past it.
    if !by_person && current_pending_count(&st.storage_path)? > 0 {
        return Ok(json!({
            "ok": false,
            "reason": "decision_pending",
            "message": "a decision is pending — answer or park it before switching mode",
            "mode": st.mode.as_str(),
        }));
    }

    write_mode_file(&mode_file_path(&st.storage_path), requested)?;
    st.mode = requested;
    Ok(json!({ "ok": true, "mode": st.mode.as_str() }))
}

fn handle_task_started(state: &SharedState) -> Result<Value, RpcErrorObject> {
    let mut guard = state.lock().expect("mode state mutex poisoned");
    let st = guard.as_mut().ok_or_else(not_initialized)?;
    st.tasks_running += 1;
    Ok(json!({ "ok": true, "tasksRunning": st.tasks_running }))
}

fn handle_task_finished(state: &SharedState) -> Result<Value, RpcErrorObject> {
    let mut guard = state.lock().expect("mode state mutex poisoned");
    let st = guard.as_mut().ok_or_else(not_initialized)?;
    st.tasks_running = st.tasks_running.saturating_sub(1);
    Ok(json!({ "ok": true, "tasksRunning": st.tasks_running }))
}

fn handle_check_tool(state: &SharedState, params: &Value) -> Result<Value, RpcErrorObject> {
    let tool_str = params
        .get("tool")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("'mode/checkTool' requires a string 'tool' param"))?;
    let tool =
        parse_tool(tool_str).ok_or_else(|| invalid_params(format!("unknown tool '{tool_str}'")))?;

    let guard = state.lock().expect("mode state mutex poisoned");
    let st = guard.as_ref().ok_or_else(not_initialized)?;

    match Gate::check(st.mode, tool) {
        Ok(()) => Ok(json!({ "allowed": true, "mode": st.mode.as_str(), "tool": tool_str })),
        Err(refusal) => Ok(json!({
            "allowed": false,
            "mode": st.mode.as_str(),
            "tool": tool_str,
            "message": refusal.message,
            "pointer": refusal.pointer,
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> SharedState {
        Arc::new(Mutex::new(None))
    }

    include!("../tests/support/scratch.rs");

    fn temp_dir(name: &str) -> PathBuf {
        scratch_register(
            std::env::temp_dir().join(format!("jobs-mode-rpc-test-{}-{name}", std::process::id())),
        )
    }

    #[test]
    fn init_defaults_to_dev_and_writes_the_mode_file() {
        let s = state();
        let dir = temp_dir("init-default");
        let result = handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        assert_eq!(result["mode"], json!("dev"));
        assert_eq!(result["pendingCount"], json!(0));
        assert!(mode_file_path(&dir).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn get_before_init_is_a_clear_error_not_a_panic() {
        let s = state();
        let err = handle_get(&s).unwrap_err();
        assert_eq!(err.code, NOT_INITIALIZED);
    }

    #[test]
    fn set_to_an_unknown_mode_string_is_invalid_params() {
        let s = state();
        let dir = temp_dir("bad-mode");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        let err = handle_set(&s, &json!({ "mode": "manager" })).unwrap_err();
        assert_eq!(err.code, error_codes::INVALID_PARAMS);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_ordinary_switch_succeeds_and_persists() {
        let s = state();
        let dir = temp_dir("switch-ok");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();

        let result = handle_set(&s, &json!({ "mode": "po" })).unwrap();
        assert_eq!(result["ok"], json!(true));
        assert_eq!(result["mode"], json!("po"));

        // Persisted: a fresh `mode/init` against the same storagePath sees
        // "po", not the default.
        let s2 = state();
        let reinit = handle_init(&s2, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        assert_eq!(reinit["mode"], json!("po"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn switching_to_the_already_active_mode_is_a_no_op_success() {
        let s = state();
        let dir = temp_dir("no-op");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        let result = handle_set(&s, &json!({ "mode": "dev" })).unwrap();
        assert_eq!(result["ok"], json!(true));
        let _ = fs::remove_dir_all(&dir);
    }

    /// P2 breakpoint: "mode switch mid-task is blocked 3/3." Three
    /// distinct scenarios, not one example repeated: a running task
    /// blocking Dev->PO, a pending decision blocking Dev->PO, and a
    /// running task blocking PO->Dev (the symmetric direction) — each
    /// asserts the refusal shape *and* that `mode` did not change.
    #[test]
    fn scenario_1_of_3_a_running_task_blocks_dev_to_po() {
        let s = state();
        let dir = temp_dir("block-task-dev-to-po");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        handle_task_started(&s).unwrap();

        let result = handle_set(&s, &json!({ "mode": "po" })).unwrap();
        assert_eq!(result["ok"], json!(false));
        assert_eq!(result["reason"], json!("task_running"));
        assert_eq!(result["mode"], json!("dev"), "mode must not have changed");

        handle_task_finished(&s).unwrap();
        let retried = handle_set(&s, &json!({ "mode": "po" })).unwrap();
        assert_eq!(
            retried["ok"],
            json!(true),
            "should succeed once the task finishes"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scenario_2_of_3_a_pending_decision_blocks_dev_to_po() {
        let s = state();
        let dir = temp_dir("block-pending-dev-to-po");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();

        let mut pending = PendingStore::open(pending_file_path(&dir)).unwrap();
        pending
            .insert(jobs_decision::PendingItem {
                id: "d1".to_string(),
                ticket_id: "T-1".to_string(),
                kind: "decision".to_string(),
                payload: json!({ "question": "what next?" }),
                raised_at: 0,
            })
            .unwrap();

        let result = handle_set(&s, &json!({ "mode": "po" })).unwrap();
        assert_eq!(result["ok"], json!(false));
        assert_eq!(result["reason"], json!("decision_pending"));
        assert_eq!(result["mode"], json!("dev"), "mode must not have changed");

        pending.remove("d1").unwrap();
        let retried = handle_set(&s, &json!({ "mode": "po" })).unwrap();
        assert_eq!(
            retried["ok"],
            json!(true),
            "should succeed once the decision is answered"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// The person's own toggle switches by their priority: a pending
    /// decision does not hold it, but a running task still does.
    #[test]
    fn the_persons_toggle_switches_past_a_pending_decision_but_not_a_running_task() {
        let s = state();
        let dir = temp_dir("by-person");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();

        let mut pending = PendingStore::open(pending_file_path(&dir)).unwrap();
        pending
            .insert(jobs_decision::PendingItem {
                id: "d1".to_string(),
                ticket_id: "T-1".to_string(),
                kind: "decision".to_string(),
                payload: json!({ "question": "what next?" }),
                raised_at: 0,
            })
            .unwrap();

        let switched = handle_set(&s, &json!({ "mode": "po", "byPerson": true })).unwrap();
        assert_eq!(switched["ok"], json!(true));
        assert_eq!(switched["mode"], json!("po"));
        assert_eq!(persisted_mode(&dir.to_string_lossy()), Mode::Po);
        assert_eq!(pending.list().len(), 1, "the decision stays pending");

        let back = handle_set(&s, &json!({ "mode": "dev", "byPerson": true })).unwrap();
        assert_eq!(back["ok"], json!(true));
        assert_eq!(back["mode"], json!("dev"));

        handle_task_started(&s).unwrap();
        let refused = handle_set(&s, &json!({ "mode": "po", "byPerson": true })).unwrap();
        assert_eq!(refused["ok"], json!(false));
        assert_eq!(refused["reason"], json!("task_running"));
        assert_eq!(refused["mode"], json!("dev"), "mode must not have changed");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scenario_3_of_3_a_running_task_blocks_po_to_dev() {
        let s = state();
        let dir = temp_dir("block-task-po-to-dev");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        // Get into PO mode first (no task running yet, so this succeeds).
        handle_set(&s, &json!({ "mode": "po" })).unwrap();

        handle_task_started(&s).unwrap();
        let result = handle_set(&s, &json!({ "mode": "dev" })).unwrap();
        assert_eq!(result["ok"], json!(false));
        assert_eq!(result["reason"], json!("task_running"));
        assert_eq!(result["mode"], json!("po"), "mode must not have changed");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn check_tool_reports_a_refusal_with_the_pointer_in_po_mode() {
        let s = state();
        let dir = temp_dir("check-tool-refused");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        handle_set(&s, &json!({ "mode": "po" })).unwrap();

        let result = handle_check_tool(&s, &json!({ "tool": "pr_open" })).unwrap();
        assert_eq!(result["allowed"], json!(false));
        assert_eq!(result["pointer"], json!("Switch to Dev mode"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn check_tool_reports_allowed_when_the_tool_matches_the_mode() {
        let s = state();
        let dir = temp_dir("check-tool-allowed");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();

        let result = handle_check_tool(&s, &json!({ "tool": "coding_agent_assign" })).unwrap();
        assert_eq!(result["allowed"], json!(true));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn check_tool_refuses_gh_pr_merge_regardless_of_mode() {
        let s = state();
        let dir = temp_dir("check-tool-pr-merge");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();

        let dev_result = handle_check_tool(&s, &json!({ "tool": "pr_merge" })).unwrap();
        assert_eq!(dev_result["allowed"], json!(false));

        handle_set(&s, &json!({ "mode": "po" })).unwrap();
        let po_result = handle_check_tool(&s, &json!({ "tool": "pr_merge" })).unwrap();
        assert_eq!(po_result["allowed"], json!(false));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn check_tool_rejects_an_unknown_tool_string() {
        let s = state();
        let dir = temp_dir("check-tool-unknown");
        handle_init(&s, &json!({ "storagePath": dir.to_string_lossy() })).unwrap();
        let err = handle_check_tool(&s, &json!({ "tool": "delete_everything" })).unwrap_err();
        assert_eq!(err.code, error_codes::INVALID_PARAMS);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn dispatch_ignores_methods_outside_this_namespace() {
        let mut d = dispatch();
        assert!(d("decision/init", &json!({})).is_none());
        assert!(d("ping", &json!({})).is_none());
    }
}
