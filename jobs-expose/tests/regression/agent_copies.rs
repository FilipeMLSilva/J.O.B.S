//! 2.0.0, stage S follow-up (b): J.O.B.S's Dev and PO agents ship with the extension, so Expose no longer installs `jobs-dev` and
//! `jobs-po` into `~/.copilot/agents` (they showed twice in the picker). An OLD copy it installed is retired (moved to the backups,
//! never deleted) while it is unchanged; Hardline records such copies in its manifest and the restore retires exactly those.
//! A user's agent is never touched: not one with another name, and not one with these names whose text is not J.O.B.S's.

use std::fs;
use std::path::{Path, PathBuf};

use jobs_expose::config::{RepoEntry, RepoProfile, ReposConfig};
use jobs_expose::folder::{self, ExportInput, Paths};
use jobs_expose::hardline::{adopted_dir, apply, restorable, restore, ApplyInput};
use jobs_expose::{registry, sha256_hex};

struct Home(PathBuf);

impl std::ops::Deref for Home {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.0
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

include!("../support/scratch.rs");

fn home(name: &str) -> Home {
    let d = scratch_register(
        std::env::temp_dir().join(format!("jobs-agent-copies-{}-{name}", std::process::id())),
    );
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    Home(d)
}

fn input() -> ExportInput {
    ExportInput {
        version: "2.0.0".into(),
        repos: ReposConfig {
            default_repo: None,
            repos: vec![RepoEntry {
                name: "acme/web".into(),
                ..RepoEntry::default()
            }],
        },
        profiles: vec![RepoProfile {
            repo: "acme/web".into(),
            stack: "TypeScript".into(),
            test: "npm test".into(),
            ..RepoProfile::default()
        }],
    }
}

fn write(p: &Path, text: &str) {
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, text).unwrap();
}

/// A folder exposed by 1.x: it had no "old copies were dealt with" marker yet.
fn exposed_by_an_older_build(paths: &Paths) {
    let marker = paths.root.join(folder::AGENTS_RETIRED_MARKER);
    assert!(marker.is_file(), "export writes the marker");
    fs::remove_file(marker).unwrap();
}

const MINE: &str =
    "---\nname: mine\ndescription: my own Dev agent\n---\nMy rules, not J.O.B.S's.\n";

fn retired(paths: &Paths) -> Vec<String> {
    let dir = paths.backups_dir.join("retired-agents");
    let mut v: Vec<String> = fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .map(|e| e.file_name().to_string_lossy().to_string())
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

#[test]
fn expose_installs_neither_agent_into_the_copilot_agents_folder() {
    let h = home("no-install");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input()).unwrap();
    folder::load(&paths, true);
    folder::load_live(&paths, true, true);
    for name in ["jobs-dev.agent.md", "jobs-po.agent.md"] {
        assert!(
            !paths.agents_dir.join(name).exists(),
            "{name} was installed"
        );
    }
    // The exposed agents are still there and still validated: only the copy is gone.
    assert!(paths.root.join("agents/dev.agent.md").is_file());
    assert!(paths.root.join("agents/po.agent.md").is_file());
    registry::clear();
}

#[test]
fn an_unchanged_old_copy_is_retired_to_the_backups_not_deleted() {
    let h = home("retire");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input()).unwrap();
    let dev = fs::read_to_string(paths.root.join("agents/dev.agent.md")).unwrap();
    let po = fs::read_to_string(paths.root.join("agents/po.agent.md")).unwrap();
    exposed_by_an_older_build(&paths);
    write(&paths.agents_dir.join("jobs-dev.agent.md"), &dev);
    write(&paths.agents_dir.join("jobs-po.agent.md"), &po);
    let report = folder::load(&paths, true);
    assert!(report.warnings.is_empty(), "{:?}", report.warnings);
    assert!(!paths.agents_dir.join("jobs-dev.agent.md").exists());
    assert!(!paths.agents_dir.join("jobs-po.agent.md").exists());
    let kept = retired(&paths);
    assert_eq!(kept.len(), 2, "{kept:?}");
    assert!(kept[0].ends_with("-jobs-dev.agent.md") && kept[1].ends_with("-jobs-po.agent.md"));
    let backup = paths.backups_dir.join("retired-agents").join(&kept[0]);
    assert_eq!(
        fs::read_to_string(backup).unwrap(),
        dev,
        "the copy is kept byte for byte"
    );
    // Idempotent: nothing left to retire the second time, nothing more in the backups.
    folder::load(&paths, true);
    assert_eq!(retired(&paths), kept);
    registry::clear();
}

#[test]
fn an_old_copy_from_an_earlier_install_is_recognised_by_the_manifest_even_after_the_exposed_file_was_edited(
) {
    let h = home("manifest");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input()).unwrap();
    let shipped = fs::read_to_string(paths.root.join("agents/dev.agent.md")).unwrap();
    exposed_by_an_older_build(&paths);
    write(&paths.agents_dir.join("jobs-dev.agent.md"), &shipped);
    // The person edits the exposed agent: it no longer equals the old install, but the manifest still records what shipped.
    fs::write(
        paths.root.join("agents/dev.agent.md"),
        shipped.replace("J.O.B.S", "JOBS"),
    )
    .unwrap();
    assert!(folder::installed_agent_shas(&paths).contains(&sha256_hex(shipped.as_bytes())));
    folder::load(&paths, true);
    assert!(!paths.agents_dir.join("jobs-dev.agent.md").exists());
    assert_eq!(retired(&paths).len(), 1);
    registry::clear();
}

#[test]
fn a_user_agent_is_never_touched_not_by_another_name_and_not_by_these_names_with_other_text() {
    let h = home("user-agents");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input()).unwrap();
    exposed_by_an_older_build(&paths);
    write(&paths.agents_dir.join("jobs-dev.agent.md"), MINE);
    write(
        &paths.agents_dir.join("jobs-po.agent.md"),
        &format!("{MINE}more\n"),
    );
    write(
        &paths.agents_dir.join("my-reviewer.agent.md"),
        "---\nname: r\ndescription: d\n---\nR\n",
    );
    write(
        &paths.agents_dir.join("jobs-dev.agent.md.bak"),
        "backup of something",
    );
    write(&paths.agents_dir.join("xjobs-dev.agent.md"), MINE);
    let before: Vec<(String, String)> = {
        let mut v: Vec<_> = fs::read_dir(&paths.agents_dir)
            .unwrap()
            .flatten()
            .map(|e| {
                (
                    e.file_name().to_string_lossy().to_string(),
                    fs::read_to_string(e.path()).unwrap(),
                )
            })
            .collect();
        v.sort();
        v
    };
    folder::load(&paths, true);
    folder::export(&paths, &input()).unwrap();
    let after: Vec<(String, String)> = {
        let mut v: Vec<_> = fs::read_dir(&paths.agents_dir)
            .unwrap()
            .flatten()
            .map(|e| {
                (
                    e.file_name().to_string_lossy().to_string(),
                    fs::read_to_string(e.path()).unwrap(),
                )
            })
            .collect();
        v.sort();
        v
    };
    assert_eq!(before, after, "every user file is byte-identical");
    assert!(retired(&paths).is_empty());
    registry::clear();
}

#[test]
fn the_cleanup_happens_once_so_a_copy_the_person_installs_on_purpose_later_is_never_taken_away() {
    let h = home("once");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input()).unwrap();
    let dev = fs::read_to_string(paths.root.join("agents/dev.agent.md")).unwrap();
    // The wizard's opt-in install (for the Copilot CLI) writes exactly J.O.B.S's text, after the cleanup already ran.
    write(&paths.agents_dir.join("jobs-dev.agent.md"), &dev);
    folder::load(&paths, true);
    folder::export(&paths, &input()).unwrap();
    folder::load_live(&paths, true, true);
    assert_eq!(
        fs::read_to_string(paths.agents_dir.join("jobs-dev.agent.md")).unwrap(),
        dev
    );
    assert!(retired(&paths).is_empty());
    registry::clear();
}

#[test]
fn the_manifest_no_longer_claims_to_install_them() {
    let h = home("manifest-text");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input()).unwrap();
    let text = fs::read_to_string(paths.root.join("manifest.json")).unwrap();
    assert!(text.contains("retiredVscodeAgents"));
    assert!(!text.contains("\"vscodeAgents\""));
    registry::clear();
}

// ---- Hardline ---------------------------------------------------------------------------------------------------------------------

fn hardline_home(name: &str) -> (Home, PathBuf) {
    let h = home(name);
    let c = h.join(".copilot");
    write(&c.join("config.json"), "{}");
    write(
        &c.join("agents/alpha.agent.md"),
        "---\nname: alpha\ndescription: a\n---\nA\n",
    );
    (h, c)
}

fn apply_input(h: &Path, shas: Vec<String>) -> ApplyInput {
    ApplyInput {
        jobs_agent_shas: shas,
        copilot: h.join(".copilot"),
        backups: h.join(".copilot-backups"),
        adopted_dir: adopted_dir(&h.join(".copilot").join("jobs"), true),
        integrated: vec![],
        version: "2.0.0".into(),
    }
}

const OLD_DEV: &str = "---\nname: J.O.B.S Dev\ndescription: old copy\n---\nDev body\n";

#[test]
fn hardline_records_only_the_copies_that_are_j_o_b_s_own_and_leaves_every_agent_where_it_is() {
    let (h, c) = hardline_home("record");
    write(&c.join("agents/jobs-dev.agent.md"), OLD_DEV);
    write(&c.join("agents/jobs-po.agent.md"), MINE);
    let out = apply(&apply_input(&h, vec![sha256_hex(OLD_DEV.as_bytes())])).unwrap();
    let m: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(out.backup_dir.join("manifest.json")).unwrap())
            .unwrap();
    let copies = m["jobsAgentCopies"].as_array().unwrap();
    assert_eq!(copies.len(), 1, "{copies:?}");
    assert_eq!(copies[0]["rel"], "agents/jobs-dev.agent.md");
    assert_eq!(copies[0]["sha256"], sha256_hex(OLD_DEV.as_bytes()));
    assert!(
        c.join("agents/jobs-dev.agent.md").is_file() && c.join("agents/jobs-po.agent.md").is_file(),
        "apply moves neither"
    );
}

#[test]
fn restore_retires_the_recorded_copy_while_unchanged_and_never_touches_the_users_agent() {
    let (h, c) = hardline_home("restore");
    write(&c.join("agents/jobs-dev.agent.md"), OLD_DEV);
    write(&c.join("agents/jobs-po.agent.md"), MINE);
    let out = apply(&apply_input(&h, vec![sha256_hex(OLD_DEV.as_bytes())])).unwrap();
    let dir = restorable(&h.join(".copilot-backups")).unwrap();
    let r = restore(&dir).unwrap();
    assert_eq!(r.retired, vec!["agents/jobs-dev.agent.md".to_string()]);
    assert!(r.conflicts.is_empty(), "{:?}", r.conflicts);
    assert!(!c.join("agents/jobs-dev.agent.md").exists());
    assert_eq!(
        fs::read_to_string(out.backup_dir.join("retired/agents/jobs-dev.agent.md")).unwrap(),
        OLD_DEV,
        "kept in the backup, not deleted"
    );
    assert_eq!(
        fs::read_to_string(c.join("agents/jobs-po.agent.md")).unwrap(),
        MINE,
        "the person's file with a J.O.B.S name is theirs"
    );
    assert!(c.join("agents/alpha.agent.md").is_file());
}

#[test]
fn restore_leaves_a_recorded_copy_the_person_edited_since_and_says_so() {
    let (h, c) = hardline_home("edited");
    write(&c.join("agents/jobs-dev.agent.md"), OLD_DEV);
    apply(&apply_input(&h, vec![sha256_hex(OLD_DEV.as_bytes())])).unwrap();
    write(
        &c.join("agents/jobs-dev.agent.md"),
        &format!("{OLD_DEV}my addition\n"),
    );
    let dir = restorable(&h.join(".copilot-backups")).unwrap();
    let r = restore(&dir).unwrap();
    assert!(r.retired.is_empty());
    assert_eq!(r.conflicts.len(), 1);
    assert_eq!(r.conflicts[0].rel, "agents/jobs-dev.agent.md");
    assert!(r.conflicts[0].why.contains("edited"));
    assert!(fs::read_to_string(c.join("agents/jobs-dev.agent.md"))
        .unwrap()
        .contains("my addition"));
}

#[test]
fn an_old_manifest_with_no_record_restores_as_before() {
    let (h, c) = hardline_home("old-manifest");
    write(&c.join("agents/jobs-dev.agent.md"), OLD_DEV);
    let out = apply(&apply_input(&h, vec![])).unwrap();
    // A manifest written before 2.0.0 has no jobsAgentCopies at all.
    let path = out.backup_dir.join("manifest.json");
    let mut m: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    m.as_object_mut().unwrap().remove("jobsAgentCopies");
    fs::write(&path, serde_json::to_string_pretty(&m).unwrap()).unwrap();
    let r = restore(&out.backup_dir).unwrap();
    assert!(r.retired.is_empty() && r.conflicts.is_empty());
    assert!(c.join("agents/jobs-dev.agent.md").is_file());
}
