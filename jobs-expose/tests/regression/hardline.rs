//! Stage K: the Hardline move. The classifier (state / J.O.B.S / integrated / alien / unknown, look-alike names
//! included), the move with its manifest, and the restore as its exact inverse.

use std::fs;
use std::path::{Path, PathBuf};

use jobs_expose::hardline::{
    self, adopted_dir, apply, classify_tree, jobs_block, plan, restorable, restore, ApplyInput,
    Kind,
};

include!("../support/scratch.rs");

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("jobs-hardline-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    scratch_register(d)
}

fn write(root: &Path, rel: &str, text: &str) {
    let p = root.join(rel);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, text).unwrap();
}

/// Every file and folder under `dir` with its bytes, sorted: two equal snapshots are byte-identical trees.
fn snapshot(dir: &Path) -> Vec<(String, Option<Vec<u8>>)> {
    fn walk(base: &Path, dir: &Path, out: &mut Vec<(String, Option<Vec<u8>>)>) {
        let mut kids: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .collect();
        kids.sort();
        for p in kids {
            let rel = p
                .strip_prefix(base)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            if p.is_dir() {
                out.push((rel, None));
                walk(base, &p, out);
            } else {
                out.push((rel, Some(fs::read(&p).unwrap())));
            }
        }
    }
    let mut v = Vec::new();
    walk(dir, dir, &mut v);
    // J.O.B.S's own exposed tree (empty folders left by a removed adoption) is not the person's setup.
    v.retain(|(rel, _)| !rel.starts_with("jobs/source"));
    v
}

fn kind_of(entries: &[hardline::Entry], rel: &str) -> Kind {
    entries
        .iter()
        .find(|e| e.rel == rel)
        .unwrap_or_else(|| panic!("{rel} not classified: {entries:?}"))
        .kind
}

/// A realistic `~/.copilot`: state, J.O.B.S things, three custom agents, and alien mechanism.
fn seeded(name: &str) -> (PathBuf, PathBuf) {
    let home = tmp(name);
    let c = home.join(".copilot");
    // state
    write(&c, "config.json", "{\"firstLaunchAt\":\"x\"}");
    write(&c, "settings.json", "{\"model\":\"m\"}");
    write(&c, "session-state/abc/events.jsonl", "{}");
    write(&c, "session-store.db", "db");
    write(&c, "history/h.json", "[]");
    write(&c, "logs/a.log", "log");
    write(&c, "ide/x.lock", "1");
    write(&c, "memory/m.md", "mem");
    // J.O.B.S
    write(&c, "jobs/manifest.json", "{}");
    write(&c, "jobs-live/jobs-core.exe", "bin");
    write(
        &c,
        "agents/jobs-dev.agent.md",
        "---\nname: J.O.B.S Dev\n---\n",
    );
    write(
        &c,
        "agents/jobs-po.agent.md",
        "---\nname: J.O.B.S PO\n---\n",
    );
    // the person's three custom agents
    write(
        &c,
        "agents/alpha.agent.md",
        "---\nname: alpha\ndescription: a\n---\nAlpha body\n",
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
    // alien mechanism
    write(&c, "skills/pdf/SKILL.md", "skill");
    write(&c, "prompts/review.prompt.md", "prompt");
    write(&c, "instructions/style.instructions.md", "style");
    write(&c, "hooks/other.json", "{}");
    write(&c, "mcp-config.json", "{\"mcpServers\":{}}");
    write(&c, "copilot-instructions.md", "my own rules\n");
    // unknown
    write(&c, "mystery.bin", "?");
    (home, c)
}

fn input(home: &Path, integrated: &[&str]) -> ApplyInput {
    ApplyInput {
        jobs_agent_shas: Vec::new(),
        copilot: home.join(".copilot"),
        backups: home.join(".copilot-backups"),
        adopted_dir: adopted_dir(&home.join(".copilot").join("jobs"), true),
        integrated: integrated.iter().map(|s| s.to_string()).collect(),
        version: "1.0.0".into(),
    }
}

#[test]
fn classifier_sorts_state_jobs_integrated_alien_and_unknown() {
    let (_h, c) = seeded("classify");
    let e = classify_tree(&c, &["alpha".to_string(), "beta".to_string()]);
    for s in [
        "config.json",
        "settings.json",
        "session-state",
        "session-store.db",
        "history",
        "logs",
        "ide",
        "memory",
    ] {
        assert_eq!(kind_of(&e, s), Kind::State, "{s}");
    }
    for j in [
        "jobs",
        "jobs-live",
        "agents/jobs-dev.agent.md",
        "agents/jobs-po.agent.md",
    ] {
        assert_eq!(kind_of(&e, j), Kind::Jobs, "{j}");
    }
    assert_eq!(kind_of(&e, "agents/alpha.agent.md"), Kind::Integrated);
    assert_eq!(kind_of(&e, "agents/beta.agent.md"), Kind::Integrated);
    assert_eq!(
        kind_of(&e, "agents/gamma.agent.md"),
        Kind::Alien,
        "not integrated means alien"
    );
    for a in [
        "skills/pdf",
        "prompts/review.prompt.md",
        "instructions/style.instructions.md",
        "hooks/other.json",
        "mcp-config.json",
        "copilot-instructions.md",
    ] {
        assert_eq!(kind_of(&e, a), Kind::Alien, "{a}");
    }
    assert_eq!(kind_of(&e, "mystery.bin"), Kind::Unknown);
}

#[test]
fn look_alike_names_are_never_taken_for_jobs_or_state() {
    let home = tmp("lookalike");
    let c = home.join(".copilot");
    for rel in [
        "agents/jobs-dev.agent.md.bak",
        "agents/jobs-dev-2.agent.md",
        "agents/xjobs-dev.agent.md",
        "agents/Jobs-Dev.agent.md",
        "agents/jobs-user-notes.agent.md", // a mirror prefix but no mirror mark
        "hooks/jobs.json.old",
        "hooks/jobs-extra.json",
    ] {
        write(&c, rel, "x");
    }
    for rel in [
        "jobs-notes/x",
        "jobs.bak/x",
        "jobs-backups-old/x",
        "configs.json",
        "config.json.bak",
        "logs2/x",
        "history.old",
    ] {
        write(&c, rel, "x");
    }
    let e = classify_tree(&c, &[]);
    for rel in [
        "agents/jobs-dev.agent.md.bak",
        "agents/jobs-dev-2.agent.md",
        "agents/xjobs-dev.agent.md",
        "agents/jobs-user-notes.agent.md",
        "hooks/jobs.json.old",
        "hooks/jobs-extra.json",
    ] {
        assert!(
            matches!(kind_of(&e, rel), Kind::Alien | Kind::Unknown),
            "{rel} must not be J.O.B.S's"
        );
    }
    for rel in [
        "jobs-notes",
        "jobs.bak",
        "jobs-backups-old",
        "configs.json",
        "config.json.bak",
        "logs2",
        "history.old",
    ] {
        assert_eq!(
            kind_of(&e, rel),
            Kind::Unknown,
            "{rel} is not on the allow-list"
        );
    }
}

#[test]
fn a_real_mirror_is_jobs_but_the_same_name_without_the_mark_is_not() {
    let home = tmp("mirror");
    let c = home.join(".copilot");
    write(
        &c,
        "agents/jobs-user-alpha.agent.md",
        &format!("body\n{}\n", hardline::MIRROR_MARK),
    );
    write(
        &c,
        "agents/jobs-user-beta.agent.md",
        "body without the mark\n",
    );
    let e = classify_tree(&c, &[]);
    assert_eq!(kind_of(&e, "agents/jobs-user-alpha.agent.md"), Kind::Jobs);
    assert_eq!(kind_of(&e, "agents/jobs-user-beta.agent.md"), Kind::Alien);
}

#[test]
fn a_jobs_folder_name_that_is_a_file_is_unknown() {
    let home = tmp("jobsfile");
    let c = home.join(".copilot");
    write(&c, "jobs", "i am a file");
    assert_eq!(kind_of(&classify_tree(&c, &[]), "jobs"), Kind::Unknown);
}

#[test]
fn the_plan_lists_moves_adoptions_unknown_and_stays_separately() {
    let (_h, c) = seeded("plan");
    let p = plan(&c, &["alpha".to_string()]);
    assert_eq!(p.adopt.len(), 1);
    assert_eq!(p.unknown.len(), 1);
    assert_eq!(p.unknown[0].rel, "mystery.bin");
    assert!(p.moves.iter().any(|e| e.rel == "agents/beta.agent.md"));
    assert!(p.moves.iter().all(|e| e.kind == Kind::Alien));
    assert!(p.stay_state.iter().any(|e| e.rel == "memory"));
    assert!(p.stay_jobs.iter().any(|e| e.rel == "jobs"));
}

#[test]
fn apply_moves_aliens_adopts_integrated_and_keeps_state_untouched() {
    let (home, c) = seeded("apply");
    let state_before: Vec<_> = [
        "config.json",
        "settings.json",
        "session-store.db",
        "memory/m.md",
        "logs/a.log",
        "history/h.json",
        "session-state/abc/events.jsonl",
    ]
    .iter()
    .map(|r| (r.to_string(), fs::read(c.join(r)).unwrap()))
    .collect();
    let out = apply(&input(&home, &["alpha", "beta"])).unwrap();

    // integrated: out of agents/, a copy in J.O.B.S's agent folder, a marked mirror in agents/
    for n in ["alpha", "beta"] {
        assert!(
            !c.join(format!("agents/{n}.agent.md")).exists(),
            "{n} original moved away"
        );
        let adopted = home
            .join(".copilot/jobs/source/jobs-expose/agents")
            .join(format!("{n}.agent.md"));
        assert!(adopted.is_file(), "{n} is in J.O.B.S's agent folder");
        let mirror = fs::read_to_string(c.join(format!("agents/jobs-user-{n}.agent.md"))).unwrap();
        assert!(
            mirror.contains(hardline::MIRROR_MARK)
                && mirror.contains(&format!(
                    "{} body",
                    if n == "alpha" { "Alpha" } else { "Beta" }
                ))
        );
    }
    // the one not integrated is in the backup only
    assert!(!c.join("agents/gamma.agent.md").exists());
    assert!(out.backup_dir.join("moved/agents/gamma.agent.md").is_file());
    assert!(!home
        .join(".copilot/jobs/source/jobs-expose/agents/gamma.agent.md")
        .exists());
    // alien and unknown moved, listed in the manifest
    for r in [
        "skills/pdf/SKILL.md",
        "prompts/review.prompt.md",
        "instructions/style.instructions.md",
        "hooks/other.json",
        "mcp-config.json",
        "copilot-instructions.md",
        "mystery.bin",
    ] {
        assert!(
            out.backup_dir.join("moved").join(r).exists(),
            "{r} is in the backup"
        );
    }
    assert_eq!(out.unknown_moved, vec!["mystery.bin"]);
    // J.O.B.S's own and state stay
    assert!(c.join("agents/jobs-dev.agent.md").is_file() && c.join("jobs/manifest.json").is_file());
    for (r, bytes) in state_before {
        assert_eq!(fs::read(c.join(&r)).unwrap(), bytes, "state {r} untouched");
    }
    let m: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(out.backup_dir.join("manifest.json")).unwrap())
            .unwrap();
    assert_eq!(m["adopted"].as_array().unwrap().len(), 2);
    assert!(m["moved"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["rel"] == "mystery.bin"));
    assert!(out
        .backup_dir
        .file_name()
        .unwrap()
        .to_string_lossy()
        .ends_with("-pre-expose"));
    assert!(out.backup_dir.starts_with(home.join(".copilot-backups")));
}

#[test]
fn restore_is_the_exact_inverse_of_apply() {
    let (home, c) = seeded("inverse");
    let before = snapshot(&c);
    let out = apply(&input(&home, &["alpha", "beta"])).unwrap();
    assert_ne!(snapshot(&c), before);
    // a reinstall clears the exposed folder, and the restore still works from the backup alone
    fs::remove_dir_all(home.join(".copilot/jobs/source")).unwrap();
    let found = restorable(&home.join(".copilot-backups")).expect("a restorable backup");
    assert_eq!(found, out.backup_dir);
    let r = restore(&found).unwrap();
    assert!(r.conflicts.is_empty(), "{:?}", r.conflicts);
    assert_eq!(snapshot(&c), before, "byte-identical after the restore");
    assert!(
        restorable(&home.join(".copilot-backups")).is_none(),
        "a restored backup is not offered again"
    );
}

#[test]
fn restore_with_the_exposed_copies_still_there_removes_them_when_unedited() {
    let (home, c) = seeded("inverse2");
    let before = snapshot(&c);
    apply(&input(&home, &["alpha"])).unwrap();
    let found = restorable(&home.join(".copilot-backups")).unwrap();
    let r = restore(&found).unwrap();
    assert!(r.conflicts.is_empty(), "{:?}", r.conflicts);
    assert_eq!(snapshot(&c), before);
    assert!(!home
        .join(".copilot/jobs/source/jobs-expose/agents/alpha.agent.md")
        .exists());
}

#[test]
fn restore_lists_a_conflict_and_leaves_the_taken_place_alone() {
    let (home, c) = seeded("conflict");
    apply(&input(&home, &["alpha"])).unwrap();
    write(&c, "agents/gamma.agent.md", "a new gamma written meanwhile");
    // edit the mirror too
    let mirror = c.join("agents/jobs-user-alpha.agent.md");
    fs::write(&mirror, "edited mirror").unwrap();
    let found = restorable(&home.join(".copilot-backups")).unwrap();
    let r = restore(&found).unwrap();
    let rels: Vec<_> = r.conflicts.iter().map(|x| x.rel.as_str()).collect();
    assert!(rels.contains(&"agents/gamma.agent.md"), "{rels:?}");
    assert!(
        rels.contains(&"agents/jobs-user-alpha.agent.md"),
        "{rels:?}"
    );
    assert_eq!(
        fs::read_to_string(c.join("agents/gamma.agent.md")).unwrap(),
        "a new gamma written meanwhile"
    );
    assert_eq!(fs::read_to_string(&mirror).unwrap(), "edited mirror");
    assert!(
        found.join("moved/agents/gamma.agent.md").is_file(),
        "the original stays in the backup"
    );
    assert!(
        restorable(&home.join(".copilot-backups")).is_some(),
        "not marked restored while there are conflicts"
    );
}

#[test]
fn an_instructions_file_with_a_jobs_block_keeps_only_that_block_and_comes_back_exactly() {
    let home = tmp("mixed");
    let c = home.join(".copilot");
    let original = "my own rules\n\n<!-- jobs:start — managed by J.O.B.S -->\nJOBS TEXT\n<!-- jobs:end -->\n\nmore of mine\n";
    write(&c, "copilot-instructions.md", original);
    write(&c, "config.json", "{}");
    let before = snapshot(&c);
    apply(&input(&home, &[])).unwrap();
    let kept = fs::read_to_string(c.join("copilot-instructions.md")).unwrap();
    assert_eq!(
        kept,
        "<!-- jobs:start — managed by J.O.B.S -->\nJOBS TEXT\n<!-- jobs:end -->\n"
    );
    assert!(!kept.contains("my own rules") && !kept.contains("more of mine"));
    let r = restore(&restorable(&home.join(".copilot-backups")).unwrap()).unwrap();
    assert!(r.conflicts.is_empty());
    assert_eq!(snapshot(&c), before);
}

#[test]
fn a_rewritten_instructions_file_edited_since_is_a_conflict() {
    let home = tmp("mixed2");
    let c = home.join(".copilot");
    write(
        &c,
        "copilot-instructions.md",
        "mine\n<!-- jobs:start -->\nx\n<!-- jobs:end -->\n",
    );
    apply(&input(&home, &[])).unwrap();
    fs::write(c.join("copilot-instructions.md"), "changed").unwrap();
    let r = restore(&restorable(&home.join(".copilot-backups")).unwrap()).unwrap();
    assert_eq!(r.conflicts.len(), 1);
    assert_eq!(
        fs::read_to_string(c.join("copilot-instructions.md")).unwrap(),
        "changed"
    );
}

#[test]
fn jobs_block_extracts_only_the_block() {
    assert_eq!(
        jobs_block("a\n<!-- jobs:start x -->\nb\n<!-- jobs:end -->\nc"),
        Some("<!-- jobs:start x -->\nb\n<!-- jobs:end -->\n".to_string())
    );
    assert_eq!(jobs_block("no block"), None);
    assert_eq!(jobs_block("<!-- jobs:start -->\nnever closed"), None);
}

#[test]
fn a_failure_half_way_puts_everything_back() {
    let (home, c) = seeded("rollback");
    // J.O.B.S's agent folder cannot be created because a FILE sits where its parent should be
    write(
        &home.join(".copilot/jobs"),
        "source",
        "i am a file, not a folder",
    );
    let before = snapshot(&c);
    let err = apply(&input(&home, &["alpha"]));
    assert!(err.is_err(), "the adoption cannot be written");
    assert_eq!(snapshot(&c), before, "nothing moved, nothing left behind");
    assert!(
        fs::read_dir(home.join(".copilot-backups"))
            .map(|mut d| d.next().is_none())
            .unwrap_or(true),
        "the half-made backup is removed"
    );
}

#[test]
fn an_adopted_name_that_collides_with_a_shipped_agent_gets_a_user_suffix() {
    let home = tmp("collide");
    let c = home.join(".copilot");
    write(
        &c,
        "agents/aws-iac.agent.md",
        "---\nname: aws-iac\ndescription: mine\n---\nmine\n",
    );
    let dir = home.join(".copilot/jobs/source/jobs-expose/agents");
    write(&dir, "aws-iac.agent.md", "the shipped default");
    let out = apply(&input(&home, &["aws-iac"])).unwrap();
    assert_eq!(
        fs::read_to_string(dir.join("aws-iac.agent.md")).unwrap(),
        "the shipped default",
        "the default is never overwritten"
    );
    assert!(out.adopted[0].to.ends_with("aws-iac-user.agent.md"));
}

#[test]
fn adopted_list_round_trips_and_sync_keeps_the_mirror_in_step() {
    let (home, c) = seeded("sync");
    let out = apply(&input(&home, &["alpha"])).unwrap();
    let root = home.join(".copilot/jobs");
    hardline::save_adopted(&root, &out.adopted).unwrap();
    let loaded = hardline::load_adopted(&root);
    assert_eq!(loaded, out.adopted);
    assert_eq!(hardline::sync_mirrors(&c, &loaded), 0, "already in step");
    fs::write(
        &loaded[0].to,
        "---\nname: alpha\ndescription: edited\n---\nnew\n",
    )
    .unwrap();
    assert_eq!(hardline::sync_mirrors(&c, &loaded), 1);
    assert!(fs::read_to_string(c.join(&loaded[0].mirror))
        .unwrap()
        .contains("edited"));
    assert!(hardline::load_adopted(&home.join("nowhere")).is_empty());
}

#[test]
fn adopted_dir_is_the_source_copy_when_there_is_one() {
    let root = Path::new("/r");
    assert!(adopted_dir(root, true).ends_with("source/jobs-expose/agents"));
    assert!(adopted_dir(root, false).ends_with("agents"));
    assert!(!adopted_dir(root, false)
        .to_string_lossy()
        .contains("source"));
}

#[test]
fn agent_stem_strips_the_agent_suffix_only() {
    assert_eq!(hardline::agent_stem("a.agent.md"), "a");
    assert_eq!(hardline::agent_stem("a.md"), "a");
    assert_eq!(hardline::agent_stem("a.txt"), "a.txt");
}
