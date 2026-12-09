//! Stage K: the agents Expose adopts are NEW files in "Diff my source edits", the sanitiser runs over them, and the
//! patch's WHAT-AND-WHY lists them as "adopted user agents".

use std::fs;
use std::path::{Path, PathBuf};

use jobs_expose::folder::{self, ExportInput, Paths};
use jobs_expose::hardline::{self, adopted_dir, apply, ApplyInput};
use jobs_expose::{patch, source};

include!("../support/scratch.rs");

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("jobs-adopted-diff-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    scratch_register(d)
}

fn write(root: &Path, rel: &str, text: &str) {
    let p = root.join(rel);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, text).unwrap();
}

/// An exposed home: source installed, three custom agents in `~/.copilot/agents`, two of them integrated and adopted.
fn exposed(name: &str) -> (PathBuf, Paths) {
    let home = tmp(name);
    let pkg = tmp(&format!("{name}-pkg"));
    write(&pkg, "Cargo.toml", "[workspace]\n");
    write(&pkg, "jobs-expose/agents/dev.agent.md", "shipped dev\n");
    write(
        &pkg,
        "jobs-expose/agents/aws-iac.agent.md",
        "shipped aws-iac\n",
    );
    let paths = Paths::for_home(&home);
    folder::export(
        &paths,
        &ExportInput {
            version: "1.0.0".into(),
            ..ExportInput::default()
        },
    )
    .unwrap();
    source::install(&paths, &pkg).unwrap();
    let c = home.join(".copilot");
    write(
        &c,
        "agents/alpha.agent.md",
        "---\nname: alpha\ndescription: a\n---\nAsk jane.doe@corp.example.test about the portal\n",
    );
    write(
        &c,
        "agents/beta.agent.md",
        "---\nname: beta\ndescription: b\n---\nBeta body\n",
    );
    write(
        &c,
        "agents/gamma.agent.md",
        "---\nname: gamma\ndescription: g\n---\nGamma body\n",
    );
    let out = apply(&ApplyInput {
        jobs_agent_shas: Vec::new(),
        copilot: c.clone(),
        backups: home.join(".copilot-backups"),
        adopted_dir: adopted_dir(&paths.root, source::is_installed(&paths)),
        integrated: vec!["alpha".into(), "beta".into()],
        version: "1.0.0".into(),
    })
    .unwrap();
    hardline::save_adopted(&paths.root, &out.adopted).unwrap();
    (home, paths)
}

fn mask_emails(t: &str) -> String {
    t.split(' ')
        .map(|w| if w.contains('@') { "<email-1>" } else { w })
        .collect::<Vec<_>>()
        .join(" ")
}

#[test]
fn the_adopted_agents_are_exactly_the_new_files_in_the_source_diff() {
    let (_h, paths) = exposed("new-files");
    let p = source::patch(&paths).expect("source is exposed");
    let added: Vec<_> = p
        .changes
        .iter()
        .filter(|c| c.change == "added")
        .map(|c| c.path.as_str())
        .collect();
    assert_eq!(
        added,
        vec![
            "jobs-expose/agents/alpha.agent.md",
            "jobs-expose/agents/beta.agent.md"
        ]
    );
    assert_eq!(
        p.changes.len(),
        2,
        "nothing else changed: the shipped defaults are untouched"
    );
    assert!(p.patch.contains("new file mode"), "{}", p.patch);
    assert!(
        !p.patch.contains("Gamma body"),
        "the agent that was not integrated is not in the diff"
    );
}

#[test]
fn the_package_lists_them_as_adopted_user_agents_and_sanitises_their_lines() {
    let (_h, paths) = exposed("package");
    let mut redact = |t: &str| mask_emails(t);
    let r = patch::build(&paths, &patch::PatchInput::default(), &mut redact)
        .unwrap()
        .expect("a package");
    assert_eq!(
        r.adopted_agents,
        vec![
            "jobs-expose/agents/alpha.agent.md",
            "jobs-expose/agents/beta.agent.md"
        ]
    );
    let diff = fs::read_to_string(r.dir.join("improvement.patch")).unwrap();
    assert!(
        diff.contains("<email-1>") && !diff.contains("jane.doe@corp.example.test"),
        "{diff}"
    );
    assert_eq!(r.redacted_lines, 1);
    let note = fs::read_to_string(r.dir.join("WHAT-AND-WHY.md")).unwrap();
    assert!(note.contains("## Adopted user agents"), "{note}");
    assert!(
        note.contains("jobs-expose/agents/alpha.agent.md")
            && note.contains("jobs-expose/agents/beta.agent.md")
    );
    let readme = fs::read_to_string(r.dir.join("README.md")).unwrap();
    assert!(readme.contains("Adopted user agents"), "{readme}");
    let san = fs::read_to_string(r.dir.join("SANITISATION.md")).unwrap();
    assert!(san.contains("jobs-expose/agents/alpha.agent.md"), "{san}");
}

#[test]
fn a_note_the_person_wrote_still_gets_the_adopted_section() {
    let (_h, paths) = exposed("note");
    let mut redact = |t: &str| mask_emails(t);
    let r = patch::build(
        &paths,
        &patch::PatchInput {
            note: Some("My own words.".into()),
            results: vec![],
        },
        &mut redact,
    )
    .unwrap()
    .unwrap();
    let note = fs::read_to_string(r.dir.join("WHAT-AND-WHY.md")).unwrap();
    assert!(note.contains("My own words.") && note.contains("## Adopted user agents"));
    assert!(!r.note_was_template);
}

#[test]
fn only_added_agent_files_in_the_agent_folder_count_as_adopted() {
    use source::SourceChange;
    let ch = |p: &str, c: &str| SourceChange {
        path: p.into(),
        change: c.into(),
    };
    let found = patch::adopted_agents(&[
        ch("jobs-expose/agents/new.agent.md", "added"),
        ch("jobs-expose/agents/dev.agent.md", "edited"),
        ch("jobs-expose/agents/old.agent.md", "deleted"),
        ch("jobs-expose/agents/sub/deep.agent.md", "added"),
        ch("jobs-expose/agents/notes.txt", "added"),
        ch("jobs-expose/prompts/x.agent.md", "added"),
        ch("extension/src/agents/y.agent.md", "added"),
    ]);
    assert_eq!(found, vec!["jobs-expose/agents/new.agent.md"]);
}

#[test]
fn no_adopted_agents_means_no_section() {
    let home = tmp("none");
    let pkg = tmp("none-pkg");
    write(&pkg, "a.txt", "one\n");
    let paths = Paths::for_home(&home);
    folder::export(
        &paths,
        &ExportInput {
            version: "1.0.0".into(),
            ..ExportInput::default()
        },
    )
    .unwrap();
    source::install(&paths, &pkg).unwrap();
    write(&paths.root, "source/a.txt", "two\n");
    let mut keep = |t: &str| t.to_string();
    let r = patch::build(&paths, &patch::PatchInput::default(), &mut keep)
        .unwrap()
        .unwrap();
    assert!(r.adopted_agents.is_empty());
    let note = fs::read_to_string(r.dir.join("WHAT-AND-WHY.md")).unwrap();
    assert!(!note.contains("Adopted user agents"));
}
