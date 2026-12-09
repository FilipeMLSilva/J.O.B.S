//! The docs index itself: builds and incrementally updates a BM25 index
//! over whatever a `DocSource` returns, persisted under a caller-supplied
//! storage directory (the design notes C10: "stored in the extension's
//! global storage (path passed in)").
//!
//! `reindex_full` and `reindex_incremental` both funnel through `plan()`
//! (a pure diff against the last-persisted per-file content hash) and
//! `apply()` (which acts on exactly that diff) — so a full rebuild and an
//! incremental update of the same final tree touch the same files and
//! produce byte-for-byte identical output modulo the `last_indexed`
//! timestamp. That identity is what M2's breakpoint checks: edit one
//! fixture doc and the incremental path touches exactly that file; a clean
//! rebuild of the same tree matches it hash for hash (`tests/incremental.rs`).

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::bm25;
use crate::chunk::{chunk_markdown, Chunk};
use crate::error::DocsError;
use crate::hash::content_hash;
use crate::source::{DocRef, DocSource};

const SCHEMA_VERSION: u32 = 1;
const INDEX_FILE_NAME: &str = "docs-index.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct FileEntry {
    hash: String,
    chunk_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Persisted {
    schema_version: u32,
    source_id: String,
    last_indexed: Option<String>,
    files: BTreeMap<String, FileEntry>,
    chunks: Vec<Chunk>,
}

/// What a diff against the source found, before anything is written.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReindexPlan {
    pub added: Vec<DocRef>,
    pub changed: Vec<DocRef>,
    pub removed: Vec<String>,
}

impl ReindexPlan {
    pub fn touched_count(&self) -> usize {
        self.added.len() + self.changed.len() + self.removed.len()
    }

    pub fn is_empty(&self) -> bool {
        self.touched_count() == 0
    }
}

/// What actually happened after a plan was applied and persisted.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReindexReport {
    pub indexed_files: usize,
    pub removed_files: usize,
    pub chunk_count: usize,
}

/// `docs status` (the design notes C10): "last indexed, file count, stale
/// count" — chunk count carried alongside since a caller showing file count
/// invariably wants to show chunk count next to it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocsStatus {
    pub last_indexed: Option<String>,
    pub file_count: usize,
    pub chunk_count: usize,
    pub stale_count: usize,
}

/// One search result: a chunk plus the citation P4 needs to point back at
/// it (the design notes C10: "Search returns chunks with file + heading
/// anchors, which are the citations P4 will need").
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchHit {
    pub file: String,
    pub heading: String,
    pub anchor: String,
    pub heading_path: Vec<String>,
    pub score: f64,
    pub snippet: String,
}

/// What `DocIndex::verify` found. `ok()` is true only when every list is empty.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VerifyReport {
    pub files_checked: usize,
    pub unindexed_files: Vec<String>,
    pub stale_files: Vec<String>,
    pub removed_files: Vec<String>,
    pub orphan_chunks: usize,
    pub missing_chunks: Vec<String>,
}

impl VerifyReport {
    pub fn ok(&self) -> bool {
        self.unindexed_files.is_empty()
            && self.stale_files.is_empty()
            && self.removed_files.is_empty()
            && self.orphan_chunks == 0
            && self.missing_chunks.is_empty()
    }
}

pub struct DocIndex {
    storage_dir: PathBuf,
    source_id: String,
    last_indexed: Option<String>,
    files: BTreeMap<String, FileEntry>,
    chunks: Vec<Chunk>,
}

impl DocIndex {
    /// Loads a previously persisted index from `storage_dir`, or starts a
    /// fresh, empty one if none exists yet — or if what's on disk was built
    /// from a different `source_id` or an older schema, in which case it is
    /// never mixed into this one's results. Never touches a `DocSource`
    /// itself; call `reindex_full`/`reindex_incremental` to populate it.
    pub fn open(storage_dir: impl Into<PathBuf>, source_id: &str) -> Result<Self, DocsError> {
        let storage_dir = storage_dir.into();
        let path = storage_dir.join(INDEX_FILE_NAME);
        if path.is_file() {
            let raw = fs::read_to_string(&path)?;
            let persisted: Persisted = serde_json::from_str(&raw)?;
            if persisted.schema_version == SCHEMA_VERSION && persisted.source_id == source_id {
                return Ok(Self {
                    storage_dir,
                    source_id: persisted.source_id,
                    last_indexed: persisted.last_indexed,
                    files: persisted.files,
                    chunks: persisted.chunks,
                });
            }
        }
        Ok(Self {
            storage_dir,
            source_id: source_id.to_string(),
            last_indexed: None,
            files: BTreeMap::new(),
            chunks: Vec::new(),
        })
    }

    /// Persists the index to `storage_dir/docs-index.json`, written via a
    /// temp file + rename so a crash mid-write never leaves a truncated
    /// index behind — same durability shape as `jobs-record`'s
    /// `RecordStore::rewrite`.
    pub fn save(&self) -> Result<(), DocsError> {
        fs::create_dir_all(&self.storage_dir)?;
        let persisted = Persisted {
            schema_version: SCHEMA_VERSION,
            source_id: self.source_id.clone(),
            last_indexed: self.last_indexed.clone(),
            files: self.files.clone(),
            chunks: self.chunks.clone(),
        };
        let json = serde_json::to_string_pretty(&persisted)?;
        let tmp = self.storage_dir.join(format!("{INDEX_FILE_NAME}.tmp"));
        fs::write(&tmp, json)?;
        fs::rename(&tmp, self.storage_dir.join(INDEX_FILE_NAME))?;
        Ok(())
    }

    /// Diffs `source`'s current listing against what is persisted, without
    /// changing anything. Shared by `status()` (report only) and
    /// `reindex_incremental()` (report, then act on exactly this) — one
    /// diff, two callers, so they can never disagree about what "stale"
    /// means.
    pub fn plan(&self, source: &dyn DocSource) -> Result<ReindexPlan, DocsError> {
        let current = source.list()?;
        let mut plan = ReindexPlan::default();
        let mut seen: BTreeSet<String> = BTreeSet::new();

        for doc_ref in &current {
            seen.insert(doc_ref.path.clone());
            match self.files.get(&doc_ref.path) {
                None => plan.added.push(doc_ref.clone()),
                Some(entry) => {
                    let content = source.read(doc_ref)?;
                    if content_hash(content.text.as_bytes()) != entry.hash {
                        plan.changed.push(doc_ref.clone());
                    }
                }
            }
        }
        for path in self.files.keys() {
            if !seen.contains(path) {
                plan.removed.push(path.clone());
            }
        }
        Ok(plan)
    }

    /// Re-chunks and re-hashes exactly the files `plan()` finds added or
    /// changed, drops chunks for removed files, and persists the result.
    /// An unchanged file is never re-read or re-chunked — the entire point
    /// of running `plan()` first.
    pub fn reindex_incremental(
        &mut self,
        source: &dyn DocSource,
    ) -> Result<ReindexReport, DocsError> {
        let plan = self.plan(source)?;
        self.apply(source, &plan)
    }

    pub fn reindex_full(&mut self, source: &dyn DocSource) -> Result<ReindexReport, DocsError> {
        self.files.clear();
        self.chunks.clear();
        let current = source.list()?;
        let plan = ReindexPlan {
            added: current,
            changed: Vec::new(),
            removed: Vec::new(),
        };
        self.apply(source, &plan)
    }

    fn apply(
        &mut self,
        source: &dyn DocSource,
        plan: &ReindexPlan,
    ) -> Result<ReindexReport, DocsError> {
        let removed: BTreeSet<&str> = plan.removed.iter().map(String::as_str).collect();
        self.chunks
            .retain(|chunk| !removed.contains(chunk.file.as_str()));
        for path in &plan.removed {
            self.files.remove(path);
        }

        for doc_ref in plan.added.iter().chain(plan.changed.iter()) {
            let content = source.read(doc_ref)?;
            let hash = content_hash(content.text.as_bytes());
            self.chunks.retain(|chunk| chunk.file != doc_ref.path);
            let mut new_chunks = chunk_markdown(&doc_ref.path, &content.text);
            let chunk_ids = new_chunks.iter().map(Chunk::id).collect();
            self.chunks.append(&mut new_chunks);
            self.files
                .insert(doc_ref.path.clone(), FileEntry { hash, chunk_ids });
        }

        // Deterministic order regardless of which files were touched or
        // what order the source listed them in — required for the
        // byte-for-byte equality M2's breakpoint checks (a clean rebuild
        // must serialize identically to an incrementally-updated index of
        // the same final tree).
        self.chunks
            .sort_by(|a, b| a.file.cmp(&b.file).then(a.chunk_index.cmp(&b.chunk_index)));

        self.last_indexed = Some(now_iso8601());
        self.save()?;

        Ok(ReindexReport {
            indexed_files: plan.added.len() + plan.changed.len(),
            removed_files: plan.removed.len(),
            chunk_count: self.chunks.len(),
        })
    }

    /// Last-indexed time, file/chunk counts, and how many files have
    /// changed on disk since the last reindex (the design notes C10:
    /// "`docs status` shows last indexed, file count, stale count").
    /// Always live — `stale_count` re-diffs against `source` on every call
    /// rather than trusting a cached flag, the same "recompute rather than
    /// trust a stale number" rule `plan()` itself exists to serve.
    pub fn status(&self, source: &dyn DocSource) -> Result<DocsStatus, DocsError> {
        let plan = self.plan(source)?;
        Ok(DocsStatus {
            last_indexed: self.last_indexed.clone(),
            file_count: self.files.len(),
            chunk_count: self.chunks.len(),
            stale_count: plan.touched_count(),
        })
    }

    /// `docs verify` (the design notes C5): does the persisted index agree
    /// with itself and with `source`? Reports files added, changed or removed
    /// since the last index, chunks whose file is no longer tracked, and files
    /// whose recorded chunk ids are missing from the chunk list. Read-only;
    /// no model, no network.
    pub fn verify(&self, source: &dyn DocSource) -> Result<VerifyReport, DocsError> {
        let plan = self.plan(source)?;
        let chunk_ids: BTreeSet<String> = self.chunks.iter().map(Chunk::id).collect();
        let orphan_chunks = self
            .chunks
            .iter()
            .filter(|c| !self.files.contains_key(&c.file))
            .count();
        let mut missing_chunks = Vec::new();
        for (path, entry) in &self.files {
            if entry.chunk_ids.iter().any(|id| !chunk_ids.contains(id)) {
                missing_chunks.push(path.clone());
            }
        }
        Ok(VerifyReport {
            files_checked: self.files.len(),
            unindexed_files: plan.added.into_iter().map(|d| d.path).collect(),
            stale_files: plan.changed.into_iter().map(|d| d.path).collect(),
            removed_files: plan.removed,
            orphan_chunks,
            missing_chunks,
        })
    }

    /// The chunk at `file` + `anchor` (empty anchor = the preamble), if
    /// indexed. P4's citation check resolves against this.
    pub fn chunk(&self, file: &str, anchor: &str) -> Option<&Chunk> {
        self.chunks
            .iter()
            .find(|c| c.file == file && c.anchor == anchor)
    }

    pub fn file_count(&self) -> usize {
        self.files.len()
    }

    pub fn chunk_count(&self) -> usize {
        self.chunks.len()
    }

    pub fn last_indexed(&self) -> Option<&str> {
        self.last_indexed.as_deref()
    }

    /// Chunks matching `query`, best first, each carrying the file and
    /// heading anchor a citation needs (the design notes C10: "Search
    /// returns chunks with file + heading anchors, which are the citations
    /// P4 will need").
    pub fn search(&self, query: &str, limit: usize) -> Vec<SearchHit> {
        bm25::search(&self.chunks, query, limit)
            .into_iter()
            .map(|(index, score)| {
                let chunk = &self.chunks[index];
                SearchHit {
                    file: chunk.file.clone(),
                    heading: chunk.heading.clone(),
                    anchor: chunk.anchor.clone(),
                    heading_path: chunk.heading_path.clone(),
                    score,
                    snippet: snippet_of(&chunk.text),
                }
            })
            .collect()
    }
}

fn snippet_of(text: &str) -> String {
    const MAX: usize = 240;
    if text.len() <= MAX {
        return text.to_string();
    }
    let mut end = MAX;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

/// `unix_seconds` as `YYYY-MM-DDTHH:MM:SSZ`, UTC. Hand-rolled (Howard
/// Hinnant's `civil_from_days`, public-domain, widely reused) rather than
/// pulling in `chrono` for one display-only timestamp field this crate
/// never parses back arithmetically.
fn now_iso8601() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let duration = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    format_unix_seconds(duration.as_secs())
}

fn format_unix_seconds(unix_seconds: u64) -> String {
    let days = (unix_seconds / 86_400) as i64;
    let secs_of_day = unix_seconds % 86_400;
    let (y, m, d) = civil_from_days(days);
    let hh = secs_of_day / 3600;
    let mm = (secs_of_day % 3600) / 60;
    let ss = secs_of_day % 60;
    format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}Z")
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::LocalMarkdownSource;
    use std::path::Path;

    include!("../tests/support/scratch.rs");

    fn temp_dir(name: &str) -> PathBuf {
        scratch_register(std::env::temp_dir().join(format!(
            "jobs-docs-index-test-{}-{name}",
            std::process::id()
        )))
    }

    fn write_fixture(root: &Path) {
        fs::create_dir_all(root).unwrap();
        fs::write(
            root.join("guide.md"),
            "# Guide\n\nintro text\n\n## Setup\n\nrun the installer",
        )
        .unwrap();
        fs::write(
            root.join("faq.md"),
            "# FAQ\n\n## Billing\n\nask about the quota here",
        )
        .unwrap();
    }

    #[test]
    fn full_rebuild_reports_files_and_chunks() {
        let docs_root = temp_dir("full-docs");
        let storage = temp_dir("full-storage");
        let _ = fs::remove_dir_all(&docs_root);
        let _ = fs::remove_dir_all(&storage);
        write_fixture(&docs_root);

        let source = LocalMarkdownSource::new(&docs_root);
        let mut index = DocIndex::open(&storage, source.source_id()).unwrap();
        let report = index.reindex_full(&source).unwrap();

        assert_eq!(report.indexed_files, 2);
        assert_eq!(report.removed_files, 0);
        assert_eq!(index.file_count(), 2);
        assert_eq!(index.chunk_count(), 4); // guide: 2 chunks, faq: 2 chunks
        assert!(index.last_indexed().is_some());

        let _ = fs::remove_dir_all(&docs_root);
        let _ = fs::remove_dir_all(&storage);
    }

    #[test]
    fn status_before_any_index_exists_reports_everything_as_stale() {
        let docs_root = temp_dir("status-docs");
        let storage = temp_dir("status-storage");
        let _ = fs::remove_dir_all(&docs_root);
        let _ = fs::remove_dir_all(&storage);
        write_fixture(&docs_root);

        let source = LocalMarkdownSource::new(&docs_root);
        let index = DocIndex::open(&storage, source.source_id()).unwrap();
        let status = index.status(&source).unwrap();

        assert_eq!(status.last_indexed, None);
        assert_eq!(status.file_count, 0);
        assert_eq!(status.chunk_count, 0);
        assert_eq!(status.stale_count, 2);

        let _ = fs::remove_dir_all(&docs_root);
        let _ = fs::remove_dir_all(&storage);
    }

    #[test]
    fn reload_from_disk_reproduces_the_same_index() {
        let docs_root = temp_dir("reload-docs");
        let storage = temp_dir("reload-storage");
        let _ = fs::remove_dir_all(&docs_root);
        let _ = fs::remove_dir_all(&storage);
        write_fixture(&docs_root);

        let source = LocalMarkdownSource::new(&docs_root);
        {
            let mut index = DocIndex::open(&storage, source.source_id()).unwrap();
            index.reindex_full(&source).unwrap();
        }
        let reloaded = DocIndex::open(&storage, source.source_id()).unwrap();
        assert_eq!(reloaded.file_count(), 2);
        assert_eq!(reloaded.chunk_count(), 4);
        let status = reloaded.status(&source).unwrap();
        assert_eq!(status.stale_count, 0);

        let _ = fs::remove_dir_all(&docs_root);
        let _ = fs::remove_dir_all(&storage);
    }

    #[test]
    fn search_returns_file_and_anchor_citations() {
        let docs_root = temp_dir("search-docs");
        let storage = temp_dir("search-storage");
        let _ = fs::remove_dir_all(&docs_root);
        let _ = fs::remove_dir_all(&storage);
        write_fixture(&docs_root);

        let source = LocalMarkdownSource::new(&docs_root);
        let mut index = DocIndex::open(&storage, source.source_id()).unwrap();
        index.reindex_full(&source).unwrap();

        let hits = index.search("quota", 5);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].file, "faq.md");
        assert_eq!(hits[0].heading, "Billing");
        assert_eq!(hits[0].anchor, "billing");
        assert_eq!(
            hits[0].heading_path,
            vec!["FAQ".to_string(), "Billing".to_string()]
        );

        let _ = fs::remove_dir_all(&docs_root);
        let _ = fs::remove_dir_all(&storage);
    }

    #[test]
    fn different_source_id_does_not_reuse_a_stale_index() {
        let storage = temp_dir("cross-source-storage");
        let _ = fs::remove_dir_all(&storage);

        {
            let docs_root = temp_dir("cross-source-docs-a");
            let _ = fs::remove_dir_all(&docs_root);
            write_fixture(&docs_root);
            let source = LocalMarkdownSource::new(&docs_root);
            let mut index = DocIndex::open(&storage, "local-markdown").unwrap();
            index.reindex_full(&source).unwrap();
            let _ = fs::remove_dir_all(&docs_root);
        }

        let reopened = DocIndex::open(&storage, "confluence").unwrap();
        assert_eq!(reopened.file_count(), 0);
        assert_eq!(reopened.chunk_count(), 0);

        let _ = fs::remove_dir_all(&storage);
    }

    #[test]
    fn unix_epoch_formats_as_expected() {
        assert_eq!(format_unix_seconds(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_unix_seconds(86_400), "1970-01-02T00:00:00Z");
        assert_eq!(format_unix_seconds(86_400 + 3_661), "1970-01-02T01:01:01Z");
    }
}
