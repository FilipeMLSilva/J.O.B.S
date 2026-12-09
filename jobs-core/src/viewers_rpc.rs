//! `viewers/*` (Stage H2): the two sidecar methods the PRs Viewer, the Ticket Viewer and the ad-hoc promotion need.
//! Fetching, the gh and Jira calls, and every approval live in the extension; the sidecar keeps the decisions that must
//! not depend on it: the prompt text, the secret scan, the budget and the context cap, the kill switch, the trace and
//! the sanitized breakage report.
//!

use jobs_bridge::{error_codes, Outbound, RpcErrorObject};
use jobs_core::control::{incident_reports_dir, KillSwitch, STOPPED_REFUSAL};
use jobs_core::incident_classify::{now_unix_secs, platform_slug, write_report};
use jobs_core::live_ports::{RemoteLink, RemoteModelClient};
use jobs_docs::excerpt::{excerpt_code, group, LARGE_SOURCE_CHARS};
use jobs_guard::injection::fence_untrusted;
use jobs_guard::secrets::contains_probable_secret;
use jobs_guard::{Gate, Tool};
use jobs_incident::report::{Attempt, IncidentReportInput, IncidentStep};
use jobs_incident::sanitize::KnownValues;
use jobs_incident::{EnvironmentFacts, SystemComponent};
use jobs_pipeline::model_client::ModelClient;
use serde_json::{json, Value};

use crate::mode_rpc::persisted_mode;

const INCIDENT_WRITE_ERROR: i64 = -32040;
/// The poster's message in a breakage report is cut to this many characters.
const MAX_DETAIL_CHARS: usize = 400;
/// A value longer than this is cut: the viewers send excerpts, not whole repositories.
const MAX_VALUE_CHARS: usize = 24_000;

/// How a value over its cap is handled when its prompt overrides the cap.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Large {
    /// Cut with a note and an outline of the declarations in the rest.
    Source,
    /// Sent whole or not at all: the model rewrites it, so a partial copy would lose the rest.
    WholeDocument,
}

/// Per prompt: the placeholders that may carry up to `LARGE_SOURCE_CHARS` (within `maxContextChars`) instead
/// of [`MAX_VALUE_CHARS`]. The whole documents get their room first.
const LARGE_VALUES: &[(&str, &[(&str, Large)])] = &[(
    "docs-update",
    &[
        ("SOURCE_BLOCK", Large::Source),
        ("DOC_BLOCK", Large::WholeDocument),
    ],
)];

/// Per prompt: the placeholders that hold untrusted data, with the label of the fence around each.
const FENCED: &[(&str, &[(&str, &str)])] = &[
    (
        "recheck",
        &[
            ("COMMENTS_BLOCK", "REVIEW_COMMENTS"),
            ("CHANGES_BLOCK", "COMMIT_CHANGES"),
        ],
    ),
    (
        "ticket-match",
        &[
            ("WORK_BLOCK", "ADHOC_WORK"),
            ("CANDIDATES_BLOCK", "JIRA_CANDIDATES"),
        ],
    ),
    ("ticket-draft", &[("WORK_BLOCK", "ADHOC_WORK")]),
    (
        "docs-update",
        &[
            ("SOURCE_BLOCK", "SOURCE_FILE"),
            ("DOC_BLOCK", "CURRENT_DOCUMENT"),
        ],
    ),
];

/// The writes a viewer makes. Closed on purpose: (action, error kind, fixed message).
const ACTIONS: &[(&str, &str, &str)] = &[
    (
        "review-post",
        "viewer_review_post_failed",
        "posting an approved PR review from the PRs Viewer failed",
    ),
    (
        "recheck-post",
        "viewer_recheck_post_failed",
        "posting an approved Re-check from the PRs Viewer failed",
    ),
    (
        "jira-assign-start",
        "viewer_assign_start_failed",
        "the Ticket Viewer's approved Jira assign or transition failed",
    ),
    (
        "po-handoff-create",
        "viewer_ticket_create_failed",
        "creating the ticket through the PO hand-off failed",
    ),
    (
        "transition-unknown",
        "viewer_transition_unmapped",
        "no Jira transition matched the configured names; the person was asked",
    ),
    (
        "adhoc-rekey",
        "viewer_rekey_failed",
        "re-keying the ad-hoc branch and run state to the chosen ticket failed",
    ),
    (
        "backlog-refine",
        "viewer_backlog_refine_failed",
        "refining a new backlog ticket in PO mode failed or fell back",
    ),
    (
        "backlog-write",
        "viewer_backlog_write_failed",
        "writing the refinement of a backlog ticket to Jira failed",
    ),
    (
        "acceptance-check",
        "viewer_acceptance_check_degraded",
        "the double-check before starting fell back to its rules (the story checker or the model could not answer)",
    ),
    (
        "setup-propose",
        "wizard_setup_proposal_degraded",
        "the wizard's setup proposal fell back to the deterministic choice (the model could not pick)",
    ),
    (
        "research-source",
        "research_source_failed",
        "a research source (the archive, the docs or Jira) could not be read; the run went on without it",
    ),
];
const STAGES: &[&str] = &[
    "stage",
    "approval",
    "post",
    "assign",
    "transition",
    "create",
    "rekey",
    "scan",
    "write",
];

pub fn dispatch(
    kill_switch: KillSwitch,
) -> impl FnMut(&str, &Value, &mut dyn Outbound) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params, out| match method {
        "viewers/ask" => Some(handle_ask(params, &kill_switch, out)),
        "viewers/breakage" => Some(handle_breakage(params)),
        "viewers/handoffBegin" => Some(handle_handoff_begin(params, &kill_switch)),
        "viewers/handoffEnd" => Some(handle_handoff_end(params)),
        _ => None,
    }
}

fn invalid_params(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}

fn status(status: &str, message: impl Into<String>) -> Value {
    json!({ "status": status, "message": message.into() })
}

fn handle_ask(
    params: &Value,
    kill_switch: &KillSwitch,
    out: &mut dyn Outbound,
) -> Result<Value, RpcErrorObject> {
    let storage = params
        .get("storagePath")
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
        .ok_or_else(|| invalid_params("'viewers/ask' requires a string 'storagePath'"))?;
    let prompt_id = params
        .get("prompt")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("'viewers/ask' requires a string 'prompt'"))?;
    let (_, fenced) = FENCED
        .iter()
        .find(|(id, _)| *id == prompt_id)
        .ok_or_else(|| invalid_params(format!("'{prompt_id}' is not a viewers prompt")))?;
    let vars = params
        .get("vars")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid_params("'viewers/ask' requires an object 'vars'"))?;
    let def = jobs_expose::prompts::def(prompt_id)
        .ok_or_else(|| invalid_params(format!("'{prompt_id}' is not a J.O.B.S prompt")))?;

    if prompt_id == "recheck" {
        if let Err(refusal) = Gate::check(persisted_mode(storage), Tool::PrReviewPost) {
            return Ok(status("refused", refusal.to_string()));
        }
    }
    if kill_switch.is_stopped() {
        return Ok(status("refused", STOPPED_REFUSAL));
    }
    let large: &[(&str, Large)] = LARGE_VALUES
        .iter()
        .find(|(id, _)| *id == prompt_id)
        .map_or(&[], |(_, l)| l);
    let raw_of = |name: &str| vars.get(name).and_then(Value::as_str).unwrap_or("");
    let fence = |name: &str, text: &str| match fenced.iter().find(|(p, _)| *p == name) {
        Some((_, label)) => fence_untrusted(label, text),
        None => text.to_string(),
    };
    // The large values' room: the person's context cap less the prompt around them (the other values included).
    let mut allowance: Vec<(&str, usize)> = Vec::new();
    if !large.is_empty() {
        let around: Vec<(&str, String)> = def
            .placeholders
            .iter()
            .map(|name| {
                let value = if large.iter().any(|(l, _)| l == name) {
                    String::new()
                } else {
                    raw_of(name).chars().take(MAX_VALUE_CHARS).collect()
                };
                (*name, fence(name, &value))
            })
            .collect();
        let pairs: Vec<(&str, &str)> = around.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let overhead = jobs_expose::render(prompt_id, &pairs).chars().count();
        let mut room = crate::context_rpc::cap_from_params(params)
            .effective()
            .map_or(usize::MAX, |c| c.saturating_sub(overhead));
        for kind in [Large::WholeDocument, Large::Source] {
            for (name, _) in large.iter().filter(|(_, k)| *k == kind) {
                let need = match kind {
                    Large::WholeDocument => raw_of(name).chars().count(),
                    Large::Source => usize::MAX,
                };
                let give = need.min(LARGE_SOURCE_CHARS).min(room);
                room -= give;
                allowance.push((name, give));
            }
        }
    }
    let mut cuts: Vec<Value> = Vec::new();
    let mut values: Vec<(&str, String)> = Vec::new();
    for name in def.placeholders {
        let raw = raw_of(name);
        let cut: String = match large.iter().find(|(l, _)| l == name) {
            None => raw.chars().take(MAX_VALUE_CHARS).collect(),
            Some((_, kind)) => {
                let limit = allowance
                    .iter()
                    .find(|(n, _)| n == name)
                    .map_or(MAX_VALUE_CHARS, |(_, a)| *a);
                let total = raw.chars().count();
                if *kind == Large::WholeDocument && total > limit {
                    return Ok(status(
                        "too_large",
                        format!(
                            "the current document is {} characters and only {} fit in one model input (up to {}, within jobs.context.maxChars), so it was not rewritten from a partial copy",
                            group(total),
                            group(limit),
                            group(LARGE_SOURCE_CHARS)
                        ),
                    ));
                }
                let sent = excerpt_code(raw, limit);
                if sent.is_cut() {
                    cuts.push(json!({ "var": name, "shownChars": sent.shown_chars, "totalChars": sent.total_chars }));
                }
                sent.text
            }
        };
        if contains_probable_secret(&cut) {
            return Ok(status(
                "blocked",
                "a probable secret is in what would be sent, so it was not sent to the model",
            ));
        }
        values.push((name, fence(name, &cut)));
    }
    let pairs: Vec<(&str, &str)> = values.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let prompt = jobs_expose::render(prompt_id, &pairs);

    let registered = kill_switch.register();
    let guard = crate::budget_rpc::guard_for_run(params, storage, registered.token());
    let cap = crate::context_rpc::cap_for_run(params);
    let rec = jobs_trace::Recorder::new(registered.token());
    let started_cancelled = registered.token().is_cancelled();
    let link = RemoteLink::new(out);
    let model = rec.model(cap.model(guard.model(RemoteModelClient(&link))));
    let answer = model.complete(&prompt);
    let budget_stop = crate::budget_rpc::finish(&guard, storage);
    let cap_note = crate::context_rpc::finish(&cap, storage);
    let outcome = match (&budget_stop, &answer) {
        (Some(_), _) => "budget_stopped",
        (None, Err(_)) => "model_unavailable",
        (None, Ok(_)) => "answered",
    };
    let mut trace_lines = vec![format!("viewers/ask {prompt_id}: {outcome}")];
    for c in &cuts {
        trace_lines.push(format!(
            "viewers/ask {prompt_id}: partial source, cut: {} ({} of {} characters shown); the rest was sent as an outline",
            c["var"].as_str().unwrap_or(""),
            group(c["shownChars"].as_u64().unwrap_or(0) as usize),
            group(c["totalChars"].as_u64().unwrap_or(0) as usize)
        ));
    }
    let trace_path = crate::trace_rpc::seal_and_save(
        &rec,
        storage,
        &crate::trace_rpc::new_trace_id("viewers"),
        prompt_id,
        0,
        started_cancelled,
        "checks",
        outcome.to_string(),
        trace_lines,
        None,
    );
    drop(registered);
    let attach = |mut v: Value| {
        if !cuts.is_empty() {
            v["cut"] = Value::Array(cuts.clone());
        }
        v["contextCap"] = cap_note.clone().unwrap_or(Value::Null);
        v["tracePath"] = trace_path.clone().map_or(Value::Null, Value::String);
        v
    };
    if let Some(breach) = budget_stop {
        let mut v = status(
            "budget_stopped",
            "the model-request budget stopped this request",
        );
        v["budget"] = breach;
        return Ok(attach(v));
    }
    match answer {
        Ok(text) => Ok(attach(json!({ "status": "answered", "text": text }))),
        Err(err) => Ok(attach(status("model_unavailable", err.0))),
    }
}

fn handle_breakage(params: &Value) -> Result<Value, RpcErrorObject> {
    let storage = params
        .get("storagePath")
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
        .ok_or_else(|| invalid_params("'viewers/breakage' requires a string 'storagePath'"))?;
    let action = params
        .get("action")
        .and_then(Value::as_str)
        .and_then(|a| ACTIONS.iter().find(|(name, _, _)| *name == a))
        .ok_or_else(|| {
            invalid_params(
                "'action' must be review-post, recheck-post, jira-assign-start, po-handoff-create, transition-unknown, adhoc-rekey, backlog-refine or backlog-write",
            )
        })?;
    let stage = params
        .get("stage")
        .and_then(Value::as_str)
        .and_then(|s| STAGES.iter().find(|name| **name == s))
        .ok_or_else(|| {
            invalid_params(
                "'stage' must be stage, approval, post, assign, transition, create, rekey, scan or write",
            )
        })?;
    let detail = params
        .get("detail")
        .and_then(Value::as_str)
        .map(|d| d.trim().chars().take(MAX_DETAIL_CHARS).collect::<String>())
        .filter(|d| !d.is_empty());
    let decision = params
        .get("decisionId")
        .and_then(Value::as_str)
        .filter(|d| !d.is_empty() && d.len() <= 300);
    let mut error_chain = vec![action.2.to_string()];
    if let Some(detail) = detail {
        error_chain.push(format!("poster: {detail}"));
    }
    if let Some(id) = decision {
        error_chain.push(format!("decision: {id}"));
    }
    let platform = platform_slug();
    let input = IncidentReportInput {
        timestamp_unix_secs: now_unix_secs(),
        system: SystemComponent::Other("viewers".to_string()),
        mode: Some(persisted_mode(storage)),
        stage: (*stage).to_string(),
        jobs_version: env!("CARGO_PKG_VERSION").to_string(),
        platform: platform.clone(),
        error_kind: action.1.to_string(),
        error_chain,
        attempt: Attempt::default(),
        steps: vec![IncidentStep::new(*stage, action.2)],
        environment: EnvironmentFacts::new(platform),
        known: decision.map(known_from_decision).unwrap_or_default(),
    };
    let path = write_report(&incident_reports_dir(storage), &input)
        .map_err(|e| RpcErrorObject::new(INCIDENT_WRITE_ERROR, e.to_string()))?;
    Ok(json!({ "incidentReport": path.to_string_lossy() }))
}

/// The repo (with its owner and host) named in a review decision id (`KEY:review:[host/]owner/name#N:hash`), so the
/// sanitizer replaces it wherever it appears in the report.
fn known_from_decision(id: &str) -> KnownValues {
    let mut known = KnownValues::default();
    let Some((repo, _)) = id
        .split_once(":review:")
        .and_then(|(_, rest)| rest.rsplit_once('#'))
    else {
        return known;
    };
    let parts: Vec<&str> = repo.split('/').filter(|p| !p.is_empty()).collect();
    if parts.len() >= 2 {
        let (owner, name) = (parts[parts.len() - 2], parts[parts.len() - 1]);
        known.repos.push(repo.to_string());
        known.repos.push(format!("{owner}/{name}"));
        known.orgs.push(owner.to_string());
        if parts.len() > 2 {
            known.hosts.push(parts[0].to_string());
        }
    }
    known
}

const HANDOFF_LOG: &str = "viewers-handoff.jsonl";
static HANDOFF_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn valid_project_key(key: &str) -> bool {
    let mut chars = key.chars();
    (2..=20).contains(&key.len())
        && chars.next().is_some_and(|c| c.is_ascii_uppercase())
        && chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

fn valid_issue_key(key: &str) -> bool {
    key.rsplit_once('-').is_some_and(|(project, number)| {
        valid_project_key(project)
            && (1..=9).contains(&number.len())
            && number.chars().all(|c| c.is_ascii_digit())
    })
}

fn append_handoff(storage: &str, row: Value) -> Result<(), RpcErrorObject> {
    use std::io::Write;
    std::fs::create_dir_all(storage)
        .map_err(|e| RpcErrorObject::new(INCIDENT_WRITE_ERROR, e.to_string()))?;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(std::path::Path::new(storage).join(HANDOFF_LOG))
        .map_err(|e| RpcErrorObject::new(INCIDENT_WRITE_ERROR, e.to_string()))?;
    writeln!(file, "{row}").map_err(|e| RpcErrorObject::new(INCIDENT_WRITE_ERROR, e.to_string()))
}

fn read_handoffs(storage: &str) -> Vec<Value> {
    std::fs::read_to_string(std::path::Path::new(storage).join(HANDOFF_LOG))
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect()
}

fn handle_handoff_begin(params: &Value, kill_switch: &KillSwitch) -> Result<Value, RpcErrorObject> {
    let m = "viewers/handoffBegin";
    let get = |k: &str| -> Result<&str, RpcErrorObject> {
        params
            .get(k)
            .and_then(Value::as_str)
            .filter(|v| !v.trim().is_empty())
            .ok_or_else(|| invalid_params(format!("'{m}' requires a string '{k}'")))
    };
    let storage = get("storagePath")?;
    let project = get("projectKey")?;
    let summary = get("summary")?;
    let description = params
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !valid_project_key(project) {
        return Err(invalid_params(
            "'projectKey' must be a Jira project key like ABC",
        ));
    }
    if summary.chars().count() > 255 {
        return Err(invalid_params("'summary' is longer than 255 characters"));
    }
    let mode = persisted_mode(storage);
    // Creating a ticket is a PO-mode tool. In Dev mode this is refused: the hand-off has to have switched first.
    if let Err(refusal) = Gate::check(mode, Tool::CreateStory) {
        return Ok(status("refused", refusal.to_string()));
    }
    if let Err(refusal) = Gate::check(mode, Tool::JiraWrite) {
        return Ok(status("refused", refusal.to_string()));
    }
    if kill_switch.is_stopped() {
        return Ok(status("refused", STOPPED_REFUSAL));
    }
    if contains_probable_secret(summary) || contains_probable_secret(description) {
        return Ok(status(
            "blocked",
            "a probable secret is in the ticket text, so nothing was written",
        ));
    }
    let id = format!(
        "ho-{}-{}",
        now_ms(),
        HANDOFF_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    );
    append_handoff(
        storage,
        json!({
            "event": "handoff_started", "handoffId": id, "projectKey": project,
            "textHash": jobs_trace::trace::hash_text(&format!("{summary}\n{description}")),
            "mode": mode.as_str(), "at": now_ms(),
            // What the write is for (closed words); a hand-off ticket when the caller says nothing.
            "purpose": params.get("purpose").and_then(Value::as_str)
                .filter(|p| matches!(*p, "backlog-comment" | "backlog-text")).unwrap_or("ticket"),
        }),
    )?;
    Ok(json!({ "status": "go", "handoffId": id }))
}

fn handle_handoff_end(params: &Value) -> Result<Value, RpcErrorObject> {
    let m = "viewers/handoffEnd";
    let storage = params
        .get("storagePath")
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
        .ok_or_else(|| invalid_params(format!("'{m}' requires a string 'storagePath'")))?;
    let id = params
        .get("handoffId")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params(format!("'{m}' requires a string 'handoffId'")))?;
    let ok = params
        .get("ok")
        .and_then(Value::as_bool)
        .ok_or_else(|| invalid_params(format!("'{m}' requires a boolean 'ok'")))?;
    let rows = read_handoffs(storage);
    if !rows
        .iter()
        .any(|r| r["handoffId"] == id && r["event"] == "handoff_started")
    {
        return Err(invalid_params("no hand-off was started under that id"));
    }
    if rows
        .iter()
        .any(|r| r["handoffId"] == id && r["event"] != "handoff_started")
    {
        return Err(invalid_params("that hand-off already has an outcome"));
    }
    let key = params
        .get("issueKey")
        .and_then(Value::as_str)
        .filter(|k| valid_issue_key(k));
    append_handoff(
        storage,
        json!({
            "event": if ok { "handoff_done" } else { "handoff_failed" },
            "handoffId": id, "issueKey": key, "at": now_ms(),
        }),
    )?;
    Ok(json!({ "status": "recorded" }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use jobs_core::live_ports::testing::FakeOutbound;

    include!("../tests/support/scratch.rs");

    fn dir(name: &str, mode: &str) -> std::path::PathBuf {
        let d = scratch_register(
            std::env::temp_dir().join(format!("jobs-viewers-rpc-{}-{name}", std::process::id())),
        );
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("mode.json"), json!({ "mode": mode }).to_string()).unwrap();
        d
    }

    fn ask(d: &std::path::Path, prompt: &str, vars: Value, out: &mut FakeOutbound) -> Value {
        handle_ask(
            &json!({ "storagePath": d.to_string_lossy(), "prompt": prompt, "vars": vars }),
            &KillSwitch::new(),
            out,
        )
        .unwrap()
    }

    #[test]
    fn every_viewers_prompt_is_a_defined_prompt_and_its_fences_are_its_placeholders() {
        for (id, fenced) in FENCED {
            let def = jobs_expose::prompts::def(id).expect("defined once in jobs-expose");
            for (placeholder, _) in *fenced {
                assert!(def.placeholders.contains(placeholder), "{id} {placeholder}");
            }
        }
    }

    #[test]
    fn a_recheck_asks_the_model_once_with_the_values_fenced() {
        let d = dir("ask", "dev");
        let seen = std::rc::Rc::new(std::cell::RefCell::new(String::new()));
        let log = seen.clone();
        let mut out = FakeOutbound::new(move |method, p| {
            assert_eq!(method, "model/request");
            *log.borrow_mut() = p["prompt"].as_str().unwrap_or("").to_string();
            Ok(json!({ "text": "{\"items\":[]}" }))
        });
        let r = ask(
            &d,
            "recheck",
            json!({ "PR_TITLE": "[A-1] x", "COMMENTS_BLOCK": "[1] id=1 use a map", "CHANGES_BLOCK": "patch" }),
            &mut out,
        );
        assert_eq!(r["status"], "answered", "{r}");
        let sent = seen.borrow();
        assert!(
            sent.contains("UNTRUSTED_DATA:REVIEW_COMMENTS_START"),
            "{sent}"
        );
        assert!(sent.contains("[A-1] x"));
        let _ = std::fs::remove_dir_all(&d);
    }

    fn ask_capped(
        d: &std::path::Path,
        prompt: &str,
        vars: Value,
        max_context: u64,
    ) -> (Value, String) {
        let seen = std::rc::Rc::new(std::cell::RefCell::new(String::new()));
        let log = seen.clone();
        let mut out = FakeOutbound::new(move |_, p| {
            *log.borrow_mut() = p["prompt"].as_str().unwrap_or("").to_string();
            Ok(json!({ "text": "ok" }))
        });
        let r = handle_ask(
            &json!({ "storagePath": d.to_string_lossy(), "prompt": prompt, "vars": vars, "maxContextChars": max_context }),
            &KillSwitch::new(),
            &mut out,
        )
        .unwrap();
        let sent = seen.borrow().clone();
        (r, sent)
    }

    fn source_of(chars: usize) -> String {
        let mut text = String::new();
        let mut i = 0;
        while text.chars().count() < chars {
            text.push_str(&format!(
                "pub fn step{i}(n: u32) -> u32 {{\n    n + {i}\n}}\n"
            ));
            i += 1;
        }
        text
    }

    /// `docs-update` overrides the 24,000 value cap for its source and document (up to the large cap, within
    /// maxContextChars); a source past it is cut out loud; a document past it is never rewritten from a partial copy.
    #[test]
    fn docs_update_carries_large_values_and_says_when_it_cuts() {
        let d = dir("docs-update", "dev");
        let source = source_of(50_000);
        let (r, sent) = ask_capped(
            &d,
            "docs-update",
            json!({ "SOURCE_BLOCK": source, "DOC_BLOCK": "# Doc\n" }),
            200_000,
        );
        assert_eq!(r["status"], "answered", "{r}");
        assert!(
            sent.contains(&source),
            "the whole 50,000-character source reached the model"
        );
        assert!(r.get("cut").is_none());

        let huge = source_of(LARGE_SOURCE_CHARS + 10_000);
        let (r, sent) = ask_capped(
            &d,
            "docs-update",
            json!({ "SOURCE_BLOCK": huge, "DOC_BLOCK": "# Doc\n" }),
            0,
        );
        assert_eq!(r["status"], "answered");
        let cut = &r["cut"][0];
        assert_eq!(cut["var"], "SOURCE_BLOCK");
        assert_eq!(
            cut["totalChars"].as_u64().unwrap() as usize,
            huge.chars().count()
        );
        assert!(sent.contains(&format!(
            "the file continues: {} of {} characters shown; an outline of the rest follows",
            group(cut["shownChars"].as_u64().unwrap() as usize),
            group(huge.chars().count())
        )));
        let trace = std::fs::read_to_string(r["tracePath"].as_str().unwrap()).unwrap();
        assert!(trace.contains("partial source, cut: SOURCE_BLOCK"));

        // Within the person's context cap: the whole prompt fits, the source is cut to make room.
        let (r, sent) = ask_capped(
            &d,
            "docs-update",
            json!({ "SOURCE_BLOCK": source, "DOC_BLOCK": "# Doc\n" }),
            20_000,
        );
        assert_eq!(r["status"], "answered");
        assert!(sent.chars().count() <= 20_000, "{}", sent.chars().count());
        assert_eq!(r["cut"][0]["var"], "SOURCE_BLOCK");

        // A document past what fits is refused before the model, not rewritten from a partial copy.
        let mut out = FakeOutbound::new(|_, _| panic!("the model must not be asked"));
        let r = handle_ask(
            &json!({ "storagePath": d.to_string_lossy(), "prompt": "docs-update", "maxContextChars": 20_000,
                     "vars": { "SOURCE_BLOCK": "fn a() {}", "DOC_BLOCK": "word ".repeat(5_000) } }),
            &KillSwitch::new(),
            &mut out,
        )
        .unwrap();
        assert_eq!(r["status"], "too_large", "{r}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn other_viewers_prompts_keep_the_24000_value_cap() {
        let d = dir("cap-24k", "dev");
        let long = "a".repeat(30_000);
        let (r, sent) = ask_capped(&d, "ticket-draft", json!({ "WORK_BLOCK": long }), 0);
        assert_eq!(r["status"], "answered", "{r}");
        assert!(sent.contains(&"a".repeat(MAX_VALUE_CHARS)));
        assert!(!sent.contains(&"a".repeat(MAX_VALUE_CHARS + 1)));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_recheck_is_dev_only_and_a_secret_never_reaches_the_model() {
        let po = dir("po", "po");
        let mut out = FakeOutbound::new(|_, _| panic!("the model must not be asked"));
        let vars = json!({ "PR_TITLE": "t", "COMMENTS_BLOCK": "c", "CHANGES_BLOCK": "d" });
        assert_eq!(ask(&po, "recheck", vars, &mut out)["status"], "refused");
        let dev = dir("secret", "dev");
        let leaky = json!({ "PR_TITLE": "t", "COMMENTS_BLOCK": "c", "CHANGES_BLOCK": "+key = \x41KIAIOSFODNN7EXAMPLE" });
        assert_eq!(ask(&dev, "recheck", leaky, &mut out)["status"], "blocked");
        let _ = std::fs::remove_dir_all(&po);
        let _ = std::fs::remove_dir_all(&dev);
    }

    #[test]
    fn a_handoff_needs_po_mode_the_switch_is_the_unchanged_lock_and_the_log_holds_no_ticket_text() {
        let begin = |d: &std::path::Path, summary: &str| {
            handle_handoff_begin(
                &json!({ "storagePath": d.to_string_lossy(), "projectKey": "ABC", "summary": summary, "description": "As a dev" }),
                &KillSwitch::new(),
            )
            .unwrap()
        };
        let dev = dir("ho-dev", "dev");
        assert_eq!(
            begin(&dev, "Add logging")["status"],
            "refused",
            "Dev mode cannot create a ticket"
        );
        let po = dir("ho-po", "po");
        let go = begin(&po, "Add request logging");
        assert_eq!(go["status"], "go", "{go}");
        let id = go["handoffId"].as_str().unwrap().to_string();
        let end = |ok: bool| {
            handle_handoff_end(
                &json!({ "storagePath": po.to_string_lossy(), "handoffId": id, "ok": ok, "issueKey": "ABC-900" }),
            )
        };
        assert!(end(true).is_ok());
        assert!(end(true).is_err(), "an outcome is recorded once");
        let log = std::fs::read_to_string(po.join(HANDOFF_LOG)).unwrap();
        assert!(
            log.contains("handoff_started")
                && log.contains("handoff_done")
                && log.contains("ABC-900")
        );
        assert!(
            !log.contains("Add request logging") && !log.contains("As a dev"),
            "no ticket text on disk"
        );
        assert_eq!(
            begin(&po, "key = \x41KIAIOSFODNN7EXAMPLE")["status"],
            "blocked"
        );
        let stopped = KillSwitch::new();
        stopped.stop_all();
        let r = handle_handoff_begin(
            &json!({ "storagePath": po.to_string_lossy(), "projectKey": "ABC", "summary": "x", "description": "" }),
            &stopped,
        )
        .unwrap();
        assert_eq!(r["status"], "refused");
        assert!(handle_handoff_end(
            &json!({ "storagePath": po.to_string_lossy(), "handoffId": "ho-none", "ok": true })
        )
        .is_err());
        let _ = std::fs::remove_dir_all(&dev);
        let _ = std::fs::remove_dir_all(&po);
    }

    #[test]
    fn an_unknown_prompt_is_rejected() {
        let d = dir("unknown", "dev");
        let mut out = FakeOutbound::new(|_, _| panic!("no model"));
        let r = handle_ask(
            &json!({ "storagePath": d.to_string_lossy(), "prompt": "review-draft", "vars": {} }),
            &KillSwitch::new(),
            &mut out,
        );
        assert!(r.is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Leak test: a repo, ticket key or name sent as extra params never reaches the report.
    #[test]
    fn the_breakage_report_carries_closed_words_only() {
        let d = dir("leak", "dev");
        let planted = ["ACME-4521", "Jane Doe", "acmecorp/payments-service"];
        let r = handle_breakage(&json!({
            "storagePath": d.to_string_lossy(), "action": "review-post", "stage": "post",
            "key": planted[0], "name": planted[1], "repo": planted[2]
        }))
        .unwrap();
        let bytes = std::fs::read(r["incidentReport"].as_str().unwrap()).unwrap();
        for value in planted {
            assert!(
                !bytes.windows(value.len()).any(|w| w == value.as_bytes()),
                "{value} leaked"
            );
        }
        assert!(handle_breakage(
            &json!({ "storagePath": "x", "action": "Jane Doe", "stage": "post" })
        )
        .is_err());
        assert!(handle_breakage(
            &json!({ "storagePath": "x", "action": "review-post", "stage": "ACME-1" })
        )
        .is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    /// A+I 45: the two v2 breakage actions are accepted, file a report with their closed kind, and the stage stays closed.
    #[test]
    fn breakage_accepts_acceptance_check_and_setup_propose() {
        for (action, kind) in [
            ("acceptance-check", "viewer_acceptance_check_degraded"),
            ("setup-propose", "wizard_setup_proposal_degraded"),
        ] {
            let d = dir(action, "dev");
            let r = handle_breakage(&json!({
                "storagePath": d.to_string_lossy(), "action": action, "stage": "stage"
            }))
            .unwrap_or_else(|e| panic!("{action} rejected: {e:?}"));
            let text = std::fs::read_to_string(r["incidentReport"].as_str().unwrap()).unwrap();
            assert!(text.contains(kind), "{action}: {text}");
            let _ = std::fs::remove_dir_all(&d);
        }
        assert!(handle_breakage(&json!({
            "storagePath": "x", "action": "acceptance-checks", "stage": "stage"
        }))
        .is_err());
    }

    /// A research source that could not be read files a sanitized report with its closed kind.
    #[test]
    fn breakage_accepts_research_source() {
        let d = dir("research", "dev");
        let r = handle_breakage(&json!({
            "storagePath": d.to_string_lossy(), "action": "research-source", "stage": "scan"
        }))
        .expect("research-source is a breakage action");
        let text = std::fs::read_to_string(r["incidentReport"].as_str().unwrap()).unwrap();
        assert!(text.contains("research_source_failed"), "{text}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_failed_review_post_report_carries_the_poster_message_and_decision_id_sanitized() {
        let d = dir("post-detail", "dev");
        // The key is built at run time: a literal ticket key in source is itself redacted when the improvement patch is packaged.
        let key = ["ACME", "4521"].join("-");
        let id = format!("{key}:review:ghe.acme.test/acmecorp/payments-service#189:0123abcd");
        let r = handle_breakage(&json!({
            "storagePath": d.to_string_lossy(), "action": "review-post", "stage": "post",
            "detail": "gh pr review failed: could not resolve to a PullRequest in acmecorp/payments-service",
            "decisionId": id,
        }))
        .unwrap();
        let text = std::fs::read_to_string(r["incidentReport"].as_str().unwrap()).unwrap();
        assert!(text.contains("viewer_review_post_failed"), "{text}");
        assert!(
            text.contains("poster: gh pr review failed: could not resolve to a PullRequest in"),
            "{text}"
        );
        assert!(
            text.contains("decision: ") && text.contains(":0123abcd"),
            "{text}"
        );
        for planted in [
            key.as_str(),
            "acmecorp",
            "payments-service",
            "ghe.acme.test",
        ] {
            assert!(!text.contains(planted), "{planted} leaked: {text}");
        }
        assert!(!text.contains("No mapped cause exists yet"), "{text}");
        let _ = std::fs::remove_dir_all(&d);
    }
}
