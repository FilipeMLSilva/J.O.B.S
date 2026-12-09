//! Mutation-killing tests for `jobs-expose/src/hardline.rs` (see mutation/REPORT.md). Each pins a detail the first mutation run found unpinned.

use std::fs;
use std::path::{Path, PathBuf};

use jobs_expose::folder::utc_stamp;
use jobs_expose::hardline::{
    agent_stem, apply, classify_tree, jobs_block, ApplyInput, Kind, MIRROR_MARK,
};

include!("../support/scratch.rs");

fn tmp(name: &str) -> PathBuf {
    static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let d = std::env::temp_dir().join(format!("jobs-hl-mut-{}-{t}-{n}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    scratch_register(d)
}

fn write(root: &Path, rel: &str, text: &str) {
    let p = root.join(rel);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, text).unwrap();
}

fn kind(entries: &[jobs_expose::hardline::Entry], rel: &str) -> Kind {
    entries.iter().find(|e| e.rel == rel).unwrap().kind
}

#[test]
fn the_hooks_folder_keeps_only_the_exact_jobs_file() {
    let c = tmp("hooks");
    write(&c, "hooks/jobs.json", "{}");
    write(&c, "hooks/other.json", "{}");
    write(&c, "hooks/jobs.json.old", "{}");
    let e = classify_tree(&c, &[]);
    assert_eq!(kind(&e, "hooks/jobs.json"), Kind::Jobs);
    assert_eq!(kind(&e, "hooks/other.json"), Kind::Alien);
    assert_eq!(kind(&e, "hooks/jobs.json.old"), Kind::Alien);
    assert_eq!(
        e.iter().find(|x| x.rel == "hooks/other.json").unwrap().what,
        "hook"
    );
}

#[test]
fn agent_files_in_every_spelling() {
    let c = tmp("agents");
    write(&c, "agents/plain.md", "x");
    write(&c, "agents/full.agent.md", "x");
    write(&c, "agents/notes.txt", "x");
    write(&c, "agents/.agent.md", "x");
    let e = classify_tree(&c, &["plain".into(), "full".into(), "notes".into()]);
    assert_eq!(
        kind(&e, "agents/plain.md"),
        Kind::Integrated,
        "a .md agent counts by its stem"
    );
    assert_eq!(kind(&e, "agents/full.agent.md"), Kind::Integrated);
    assert_eq!(
        kind(&e, "agents/notes.txt"),
        Kind::Unknown,
        "not an agent file, even when its name is integrated"
    );
    assert_eq!(
        e.iter().find(|x| x.rel == "agents/notes.txt").unwrap().what,
        "other"
    );
    let e = classify_tree(&c, &[]);
    assert_eq!(kind(&e, "agents/plain.md"), Kind::Alien);
    assert_eq!(kind(&e, "agents/full.agent.md"), Kind::Alien);
    assert_eq!(
        e.iter()
            .find(|x| x.rel == "agents/full.agent.md")
            .unwrap()
            .what,
        "agent"
    );
    // an integrated name matches the stem exactly, not a prefix or a suffix
    let e = classify_tree(&c, &["ful".into(), "full.agent".into(), "ull".into()]);
    assert_eq!(kind(&e, "agents/full.agent.md"), Kind::Alien);
}

#[test]
fn only_the_instructions_file_with_a_complete_block_is_mixed() {
    let c = tmp("mixed");
    let block = "mine\n<!-- jobs:start -->\nx\n<!-- jobs:end -->\n";
    write(&c, "copilot-instructions.md", block);
    write(&c, "mcp-config.json", block);
    let e = classify_tree(&c, &[]);
    assert!(
        e.iter()
            .find(|x| x.rel == "copilot-instructions.md")
            .unwrap()
            .mixed
    );
    assert!(
        !e.iter().find(|x| x.rel == "mcp-config.json").unwrap().mixed,
        "only the instructions file is rewritten"
    );
    for text in [
        "plain rules\n",
        "<!-- jobs:start -->\nnever closed\n",
        "<!-- jobs:end -->\nonly an end\n",
        "",
    ] {
        write(&c, "copilot-instructions.md", text);
        let e = classify_tree(&c, &[]);
        let ci = e
            .iter()
            .find(|x| x.rel == "copilot-instructions.md")
            .unwrap();
        assert!(!ci.mixed, "{text:?}");
        assert_eq!(ci.kind, Kind::Alien);
        assert_eq!(ci.what, "instruction");
    }
}

#[test]
fn jobs_block_cuts_from_the_start_marker_to_the_end_marker_with_one_newline() {
    assert_eq!(
        jobs_block("x<!-- jobs:start a -->B<!-- jobs:end -->y"),
        Some("<!-- jobs:start a -->B<!-- jobs:end -->\n".to_string())
    );
    assert_eq!(
        jobs_block("<!-- jobs:end -->\n<!-- jobs:start -->\nz\n<!-- jobs:end -->"),
        Some("<!-- jobs:start -->\nz\n<!-- jobs:end -->\n".to_string())
    );
    assert_eq!(jobs_block("<!-- jobs:start -->"), None);
    assert_eq!(jobs_block(""), None);
}

#[test]
fn the_stem_and_the_mirror_marker() {
    assert_eq!(agent_stem("x.agent.md"), "x");
    assert_eq!(agent_stem("x.md"), "x");
    assert_eq!(agent_stem("x"), "x");
    assert_eq!(MIRROR_MARK, "<!-- jobs:mirror -->");
}

fn input(home: &Path, integrated: &[&str]) -> ApplyInput {
    ApplyInput {
        jobs_agent_shas: Vec::new(),
        copilot: home.join(".copilot"),
        backups: home.join(".copilot-backups"),
        adopted_dir: home.join(".copilot/jobs/source/jobs-expose/agents"),
        integrated: integrated.iter().map(|s| s.to_string()).collect(),
        version: "1.0.0".into(),
    }
}

#[test]
fn an_adopted_name_that_collides_again_and_again_gets_the_next_free_suffix() {
    let home = tmp("collide3");
    write(
        &home,
        ".copilot/agents/foo.agent.md",
        "---\nname: foo\n---\nmine\n",
    );
    let dir = home.join(".copilot/jobs/source/jobs-expose/agents");
    for f in ["foo.agent.md", "foo-user.agent.md", "foo-user-2.agent.md"] {
        write(&dir, f, "taken");
    }
    let out = apply(&input(&home, &["foo"])).unwrap();
    assert!(
        out.adopted[0].to.ends_with("foo-user-3.agent.md"),
        "{:?}",
        out.adopted[0].to
    );
    for f in ["foo.agent.md", "foo-user.agent.md", "foo-user-2.agent.md"] {
        assert_eq!(
            fs::read_to_string(dir.join(f)).unwrap(),
            "taken",
            "{f} is never overwritten"
        );
    }
}

#[test]
fn a_backup_folder_that_already_exists_is_never_reused() {
    let home = tmp("stamp");
    write(&home, ".copilot/config.json", "{}");
    write(&home, ".copilot/skills/s/SKILL.md", "x");
    let backups = home.join(".copilot-backups");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    // every second the run could land on already has a backup, and so has its "-2" sibling
    for t in now.saturating_sub(2)..now + 4 {
        let s = utc_stamp(t);
        fs::create_dir_all(backups.join(format!("{s}-pre-expose"))).unwrap();
        fs::create_dir_all(backups.join(format!("{s}-2-pre-expose"))).unwrap();
    }
    let out = apply(&input(&home, &[])).unwrap();
    let name = out
        .backup_dir
        .file_name()
        .unwrap()
        .to_string_lossy()
        .to_string();
    assert!(name.ends_with("-3-pre-expose"), "{name}");
    assert!(out.backup_dir.join("manifest.json").is_file());
}

#[test]
fn a_plain_alien_file_is_moved_whole_and_a_mixed_one_is_rewritten() {
    let home = tmp("movemix");
    write(
        &home,
        ".copilot/copilot-instructions.md",
        "mine\n<!-- jobs:start -->\nJ\n<!-- jobs:end -->\nmore mine\n",
    );
    write(
        &home,
        ".copilot/mcp-config.json",
        "<!-- jobs:start -->\nnot an instructions file\n<!-- jobs:end -->\n",
    );
    let out = apply(&input(&home, &[])).unwrap();
    // the mixed file stays, with only the block
    assert_eq!(
        fs::read_to_string(home.join(".copilot/copilot-instructions.md")).unwrap(),
        "<!-- jobs:start -->\nJ\n<!-- jobs:end -->\n"
    );
    // a file that merely holds a block is not rewritten: it moves whole
    assert!(!home.join(".copilot/mcp-config.json").exists());
    assert!(out.backup_dir.join("moved/mcp-config.json").is_file());
    let m: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(out.backup_dir.join("manifest.json")).unwrap())
            .unwrap();
    let modes: Vec<_> = m["moved"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            (
                e["rel"].as_str().unwrap().to_string(),
                e["mode"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    assert!(modes.contains(&("copilot-instructions.md".into(), "rewritten".into())));
    assert!(modes.contains(&("mcp-config.json".into(), "moved".into())));
}

#[test]
fn the_adopted_mirror_text_is_the_agent_plus_one_mark_line() {
    let home = tmp("mirror");
    write(
        &home,
        ".copilot/agents/foo.agent.md",
        "---\nname: foo\n---\nbody\n\n\n",
    );
    apply(&input(&home, &["foo"])).unwrap();
    let mirror = fs::read_to_string(home.join(".copilot/agents/jobs-user-foo.agent.md")).unwrap();
    assert_eq!(
        mirror,
        format!("---\nname: foo\n---\nbody\n{MIRROR_MARK}\n")
    );
}
