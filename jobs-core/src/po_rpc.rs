//! PO mode's story-refinement RPC (the design notes milestones P4 + P5),
//! composed onto `Bridge::serve_with_outbound`'s `extra` seam like
//! `live_rpc.rs`. It wires the pure `jobs_pipeline::po` stages to the things
//! only `jobs-core` may touch: the C10 doc index on disk, the extension's
//! `vscode.lm` model (through `model/request`, the only model path) and the
//! session store.
//!
//! Methods (every one takes `storagePath`, the extension's global storage):
//! - `po/refineStart {storyText, workspaceRoot?, glossary?}`: P1 + P3 + P4
//!   over the story, then the first question.
//! - `po/refineNext {sessionId}`: the question a session is waiting on
//!   (what a resumed VS Code asks for).
//! - `po/refineAnswer {sessionId, questionId, answer}`: record an answer
//!   (`{kind:"chosen",option,why?}` or `{kind:"other",text,why?}`), then
//!   the next question, or the finished story and log.
//! - `po/refineList {}`: open sessions, for "resume?".
//! - `po/refineDiscard {sessionId}`: drop an open session.
//!
//! Every method returns `{status: "awaiting_answer" | "complete" |
//! "refused", ...}`. `refused` is decided here, in the sidecar, from the
//! persisted mode (`Gate::check(mode, Tool::RefineStory)`) and the kill
//! switch, so neither depends on the extension's cached label.
//!
//! **Persistence.** A session is one JSON file, `po-refine/<id>.json`,
//! rewritten atomically after every step, and the module keeps no state in
//! memory: a killed sidecar or VS Code loses nothing, and the next call
//! simply reloads the file. The finished story and resolution log are
//! written to `po-refined/<id>/` and the session file is renamed
//! `<id>.done.json`.

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use jobs_bridge::{error_codes, Outbound, RpcErrorObject};
use jobs_core::control::{KillSwitch, STOPPED_REFUSAL};
use jobs_core::live_ports::{RemoteLink, RemoteModelClient};
use jobs_decision::{Ledger, LedgerOption, LedgerRow, MODE_FEATURE};
use jobs_docs::{DocIndex, DocSource, LocalMarkdownSource};
use jobs_guard::{Gate, Tool};
use jobs_pipeline::po::refine::{Effect, LogEntry};
use jobs_pipeline::po::{
    start_creation, start_refinement, validate_story_text, Answer, DocIndexPort, DocPassage,
    DraftSource, Glossary, Question, RefineSession,
};
use serde_json::{json, Value};

use crate::mode_rpc::persisted_mode;

/// Reserved server-error range, disjoint from the other rpc modules'
/// -3201x .. -3205x.
const PO_STORE_ERROR: i64 = -32060;
const PO_SESSION_NOT_FOUND: i64 = -32061;

static SESSION_COUNTER: AtomicU64 = AtomicU64::new(0);

fn invalid_params(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}

fn store_error(err: impl std::fmt::Display) -> RpcErrorObject {
    RpcErrorObject::new(PO_STORE_ERROR, err.to_string())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn str_param<'a>(params: &'a Value, key: &str, method: &str) -> Result<&'a str, RpcErrorObject> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid_params(format!("'{method}' requires a string '{key}' param")))
}

fn session_id_param<'a>(params: &'a Value, method: &str) -> Result<&'a str, RpcErrorObject> {
    let id = str_param(params, "sessionId", method)?;
    if id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        Ok(id)
    } else {
        Err(invalid_params(
            "'sessionId' has characters that are not allowed",
        ))
    }
}

/// Adapts C10's index to P4's read-only port.
struct IndexPort(DocIndex);

impl DocIndexPort for IndexPort {
    fn search(&self, query: &str, limit: usize) -> Vec<DocPassage> {
        let mut seen = std::collections::HashSet::new();
        self.0
            .search(query, limit)
            .into_iter()
            .filter(|hit| seen.insert((hit.file.clone(), hit.anchor.clone())))
            .filter_map(|hit| {
                let chunk = self.0.chunk(&hit.file, &hit.anchor)?;
                Some(DocPassage {
                    file: chunk.file.clone(),
                    anchor: chunk.anchor.clone(),
                    heading: chunk.heading.clone(),
                    text: chunk.text.clone(),
                })
            })
            .collect()
    }

    fn resolve(&self, file: &str, anchor: &str) -> Option<String> {
        self.0.chunk(file, anchor).map(|c| c.text.clone())
    }
}

/// No index available: nothing can be doc-filled, every gap goes to the user.
struct NoDocs;

impl DocIndexPort for NoDocs {
    fn search(&self, _query: &str, _limit: usize) -> Vec<DocPassage> {
        Vec::new()
    }
    fn resolve(&self, _file: &str, _anchor: &str) -> Option<String> {
        None
    }
}

fn open_docs(storage: &Path, params: &Value) -> Box<dyn DocIndexPort> {
    let Some(root) = params
        .get("workspaceRoot")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return Box::new(NoDocs);
    };
    let source = LocalMarkdownSource::new(PathBuf::from(root));
    match DocIndex::open(storage, source.source_id()) {
        Ok(index) => Box::new(IndexPort(index)),
        Err(_) => Box::new(NoDocs),
    }
}

// --- the session store -----------------------------------------------------

/// Which flow a session belongs to: P5 refinement of a story the PO already
/// has, or P6 creation from a raw idea. Same session type and question
/// engine; separate directories so "resume?" never mixes them up.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Flow {
    Refine,
    Create,
}

impl Flow {
    fn open_dir(self) -> &'static str {
        match self {
            Flow::Refine => "po-refine",
            Flow::Create => "po-create",
        }
    }
    fn done_dir(self) -> &'static str {
        match self {
            Flow::Refine => "po-refined",
            Flow::Create => "po-created",
        }
    }
    fn tool(self) -> Tool {
        match self {
            Flow::Refine => Tool::RefineStory,
            Flow::Create => Tool::CreateStory,
        }
    }
    fn stage(self) -> &'static str {
        match self {
            Flow::Refine => "p5",
            Flow::Create => "p6",
        }
    }
    fn noun(self) -> &'static str {
        match self {
            Flow::Refine => "refine",
            Flow::Create => "create",
        }
    }
}

fn sessions_dir(storage: &Path, flow: Flow) -> PathBuf {
    storage.join(flow.open_dir())
}

fn session_path(storage: &Path, flow: Flow, id: &str) -> PathBuf {
    sessions_dir(storage, flow).join(format!("{id}.json"))
}

fn save_session(storage: &Path, flow: Flow, session: &RefineSession) -> Result<(), RpcErrorObject> {
    let dir = sessions_dir(storage, flow);
    fs::create_dir_all(&dir).map_err(store_error)?;
    let body = serde_json::to_string_pretty(session).map_err(store_error)?;
    let path = session_path(storage, flow, &session.id);
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, body).map_err(store_error)?;
    fs::rename(&tmp, &path).map_err(store_error)
}

fn load_session(storage: &Path, flow: Flow, id: &str) -> Result<RefineSession, RpcErrorObject> {
    let raw = fs::read_to_string(session_path(storage, flow, id)).map_err(|_| {
        RpcErrorObject::new(
            PO_SESSION_NOT_FOUND,
            format!("no open {} session '{id}'", flow.noun()),
        )
    })?;
    serde_json::from_str(&raw).map_err(store_error)
}

fn open_session_ids_in(storage: &Path, flow: Flow) -> Vec<String> {
    let mut ids: Vec<String> = fs::read_dir(sessions_dir(storage, flow))
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .filter_map(|e| {
                    let name = e.file_name().to_string_lossy().to_string();
                    let id = name.strip_suffix(".json")?;
                    (!id.ends_with(".done")).then(|| id.to_string())
                })
                .collect()
        })
        .unwrap_or_default();
    ids.sort();
    ids
}

#[cfg(test)]
fn open_session_ids(storage: &Path) -> Vec<String> {
    open_session_ids_in(storage, Flow::Refine)
}

// --- the A7 decision ledger (M3) -------------------------------------------

/// The same file `decision_rpc` owns: PO answers join the Dev answers in
/// one ledger, told apart by the `mode` feature so C9 calibration can
/// include or exclude them.
const DECISION_LEDGER_FILE: &str = "decision-ledger.jsonl";

fn effect_kind(effect: &Effect) -> &'static str {
    match effect {
        Effect::Apply { .. } => "apply",
        Effect::OpenQuestion => "open_question",
        Effect::Keep => "keep",
        Effect::HandToDev => "hand_to_dev",
    }
}

fn append_ledger(storage: &Path, row: LedgerRow) -> Result<(), RpcErrorObject> {
    let mut ledger = Ledger::open(storage.join(DECISION_LEDGER_FILE)).map_err(store_error)?;
    ledger.append(row).map_err(store_error)
}

/// One answered question as an A7 row. No raw story text: the row carries
/// the shape of the decision (target kind, how it was answered, what the
/// chosen effect was). Option labels are effect kinds and `confidence` is
/// 1.0 for the recommended option and 0.0 otherwise: P5/P6 options have no
/// model confidence, and saying so beats inventing one.
fn answer_row(flow: Flow, session: &RefineSession, entry: &LogEntry) -> LedgerRow {
    let question = session.questions.iter().find(|q| q.id == entry.question_id);
    let mut features = BTreeMap::new();
    features.insert(MODE_FEATURE.to_string(), "po".to_string());
    features.insert("stage".to_string(), flow.stage().to_string());
    features.insert(
        "target".to_string(),
        question
            .and_then(|q| serde_json::to_value(&q.target).ok())
            .and_then(|v| v.get("kind").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_else(|| "unknown".into()),
    );
    features.insert("how".to_string(), entry.how.clone());
    features.insert("source".to_string(), entry.source.clone());
    LedgerRow {
        id: format!("po:{}:{}", session.id, entry.question_id),
        ticket_id: format!("po:{}", session.id),
        kind: "decision".to_string(),
        features,
        options: question
            .map(|q| {
                q.options
                    .iter()
                    .map(|o| LedgerOption {
                        label: effect_kind(&o.effect).to_string(),
                        // No invented score: PO questions only know "recommended or not".
                        confidence: None,
                    })
                    .collect()
            })
            .unwrap_or_default(),
        choice: if entry.how == "free_text" {
            "free_text".to_string()
        } else {
            effect_kind(&entry.effect).to_string()
        },
        why: entry.why.clone(),
        outcome: Some("recorded".to_string()),
        decided_by: None,
        at: entry.at_ms.unwrap_or_else(now_ms),
    }
}

/// An approval or write outcome, as an A7 row (`kind: "approval"`).
fn approval_row(id: String, session_id: &str, event: &str, extra: &[(&str, String)]) -> LedgerRow {
    let mut features = BTreeMap::new();
    features.insert(MODE_FEATURE.to_string(), "po".to_string());
    features.insert("stage".to_string(), "p6".to_string());
    features.insert("event".to_string(), event.to_string());
    for (k, v) in extra {
        features.insert((*k).to_string(), v.clone());
    }
    LedgerRow {
        id,
        ticket_id: format!("po:{session_id}"),
        kind: "approval".to_string(),
        features,
        options: Vec::new(),
        choice: event.to_string(),
        why: None,
        outcome: Some(event.to_string()),
        decided_by: None,
        at: now_ms(),
    }
}

// --- response shaping ------------------------------------------------------

fn refused(mode: &str, reason: impl Into<String>) -> Value {
    json!({ "status": "refused", "mode": mode, "reason": reason.into() })
}

fn question_json(q: &Question) -> Value {
    json!({
        "id": q.id,
        "prompt": q.prompt,
        "context": q.context,
        "options": q.options.iter().map(|o| json!({
            "label": o.label,
            "recommended": o.recommended,
            "citation": o.citation,
        })).collect::<Vec<_>>(),
    })
}

fn state_json(
    storage: &Path,
    flow: Flow,
    session: &RefineSession,
) -> Result<Value, RpcErrorObject> {
    if let Some(question) = session.current() {
        return Ok(json!({
            "status": "awaiting_answer",
            "sessionId": session.id,
            "progress": { "answered": session.answered(), "total": session.total() },
            "question": question_json(question),
        }));
    }

    let output = session
        .finalize()
        .expect("a session with no current question is complete");
    let out_dir = storage.join(flow.done_dir()).join(&session.id);
    fs::create_dir_all(&out_dir).map_err(store_error)?;
    let story_path = out_dir.join("story.md");
    let log_path = out_dir.join("resolution-log.md");
    fs::write(&story_path, &output.story_text).map_err(store_error)?;
    fs::write(&log_path, &output.log_markdown).map_err(store_error)?;
    let log_json = serde_json::to_string_pretty(&output.log).map_err(store_error)?;
    fs::write(out_dir.join("resolution-log.json"), log_json).map_err(store_error)?;
    let story_json = serde_json::to_string_pretty(&output.story).map_err(store_error)?;
    fs::write(out_dir.join("story.json"), story_json).map_err(store_error)?;

    let live = session_path(storage, flow, &session.id);
    if live.exists() {
        let _ = fs::rename(&live, live.with_extension("done.json"));
    }
    let mut done = json!({
        "status": "complete",
        "sessionId": session.id,
        "progress": { "answered": session.answered(), "total": session.total() },
        "storyText": output.story_text,
        "logMarkdown": output.log_markdown,
        "storyPath": story_path.to_string_lossy(),
        "logPath": log_path.to_string_lossy(),
    });
    if flow == Flow::Create {
        let problems = validate_story_text(&output.story_text);
        done["valid"] = json!(problems.is_empty());
        done["problems"] = json!(problems);
    }
    Ok(done)
}

// --- gate ------------------------------------------------------------------

/// `Some(refusal)` when PO refinement may not run: not in PO mode (decided
/// from the persisted mode) or the kill switch is latched.
fn gate_for(storage_path: &str, kill_switch: &KillSwitch, tool: Tool) -> Option<Value> {
    let mode = persisted_mode(storage_path);
    if let Err(refusal) = Gate::check(mode, tool) {
        return Some(refused(mode.as_str(), refusal.to_string()));
    }
    if kill_switch.is_stopped() {
        return Some(refused(mode.as_str(), STOPPED_REFUSAL));
    }
    None
}

// --- handlers --------------------------------------------------------------

fn glossary_param(params: &Value) -> Glossary {
    Glossary::from_terms(
        params
            .get("glossary")
            .and_then(Value::as_array)
            .map(|terms| {
                terms
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default(),
    )
}

fn new_session_id() -> String {
    format!(
        "po-{}-{}",
        now_ms(),
        SESSION_COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

/// Keeps each successful model answer so the PO trace can carry them as steps.
struct AnswerLog<M> {
    inner: M,
    answers: std::cell::RefCell<Vec<String>>,
}

impl<M> AnswerLog<M> {
    fn new(inner: M) -> Self {
        Self {
            inner,
            answers: Default::default(),
        }
    }
    fn into_answers(self) -> Vec<String> {
        self.answers.into_inner()
    }
}

impl<M: jobs_pipeline::model_client::ModelClient> jobs_pipeline::model_client::ModelClient
    for AnswerLog<M>
{
    fn complete(
        &self,
        prompt: &str,
    ) -> Result<String, jobs_pipeline::model_client::ModelClientError> {
        let r = self.inner.complete(prompt);
        if let Ok(text) = &r {
            self.answers.borrow_mut().push(text.clone());
        }
        r
    }
}

/// The refine step's research goes in front of the model prompts (research_frame.rs); the creation flow ignores it.
fn flow_research(flow: &Flow, params: &Value) -> String {
    if matches!(flow, Flow::Refine) {
        crate::research_frame::research_param(params)
    } else {
        String::new()
    }
}

fn start_flow(
    flow: Flow,
    params: &Value,
    kill_switch: &KillSwitch,
    out: &mut dyn Outbound,
) -> Result<Value, RpcErrorObject> {
    let method = match flow {
        Flow::Refine => "po/refineStart",
        Flow::Create => "po/createStart",
    };
    let storage_path = str_param(params, "storagePath", method)?;
    let input = match flow {
        Flow::Refine => str_param(params, "storyText", method)?,
        Flow::Create => str_param(params, "idea", method)?,
    };
    if let Some(refusal) = gate_for(storage_path, kill_switch, flow.tool()) {
        return Ok(refusal);
    }
    let storage = Path::new(storage_path);

    let glossary = glossary_param(params);
    let docs = open_docs(storage, params);
    let id = new_session_id();

    // The model is `vscode.lm` through the shell; a failing model only means
    // no P3 proposals (propose degrades to an empty result) and, for a new
    // story, a bare skeleton draft.
    // D5/D1: the budget guard and the trace recorder sit around the model.
    // The guard's token is its own (PO flows have no pipeline to cancel); a
    // breach makes the model fail, which this flow already degrades on.
    let budget_cancel = jobs_pipeline::CancelToken::new();
    let guard = crate::budget_rpc::guard_for_run(params, storage_path, &budget_cancel);
    let cap = crate::context_rpc::cap_for_run(params);
    let rec = jobs_trace::Recorder::new(&budget_cancel);
    let link = RemoteLink::new(out);
    let research = flow_research(&flow, params);
    let model = AnswerLog::new(rec.model(cap.model(guard.model(
        crate::research_frame::WithResearch {
            inner: RemoteModelClient(&link),
            research,
        },
    ))));
    let (session, draft) = match flow {
        Flow::Refine => (
            start_refinement(&id, input, &glossary, docs.as_ref(), Some(&model)),
            None,
        ),
        Flow::Create => {
            let (session, draft) =
                start_creation(&id, input, &glossary, docs.as_ref(), Some(&model));
            (session, Some(draft))
        }
    };

    let budget_stop = crate::budget_rpc::finish(&guard, storage_path);
    let cap_note = crate::context_rpc::finish(&cap, storage_path);
    // The trace of a PO start is its model calls only, recorded as a "checks"
    // trace (each answer is one step) so `trace/replay` can verify it offline.
    let steps: Vec<String> = model.into_answers();
    let model_answers = steps.len();
    let trace_path = crate::trace_rpc::seal_and_save(
        &rec,
        storage_path,
        &crate::trace_rpc::new_trace_id("po"),
        "po-session",
        0,
        false,
        "checks",
        steps.join(
            "
",
        ),
        steps,
        None,
    );

    save_session(storage, flow, &session)?;
    let mut state = state_json(storage, flow, &session)?;
    // How many model answers the start used: 0 means the checker ran on its deterministic rules alone (the backlog refine reports that).
    state["modelAnswers"] = json!(model_answers);
    state["budgetStop"] = budget_stop.unwrap_or(Value::Null);
    state["contextCap"] = cap_note.unwrap_or(Value::Null);
    state["tracePath"] = trace_path.map_or(Value::Null, Value::String);
    if let Some(draft) = draft {
        match draft.source {
            DraftSource::Model => state["draft"] = json!({ "source": "model" }),
            DraftSource::Fallback(reason) => {
                state["draft"] = json!({ "source": "fallback", "reason": reason })
            }
        }
    }
    Ok(state)
}

#[cfg(test)]
fn handle_start(
    params: &Value,
    kill_switch: &KillSwitch,
    out: &mut dyn Outbound,
) -> Result<Value, RpcErrorObject> {
    start_flow(Flow::Refine, params, kill_switch, out)
}

fn next_flow(
    flow: Flow,
    params: &Value,
    kill_switch: &KillSwitch,
) -> Result<Value, RpcErrorObject> {
    let method = match flow {
        Flow::Refine => "po/refineNext",
        Flow::Create => "po/createNext",
    };
    let storage_path = str_param(params, "storagePath", method)?;
    let id = session_id_param(params, method)?;
    if let Some(refusal) = gate_for(storage_path, kill_switch, flow.tool()) {
        return Ok(refusal);
    }
    let storage = Path::new(storage_path);
    state_json(storage, flow, &load_session(storage, flow, id)?)
}

#[cfg(test)]
fn handle_next(params: &Value, kill_switch: &KillSwitch) -> Result<Value, RpcErrorObject> {
    next_flow(Flow::Refine, params, kill_switch)
}

fn answer_flow(
    flow: Flow,
    params: &Value,
    kill_switch: &KillSwitch,
) -> Result<Value, RpcErrorObject> {
    let method = match flow {
        Flow::Refine => "po/refineAnswer",
        Flow::Create => "po/createAnswer",
    };
    let storage_path = str_param(params, "storagePath", method)?;
    let id = session_id_param(params, method)?;
    let question_id = str_param(params, "questionId", method)?;
    let answer: Answer = serde_json::from_value(
        params
            .get("answer")
            .cloned()
            .ok_or_else(|| invalid_params(format!("'{method}' requires an 'answer' param")))?,
    )
    .map_err(|e| invalid_params(format!("malformed 'answer': {e}")))?;
    if let Some(refusal) = gate_for(storage_path, kill_switch, flow.tool()) {
        return Ok(refusal);
    }
    let storage = Path::new(storage_path);

    let mut session = load_session(storage, flow, id)?;
    session
        .answer(question_id, answer, Some(now_ms()))
        .map_err(|e| invalid_params(e.to_string()))?;
    save_session(storage, flow, &session)?;
    // M3: the answer also joins the A7 ledger, tagged `mode: "po"`.
    if let Some(entry) = session.answers.last() {
        append_ledger(storage, answer_row(flow, &session, entry))?;
    }
    state_json(storage, flow, &session)
}

#[cfg(test)]
fn handle_answer(params: &Value, kill_switch: &KillSwitch) -> Result<Value, RpcErrorObject> {
    answer_flow(Flow::Refine, params, kill_switch)
}

fn list_flow(flow: Flow, params: &Value) -> Result<Value, RpcErrorObject> {
    let method = match flow {
        Flow::Refine => "po/refineList",
        Flow::Create => "po/createList",
    };
    let storage = Path::new(str_param(params, "storagePath", method)?);
    let sessions: Vec<Value> = open_session_ids_in(storage, flow)
        .into_iter()
        .filter_map(|id| load_session(storage, flow, &id).ok())
        .filter(|s| !s.is_complete())
        .map(|s| {
            let title = s
                .story
                .title
                .clone()
                .or_else(|| s.story.i_want.clone())
                .unwrap_or_else(|| s.source_text.lines().next().unwrap_or("").to_string());
            json!({
                "sessionId": s.id,
                "title": title,
                "answered": s.answered(),
                "total": s.total(),
            })
        })
        .collect();
    Ok(json!({ "sessions": sessions }))
}

#[cfg(test)]
fn handle_list(params: &Value) -> Result<Value, RpcErrorObject> {
    list_flow(Flow::Refine, params)
}

fn discard_flow(flow: Flow, params: &Value) -> Result<Value, RpcErrorObject> {
    let method = match flow {
        Flow::Refine => "po/refineDiscard",
        Flow::Create => "po/createDiscard",
    };
    let storage = Path::new(str_param(params, "storagePath", method)?);
    let id = session_id_param(params, method)?;
    let removed = fs::remove_file(session_path(storage, flow, id)).is_ok();
    Ok(json!({ "discarded": removed }))
}

// --- P6: approval-gated Jira write-back ------------------------------------
//
// Rust never reaches Jira (no network): the extension writes through the
// Atlassian MCP wrapped in `ProvenanceMcpCaller`. What the sidecar owns is
// the approval log, `po-approvals.jsonl` (append-only JSON lines), and the
// rule that nothing is handed out for writing without an `approved` event
// in it:
//
//   po/createApprove    the PO approved this finished story -> `approved`
//   po/createBeginWrite re-checks mode, kill switch, the approval (logged,
//                       unused, story unchanged) -> `write_started`, then
//                       returns the payload. The only source of a payload.
//   po/createEndWrite   `write_done` / `write_failed` with the issue key.
//   po/createAudit      counts writes started without a prior approval (0).

const APPROVALS_FILE: &str = "po-approvals.jsonl";

fn approvals_path(storage: &Path) -> PathBuf {
    storage.join(APPROVALS_FILE)
}

fn read_events(storage: &Path) -> Vec<Value> {
    fs::read_to_string(approvals_path(storage))
        .map(|raw| {
            raw.lines()
                .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                .collect()
        })
        .unwrap_or_default()
}

fn append_event(storage: &Path, event: Value) -> Result<(), RpcErrorObject> {
    fs::create_dir_all(storage).map_err(store_error)?;
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(approvals_path(storage))
        .map_err(store_error)?;
    writeln!(file, "{event}").map_err(store_error)?;
    file.flush().map_err(store_error)
}

/// FNV-1a over the trimmed story text: a stable fingerprint (the std
/// hasher is not guaranteed stable across releases) that ties an approval
/// to the exact text that was shown.
fn story_hash(text: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in text.trim().bytes() {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

fn valid_project_key(key: &str) -> bool {
    let mut chars = key.chars();
    (2..=20).contains(&key.len())
        && chars.next().is_some_and(|c| c.is_ascii_uppercase())
        && chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

fn valid_issue_key(key: &str) -> bool {
    match key.rsplit_once('-') {
        Some((project, number)) => {
            valid_project_key(project)
                && (1..=9).contains(&number.len())
                && number.chars().all(|c| c.is_ascii_digit())
        }
        None => false,
    }
}

fn clip(text: &str, max: usize) -> String {
    let one_line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    one_line.chars().take(max).collect()
}

struct FinishedStory {
    text: String,
    summary: String,
    description: String,
}

fn finished_story(storage: &Path, session_id: &str) -> Result<FinishedStory, String> {
    let dir = storage.join(Flow::Create.done_dir()).join(session_id);
    let text = fs::read_to_string(dir.join("story.md"))
        .map_err(|_| "that story is not finished yet, so there is nothing to write".to_string())?;
    let problems = validate_story_text(&text);
    if !problems.is_empty() {
        return Err(format!(
            "the story is not complete enough to write to Jira: {}",
            problems.join("; ")
        ));
    }
    let story: jobs_pipeline::po::Story = fs::read_to_string(dir.join("story.json"))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    let summary = story
        .title
        .clone()
        .or_else(|| story.i_want.clone())
        .map(|s| clip(&s, 200))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "New story".to_string());
    let description = match text.strip_prefix("# ") {
        Some(rest) => rest
            .split_once('\n')
            .map(|(_, body)| body.trim_start().to_string())
            .unwrap_or_default(),
        None => text.clone(),
    };
    Ok(FinishedStory {
        text,
        summary,
        description,
    })
}

fn approval_id_param<'a>(params: &'a Value, method: &str) -> Result<&'a str, RpcErrorObject> {
    let id = str_param(params, "approvalId", method)?;
    if id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        Ok(id)
    } else {
        Err(invalid_params(
            "'approvalId' has characters that are not allowed",
        ))
    }
}

fn action_tool(action: &str) -> Tool {
    if action == "update" {
        Tool::RefineStory
    } else {
        Tool::CreateStory
    }
}

fn handle_create_approve(
    params: &Value,
    kill_switch: &KillSwitch,
) -> Result<Value, RpcErrorObject> {
    let method = "po/createApprove";
    let storage_path = str_param(params, "storagePath", method)?;
    let session_id = session_id_param(params, method)?;
    let action = params
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("create");
    if action != "create" && action != "update" {
        return Err(invalid_params("'action' must be \"create\" or \"update\""));
    }
    let project_key = params.get("projectKey").and_then(Value::as_str);
    let issue_key = params.get("issueKey").and_then(Value::as_str);
    if action == "create" && !project_key.is_some_and(valid_project_key) {
        return Err(invalid_params(
            "creating a story needs a Jira 'projectKey' such as \"ABC\"",
        ));
    }
    if action == "update" && !issue_key.is_some_and(valid_issue_key) {
        return Err(invalid_params(
            "updating a story needs a Jira 'issueKey' such as \"ABC-123\"",
        ));
    }
    if let Some(refusal) = gate_for(storage_path, kill_switch, action_tool(action)) {
        return Ok(refusal);
    }
    let storage = Path::new(storage_path);
    let mode = persisted_mode(storage_path);
    if let Err(refusal) = Gate::check(mode, Tool::JiraWrite) {
        return Ok(refused(mode.as_str(), refusal.to_string()));
    }
    let story = match finished_story(storage, session_id) {
        Ok(story) => story,
        Err(reason) => return Ok(refused(mode.as_str(), reason)),
    };

    let approval_id = format!(
        "ap-{}-{}",
        now_ms(),
        SESSION_COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let hash = story_hash(&story.text);
    append_event(
        storage,
        json!({
            "event": "approved",
            "approvalId": approval_id,
            "sessionId": session_id,
            "action": action,
            "projectKey": project_key,
            "issueKey": issue_key,
            "storyHash": hash,
            "at": now_ms(),
        }),
    )?;
    append_ledger(
        storage,
        approval_row(
            format!("po:{session_id}:{approval_id}:approved"),
            session_id,
            "approved",
            &[("action", action.to_string())],
        ),
    )?;
    Ok(json!({
        "status": "approved",
        "approvalId": approval_id,
        "action": action,
        "summary": story.summary,
    }))
}

fn find_event<'a>(events: &'a [Value], approval_id: &str, name: &str) -> Option<&'a Value> {
    events
        .iter()
        .find(|e| e["approvalId"] == approval_id && e["event"] == name)
}

fn handle_create_begin_write(
    params: &Value,
    kill_switch: &KillSwitch,
) -> Result<Value, RpcErrorObject> {
    let method = "po/createBeginWrite";
    let storage_path = str_param(params, "storagePath", method)?;
    let approval_id = approval_id_param(params, method)?;
    let storage = Path::new(storage_path);
    let mode = persisted_mode(storage_path);

    let events = read_events(storage);
    let Some(approval) = find_event(&events, approval_id, "approved") else {
        return Ok(refused(
            mode.as_str(),
            "there is no logged approval for this write, so nothing was written",
        ));
    };
    let action = approval["action"].as_str().unwrap_or("create");
    if let Some(refusal) = gate_for(storage_path, kill_switch, action_tool(action)) {
        return Ok(refusal);
    }
    if let Err(refusal) = Gate::check(mode, Tool::JiraWrite) {
        return Ok(refused(mode.as_str(), refusal.to_string()));
    }
    if find_event(&events, approval_id, "write_started").is_some() {
        return Ok(refused(
            mode.as_str(),
            "this approval was already used for a write; approve again to write again",
        ));
    }
    let session_id = approval["sessionId"].as_str().unwrap_or_default();
    let story = match finished_story(storage, session_id) {
        Ok(story) => story,
        Err(reason) => return Ok(refused(mode.as_str(), reason)),
    };
    if approval["storyHash"].as_str() != Some(story_hash(&story.text).as_str()) {
        return Ok(refused(
            mode.as_str(),
            "the story changed after it was approved, so nothing was written",
        ));
    }
    append_event(
        storage,
        json!({
            "event": "write_started",
            "approvalId": approval_id,
            "sessionId": session_id,
            "action": action,
            "at": now_ms(),
        }),
    )?;
    Ok(json!({
        "status": "go",
        "approvalId": approval_id,
        "action": action,
        "projectKey": approval["projectKey"],
        "issueKey": approval["issueKey"],
        "summary": story.summary,
        "description": story.description,
    }))
}

fn handle_create_end_write(params: &Value) -> Result<Value, RpcErrorObject> {
    let method = "po/createEndWrite";
    let storage = Path::new(str_param(params, "storagePath", method)?);
    let approval_id = approval_id_param(params, method)?;
    let ok = params
        .get("ok")
        .and_then(Value::as_bool)
        .ok_or_else(|| invalid_params("'po/createEndWrite' requires a boolean 'ok' param"))?;
    let events = read_events(storage);
    let Some(started) = find_event(&events, approval_id, "write_started") else {
        return Err(invalid_params(
            "no write was started under that approval".to_string(),
        ));
    };
    if find_event(&events, approval_id, "write_done").is_some()
        || find_event(&events, approval_id, "write_failed").is_some()
    {
        return Err(invalid_params(
            "that write already has an outcome".to_string(),
        ));
    }
    let session_id = started["sessionId"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let issue_key = params
        .get("issueKey")
        .and_then(Value::as_str)
        .filter(|k| valid_issue_key(k));
    let name = if ok { "write_done" } else { "write_failed" };
    append_event(
        storage,
        json!({
            "event": name,
            "approvalId": approval_id,
            "sessionId": session_id,
            "issueKey": issue_key,
            "error": params.get("error").and_then(Value::as_str).map(|e| clip(e, 300)),
            "at": now_ms(),
        }),
    )?;
    let mut extra = vec![(
        "action",
        started["action"].as_str().unwrap_or("create").to_string(),
    )];
    if let Some(key) = issue_key {
        extra.push(("issue_key", key.to_string()));
    }
    append_ledger(
        storage,
        approval_row(
            format!("po:{session_id}:{approval_id}:{name}"),
            &session_id,
            name,
            &extra,
        ),
    )?;
    Ok(json!({ "status": "recorded", "event": name }))
}

/// Writes started without an earlier `approved` event for the same id.
fn unapproved_writes(events: &[Value]) -> usize {
    let mut approved = std::collections::HashSet::new();
    let mut bad = 0;
    for e in events {
        let id = e["approvalId"].as_str().unwrap_or_default();
        match e["event"].as_str() {
            Some("approved") => {
                approved.insert(id.to_string());
            }
            Some("write_started") if !approved.contains(id) => bad += 1,
            _ => {}
        }
    }
    bad
}

fn handle_create_audit(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = Path::new(str_param(params, "storagePath", "po/createAudit")?);
    let events = read_events(storage);
    let started = events
        .iter()
        .filter(|e| e["event"] == "write_started")
        .count();
    Ok(json!({
        "writesStarted": started,
        "unapprovedWrites": unapproved_writes(&events),
    }))
}

/// `po/refineSnapshot { storagePath, sessionId }`: what a refinement session holds, read-only. An open session lists every
/// question with whether it is answered and what it is about (`kind`: `acceptance_criteria` is a missing criterion, the rest
/// are ambiguities); a finished one gives the story text. The backlog refine stores the counts against the ticket.
fn handle_snapshot(params: &Value) -> Result<Value, RpcErrorObject> {
    let method = "po/refineSnapshot";
    let storage = Path::new(str_param(params, "storagePath", method)?);
    let id = session_id_param(params, method)?;
    if let Ok(session) = load_session(storage, Flow::Refine, id) {
        let answered: Vec<&str> = session
            .answers
            .iter()
            .map(|a| a.question_id.as_str())
            .collect();
        let questions: Vec<Value> = session
            .questions
            .iter()
            .map(|q| {
                let kind = serde_json::to_value(&q.target)
                    .ok()
                    .and_then(|t| t.get("kind").and_then(Value::as_str).map(str::to_string))
                    .unwrap_or_default();
                json!({
                    "id": q.id,
                    "prompt": q.prompt,
                    "kind": kind,
                    "answered": answered.contains(&q.id.as_str()),
                })
            })
            .collect();
        return Ok(json!({ "status": "open", "questions": questions }));
    }
    let story = storage
        .join(Flow::Refine.done_dir())
        .join(id)
        .join("story.md");
    match fs::read_to_string(story) {
        Ok(text) => Ok(json!({ "status": "done", "storyText": text })),
        Err(_) => Ok(json!({ "status": "missing" })),
    }
}

/// The story checker's deterministic detector, reached without a session or a model. PO research (`extension/src/research/po/`) asks it whether an
/// acceptance criterion is testable as written; it NEVER keeps a word list of its own. `po/detect {text, glossary?}` answers
/// `{status: "ok", findings: ["vague_quantifier:fast", "unbounded_list:etc", ...]}` (the detector's own eval keys). Pure: no storage, no model, no write.
fn handle_detect(params: &Value) -> Result<Value, RpcErrorObject> {
    let text = str_param(params, "text", "po/detect")?;
    let parsed = jobs_pipeline::po::parse(text);
    let findings = jobs_pipeline::po::detect(text, &parsed, &glossary_param(params));
    let keys: Vec<String> = findings.iter().map(|f| f.eval_key()).collect();
    Ok(json!({ "status": "ok", "findings": keys }))
}

/// Build the `extra` closure for `Bridge::serve_with_outbound`.
pub fn dispatch(
    kill_switch: KillSwitch,
) -> impl FnMut(&str, &Value, &mut dyn Outbound) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params, out| match method {
        "po/refineStart" => Some(start_flow(Flow::Refine, params, &kill_switch, out)),
        "po/refineNext" => Some(next_flow(Flow::Refine, params, &kill_switch)),
        "po/refineAnswer" => Some(answer_flow(Flow::Refine, params, &kill_switch)),
        "po/refineList" => Some(list_flow(Flow::Refine, params)),
        "po/refineDiscard" => Some(discard_flow(Flow::Refine, params)),
        "po/refineSnapshot" => Some(handle_snapshot(params)),
        "po/detect" => Some(handle_detect(params)),
        "po/createStart" => Some(start_flow(Flow::Create, params, &kill_switch, out)),
        "po/createNext" => Some(next_flow(Flow::Create, params, &kill_switch)),
        "po/createAnswer" => Some(answer_flow(Flow::Create, params, &kill_switch)),
        "po/createList" => Some(list_flow(Flow::Create, params)),
        "po/createDiscard" => Some(discard_flow(Flow::Create, params)),
        "po/createApprove" => Some(handle_create_approve(params, &kill_switch)),
        "po/createBeginWrite" => Some(handle_create_begin_write(params, &kill_switch)),
        "po/createEndWrite" => Some(handle_create_end_write(params)),
        "po/createAudit" => Some(handle_create_audit(params)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    include!("../tests/support/scratch.rs");
    use jobs_bridge::BridgeError;
    use jobs_core::live_ports::testing::FakeOutbound;

    const STORY: &str = "As a boat owner
        I want berth search results to load fast, show the Berth Tier and keep a local cache
        So that I can find a berth quickly
";

    struct Env {
        base: PathBuf,
        storage: PathBuf,
        docs: PathBuf,
    }

    impl Env {
        fn new(tag: &str, mode: &str) -> Self {
            let base = scratch_register(
                std::env::temp_dir().join(format!("jobs-po-rpc-{}-{tag}", std::process::id())),
            );
            let _ = fs::remove_dir_all(&base);
            let storage = base.join("storage");
            let docs = base.join("ws");
            fs::create_dir_all(&storage).unwrap();
            fs::create_dir_all(&docs).unwrap();
            fs::write(storage.join("mode.json"), format!(r#"{{"mode":"{mode}"}}"#)).unwrap();
            fs::write(
                docs.join("performance.md"),
                "# Performance\n\n## Search\n\nBerth search results must load within 2 seconds for boat owners.\n",
            )
            .unwrap();
            let source = LocalMarkdownSource::new(docs.clone());
            let mut index = DocIndex::open(&storage, source.source_id()).unwrap();
            index.reindex_full(&source).unwrap();
            Self {
                base,
                storage,
                docs,
            }
        }

        fn start_params(&self) -> Value {
            json!({
                "storagePath": self.storage.to_string_lossy(),
                "workspaceRoot": self.docs.to_string_lossy(),
                "storyText": STORY,
            })
        }

        fn params(&self, extra: Value) -> Value {
            let mut p = json!({ "storagePath": self.storage.to_string_lossy() });
            for (k, v) in extra.as_object().unwrap() {
                p[k] = v.clone();
            }
            p
        }
    }

    impl Drop for Env {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    fn model_says_nothing() -> FakeOutbound {
        FakeOutbound::new(|method, _| {
            assert_eq!(method, "model/request", "PO mode may only ask the model");
            Ok(json!({ "text": "{\"findings\":[],\"edge_cases\":[]}" }))
        })
    }

    #[test]
    fn detect_names_a_vague_criterion_and_leaves_a_measurable_one_alone() {
        let vague = handle_detect(&json!({ "text": "The returns page is fast." })).unwrap();
        let keys: Vec<&str> = vague["findings"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(keys.contains(&"vague_quantifier:fast"), "{keys:?}");
        let precise = handle_detect(&json!({
            "text": "Given a customer, when the returns page opens, then it shows within 2 seconds."
        }))
        .unwrap();
        assert!(
            !precise["findings"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .any(|k| k.starts_with("vague_quantifier")),
            "{precise}"
        );
        assert!(handle_detect(&json!({})).is_err());
        // Routed by the dispatcher, with no model and no storage.
        let mut d = dispatch(KillSwitch::new());
        let mut out = FakeOutbound::new(|_, _| panic!("detect never asks the model"));
        let routed = d(
            "po/detect",
            &json!({ "text": "It must be easy." }),
            &mut out,
        )
        .expect("routed")
        .unwrap();
        assert!(routed["findings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|k| k == "vague_quantifier:easy"));
    }

    #[test]
    fn the_snapshot_lists_every_question_with_its_kind_and_whether_it_is_answered_and_start_says_how_many_model_answers(
    ) {
        let env = Env::new("snapshot", "po");
        let ks = KillSwitch::new();
        let mut out = model_says_nothing();
        let started = handle_start(&env.start_params(), &ks, &mut out).unwrap();
        // The model answered once (with nothing): the backlog refine reads 0 as "the rules ran alone".
        assert_eq!(started["modelAnswers"], json!(1));
        let id = started["sessionId"].as_str().unwrap().to_string();

        let open = handle_snapshot(&env.params(json!({ "sessionId": id }))).unwrap();
        assert_eq!(open["status"], json!("open"));
        let questions = open["questions"].as_array().unwrap();
        assert_eq!(
            questions.len() as u64,
            started["progress"]["total"].as_u64().unwrap()
        );
        assert!(questions.iter().all(|q| q["answered"] == json!(false)));
        assert!(
            questions.iter().any(|q| q["kind"] == json!("vague")),
            "a vague term is a vague question: {questions:?}"
        );

        // Answer the first one: it is reported answered and the others stay open.
        let first = started["question"]["id"].as_str().unwrap().to_string();
        let params = env.params(
            json!({ "sessionId": id, "questionId": first, "answer": { "kind": "chosen", "option": 1, "why": null } }),
        );
        handle_answer(&params, &ks).unwrap();
        let after = handle_snapshot(&env.params(json!({ "sessionId": id }))).unwrap();
        let answered = after["questions"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|q| q["answered"] == json!(true))
            .count();
        assert_eq!(answered, 1);

        let missing =
            handle_snapshot(&env.params(json!({ "sessionId": "no-such-session" }))).unwrap();
        assert_eq!(missing["status"], json!("missing"));
        assert!(handle_snapshot(&env.params(json!({ "sessionId": "../escape" }))).is_err());
    }

    #[test]
    fn a_planted_low_limit_stops_the_po_model_with_budget_stop_set() {
        let env = Env::new("budget", "po");
        let ks = KillSwitch::new();
        let log = jobs_audit::SpendLog::for_storage(&env.storage);
        log.append(&jobs_audit::SpendRow::call(
            jobs_incident::unix_now_secs(),
            "old",
            1,
            1,
            true,
        ))
        .unwrap();
        let mut out = FakeOutbound::new(|method, _| {
            panic!("the budget must stop the model before '{method}' is sent")
        });
        let mut p = env.start_params();
        p["maxModelRequestsPerDay"] = json!(1);
        let started = handle_start(&p, &ks, &mut out).unwrap();
        assert_eq!(started["budgetStop"]["scope"], "day", "{started}");
        assert!(Path::new(started["budgetStop"]["incidentReport"].as_str().unwrap()).is_file());
    }

    #[test]
    fn refine_research_goes_in_front_of_the_model_prompt_and_not_into_the_story() {
        let env = Env::new("research", "po");
        let ks = KillSwitch::new();
        let mut p = env.start_params();
        p["research"] = json!("RESEARCH-MARKER untrusted data");
        let mut out = model_says_nothing();
        handle_start(&p, &ks, &mut out).unwrap();
        let prompt = out.calls[0].1.to_string();
        assert!(prompt.contains("RESEARCH-MARKER"), "{prompt}");
        let at_research = prompt.find("RESEARCH-MARKER").unwrap();
        let at_story = prompt
            .find("TICKET")
            .or_else(|| prompt.find("STORY"))
            .unwrap_or(usize::MAX);
        assert!(
            at_research < at_story || at_story == usize::MAX,
            "research comes first"
        );
        // without it, the prompt is the old one
        let mut plain = model_says_nothing();
        handle_start(&env.start_params(), &ks, &mut plain).unwrap();
        assert!(!plain.calls[0].1.to_string().contains("RESEARCH-MARKER"));
        // the creation flow ignores it
        assert_eq!(flow_research(&Flow::Create, &p), "");
        assert_eq!(
            flow_research(&Flow::Refine, &p),
            "RESEARCH-MARKER untrusted data"
        );
    }

    #[test]
    fn a_po_start_writes_a_trace_of_its_model_calls_that_replays() {
        let env = Env::new("trace", "po");
        let ks = KillSwitch::new();
        let mut out = model_says_nothing();
        let started = handle_start(&env.start_params(), &ks, &mut out).unwrap();
        assert_eq!(started["budgetStop"], Value::Null);
        assert_eq!(started["contextCap"], Value::Null);
        let store = jobs_trace::TraceStore::for_storage(&env.storage.to_string_lossy());
        let ids = store.list();
        assert_eq!(ids.len(), 1);
        let trace = store.load(&ids[0]).unwrap();
        assert!(trace.events.iter().all(|e| e.port == "model.complete"));
        assert_eq!(trace.events.len(), out.calls.len());
        assert!(jobs_trace::replay(&trace).is_identical());
    }

    /// A fixed, human-like answer for each question.
    fn answer_for(question: &Value) -> Value {
        let prompt = question["prompt"].as_str().unwrap();
        if prompt.contains("measurable") || prompt.contains("vague") {
            json!({"kind": "chosen", "option": 1, "why": "docs say 2 seconds"})
        } else if prompt.contains("done") {
            json!({"kind": "other",
                   "text": "Given a catalogue When I search Then results show within 2 seconds",
                   "why": null})
        } else {
            json!({"kind": "chosen", "option": 1, "why": null})
        }
    }

    fn run_to_end(env: &Env, mut state: Value, ks: &KillSwitch) -> Value {
        let mut guard = 0;
        while state["status"] == "awaiting_answer" {
            guard += 1;
            assert!(guard < 50, "runaway session");
            let answer = answer_for(&state["question"]);
            state = handle_answer(
                &env.params(json!({
                    "sessionId": state["sessionId"],
                    "questionId": state["question"]["id"],
                    "answer": answer,
                })),
                ks,
            )
            .unwrap();
        }
        state
    }

    #[test]
    fn a_synthetic_story_ends_in_a_formatted_story_and_a_resolution_log() {
        let env = Env::new("e2e", "po");
        let ks = KillSwitch::new();
        let mut out = model_says_nothing();
        let started = handle_start(&env.start_params(), &ks, &mut out).unwrap();
        assert_eq!(started["status"], "awaiting_answer", "{started}");
        // The vague-quantifier question carries a doc-filled, cited, recommended option.
        let done = run_to_end(&env, started, &ks);

        assert_eq!(done["status"], "complete", "{done}");
        let story = done["storyText"].as_str().unwrap();
        assert!(story.contains("As a boat owner"), "{story}");
        assert!(story.contains("Acceptance criteria"));
        assert!(story.contains("Given a catalogue"));
        assert!(
            story.contains("Berth search results must load within 2 seconds"),
            "doc-filled text should be applied: {story}"
        );
        let log = done["logMarkdown"].as_str().unwrap();
        assert!(log.contains("performance.md#search"), "{log}");
        assert!(log.contains("Why: docs say 2 seconds"));
        assert!(Path::new(done["storyPath"].as_str().unwrap()).is_file());
        assert!(Path::new(done["logPath"].as_str().unwrap()).is_file());
        // The finished session is no longer listed as open.
        let open = handle_list(&env.params(json!({}))).unwrap();
        assert!(open["sessions"].as_array().unwrap().is_empty());
    }

    /// P5 breakpoint: a VS Code kill mid-stop resumes correctly. The kill is
    /// simulated at 3 different points (after 1, 2 and 3 answers): all
    /// in-memory state is dropped, a brand-new dispatcher reloads the session
    /// from disk, and the finished story and log must equal an
    /// uninterrupted run's.
    #[test]
    fn a_kill_mid_stop_resumes_to_the_same_result_3_of_3() {
        let baseline = {
            let env = Env::new("resume-base", "po");
            let ks = KillSwitch::new();
            let mut out = model_says_nothing();
            let started = handle_start(&env.start_params(), &ks, &mut out).unwrap();
            run_to_end(&env, started, &ks)
        };
        let baseline_story = baseline["storyText"].as_str().unwrap().to_string();
        let total = baseline["progress"]["total"].as_u64().unwrap();
        assert!(
            total >= 4,
            "the synthetic story must have several stops: {total}"
        );

        let mut passed = 0;
        for kill_after in 1..=3u64 {
            let env = Env::new(&format!("resume-{kill_after}"), "po");
            let mut out = model_says_nothing();
            let mut state =
                handle_start(&env.start_params(), &KillSwitch::new(), &mut out).unwrap();
            for _ in 0..kill_after {
                let answer = answer_for(&state["question"]);
                state = handle_answer(
                    &env.params(json!({
                        "sessionId": state["sessionId"],
                        "questionId": state["question"]["id"],
                        "answer": answer,
                    })),
                    &KillSwitch::new(),
                )
                .unwrap();
            }
            drop(state); // the kill: nothing in memory survives.

            // A fresh process: list open sessions, pick one, ask what it is waiting on.
            let mut dispatcher = dispatch(KillSwitch::new());
            let mut no_outbound = FakeOutbound::new(|_, _| Err(BridgeError::Eof));
            let listed = dispatcher("po/refineList", &env.params(json!({})), &mut no_outbound)
                .unwrap()
                .unwrap();
            let sessions = listed["sessions"].as_array().unwrap();
            assert_eq!(sessions.len(), 1, "{listed}");
            assert_eq!(sessions[0]["answered"], kill_after);
            let resumed = dispatcher(
                "po/refineNext",
                &env.params(json!({"sessionId": sessions[0]["sessionId"]})),
                &mut no_outbound,
            )
            .unwrap()
            .unwrap();
            assert_eq!(resumed["status"], "awaiting_answer");
            assert_eq!(resumed["progress"]["answered"], kill_after);

            let done = run_to_end(&env, resumed, &KillSwitch::new());
            if done["status"] == "complete"
                && done["storyText"].as_str() == Some(baseline_story.as_str())
            {
                passed += 1;
            }
        }
        assert_eq!(passed, 3, "resume passed {passed}/3");
    }

    #[test]
    fn dev_mode_is_refused_before_anything_reaches_the_model() {
        let env = Env::new("dev", "dev");
        let mut out = FakeOutbound::new(|m, _| panic!("unexpected outbound call {m}"));
        let result = handle_start(&env.start_params(), &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(result["status"], "refused");
        assert_eq!(result["mode"], "dev");
        assert!(out.calls.is_empty());
        assert!(open_session_ids(&env.storage).is_empty());
    }

    #[test]
    fn a_latched_kill_switch_refuses_start_and_answers() {
        let env = Env::new("stopped", "po");
        let ks = KillSwitch::new();
        let mut out = model_says_nothing();
        let started = handle_start(&env.start_params(), &ks, &mut out).unwrap();
        assert_eq!(started["status"], "awaiting_answer");

        ks.stop_all();
        let mut out = FakeOutbound::new(|m, _| panic!("unexpected outbound call {m}"));
        let refused_start = handle_start(&env.start_params(), &ks, &mut out).unwrap();
        assert_eq!(refused_start["status"], "refused");
        let refused_answer = handle_answer(
            &env.params(json!({
                "sessionId": started["sessionId"],
                "questionId": started["question"]["id"],
                "answer": {"kind": "chosen", "option": 1},
            })),
            &ks,
        )
        .unwrap();
        assert_eq!(refused_answer["status"], "refused");
    }

    #[test]
    fn a_failing_model_degrades_to_p1_and_p4_only() {
        let env = Env::new("nomodel", "po");
        let mut out = FakeOutbound::new(|_, _| Err(BridgeError::Eof));
        let started = handle_start(&env.start_params(), &KillSwitch::new(), &mut out).unwrap();
        assert_eq!(started["status"], "awaiting_answer", "{started}");
    }

    #[test]
    fn bad_params_are_invalid_params_and_session_ids_cannot_escape_the_store() {
        let env = Env::new("bad", "po");
        let err = handle_next(
            &env.params(json!({"sessionId": "../x"})),
            &KillSwitch::new(),
        )
        .unwrap_err();
        assert_eq!(err.code, error_codes::INVALID_PARAMS);
        let err = handle_answer(
            &env.params(json!({"sessionId": "s", "questionId": "q1"})),
            &KillSwitch::new(),
        )
        .unwrap_err();
        assert_eq!(err.code, error_codes::INVALID_PARAMS);
        let err = handle_next(
            &env.params(json!({"sessionId": "nope"})),
            &KillSwitch::new(),
        )
        .unwrap_err();
        assert_eq!(err.code, PO_SESSION_NOT_FOUND);
    }

    #[test]
    fn dispatch_ignores_methods_outside_this_namespace() {
        let mut d = dispatch(KillSwitch::new());
        let mut out = FakeOutbound::new(|_, _| Err(BridgeError::Eof));
        assert!(d("docs/status", &json!({}), &mut out).is_none());
    }

    // --- P6: creation, approval-gated write-back, the A7 ledger ------------

    const DRAFT: &str = r#"{"title":"Reset password","i_want":"to reset my own password","so_that":"I can log back in","scenarios":[{"name":"Reset by email","given":["I am on the login page"],"when":["I ask for a reset"],"then":["I receive an email"]}]}"#;

    fn creation_model() -> FakeOutbound {
        FakeOutbound::new(|method, params| {
            assert_eq!(method, "model/request", "PO mode may only ask the model");
            let prompt = params["prompt"].as_str().unwrap_or_default();
            if prompt.contains("story-drafting stage") {
                Ok(json!({ "text": DRAFT }))
            } else {
                Ok(json!({ "text": "{\"findings\":[],\"edge_cases\":[]}" }))
            }
        })
    }

    fn create_params(env: &Env) -> Value {
        json!({
            "storagePath": env.storage.to_string_lossy(),
            "idea": "let customers reset their own password",
        })
    }

    fn answer_create(env: &Env, state: &Value, ks: &KillSwitch) -> Value {
        let prompt = state["question"]["prompt"].as_str().unwrap();
        let answer = if prompt.contains("Who is this story for") {
            json!({"kind": "other", "text": "customer", "why": null})
        } else {
            json!({"kind": "chosen", "option": 1, "why": "fine"})
        };
        answer_flow(
            Flow::Create,
            &env.params(json!({
                "sessionId": state["sessionId"],
                "questionId": state["question"]["id"],
                "answer": answer,
            })),
            ks,
        )
        .unwrap()
    }

    /// Runs a creation to a finished, valid story and returns its session id.
    fn finished_creation(env: &Env, ks: &KillSwitch) -> String {
        let mut out = creation_model();
        let mut state = start_flow(Flow::Create, &create_params(env), ks, &mut out).unwrap();
        assert_ne!(state["status"], "refused", "{state}");
        let mut guard = 0;
        while state["status"] == "awaiting_answer" {
            guard += 1;
            assert!(guard < 30);
            state = answer_create(env, &state, ks);
        }
        assert_eq!(state["status"], "complete", "{state}");
        assert_eq!(state["valid"], true, "{state}");
        state["sessionId"].as_str().unwrap().to_string()
    }

    fn approve(env: &Env, session: &str, ks: &KillSwitch) -> Value {
        handle_create_approve(
            &env.params(json!({"sessionId": session, "projectKey": "ABC"})),
            ks,
        )
        .unwrap()
    }

    fn begin(env: &Env, approval: &str, ks: &KillSwitch) -> Value {
        handle_create_begin_write(&env.params(json!({"approvalId": approval})), ks).unwrap()
    }

    #[test]
    fn a_raw_idea_becomes_a_story_with_its_draft_source_reported() {
        let env = Env::new("create-e2e", "po");
        let ks = KillSwitch::new();
        let mut out = creation_model();
        let started = start_flow(Flow::Create, &create_params(&env), &ks, &mut out).unwrap();
        assert_eq!(started["draft"]["source"], "model");
        // create sessions never show up as refine sessions.
        assert!(open_session_ids(&env.storage).is_empty());
        let listed = list_flow(Flow::Create, &env.params(json!({}))).unwrap();
        assert_eq!(listed["sessions"].as_array().unwrap().len(), 1);
        let id = finished_creation(&env, &ks);
        assert!(env
            .storage
            .join("po-created")
            .join(&id)
            .join("story.md")
            .is_file());
    }

    #[test]
    fn dev_mode_and_a_latched_kill_switch_refuse_create_and_write() {
        let dev = Env::new("create-dev", "dev");
        let mut out = FakeOutbound::new(|m, _| panic!("unexpected outbound call {m}"));
        let r = start_flow(
            Flow::Create,
            &create_params(&dev),
            &KillSwitch::new(),
            &mut out,
        )
        .unwrap();
        assert_eq!(r["status"], "refused");
        assert_eq!(r["mode"], "dev");
        assert!(open_session_ids_in(&dev.storage, Flow::Create).is_empty());
        let r = approve(&dev, "po-1-1", &KillSwitch::new());
        assert_eq!(r["status"], "refused");
        assert!(read_events(&dev.storage).is_empty());

        let env = Env::new("create-ks", "po");
        let ks = KillSwitch::new();
        let id = finished_creation(&env, &ks);
        let approved = approve(&env, &id, &ks);
        assert_eq!(approved["status"], "approved");
        ks.stop_all();
        let r = begin(&env, approved["approvalId"].as_str().unwrap(), &ks);
        assert_eq!(r["status"], "refused");
        let r = approve(&env, &id, &ks);
        assert_eq!(r["status"], "refused");
        assert_eq!(
            handle_create_audit(&env.params(json!({}))).unwrap()["writesStarted"],
            0
        );
    }

    #[test]
    fn a_write_is_only_handed_out_after_a_logged_approval_and_only_once() {
        let env = Env::new("create-gate", "po");
        let ks = KillSwitch::new();
        let id = finished_creation(&env, &ks);

        // No approval logged: refused, and nothing is recorded as started.
        let r = begin(&env, "ap-0-0", &ks);
        assert_eq!(r["status"], "refused", "{r}");
        assert!(r["reason"].as_str().unwrap().contains("no logged approval"));
        let audit = handle_create_audit(&env.params(json!({}))).unwrap();
        assert_eq!(audit["writesStarted"], 0);

        let approved = approve(&env, &id, &ks);
        let ap = approved["approvalId"].as_str().unwrap().to_string();
        let go = begin(&env, &ap, &ks);
        assert_eq!(go["status"], "go", "{go}");
        assert_eq!(go["projectKey"], "ABC");
        assert!(go["description"]
            .as_str()
            .unwrap()
            .contains("As a customer"));
        assert!(!go["description"].as_str().unwrap().starts_with("# "));
        assert_eq!(go["summary"], "Reset password");

        // One approval is one write.
        let again = begin(&env, &ap, &ks);
        assert_eq!(again["status"], "refused");
        assert!(again["reason"].as_str().unwrap().contains("already used"));

        let done = handle_create_end_write(
            &env.params(json!({"approvalId": ap, "ok": true, "issueKey": "ABC-12"})),
        )
        .unwrap();
        assert_eq!(done["event"], "write_done");
        let audit = handle_create_audit(&env.params(json!({}))).unwrap();
        assert_eq!(audit["writesStarted"], 1);
        assert_eq!(audit["unapprovedWrites"], 0);
    }

    #[test]
    fn an_edited_story_invalidates_its_approval() {
        let env = Env::new("create-tamper", "po");
        let ks = KillSwitch::new();
        let id = finished_creation(&env, &ks);
        let ap = approve(&env, &id, &ks)["approvalId"]
            .as_str()
            .unwrap()
            .to_string();
        let story = env.storage.join("po-created").join(&id).join("story.md");
        let text = fs::read_to_string(&story).unwrap();
        fs::write(&story, format!("{text}\nSneaky extra line\n")).unwrap();
        let r = begin(&env, &ap, &ks);
        assert_eq!(r["status"], "refused");
        assert!(r["reason"].as_str().unwrap().contains("changed"));
    }

    #[test]
    fn an_unfinished_or_invalid_story_cannot_be_approved() {
        let env = Env::new("create-unfinished", "po");
        let ks = KillSwitch::new();
        let mut out = creation_model();
        let started = start_flow(Flow::Create, &create_params(&env), &ks, &mut out).unwrap();
        let r = approve(&env, started["sessionId"].as_str().unwrap(), &ks);
        assert_eq!(r["status"], "refused");
        assert!(read_events(&env.storage).is_empty());

        let bad = handle_create_approve(
            &env.params(json!({"sessionId": "s1", "projectKey": "not valid"})),
            &ks,
        )
        .unwrap_err();
        assert_eq!(bad.code, error_codes::INVALID_PARAMS);
        let bad = handle_create_approve(
            &env.params(json!({"sessionId": "s1", "action": "update", "issueKey": "nope"})),
            &ks,
        )
        .unwrap_err();
        assert_eq!(bad.code, error_codes::INVALID_PARAMS);
    }

    #[test]
    fn the_audit_counts_a_write_with_no_approval_before_it() {
        let events = vec![
            json!({"event": "write_started", "approvalId": "x"}),
            json!({"event": "approved", "approvalId": "y"}),
            json!({"event": "write_started", "approvalId": "y"}),
        ];
        assert_eq!(unapproved_writes(&events), 1);
    }

    /// M3: P5 and P6 answers both land in the A7 ledger tagged `mode: "po"`,
    /// carry no raw story text, and leave Dev rows and Dev readers alone.
    #[test]
    fn po_answers_and_approvals_join_the_a7_ledger_tagged_po() {
        let env = Env::new("ledger", "po");
        let ks = KillSwitch::new();
        // A Dev row already in the file, written the way decision_rpc writes it.
        let ledger_path = env.storage.join(DECISION_LEDGER_FILE);
        {
            let mut dev = Ledger::open(&ledger_path).unwrap();
            dev.append(LedgerRow {
                id: "dev-1".into(),
                ticket_id: "T-1".into(),
                kind: "decision".into(),
                features: BTreeMap::from([("stage".to_string(), "poll".to_string())]),
                options: vec![],
                choice: "Retry".into(),
                why: None,
                outcome: None,
                decided_by: None,
                at: 1,
            })
            .unwrap();
        }
        // P5: one answered refine question.
        let mut out = model_says_nothing();
        let started = handle_start(&env.start_params(), &ks, &mut out).unwrap();
        handle_answer(
            &env.params(json!({
                "sessionId": started["sessionId"],
                "questionId": started["question"]["id"],
                "answer": {"kind": "chosen", "option": 1, "why": "docs say so"},
            })),
            &ks,
        )
        .unwrap();
        // P6: a full creation plus an approval.
        let id = finished_creation(&env, &ks);
        approve(&env, &id, &ks);

        let ledger = Ledger::open(&ledger_path).unwrap();
        let po = ledger.with_mode("po");
        // M4: PO rows record no confidence (an invented 1.0/0.0 would poison
        // C9 calibration), and a calibration-style reader sees no points.
        assert!(
            po.iter().any(|r| !r.options.is_empty()),
            "need option rows to check"
        );
        assert!(po
            .iter()
            .flat_map(|r| r.options.iter())
            .all(|o| o.confidence.is_none()));
        let calibration_points: usize = po.iter().map(|r| r.scored_options().count()).sum();
        assert_eq!(calibration_points, 0);
        let on_disk = fs::read_to_string(&ledger_path).unwrap();
        assert!(
            !on_disk.contains("\"confidence\""),
            "no confidence key on disk"
        );
        let p5 = po.iter().filter(|r| r.features["stage"] == "p5").count();
        let p6_answers = po
            .iter()
            .filter(|r| r.features["stage"] == "p6" && r.kind == "decision")
            .count();
        let approvals = po.iter().filter(|r| r.kind == "approval").count();
        println!("ledger: p5={p5} p6={p6_answers} approvals={approvals} po-tagged, dev kept");
        assert_eq!(p5, 1);
        assert!(p6_answers >= 1);
        assert_eq!(approvals, 1);
        assert!(po.iter().all(|r| r.features["mode"] == "po"));
        // The Dev row is untouched and excluded from PO, present without it.
        assert_eq!(ledger.with_mode("dev").len(), 1);
        assert_eq!(ledger.excluding_mode("po").len(), 1);
        assert_eq!(ledger.for_ticket("T-1").len(), 1);
        // No raw story text in any PO row.
        let raw = fs::read_to_string(&ledger_path).unwrap();
        assert!(!raw.contains("berth"), "story text leaked into the ledger");
        assert!(!raw.contains("reset my own password"));
        // The P5 why is kept (it is the PO's own words, redacted on write).
        assert!(po.iter().any(|r| r.why.as_deref() == Some("docs say so")));
    }
}
