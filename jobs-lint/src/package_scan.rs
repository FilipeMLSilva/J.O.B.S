//! Packaged-output scan: once the extension is built, nothing shipped in it
//! may identify this lab machine or look like a live credential. Runs over
//! `extension/dist/` today, and any `.vsix` found anywhere in the workspace
//! once packaging produces one.
//!
//! The lab-path list lives here, in jobs-lint — deliberately never in
//! jobs-guard, which `jobs-core` statically links. Putting it here is the
//! entire point of the crate split; see this crate's `lib.rs` doc for why.
//! The secret-shape rules, by contrast, come from `jobs_guard::secrets`:
//! reused rather than duplicated, so this scan and the future B1 runtime
//! scan never drift onto two different definitions of "looks like a
//! secret".

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use jobs_guard::secrets::find_probable_secrets;

use crate::fs_walk::collect_files;
use crate::text_scan::line_of;
use crate::Violation;

const CHECK_NAME: &str = "package-scan";

/// Substrings that identify this lab machine or its layout, and must never
/// ship inside a packaged build.
const BANNED_LAB_PATHS: &[&str] = &[
    r"C:\Example Lab",
    "C:/Example Lab",
    "Example Lab",
    "Example User",
];

/// The lab's Claude Code folder. Matched as a real path SEGMENT only (see [`has_claude_dir`]), never as a substring,
/// so a model id such as `claude-sonnet` that happens to sit next to a `.` in a binary's string table is not a hit.
const CLAUDE_DIR: &str = ".claude";

/// Run the packaged-output scan against a workspace rooted at `root`: its
/// built `extension/dist/`, plus every `.vsix` file found anywhere under
/// `root` (excluding `target`/`node_modules`).
pub fn scan_packaged_output(root: &Path) -> Vec<Violation> {
    let mut violations = Vec::new();

    let dist = root.join("extension").join("dist");
    if dist.is_dir() {
        violations.extend(scan_directory(&dist));
    }

    for vsix in find_vsix_files(root) {
        violations.extend(scan_vsix(&vsix));
    }

    violations
}

fn find_vsix_files(root: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    collect_files(
        root,
        &|p| p.extension().and_then(|e| e.to_str()) == Some("vsix"),
        &mut files,
    );
    files.sort();
    files
}

/// Read every file under `dir` as text (lossily — a packaged bundle is
/// overwhelmingly text) and scan it for lab paths and probable secrets.
pub fn scan_directory(dir: &Path) -> Vec<Violation> {
    let mut files = Vec::new();
    collect_files(dir, &|p| p.is_file(), &mut files);
    files.sort();

    let mut violations = Vec::new();
    for file in files {
        if let Ok(bytes) = fs::read(&file) {
            let text = String::from_utf8_lossy(&bytes);
            violations.extend(scan_text(&file, &text));
        }
    }
    violations
}

/// Open `vsix_path` as a zip archive and scan every entry's contents. A file
/// that isn't a valid zip (or can't be opened) yields no violations rather
/// than erroring — packaging is what guarantees a real one exists.
pub fn scan_vsix(vsix_path: &Path) -> Vec<Violation> {
    let mut violations = Vec::new();

    let Ok(file) = fs::File::open(vsix_path) else {
        return violations;
    };
    let Ok(mut archive) = zip::ZipArchive::new(file) else {
        return violations;
    };

    for i in 0..archive.len() {
        let Ok(mut entry) = archive.by_index(i) else {
            continue;
        };
        if entry.is_dir() {
            continue;
        }
        let entry_label = PathBuf::from(format!("{}!{}", vsix_path.display(), entry.name()));

        let mut buf = Vec::new();
        if entry.read_to_end(&mut buf).is_err() {
            continue;
        }
        let text = String::from_utf8_lossy(&buf);
        violations.extend(scan_text(&entry_label, &text));
    }

    violations
}

/// Scan the contents of one file (or one archive entry) for banned lab
/// paths and probable secrets. `file_label` is only used to stamp the
/// resulting `Violation`s.
///
/// Lab paths are matched per line (cheap, and every real hit so far has
/// been single-line). Secrets are matched over the whole text at once, not
/// line-by-line, so a PEM block spanning several lines is still found as
/// one match — `line_of` then turns its byte offset back into a line
/// number for the report.
pub fn scan_text(file_label: &Path, text: &str) -> Vec<Violation> {
    let mut violations = Vec::new();

    // One finding per distinct needle and line. 2026-10-23: the source copy's pack-time rewrite turns several lab paths into the same
    // placeholder (`<lab>`), and a duplicate entry must not report one line several times.
    let mut needles: Vec<&str> = Vec::new();
    for n in BANNED_LAB_PATHS {
        if !needles.contains(n) {
            needles.push(n);
        }
    }
    for (idx, line) in text.lines().enumerate() {
        for needle in &needles {
            if line.contains(needle) {
                violations.push(Violation {
                    file: file_label.to_path_buf(),
                    line: idx + 1,
                    check: CHECK_NAME,
                    detail: format!("contains lab path '{needle}'"),
                });
            }
        }
    }

    for (idx, line) in text.lines().enumerate() {
        if has_claude_dir(line) {
            violations.push(Violation {
                file: file_label.to_path_buf(),
                line: idx + 1,
                check: CHECK_NAME,
                detail: format!("contains lab path '{CLAUDE_DIR}'"),
            });
        }
    }

    for secret in find_probable_secrets(text) {
        violations.push(Violation {
            file: file_label.to_path_buf(),
            line: line_of(text, secret.start),
            check: CHECK_NAME,
            detail: format!("contains probable secret ({})", secret.label),
        });
    }

    violations
}

/// True when `line` holds `.claude` as a whole path segment: not glued to a word before the dot
/// (`foo.claude`), and not continued by a name character after it (`.claude-haiku`, `.claudex`).
/// `.claude/`, `.claude\`, `~/.claude`, `".claude"` and a trailing `.claude` all count.
pub fn has_claude_dir(line: &str) -> bool {
    let mut from = 0;
    while let Some(at) = line[from..].find(CLAUDE_DIR) {
        let start = from + at;
        let end = start + CLAUDE_DIR.len();
        let before_ok = line[..start]
            .chars()
            .next_back()
            .is_none_or(|c| !(c.is_alphanumeric() || c == '_' || c == '-' || c == '.'));
        let after_ok = line[end..]
            .chars()
            .next()
            .is_none_or(|c| !(c.is_alphanumeric() || c == '_' || c == '-' || c == '.'));
        if before_ok && after_ok {
            return true;
        }
        from = end;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn label() -> &'static Path {
        Path::new("extension.js")
    }

    #[test]
    fn flags_a_lab_path() {
        let violations = scan_text(label(), "var hint = \"built under Example Lab\";");
        assert!(violations.iter().any(|v| v.detail.contains("lab path")));
    }

    #[test]
    fn flags_the_authors_name() {
        let violations = scan_text(label(), "// packaged by Example User");
        assert!(violations.iter().any(|v| v.detail.contains("Example User")));
    }

    #[test]
    fn flags_a_full_shape_probable_secret() {
        let token = format!("ghp_{}", "d".repeat(36));
        let violations = scan_text(label(), &format!("var t = \"{token}\";"));
        assert!(violations.iter().any(|v| v.detail.contains("secret")));
    }

    #[test]
    fn a_bare_secret_prefix_alone_is_not_flagged() {
        // A short prefix with nothing after it must never trip the scan —
        // otherwise jobs-guard's own pattern table would fail this scan the
        // moment it's compiled into anything this scan looks at.
        let violations = scan_text(label(), "var marker = \"ghp_\";");
        assert!(violations.is_empty());
    }

    #[test]
    fn flags_a_secret_split_across_a_multiline_bundle() {
        let text = "line one\n-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJB\n-----END RSA PRIVATE KEY-----\nline five";
        let violations = scan_text(label(), text);
        assert!(violations
            .iter()
            .any(|v| v.detail.contains("secret") && v.line == 2));
    }

    #[test]
    fn clean_output_has_no_violations() {
        let violations = scan_text(
            label(),
            "var VERSION = \"0.1.0\";\nexports.activate = activate;",
        );
        assert!(violations.is_empty());
    }

    #[test]
    fn reports_the_right_line_number() {
        let text = "line one\nline two has Example Lab in it\nline three";
        let violations = scan_text(label(), text);
        assert_eq!(violations.len(), 1);
        assert_eq!(violations[0].line, 2);
    }
}
