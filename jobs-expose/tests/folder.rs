//! Expose Mechanism: the exported folder, override loading and validation, the
//! version-upgrade backup. Every test uses its own throwaway home under the OS
//! temp dir; nothing here touches a real `~/.copilot`.

use std::fs;
use std::path::{Path, PathBuf};

use jobs_expose::config::{RepoEntry, RepoProfile, ReposConfig};
use jobs_expose::folder::{self, ExportInput, Paths};
use jobs_expose::{prompts, registry, sha256_hex, PROMPTS};

include!("support/scratch.rs");

fn home(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("jobs-expose-test-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    scratch_register(d)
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
            conventions: vec!["Keep it small.".into()],
            ..RepoProfile::default()
        }],
    }
}

fn read(p: &Path) -> String {
    fs::read_to_string(p).unwrap()
}

#[test]
fn exporting_into_a_fresh_home_produces_every_file() {
    let h = home("every-file");
    let paths = Paths::for_home(&h);
    let report = folder::export(&paths, &input("1.0.0")).unwrap();
    assert!(
        report.backup.is_none(),
        "nothing to back up on a first export"
    );
    let mut expected: Vec<String> = vec![
        "README.md".into(),
        "models.json".into(),
        "repos.json".into(),
        "repos/acme__web.md".into(),
        "manifest.json".into(),
    ];
    for p in PROMPTS {
        expected.push(format!("prompts/{}.prompt.md", p.id));
    }
    for role in ["dev", "po", "reviewer", "docs", "viewer"] {
        expected.push(format!("agents/{role}.agent.md"));
    }
    for rel in &expected {
        assert!(paths.root.join(rel).is_file(), "missing {rel}");
        if rel != "manifest.json" {
            assert!(
                paths.root.join(".shipped").join(rel).is_file(),
                "no pristine copy of {rel}"
            );
        }
    }
    // The VS Code agent menu files are NOT written any more (the extension ships these agents).
    for name in ["jobs-dev.agent.md", "jobs-po.agent.md"] {
        assert!(
            !paths.agents_dir.join(name).exists(),
            "{name} was installed"
        );
    }
    assert!(read(&paths.root.join("README.md"))
        .contains("code.visualstudio.com/docs/copilot/customization/custom-agents"));
    let _ = fs::remove_dir_all(&h);
}

#[test]
fn built_in_and_exported_prompts_are_byte_identical() {
    let h = home("identical");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    for p in PROMPTS {
        let file = read(&paths.root.join(format!("prompts/{}.prompt.md", p.id)));
        let parsed = prompts::validate_prompt_file(p.id, &file).unwrap();
        assert_eq!(
            parsed.body, p.template,
            "{}: exported body differs from the built-in",
            p.id
        );
        assert_eq!(
            parsed.declared, p.placeholders,
            "{}: front matter placeholders",
            p.id
        );
        // Rendering the exported body and the built-in gives the same text.
        let vars: Vec<(&str, String)> = p
            .placeholders
            .iter()
            .map(|n| (*n, format!("<{n}>")))
            .collect();
        let vars_ref: Vec<(&str, &str)> = vars.iter().map(|(k, v)| (*k, v.as_str())).collect();
        registry::clear();
        assert_eq!(
            prompts::render(p.id, &vars_ref),
            prompts::render_template(&parsed.body, &vars_ref)
        );
    }
    let _ = fs::remove_dir_all(&h);
}

#[test]
fn manifest_hashes_match_the_files_as_shipped() {
    let h = home("manifest");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.2.3")).unwrap();
    let m: serde_json::Value =
        serde_json::from_str(&read(&paths.root.join("manifest.json"))).unwrap();
    assert_eq!(m["version"], "1.2.3");
    let files = m["files"].as_object().unwrap();
    assert!(files.len() >= 15);
    for (rel, entry) in files {
        let bytes = fs::read(paths.root.join(rel)).unwrap();
        assert_eq!(
            entry["sha256"].as_str().unwrap(),
            sha256_hex(&bytes),
            "{rel}"
        );
    }
    assert!(
        folder::edits(&paths).is_empty(),
        "a fresh export has no edits"
    );
    let _ = fs::remove_dir_all(&h);
}

#[test]
fn an_edited_prompt_is_loaded_and_changes_what_is_sent() {
    let h = home("override");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    let file = paths.root.join("prompts/story-create.prompt.md");
    let edited = read(&file).replace(
        "You are the story-drafting stage",
        "CUSTOM-LINE: you are the story-drafting stage",
    );
    fs::write(&file, &edited).unwrap();
    let report = folder::load(&paths, true);
    assert!(report.warnings.is_empty(), "{:?}", report.warnings);
    assert_eq!(report.overrides.len(), 1);
    assert_eq!(report.overrides[0].file, "prompts/story-create.prompt.md");
    assert_eq!(report.overrides[0].sha256, sha256_hex(edited.as_bytes()));
    let sent = prompts::render("story-create", &[("IDEA_BLOCK", "an idea")]);
    assert!(sent.starts_with("CUSTOM-LINE:"), "{sent}");
    assert!(sent.contains("an idea"));
    // Turning the setting off restores the built-in text.
    folder::load(&paths, false);
    assert!(
        prompts::render("story-create", &[("IDEA_BLOCK", "an idea")])
            .starts_with("You are the story-drafting stage")
    );
    let _ = fs::remove_dir_all(&h);
}

#[test]
fn a_prompt_missing_a_required_placeholder_falls_back_with_a_named_warning() {
    let h = home("invalid");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    let file = paths.root.join("prompts/dev-refine.prompt.md");
    fs::write(
        &file,
        read(&file).replace("{{TICKET_DESCRIPTION_BLOCK}}", ""),
    )
    .unwrap();
    // A second, valid edit must still apply: the fallback is per file.
    let ok = paths.root.join("prompts/dev-agent.prompt.md");
    fs::write(
        &ok,
        read(&ok).replace("careful developer", "very careful developer"),
    )
    .unwrap();
    let report = folder::load(&paths, true);
    assert_eq!(report.warnings.len(), 1, "{:?}", report.warnings);
    assert_eq!(report.warnings[0].file, "prompts/dev-refine.prompt.md");
    assert!(
        report.warnings[0]
            .problem
            .contains("{{TICKET_DESCRIPTION_BLOCK}}"),
        "{:?}",
        report.warnings
    );
    let vars = [
        ("TICKET_ID", "T-1"),
        ("TICKET_TITLE_BLOCK", "t"),
        ("TICKET_DESCRIPTION_BLOCK", "d"),
    ];
    assert!(
        prompts::render("dev-refine", &vars).starts_with("You are refining a development ticket")
    );
    assert!(
        prompts::render("dev-agent", &[("TASK", "t"), ("FILES_BLOCK", "f")])
            .contains("very careful developer")
    );
    assert_eq!(report.overrides.len(), 1);
    let _ = fs::remove_dir_all(&h);
}

#[test]
fn broken_json_and_wrong_ids_each_fall_back_and_warn_by_file() {
    let h = home("badjson");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    fs::write(paths.root.join("models.json"), "{ not json").unwrap();
    fs::write(
        paths.root.join("repos.json"),
        r#"{"version":1,"repos":[{"name":"acme/web","codeWrittenBy":"robots"}]}"#,
    )
    .unwrap();
    let wrong = paths.root.join("prompts/review-draft.prompt.md");
    fs::write(
        &wrong,
        read(&wrong).replace("id: review-draft", "id: something-else"),
    )
    .unwrap();
    fs::write(
        paths.root.join("repos/acme__web.md"),
        "no front matter here",
    )
    .unwrap();
    let report = folder::load(&paths, true);
    let files: Vec<&str> = report.warnings.iter().map(|w| w.file.as_str()).collect();
    for f in [
        "models.json",
        "repos.json",
        "prompts/review-draft.prompt.md",
        "repos/acme__web.md",
    ] {
        assert!(files.contains(&f), "no warning for {f}: {files:?}");
    }
    assert!(report.warnings.iter().all(|w| !w.problem.is_empty()));
    // Nothing from the invalid files is active.
    assert!(registry::repos_config().is_none());
    // The folder fell back, so the built-in role defaults apply (no role noted: a development call).
    assert_eq!(
        registry::model_hint().model.as_deref(),
        Some("claude-sonnet-5.5")
    );
    let _ = fs::remove_dir_all(&h);
}

#[test]
fn a_version_change_backs_up_before_overwriting_and_lists_the_edits() {
    let h = home("upgrade");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    let edited = paths.root.join("prompts/docs-generate.prompt.md");
    let mine = read(&edited).replace(
        "You are writing documentation",
        "MINE: you are writing documentation",
    );
    fs::write(&edited, &mine).unwrap();
    // The user's repo mapping is data, not a default: it must survive.
    let repos = paths.root.join("repos.json");
    let my_repos = read(&repos).replace("acme/web", "acme/web-renamed");
    fs::write(&repos, &my_repos).unwrap();

    // Same version: nothing happens.
    assert!(folder::upgrade(&paths, &input("1.0.0")).unwrap().is_none());
    assert_eq!(read(&edited), mine);

    let report = folder::upgrade(&paths, &input("2.0.0"))
        .unwrap()
        .expect("upgraded");
    let backup = report.backup.expect("a backup was made");
    // Backup holds the user's version, made before the overwrite.
    assert_eq!(
        read(&backup.dir.join("jobs/prompts/docs-generate.prompt.md")),
        mine
    );
    let my_edits = read(&backup.dir.join("MY-EDITS.md"));
    assert!(
        my_edits.contains("prompts/docs-generate.prompt.md"),
        "{my_edits}"
    );
    assert!(
        my_edits.contains("+MINE: you are writing documentation"),
        "{my_edits}"
    );
    assert!(my_edits.contains("repos.json"));
    assert!(backup
        .edited
        .contains(&"prompts/docs-generate.prompt.md".to_string()));
    // Then the new defaults are written; repo data is kept.
    assert!(
        read(&edited).contains("You are writing documentation") && !read(&edited).contains("MINE")
    );
    assert_eq!(read(&repos), my_repos);
    assert_eq!(folder::shipped_version(&paths).as_deref(), Some("2.0.0"));
    // The backup folder is a UTC timestamp under jobs-backups.
    let name = backup
        .dir
        .file_name()
        .unwrap()
        .to_string_lossy()
        .to_string();
    assert!(
        name.len() >= 16 && name.contains('T') && name.ends_with('Z'),
        "{name}"
    );
    assert_eq!(backup.dir.parent().unwrap(), paths.backups_dir);
    let _ = fs::remove_dir_all(&h);
}

#[test]
fn when_the_backup_cannot_be_written_the_old_files_are_left_untouched() {
    let h = home("backup-fails");
    let mut paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    let edited = paths.root.join("agents/dev.agent.md");
    let mine = read(&edited).replace("# J.O.B.S Dev", "# My Dev");
    fs::write(&edited, &mine).unwrap();
    // The backup location is a plain file, so no backup folder can be created.
    fs::write(h.join("not-a-folder"), "x").unwrap();
    paths.backups_dir = h.join("not-a-folder");
    let err = folder::upgrade(&paths, &input("2.0.0")).unwrap_err();
    assert!(err.contains("backup"), "{err}");
    assert_eq!(
        read(&edited),
        mine,
        "the user's edit must survive a failed backup"
    );
    assert_eq!(folder::shipped_version(&paths).as_deref(), Some("1.0.0"));
    // Same for pressing Expose Mechanism over an existing folder.
    assert!(folder::export(&paths, &input("2.0.0")).is_err());
    assert_eq!(read(&edited), mine);
    let _ = fs::remove_dir_all(&h);
}

#[test]
fn unexpose_backs_up_then_clears_the_folder_so_a_reinstall_starts_clean() {
    let h = home("reset");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    assert!(
        read(&paths.root.join("tunables.json")).contains("\"_about\""),
        "Expose writes tunables.json"
    );
    // Live mode's copies of the sidecar build belong to the setup that is cleared.
    let live = h.join(".copilot").join("jobs-live");
    fs::create_dir_all(&live).unwrap();
    fs::write(live.join("jobs-core-abc.exe"), "x").unwrap();
    folder::load(&paths, true);
    let backup = folder::unexpose(&paths).unwrap().expect("backup");
    assert!(
        !live.join("jobs-core-abc.exe").exists(),
        "live copies are cleared too"
    );
    assert!(backup.dir.join("jobs/manifest.json").is_file());
    assert!(backup.my_edits.is_file(), "MY-EDITS.md is in the backup");
    assert!(
        !paths.root.join("manifest.json").exists() && !paths.root.join("prompts").exists(),
        "the exposed setup is cleared: nothing of the old one is merged into the new version"
    );
    assert!(!folder::is_exposed(&paths));
    assert!(registry::active_overrides().is_empty());
    let _ = fs::remove_dir_all(&h);
}

#[test]
fn the_edits_report_names_each_file_its_diff_and_its_source() {
    let h = home("edits");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    let f = paths.root.join("prompts/chat-system.prompt.md");
    fs::write(
        &f,
        read(&f).replace("Answer briefly.", "Answer in one line."),
    )
    .unwrap();
    let md = folder::export_edits_markdown(&paths);
    assert!(md.contains("prompts/chat-system.prompt.md"));
    assert!(md.contains("+You are J.O.B.S") && md.contains("Answer in one line."));
    assert!(md.contains("jobs-expose/prompts/chat-system.txt"));
    assert!(md.contains("extension/src/chat/core.ts"));
    let _ = fs::remove_dir_all(&h);
}

#[test]
fn model_hint_prefers_the_repo_model_then_the_role_then_the_users_pick() {
    let h = home("models");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    folder::load(&paths, true);
    registry::set_role("review-draft");
    assert_eq!(
        registry::model_hint().model.as_deref(),
        Some("claude-sonnet-5.5"),
        "the default is the prompt's model role, not the user's pick"
    );
    // Pin one role.
    let m = paths.root.join("models.json");
    fs::write(
        &m,
        read(&m).replace(
            "\"review-draft\": \"user-pick\"",
            "\"review-draft\": \"gpt-test\"",
        ),
    )
    .unwrap();
    folder::load(&paths, true);
    registry::set_role("review-draft");
    assert_eq!(registry::model_hint().model.as_deref(), Some("gpt-test"));
    registry::set_role("story-create");
    assert_eq!(
        registry::model_hint().model.as_deref(),
        Some("claude-sonnet-5.5")
    );
    // A repo's own model wins for that repo's calls.
    let r = paths.root.join("repos.json");
    fs::write(
        &r,
        read(&r).replace("\"model\": null", "\"model\": \"claude-test\""),
    )
    .unwrap();
    folder::load(&paths, true);
    registry::set_role("review-draft");
    registry::set_repo(Some("acme/web"));
    assert_eq!(registry::model_hint().model.as_deref(), Some("claude-test"));
    registry::set_repo(Some("other/repo"));
    assert_eq!(registry::model_hint().model.as_deref(), Some("gpt-test"));
    registry::clear();
    let _ = fs::remove_dir_all(&h);
}

#[test]
fn substituted_text_is_never_rescanned_for_placeholders() {
    let t = prompts::render_template("A {{X}} B {{Y}}", &[("X", "{{Y}}"), ("Y", "y")]);
    assert_eq!(t, "A {{Y}} B y");
    // Braces in JSON shapes are left alone.
    assert_eq!(
        prompts::render_template("{\"a\":{\"b\":1}}", &[]),
        "{\"a\":{\"b\":1}}"
    );
}

#[test]
fn a_prompt_that_drops_the_untrusted_data_sentence_falls_back_with_a_warning() {
    let h = home("no-sentence");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    let file = paths.root.join("prompts/dev-agent.prompt.md");
    let kept: String = read(&file)
        .lines()
        .filter(|l| !l.to_lowercase().contains("untrusted data"))
        .collect::<Vec<_>>()
        .join("\n");
    fs::write(&file, kept).unwrap();
    let report = folder::load(&paths, true);
    assert_eq!(report.warnings.len(), 1, "{:?}", report.warnings);
    assert_eq!(report.warnings[0].file, "prompts/dev-agent.prompt.md");
    assert!(report.warnings[0].problem.contains("untrusted data"));
    assert!(report.warnings[0]
        .problem
        .contains("built-in prompt is used"));
    assert!(report.overrides.is_empty());
    let _ = fs::remove_dir_all(&h);
}

#[test]
fn each_prompt_asks_with_its_model_role_and_the_defaults_hold_without_an_exposed_folder() {
    registry::clear();
    let ask = |id: &str| {
        registry::set_role(id);
        let h = registry::model_hint();
        (h.model_role, h.model, h.source)
    };
    let (r, m, s) = ask("event-summary");
    assert_eq!(
        (r.as_deref(), m.as_deref(), s.as_deref()),
        (Some("summarize"), Some("claude-haiku-5.5"), Some("default"))
    );
    for id in ["addressed-check", "ticket-match"] {
        let (r, m, _) = ask(id);
        assert_eq!(
            (r.as_deref(), m.as_deref()),
            (Some("light"), Some("claude-haiku-5.5"))
        );
    }
    for id in [
        "dev-refine",
        "dev-agent",
        "review-draft",
        "recheck",
        "ticket-draft",
        "story-create",
    ] {
        let (r, m, _) = ask(id);
        assert_eq!(
            (r.as_deref(), m.as_deref()),
            (Some("development"), Some("claude-sonnet-5.5")),
            "{id}"
        );
    }
    // The wizard's probe proves Copilot with the user's own pick: no model named.
    let (r, m, _) = ask("wizard-probe");
    assert_eq!((r, m), (None, None));
    // A call with no prompt rendered (the writer, the checkers) is a development call.
    registry::clear_role();
    assert_eq!(
        registry::model_hint().model_role.as_deref(),
        Some("development")
    );
}

#[test]
fn models_json_sets_the_role_models_and_user_pick_leaves_the_choice_to_the_picker() {
    let h = home("rolemodels");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input("1.0.0")).unwrap();
    let m = paths.root.join("models.json");
    assert!(read(&m).contains("\"models\""), "the file lists the roles");
    fs::write(
        &m,
        read(&m)
            .replace(
                "\"summarize\": \"claude-haiku-5.5\"",
                "\"summarize\": \"grok-4.6\"",
            )
            .replace(
                "\"light\": \"claude-haiku-5.5\"",
                "\"light\": \"user-pick\"",
            ),
    )
    .unwrap();
    folder::load(&paths, true);
    registry::set_role("event-summary");
    let h1 = registry::model_hint();
    assert_eq!(
        (h1.model.as_deref(), h1.source.as_deref()),
        (Some("grok-4.6"), Some("role"))
    );
    registry::set_role("ticket-match");
    assert_eq!(registry::model_hint().model, None);
    // An unknown model role is refused with the file named.
    fs::write(&m, read(&m).replace("\"development\"", "\"coding\"")).unwrap();
    let report = folder::load(&paths, true);
    assert!(report.warnings.iter().any(|w| w.file == "models.json"));
    registry::clear();
    let _ = fs::remove_dir_all(&h);
}
