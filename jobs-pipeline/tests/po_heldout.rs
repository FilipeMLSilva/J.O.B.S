//! Independent held-out evaluation of the PO-mode ambiguity detector.
//!
//! Unlike `tests/po_fixtures.rs`, these 15 fixtures (`tests/fixtures/po-heldout/`)
//! were labelled by a second party, in a fictional domain the detector's
//! author never saw (a ferry-booking app), WITHOUT reading
//! `src/po/detector.rs` or `src/po/parser.rs` first — only the spec's finding
//! categories and `src/po/schema.rs` / `tests/po_fixtures.rs` (for the
//! `.expected.json` format and the `eval_key` convention). The point is to
//! measure generalisation, not to re-confirm the author's own fixtures.
//!
//! This test is **report-only**: it prints TP/FP/FN/precision/recall and does
//! NOT assert a target, so a lower score here does not fail the build. See
//! the hand-off report for the numbers and the miss/false-alarm analysis.

use jobs_pipeline::po::{detect, parse, Glossary};
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;

struct Fixture {
    name: String,
    story: String,
    glossary: Glossary,
    expected: HashSet<String>,
}

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/po-heldout")
}

fn load_fixtures() -> Vec<Fixture> {
    let dir = fixtures_dir();
    let mut story_files: Vec<PathBuf> = fs::read_dir(&dir)
        .unwrap_or_else(|e| panic!("reading fixtures dir {dir:?}: {e}"))
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|p| p.to_string_lossy().ends_with(".story.txt"))
        .collect();
    story_files.sort();

    story_files
        .into_iter()
        .map(|story_path| {
            let name = story_path
                .file_name()
                .unwrap()
                .to_string_lossy()
                .trim_end_matches(".story.txt")
                .to_string();

            let story = fs::read_to_string(&story_path)
                .unwrap_or_else(|e| panic!("reading {story_path:?}: {e}"));

            let expected_path = dir.join(format!("{name}.expected.json"));
            let expected_json = fs::read_to_string(&expected_path)
                .unwrap_or_else(|e| panic!("reading {expected_path:?}: {e}"));
            let expected_list: Vec<String> = serde_json::from_str(&expected_json)
                .unwrap_or_else(|e| panic!("parsing {expected_path:?}: {e}"));
            let expected: HashSet<String> = expected_list.into_iter().collect();

            let glossary_path = dir.join(format!("{name}.glossary.txt"));
            let glossary = if glossary_path.exists() {
                let text = fs::read_to_string(&glossary_path)
                    .unwrap_or_else(|e| panic!("reading {glossary_path:?}: {e}"));
                Glossary::from_terms(text.lines().map(|l| l.trim()).filter(|l| !l.is_empty()))
            } else {
                Glossary::empty()
            };

            Fixture {
                name,
                story,
                glossary,
                expected,
            }
        })
        .collect()
}

#[test]
fn fifteen_heldout_fixtures_are_present() {
    let fixtures = load_fixtures();
    assert_eq!(
        fixtures.len(),
        15,
        "expected 15 held-out fixtures, found {}",
        fixtures.len()
    );
}

/// Report-only: prints precision/recall and per-fixture misses over the
/// held-out set. Does NOT assert a target — a regression here is a finding
/// to review, not a build failure.
#[test]
fn detector_precision_and_recall_over_heldout_fixtures() {
    let fixtures = load_fixtures();
    assert_eq!(
        fixtures.len(),
        15,
        "expected 15 held-out fixtures, found {}",
        fixtures.len()
    );

    let mut true_positives = 0usize;
    let mut false_positives = 0usize;
    let mut false_negatives = 0usize;

    let mut per_fixture_report = Vec::new();

    for fixture in &fixtures {
        let parsed = parse(&fixture.story);
        let predicted: HashSet<String> = detect(&fixture.story, &parsed, &fixture.glossary)
            .into_iter()
            .map(|f| f.eval_key())
            .collect();

        let tp = predicted.intersection(&fixture.expected).count();
        let fp = predicted.difference(&fixture.expected).count();
        let fn_ = fixture.expected.difference(&predicted).count();

        true_positives += tp;
        false_positives += fp;
        false_negatives += fn_;

        if fp > 0 || fn_ > 0 {
            let mut extra: Vec<_> = predicted.difference(&fixture.expected).cloned().collect();
            extra.sort();
            let mut missing: Vec<_> = fixture.expected.difference(&predicted).cloned().collect();
            missing.sort();
            per_fixture_report.push(format!(
                "  {} — unexpected (FP): {:?}, missed (FN): {:?}",
                fixture.name, extra, missing
            ));
        }
    }

    let precision = if true_positives + false_positives == 0 {
        1.0
    } else {
        true_positives as f64 / (true_positives + false_positives) as f64
    };
    let recall = if true_positives + false_negatives == 0 {
        1.0
    } else {
        true_positives as f64 / (true_positives + false_negatives) as f64
    };

    println!(
        "PO detector HELD-OUT eval over {} fixtures: TP={} FP={} FN={} precision={:.4} recall={:.4}",
        fixtures.len(),
        true_positives,
        false_positives,
        false_negatives,
        precision,
        recall
    );
    if !per_fixture_report.is_empty() {
        println!("Mismatches:\n{}", per_fixture_report.join("\n"));
    } else {
        println!("No mismatches — every held-out fixture matched exactly.");
    }

    // Report-only: intentionally no assert!(precision >= ...) / assert!(recall >= ...).
    // This test always passes (given the fixture-count assert above) so a
    // score regression here surfaces via the printed report, not a CI failure.
}
