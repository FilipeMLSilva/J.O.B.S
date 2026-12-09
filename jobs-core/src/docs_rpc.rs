//! Wires C10's `jobs-docs` library onto `jobs_bridge::Bridge::serve_with`'s
//! `extra` seam (the design notes milestone C10), the same composition
//! pattern `mode_rpc.rs`/`record_rpc.rs` use: return `None` for anything
//! outside this module's own `docs/` namespace.
//!
//! Four methods, exactly the names `extension/src/docs/sink.ts` calls:
//! - `docs/reindexFull` — rebuild the whole index from the workspace's
//!   markdown, then report status.
//! - `docs/reindexIncremental` — re-chunk only files whose content hash
//!   changed, then report status.
//! - `docs/status` — last indexed, file/chunk counts, stale count.
//! - `docs/search` — BM25 hits with the file + heading anchor a citation
//!   needs.
//!
//! Every method takes `storagePath` (where `docs-index.json` lives — the
//! extension's `globalStorageUri.fsPath`) and `workspaceRoot` (the folder
//! whose markdown is indexed). The module holds no state: `DocIndex::open`
//! reloads the persisted index per call, so the file on disk is the only
//! truth and a restarted sidecar loses nothing.

use std::path::PathBuf;

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_docs::{DocIndex, DocSource, DocsError, DocsStatus, LocalMarkdownSource};
use serde_json::{json, Value};

/// Reserved server-error range, disjoint from the other rpc modules'
/// -3201x (record), -3202x (decision), -3203x (mode/briefing) and -3204x
/// (incident).
const DOCS_ERROR: i64 = -32050;

const DEFAULT_SEARCH_LIMIT: usize = 5;

fn invalid_params(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}

fn docs_error(err: DocsError) -> RpcErrorObject {
    RpcErrorObject::new(DOCS_ERROR, err.to_string())
}

fn required_path(params: &Value, key: &str, method: &str) -> Result<PathBuf, RpcErrorObject> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| invalid_params(format!("'{method}' requires a string '{key}' param")))
}

fn open(params: &Value, method: &str) -> Result<(DocIndex, LocalMarkdownSource), RpcErrorObject> {
    let storage = required_path(params, "storagePath", method)?;
    let root = required_path(params, "workspaceRoot", method)?;
    let source = LocalMarkdownSource::new(root);
    let index = DocIndex::open(storage, source.source_id()).map_err(docs_error)?;
    Ok((index, source))
}

fn status_json(status: &DocsStatus) -> Value {
    json!({
        "lastIndexed": status.last_indexed,
        "fileCount": status.file_count,
        "chunkCount": status.chunk_count,
        "staleCount": status.stale_count,
    })
}

fn handle_reindex_full(params: &Value) -> Result<Value, RpcErrorObject> {
    let (mut index, source) = open(params, "docs/reindexFull")?;
    index.reindex_full(&source).map_err(docs_error)?;
    Ok(status_json(&index.status(&source).map_err(docs_error)?))
}

fn handle_reindex_incremental(params: &Value) -> Result<Value, RpcErrorObject> {
    let (mut index, source) = open(params, "docs/reindexIncremental")?;
    index.reindex_incremental(&source).map_err(docs_error)?;
    Ok(status_json(&index.status(&source).map_err(docs_error)?))
}

fn handle_status(params: &Value) -> Result<Value, RpcErrorObject> {
    let (index, source) = open(params, "docs/status")?;
    Ok(status_json(&index.status(&source).map_err(docs_error)?))
}

fn handle_search(params: &Value) -> Result<Value, RpcErrorObject> {
    let (index, _source) = open(params, "docs/search")?;
    let query = params
        .get("query")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("'docs/search' requires a string 'query' param"))?;
    let limit = params
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| n as usize)
        .unwrap_or(DEFAULT_SEARCH_LIMIT);
    let hits = serde_json::to_value(index.search(query, limit))
        .map_err(|e| RpcErrorObject::new(DOCS_ERROR, e.to_string()))?;
    Ok(json!({ "hits": hits }))
}

/// Build the `extra` closure for `Bridge::serve_with`.
/// `docs/structure`: the structure of one source file, read from the code without a model (`jobs_docs::structure`). `path`
/// chooses the language rules, `text` is the file. With `document`, that document comes back with its "Structure (read from the
/// code)" section replaced (the docs step's update path, so a model's rewrite never leaves the structure stale).
fn handle_structure(params: &Value) -> Result<Value, RpcErrorObject> {
    let path = params
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("'docs/structure' requires a string 'path' param"))?;
    let text = params
        .get("text")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("'docs/structure' requires a string 'text' param"))?;
    let s = jobs_docs::structure::extract(path, text);
    let section = jobs_docs::structure::markdown_section(&[(path.to_string(), s.clone())]);
    let mut out = json!({
        "language": s.language,
        "declarations": s.decls.len(),
        "prompt": jobs_docs::structure::prompt_block(path, &s, 150, 8_000),
        "section": section,
    });
    if let Some(doc) = params.get("document").and_then(Value::as_str) {
        out["document"] = json!(jobs_docs::structure::replace_section(doc, &section));
    }
    Ok(out)
}

pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "docs/reindexFull" => Some(handle_reindex_full(params)),
        "docs/reindexIncremental" => Some(handle_reindex_incremental(params)),
        "docs/status" => Some(handle_status(params)),
        "docs/search" => Some(handle_search(params)),
        "docs/structure" => Some(handle_structure(params)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    include!("../tests/support/scratch.rs");
    use std::fs;

    struct Fixture {
        root: PathBuf,
        storage: PathBuf,
    }

    impl Fixture {
        fn new(name: &str) -> Self {
            let base = scratch_register(
                std::env::temp_dir()
                    .join(format!("jobs-docs-rpc-test-{}-{name}", std::process::id())),
            );
            let _ = fs::remove_dir_all(&base);
            let root = base.join("ws");
            let storage = base.join("storage");
            fs::create_dir_all(&root).unwrap();
            fs::write(
                root.join("guide.md"),
                "# Guide\n\nThe wombat cache is flushed nightly.\n",
            )
            .unwrap();
            Self { root, storage }
        }

        fn params(&self) -> Value {
            json!({
                "storagePath": self.storage.to_string_lossy(),
                "workspaceRoot": self.root.to_string_lossy(),
            })
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            if let Some(base) = self.root.parent() {
                let _ = fs::remove_dir_all(base);
            }
        }
    }

    #[test]
    fn reindex_full_indexes_the_workspace_and_reports_status() {
        let f = Fixture::new("full");
        let status = handle_reindex_full(&f.params()).unwrap();
        assert_eq!(status["fileCount"], json!(1));
        assert_eq!(status["staleCount"], json!(0));
        assert!(status["chunkCount"].as_u64().unwrap() >= 1);
        assert!(status["lastIndexed"].is_string());
    }

    #[test]
    fn status_before_any_index_reports_everything_stale() {
        let f = Fixture::new("status-cold");
        let status = handle_status(&f.params()).unwrap();
        assert_eq!(status["fileCount"], json!(0));
        assert_eq!(status["staleCount"], json!(1));
        assert_eq!(status["lastIndexed"], Value::Null);
    }

    #[test]
    fn reindex_incremental_picks_up_a_new_file() {
        let f = Fixture::new("incremental");
        handle_reindex_full(&f.params()).unwrap();
        fs::write(f.root.join("extra.md"), "# Extra\n\nMore text.\n").unwrap();
        assert_eq!(handle_status(&f.params()).unwrap()["staleCount"], json!(1));

        let status = handle_reindex_incremental(&f.params()).unwrap();
        assert_eq!(status["fileCount"], json!(2));
        assert_eq!(status["staleCount"], json!(0));
    }

    #[test]
    fn search_returns_a_cited_hit() {
        let f = Fixture::new("search");
        handle_reindex_full(&f.params()).unwrap();
        let mut params = f.params();
        params["query"] = json!("wombat");
        let result = handle_search(&params).unwrap();
        let hits = result["hits"].as_array().unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["file"], json!("guide.md"));
        assert!(hits[0]["anchor"].is_string());
    }

    #[test]
    fn missing_params_are_invalid_params_not_a_panic() {
        let err = handle_reindex_full(&json!({})).unwrap_err();
        assert_eq!(err.code, error_codes::INVALID_PARAMS);
        let f = Fixture::new("no-query");
        let err = handle_search(&f.params()).unwrap_err();
        assert_eq!(err.code, error_codes::INVALID_PARAMS);
        let err = handle_status(&json!({ "storagePath": "x" })).unwrap_err();
        assert_eq!(err.code, error_codes::INVALID_PARAMS);
    }

    #[test]
    fn dispatch_ignores_methods_outside_this_namespace() {
        let mut d = dispatch();
        assert!(d("mode/get", &json!({})).is_none());
        assert!(d("ping", &json!({})).is_none());
    }
}
