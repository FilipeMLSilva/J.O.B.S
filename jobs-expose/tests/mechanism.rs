//! The Mechanism view's data: built-in definitions in the contained mode, the
//! exposed files (edited state, model, repos, code destination, fallbacks) when
//! exposed. Throwaway homes under the OS temp dir only.

use std::fs;
use std::path::PathBuf;

use jobs_expose::config::{RepoEntry, ReposConfig, WRITTEN_BY_LOCAL};
use jobs_expose::folder::{self, ExportInput, Paths};
use jobs_expose::{mechanism, registry};

include!("support/scratch.rs");

fn home(name: &str) -> PathBuf {
    let d = scratch_register(
        std::env::temp_dir().join(format!("jobs-mech-test-{}-{name}", std::process::id())),
    );
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
}

fn input() -> ExportInput {
    ExportInput {
        version: "1.0.0".into(),
        repos: ReposConfig {
            default_repo: None,
            repos: vec![
                RepoEntry {
                    name: "acme/web".into(),
                    ..RepoEntry::default()
                },
                RepoEntry {
                    name: "acme/lib".into(),
                    code_written_by: WRITTEN_BY_LOCAL.into(),
                    model: Some("gpt-x".into()),
                    ..RepoEntry::default()
                },
            ],
        },
        profiles: Vec::new(),
    }
}

#[test]
fn contained_mode_describes_the_built_in_definitions_read_only() {
    registry::clear();
    let m = mechanism::describe();
    assert!(!m.exposed);
    assert!(m.repos.is_empty() && m.fell_back.is_empty());
    assert!(m.roles.iter().all(|r| r.state == "built-in"));
    let model_of = |id: &str| m.roles.iter().find(|r| r.id == id).unwrap().model.clone();
    assert_eq!(model_of("event-summary"), "claude-haiku-5.5");
    assert_eq!(model_of("ticket-match"), "claude-haiku-5.5");
    assert_eq!(model_of("review-draft"), "claude-sonnet-5.5");
    assert_eq!(model_of("wizard-probe"), "your pick");
    let ids: Vec<&str> = m.modes.iter().map(|x| x.id).collect();
    assert_eq!(ids, ["dev", "po", "other"]);
    // every role named by a stage exists as a prompt
    for st in m.modes.iter().flat_map(|x| x.stages.iter()) {
        if let Some(role) = st.role {
            assert!(m.roles.iter().any(|r| r.id == role), "{role}");
        }
    }
}

/// The Dev mode lists a "research" stage right after the run's folder is ready (the ticket is read, the worktree made
/// and its dependencies installed) and before it is refined. It calls no model itself, and its note names its sources, its safety and
/// every tunable that bounds it.
#[test]
fn the_mechanism_lists_the_research_stage_first_then_planning() {
    let modes = mechanism::modes();
    let dev = modes.iter().find(|m| m.id == "dev").unwrap();
    let ids: Vec<&str> = dev.stages.iter().map(|s| s.id).collect();
    let at = ids
        .iter()
        .position(|i| *i == "research")
        .expect("research stage");
    assert_eq!(at, 0);
    assert_eq!(ids[at + 1], "planning");
    let st = &dev.stages[at];
    assert!(st.role.is_none());
    for word in [
        "comments",
        "archive",
        "docs",
        "untrusted",
        "relevance floor",
    ] {
        assert!(st.note.contains(word), "{word}");
    }
    for key in [
        "research.timeoutMs",
        "research.dev.totalMaxChars",
        "research.refine.totalMaxChars",
        "research.review.totalMaxChars",
        "research.perSourceMaxChars",
        "research.archive.minTermPct",
        "research.docs.minScore",
    ] {
        assert!(st.note.contains(key), "{key}");
    }
}

/// The Dev mode lists exactly the nine milestones in the order a run takes them, ahead of the viewer rows, mirroring the
/// editor's fixtures (extension/src/mechanism/fixtures.ts). The worktree and install steps are part of Research; the plan role is Opus.
#[test]
fn the_mechanism_lists_the_nine_dev_milestones_in_run_order() {
    let modes = mechanism::modes();
    let dev = modes.iter().find(|m| m.id == "dev").unwrap();
    let ids: Vec<&str> = dev.stages.iter().map(|s| s.id).collect();
    assert_eq!(
        ids[..9],
        [
            "research",
            "planning",
            "development",
            "validation",
            "tests",
            "checks",
            "docs",
            "commit-push",
            "pr"
        ]
    );
    let labels: Vec<&str> = dev.stages[..9].iter().map(|s| s.label).collect();
    assert_eq!(
        labels,
        [
            "Research",
            "Planning",
            "Development",
            "Validation",
            "Tests",
            "Checks",
            "Documentation",
            "Commit & Push",
            "PR"
        ]
    );
    // the old stages are gone
    for old in [
        "fetch", "worktree", "install", "plan", "assign", "poll", "verify",
    ] {
        assert!(!ids.contains(&old), "{old} is no longer a stage");
    }
    let at = |id: &str| {
        ids.iter()
            .position(|i| *i == id)
            .unwrap_or_else(|| panic!("{id}"))
    };
    assert!(at("pr") < at("review"));
    for (id, words) in [
        (
            "research",
            vec![
                "own git worktree",
                "fetches first",
                "never switched",
                "jobs.pipeline.cleanupWorktrees",
                "nothing is merged",
                "lockfile",
                "install.timeoutMs",
                "breakage report",
            ],
        ),
        (
            "planning",
            vec!["Opus", "Sonnet", "jobs.autonomous.skip.planning"],
        ),
        ("validation", vec!["jobs.autonomous.skip.validation"]),
        (
            "docs",
            vec![
                "hash",
                "docs.maxFiles",
                "one plan per file",
                "nothing changed means no change",
                "secret-scanned",
            ],
        ),
        ("commit-push", vec!["jobs.autonomous.skip.commitPush"]),
        ("pr", vec!["jobs.autonomous.skip.pr"]),
    ] {
        let st = &dev.stages[at(id)];
        assert!(st.role.is_none(), "{id} calls no model of its own");
        for w in words {
            assert!(st.note.contains(w), "{id}: {w}");
        }
    }
    for id in ["development", "tests"] {
        assert_eq!(dev.stages[at(id)].role, Some("dev-agent"));
    }
}

#[test]
fn exposed_mode_reads_edits_models_repos_and_fallbacks_from_the_files() {
    let h = home("exposed");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input()).unwrap();
    // edit one prompt, pin one role's model, break one prompt
    let edited = paths.root.join("prompts/docs-generate.prompt.md");
    fs::write(
        &edited,
        format!("{}\nExtra line.\n", fs::read_to_string(&edited).unwrap()),
    )
    .unwrap();
    let models = paths.root.join("models.json");
    let text = fs::read_to_string(&models).unwrap().replace(
        "\"dev-refine\": \"user-pick\"",
        "\"dev-refine\": \"claude-y\"",
    );
    fs::write(&models, text).unwrap();
    let broken = paths.root.join("prompts/chat-system.prompt.md");
    fs::write(&broken, "no front matter").unwrap();
    folder::load(&paths, true);
    let m = mechanism::describe();
    assert!(m.exposed);
    let role = |id: &str| m.roles.iter().find(|r| r.id == id).unwrap();
    assert_eq!(role("docs-generate").state, "edited");
    assert_eq!(role("dev-refine").model, "claude-y");
    assert_eq!(role("story-create").state, "default");
    assert_eq!(role("story-create").model, "claude-sonnet-5.5");
    assert_eq!(role("chat-system").state, "fell-back");
    assert!(role("chat-system").problem.is_some());
    assert!(m
        .fell_back
        .iter()
        .any(|w| w.file == "prompts/chat-system.prompt.md"));
    let lib = m.repos.iter().find(|r| r.name == "acme/lib").unwrap();
    assert_eq!(
        (lib.code_destination.as_str(), lib.model.as_str()),
        ("local", "gpt-x")
    );
    let web = m.repos.iter().find(|r| r.name == "acme/web").unwrap();
    assert_eq!(
        (web.code_destination.as_str(), web.model.as_str()),
        // J1: a repo that does not say who writes its code is written locally (the default).
        ("local", "your pick")
    );
    // switching the setting off returns to the read-only built-in description
    folder::load(&paths, false);
    let off = mechanism::describe();
    assert!(!off.exposed && off.repos.is_empty());
    assert!(off.roles.iter().all(|r| r.state == "built-in"));
    let _ = fs::remove_dir_all(&h);
}
