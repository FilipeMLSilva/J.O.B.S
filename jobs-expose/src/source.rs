//! "Expose Everything": the J.O.B.S source in the exposed folder.
//!
//! The VSIX carries the source as `source/` (staged by `scripts/stage-source.mjs`). Expose
//! writes it to `<root>/source/` for editing and keeps a pristine copy in
//! `<root>/.shipped/source/`; the difference between the two is "my source edits".
//!
//! - [`install`] replaces both copies from the packaged `source/` (after the caller's backup).
//! - [`patch`] / [`write_patch`] turn the edits into one unified patch that `git apply` and
//!   `patch -p1` accept, the hand-carried channel back to the lab.
//! - [`mark_local_build`] records that the running build was made from the edited source,
//!   with the patch's SHA-256, so every surface can say `locally built from edited source`.
//!
//! Build output (`node_modules`, `target`, `dist`, the extension's `bin`) is never part of the
//! comparison and never copied into a backup.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};

use crate::diff::git_patch;
use crate::folder::{utc_stamp, Paths};
use crate::sha::sha256_hex;

/// The folder name under the exposed root (and under `.shipped/`).
pub const SOURCE_DIR: &str = "source";
/// The patch `write_patch` leaves in the exposed root.
pub const PATCH_FILE: &str = "my-source-edits.patch";
/// Written by a Rebuild; read to mark a locally built J.O.B.S.
pub const LOCAL_BUILD_FILE: &str = "local-build.json";

const BUILD_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "out",
    "test-output",
    ".cache",
    ".git",
];

/// Build output that is not source: a directory of that name anywhere, or the extension's `bin`.
pub fn is_build_output(rel: &str) -> bool {
    rel == "extension/bin"
        || rel.starts_with("extension/bin/")
        || rel.split('/').any(|part| BUILD_DIRS.contains(&part))
}

/// Files the OS file browser drops into folders (macOS Finder, Windows Explorer): never source, never diffed.
fn is_os_metadata(rel: &str) -> bool {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    matches!(name, ".DS_Store" | "Thumbs.db" | "desktop.ini") || name.starts_with("._")
}

fn source_root(paths: &Paths) -> PathBuf {
    paths.root.join(SOURCE_DIR)
}

fn shipped_root(paths: &Paths) -> PathBuf {
    paths.root.join(".shipped").join(SOURCE_DIR)
}

/// Every file under `dir` as (relative path with `/`, absolute path), build output skipped.
fn list(dir: &Path) -> BTreeMap<String, PathBuf> {
    fn walk(base: &Path, dir: &Path, out: &mut BTreeMap<String, PathBuf>) {
        let Ok(rd) = fs::read_dir(dir) else { return };
        for entry in rd.flatten() {
            let p = entry.path();
            let rel = p
                .strip_prefix(base)
                .map(|r| r.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            if is_build_output(&rel) || is_os_metadata(&rel) {
                continue;
            }
            if p.is_dir() {
                walk(base, &p, out);
            } else if p.is_file() {
                out.insert(rel, p);
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(dir, dir, &mut out);
    out
}

fn copy_tree(from: &Path, to: &Path) -> Result<usize, String> {
    let mut n = 0;
    for (rel, src) in list(from) {
        let dst = to.join(&rel);
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
        }
        fs::copy(&src, &dst)
            .map_err(|e| format!("cannot copy {} -> {}: {e}", src.display(), dst.display()))?;
        n += 1;
    }
    Ok(n)
}

/// Replace `<root>/source` and `<root>/.shipped/source` with the packaged source in `from`.
/// The caller has already backed the folder up, so edits are safe. Returns the file count.
pub fn install(paths: &Paths, from: &Path) -> Result<usize, String> {
    if !from.is_dir() {
        return Err(format!(
            "the packaged source folder {} does not exist",
            from.display()
        ));
    }
    for dest in [source_root(paths), shipped_root(paths)] {
        if dest.exists() {
            // Build output (`target`, `node_modules`) is kept: it is not source, and keeping it lets a live
            // build after an update compile only what changed instead of everything.
            clear_keeping_build_output(&dest)
                .map_err(|e| format!("cannot replace {}: {e}", dest.display()))?;
        }
    }
    let n = copy_tree(from, &shipped_root(paths))?;
    copy_tree(from, &source_root(paths))?;
    Ok(n)
}

/// Remove everything under `dir` except the top-level `target` and `node_modules` folders.
fn clear_keeping_build_output(dir: &Path) -> std::io::Result<()> {
    for entry in fs::read_dir(dir)?.flatten() {
        let p = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if p.is_dir() {
            if name == "target" || name == "node_modules" {
                continue;
            }
            fs::remove_dir_all(&p)?;
        } else {
            fs::remove_file(&p)?;
        }
    }
    Ok(())
}

/// SHA-256 of the pristine source copy: over the sorted `path NUL file-sha256` lines of `.shipped/source`. It names
/// the exact base a patch was made against, so the lab can tell which VSIX it applies to.
pub fn base_tree_sha256(paths: &Paths) -> String {
    let mut text = String::new();
    for (rel, file) in list(&shipped_root(paths)) {
        let digest = fs::read(&file)
            .map(|b| sha256_hex(&b))
            .unwrap_or_else(|_| "unreadable".into());
        text.push_str(&format!("{rel}\0{digest}\n"));
    }
    sha256_hex(text.as_bytes())
}

/// Is there an exposed source copy (and its pristine twin) to compare?
pub fn is_installed(paths: &Paths) -> bool {
    source_root(paths).is_dir() && shipped_root(paths).is_dir()
}

#[derive(Debug, Clone, Serialize)]
pub struct SourceChange {
    pub path: String,
    /// `edited`, `added`, `deleted` or `binary` (changed, but not a text file, so not in the patch).
    pub change: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SourcePatch {
    pub patch: String,
    pub changes: Vec<SourceChange>,
    /// SHA-256 of the patch text (of the empty string when nothing was edited).
    pub sha256: String,
}

fn read_text(p: &Path) -> Option<Result<String, ()>> {
    let bytes = fs::read(p).ok()?;
    Some(String::from_utf8(bytes).map_err(|_| ()))
}

/// The edits to `<root>/source` against `<root>/.shipped/source`; `None` when nothing is exposed
/// with source (older J.O.B.S, or Expose has not run yet).
pub fn patch(paths: &Paths) -> Option<SourcePatch> {
    if !is_installed(paths) {
        return None;
    }
    let shipped = list(&shipped_root(paths));
    let current = list(&source_root(paths));
    let mut names: Vec<&String> = shipped.keys().chain(current.keys()).collect();
    names.sort();
    names.dedup();
    let (mut patch, mut changes) = (String::new(), Vec::new());
    for name in names {
        let (old, new) = (shipped.get(name), current.get(name));
        let (o, n) = (
            old.and_then(|p| read_text(p)),
            new.and_then(|p| read_text(p)),
        );
        let change = match (old, new) {
            (None, Some(_)) => "added",
            (Some(_), None) => "deleted",
            _ => "edited",
        };
        match (&o, &n) {
            (Some(Err(())), _) | (_, Some(Err(()))) => {
                let (a, b) = (
                    old.map(|p| fs::read(p).unwrap_or_default()),
                    new.map(|p| fs::read(p).unwrap_or_default()),
                );
                // Listed only: a "Binary files ... differ" stanza without an index line makes `git apply` reject the whole patch.
                if a != b {
                    changes.push(SourceChange {
                        path: name.clone(),
                        change: "binary".into(),
                    });
                }
            }
            _ => {
                let old_text = o.and_then(Result::ok);
                let new_text = n.and_then(Result::ok);
                let p = git_patch(name, old_text.as_deref(), new_text.as_deref());
                if !p.is_empty() {
                    patch.push_str(&p);
                    changes.push(SourceChange {
                        path: name.clone(),
                        change: change.into(),
                    });
                }
            }
        }
    }
    let sha256 = sha256_hex(patch.as_bytes());
    Some(SourcePatch {
        patch,
        changes,
        sha256,
    })
}

/// Write [`PATCH_FILE`] into the exposed root and return it; `Ok(None)` when no source is
/// exposed or nothing was edited (no file is written).
pub fn write_patch(paths: &Paths) -> Result<Option<(PathBuf, SourcePatch)>, String> {
    let Some(p) = patch(paths) else {
        return Ok(None);
    };
    if p.changes.is_empty() {
        return Ok(None);
    }
    let file = paths.root.join(PATCH_FILE);
    fs::write(&file, &p.patch).map_err(|e| format!("cannot write {}: {e}", file.display()))?;
    Ok(Some((file, p)))
}

/// For a backup: when the source was edited, put the patch into `backup_dir` and return the
/// number of changed files (so MY-EDITS.md can point at it).
pub fn backup_patch(paths: &Paths, backup_dir: &Path) -> Result<usize, String> {
    let Some(p) = patch(paths) else {
        return Ok(0);
    };
    if p.changes.is_empty() {
        return Ok(0);
    }
    let file = backup_dir.join(PATCH_FILE);
    fs::write(&file, &p.patch).map_err(|e| format!("cannot write {}: {e}", file.display()))?;
    Ok(p.changes.len())
}

/// A backup copies the folder as it is, minus the source's build output.
pub fn skip_in_backup(rel_from_root: &Path) -> bool {
    let rel = rel_from_root.to_string_lossy().replace('\\', "/");
    rel.strip_prefix("source/")
        .or_else(|| rel.strip_prefix(".shipped/source/"))
        .is_some_and(is_build_output)
}

#[derive(Debug, Clone, Serialize)]
pub struct LocalBuild {
    #[serde(rename = "shippedVersion")]
    pub shipped_version: String,
    #[serde(rename = "localVersion")]
    pub local_version: String,
    #[serde(rename = "patchSha256")]
    pub patch_sha256: String,
    #[serde(rename = "editedFiles")]
    pub edited_files: usize,
    #[serde(rename = "builtAt")]
    pub built_at: String,
}

/// Record that a Rebuild produced `local_version` from the source as it is now.
pub fn mark_local_build(
    paths: &Paths,
    shipped_version: &str,
    local_version: &str,
) -> Result<LocalBuild, String> {
    let p = patch(paths)
        .ok_or("no exposed source to build from (Expose Mechanism has not written it)")?;
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let lb = LocalBuild {
        shipped_version: shipped_version.to_string(),
        local_version: local_version.to_string(),
        patch_sha256: p.sha256,
        edited_files: p.changes.len(),
        built_at: utc_stamp(secs),
    };
    let text = serde_json::to_string_pretty(&lb).map_err(|e| e.to_string())? + "\n";
    let file = paths.root.join(LOCAL_BUILD_FILE);
    fs::write(&file, text).map_err(|e| format!("cannot write {}: {e}", file.display()))?;
    Ok(lb)
}

pub fn read_local_build(paths: &Paths) -> Option<Value> {
    let v: Value =
        serde_json::from_str(&fs::read_to_string(paths.root.join(LOCAL_BUILD_FILE)).ok()?).ok()?;
    v.get("localVersion")?;
    Some(v)
}

/// For `expose/status`: whether source is exposed, how many files differ, and the local build.
pub fn status(paths: &Paths) -> Value {
    let p = patch(paths);
    json!({
        "present": p.is_some(),
        "editedFiles": p.as_ref().map(|p| p.changes.len()).unwrap_or(0),
        "patchSha256": p.as_ref().map(|p| p.sha256.clone()),
        "localBuild": read_local_build(paths),
    })
}
