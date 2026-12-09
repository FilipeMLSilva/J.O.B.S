//! C5 over the bridge (the design notes Stage C): research and docs.
//!
//! - `research/archive { storagePath, query, limit? }`: search past tickets in
//!   what J.O.B.S already keeps locally: the decision ledger, the run traces
//!   and the editor record. Deterministic term matching, no model. Answers
//!   `{hits, tickets, notes}`; a source that cannot be read is named in
//!   `notes`, never silently dropped.
//! - `docs/verify { storagePath, workspaceRoot }`: does the C10 index agree
//!   with itself and with the markdown on disk? Read-only. (`docs/status`,
//!   `docs/search` and the reindex methods are C10's own, in `docs_rpc.rs`.)
//! - `docs/generate { storagePath, workspaceRoot, confirmedPlan?, maxFiles?, files? }`:
//!   generate documentation with a technical and a non-technical half from the
//!   workspace's business-logic and UI files (R9: `files` limits it to those
//!   repo-relative paths, still through the same selection rules). **The cost is shown first, every
//!   time**: without a `confirmedPlan` equal to the plan id of the plan that
//!   was last quoted, the answer is `needs_confirmation` carrying the cost,
//!   and no model request is made. The cost is counted units only: model
//!   requests and characters sent; a price is never invented. Only a call
//!   that echoes the quoted plan id (which changes if the files change)
//!   reaches the model, through `model/request`, under the D5 budget guard.
//!   one file is sent whole up to `SINGLE_FILE_MAX_CHARS` (several share
//!   `MANY_FILES_TOTAL_CHARS`), within `maxContextChars`; a file that is still
//!   cut is named in `cost.cut` (`{file, shownChars, totalChars}`), in the
//!   prompt (a note and an outline of the rest), in the document's header
//!   ("partial source") and in the trace.

use std::path::{Path, PathBuf};

use jobs_bridge::{error_codes, Outbound, RpcErrorObject};
use jobs_core::control::{KillSwitch, STOPPED_REFUSAL};
use jobs_core::live_ports::{RemoteLink, RemoteModelClient};
use jobs_decision::Ledger;
use jobs_docs::generate::{
    build_plan, parse_response, render, select_sources_among, GeneratePlan, DEFAULT_MAX_FILES,
};
use jobs_docs::{DocIndex, DocSource, DocsError, LocalMarkdownSource};
use jobs_guard::secrets::contains_probable_secret;
use jobs_pipeline::model_client::ModelClient;
use jobs_record::RecordStore;
use jobs_standup::keys_in;
use jobs_trace::TraceStore;
use serde_json::{json, Value};

const RESEARCH_ERROR: i64 = -32070;
const LEDGER_FILE: &str = "decision-ledger.jsonl";
const RECORD_FILE: &str = "record.jsonl";
const DEFAULT_HIT_LIMIT: usize = 20;
const COST_PRICE: &str = "unavailable";

pub fn dispatch(
    kill_switch: KillSwitch,
) -> impl FnMut(&str, &Value, &mut dyn Outbound) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params, out| match method {
        "research/archive" => Some(handle_archive(params)),
        "docs/verify" => Some(handle_verify(params)),
        "docs/generate" => Some(handle_generate(params, &kill_switch, out)),
        _ => None,
    }
}

fn invalid_params(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}

fn research_error(err: impl std::fmt::Display) -> RpcErrorObject {
    RpcErrorObject::new(RESEARCH_ERROR, err.to_string())
}

fn docs_error(err: DocsError) -> RpcErrorObject {
    research_error(err)
}

fn required<'a>(params: &'a Value, method: &str, key: &str) -> Result<&'a str, RpcErrorObject> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| invalid_params(format!("'{method}' requires a string '{key}' param")))
}

// ---------------------------------------------------------------- archive

struct ArchiveDoc {
    source: &'static str,
    ticket_id: Option<String>,
    run_id: Option<String>,
    at: Option<u64>,
    title: String,
    text: String,
}

fn collect_archive(storage: &str, notes: &mut Vec<String>) -> Vec<ArchiveDoc> {
    let dir = Path::new(storage);
    let mut docs = Vec::new();

    match Ledger::open(dir.join(LEDGER_FILE)) {
        Ok(ledger) => {
            for row in ledger.all() {
                let mut text = format!("{} {} {}", row.ticket_id, row.kind, row.choice);
                for part in [row.why.as_deref(), row.outcome.as_deref()]
                    .into_iter()
                    .flatten()
                {
                    text.push(' ');
                    text.push_str(part);
                }
                for o in &row.options {
                    text.push(' ');
                    text.push_str(&o.label);
                }
                for v in row.features.values() {
                    text.push(' ');
                    text.push_str(v);
                }
                docs.push(ArchiveDoc {
                    source: "ledger",
                    ticket_id: Some(row.ticket_id.clone()),
                    run_id: None,
                    at: Some(row.at),
                    title: format!("{}: {}", row.kind, row.choice),
                    text,
                });
            }
        }
        Err(err) => notes.push(format!("the decision ledger could not be read: {err}")),
    }

    let traces = TraceStore::for_storage(storage);
    for run_id in traces.list() {
        match traces.load(&run_id) {
            Ok(t) => {
                let ticket = (!t.ticket_id_redacted).then(|| t.ticket_id.clone());
                let mut text = t.result.outcome.clone();
                for s in &t.result.steps {
                    text.push(' ');
                    text.push_str(s);
                }
                if let Some(a) = &t.adhoc {
                    text.push_str(&format!(" {} {} {}", a.key, a.branch, a.title));
                }
                if let Some(id) = &ticket {
                    text.push(' ');
                    text.push_str(id);
                }
                docs.push(ArchiveDoc {
                    source: "trace",
                    ticket_id: ticket,
                    run_id: Some(run_id.clone()),
                    at: None,
                    title: format!("run {run_id} ({})", t.result.kind),
                    text,
                });
            }
            Err(err) => notes.push(format!("trace {run_id} could not be read: {err}")),
        }
    }

    let record_path = dir.join(RECORD_FILE);
    if record_path.exists() {
        match RecordStore::open(&record_path) {
            Ok(store) => {
                for e in store.all() {
                    let mut text = e.summary.clone();
                    if let Some(d) = &e.detail {
                        text.push(' ');
                        text.push_str(d);
                    }
                    let ticket = keys_in(&text).into_iter().next();
                    docs.push(ArchiveDoc {
                        source: "record",
                        ticket_id: ticket,
                        run_id: None,
                        at: Some(e.at),
                        title: format!("{:?} {}", e.kind, e.summary),
                        text,
                    });
                }
            }
            Err(err) => notes.push(format!("the editor record could not be read: {err}")),
        }
    }
    docs
}

fn tokens(query: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for t in query
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| t.chars().count() >= 2)
    {
        if !out.iter().any(|o| o == t) {
            out.push(t.to_string());
        }
    }
    out
}

fn snippet(text: &str, tokens: &[String]) -> String {
    const SPAN: usize = 110;
    let chars: Vec<char> = text.chars().collect();
    let lower: Vec<char> = text.to_lowercase().chars().collect();
    let flat: String = lower.iter().collect();
    let first = tokens
        .iter()
        .filter_map(|t| flat.find(t.as_str()))
        .min()
        .map(|byte| flat[..byte].chars().count())
        .unwrap_or(0);
    // `lower` can differ in length from `chars` for exotic case folds; clamp.
    let centre = first.min(chars.len());
    let from = centre.saturating_sub(SPAN / 2);
    let to = (from + SPAN).min(chars.len());
    let mut s: String = chars[from..to].iter().collect();
    s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    format!(
        "{}{}{}",
        if from > 0 { "..." } else { "" },
        s,
        if to < chars.len() { "..." } else { "" }
    )
}

fn handle_archive(params: &Value) -> Result<Value, RpcErrorObject> {
    let m = "research/archive";
    let storage = required(params, m, "storagePath")?;
    let query = params
        .get("query")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("'research/archive' requires a string 'query' param"))?;
    let limit = params
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| n as usize)
        .unwrap_or(DEFAULT_HIT_LIMIT);
    let terms = tokens(query);
    if terms.is_empty() {
        return Err(invalid_params(
            "'research/archive' needs a query with at least one word of 2+ letters or digits",
        ));
    }

    let mut notes = Vec::new();
    let docs = collect_archive(storage, &mut notes);
    let searched = docs.len();

    let mut scored: Vec<(usize, &ArchiveDoc)> = docs
        .iter()
        .filter_map(|d| {
            let hay = format!("{} {}", d.title, d.text).to_lowercase();
            let score = terms.iter().filter(|t| hay.contains(t.as_str())).count();
            (score > 0).then_some((score, d))
        })
        .collect();
    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then(b.1.at.unwrap_or(0).cmp(&a.1.at.unwrap_or(0)))
    });

    let mut tickets: Vec<Value> = Vec::new();
    let mut by_ticket: std::collections::BTreeMap<String, (usize, Vec<&'static str>, u64)> =
        Default::default();
    for (_, d) in &scored {
        if let Some(t) = &d.ticket_id {
            let e = by_ticket.entry(t.clone()).or_insert((0, Vec::new(), 0));
            e.0 += 1;
            if !e.1.contains(&d.source) {
                e.1.push(d.source);
            }
            e.2 = e.2.max(d.at.unwrap_or(0));
        }
    }
    for (id, (count, sources, last)) in &by_ticket {
        tickets.push(json!({
            "ticketId": id, "hitCount": count, "sources": sources,
            "lastAt": if *last == 0 { Value::Null } else { json!(last) },
        }));
    }
    tickets.sort_by(|a, b| {
        b["hitCount"]
            .as_u64()
            .cmp(&a["hitCount"].as_u64())
            .then(a["ticketId"].as_str().cmp(&b["ticketId"].as_str()))
    });

    let total = scored.len();
    let hits: Vec<Value> = scored
        .into_iter()
        .take(limit)
        .map(|(score, d)| {
            json!({
                "source": d.source,
                "ticketId": d.ticket_id,
                "runId": d.run_id,
                "at": d.at,
                "score": score,
                "title": d.title,
                "snippet": snippet(&d.text, &terms),
            })
        })
        .collect();
    Ok(json!({
        "query": query, "searched": searched, "totalHits": total,
        "hits": hits, "tickets": tickets, "notes": notes,
    }))
}

// ----------------------------------------------------------------- verify

fn open_index(
    params: &Value,
    method: &str,
) -> Result<(DocIndex, LocalMarkdownSource), RpcErrorObject> {
    let storage = PathBuf::from(required(params, method, "storagePath")?);
    let root = PathBuf::from(required(params, method, "workspaceRoot")?);
    let source = LocalMarkdownSource::new(root);
    let index = DocIndex::open(storage, source.source_id()).map_err(docs_error)?;
    Ok((index, source))
}

fn handle_verify(params: &Value) -> Result<Value, RpcErrorObject> {
    let (index, source) = open_index(params, "docs/verify")?;
    let r = index.verify(&source).map_err(docs_error)?;
    let summary = if r.ok() {
        format!(
            "The docs index is consistent: {} file(s) checked.",
            r.files_checked
        )
    } else {
        format!(
            "The docs index needs attention: {} new, {} changed, {} removed since the last index; {} orphan chunk(s); {} file(s) with missing chunks. Run Re-index docs.",
            r.unindexed_files.len(),
            r.stale_files.len(),
            r.removed_files.len(),
            r.orphan_chunks,
            r.missing_chunks.len()
        )
    };
    Ok(json!({
        "ok": r.ok(), "filesChecked": r.files_checked,
        "unindexedFiles": r.unindexed_files, "staleFiles": r.stale_files,
        "removedFiles": r.removed_files, "orphanChunks": r.orphan_chunks,
        "missingChunks": r.missing_chunks, "summary": summary,
    }))
}

// --------------------------------------------------------------- generate

fn cost_json(plan: &GeneratePlan, output_chars: Option<usize>, skipped_secrets: usize) -> Value {
    let cut: Vec<Value> = plan
        .cuts
        .iter()
        .map(
            |c| json!({ "file": c.path, "shownChars": c.shown_chars, "totalChars": c.total_chars }),
        )
        .collect();
    json!({
        "modelRequests": plan.model_requests,
        "inputChars": plan.input_chars,
        "outputChars": output_chars,
        "price": COST_PRICE,
        "files": plan.files,
        "filesSkippedForSecrets": skipped_secrets,
        "cut": cut,
    })
}

fn handle_generate(
    params: &Value,
    kill_switch: &KillSwitch,
    out: &mut dyn Outbound,
) -> Result<Value, RpcErrorObject> {
    let m = "docs/generate";
    let storage = required(params, m, "storagePath")?;
    let root = required(params, m, "workspaceRoot")?;
    let max_files = params
        .get("maxFiles")
        .and_then(Value::as_u64)
        .map(|n| (n as usize).clamp(1, 40))
        .unwrap_or(DEFAULT_MAX_FILES);

    // R9: `files` (repo-relative paths) limits the plan to those files, still through the same rules; the plan id binds to them.
    let only: Option<Vec<String>> = params.get("files").and_then(Value::as_array).map(|a| {
        a.iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect()
    });
    let (files, skipped) = select_sources_among(
        Path::new(root),
        max_files,
        &|t| !contains_probable_secret(t),
        only.as_deref(),
    )
    .map_err(docs_error)?;
    if files.is_empty() {
        return Ok(json!({
            "status": "no_sources", "modelCalls": 0,
            "message": "No business-logic or UI source files were found to document.",
        }));
    }
    let plan = build_plan(
        &files,
        crate::context_rpc::cap_from_params(params).effective(),
    );
    let cost = cost_json(&plan, None, skipped);

    // The gate. Only the exact plan id that was quoted passes; anything else
    // (absent, empty, stale because the files changed) gets the quote again.
    let confirmed = params.get("confirmedPlan").and_then(Value::as_str);
    if confirmed != Some(plan.plan_id.as_str()) {
        return Ok(json!({
            "status": "needs_confirmation", "modelCalls": 0,
            "planId": plan.plan_id, "cost": cost,
            "changedSinceQuote": confirmed.is_some(),
        }));
    }

    if kill_switch.is_stopped() {
        return Ok(json!({
            "status": "refused", "modelCalls": 0, "cost": cost, "message": STOPPED_REFUSAL,
        }));
    }
    let registered = kill_switch.register();
    // D5/D7/D1, wrapped the way the live run wraps its model:
    // `rec.model(cap.model(guard.model(..)))`. The budget guard is innermost
    // (it counts what is really sent), the cap trims the prompt first, the
    // recorder sees the whole call.
    let guard = crate::budget_rpc::guard_for_run(params, storage, registered.token());
    let cap = crate::context_rpc::cap_for_run(params);
    let rec = jobs_trace::Recorder::new(registered.token());
    let started_cancelled = registered.token().is_cancelled();
    let link = RemoteLink::new(out);
    let model = rec.model(cap.model(guard.model(RemoteModelClient(&link))));
    jobs_expose::set_role("docs-generate");
    let answer = model.complete(&plan.prompt);
    let calls = guard.run_requests();
    let budget_stop = crate::budget_rpc::finish(&guard, storage);
    let cap_note = crate::context_rpc::finish(&cap, storage);
    let mut result = if let Some(breach) = budget_stop {
        json!({
            "status": "budget_stopped", "modelCalls": calls, "cost": cost, "budget": breach,
        })
    } else {
        match answer {
            Err(err) => json!({
                "status": "model_unavailable", "modelCalls": calls, "cost": cost, "message": err.0,
            }),
            Ok(text) => match parse_response(&text) {
                Ok(docs) => json!({
                    "status": "generated", "modelCalls": calls, "planId": plan.plan_id,
                    "cost": cost_json(&plan, Some(text.chars().count()), skipped),
                    "markdown": render(&docs, &plan.files, &plan.cuts, &plan.structure),
                }),
                Err(reason) => json!({
                    "status": "unreadable", "modelCalls": calls,
                    "cost": cost_json(&plan, Some(text.chars().count()), skipped),
                    "message": reason,
                }),
            },
        }
    };
    // The trace is the model call and how it ended, as a "checks" trace so
    // `trace/replay` can verify it offline; no generated text goes in it.
    let status_text = result["status"].as_str().unwrap_or("unknown").to_string();
    let mut trace_lines = vec![format!("docs/generate: {status_text}")];
    for c in &plan.cuts {
        trace_lines.push(format!(
            "docs/generate: partial source, cut: {}; the rest was sent as an outline",
            c.describe()
        ));
    }
    let trace_path = crate::trace_rpc::seal_and_save(
        &rec,
        storage,
        &crate::trace_rpc::new_trace_id("docs"),
        "docs-generate",
        0,
        started_cancelled,
        "checks",
        status_text.clone(),
        trace_lines,
        None,
    );
    drop(registered);
    result["contextCap"] = cap_note.unwrap_or(Value::Null);
    result["tracePath"] = trace_path.map_or(Value::Null, Value::String);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    include!("../tests/support/scratch.rs");
    use jobs_core::live_ports::testing::FakeOutbound;
    use jobs_decision::{LedgerOption, LedgerRow};
    use jobs_record::{Event, EventKind, Source};
    use jobs_trace::trace::{RunResult, Trace, TRACE_VERSION};
    use std::cell::Cell;
    use std::fs;
    use std::rc::Rc;

    const ANSWER: &str = "## Technical\nPricing lives in services/pricing.ts.\n## Non-technical\nCustomers see the total price of their cart.\n";

    struct Fx {
        base: PathBuf,
    }

    impl Fx {
        fn new(name: &str) -> Self {
            let base = scratch_register(
                std::env::temp_dir().join(format!("jobs-research-{}-{name}", std::process::id())),
            );
            let _ = fs::remove_dir_all(&base);
            fs::create_dir_all(base.join("ws/src/services")).unwrap();
            fs::create_dir_all(base.join("ws/src/components")).unwrap();
            fs::create_dir_all(base.join("ws/docs")).unwrap();
            fs::create_dir_all(base.join("storage")).unwrap();
            fs::write(
                base.join("ws/src/services/pricing.ts"),
                "export const price = (n: number) => n * 2;",
            )
            .unwrap();
            fs::write(
                base.join("ws/src/components/Cart.tsx"),
                "export const Cart = () => null;",
            )
            .unwrap();
            fs::write(
                base.join("ws/docs/guide.md"),
                "# Guide\n\nThe wombat cache.\n",
            )
            .unwrap();
            Self { base }
        }
        fn storage(&self) -> String {
            self.base.join("storage").to_string_lossy().to_string()
        }
        fn params(&self) -> Value {
            json!({
                "storagePath": self.storage(),
                "workspaceRoot": self.base.join("ws").to_string_lossy(),
            })
        }
    }

    impl Drop for Fx {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    fn model(calls: Rc<Cell<u32>>) -> FakeOutbound {
        FakeOutbound::new(move |method, _| {
            assert_eq!(method, "model/request", "generate may only ask the model");
            calls.set(calls.get() + 1);
            Ok(json!({ "text": ANSWER }))
        })
    }

    fn generate(params: &Value, out: &mut FakeOutbound) -> Value {
        handle_generate(params, &KillSwitch::new(), out).unwrap()
    }

    // ---- C5: the cost is shown before 100% of generate calls --------------

    #[test]
    fn cost_is_shown_before_every_generate_call_and_no_model_runs_before_confirmation() {
        let f = Fx::new("cost-first");
        let calls = Rc::new(Cell::new(0));
        let mut out = model(calls.clone());

        // Every way of NOT confirming: absent, wrong, empty, wrong type.
        let mut variants = Vec::new();
        for confirmed in [
            None,
            Some(json!("nope")),
            Some(json!("")),
            Some(json!(true)),
            Some(json!(1)),
        ] {
            let mut p = f.params();
            if let Some(c) = confirmed {
                p["confirmedPlan"] = c;
            }
            variants.push(p);
        }
        let mut shown = 0;
        for p in &variants {
            let r = generate(p, &mut out);
            assert_eq!(r["status"], "needs_confirmation");
            assert_eq!(r["modelCalls"], 0);
            assert!(r["cost"]["modelRequests"].as_u64().unwrap() >= 1);
            assert!(r["cost"]["inputChars"].as_u64().unwrap() > 0);
            assert_eq!(r["cost"]["price"], "unavailable");
            assert!(r["cost"]["outputChars"].is_null());
            shown += 1;
        }
        assert_eq!(calls.get(), 0, "0 model calls before confirmation");

        // The confirmed call: the plan id comes from the quote just shown.
        let quote = generate(&f.params(), &mut out);
        shown += 1;
        let mut confirmed = f.params();
        confirmed["confirmedPlan"] = quote["planId"].clone();
        let r = generate(&confirmed, &mut out);
        assert_eq!(r["status"], "generated");
        assert_eq!(calls.get(), 1);
        assert_eq!(r["modelCalls"], 1);
        // The quote promised exactly what was then spent.
        assert_eq!(r["cost"]["inputChars"], quote["cost"]["inputChars"]);
        assert_eq!(r["cost"]["modelRequests"], quote["cost"]["modelRequests"]);
        assert!(r["cost"]["outputChars"].as_u64().unwrap() > 0);
        println!("docs generate: cost shown before {shown}/{shown} calls, 0 model calls before confirmation");
    }

    #[test]
    fn files_limits_the_plan_to_those_files_and_binds_the_plan_id_to_them() {
        let f = Fx::new("files");
        fs::write(f.base.join("ws/src/services/pricing.test.ts"), "test()").unwrap();
        let calls = Rc::new(Cell::new(0));
        let mut out = model(calls.clone());
        let all = generate(&f.params(), &mut out);
        let mut p = f.params();
        p["files"] = json!([
            "src/services/pricing.ts",
            "src/services/pricing.test.ts",
            "README.md"
        ]);
        let one = generate(&p, &mut out);
        assert_eq!(one["status"], "needs_confirmation");
        assert_eq!(one["cost"]["files"], json!(["src/services/pricing.ts"]));
        assert_ne!(
            one["planId"], all["planId"],
            "the plan id binds to the files"
        );
        // The id quoted for ALL files does not unlock the narrower plan.
        p["confirmedPlan"] = all["planId"].clone();
        assert_eq!(generate(&p, &mut out)["status"], "needs_confirmation");
        assert_eq!(calls.get(), 0);
        p["confirmedPlan"] = one["planId"].clone();
        let r = generate(&p, &mut out);
        assert_eq!(r["status"], "generated");
        assert_eq!(calls.get(), 1);
        // Nothing documentable among the files: no sources, no model.
        let mut none = f.params();
        none["files"] = json!(["src/services/pricing.test.ts", "package.json"]);
        assert_eq!(generate(&none, &mut out)["status"], "no_sources");
        none["files"] = json!([]);
        assert_eq!(generate(&none, &mut out)["status"], "no_sources");
        assert_eq!(calls.get(), 1);
    }

    #[test]
    fn a_confirmation_for_changed_files_is_not_honoured() {
        let f = Fx::new("changed");
        let calls = Rc::new(Cell::new(0));
        let mut out = model(calls.clone());
        let quote = generate(&f.params(), &mut out);
        fs::write(
            f.base.join("ws/src/services/pricing.ts"),
            "export const price = 99;",
        )
        .unwrap();
        let mut p = f.params();
        p["confirmedPlan"] = quote["planId"].clone();
        let r = generate(&p, &mut out);
        assert_eq!(r["status"], "needs_confirmation");
        assert_eq!(r["changedSinceQuote"], true);
        assert_ne!(r["planId"], quote["planId"]);
        assert_eq!(calls.get(), 0);
    }

    #[test]
    fn generated_docs_have_both_halves_and_cover_logic_and_ui_not_every_file() {
        let f = Fx::new("halves");
        fs::write(f.base.join("ws/src/services/pricing.test.ts"), "test()").unwrap();
        fs::write(f.base.join("ws/package.json"), "{}").unwrap();
        fs::write(f.base.join("ws/src/utils.ts"), "export const x = 1;").unwrap();
        let mut out = model(Rc::new(Cell::new(0)));
        let quote = generate(&f.params(), &mut out);
        let files: Vec<String> = quote["cost"]["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        assert!(files.contains(&"src/services/pricing.ts".to_string()));
        assert!(files.contains(&"src/components/Cart.tsx".to_string()));
        assert!(!files
            .iter()
            .any(|p| p.contains(".test.") || p.ends_with("package.json")));
        let mut p = f.params();
        p["confirmedPlan"] = quote["planId"].clone();
        let r = generate(&p, &mut out);
        let md = r["markdown"].as_str().unwrap();
        assert!(md.contains("## Technical") && md.contains("## Non-technical"));
        assert!(md.contains("Pricing lives in") && md.contains("Customers see"));
    }

    #[test]
    fn a_one_sided_answer_is_not_written_and_a_secret_file_is_never_sent() {
        let f = Fx::new("onesided");
        // a probable secret: GitHub-token shaped (built at runtime so no literal sits in source)
        let token = format!("ghp_{}", "a1B2".repeat(9));
        fs::write(
            f.base.join("ws/src/services/leak.ts"),
            format!("const t = '{token}';"),
        )
        .unwrap();
        let sent = Rc::new(std::cell::RefCell::new(String::new()));
        let sent2 = sent.clone();
        let mut out = FakeOutbound::new(move |_, params| {
            *sent2.borrow_mut() = params["prompt"].as_str().unwrap().to_string();
            Ok(json!({ "text": "## Technical\nonly one side" }))
        });
        let quote = generate(&f.params(), &mut out);
        assert_eq!(quote["cost"]["filesSkippedForSecrets"], 1);
        let mut p = f.params();
        p["confirmedPlan"] = quote["planId"].clone();
        let r = generate(&p, &mut out);
        assert_eq!(r["status"], "unreadable");
        assert!(r.get("markdown").is_none());
        assert!(!sent.borrow().contains(&token));
    }

    #[test]
    fn stopped_and_budget_and_missing_model_all_end_without_a_document() {
        let f = Fx::new("ends");
        let mut out = model(Rc::new(Cell::new(0)));
        let quote = generate(&f.params(), &mut out);
        let mut p = f.params();
        p["confirmedPlan"] = quote["planId"].clone();

        let ks = KillSwitch::new();
        ks.stop_all();
        let mut out2 = model(Rc::new(Cell::new(0)));
        let r = handle_generate(&p, &ks, &mut out2).unwrap();
        assert_eq!(r["status"], "refused");
        assert_eq!(r["modelCalls"], 0);

        // D5: a per-run limit of 1 request is allowed; a daily limit already used up is not.
        let mut limited = p.clone();
        limited["maxModelRequestsPerDay"] = json!(1);
        fs::write(
            f.base.join("storage/spend.jsonl"),
            format!(
                "{}\n",
                serde_json::to_string(&jobs_audit::SpendRow::call(
                    jobs_incident::unix_now_secs(),
                    "earlier",
                    10,
                    10,
                    true
                ))
                .unwrap()
            ),
        )
        .unwrap();
        let calls = Rc::new(Cell::new(0));
        let mut out3 = model(calls.clone());
        let r = handle_generate(&limited, &KillSwitch::new(), &mut out3).unwrap();
        assert_eq!(r["status"], "budget_stopped");
        assert_eq!(calls.get(), 0);

        let mut out4 = FakeOutbound::new(|_, _| {
            Err(jobs_bridge::BridgeError::RemoteError(RpcErrorObject::new(
                -1, "no model",
            )))
        });
        let r = handle_generate(&p, &KillSwitch::new(), &mut out4).unwrap();
        assert_eq!(r["status"], "model_unavailable");
    }

    #[test]
    fn no_source_files_is_its_own_status() {
        let f = Fx::new("none");
        fs::remove_dir_all(f.base.join("ws/src")).unwrap();
        let mut out = model(Rc::new(Cell::new(0)));
        assert_eq!(generate(&f.params(), &mut out)["status"], "no_sources");
    }

    // ---- docs verify ------------------------------------------------------

    #[test]
    fn verify_reports_a_cold_index_then_a_clean_one_then_drift() {
        let f = Fx::new("verify");
        let cold = handle_verify(&f.params()).unwrap();
        assert_eq!(cold["ok"], false);
        assert_eq!(cold["unindexedFiles"].as_array().unwrap().len(), 1);

        let (mut index, source) = open_index(&f.params(), "t").unwrap();
        index.reindex_full(&source).unwrap();
        let clean = handle_verify(&f.params()).unwrap();
        assert_eq!(clean["ok"], true);
        assert_eq!(clean["filesChecked"], 1);

        fs::write(f.base.join("ws/docs/guide.md"), "# Guide\n\nChanged.\n").unwrap();
        fs::remove_file(f.base.join("ws/docs/guide.md")).unwrap();
        fs::write(f.base.join("ws/docs/new.md"), "# New\n").unwrap();
        let drift = handle_verify(&f.params()).unwrap();
        assert_eq!(drift["ok"], false);
        assert_eq!(drift["removedFiles"][0], "docs/guide.md");
        assert_eq!(drift["unindexedFiles"][0], "docs/new.md");
        assert!(drift["summary"].as_str().unwrap().contains("Re-index"));
    }

    #[test]
    fn verify_needs_its_params() {
        assert_eq!(
            handle_verify(&json!({})).unwrap_err().code,
            error_codes::INVALID_PARAMS
        );
    }

    // ---- archive search ---------------------------------------------------

    fn seed_archive(f: &Fx) {
        let storage = f.base.join("storage");
        let mut ledger = Ledger::open(storage.join(LEDGER_FILE)).unwrap();
        ledger
            .append(LedgerRow {
                id: "ABC-1:review:o/r#4:x".into(),
                ticket_id: "ABC-1".into(),
                kind: "decision".into(),
                features: [(
                    "question".to_string(),
                    "Post the rate limiter review?".to_string(),
                )]
                .into(),
                options: vec![LedgerOption {
                    label: "Post".into(),
                    confidence: Some(0.5),
                }],
                choice: "option:1".into(),
                why: Some("limiter looked right".into()),
                outcome: None,
                decided_by: None,
                at: 2_000,
            })
            .unwrap();
        ledger
            .append(LedgerRow {
                id: "DEF-2:x".into(),
                ticket_id: "DEF-2".into(),
                kind: "decision".into(),
                features: Default::default(),
                options: vec![],
                choice: "option:2".into(),
                why: None,
                outcome: None,
                decided_by: None,
                at: 3_000,
            })
            .unwrap();
        let mut rec = RecordStore::open(storage.join(RECORD_FILE)).unwrap();
        rec.append(Event::new(
            Source::Git,
            EventKind::GitBranch,
            "jobs/ABC-1-limiter",
            1_000,
        ))
        .unwrap();
        rec.append(Event::new(
            Source::File,
            EventKind::FileSave,
            "unrelated.rs",
            1_500,
        ))
        .unwrap();
        TraceStore::for_storage(&f.storage())
            .save(&Trace {
                version: TRACE_VERSION,
                run_id: "run-1".into(),
                ticket_id: "ABC-1".into(),
                max_poll_attempts: 1,
                cancelled_at_start: false,
                resume_option: None,
                sanitized: false,
                ticket_id_redacted: false,
                adhoc: None,
                overrides: vec![],
                notes: vec![],
                events: vec![],
                result: RunResult {
                    kind: "dev_pipeline".into(),
                    outcome: "PrOpened for the limiter rewrite".into(),
                    outcome_hash: String::new(),
                    steps: vec!["fetch".into(), "limiter plan".into()],
                    step_hashes: vec![],
                    resume_outcome: None,
                    resume_hash: None,
                },
            })
            .unwrap();
    }

    #[test]
    fn archive_search_finds_past_tickets_across_ledger_trace_and_record() {
        let f = Fx::new("archive");
        seed_archive(&f);
        let r = handle_archive(&json!({ "storagePath": f.storage(), "query": "limiter" })).unwrap();
        let sources: Vec<&str> = r["hits"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| h["source"].as_str().unwrap())
            .collect();
        assert!(sources.contains(&"ledger"), "{sources:?}");
        assert!(sources.contains(&"trace"), "{sources:?}");
        assert!(sources.contains(&"record"), "{sources:?}");
        assert_eq!(r["totalHits"], 3);
        let tickets = r["tickets"].as_array().unwrap();
        assert_eq!(tickets.len(), 1, "only ABC-1 is about the limiter");
        assert_eq!(tickets[0]["ticketId"], "ABC-1");
        // the trace's own ticket id is redacted on disk, so it is a hit but not attributed
        assert_eq!(tickets[0]["hitCount"], 2);
        assert!(r["hits"][0]["snippet"]
            .as_str()
            .unwrap()
            .to_lowercase()
            .contains("limiter"));
        assert!(r["notes"].as_array().unwrap().is_empty());
    }

    #[test]
    fn archive_search_ranks_by_terms_matched_and_handles_no_match_and_empty_archive() {
        let f = Fx::new("archive-rank");
        seed_archive(&f);
        let r = handle_archive(&json!({ "storagePath": f.storage(), "query": "ABC-1 limiter" }))
            .unwrap();
        assert!(r["hits"][0]["score"].as_u64().unwrap() >= 2);
        let none =
            handle_archive(&json!({ "storagePath": f.storage(), "query": "zzzzqq" })).unwrap();
        assert_eq!(none["totalHits"], 0);
        let empty = Fx::new("archive-empty");
        let e = handle_archive(&json!({ "storagePath": empty.storage(), "query": "anything" }))
            .unwrap();
        assert_eq!(e["searched"], 0);
        assert!(handle_archive(&json!({ "storagePath": f.storage(), "query": "!" })).is_err());
    }

    #[test]
    fn an_unreadable_source_is_named_not_hidden() {
        let f = Fx::new("archive-bad");
        fs::write(f.base.join("storage").join(LEDGER_FILE), "not json\n").unwrap();
        let r =
            handle_archive(&json!({ "storagePath": f.storage(), "query": "anything" })).unwrap();
        assert_eq!(r["notes"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn dispatch_ignores_other_namespaces() {
        let mut d = dispatch(KillSwitch::new());
        let mut out = FakeOutbound::new(|_, _| Ok(json!({})));
        assert!(d("docs/search", &json!({}), &mut out).is_none());
        assert!(d("ping", &json!({}), &mut out).is_none());
    }

    // ---- M4: the D7 cap, D5 budget and D1 trace around docs generate ------

    fn plant_spent_day(storage: &Path) {
        fs::write(
            storage.join("spend.jsonl"),
            format!(
                "{}\n",
                serde_json::to_string(&jobs_audit::SpendRow::call(
                    jobs_incident::unix_now_secs(),
                    "earlier",
                    10,
                    10,
                    true
                ))
                .unwrap()
            ),
        )
        .unwrap();
    }

    #[test]
    fn generate_caps_an_oversized_prompt_and_saves_a_trace() {
        let f = Fx::new("cap");
        for i in 0..4 {
            fs::write(
                f.base.join(format!("ws/src/services/big{i}.ts")),
                format!("export const big{i} = '{}';", "x".repeat(3_900)),
            )
            .unwrap();
        }
        let confirmed = |mut p: Value| {
            let quote = generate(&p, &mut model(Rc::new(Cell::new(0))));
            p["confirmedPlan"] = quote["planId"].clone();
            p
        };
        let p = f.params();

        // Uncapped (0 = no cap): the whole prompt goes through.
        let uncapped_len = Rc::new(Cell::new(0usize));
        let seen = uncapped_len.clone();
        let mut out = FakeOutbound::new(move |_, params| {
            seen.set(params["prompt"].as_str().unwrap().chars().count());
            Ok(json!({ "text": ANSWER }))
        });
        let mut free = p.clone();
        free["maxContextChars"] = json!(0);
        let free = confirmed(free);
        let r = generate(&free, &mut out);
        assert_eq!(r["status"], "generated");
        assert_eq!(r["cost"]["cut"], json!([]));
        assert!(
            uncapped_len.get() > 10_000,
            "fixture prompt must be oversized"
        );

        // Capped: the files are cut to fit (each cut named, with the note and an outline), the model sees at most the
        // cap, and the trace is saved and says which files were cut.
        let sent = Rc::new(Cell::new(0usize));
        let seen = sent.clone();
        let mut out = FakeOutbound::new(move |_, params| {
            seen.set(params["prompt"].as_str().unwrap().chars().count());
            Ok(json!({ "text": ANSWER }))
        });
        let mut capped = p.clone();
        capped["maxContextChars"] = json!(4_000);
        let capped = confirmed(capped);
        let r = generate(&capped, &mut out);
        assert_eq!(r["status"], "generated");
        assert!(
            sent.get() <= 4_000,
            "sent {} chars over the 4000 cap",
            sent.get()
        );
        assert!(sent.get() < uncapped_len.get());
        assert!(!r["cost"]["cut"].as_array().unwrap().is_empty());
        assert!(r["markdown"]
            .as_str()
            .unwrap()
            .contains("**Partial source:**"));
        let trace = r["tracePath"].as_str().expect("trace saved");
        assert!(fs::read_to_string(trace)
            .unwrap()
            .contains("partial source, cut: src/services/big"));

        // A cap smaller than the instructions themselves is still enforced by the context guard.
        let mut tiny = p.clone();
        tiny["maxContextChars"] = json!(600);
        let tiny = confirmed(tiny);
        let r = generate(&tiny, &mut out);
        assert_eq!(r["status"], "generated");
        assert!(sent.get() <= 600, "sent {}", sent.get());
        assert_eq!(r["contextCap"]["trimmedCalls"], 1);
    }

    /// The docs step documents file by file: one file is sent whole (not its first 4,000 characters), up to the
    /// large cap and within the person's context cap; past it, the prompt, the cost, the document and the trace say so.
    #[test]
    fn one_file_is_sent_whole_and_an_oversize_one_is_cut_out_loud() {
        let f = Fx::new("one-file");
        let mut body = String::from("export function first(): number { return 1; }\n");
        let mut i = 0;
        while body.chars().count() < 50_000 {
            body.push_str(&format!(
                "export function step{i}(n: number): number {{ return n + {i}; }}\n"
            ));
            i += 1;
        }
        fs::write(f.base.join("ws/src/services/pricing.ts"), &body).unwrap();
        let prompt = Rc::new(std::cell::RefCell::new(String::new()));
        let seen = prompt.clone();
        let mut out = FakeOutbound::new(move |_, params| {
            *seen.borrow_mut() = params["prompt"].as_str().unwrap().to_string();
            Ok(json!({ "text": ANSWER }))
        });
        let mut p = f.params();
        p["files"] = json!(["src/services/pricing.ts"]);
        p["maxContextChars"] = json!(200_000);
        let quote = generate(&p, &mut out);
        assert_eq!(quote["cost"]["cut"], json!([]));
        p["confirmedPlan"] = quote["planId"].clone();
        let r = generate(&p, &mut out);
        assert_eq!(r["status"], "generated");
        assert!(
            prompt.borrow().contains(&body),
            "the whole 50,000-character file reached the model"
        );
        assert!(!r["markdown"].as_str().unwrap().contains("Partial source"));

        // Past the large cap (no context cap at all): cut, and said everywhere.
        while body.chars().count() < jobs_docs::generate::SINGLE_FILE_MAX_CHARS + 20_000 {
            body.push_str(&format!(
                "export function more{i}(n: number): number {{ return n - {i}; }}\n"
            ));
            i += 1;
        }
        fs::write(f.base.join("ws/src/services/pricing.ts"), &body).unwrap();
        let mut p = f.params();
        p["files"] = json!(["src/services/pricing.ts"]);
        p["maxContextChars"] = json!(0);
        let quote = generate(&p, &mut out);
        let cut = &quote["cost"]["cut"][0];
        assert_eq!(cut["file"], "src/services/pricing.ts");
        assert_eq!(
            cut["totalChars"].as_u64().unwrap() as usize,
            body.chars().count()
        );
        p["confirmedPlan"] = quote["planId"].clone();
        let r = generate(&p, &mut out);
        assert_eq!(r["status"], "generated");
        let sent = prompt.borrow().clone();
        assert!(sent.contains(&format!(
            "the file continues: {} of {} characters shown; an outline of the rest follows",
            jobs_docs::excerpt::group(cut["shownChars"].as_u64().unwrap() as usize),
            jobs_docs::excerpt::group(body.chars().count())
        )));
        assert!(
            sent.contains(": function more"),
            "the outline lists the omitted declarations (2.4.5: by the file's structure)"
        );
        assert!(r["markdown"]
            .as_str()
            .unwrap()
            .contains("**Partial source:**"));
        let trace = fs::read_to_string(r["tracePath"].as_str().unwrap()).unwrap();
        assert!(trace.contains("partial source, cut: src/services/pricing.ts ("));
    }

    #[test]
    fn generate_with_a_planted_low_budget_stops_before_the_model_and_still_saves_a_trace() {
        let f = Fx::new("budget-trace");
        let quote = generate(&f.params(), &mut model(Rc::new(Cell::new(0))));
        let mut p = f.params();
        p["confirmedPlan"] = quote["planId"].clone();
        p["maxModelRequestsPerDay"] = json!(1);
        plant_spent_day(&f.base.join("storage"));
        let calls = Rc::new(Cell::new(0));
        let r = generate(&p, &mut model(calls.clone()));
        assert_eq!(r["status"], "budget_stopped");
        assert_eq!(calls.get(), 0, "the model is never asked past the budget");
        assert!(r["budget"]["incidentReport"].is_string());
        assert!(r["tracePath"].is_string());
    }
}
