//! Field bug 2026-10-16 (the first Diff my source edits at work): the shipped source is CRLF, the edited copy was saved
//! with LF, and `package.json` and `inbox/panel.ts` came out as WHOLE-FILE rewrites, so the sanitiser redacted 276 "added"
//! lines. A line-ending change alone is no edit; a real edit is a one-line hunk whose added line keeps the file's endings.

use std::fs;
use std::path::{Path, PathBuf};

use jobs_expose::diff::git_patch;
use jobs_expose::folder::{self, ExportInput, Paths};
use jobs_expose::source;

include!("../support/scratch.rs");

fn tmp(name: &str) -> PathBuf {
    let d = scratch_register(
        std::env::temp_dir().join(format!("jobs-eol-only-{}-{name}", std::process::id())),
    );
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
}

fn write(root: &Path, rel: &str, text: &str) {
    let p = root.join(rel);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, text).unwrap();
}

fn body(n: usize) -> Vec<String> {
    (1..=n).map(|i| format!("line {i}")).collect()
}

fn crlf(lines: &[String]) -> String {
    lines.iter().map(|l| format!("{l}\r\n")).collect()
}

fn lf(lines: &[String]) -> String {
    lines.iter().map(|l| format!("{l}\n")).collect()
}

fn count(patch: &str, tag: char) -> usize {
    patch
        .lines()
        .filter(|l| l.starts_with(tag) && !l.starts_with("+++") && !l.starts_with("---"))
        .count()
}

#[test]
fn only_line_endings_changed_is_an_empty_diff_both_ways() {
    let lines = body(40);
    assert_eq!(
        git_patch("a.ts", Some(&crlf(&lines)), Some(&lf(&lines))),
        ""
    );
    assert_eq!(
        git_patch("a.ts", Some(&lf(&lines)), Some(&crlf(&lines))),
        ""
    );
}

#[test]
fn one_changed_line_among_crlf_lines_is_a_one_line_hunk_with_crlf_kept() {
    let old = body(40);
    let mut new = old.clone();
    new[19] = "line 20 changed".into();
    // The editor saved the whole file with LF.
    let p = git_patch("a.ts", Some(&crlf(&old)), Some(&lf(&new)));
    assert_eq!(count(&p, '-'), 1, "{p}");
    assert_eq!(count(&p, '+'), 1, "{p}");
    assert!(p.contains("-line 20\r\n"), "{p:?}");
    assert!(
        p.contains("+line 20 changed\r\n"),
        "the added line takes the file's endings: {p:?}"
    );
    assert_eq!(p.matches("@@ -").count(), 1);
    // The same edit saved with CRLF gives the same patch.
    assert_eq!(p, git_patch("a.ts", Some(&crlf(&old)), Some(&crlf(&new))));
}

#[test]
fn one_changed_line_among_lf_lines_is_not_turned_into_crlf() {
    let old = body(30);
    let mut new = old.clone();
    new[4] = "line 5 changed".into();
    let p = git_patch("a.ts", Some(&lf(&old)), Some(&crlf(&new)));
    assert_eq!((count(&p, '-'), count(&p, '+')), (1, 1), "{p}");
    assert!(!p.contains('\r'), "{p:?}");
}

#[test]
fn a_new_file_keeps_its_own_endings() {
    let p = git_patch("n.ts", None, Some("a\r\nb\r\n"));
    assert!(p.contains("+a\r\n") && p.contains("+b\r\n"), "{p:?}");
}

#[test]
fn the_package_diff_of_an_eol_only_file_is_not_a_change() {
    let home = tmp("home");
    let pkg = tmp("pkg");
    let lines = body(60);
    write(&pkg, "Cargo.toml", "[workspace]\n");
    write(&pkg, "extension/package.json", &crlf(&lines));
    write(&pkg, "extension/src/real.ts", &crlf(&lines));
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
    let src = paths.root.clone();
    let mut edited = lines.clone();
    edited[9] = "line 10 changed".into();
    write(&src, "source/extension/package.json", &lf(&lines));
    write(&src, "source/extension/src/real.ts", &lf(&edited));
    let p = source::patch(&paths).unwrap();
    let names: Vec<_> = p.changes.iter().map(|c| c.path.as_str()).collect();
    assert_eq!(names, vec!["extension/src/real.ts"], "{}", p.patch);
    assert_eq!((count(&p.patch, '-'), count(&p.patch, '+')), (1, 1));
}
