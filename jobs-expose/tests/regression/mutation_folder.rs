//! Mutation-killing tests for `folder.rs`: the UTC stamp, backup naming and its source section, the README table, the
//! manifest across an upgrade, `source_for`, the agent-file checks and `add_repo`. Each test uses its own throwaway home.

use std::fs;
use std::path::{Path, PathBuf};

use jobs_expose::config::{RepoEntry, RepoProfile, ReposConfig};
use jobs_expose::folder::{self, ExportInput, Paths};
use jobs_expose::{prompts, registry, sha256_hex, PROMPTS};

/// A throwaway home that removes itself on drop, so it is cleaned up even when the test panics.
struct Home(PathBuf);

impl std::ops::Deref for Home {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.0
    }
}

impl AsRef<Path> for Home {
    fn as_ref(&self) -> &Path {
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
        std::env::temp_dir().join(format!("jobs-mut-folder-{}-{name}", std::process::id())),
    );
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    Home(d)
}

fn input(version: &str) -> ExportInput {
    ExportInput {
        version: version.into(),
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

fn read(p: &Path) -> String {
    fs::read_to_string(p).unwrap()
}

fn manifest(paths: &Paths) -> serde_json::Value {
    serde_json::from_str(&read(&paths.root.join("manifest.json"))).unwrap()
}

#[test]
fn the_utc_stamp_is_right_across_eras_leap_days_and_the_new_year() {
    let cases: &[(u64, &str)] = &[
        (0, "19700101T000000Z"),
        (86_399, "19700101T235959Z"),
        (86_400, "19700102T000000Z"),
        (68_169_600, "19720229T000000Z"),
        (946_684_799, "19991231T235959Z"),
        (946_684_800, "20000101T000000Z"),
        (951_782_400, "20000229T000000Z"),
        (951_868_800, "20000301T000000Z"),
        (1_000_000_000, "20010909T014640Z"),
        (1_234_567_890, "20090213T233130Z"),
        (1_700_000_000, "20231114T221320Z"),
        (1_709_164_799, "20240228T235959Z"),
        (1_709_164_800, "20240229T000000Z"),
        (1_709_251_200, "20240301T000000Z"),
        (1_782_864_000, "20260701T000000Z"),
        (4_102_444_800, "21000101T000000Z"),
        (4_107_456_000, "21000228T000000Z"),
        (4_107_542_400, "21000301T000000Z"),
    ];
    for (secs, want) in cases {
        assert_eq!(folder::utc_stamp(*secs), *want, "{secs}");
    }
}

#[test]
fn home_dir_is_the_platform_home_variable() {
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let want = std::env::var_os(key)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute());
    assert!(
        want.is_some(),
        "this test needs {key} set to an absolute path"
    );
    assert_eq!(folder::home_dir(), want);
}

#[test]
fn the_readme_lists_every_prompt_with_its_purpose_and_placeholders() {
    let h = home("readme");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    let readme = read(&paths.root.join("README.md"));
    assert!(readme.contains("| Prompt file | Used for | Required placeholders |"));
    for p in PROMPTS {
        let ph = if p.placeholders.is_empty() {
            "none".to_string()
        } else {
            p.placeholders
                .iter()
                .map(|x| format!("`{{{{{x}}}}}`"))
                .collect::<Vec<_>>()
                .join(", ")
        };
        let row = format!(
            "| `prompts/{}` | {} | {} |",
            prompts::file_name(p.id),
            p.purpose,
            ph
        );
        assert!(readme.contains(&row), "no row for {}", p.id);
    }
    assert!(!readme.contains("{{PROMPT_TABLE}}"));
}

#[test]
fn exported_prompt_files_match_what_an_export_writes() {
    let h = home("prompt-files");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    let files = folder::exported_prompt_files();
    assert_eq!(files.len(), PROMPTS.len());
    for (p, (rel, text)) in PROMPTS.iter().zip(&files) {
        assert_eq!(rel, &format!("prompts/{}.prompt.md", p.id));
        assert!(!text.is_empty());
        assert_eq!(text, &read(&paths.root.join(rel)));
    }
}

#[test]
fn a_backup_is_stamped_with_the_present_and_a_second_one_in_the_same_second_gets_a_number() {
    let h = home("backup-names");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    // The wall-clock path stamps the present.
    let now = folder::backup(&paths, "test").unwrap().dir;
    let n = now.file_name().unwrap().to_string_lossy().to_string();
    let year: u32 = n[..4].parse().unwrap();
    assert!(year >= 2026, "{n} is not stamped with the present");
    assert_eq!(n.as_bytes()[8], b'T', "{n}");
    // Four backups in one fixed second (2001-09-09 01:46:40 UTC): the first takes the bare
    // stamp, the rest are numbered 2, 3, 4. A fixed second, so a slow machine cannot dodge it.
    let names: Vec<String> = (0..4)
        .map(|_| {
            let d = folder::backup_at(&paths, "test", 1_000_000_000)
                .unwrap()
                .dir;
            d.file_name().unwrap().to_string_lossy().to_string()
        })
        .collect();
    assert_eq!(
        names,
        [
            "20010909T014640Z",
            "20010909T014640Z-2",
            "20010909T014640Z-3",
            "20010909T014640Z-4"
        ],
        "{names:?}"
    );
}

#[test]
fn a_backup_with_no_source_edits_has_no_source_section() {
    let h = home("backup-no-source");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    fs::write(paths.root.join("README.md"), "mine\n").unwrap();
    let b = folder::backup(&paths, "test").unwrap();
    let text = read(&b.my_edits);
    assert!(!text.contains("Source edits"), "{text}");
    assert_eq!(b.edited, vec!["README.md".to_string()]);
}

#[test]
fn an_export_over_an_empty_existing_folder_makes_no_backup() {
    let h = home("empty-root");
    let paths = Paths::for_home(&h);
    fs::create_dir_all(&paths.root).unwrap();
    let report = folder::export(&paths, &input("1.0.0")).unwrap();
    assert!(report.backup.is_none());
    assert!(!paths.backups_dir.exists());
}

#[test]
fn an_upgrade_keeps_user_data_entries_the_new_seed_lacks_and_drops_stale_default_ones() {
    let h = home("upgrade-manifest");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    let entry = RepoEntry {
        name: "acme/api".into(),
        ..RepoEntry::default()
    };
    let profile = RepoProfile {
        repo: "acme/api".into(),
        stack: "Rust".into(),
        ..RepoProfile::default()
    };
    folder::add_repo(&paths, &entry, &profile).unwrap();
    let mut m = manifest(&paths);
    m["files"]["gone.md"] = serde_json::json!({"sha256": "00", "kind": "default"});
    fs::write(paths.root.join("manifest.json"), m.to_string()).unwrap();

    let report = folder::upgrade(&paths, &input("2.0.0")).unwrap().unwrap();
    assert!(report.kept.contains(&"repos.json".to_string()));
    let m = manifest(&paths);
    assert_eq!(m["version"], "2.0.0");
    assert_eq!(m["files"]["repos/acme__api.md"]["kind"], "user-data");
    assert!(
        m["files"].get("gone.md").is_none(),
        "a stale default entry stayed"
    );
    assert_eq!(m["files"]["README.md"]["kind"], "default");
    assert_eq!(m["files"]["repos.json"]["kind"], "user-data");
}

#[test]
fn source_for_names_where_each_kind_of_file_is_defined() {
    assert_eq!(folder::source_for("README.md"), "jobs-expose/README.md.txt");
    assert!(folder::source_for("models.json").contains("ModelsConfig::shipped"));
    assert!(folder::source_for("repos.json").contains("seeded from jobs.routing.repos"));
    assert!(folder::source_for("repos/acme__web.md").contains("probed from the repo"));
    assert_eq!(
        folder::source_for("agents/dev.agent.md"),
        "jobs-expose/agents/dev.agent.md"
    );
    assert_eq!(folder::source_for("notes.txt"), "(no source mapping)");
    assert_eq!(folder::source_for("repos.md"), "(no source mapping)");
    assert_eq!(
        folder::source_for("prompts/nope.prompt.md"),
        "(not a known prompt)"
    );
    let id = PROMPTS[0].id;
    assert!(folder::source_for(&format!("prompts/{id}.prompt.md"))
        .starts_with(&format!("jobs-expose/prompts/{id}.txt")));
}

#[test]
fn loading_an_untouched_export_overrides_nothing_and_records_where_it_came_from() {
    let h = home("load-clean");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    let report = folder::load(&paths, true);
    assert_eq!(report.status, "loaded");
    assert!(report.overrides.is_empty());
    for p in PROMPTS {
        assert_eq!(registry::override_template(p.id), None, "{}", p.id);
    }
    assert_eq!(registry::paths().map(|p| p.root), Some(paths.root.clone()));
    registry::clear();
}

#[test]
fn an_agent_file_without_a_closed_front_matter_name_and_description_is_refused() {
    let h = home("agent-files");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    let copy = paths.agents_dir.join("jobs-dev.agent.md");
    let bad: &[(&str, &str)] = &[
        ("just text\n", "must start with"),
        ("---\nname: x\ndescription: y\nno end\n", "not closed"),
        (
            "---\nname: x\n---\nbody\n",
            "needs 'name:' and 'description:'",
        ),
        (
            "---\ndescription: y\n---\nbody\n",
            "needs 'name:' and 'description:'",
        ),
        ("---\nbody\n---\n", "needs 'name:' and 'description:'"),
    ];
    for (text, problem) in bad {
        fs::write(paths.root.join("agents/dev.agent.md"), text).unwrap();
        let _ = fs::remove_file(&copy);
        let report = folder::load(&paths, true);
        let w = report
            .warnings
            .iter()
            .find(|w| w.file == "agents/dev.agent.md")
            .unwrap_or_else(|| panic!("no warning for {text:?}"));
        assert!(w.problem.contains(problem), "{text:?}: {}", w.problem);
        assert!(
            !copy.exists(),
            "{text:?} was copied to the VS Code agents folder"
        );
    }
    // A good file is accepted, with a BOM and CRLF as a Windows editor saves it.
    fs::write(
        paths.root.join("agents/dev.agent.md"),
        "\u{feff}---\r\nname: x\r\ndescription: y\r\n---\r\nbody\r\n",
    )
    .unwrap();
    let report = folder::load(&paths, true);
    assert!(report
        .warnings
        .iter()
        .all(|w| w.file != "agents/dev.agent.md"));
    assert!(
        !copy.exists(),
        "2.0.0: the extension ships the agent; no copy is written"
    );
    registry::clear();
}

#[test]
fn add_repo_moves_an_unedited_repos_json_hash_but_not_an_edited_one() {
    let entry = |n: &str| RepoEntry {
        name: n.into(),
        ..RepoEntry::default()
    };
    let profile = |n: &str| RepoProfile {
        repo: n.into(),
        stack: "Rust".into(),
        ..RepoProfile::default()
    };

    let h = home("add-unedited");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    let out = folder::add_repo(&paths, &entry("acme/api"), &profile("acme/api")).unwrap();
    assert!(out.repos_json);
    assert_eq!(out.profile.as_deref(), Some("repos/acme__api.md"));
    let text = read(&paths.root.join("repos.json"));
    assert_eq!(
        manifest(&paths)["files"]["repos.json"]["sha256"],
        sha256_hex(text.as_bytes())
    );
    assert_eq!(read(&paths.root.join(".shipped/repos.json")), text);
    assert!(folder::edits(&paths).iter().all(|e| e.file != "repos.json"));

    let h = home("add-edited");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    let before = manifest(&paths)["files"]["repos.json"]["sha256"].clone();
    let mine = format!("{}\n\n", read(&paths.root.join("repos.json")));
    fs::write(paths.root.join("repos.json"), &mine).unwrap();
    folder::add_repo(&paths, &entry("acme/api"), &profile("acme/api")).unwrap();
    assert_eq!(manifest(&paths)["files"]["repos.json"]["sha256"], before);
    assert!(folder::edits(&paths).iter().any(|e| e.file == "repos.json"));
}

#[test]
fn add_repo_never_replaces_an_existing_entry_or_profile() {
    let h = home("add-existing");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    let profile_path = paths.root.join("repos/acme__web.md");
    let before_profile = read(&profile_path);
    let before_repos = read(&paths.root.join("repos.json"));
    let out = folder::add_repo(
        &paths,
        &RepoEntry {
            name: "acme/web".into(),
            ..RepoEntry::default()
        },
        &RepoProfile {
            repo: "acme/web".into(),
            stack: "Something else".into(),
            ..RepoProfile::default()
        },
    )
    .unwrap();
    assert!(!out.repos_json);
    assert_eq!(out.profile, None);
    assert_eq!(read(&profile_path), before_profile);
    assert_eq!(read(&paths.root.join("repos.json")), before_repos);
}
