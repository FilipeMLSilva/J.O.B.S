//! D4 check (the design notes Stage D): "Generated file passes lint on 3
//! fixture repos", one of them with hand-edited content that must survive.
//! Fixture repos are built in a temp dir (synthetic names, no company data).

use std::fs;
use std::path::{Path, PathBuf};

use jobs_context::instructions::{
    apply_repo, detect, lint_content, plan_file, plan_repo, Action, FileKind,
};

include!("support/scratch.rs");

fn fixture(name: &str) -> PathBuf {
    static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let d = std::env::temp_dir().join(format!("jobs-ctx-d4-{}-{n}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    scratch_register(d)
}

fn write(dir: &Path, rel: &str, text: &str) {
    let p = dir.join(rel);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, text).unwrap();
}

fn node_repo() -> PathBuf {
    let d = fixture("node");
    write(
        &d,
        "package.json",
        r#"{"name":"@demo/storefront","scripts":{"build":"vite build","test":"vitest run","lint":"eslint ."},
            "dependencies":{"react":"^18"},"devDependencies":{"typescript":"^5","vitest":"^2","eslint":"^9","vite":"^5"}}"#,
    );
    write(&d, "pnpm-lock.yaml", "lockfileVersion: 9");
    write(&d, "tsconfig.json", "{}");
    write(&d, "src/index.ts", "export {}");
    write(&d, "tests/a.test.ts", "");
    write(&d, ".github/workflows/ci.yml", "name: ci");
    write(&d, "node_modules/x/index.js", "");
    d
}

fn rust_repo() -> PathBuf {
    let d = fixture("rust");
    write(
        &d,
        "Cargo.toml",
        "[workspace]\nmembers = [\"core\"]\n\n[package]\nname = \"demo-engine\"\n",
    );
    write(&d, "core/src/lib.rs", "");
    write(&d, "target/debug/x", "");
    d
}

fn python_repo() -> PathBuf {
    let d = fixture("python");
    write(
        &d,
        "pyproject.toml",
        "[project]\nname = \"demo-tool\"\n\n[tool.pytest.ini_options]\n[tool.ruff]\n",
    );
    write(&d, "requirements.txt", "fastapi\npytest\n");
    write(&d, "app/main.py", "");
    // A personal, hand-written config that must survive byte for byte,
    // CRLF line endings included.
    write(
        &d,
        "AGENTS.md",
        "# My own notes\r\n\r\nAlways answer in British English.\r\nNever touch the legacy/ folder.\r\n",
    );
    write(
        &d,
        ".github/copilot-instructions.md",
        "Prefer small functions.\nUse descriptive names.",
    );
    d
}

#[test]
fn all_three_fixture_repos_generate_files_that_pass_lint() {
    for repo in [node_repo(), rust_repo(), python_repo()] {
        let plans = plan_repo(&repo);
        assert_eq!(plans.len(), 2);
        for p in &plans {
            assert!(p.action.writes(), "{}: {:?}", p.rel_path, p.action);
            assert!(p.lint.is_empty(), "{} lint: {:?}", p.rel_path, p.lint);
            assert!(lint_content(&p.final_content).is_empty());
        }
        let written = apply_repo(&repo, true).unwrap();
        assert_eq!(written.len(), 2);
        // What is on disk passes the same lint, and a second run is a no-op.
        for k in FileKind::ALL {
            let on_disk = fs::read_to_string(repo.join(k.rel_path())).unwrap();
            assert!(lint_content(&on_disk).is_empty(), "{}", k.rel_path());
        }
        assert!(plan_repo(&repo)
            .iter()
            .all(|p| p.action == Action::Unchanged));
        // The lab's own path linter agrees: no lab paths, no secrets.
        for k in FileKind::ALL {
            let on_disk = fs::read_to_string(repo.join(k.rel_path())).unwrap();
            let v = jobs_lint::package_scan::scan_text(Path::new(k.rel_path()), &on_disk);
            assert!(v.is_empty(), "{}: {v:?}", k.rel_path());
        }
        let _ = fs::remove_dir_all(&repo);
    }
}

#[test]
fn detection_reads_the_manifests() {
    let f = detect(&node_repo());
    assert_eq!(f.name.as_deref(), Some("@demo/storefront"));
    assert_eq!(f.package_manager.as_deref(), Some("pnpm"));
    assert_eq!(f.languages, vec!["JavaScript", "TypeScript"]);
    assert!(f
        .commands
        .contains(&("Test".to_string(), "pnpm run test".to_string())));
    assert!(f.top_dirs.contains(&"src".to_string()));
    assert!(!f.top_dirs.contains(&"node_modules".to_string()));
    assert!(f.has_ci);
    let r = detect(&rust_repo());
    assert!(r.frameworks.contains(&"Cargo workspace".to_string()));
    assert!(!r.top_dirs.contains(&"target".to_string()));
}

#[test]
fn hand_written_content_is_preserved_byte_for_byte_when_merged() {
    let repo = python_repo();
    let agents_before = fs::read(repo.join("AGENTS.md")).unwrap();
    let copilot_before = fs::read(repo.join(".github/copilot-instructions.md")).unwrap();
    let plans = plan_repo(&repo);
    assert!(plans.iter().all(|p| p.action == Action::Merge));

    // Nothing is written without approval.
    assert!(apply_repo(&repo, false).unwrap().is_empty());
    assert_eq!(fs::read(repo.join("AGENTS.md")).unwrap(), agents_before);

    apply_repo(&repo, true).unwrap();
    let agents_after = fs::read(repo.join("AGENTS.md")).unwrap();
    assert!(
        agents_after.starts_with(&agents_before),
        "hand-written prefix changed"
    );
    let text = String::from_utf8(agents_after).unwrap();
    // CRLF file stays CRLF all the way through, including the appended block.
    assert!(!text.replace("\r\n", "").contains('\n'));
    let copilot_after = fs::read(repo.join(".github/copilot-instructions.md")).unwrap();
    assert!(copilot_after.starts_with(&copilot_before));
    let _ = fs::remove_dir_all(&repo);
}

#[test]
fn it_regenerates_when_detection_changes_and_leaves_hand_edits_outside_the_block_alone() {
    let repo = node_repo();
    apply_repo(&repo, true).unwrap();
    let agents = repo.join("AGENTS.md");
    // The person adds notes above and below the block.
    let generated = fs::read_to_string(&agents).unwrap();
    let edited = format!("{generated}\n## Team notes\nDeploys happen on Thursdays.\n").replacen(
        "# Agent instructions",
        "# Agent instructions\n\nRead the wiki first.",
        1,
    );
    fs::write(&agents, &edited).unwrap();
    assert!(plan_repo(&repo)
        .iter()
        .all(|p| p.action == Action::Unchanged));

    // The repo changes: a new script appears.
    write(
        &repo,
        "package.json",
        r#"{"name":"@demo/storefront","scripts":{"build":"vite build","test":"vitest run","lint":"eslint .","typecheck":"tsc"},
            "dependencies":{"react":"^18"},"devDependencies":{"typescript":"^5","vitest":"^2","eslint":"^9","vite":"^5"}}"#,
    );
    let plans = plan_repo(&repo);
    let a = plans.iter().find(|p| p.kind == FileKind::AgentsMd).unwrap();
    assert_eq!(a.action, Action::Update);
    assert!(a.stale);
    assert!(a.final_content.contains("pnpm run typecheck"));
    assert!(a.final_content.contains("Read the wiki first."));
    assert!(a.final_content.ends_with("Deploys happen on Thursdays.\n"));
    apply_repo(&repo, true).unwrap();
    let now = fs::read_to_string(&agents).unwrap();
    assert!(now.contains("Deploys happen on Thursdays.") && now.contains("pnpm run typecheck"));
    assert!(plan_repo(&repo)
        .iter()
        .all(|p| p.action == Action::Unchanged));
    let _ = fs::remove_dir_all(&repo);
}

#[test]
fn an_edited_block_or_broken_markers_are_proposed_never_written() {
    let repo = rust_repo();
    apply_repo(&repo, true).unwrap();
    let agents = repo.join("AGENTS.md");
    let original = fs::read_to_string(&agents).unwrap();

    let hacked = original.replace("- Test: `cargo test`", "- Test: `cargo test --release`");
    fs::write(&agents, &hacked).unwrap();
    let p = plan_repo(&repo)
        .into_iter()
        .find(|p| p.kind == FileKind::AgentsMd)
        .unwrap();
    assert_eq!(p.action, Action::Conflict);
    assert!(p.reason.contains("edited by hand"));
    assert_eq!(p.final_content, hacked);
    assert!(apply_repo(&repo, true)
        .unwrap()
        .iter()
        .all(|w| w != "AGENTS.md"));
    assert_eq!(fs::read_to_string(&agents).unwrap(), hacked);

    // Half-deleted markers.
    let broken = original.replace("<!-- jobs:end agents-md -->", "");
    fs::write(&agents, &broken).unwrap();
    let p = plan_repo(&repo)
        .into_iter()
        .find(|p| p.kind == FileKind::AgentsMd)
        .unwrap();
    assert_eq!(p.action, Action::Conflict);
    let _ = fs::remove_dir_all(&repo);
}

#[test]
fn lint_rejects_secrets_paths_and_missing_structure() {
    let facts = detect(&rust_repo());
    let good = plan_file(None, FileKind::AgentsMd, &facts).final_content;
    assert!(lint_content(&good).is_empty());
    assert!(!lint_content("# just prose").is_empty());
    let token = format!("ghp_{}", "Q".repeat(36));
    let with_secret = good.replace("## Boundaries", &format!("{token}\n## Boundaries"));
    assert!(lint_content(&with_secret)
        .iter()
        .any(|i| i.starts_with("secret")));
    let with_path = good.replace("## Boundaries", "see C:\\work\\x\n## Boundaries");
    assert!(lint_content(&with_path)
        .iter()
        .any(|i| i.starts_with("path")));
    let missing = good.replace("## Commands", "## Cmds");
    assert!(lint_content(&missing)
        .iter()
        .any(|i| i.contains("## Commands")));
}

#[test]
fn a_hostile_package_name_never_reaches_the_file() {
    let d = fixture("hostile");
    write(
        &d,
        "package.json",
        r#"{"name":"/home/someone/secret-project"}"#,
    );
    let facts = detect(&d);
    assert_eq!(facts.name, None);
    let p = plan_file(None, FileKind::AgentsMd, &facts);
    assert!(p.lint.is_empty());
    let _ = fs::remove_dir_all(&d);
}
