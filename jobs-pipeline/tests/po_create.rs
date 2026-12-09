//! P6 breakpoint: "10 / 10 synthetic raw ideas produce a schema-valid story."
//!
//! Each idea in `tests/fixtures/po-create/ideas.json` is drafted by a fake
//! model client (the draft lives in the fixture, written before the run),
//! then driven through detect -> propose -> fill -> resolve exactly as the
//! sidecar does, with a scripted PO who picks the recommended option and
//! types a short answer for a missing story part. The finished story text is
//! checked by `validate_story_text`, which re-parses it.

use jobs_pipeline::model_client::ModelClientError;
use jobs_pipeline::po::refine::Target;
use jobs_pipeline::po::{
    start_creation, validate_story_text, Answer, DocIndexPort, DocPassage, Glossary, ModelClient,
};
use serde_json::Value;
use std::fs;
use std::path::PathBuf;

struct NoDocs;
impl DocIndexPort for NoDocs {
    fn search(&self, _q: &str, _l: usize) -> Vec<DocPassage> {
        Vec::new()
    }
    fn resolve(&self, _f: &str, _a: &str) -> Option<String> {
        None
    }
}

/// Answers the draft prompt from the fixture and every other prompt (P3)
/// with "nothing to add".
struct FakeModel {
    ideas: Vec<(String, Value)>,
}

impl ModelClient for FakeModel {
    fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
        if prompt.contains("story-drafting stage") {
            for (idea, draft) in &self.ideas {
                if prompt.contains(idea.as_str()) {
                    return Ok(format!("Here you go:\n{draft}"));
                }
            }
            return Err(ModelClientError("unknown idea".into()));
        }
        Ok("{\"findings\":[],\"edge_cases\":[]}".into())
    }
}

fn load() -> Vec<(String, Value)> {
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/po-create/ideas.json");
    let v: Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
    v.as_array()
        .unwrap()
        .iter()
        .map(|e| (e["idea"].as_str().unwrap().to_string(), e["draft"].clone()))
        .collect()
}

fn scripted_po(target: &Target) -> Answer {
    let text = match target {
        Target::AsA => Some("team member"),
        Target::IWant => Some("to get this done"),
        Target::SoThat => Some("the work is visible to everyone"),
        Target::AcceptanceCriteria => Some(
            "Given a signed-in user
When they use the feature
Then the result is shown",
        ),
        _ => None,
    };
    match text {
        Some(t) => Answer::Other {
            text: t.into(),
            why: None,
        },
        None => Answer::Chosen {
            option: 1,
            why: None,
        },
    }
}

#[test]
fn ten_of_ten_raw_ideas_produce_a_schema_valid_story() {
    let ideas = load();
    assert_eq!(ideas.len(), 10);
    let model = FakeModel {
        ideas: ideas.clone(),
    };
    let mut valid = 0;
    for (i, (idea, _)) in ideas.iter().enumerate() {
        let (mut session, _) = start_creation(
            &format!("c{i}"),
            idea,
            &Glossary::default(),
            &NoDocs,
            Some(&model),
        );
        while let Some(q) = session.current().cloned() {
            session.answer(&q.id, scripted_po(&q.target), None).unwrap();
        }
        let out = session.finalize().expect("every question answered");
        let problems = validate_story_text(&out.story_text);
        if problems.is_empty() {
            valid += 1;
        } else {
            eprintln!("idea {i} invalid: {problems:?}\n{}", out.story_text);
        }
    }
    println!("P6 check: {valid}/10 synthetic raw ideas produced a schema-valid story");
    assert_eq!(valid, 10, "{valid}/10 valid");
}

#[test]
fn a_dead_model_still_ends_in_a_valid_story_by_asking() {
    struct Dead;
    impl ModelClient for Dead {
        fn complete(&self, _p: &str) -> Result<String, ModelClientError> {
            Err(ModelClientError("vscode.lm unavailable".into()))
        }
    }
    let (mut session, draft) = start_creation(
        "dead",
        "let customers reset their own password",
        &Glossary::default(),
        &NoDocs,
        Some(&Dead),
    );
    assert!(matches!(
        draft.source,
        jobs_pipeline::po::DraftSource::Fallback(_)
    ));
    while let Some(q) = session.current().cloned() {
        session.answer(&q.id, scripted_po(&q.target), None).unwrap();
    }
    let out = session.finalize().unwrap();
    assert!(
        validate_story_text(&out.story_text).is_empty(),
        "{}",
        out.story_text
    );
}
