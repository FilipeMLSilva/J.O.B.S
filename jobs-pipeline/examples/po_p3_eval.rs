//! Lab-only recall measurement: P1 (deterministic) + P3 (model-proposed,
//! VERIFY-gated) combined, over the `po-heldout2` fixture set, using a
//! `ModelClient` that shells out to the GitHub Copilot CLI (`copilot`).
//!
//! This lives under `examples/` specifically so it never ships: neither
//! `cargo build -p jobs-core` nor the extension packaging step
//! (`jobs-guard`'s package scan / A4) touches a crate's `examples/`
//! directory — only `jobs-core`'s own binary and `extension/dist/` are
//! bundled into the VSIX.
//!
//! Run: `cargo run -p jobs-pipeline --example po_p3_eval`
//!
//! Per the M2 dispatch brief (the design notes, 2026-09-28): if `copilot`
//! isn't installed or authenticated, this prints a plain statement and
//! exits non-zero. It never falls back to an Anthropic/Claude API or GitHub
//! Models — PO mode's model surface is Copilot-only via `vscode.lm`/
//! `jobs-bridge` in production (see the design notes's Stage P constraints,
//! "Copilot-only"), and this lab-only client mirrors that boundary by
//! refusing to substitute a different provider rather than quietly using
//! one to get a number.

use jobs_pipeline::po::{
    detect, parse, propose_edge_cases, Finding, Glossary, ModelClient, ModelClientError,
};
use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::Command;

struct Fixture {
    name: String,
    story: String,
    glossary: Glossary,
    expected: HashSet<String>,
}

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/po-heldout2")
}

fn load_fixtures(dir: &Path) -> Vec<Fixture> {
    let mut story_files: Vec<PathBuf> = fs::read_dir(dir)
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

/// Shells out to the GitHub Copilot CLI (`copilot`) for one non-interactive
/// completion.
///
/// **This invocation is unverified against a real install.** This lab
/// machine does not have `copilot` on PATH — checked 2026-09-28 via
/// `copilot --version` / `copilot --help` in Git Bash and
/// `Get-Command copilot` in PowerShell, all empty — so there was nothing to
/// test the flags against. `-p <prompt>` mirrors the one-shot non-interactive
/// pattern GitHub's `copilot` CLI documents; if that turns out to be wrong
/// once the CLI is actually available (at work, on macOS), it will surface
/// immediately here as a non-zero exit or unparseable output, not silently.
struct CopilotCliClient;

impl ModelClient for CopilotCliClient {
    fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
        let output = Command::new("copilot")
            .arg("-p")
            .arg(prompt)
            .output()
            .map_err(|e| ModelClientError(format!("failed to spawn 'copilot': {e}")))?;

        if !output.status.success() {
            return Err(ModelClientError(format!(
                "'copilot' exited with {}: {}",
                output.status,
                String::from_utf8_lossy(&output.stderr)
            )));
        }
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    }
}

/// `Ok(version string)` if `copilot` is on PATH and runs; a plain diagnostic
/// in `Err` otherwise. Never panics — an unusable CLI is a normal, expected
/// outcome on a machine that hasn't installed it, not a crash.
fn check_copilot_cli() -> Result<String, String> {
    match Command::new("copilot").arg("--version").output() {
        Ok(output) if output.status.success() => {
            let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if version.is_empty() {
                Ok("(no version string printed, but the command exited 0)".to_string())
            } else {
                Ok(version)
            }
        }
        Ok(output) => Err(format!(
            "'copilot --version' exited with {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr)
        )),
        Err(e) if e.kind() == ErrorKind::NotFound => Err(
            "GitHub Copilot CLI ('copilot') is not installed / not on PATH on this machine."
                .to_string(),
        ),
        Err(e) => Err(format!("failed to run 'copilot --version': {e}")),
    }
}

fn main() {
    match check_copilot_cli() {
        Ok(version) => {
            println!("Found GitHub Copilot CLI: {version}");
        }
        Err(reason) => {
            println!("P1+P3 recall eval STOPPED — GitHub Copilot CLI is not usable here.");
            println!("Reason: {reason}");
            println!(
                "This eval deliberately does not fall back to any other model API (no \
                 Anthropic/Claude API, no GitHub Models) — PO mode's production model \
                 surface is Copilot-only via vscode.lm/jobs-bridge, and this lab-only \
                 client mirrors that constraint rather than substituting a different \
                 provider to get a number."
            );
            std::process::exit(1);
        }
    }

    let client = CopilotCliClient;
    let dir = fixtures_dir();
    let fixtures = load_fixtures(&dir);
    if fixtures.len() != 20 {
        eprintln!(
            "expected 20 po-heldout2 fixtures, found {} in {:?}",
            fixtures.len(),
            dir
        );
        std::process::exit(1);
    }

    let mut true_positives = 0usize;
    let mut false_positives = 0usize;
    let mut false_negatives = 0usize;
    let mut model_call_failures = 0usize;

    for fixture in &fixtures {
        let parsed = parse(&fixture.story);
        let p1_findings: Vec<Finding> = detect(&fixture.story, &parsed, &fixture.glossary);
        let propose_result = propose_edge_cases(&client, &fixture.story, &p1_findings);

        if propose_result
            .rejected
            .iter()
            .any(|r| r.starts_with("model_client_error") || r.starts_with("malformed_json"))
        {
            model_call_failures += 1;
        }

        let mut predicted: HashSet<String> = p1_findings.iter().map(|f| f.eval_key()).collect();
        predicted.extend(propose_result.findings.iter().map(|f| f.eval_key()));

        let tp = predicted.intersection(&fixture.expected).count();
        let fp = predicted.difference(&fixture.expected).count();
        let fn_count = fixture.expected.difference(&predicted).count();

        true_positives += tp;
        false_positives += fp;
        false_negatives += fn_count;

        println!(
            "{}: predicted={} expected={} tp={} fp={} fn={} (P3 accepted {}, rejected {})",
            fixture.name,
            predicted.len(),
            fixture.expected.len(),
            tp,
            fp,
            fn_count,
            propose_result.findings.len(),
            propose_result.rejected.len()
        );
    }

    if model_call_failures == fixtures.len() {
        println!(
            "WARNING: every fixture's P3 model call failed (model_call_failures={model_call_failures}/{}). \
             'copilot --version' worked but no completion succeeded — most likely not \
             authenticated, or the -p invocation above is wrong for this CLI version. \
             The numbers below are effectively P1-only and are NOT a valid P1+P3 measurement.",
            fixtures.len()
        );
    } else if model_call_failures > 0 {
        println!(
            "NOTE: {model_call_failures}/{} fixtures had a failed P3 model call and fell back to P1-only for that fixture.",
            fixtures.len()
        );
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
        "P1+P3 combined over {} po-heldout2 fixtures: TP={} FP={} FN={} precision={:.4} recall={:.4}",
        fixtures.len(),
        true_positives,
        false_positives,
        false_negatives,
        precision,
        recall
    );
}
