//! Stage K, "the blanket": what Expose turns Adaptive into, the **Hardline Mechanism**.
//!
//! Before Expose, J.O.B.S only suppresses the user's `~/.copilot` mechanism through VS Code's own switches and
//! moves nothing. Expose makes J.O.B.S the mechanism, so here the files really move:
//!
//! - **state** stays (sign-in, sessions, history, memory, logs, caches: an explicit allow-list);
//! - **J.O.B.S's own** things stay (its folders, its Dev and PO agents, its hooks file, mirrors it wrote);
//! - **integrated** agents (the ones the person mapped in the per-repo dropdown) are adopted: the original goes to
//!   the backup, a copy goes into J.O.B.S's agent folder in the exposed tree (so the Diff sees them as new files),
//!   and a marked mirror keeps them visible in Copilot's agent menu;
//! - everything else (**alien** mechanism: other agents, skills, prompts, instructions, hooks, MCP config, plugins;
//!   and **unknown** files, listed separately) is moved to `~/.copilot-backups/<UTC>-pre-expose/` with a manifest.
//!
//! Nothing is ever deleted. [`restore`] is the exact inverse, driven by the manifest; anything that cannot go back
//! (the place is taken, a mirror was edited) is reported as a conflict and left where it is.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::folder::utc_stamp;
use crate::sha::sha256_hex;

/// Top-level names under `~/.copilot` that are Copilot's state, not mechanism. Exact names only.
pub const STATE_ALLOW: &[&str] = &[
    "config.json",
    "settings.json",
    "permissions-config.json",
    "command-history-state.json",
    "session-state",
    "session-store.db",
    "session-store.db-wal",
    "session-store.db-shm",
    "history",
    "logs",
    "ide",
    "cache",
    "memory",
    "pkg",
];

/// Folders J.O.B.S owns under `~/.copilot`. Exact names only: `jobs-notes` or `jobs.bak` are not these.
pub const JOBS_DIRS: &[&str] = &["jobs", "jobs-live", "jobs-build", "jobs-backups"];

/// The two agents J.O.B.S installs by exact name.
pub const JOBS_AGENTS: &[&str] = &["jobs-dev.agent.md", "jobs-po.agent.md"];

/// The J.O.B.S hooks file, by exact name.
pub const JOBS_HOOKS: &[&str] = &["jobs.json"];

/// Folders whose children are listed one by one.
const EXPANDED: &[(&str, &str)] = &[
    ("agents", "agent"),
    ("hooks", "hook"),
    ("skills", "skill"),
    ("prompts", "prompt"),
    ("instructions", "instruction"),
    ("chatmodes", "agent"),
];

/// Mechanism files and folders at the top level that are not expanded.
const MECHANISM: &[(&str, &str)] = &[
    ("copilot-instructions.md", "instruction"),
    ("mcp-config.json", "mcp"),
    ("mcp.json", "mcp"),
    ("plugins", "plugin"),
    ("installed-plugins", "plugin"),
];

/// Written at the end of a mirror J.O.B.S makes of an adopted agent, so a mirror can never be mistaken for a user file.
pub const MIRROR_MARK: &str = "<!-- jobs:mirror -->";
/// Prefix of a mirror's file name in `~/.copilot/agents`.
pub const MIRROR_PREFIX: &str = "jobs-user-";
const BLOCK_START: &str = "<!-- jobs:start";
const BLOCK_END: &str = "<!-- jobs:end -->";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    State,
    Jobs,
    Integrated,
    Alien,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entry {
    /// Relative to the Copilot folder, with `/`.
    pub rel: String,
    pub kind: Kind,
    /// `agent`, `skill`, `prompt`, `instruction`, `hook`, `mcp`, `plugin`, `state`, `jobs` or `other`.
    pub what: String,
    /// `true` for a copilot-instructions.md that holds a J.O.B.S block: the block stays, the rest moves.
    #[serde(default)]
    pub mixed: bool,
}

fn entry(rel: impl Into<String>, kind: Kind, what: &str) -> Entry {
    Entry {
        rel: rel.into(),
        kind,
        what: what.into(),
        mixed: false,
    }
}

/// The name an agent file is known by: the file name without `.agent.md` (or `.md`).
pub fn agent_stem(file: &str) -> &str {
    file.strip_suffix(".agent.md")
        .or_else(|| file.strip_suffix(".md"))
        .unwrap_or(file)
}

fn is_mirror(path: &Path, name: &str) -> bool {
    name.starts_with(MIRROR_PREFIX)
        && name.ends_with(".agent.md")
        && fs::read_to_string(path)
            .map(|t| t.contains(MIRROR_MARK))
            .unwrap_or(false)
}

fn classify_child(
    dir_name: &str,
    what: &str,
    name: &str,
    path: &Path,
    integrated: &[String],
) -> Entry {
    let rel = format!("{dir_name}/{name}");
    match dir_name {
        "agents" => {
            if JOBS_AGENTS.contains(&name) || is_mirror(path, name) {
                return entry(rel, Kind::Jobs, "jobs");
            }
            let is_agent_file = name.ends_with(".agent.md") || name.ends_with(".md");
            if is_agent_file && integrated.iter().any(|i| i == agent_stem(name)) {
                return entry(rel, Kind::Integrated, what);
            }
            if is_agent_file {
                return entry(rel, Kind::Alien, what);
            }
            entry(rel, Kind::Unknown, "other")
        }
        "hooks" => {
            if JOBS_HOOKS.contains(&name) {
                entry(rel, Kind::Jobs, "jobs")
            } else {
                entry(rel, Kind::Alien, what)
            }
        }
        _ => entry(rel, Kind::Alien, what),
    }
}

fn has_jobs_block(text: &str) -> bool {
    text.contains(BLOCK_START) && text.contains(BLOCK_END)
}

/// Classify everything directly under `copilot` (and the children of the mechanism folders). `integrated` are the
/// agent names the person mapped. Sorted by path, so the same tree always gives the same list.
pub fn classify_tree(copilot: &Path, integrated: &[String]) -> Vec<Entry> {
    let mut out = Vec::new();
    let Ok(rd) = fs::read_dir(copilot) else {
        return out;
    };
    let mut names: Vec<(String, bool)> = rd
        .flatten()
        .map(|e| {
            (
                e.file_name().to_string_lossy().to_string(),
                e.path().is_dir(),
            )
        })
        .collect();
    names.sort();
    for (name, is_dir) in names {
        let path = copilot.join(&name);
        if STATE_ALLOW.contains(&name.as_str()) {
            out.push(entry(&name, Kind::State, "state"));
        } else if JOBS_DIRS.contains(&name.as_str()) && is_dir {
            out.push(entry(&name, Kind::Jobs, "jobs"));
        } else if let Some((_, what)) = EXPANDED.iter().find(|(d, _)| *d == name) {
            if !is_dir {
                out.push(entry(&name, Kind::Unknown, "other"));
                continue;
            }
            let mut kids: Vec<String> = fs::read_dir(&path)
                .map(|rd| {
                    rd.flatten()
                        .map(|e| e.file_name().to_string_lossy().to_string())
                        .collect()
                })
                .unwrap_or_default();
            kids.sort();
            for k in kids {
                out.push(classify_child(&name, what, &k, &path.join(&k), integrated));
            }
        } else if let Some((_, what)) = MECHANISM.iter().find(|(d, _)| *d == name) {
            let mut e = entry(&name, Kind::Alien, what);
            if name == "copilot-instructions.md"
                && fs::read_to_string(&path).is_ok_and(|t| has_jobs_block(&t))
            {
                e.mixed = true;
            }
            out.push(e);
        } else {
            out.push(entry(&name, Kind::Unknown, "other"));
        }
    }
    out
}

/// The J.O.B.S block of an instructions file, with a trailing newline, if it has one.
pub fn jobs_block(text: &str) -> Option<String> {
    let start = text.find(BLOCK_START)?;
    let end_rel = text[start..].find(BLOCK_END)?;
    let end = start + end_rel + BLOCK_END.len();
    Some(format!("{}\n", &text[start..end]))
}

// ---------------------------------------------------------------- file helpers

fn sha_path(p: &Path) -> String {
    if p.is_dir() {
        let mut names: Vec<_> = fs::read_dir(p)
            .map(|rd| rd.flatten().map(|e| e.file_name()).collect())
            .unwrap_or_default();
        names.sort();
        let mut text = String::new();
        for n in names {
            text.push_str(&format!(
                "{}\0{}\n",
                n.to_string_lossy(),
                sha_path(&p.join(&n))
            ));
        }
        sha256_hex(text.as_bytes())
    } else {
        sha256_hex(&fs::read(p).unwrap_or_default())
    }
}

fn copy_all(from: &Path, to: &Path) -> Result<(), String> {
    if from.is_dir() {
        fs::create_dir_all(to).map_err(|e| format!("cannot create {}: {e}", to.display()))?;
        for e in fs::read_dir(from).map_err(|e| e.to_string())?.flatten() {
            copy_all(&e.path(), &to.join(e.file_name()))?;
        }
        Ok(())
    } else {
        if let Some(parent) = to.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::copy(from, to)
            .map(|_| ())
            .map_err(|e| format!("cannot copy {} -> {}: {e}", from.display(), to.display()))
    }
}

fn remove_all(p: &Path) -> Result<(), String> {
    let r = if p.is_dir() {
        fs::remove_dir_all(p)
    } else {
        fs::remove_file(p)
    };
    r.map_err(|e| format!("cannot remove {}: {e}", p.display()))
}

/// Move a file or folder. A rename when it can be; otherwise copy, check the copy, then remove the original.
fn move_path(from: &Path, to: &Path) -> Result<(), String> {
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    if fs::rename(from, to).is_ok() {
        return Ok(());
    }
    copy_all(from, to)?;
    if sha_path(from) != sha_path(to) {
        let _ = remove_all(to);
        return Err(format!("the copy of {} did not match", from.display()));
    }
    remove_all(from)
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ------------------------------------------------------------------------ plan

/// What the warning modal shows: what moves, what is adopted, what stays, and the unknown items separately.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Plan {
    pub moves: Vec<Entry>,
    pub adopt: Vec<Entry>,
    pub unknown: Vec<Entry>,
    pub stay_state: Vec<Entry>,
    pub stay_jobs: Vec<Entry>,
}

pub fn plan(copilot: &Path, integrated: &[String]) -> Plan {
    let mut p = Plan::default();
    for e in classify_tree(copilot, integrated) {
        match e.kind {
            Kind::State => p.stay_state.push(e),
            Kind::Jobs => p.stay_jobs.push(e),
            Kind::Integrated => p.adopt.push(e),
            Kind::Alien => p.moves.push(e),
            Kind::Unknown => p.unknown.push(e),
        }
    }
    p
}

// ----------------------------------------------------------------------- apply

#[derive(Debug, Clone)]
pub struct ApplyInput {
    /// SHA-256 of every text J.O.B.S has ever installed as `jobs-dev.agent.md` / `jobs-po.agent.md` (see
    /// `folder::installed_agent_shas`). A copy with one of these hashes is J.O.B.S's own and is recorded in the manifest
    /// to be retired on restore; a file with any other content under those names is the person's and is never touched.
    pub jobs_agent_shas: Vec<String>,
    pub copilot: PathBuf,
    /// `~/.copilot-backups`
    pub backups: PathBuf,
    /// J.O.B.S's agent folder in the exposed tree.
    pub adopted_dir: PathBuf,
    pub integrated: Vec<String>,
    pub version: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Applied {
    pub backup_dir: PathBuf,
    pub moved: Vec<String>,
    pub adopted: Vec<Adopted>,
    pub unknown_moved: Vec<String>,
    pub stayed: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Adopted {
    /// The agent's name, the file stem.
    pub name: String,
    /// Where it was, relative to the Copilot folder.
    pub from: String,
    /// The file in J.O.B.S's agent folder.
    pub to: PathBuf,
    /// The mirror in `~/.copilot/agents` that keeps it in Copilot's menu.
    pub mirror: String,
    pub sha256: String,
}

/// An undo step, kept so a failure half way puts everything back.
enum Undo {
    Moved { from: PathBuf, to: PathBuf },
    Written(PathBuf),
    Rewrote { path: PathBuf, original: Vec<u8> },
}

fn rollback(steps: Vec<Undo>) {
    for s in steps.into_iter().rev() {
        match s {
            Undo::Moved { from, to } => {
                let _ = move_path(&to, &from);
            }
            Undo::Written(p) => {
                let _ = fs::remove_file(p);
            }
            Undo::Rewrote { path, original } => {
                let _ = fs::write(path, original);
            }
        }
    }
}

fn mirror_text(original: &str) -> String {
    let mut s = original.trim_end_matches('\n').to_string();
    s.push('\n');
    s.push_str(MIRROR_MARK);
    s.push('\n');
    s
}

/// The adopted-file name: the agent's own, unless J.O.B.S's folder already holds that name.
fn adopted_file(dir: &Path, name: &str) -> String {
    let plain = format!("{name}.agent.md");
    if !dir.join(&plain).exists() {
        return plain;
    }
    let mut n = 1;
    loop {
        let alt = if n == 1 {
            format!("{name}-user.agent.md")
        } else {
            format!("{name}-user-{n}.agent.md")
        };
        if !dir.join(&alt).exists() {
            return alt;
        }
        n += 1;
    }
}

/// Do the move. Every change is undone if one fails. Returns the backup folder, which holds `manifest.json`.
pub fn apply(input: &ApplyInput) -> Result<Applied, String> {
    let entries = classify_tree(&input.copilot, &input.integrated);
    let stamp = utc_stamp(now_secs());
    fs::create_dir_all(&input.backups)
        .map_err(|e| format!("cannot create {}: {e}", input.backups.display()))?;
    let mut dir = input.backups.join(format!("{stamp}-pre-expose"));
    let mut n = 1;
    while dir.exists() {
        n += 1;
        dir = input.backups.join(format!("{stamp}-{n}-pre-expose"));
    }
    let moved_root = dir.join("moved");
    fs::create_dir_all(&moved_root).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;

    let mut undo: Vec<Undo> = Vec::new();
    let mut manifest_moved = Vec::new();
    let mut moved_names = Vec::new();
    let mut unknown_names = Vec::new();
    let mut adopted: Vec<Adopted> = Vec::new();
    let mut stayed = 0usize;
    let mut stayed_list = Vec::new();
    let mut result: Result<(), String> = Ok(());

    for e in &entries {
        let src = input.copilot.join(&e.rel);
        let dst = moved_root.join(&e.rel);
        match e.kind {
            Kind::State | Kind::Jobs => {
                stayed += 1;
                stayed_list.push(json!({"rel": e.rel, "kind": e.kind}));
            }
            Kind::Alien | Kind::Unknown if e.mixed => {
                let r = (|| -> Result<(), String> {
                    let original = fs::read(&src).map_err(|e| e.to_string())?;
                    let text = String::from_utf8_lossy(&original).to_string();
                    let kept = jobs_block(&text).unwrap_or_default();
                    copy_all(&src, &dst)?;
                    fs::write(&src, &kept).map_err(|e| e.to_string())?;
                    undo.push(Undo::Rewrote {
                        path: src.clone(),
                        original,
                    });
                    manifest_moved.push(json!({
                        "rel": e.rel, "kind": e.kind, "what": e.what, "mode": "rewritten",
                        "sha256": sha256_hex(text.as_bytes()),
                        "keptSha256": sha256_hex(kept.as_bytes()),
                    }));
                    moved_names.push(e.rel.clone());
                    Ok(())
                })();
                if let Err(err) = r {
                    result = Err(err);
                    break;
                }
            }
            Kind::Alien | Kind::Unknown => {
                let sha = sha_path(&src);
                match move_path(&src, &dst) {
                    Ok(()) => {
                        undo.push(Undo::Moved { from: src, to: dst });
                        manifest_moved.push(json!({
                            "rel": e.rel, "kind": e.kind, "what": e.what, "mode": "moved", "sha256": sha,
                        }));
                        if e.kind == Kind::Unknown {
                            unknown_names.push(e.rel.clone());
                        } else {
                            moved_names.push(e.rel.clone());
                        }
                    }
                    Err(err) => {
                        result = Err(err);
                        break;
                    }
                }
            }
            Kind::Integrated => {
                let file = e.rel.rsplit('/').next().unwrap_or(&e.rel).to_string();
                let name = agent_stem(&file).to_string();
                let sha = sha_path(&src);
                let step = (|| -> Result<Adopted, String> {
                    let text = fs::read_to_string(&src)
                        .map_err(|e| format!("cannot read {}: {e}", src.display()))?;
                    move_path(&src, &dst)?;
                    undo.push(Undo::Moved {
                        from: src.clone(),
                        to: dst.clone(),
                    });
                    fs::create_dir_all(&input.adopted_dir).map_err(|e| e.to_string())?;
                    let to = input
                        .adopted_dir
                        .join(adopted_file(&input.adopted_dir, &name));
                    fs::write(&to, &text).map_err(|e| e.to_string())?;
                    undo.push(Undo::Written(to.clone()));
                    let mirror = format!("agents/{MIRROR_PREFIX}{name}.agent.md");
                    let mpath = input.copilot.join(&mirror);
                    fs::write(&mpath, mirror_text(&text)).map_err(|e| e.to_string())?;
                    undo.push(Undo::Written(mpath));
                    Ok(Adopted {
                        name: name.clone(),
                        from: e.rel.clone(),
                        to,
                        mirror,
                        sha256: sha.clone(),
                    })
                })();
                match step {
                    Ok(a) => adopted.push(a),
                    Err(err) => {
                        result = Err(err);
                        break;
                    }
                }
            }
        }
    }
    if result.is_ok() {
        // J.O.B.S's Dev and PO agents ship with the extension now. Old copies it installed are recorded here (by hash), so
        // the restore removes exactly those, and only while they are still unchanged.
        let jobs_agent_copies: Vec<Value> = JOBS_AGENTS
            .iter()
            .filter_map(|name| {
                let rel = format!("agents/{name}");
                let path = input.copilot.join(&rel);
                let sha = sha_path(&path);
                (path.is_file() && input.jobs_agent_shas.contains(&sha))
                    .then(|| json!({"rel": rel, "sha256": sha}))
            })
            .collect();
        let mirror_shas: Vec<Value> = adopted
            .iter()
            .map(|a| {
                json!({
                    "name": a.name, "from": a.from, "to": a.to, "mirror": a.mirror, "sha256": a.sha256,
                    "mirrorSha256": sha_path(&input.copilot.join(&a.mirror)),
                })
            })
            .collect();
        let manifest = json!({
            "manifestVersion": 1,
            "createdAt": stamp,
            "version": input.version,
            "copilotDir": input.copilot,
            "note": "Everything under moved/ was moved out of your Copilot folder when J.O.B.S was exposed; nothing was deleted. \
                     Reinstall J.O.B.S and choose 'Restore my previous .copilot setup' to put it all back.",
            "moved": manifest_moved,
            "adopted": mirror_shas,
            "jobsAgentCopies": jobs_agent_copies,
            "stayed": stayed_list,
        });
        result = serde_json::to_string_pretty(&manifest)
            .map_err(|e| e.to_string())
            .and_then(|t| {
                fs::write(dir.join("manifest.json"), t + "\n")
                    .map_err(|e| format!("cannot write the manifest: {e}"))
            });
    }
    if let Err(err) = result {
        rollback(undo);
        let _ = fs::remove_dir_all(&dir);
        return Err(err);
    }
    Ok(Applied {
        backup_dir: dir,
        moved: moved_names,
        adopted,
        unknown_moved: unknown_names,
        stayed,
    })
}

// ---------------------------------------------------------------------- restore

#[derive(Debug, Clone, Serialize)]
pub struct Conflict {
    pub rel: String,
    pub why: String,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct Restored {
    pub restored: Vec<String>,
    pub conflicts: Vec<Conflict>,
    /// Old J.O.B.S-installed agent copies removed (moved to `retired/` in the backup folder).
    pub retired: Vec<String>,
}

/// Moves `path` to `to` when it is a file whose SHA-256 is one of `expected` (an unchanged J.O.B.S install). Anything else is
/// left exactly where it is. Never deletes: the file ends up in `to`. Returns whether it was retired.
pub fn retire_unchanged_copy(path: &Path, expected: &[String], to: &Path) -> Result<bool, String> {
    if !path.is_file() || !expected.contains(&sha_path(path)) {
        return Ok(false);
    }
    move_path(path, to)?;
    Ok(true)
}

/// The newest pre-expose backup that has a manifest and has not been restored.
pub fn restorable(backups: &Path) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = fs::read_dir(backups)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_dir()
                && p.file_name()
                    .is_some_and(|n| n.to_string_lossy().ends_with("-pre-expose"))
                && p.join("manifest.json").is_file()
                && !p.join("restored.json").is_file()
        })
        .collect();
    dirs.sort();
    dirs.pop()
}

fn conflict(r: &mut Restored, rel: &str, why: &str) {
    r.conflicts.push(Conflict {
        rel: rel.to_string(),
        why: why.to_string(),
    });
}

/// Put everything back from `backup_dir`'s manifest. A place that is taken is left alone and listed.
pub fn restore(backup_dir: &Path) -> Result<Restored, String> {
    let text = fs::read_to_string(backup_dir.join("manifest.json"))
        .map_err(|e| format!("cannot read the manifest: {e}"))?;
    let m: Value =
        serde_json::from_str(&text).map_err(|e| format!("the manifest is invalid: {e}"))?;
    let copilot = PathBuf::from(
        m.get("copilotDir")
            .and_then(Value::as_str)
            .ok_or("the manifest has no copilotDir")?,
    );
    let moved_root = backup_dir.join("moved");
    let mut r = Restored::default();
    // J.O.B.S's own Dev and PO agents ship with the extension: an old copy it installed is retired while it is unchanged; an edited one stays.
    for c in m
        .get("jobsAgentCopies")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let rel = c.get("rel").and_then(Value::as_str).unwrap_or_default();
        let sha = c.get("sha256").and_then(Value::as_str).unwrap_or_default();
        let path = copilot.join(rel);
        if !path.exists() {
            continue;
        }
        match retire_unchanged_copy(
            &path,
            &[sha.to_string()],
            &backup_dir.join("retired").join(rel),
        ) {
            Ok(true) => r.retired.push(rel.to_string()),
            Ok(false) => conflict(
                &mut r,
                rel,
                "this J.O.B.S agent copy was edited; it is left in place",
            ),
            Err(e) => conflict(&mut r, rel, &format!("it could not be retired: {e}")),
        }
    }
    // The mirrors first: a mirror is removed only while it is still exactly what J.O.B.S wrote.
    for a in m
        .get("adopted")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let mirror = a.get("mirror").and_then(Value::as_str).unwrap_or_default();
        let mpath = copilot.join(mirror);
        if mpath.exists() {
            if Some(sha_path(&mpath))
                == a.get("mirrorSha256")
                    .and_then(Value::as_str)
                    .map(String::from)
            {
                remove_all(&mpath)?;
            } else {
                conflict(&mut r, mirror, "the mirror was edited; it is left in place");
            }
        }
        if let Some(to) = a.get("to").and_then(Value::as_str) {
            let to = PathBuf::from(to);
            if to.is_file() {
                let original =
                    moved_root.join(a.get("from").and_then(Value::as_str).unwrap_or_default());
                if sha_path(&to) == sha_path(&original) {
                    remove_all(&to)?;
                } else {
                    conflict(
                        &mut r,
                        &to.to_string_lossy(),
                        "the copy in J.O.B.S's agent folder was edited; it is kept",
                    );
                }
            }
        }
    }
    for e in m
        .get("moved")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let rel = e.get("rel").and_then(Value::as_str).unwrap_or_default();
        let mode = e.get("mode").and_then(Value::as_str).unwrap_or("moved");
        let from = moved_root.join(rel);
        let to = copilot.join(rel);
        if !from.exists() {
            conflict(&mut r, rel, "it is no longer in the backup");
            continue;
        }
        if mode == "rewritten" {
            let current = fs::read(&to).map(|b| sha256_hex(&b)).ok();
            let kept = e
                .get("keptSha256")
                .and_then(Value::as_str)
                .map(String::from);
            if current == kept {
                fs::copy(&from, &to).map_err(|e| e.to_string())?;
                remove_all(&from)?;
                r.restored.push(rel.to_string());
            } else {
                conflict(
                    &mut r,
                    rel,
                    "the file changed since J.O.B.S rewrote it; your original stays in the backup",
                );
            }
            continue;
        }
        if to.exists() {
            conflict(
                &mut r,
                rel,
                "something else is there now; your original stays in the backup",
            );
            continue;
        }
        move_path(&from, &to)?;
        r.restored.push(rel.to_string());
    }
    for a in m
        .get("adopted")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let rel = a.get("from").and_then(Value::as_str).unwrap_or_default();
        let from = moved_root.join(rel);
        let to = copilot.join(rel);
        if !from.exists() {
            continue;
        }
        if to.exists() {
            conflict(
                &mut r,
                rel,
                "something else is there now; your original stays in the backup",
            );
            continue;
        }
        move_path(&from, &to)?;
        r.restored.push(rel.to_string());
    }
    if r.conflicts.is_empty() {
        fs::write(
            backup_dir.join("restored.json"),
            serde_json::to_string_pretty(&json!({"restoredAt": utc_stamp(now_secs())}))
                .map_err(|e| e.to_string())?
                + "\n",
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(r)
}

// ------------------------------------------------------------ adopted agents in the exposed tree

/// Where J.O.B.S's agent folder is in the exposed tree: the source copy when there is one (so the agents are new
/// files for "Diff my source edits"), else the exposed `agents/` folder.
pub fn adopted_dir(root: &Path, source_installed: bool) -> PathBuf {
    if source_installed {
        root.join("source").join(ADOPTED_SOURCE_REL)
    } else {
        root.join("agents")
    }
}

/// The agent folder inside the J.O.B.S source, relative to the source root.
pub const ADOPTED_SOURCE_REL: &str = "jobs-expose/agents";

/// The file the adopted list is kept in, in the exposed root.
pub const ADOPTED_FILE: &str = "adopted-agents.json";

pub fn save_adopted(root: &Path, adopted: &[Adopted]) -> Result<(), String> {
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let text = serde_json::to_string_pretty(adopted).map_err(|e| e.to_string())? + "\n";
    fs::write(root.join(ADOPTED_FILE), text).map_err(|e| e.to_string())
}

pub fn load_adopted(root: &Path) -> Vec<Adopted> {
    fs::read_to_string(root.join(ADOPTED_FILE))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

/// Keep each mirror in step with the (editable) adopted copy. Returns how many mirrors were rewritten.
pub fn sync_mirrors(copilot: &Path, adopted: &[Adopted]) -> usize {
    let mut n = 0;
    for a in adopted {
        let Ok(text) = fs::read_to_string(&a.to) else {
            continue;
        };
        let want = mirror_text(&text);
        let mpath = copilot.join(&a.mirror);
        if fs::read_to_string(&mpath).ok().as_deref() != Some(want.as_str())
            && fs::write(&mpath, want).is_ok()
        {
            n += 1;
        }
    }
    n
}
