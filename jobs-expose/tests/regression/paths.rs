//! Paths and line endings for the exposed folder: a home with spaces and Unicode in its path, files saved by Windows editors
//! (byte order mark, CRLF), and diffs between the two line-ending styles. Every test uses its own throwaway home.

use std::fs;
use std::path::{Path, PathBuf};

use jobs_expose::config::{parse_models, parse_profile, parse_repos, RepoEntry, ReposConfig};
use jobs_expose::diff::unified;
use jobs_expose::folder::{self, ExportInput, Paths};
use jobs_expose::{prompts, registry, PROMPTS};

include!("../support/scratch.rs");

fn home(name: &str) -> PathBuf {
    let d = scratch_register(
        std::env::temp_dir().join(format!("jobs-reg-expose-{}-{name}", std::process::id())),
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
            repos: vec![RepoEntry {
                name: "acme/web".into(),
                ..RepoEntry::default()
            }],
        },
        profiles: Vec::new(),
    }
}

fn crlf(s: &str) -> String {
    s.replace("\r\n", "\n").replace('\n', "\r\n")
}

#[test]
fn json_config_saved_with_a_byte_order_mark_and_crlf_is_read() {
    let models = "{\r\n  \"version\": 1,\r\n  \"roles\": {}\r\n}\r\n";
    assert!(parse_models(models).is_ok());
    assert!(
        parse_models(&format!("\u{feff}{models}")).is_ok(),
        "models.json with a BOM"
    );
    let repos = "{\r\n  \"version\": 1,\r\n  \"defaultRepo\": null,\r\n  \"repos\": [ { \"name\": \"acme/web\" } ]\r\n}\r\n";
    assert_eq!(parse_repos(repos).unwrap().repos.len(), 1);
    assert_eq!(
        parse_repos(&format!("\u{feff}{repos}"))
            .unwrap()
            .repos
            .len(),
        1,
        "repos.json with a BOM"
    );
    // A real syntax error is still an error that says so.
    assert!(parse_models("{ not json")
        .unwrap_err()
        .contains("not valid JSON"));
    assert!(parse_repos("").unwrap_err().contains("not valid JSON"));
    assert!(parse_models("\u{feff}").is_err());
}

#[test]
fn a_repo_profile_with_a_bom_and_crlf_reads_the_same_as_one_with_lf() {
    let lf = "---\nrepo: acme/web\nstack: TypeScript\ntest: npm test\n---\n## Conventions\n- Keep it small.\n\n## Notes\nSee the wiki.\n";
    let a = parse_profile("acme__web", lf).unwrap();
    let b = parse_profile("acme__web", &format!("\u{feff}{}", crlf(lf))).unwrap();
    assert_eq!(a, b);
    assert_eq!(b.conventions, vec!["Keep it small."]);
    assert_eq!(b.notes, "See the wiki.");
}

#[test]
fn a_prompt_edited_on_windows_loads_and_renders_without_stray_carriage_returns_in_its_variables() {
    let h = home("crlf-prompt");
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input()).unwrap();
    let def = &PROMPTS[0];
    let file = paths.root.join("prompts").join(prompts::file_name(def.id));
    let original = fs::read_to_string(&file).unwrap();
    fs::write(
        &file,
        format!(
            "\u{feff}{}\r\n<!-- edited on Windows -->\r\n",
            crlf(&original)
        ),
    )
    .unwrap();
    let report = folder::load(&paths, true);
    assert_eq!(report.status, "loaded");
    assert!(
        report
            .warnings
            .iter()
            .all(|w| !w.file.ends_with(&prompts::file_name(def.id))),
        "the edited prompt was refused: {:?}",
        report.warnings
    );
    assert!(
        report
            .overrides
            .iter()
            .any(|o| o.file.ends_with(&prompts::file_name(def.id))),
        "the edit is seen as an override"
    );
    registry::clear();
    let _ = fs::remove_dir_all(&h);
}

#[test]
fn a_home_with_spaces_and_unicode_exports_loads_and_unexposes() {
    let base = home("unicode");
    let h = base.join("Jos\u{00E9} da Silva (work) \u{4E2D}\u{6587}");
    fs::create_dir_all(&h).unwrap();
    let paths = Paths::for_home(&h);
    folder::export(&paths, &input()).unwrap();
    assert!(folder::is_exposed(&paths));
    let report = folder::load(&paths, true);
    assert_eq!(report.status, "loaded");
    assert_eq!(report.repos, 1);
    assert!(report.warnings.is_empty(), "{:?}", report.warnings);
    // No VS Code agent copy is written any more, under a Unicode home or any other.
    assert!(!paths.agents_dir.join("jobs-dev.agent.md").exists());
    // A second export over existing content backs it up, under the same path.
    let again = folder::export(&paths, &input()).unwrap();
    assert!(paths.backups_dir.is_dir(), "{again:?}");
    assert!(folder::unexpose(&paths).unwrap().is_some());
    assert!(!folder::is_exposed(&paths));
    registry::clear();
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn a_custom_exposed_folder_with_a_space_in_its_path_works() {
    let base = home("custom-root");
    let root = base.join("my jobs folder");
    let paths = Paths::with_root(&base, &root);
    folder::export(&paths, &input()).unwrap();
    assert!(root.join("manifest.json").is_file() || folder::is_exposed(&paths));
    assert_eq!(folder::load(&paths, true).status, "loaded");
    registry::clear();
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn a_diff_between_crlf_and_lf_text_is_a_diff_and_never_a_panic() {
    let lf = "one\ntwo\nthree\n";
    let win = crlf(lf);
    assert_ne!(lf, win);
    // `lines()` treats the two styles alike, so the diff has no changed line; what matters is no panic and a header-only or empty answer.
    let d = unified(lf, &win, "a", "b");
    assert!(
        !d.contains("\r"),
        "no carriage return leaks into a diff line: {d:?}"
    );
    assert_eq!(unified(lf, lf, "a", "b"), "");
    let changed = unified("a\r\nb\r\nc\r\n", "a\nB\nc\n", "a", "b");
    assert!(
        changed.contains("-b") && changed.contains("+B"),
        "{changed}"
    );
    // Unicode lines and a missing final newline.
    let u = unified(
        "caf\u{00E9}\n\u{1F680}",
        "caf\u{00E9}\n\u{1F680} go",
        "a",
        "b",
    );
    assert!(u.contains("+\u{1F680} go"), "{u}");
}

#[test]
fn reading_a_folder_that_is_not_there_or_is_a_file_is_a_clear_status_not_a_panic() {
    let base = home("missing");
    let paths = Paths::for_home(&base);
    assert_eq!(folder::load(&paths, true).status, "not-exposed");
    assert_eq!(folder::load(&paths, false).status, "disabled");
    let as_file = Paths::with_root(&base, &base.join("afile"));
    fs::write(&as_file.root, "not a folder").unwrap();
    let r = folder::load(&as_file, true);
    assert!(r.status == "not-exposed" || r.status == "loaded");
    registry::clear();
    let _ = fs::remove_dir_all(Path::new(&base));
}
