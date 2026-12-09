//! Small shared filesystem helpers for the two lint scans: walking a
//! directory tree while skipping build/dependency output, and turning an
//! absolute path into one relative to the workspace root for readable
//! reports.

use std::fs;
use std::path::{Path, PathBuf};

/// Directories that are never source we care about, for either scan: build
/// artifacts, installed packages, and `guard-fixtures/` — the M2
/// planted-violation fixtures are deliberately bad and are scanned directly
/// by their own test (`jobs-lint/tests/planted_violations.rs`), never
/// picked up incidentally by a scan of the real tree.
///
/// `dist/` (A4 packaging output — a built .vsix and its checksum)
/// deliberately stays OFF this list, even though a stale .vsix left there
/// can fail `cargo test`/`./jobs verify`. Adding it was tried and reverted:
/// `package_scan::find_vsix_files` reuses this same SKIP_DIRS-respecting
/// walk to find a .vsix to scan, so excluding `dist/` here doesn't just
/// silence a stale-artifact failure — it makes the packaging script's own
/// explicit lint run silently scan nothing at all, turning a real
/// packaging-safety check into a vacuous "0 violations" PASS regardless of
/// what the .vsix actually contains. Real fix instead: don't leave a
/// `.vsix` sitting in `dist/` between packaging runs — `scripts/
/// package.mjs` and anyone running `cargo test`/`./jobs verify` after
/// packaging should clean `dist/` first.
const SKIP_DIRS: &[&str] = &["target", "node_modules", ".git", "guard-fixtures"];

/// Recursively collect every file under `dir` (inclusive) for which
/// `matches` returns true. Missing or unreadable directories yield no files
/// rather than erroring — a lint that can't find a tree to scan should fail
/// loudly at its call site, not panic here.
pub(crate) fn collect_files(dir: &Path, matches: &dyn Fn(&Path) -> bool, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if SKIP_DIRS.contains(&name) {
                continue;
            }
            collect_files(&path, matches, out);
        } else if matches(&path) {
            out.push(path);
        }
    }
}

/// `path` relative to `root` where possible, falling back to `path` itself
/// (e.g. it isn't actually under `root`) so a report never loses information.
pub(crate) fn relativize(root: &Path, path: &Path) -> PathBuf {
    path.strip_prefix(root)
        .map(Path::to_path_buf)
        .unwrap_or_else(|_| path.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    include!("../tests/support/scratch.rs");

    #[test]
    fn skips_target_and_node_modules() {
        let dir = scratch_register(
            std::env::temp_dir().join(format!("jobs-lint-fs-walk-test-{}", std::process::id())),
        );
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::create_dir_all(dir.join("target")).unwrap();
        fs::create_dir_all(dir.join("node_modules")).unwrap();
        fs::write(dir.join("src/lib.rs"), "fn main() {}").unwrap();
        fs::write(dir.join("target/lib.rs"), "fn main() {}").unwrap();
        fs::write(dir.join("node_modules/lib.rs"), "fn main() {}").unwrap();

        let mut found = Vec::new();
        collect_files(
            &dir,
            &|p| p.extension().and_then(|e| e.to_str()) == Some("rs"),
            &mut found,
        );

        fs::remove_dir_all(&dir).unwrap();

        assert_eq!(found.len(), 1);
        assert!(found[0].ends_with("src/lib.rs") || found[0].ends_with("src\\lib.rs"));
    }

    #[test]
    fn relativize_strips_the_root_prefix() {
        let root = Path::new("/a/b");
        let path = Path::new("/a/b/c/d.rs");
        assert_eq!(relativize(root, path), Path::new("c/d.rs"));
    }

    #[test]
    fn relativize_falls_back_when_not_under_root() {
        let root = Path::new("/a/b");
        let path = Path::new("/x/y.rs");
        assert_eq!(relativize(root, path), Path::new("/x/y.rs"));
    }
}
