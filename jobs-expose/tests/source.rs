//! Expose Everything: the source copy, its edits as a patch, the backup of edits and the
//! local-build record. Every test uses its own throwaway home under the OS temp dir.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use jobs_expose::diff::git_patch;
use jobs_expose::folder::{self, ExportInput, Paths};
use jobs_expose::source;

include!("support/scratch.rs");

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("jobs-expose-source-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    scratch_register(d)
}

fn write(root: &Path, rel: &str, text: &str) {
    let p = root.join(rel);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, text).unwrap();
}

/// A small packaged source tree: a crate, a TypeScript file, and build output that must be ignored.
fn packaged(name: &str) -> PathBuf {
    let d = tmp(name);
    write(&d, "Cargo.toml", "[workspace]\nmembers = [\"a\"]\n");
    write(
        &d,
        "a/src/lib.rs",
        "pub fn one() -> u32 {\n    1\n}\n\npub fn two() -> u32 {\n    2\n}\n",
    );
    write(&d, "extension/src/x.ts", "export const x = 1;\n");
    write(
        &d,
        "extension/node_modules/dep/index.js",
        "module.exports = 1;\n",
    );
    write(&d, "target/debug/junk", "junk");
    write(&d, "extension/bin/win32-x64/jobs-core.exe", "binary");
    d
}

fn exposed(name: &str) -> (PathBuf, Paths, PathBuf) {
    let home = tmp(name);
    let pkg = packaged(&format!("{name}-pkg"));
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
    (home, paths, pkg)
}

#[test]
fn install_writes_source_and_a_pristine_copy_and_leaves_build_output_out() {
    let (_h, paths, _p) = exposed("install");
    for base in ["source", ".shipped/source"] {
        assert!(
            paths.root.join(base).join("a/src/lib.rs").is_file(),
            "{base}"
        );
        assert!(paths.root.join(base).join("Cargo.toml").is_file(), "{base}");
        assert!(
            !paths
                .root
                .join(base)
                .join("extension/node_modules")
                .exists(),
            "{base} node_modules"
        );
        assert!(
            !paths.root.join(base).join("target").exists(),
            "{base} target"
        );
        assert!(
            !paths.root.join(base).join("extension/bin").exists(),
            "{base} extension/bin"
        );
    }
    assert!(source::is_installed(&paths));
    assert!(source::install(&paths, Path::new("/no/such/dir")).is_err());
}

#[test]
fn untouched_source_has_no_edits_and_writes_no_patch() {
    let (_h, paths, _p) = exposed("untouched");
    let p = source::patch(&paths).unwrap();
    assert!(p.changes.is_empty() && p.patch.is_empty());
    assert!(source::write_patch(&paths).unwrap().is_none());
    assert!(!paths.root.join(source::PATCH_FILE).exists());
}

#[test]
fn an_edit_an_added_and_a_deleted_file_become_one_patch_and_build_output_is_ignored() {
    let (_h, paths, _p) = exposed("patch");
    let src = paths.root.join("source");
    write(
        &src,
        "a/src/lib.rs",
        "pub fn one() -> u32 {\n    11\n}\n\npub fn two() -> u32 {\n    2\n}\n",
    );
    write(&src, "a/src/new.rs", "pub fn three() {}\n");
    fs::remove_file(src.join("extension/src/x.ts")).unwrap();
    // Building inside the exposed source must never show up as an edit.
    write(&src, "extension/node_modules/other/index.js", "x");
    write(&src, "target/release/out", "x");
    let (file, p) = source::write_patch(&paths).unwrap().unwrap();
    assert_eq!(file, paths.root.join(source::PATCH_FILE));
    let kinds: Vec<(String, String)> = p
        .changes
        .iter()
        .map(|c| (c.path.clone(), c.change.clone()))
        .collect();
    assert_eq!(
        kinds,
        vec![
            ("a/src/lib.rs".into(), "edited".into()),
            ("a/src/new.rs".into(), "added".into()),
            ("extension/src/x.ts".into(), "deleted".into()),
        ]
    );
    let text = fs::read_to_string(&file).unwrap();
    assert!(
        text.contains(
            "diff --git a/a/src/lib.rs b/a/src/lib.rs\n--- a/a/src/lib.rs\n+++ b/a/src/lib.rs\n"
        ),
        "{text}"
    );
    assert!(text.contains("@@ -1,5 +1,5 @@\n pub fn one() -> u32 {\n-    1\n+    11\n }\n \n pub fn two() -> u32 {\n"), "{text}");
    assert!(text.contains("new file mode 100644\n--- /dev/null\n+++ b/a/src/new.rs\n@@ -0,0 +1,1 @@\n+pub fn three() {}\n"), "{text}");
    assert!(text.contains("deleted file mode 100644\n--- a/extension/src/x.ts\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-export const x = 1;\n"), "{text}");
    assert_eq!(
        p.sha256,
        jobs_expose::sha256_hex(text.as_bytes()),
        "the hash is of the patch text"
    );
    assert_eq!(source::patch(&paths).unwrap().sha256, p.sha256, "stable");
}

#[test]
fn the_patch_applies_to_the_shipped_copy_and_reproduces_the_edited_source() {
    let git = Command::new("git").arg("--version").output();
    if git.map(|o| !o.status.success()).unwrap_or(true) {
        eprintln!("git is not installed; skipping the apply round trip");
        return;
    }
    let (_h, paths, pkg) = exposed("apply");
    let src = paths.root.join("source");
    write(
        &src,
        "a/src/lib.rs",
        "pub fn zero() {}\npub fn one() -> u32 {\n    1\n}\n\npub fn two() -> u32 {\n    22\n}",
    );
    write(
        &src,
        "extension/src/x.ts",
        "export const x = 1;\r\nexport const y = 2;\r\n",
    );
    write(&src, "extension/src/added.ts", "export const z = 3;");
    let (file, _) = source::write_patch(&paths).unwrap().unwrap();
    // Apply the patch to a fresh copy of what was shipped, outside any repository.
    let lab = tmp("apply-lab");
    for (rel, text) in [
        (
            "Cargo.toml",
            fs::read_to_string(pkg.join("Cargo.toml")).unwrap(),
        ),
        (
            "a/src/lib.rs",
            fs::read_to_string(pkg.join("a/src/lib.rs")).unwrap(),
        ),
        (
            "extension/src/x.ts",
            fs::read_to_string(pkg.join("extension/src/x.ts")).unwrap(),
        ),
    ] {
        write(&lab, rel, &text);
    }
    let out = Command::new("git")
        .args(["-c", "core.autocrlf=false", "apply", "--whitespace=nowarn"])
        .arg(&file)
        .current_dir(&lab)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git apply failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    for rel in [
        "a/src/lib.rs",
        "extension/src/x.ts",
        "extension/src/added.ts",
    ] {
        // Line endings are not an edit (field bug 2026-10-16, tests/regression/eol_only.rs): the shipped x.ts is LF, so the
        // CRLF the test saved it with comes back as LF.
        let eol = |p: PathBuf| fs::read_to_string(p).unwrap().replace("\r\n", "\n");
        assert_eq!(eol(lab.join(rel)), eol(src.join(rel)), "{rel}");
    }
}

#[test]
fn a_binary_change_is_listed_but_not_diffed() {
    let (_h, paths, _p) = exposed("binary");
    fs::write(paths.root.join("source/blob.bin"), [0u8, 159, 146, 150]).unwrap();
    fs::write(paths.root.join(".shipped/source/blob.bin"), [0u8, 1, 2]).unwrap();
    let p = source::patch(&paths).unwrap();
    assert_eq!(p.changes.len(), 1);
    assert_eq!(p.changes[0].change, "binary");
    assert!(
        !p.patch.contains("blob.bin"),
        "git apply rejects a binary stanza with no index line"
    );
}

#[test]
fn os_metadata_files_are_not_source() {
    let (_h, paths, _p) = exposed("osmeta");
    fs::write(paths.root.join("source/.DS_Store"), [0u8, 159, 146]).unwrap();
    fs::write(paths.root.join(".shipped/source/.DS_Store"), [0u8, 1]).unwrap();
    fs::write(paths.root.join("source/Thumbs.db"), [0u8, 7]).unwrap();
    let p = source::patch(&paths).unwrap();
    assert!(p.changes.is_empty(), "{:?}", p.changes);
}

#[test]
fn git_patch_headers_context_and_missing_final_newline() {
    assert_eq!(git_patch("f", Some("a\n"), Some("a\n")), "");
    let p = git_patch(
        "f",
        Some("1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n"),
        Some("1\n2\n3\n4\nFIVE\n6\n7\n8\n9\n10\n"),
    );
    assert!(
        p.contains("@@ -2,7 +2,7 @@\n"),
        "three lines of context each side: {p}"
    );
    // Two far-apart changes are two hunks.
    let old: String = (1..=30).map(|i| format!("{i}\n")).collect();
    let new = old
        .replace("\n2\n", "\nTWO\n")
        .replace("\n29\n", "\nTWENTY-NINE\n");
    assert_eq!(
        git_patch("f", Some(&old), Some(&new))
            .matches("\n@@ ")
            .count(),
        2
    );
    // Only the final newline differs: still a change, marked the git way.
    let p = git_patch("f", Some("a\nb"), Some("a\nb\n"));
    assert!(p.contains("-b\n\\ No newline at end of file\n+b\n"), "{p}");
}

#[test]
fn a_backup_keeps_source_edits_as_a_patch_and_skips_build_output() {
    let (_h, paths, _p) = exposed("backup");
    let src = paths.root.join("source");
    write(&src, "extension/src/x.ts", "export const x = 99;\n");
    write(&src, "extension/node_modules/dep/big.js", "huge");
    let b = folder::backup(&paths, "test").unwrap();
    assert!(
        b.dir.join(source::PATCH_FILE).is_file(),
        "the patch is next to MY-EDITS.md"
    );
    assert!(
        b.dir.join("jobs/source/extension/src/x.ts").is_file(),
        "the edited file is in the full copy"
    );
    assert!(
        !b.dir.join("jobs/source/extension/node_modules").exists(),
        "node_modules is not copied"
    );
    assert!(
        b.edited.iter().any(|e| e.starts_with("source/ (1 files)")),
        "{:?}",
        b.edited
    );
    let md = fs::read_to_string(&b.my_edits).unwrap();
    assert!(
        md.contains("## Source edits") && md.contains(source::PATCH_FILE),
        "{md}"
    );
}

#[test]
fn an_upgrade_backs_up_source_edits_then_replaces_the_source() {
    let (_h, paths, pkg) = exposed("upgrade");
    let src = paths.root.join("source");
    write(&src, "extension/src/x.ts", "export const x = 99;\n");
    // The next VSIX ships a changed file.
    write(&pkg, "a/src/lib.rs", "pub fn one() -> u32 {\n    100\n}\n");
    let report = folder::upgrade(
        &paths,
        &ExportInput {
            version: "1.1.0".into(),
            ..ExportInput::default()
        },
    )
    .unwrap()
    .unwrap();
    let backup = report.backup.unwrap();
    assert!(
        backup.dir.join(source::PATCH_FILE).is_file(),
        "edits survive in the backup"
    );
    assert_eq!(source::install(&paths, &pkg).unwrap(), 3);
    assert_eq!(
        fs::read_to_string(src.join("extension/src/x.ts")).unwrap(),
        "export const x = 1;\n",
        "the shipped source replaced the edit"
    );
    assert!(source::patch(&paths).unwrap().changes.is_empty());
}

#[test]
fn marking_a_local_build_records_the_patch_hash() {
    let (_h, paths, _p) = exposed("local");
    assert!(source::read_local_build(&paths).is_none());
    write(
        &paths.root.join("source"),
        "extension/src/x.ts",
        "export const x = 2;\n",
    );
    let lb = source::mark_local_build(&paths, "1.0.0", "1.0.0-local.1").unwrap();
    assert_eq!(lb.local_version, "1.0.0-local.1");
    assert_eq!(lb.edited_files, 1);
    assert_eq!(lb.patch_sha256, source::patch(&paths).unwrap().sha256);
    let st = source::status(&paths);
    assert_eq!(st["localBuild"]["patchSha256"], lb.patch_sha256.as_str());
    assert_eq!(st["editedFiles"], 1);
    assert_eq!(st["present"], true);
}

// ------------------------------------------------------------ the improvement patch package

use jobs_expose::patch;

#[test]
fn the_patch_package_carries_diff_base_note_results_and_a_sanitisation_pass_and_applies_cleanly() {
    let (home, paths, pkg) = exposed("ipp-a");
    write(
        &paths.root,
        "source/a/src/lib.rs",
        "pub fn one() -> u32 {\n    1\n}\n\n// see https://jira.corp.example.test/browse/ABC-123 SECRETVALUE\npub fn two() -> u32 {\n    22\n}\n",
    );
    write(
        &paths.root,
        "results/verify.txt",
        "verify: 10/10 PASS\nSECRETVALUE leaked here\n",
    );
    // The redactor stands in for jobs_incident's: it rewrites one marker.
    let mut redact = |t: &str| t.replace("SECRETVALUE", "<secret-1>");
    let r = patch::build(
        &paths,
        &patch::PatchInput {
            note: Some("Doubled two() because the SECRETVALUE rule was wrong.".into()),
            results: vec![],
        },
        &mut redact,
    )
    .unwrap()
    .expect("a package");
    assert!(r.dir.starts_with(paths.root.join("improvement-patches")));
    for f in [
        "README.md",
        "improvement.patch",
        "BASE.json",
        "WHAT-AND-WHY.md",
        "RESULTS.md",
        "SANITISATION.md",
    ] {
        assert!(r.dir.join(f).is_file(), "{f}");
    }
    let readme = fs::read_to_string(r.dir.join("README.md")).unwrap();
    assert!(readme.contains("for the maintainers and the lab"), "{readme}");
    let diff = fs::read_to_string(r.dir.join("improvement.patch")).unwrap();
    assert!(
        diff.contains("<secret-1>") && !diff.contains("SECRETVALUE"),
        "{diff}"
    );
    assert_eq!(r.redacted_lines, 1);
    assert_ne!(
        r.patch_sha256, r.diff_sha256,
        "the patch was sanitised, the raw hash is kept apart"
    );
    let base: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(r.dir.join("BASE.json")).unwrap()).unwrap();
    assert_eq!(base["baseVersion"], "1.0.0");
    assert_eq!(base["baseSourceSha256"].as_str().unwrap().len(), 64);
    assert_eq!(base["patchSha256"], r.patch_sha256.as_str());
    let note = fs::read_to_string(r.dir.join("WHAT-AND-WHY.md")).unwrap();
    assert!(
        note.contains("Doubled two()") && !note.contains("SECRETVALUE"),
        "{note}"
    );
    assert!(!r.note_was_template);
    let results = fs::read_to_string(r.dir.join("RESULTS.md")).unwrap();
    assert!(
        results.contains("10/10 PASS") && !results.contains("SECRETVALUE"),
        "{results}"
    );
    let san = fs::read_to_string(r.dir.join("SANITISATION.md")).unwrap();
    assert!(
        san.contains("a/src/lib.rs") && san.contains("1 line"),
        "{san}"
    );

    // It applies cleanly to the source it was made from.
    if Command::new("git").arg("--version").output().is_ok() {
        let base_copy = tmp("ipp-a-base");
        let shipped = paths.root.join(".shipped/source");
        for rel in ["Cargo.toml", "a/src/lib.rs", "extension/src/x.ts"] {
            write(
                &base_copy,
                rel,
                &fs::read_to_string(shipped.join(rel)).unwrap(),
            );
        }
        let out = Command::new("git")
            .args(["apply", "--check"])
            .arg(r.dir.join("improvement.patch"))
            .current_dir(&base_copy)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let _ = fs::remove_dir_all(&base_copy);
    }
    let _ = (home, pkg);
}

#[test]
fn without_a_note_the_template_is_prefilled_and_with_no_edit_there_is_no_package() {
    let (_home, paths, _pkg) = exposed("ipp-b");
    let mut keep = |t: &str| t.to_string();
    assert!(
        patch::build(&paths, &patch::PatchInput::default(), &mut keep)
            .unwrap()
            .is_none()
    );
    write(
        &paths.root,
        "source/extension/src/x.ts",
        "export const x = 2;\n",
    );
    let r = patch::build(&paths, &patch::PatchInput::default(), &mut keep)
        .unwrap()
        .unwrap();
    assert!(r.note_was_template);
    let note = fs::read_to_string(r.dir.join("WHAT-AND-WHY.md")).unwrap();
    assert!(
        note.contains("extension/src/x.ts") && note.contains("Why"),
        "{note}"
    );
    let results = fs::read_to_string(r.dir.join("RESULTS.md")).unwrap();
    assert!(results.contains("No local verify or sandbox result was included"));
}
