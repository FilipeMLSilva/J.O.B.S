//! M2's breakpoint, verbatim (the design notes C10): "Editing 1 fixture doc
//! -> incremental re-index touches exactly 1 file and search returns the
//! new content; a full re-index of the fixture set matches a clean build
//! byte-for-byte (same content hashes)." Plus deletion (not explicitly in
//! the breakpoint text but named in the milestone brief): "deleting a doc
//! removes its chunks, and stale count goes to 0 after a re-index."
//!
//! Every test copies `tests/fixtures/docs/` into a scratch directory first
//! — the fixtures themselves are never mutated, so the suite is safe to
//! re-run and to run in parallel with itself.

use std::fs;
use std::path::{Path, PathBuf};

use jobs_docs::{DocIndex, DocRef, DocSource, LocalMarkdownSource};

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/docs");

include!("support/scratch.rs");

fn scratch_dir(name: &str) -> PathBuf {
    scratch_register(std::env::temp_dir().join(format!(
        "jobs-docs-incremental-test-{}-{name}",
        std::process::id()
    )))
}

fn copy_dir(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).unwrap();
    for entry in fs::read_dir(src).unwrap() {
        let entry = entry.unwrap();
        let path = entry.path();
        let target = dst.join(entry.file_name());
        if path.is_dir() {
            copy_dir(&path, &target);
        } else {
            fs::copy(&path, &target).unwrap();
        }
    }
}

fn setup_docs(name: &str) -> PathBuf {
    let root = scratch_dir(name);
    let _ = fs::remove_dir_all(&root);
    copy_dir(Path::new(FIXTURES), &root);
    root
}

fn fresh_storage(name: &str) -> PathBuf {
    let dir = scratch_dir(name);
    let _ = fs::remove_dir_all(&dir);
    dir
}

fn strip_last_indexed(raw: &str) -> serde_json::Value {
    let mut value: serde_json::Value = serde_json::from_str(raw).unwrap();
    if let Some(obj) = value.as_object_mut() {
        obj.remove("last_indexed");
    }
    value
}

#[test]
fn editing_one_fixture_doc_touches_exactly_one_file_incrementally() {
    let docs_root = setup_docs("edit-one-docs");
    let storage = fresh_storage("edit-one-storage");

    let source = LocalMarkdownSource::new(&docs_root);
    let mut index = DocIndex::open(&storage, source.source_id()).unwrap();
    index.reindex_full(&source).unwrap();

    let target = docs_root.join("getting-started.md");
    let mut content = fs::read_to_string(&target).unwrap();
    content.push_str("\n\n## Deployment\n\nShipped as a single self-contained binary.\n");
    fs::write(&target, &content).unwrap();

    let plan = index.plan(&source).unwrap();
    assert_eq!(
        plan.touched_count(),
        1,
        "editing one doc should touch exactly one file"
    );
    assert_eq!(plan.added, Vec::new());
    assert_eq!(plan.removed, Vec::<String>::new());
    assert_eq!(
        plan.changed,
        vec![DocRef {
            path: "getting-started.md".to_string()
        }]
    );

    let report = index.reindex_incremental(&source).unwrap();
    assert_eq!(report.indexed_files, 1);
    assert_eq!(report.removed_files, 0);

    let hits = index.search("self-contained binary", 5);
    assert!(
        hits.iter()
            .any(|hit| hit.file == "getting-started.md" && hit.heading == "Deployment"),
        "search should surface the newly added content: {hits:?}"
    );

    let _ = fs::remove_dir_all(&docs_root);
    let _ = fs::remove_dir_all(&storage);
}

#[test]
fn full_rebuild_matches_an_incrementally_updated_index_byte_for_byte() {
    let docs_root = setup_docs("byte-match-docs");
    let storage_incremental = fresh_storage("byte-match-incremental");
    let storage_clean = fresh_storage("byte-match-clean");

    let source = LocalMarkdownSource::new(&docs_root);

    // A: full rebuild, edit one file, then incremental update.
    let mut incremental_index = DocIndex::open(&storage_incremental, source.source_id()).unwrap();
    incremental_index.reindex_full(&source).unwrap();
    let target = docs_root.join("architecture.md");
    let mut content = fs::read_to_string(&target).unwrap();
    content.push_str("\n\n## Deployment\n\nShipped as a single binary.\n");
    fs::write(&target, &content).unwrap();
    incremental_index.reindex_incremental(&source).unwrap();

    // B: one clean full rebuild of the tree exactly as it now stands.
    let mut clean_index = DocIndex::open(&storage_clean, source.source_id()).unwrap();
    clean_index.reindex_full(&source).unwrap();

    let raw_incremental = fs::read_to_string(storage_incremental.join("docs-index.json")).unwrap();
    let raw_clean = fs::read_to_string(storage_clean.join("docs-index.json")).unwrap();

    // `last_indexed` legitimately differs between two builds run moments
    // apart; everything else -- file hashes, chunk content, chunk order --
    // must match exactly.
    assert_eq!(
        strip_last_indexed(&raw_incremental),
        strip_last_indexed(&raw_clean),
        "an incrementally-updated index must match a clean rebuild of the same tree byte for byte"
    );

    let _ = fs::remove_dir_all(&docs_root);
    let _ = fs::remove_dir_all(&storage_incremental);
    let _ = fs::remove_dir_all(&storage_clean);
}

#[test]
fn two_clean_full_rebuilds_of_the_same_tree_are_byte_identical() {
    let docs_root = setup_docs("determinism-docs");
    let storage_a = fresh_storage("determinism-a");
    let storage_b = fresh_storage("determinism-b");

    let source = LocalMarkdownSource::new(&docs_root);
    let mut index_a = DocIndex::open(&storage_a, source.source_id()).unwrap();
    index_a.reindex_full(&source).unwrap();
    let mut index_b = DocIndex::open(&storage_b, source.source_id()).unwrap();
    index_b.reindex_full(&source).unwrap();

    let raw_a = fs::read_to_string(storage_a.join("docs-index.json")).unwrap();
    let raw_b = fs::read_to_string(storage_b.join("docs-index.json")).unwrap();
    assert_eq!(strip_last_indexed(&raw_a), strip_last_indexed(&raw_b));

    let _ = fs::remove_dir_all(&docs_root);
    let _ = fs::remove_dir_all(&storage_a);
    let _ = fs::remove_dir_all(&storage_b);
}

#[test]
fn deleting_a_doc_removes_its_chunks_and_stale_count_returns_to_zero() {
    let docs_root = setup_docs("delete-docs");
    let storage = fresh_storage("delete-storage");

    let source = LocalMarkdownSource::new(&docs_root);
    let mut index = DocIndex::open(&storage, source.source_id()).unwrap();
    index.reindex_full(&source).unwrap();
    let file_count_before = index.file_count();
    assert!(file_count_before >= 2);
    assert!(
        !index.search("quota", 5).is_empty(),
        "faq.md's content should be searchable before deletion"
    );

    fs::remove_file(docs_root.join("faq.md")).unwrap();

    let status_before_reindex = index.status(&source).unwrap();
    assert_eq!(
        status_before_reindex.stale_count, 1,
        "a removed file should show up as one stale file"
    );

    let report = index.reindex_incremental(&source).unwrap();
    assert_eq!(report.removed_files, 1);
    assert_eq!(report.indexed_files, 0);
    assert_eq!(index.file_count(), file_count_before - 1);
    assert!(
        index.search("quota", 5).is_empty(),
        "faq.md's chunks must be gone after reindex"
    );

    let status_after_reindex = index.status(&source).unwrap();
    assert_eq!(status_after_reindex.stale_count, 0);

    let _ = fs::remove_dir_all(&docs_root);
    let _ = fs::remove_dir_all(&storage);
}

#[test]
fn adding_a_new_doc_is_picked_up_incrementally() {
    let docs_root = setup_docs("add-docs");
    let storage = fresh_storage("add-storage");

    let source = LocalMarkdownSource::new(&docs_root);
    let mut index = DocIndex::open(&storage, source.source_id()).unwrap();
    index.reindex_full(&source).unwrap();
    let file_count_before = index.file_count();

    fs::write(
        docs_root.join("new-doc.md"),
        "# Brand New\n\nThis file did not exist during the first index build.",
    )
    .unwrap();

    let plan = index.plan(&source).unwrap();
    assert_eq!(plan.touched_count(), 1);
    assert_eq!(
        plan.added,
        vec![DocRef {
            path: "new-doc.md".to_string()
        }]
    );

    let report = index.reindex_incremental(&source).unwrap();
    assert_eq!(report.indexed_files, 1);
    assert_eq!(index.file_count(), file_count_before + 1);
    assert!(index
        .search("did not exist during", 5)
        .iter()
        .any(|h| h.file == "new-doc.md"));

    let _ = fs::remove_dir_all(&docs_root);
    let _ = fs::remove_dir_all(&storage);
}

#[test]
fn an_unchanged_tree_plans_nothing_stale() {
    let docs_root = setup_docs("noop-docs");
    let storage = fresh_storage("noop-storage");

    let source = LocalMarkdownSource::new(&docs_root);
    let mut index = DocIndex::open(&storage, source.source_id()).unwrap();
    index.reindex_full(&source).unwrap();

    let plan = index.plan(&source).unwrap();
    assert!(
        plan.is_empty(),
        "nothing changed since the last reindex, so nothing should be stale"
    );

    let _ = fs::remove_dir_all(&docs_root);
    let _ = fs::remove_dir_all(&storage);
}
