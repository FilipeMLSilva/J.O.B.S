//! P4 breakpoint: "100% of doc-filled gaps carry a resolvable citation across
//! the fixture set."
//!
//! The docs under `tests/fixtures/po-docs/docs/` are indexed by C10's real
//! `DocIndex` (not a fake), and every fill P4 proposes for the stories in
//! `tests/fixtures/po-docs/stories/` is checked against that index: the cited
//! file + anchor must exist and the quoted sentence must appear in that chunk
//! verbatim. The per-story expectations (which gaps a doc can fill, which
//! must go to the user) were written from the fixture text before the first
//! run and are not derived from P4's output.

use jobs_docs::{DocIndex, DocSource, LocalMarkdownSource};
use jobs_pipeline::po::{
    citation_resolves, detect, fill_gaps, parse, DocIndexPort, DocPassage, Glossary,
};
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;

struct IndexAdapter(DocIndex);

impl DocIndexPort for IndexAdapter {
    fn search(&self, query: &str, limit: usize) -> Vec<DocPassage> {
        let mut seen = HashSet::new();
        self.0
            .search(query, limit)
            .into_iter()
            .filter(|h| seen.insert((h.file.clone(), h.anchor.clone())))
            .filter_map(|h| {
                let chunk = self.0.chunk(&h.file, &h.anchor)?;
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

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/po-docs")
}

include!("support/scratch.rs");

fn build_index(tag: &str) -> (IndexAdapter, PathBuf) {
    let storage = scratch_register(
        std::env::temp_dir().join(format!("jobs-po-fill-{}-{tag}", std::process::id())),
    );
    let _ = fs::remove_dir_all(&storage);
    let source = LocalMarkdownSource::new(fixtures().join("docs"));
    let mut index = DocIndex::open(&storage, source.source_id()).unwrap();
    index.reindex_full(&source).unwrap();
    (IndexAdapter(index), storage)
}

/// story file stem -> (keys a doc must fill, keys that must go to the user).
#[allow(clippy::type_complexity)]
const EXPECTED: &[(&str, &[&str], &[&str])] = &[
    (
        "01_undefined_term_documented",
        &["undefined_term:berth_tier"],
        &["no_acceptance_criteria"],
    ),
    (
        "02_undefined_term_not_documented",
        &[],
        &["undefined_term:anchor_points", "no_acceptance_criteria"],
    ),
    (
        "03_vague_search_speed",
        &["vague_quantifier:fast", "vague_quantifier:quickly"],
        &["no_acceptance_criteria"],
    ),
    (
        "04_vague_not_documented",
        &[],
        &["vague_quantifier:user-friendly", "no_acceptance_criteria"],
    ),
    (
        "05_unbounded_export_list",
        &["unbounded_list:etc"],
        &["no_acceptance_criteria"],
    ),
    (
        "06_missing_parts_never_doc_filled",
        &["undefined_term:harbour_pass"],
        &["missing_actor", "missing_outcome", "no_acceptance_criteria"],
    ),
];

#[test]
fn every_doc_filled_gap_carries_a_citation_that_resolves() {
    let (index, storage) = build_index("resolve");
    let mut total_filled = 0;

    for (stem, expect_filled, expect_user) in EXPECTED {
        let story = fs::read_to_string(fixtures().join(format!("stories/{stem}.story.txt")))
            .unwrap_or_else(|e| panic!("{stem}: {e}"));
        let findings = detect(&story, &parse(&story), &Glossary::empty());
        let result = fill_gaps(&story, &findings, &index);

        let filled: HashSet<String> = result.filled.iter().map(|f| f.finding.eval_key()).collect();
        let to_user: HashSet<String> = result
            .to_user
            .iter()
            .map(|u| u.finding.eval_key())
            .collect();
        assert_eq!(
            filled,
            expect_filled.iter().map(|s| s.to_string()).collect(),
            "{stem}: doc-filled set"
        );
        assert_eq!(
            to_user,
            expect_user.iter().map(|s| s.to_string()).collect(),
            "{stem}: to-user set"
        );

        for fill in &result.filled {
            total_filled += 1;
            assert!(
                citation_resolves(&index, &fill.citation),
                "{stem}: citation does not resolve: {:?}",
                fill.citation
            );
            assert!(!fill.citation.file.is_empty() && !fill.citation.quote.is_empty());
            assert_eq!(fill.proposal, fill.citation.quote);
        }
        // Every finding lands in exactly one bucket.
        assert_eq!(result.filled.len() + result.to_user.len(), findings.len());
    }

    // Not vacuous: the set must actually contain doc-fills.
    assert!(total_filled >= 5, "only {total_filled} doc-filled gaps");
    let _ = fs::remove_dir_all(storage);
}

#[test]
fn a_tampered_citation_does_not_resolve() {
    let (index, storage) = build_index("tamper");
    let story =
        fs::read_to_string(fixtures().join("stories/01_undefined_term_documented.story.txt"))
            .unwrap();
    let findings = detect(&story, &parse(&story), &Glossary::empty());
    let result = fill_gaps(&story, &findings, &index);
    let mut citation = result.filled[0].citation.clone();

    let mut wrong_quote = citation.clone();
    wrong_quote
        .quote
        .push_str(" and something the doc never said");
    assert!(!citation_resolves(&index, &wrong_quote));

    citation.anchor = "no-such-heading".into();
    assert!(!citation_resolves(&index, &citation));
    let _ = fs::remove_dir_all(storage);
}
