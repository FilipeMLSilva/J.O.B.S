//! Second independent held-out evaluation of the PO-mode ambiguity detector.
//!
//! The original `tests/po_heldout.rs` set (ferry-booking domain) was used to
//! fix the detector, so it is no longer independent. This is a *fresh* set —
//! 20 fixtures (`tests/fixtures/po-heldout2/`), a community-garden domain,
//! labelled from the spec's finding categories plus `src/po/schema.rs` and
//! the `Finding::eval_key` key-format doc comment ONLY — without opening
//! `src/po/detector.rs`, `src/po/parser.rs`, or either existing fixture
//! folder first. The point is to measure generalisation again, on ground
//! the detector's author has not tuned against.
//!
//! Precision is the P1 gate (the design notes Stage P, decision 2026-09-28):
//! this test asserts precision >= 0.90 over held-out2 and fails the build if
//! P1 regresses below it. Recall is report-only here — the >= 90% recall
//! target moved to P3, measured on P1+P3 combined, because P1's misses
//! (paraphrased technical intent, amount idioms) need a model reading
//! intent rather than more regex. See the hand-off report and the dated
//! note in the design notes for the numbers and the miss/false-alarm
//! analysis.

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
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/po-heldout2")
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
fn twenty_heldout2_fixtures_are_present() {
    let fixtures = load_fixtures();
    assert_eq!(
        fixtures.len(),
        20,
        "expected 20 held-out2 fixtures, found {}",
        fixtures.len()
    );
}

/// Asserts precision >= 0.90 over the held-out2 set (P1's gate, per
/// the design notes Stage P). Recall is printed but not asserted — its
/// >= 90% target now applies to P1+P3 combined, not to P1 alone.
#[test]
fn detector_precision_and_recall_over_heldout2_fixtures() {
    let fixtures = load_fixtures();
    assert_eq!(
        fixtures.len(),
        20,
        "expected 20 held-out2 fixtures, found {}",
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
        "PO detector HELD-OUT2 eval over {} fixtures: TP={} FP={} FN={} precision={:.4} recall={:.4}",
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
        println!("No mismatches — every held-out2 fixture matched exactly.");
    }

    // P1's gate (the design notes Stage P, decision 2026-09-28): precision
    // must hold >= 90% on this independent held-out set. Recall is
    // intentionally not asserted here — its >= 90% target applies to
    // P1+P3 combined (measured in P3's own eval), not to P1 alone, because
    // P1's structural misses (paraphrased intent, amount idioms) need a
    // model-backed pass to close.
    assert!(
        precision >= 0.90,
        "P1 gate: precision {:.4} is below the 0.90 held-out2 target",
        precision
    );
}
