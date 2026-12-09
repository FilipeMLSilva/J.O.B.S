//! F3: every `error_kind` emitted anywhere in the repo has a deterministic cause row, so a
//! report never falls back to "unknown". Grep-driven: the emitted kinds are scraped from the
//! source, not listed here, so a new kind without a row fails this test.

use jobs_incident::cause::suspected_cause;
use regex::Regex;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(read) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in read.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if path.is_dir() {
            if matches!(
                name.as_str(),
                "target" | "node_modules" | "dist" | "dist-legacy" | ".git" | "out"
            ) {
                continue;
            }
            walk(&path, out);
        } else if name.ends_with(".rs") || name.ends_with(".ts") {
            out.push(path);
        }
    }
}

#[test]
fn every_emitted_error_kind_has_a_cause_row() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let mut files = Vec::new();
    walk(root, &mut files);

    let field = Regex::new(r#"error_kind:\s*"([a-z][a-z0-9_]*)""#).unwrap();
    let ts_field = Regex::new(r#"errorKind['"]?\s*[:=]\s*['"]([a-z][a-z0-9_]*)['"]"#).unwrap();
    let arm = Regex::new(r#"=>\s*"([a-z][a-z0-9_]*)""#).unwrap();
    let automation = Regex::new(r#""(automation_[a-z0-9_]+)""#).unwrap();

    let mut kinds = BTreeSet::new();
    for file in &files {
        let text = std::fs::read_to_string(file).unwrap_or_default();
        let name = file
            .to_string_lossy()
            .replace(std::path::MAIN_SEPARATOR, "/");
        if name.ends_with("jobs-incident/src/cause.rs") || name.ends_with("cause_coverage.rs") {
            continue;
        }
        for re in [&field, &ts_field] {
            for c in re.captures_iter(&text) {
                kinds.insert(c[1].to_string());
            }
        }
        // The two enum-to-kind functions: `X => "kind"` arms in the classifier.
        if name.ends_with("incident_classify.rs") {
            for c in arm.captures_iter(&text) {
                kinds.insert(c[1].to_string());
            }
        }
        if name.ends_with("automation_rpc.rs") {
            for c in automation.captures_iter(&text) {
                kinds.insert(c[1].to_string());
            }
        }
    }

    for expected in [
        "budget_exceeded",
        "automation_action_failed",
        "copilot_unavailable",
        "sidecar_crash",
        "pipeline_failed",
    ] {
        assert!(
            kinds.contains(expected),
            "the scrape no longer finds '{expected}': {kinds:?}"
        );
    }
    let unknown = suspected_cause("__never_a_kind__").summary;
    let missing: Vec<&String> = kinds
        .iter()
        .filter(|k| suspected_cause(k).summary == unknown)
        .collect();
    assert!(
        missing.is_empty(),
        "error_kinds with no cause row (fall to unknown): {missing:?}"
    );
}
