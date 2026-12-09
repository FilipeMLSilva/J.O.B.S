//! Expose Mechanism at the pipeline level: an edited prompt changes what a stage
//! sends, the trace records the overridden files with their hashes, and an invalid
//! file falls back with a warning. Throwaway homes only.

use std::cell::RefCell;
use std::fs;
use std::path::PathBuf;

use jobs_expose::folder::{export, load, ExportInput, Paths};
use jobs_expose::{registry, sha256_hex};
use jobs_pipeline::dev::refine::refine;
use jobs_pipeline::dev::ticket::Ticket;
use jobs_pipeline::model_client::{ModelClient, ModelClientError};

struct Capture(RefCell<Vec<String>>);
impl ModelClient for Capture {
    fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
        self.0.borrow_mut().push(prompt.to_string());
        Ok("refined".into())
    }
}

include!("../tests/support/scratch.rs");

fn home(name: &str) -> PathBuf {
    let d = scratch_register(
        std::env::temp_dir().join(format!("jobs-core-expose-{}-{name}", std::process::id())),
    );
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
}

fn ticket() -> Ticket {
    Ticket {
        id: "T-9".into(),
        title: "Add a thing".into(),
        description: "Touch `src/thing.rs`.".into(),
        repo: "o/r".into(),
        labels: vec![],
    }
}

fn exposed(name: &str) -> (PathBuf, Paths) {
    let h = home(name);
    let paths = Paths::for_home(&h);
    export(
        &paths,
        &ExportInput {
            version: "1".into(),
            ..Default::default()
        },
    )
    .unwrap();
    (h, paths)
}

#[test]
fn an_edited_prompt_changes_what_the_stage_sends_and_the_trace_lists_it_with_its_hash() {
    let (h, paths) = exposed("trace");
    let model = Capture(RefCell::new(vec![]));
    refine(&ticket(), &model);
    assert!(model.0.borrow()[0].starts_with("You are refining a development ticket"));

    let file = paths.root.join("prompts/dev-refine.prompt.md");
    let edited = fs::read_to_string(&file)
        .unwrap()
        .replace("You are refining", "HOUSE STYLE: you are refining");
    fs::write(&file, &edited).unwrap();
    let report = load(&paths, true);
    assert!(report.warnings.is_empty(), "{:?}", report.warnings);

    let model = Capture(RefCell::new(vec![]));
    refine(&ticket(), &model);
    let sent = model.0.borrow()[0].clone();
    assert!(sent.starts_with("HOUSE STYLE: you are refining"), "{sent}");
    assert!(
        sent.contains("Ticket T-9:") && sent.contains("TICKET_TITLE_START"),
        "{sent}"
    );

    let trace = jobs_trace::record_checks("run-1", "T-9", &[]);
    assert_eq!(trace.overrides.len(), 1);
    assert_eq!(trace.overrides[0].file, "prompts/dev-refine.prompt.md");
    assert_eq!(trace.overrides[0].sha256, sha256_hex(edited.as_bytes()));
    // And it survives the sanitized on-disk form.
    assert_eq!(trace.sanitized().overrides, trace.overrides);
    registry::clear();
    let _ = fs::remove_dir_all(&h);
}

#[test]
fn an_invalid_prompt_falls_back_to_the_built_in_with_a_named_warning() {
    let (h, paths) = exposed("fallback");
    let file = paths.root.join("prompts/dev-refine.prompt.md");
    let broken = fs::read_to_string(&file)
        .unwrap()
        .replace("{{TICKET_ID}}", "T-0");
    fs::write(&file, broken).unwrap();
    let report = load(&paths, true);
    assert_eq!(report.warnings.len(), 1);
    assert_eq!(report.warnings[0].file, "prompts/dev-refine.prompt.md");
    assert!(report.warnings[0].problem.contains("TICKET_ID"));
    let model = Capture(RefCell::new(vec![]));
    refine(&ticket(), &model);
    assert!(model.0.borrow()[0].contains("Ticket T-9:"), "built-in used");
    assert!(jobs_trace::record_checks("r", "T", &[])
        .overrides
        .is_empty());
    registry::clear();
    let _ = fs::remove_dir_all(&h);
}
