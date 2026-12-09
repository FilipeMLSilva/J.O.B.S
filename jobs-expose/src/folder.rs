//! The exposed folder (`~/.copilot/jobs`): writing it, loading overrides from it,
//! backing it up, upgrading it when the VSIX version changes, and reporting what
//! the user edited.
//!
//! Rules this file keeps:
//! - The folder is written only by an explicit call ([`export`], [`upgrade`],
//!   [`add_repo`]); [`load`] only reads (and mirrors two agent files into the
//!   VS Code agents folder).
//! - Anything that overwrites existing files makes a backup first. If the backup
//!   cannot be written, nothing is overwritten.
//! - [`load`] validates every file. An invalid file falls back to the built-in
//!   for that file only and is reported as a [`Warning`] naming the file.
//! - Nothing here is a safety rule. Those are compiled into the pipelines and
//!   never read from this folder.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};

use crate::config::{
    parse_models, parse_profile, parse_repos, repo_file_stem, ModelsConfig, RepoEntry, RepoProfile,
    ReposConfig,
};
use crate::diff::unified;
use crate::prompts::{self, PROMPTS};
use crate::registry::{self, OverrideRef, State, Warning};
use crate::sha::sha256_hex;
use crate::source;

/// The `tunables.json` Expose writes (the extension's `TUNABLES_STUB` says the same).
const TUNABLES_STUB: &str = r#"{
  "_about": "Constants of the deterministic code (timeouts, retry counts, caps, cadences, patterns, budgets), read live: save this file and a change applies at once, no restart. Add key: value pairs. An invalid or unknown value is ignored for that key only, the built-in applies, and a warning names the key."
}
"#;
const README_TEMPLATE: &str = include_str!("../README.md.txt");
const AGENT_ROLES: &[(&str, &str)] = &[
    ("dev", include_str!("../agents/dev.agent.md")),
    ("po", include_str!("../agents/po.agent.md")),
    ("reviewer", include_str!("../agents/reviewer.agent.md")),
    ("docs", include_str!("../agents/docs.agent.md")),
    ("viewer", include_str!("../agents/viewer.agent.md")),
];
/// The two agent files J.O.B.S 1.x installed into `~/.copilot/agents`, as (role file, file name). 2.0.0 does NOT install them any more:
/// the same agents ship with the extension (`J.O.B.S Dev`, `J.O.B.S PO`), and a second copy under the same name showed twice in
/// the picker. The list is kept to recognise and retire the old copies.
const VSCODE_AGENTS: &[(&str, &str)] = &[
    ("agents/dev.agent.md", "jobs-dev.agent.md"),
    ("agents/po.agent.md", "jobs-po.agent.md"),
];

#[derive(Debug, Clone)]
pub struct Paths {
    /// The exposed folder.
    pub root: PathBuf,
    /// Where VS Code reads user-level custom agents (`~/.copilot/agents`).
    pub agents_dir: PathBuf,
    /// Where backups go (`~/.copilot/jobs-backups`).
    pub backups_dir: PathBuf,
}

impl Paths {
    pub fn for_home(home: &Path) -> Paths {
        let copilot = home.join(".copilot");
        Paths {
            root: copilot.join("jobs"),
            agents_dir: copilot.join("agents"),
            backups_dir: copilot.join("jobs-backups"),
        }
    }
    /// A custom exposed folder (`jobs.expose.path`) with the other two still under `home`.
    pub fn with_root(home: &Path, root: &Path) -> Paths {
        Paths {
            root: root.to_path_buf(),
            ..Paths::for_home(home)
        }
    }
}

/// The user's home directory: `USERPROFILE` on Windows, `HOME` elsewhere (macOS, Linux).
pub fn home_dir() -> Option<PathBuf> {
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(key)
        .or_else(|| std::env::var_os(if cfg!(windows) { "HOME" } else { "USERPROFILE" }))
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

#[derive(Debug, Clone, Default)]
pub struct ExportInput {
    pub version: String,
    /// Seed for `repos.json` (from the `jobs.routing.repos` setting).
    pub repos: ReposConfig,
    /// Seed profiles for `repos/`, one per repo that could be probed.
    pub profiles: Vec<RepoProfile>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    /// A default J.O.B.S ships; overwritten on upgrade (after a backup).
    Default,
    /// The user's data (repo mapping); backed up on upgrade but kept.
    UserData,
}

struct Shipped {
    rel: String,
    content: String,
    kind: Kind,
}

fn prompt_table() -> String {
    let mut s = String::from("| Prompt file | Used for | Required placeholders |\n|---|---|---|\n");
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
        s.push_str(&format!(
            "| `prompts/{}` | {} | {} |\n",
            prompts::file_name(p.id),
            p.purpose,
            ph
        ));
    }
    s.trim_end().to_string()
}

fn shipped_files(paths: &Paths, input: &ExportInput) -> Vec<Shipped> {
    let mut v: Vec<Shipped> = Vec::new();
    let root = paths.root.to_string_lossy().to_string();
    let agents = paths.agents_dir.to_string_lossy().to_string();
    v.push(Shipped {
        rel: "README.md".into(),
        content: prompts::render_template(
            README_TEMPLATE,
            &[
                ("VERSION", &input.version),
                ("ROOT", &root),
                ("AGENTS_DIR", &agents),
                ("PROMPT_TABLE", &prompt_table()),
            ],
        ),
        kind: Kind::Default,
    });
    for p in PROMPTS {
        v.push(Shipped {
            rel: format!("prompts/{}", prompts::file_name(p.id)),
            content: prompts::prompt_file(p, p.template),
            kind: Kind::Default,
        });
    }
    for (role, text) in AGENT_ROLES {
        v.push(Shipped {
            rel: format!("agents/{role}.agent.md"),
            content: (*text).to_string(),
            kind: Kind::Default,
        });
    }
    v.push(Shipped {
        rel: "models.json".into(),
        content: ModelsConfig::shipped().to_json_text(),
        kind: Kind::Default,
    });
    // Constants of the deterministic code, read live ("Expose goes live"). No value is set: every built-in applies until a key is added.
    v.push(Shipped {
        rel: "tunables.json".into(),
        content: TUNABLES_STUB.to_string(),
        kind: Kind::UserData,
    });
    v.push(Shipped {
        rel: "repos.json".into(),
        content: input.repos.to_json_text(),
        kind: Kind::UserData,
    });
    for p in &input.profiles {
        v.push(Shipped {
            rel: format!("repos/{}.md", repo_file_stem(&p.repo)),
            content: p.to_markdown(),
            kind: Kind::UserData,
        });
    }
    v
}

// ------------------------------------------------------------------ file helpers

fn write_rel(root: &Path, rel: &str, content: &str) -> Result<(), String> {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    fs::write(&path, content).map_err(|e| format!("cannot write {}: {e}", path.display()))
}

fn read_rel(root: &Path, rel: &str) -> Option<String> {
    fs::read_to_string(root.join(rel)).ok()
}

fn hash_text(s: &str) -> String {
    sha256_hex(s.as_bytes())
}

/// Copy `from` to `to`; `base` is the folder the relative paths are taken from (the build output
/// of an exposed source tree is left out, see `source::skip_in_backup`).
fn copy_dir(base: &Path, from: &Path, to: &Path) -> Result<(), String> {
    fs::create_dir_all(to).map_err(|e| format!("cannot create {}: {e}", to.display()))?;
    for entry in fs::read_dir(from).map_err(|e| format!("cannot read {}: {e}", from.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let (src, dst) = (entry.path(), to.join(entry.file_name()));
        if src.strip_prefix(base).is_ok_and(source::skip_in_backup) {
            continue;
        }
        if src.is_dir() {
            copy_dir(base, &src, &dst)?;
        } else {
            fs::copy(&src, &dst)
                .map_err(|e| format!("cannot copy {} -> {}: {e}", src.display(), dst.display()))?;
        }
    }
    Ok(())
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// `20261002T101530Z` for a unix time.
pub fn utc_stamp(secs: u64) -> String {
    let (y, m, d) = civil_from_days((secs / 86_400) as i64);
    let rem = secs % 86_400;
    format!(
        "{y:04}{m:02}{d:02}T{:02}{:02}{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ---------------------------------------------------------------------- manifest

#[derive(Debug, Clone, Default)]
struct Manifest {
    version: String,
    /// rel -> (sha256, kind)
    files: BTreeMap<String, (String, Kind)>,
}

impl Manifest {
    fn to_text(&self) -> String {
        let files: serde_json::Map<String, Value> = self
            .files
            .iter()
            .map(|(k, (h, kind))| {
                (
                    k.clone(),
                    json!({"sha256": h, "kind": if *kind == Kind::Default {"default"} else {"user-data"}}),
                )
            })
            .collect();
        let vscode: Vec<Value> = VSCODE_AGENTS.iter().map(|(_, name)| json!(name)).collect();
        serde_json::to_string_pretty(&json!({
            "manifestVersion": 1,
            "version": self.version,
            "note": "SHA-256 of each file as shipped. A file whose hash differs was edited by you.",
            "files": files,
            "retiredVscodeAgents": vscode,
        }))
        .expect("manifest serializes")
            + "\n"
    }
}

fn read_manifest(root: &Path) -> Option<Manifest> {
    let v: Value = serde_json::from_str(&read_rel(root, "manifest.json")?).ok()?;
    let mut m = Manifest {
        version: v.get("version")?.as_str()?.to_string(),
        files: BTreeMap::new(),
    };
    for (k, e) in v.get("files")?.as_object()? {
        let kind = match e.get("kind").and_then(Value::as_str) {
            Some("user-data") => Kind::UserData,
            _ => Kind::Default,
        };
        m.files
            .insert(k.clone(), (e.get("sha256")?.as_str()?.to_string(), kind));
    }
    Some(m)
}

pub fn shipped_version(paths: &Paths) -> Option<String> {
    read_manifest(&paths.root).map(|m| m.version)
}

pub fn is_exposed(paths: &Paths) -> bool {
    paths.root.join("manifest.json").is_file()
}

// ------------------------------------------------------------------------ edits

#[derive(Debug, Clone, Serialize)]
pub struct Edit {
    pub file: String,
    /// `edited` or `deleted`
    pub change: String,
    pub diff: String,
    pub source: String,
}

/// Where a file of the exposed folder is defined in the J.O.B.S source.
pub fn source_for(rel: &str) -> String {
    if let Some(name) = rel.strip_prefix("prompts/") {
        let id = name.trim_end_matches(".prompt.md");
        return match prompts::def(id) {
            Some(d) => format!(
                "jobs-expose/prompts/{id}.txt (the template text; rendered at {})",
                d.source
            ),
            None => "(not a known prompt)".to_string(),
        };
    }
    if rel.starts_with("agents/") {
        return format!("jobs-expose/{rel}");
    }
    match rel {
        "README.md" => "jobs-expose/README.md.txt".to_string(),
        "models.json" => "jobs-expose/src/config.rs :: ModelsConfig::shipped".to_string(),
        "repos.json" => "per machine: seeded from jobs.routing.repos (jobs-core/src/expose_rpc.rs); port only a change that should become the default".to_string(),
        r if r.starts_with("repos/") => "per machine: probed from the repo (jobs-route/src/probe.rs); port only a change that should become the default".to_string(),
        _ => "(no source mapping)".to_string(),
    }
}

/// Files whose content no longer matches what was shipped.
pub fn edits(paths: &Paths) -> Vec<Edit> {
    let Some(m) = read_manifest(&paths.root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (rel, (sha, _)) in &m.files {
        let current = read_rel(&paths.root, rel);
        let shipped = read_rel(&paths.root, &format!(".shipped/{rel}"));
        match current {
            None => out.push(Edit {
                file: rel.clone(),
                change: "deleted".into(),
                diff: String::new(),
                source: source_for(rel),
            }),
            Some(cur) if hash_text(&cur) != *sha => {
                let diff = match &shipped {
                    Some(s) => unified(s, &cur, &format!("shipped/{rel}"), &format!("yours/{rel}")),
                    None => "(the pristine copy in .shipped/ is missing, so no diff can be shown; the file's hash no longer matches the manifest)".to_string(),
                };
                out.push(Edit {
                    file: rel.clone(),
                    change: "edited".into(),
                    diff,
                    source: source_for(rel),
                });
            }
            Some(_) => {}
        }
    }
    out
}

fn edits_markdown(edits: &[Edit], title: &str, intro: &str) -> String {
    let mut s = format!("# {title}\n\n{intro}\n\n");
    if edits.is_empty() {
        s.push_str("No file was edited.\n");
        return s;
    }
    s.push_str("| File | Change | Source it maps to |\n|---|---|---|\n");
    for e in edits {
        s.push_str(&format!("| `{}` | {} | {} |\n", e.file, e.change, e.source));
    }
    for e in edits {
        s.push_str(&format!(
            "\n## `{}` ({})\n\nSource: {}\n\n",
            e.file, e.change, e.source
        ));
        if e.diff.is_empty() {
            s.push_str("_The file was removed._\n");
        } else {
            s.push_str("```diff\n");
            s.push_str(&e.diff);
            s.push_str("```\n");
        }
    }
    s
}

/// The "Export my edits for source" report.
pub fn export_edits_markdown(paths: &Paths) -> String {
    let version = shipped_version(paths).unwrap_or_else(|| "unknown".into());
    edits_markdown(
        &edits(paths),
        "My J.O.B.S edits, ready to port into source",
        &format!(
            "Edits to `{}` against the files shipped by J.O.B.S {version}. For each file below, apply the change at the \
             source location named, run `./jobs verify`, and the next VSIX carries it for everyone.",
            paths.root.display()
        ),
    )
}

// ------------------------------------------------------------------------ backup

#[derive(Debug, Clone, Serialize)]
pub struct Backup {
    pub dir: PathBuf,
    pub my_edits: PathBuf,
    pub edited: Vec<String>,
}

/// Copy the exposed folder and the VS Code agent copies to
/// `<backups>/<UTC timestamp>/` and write `MY-EDITS.md` there. Any failure is an
/// error: the caller must then not overwrite anything.
pub fn backup(paths: &Paths, reason: &str) -> Result<Backup, String> {
    backup_at(paths, reason, now_secs())
}

/// `backup` at a given unix second. Two backups in one second get `-2`, `-3`, ...;
/// tests pass a fixed second so the collision is forced, not left to machine speed.
pub fn backup_at(paths: &Paths, reason: &str, secs: u64) -> Result<Backup, String> {
    fs::create_dir_all(&paths.backups_dir).map_err(|e| {
        format!(
            "cannot create the backup folder {}: {e}",
            paths.backups_dir.display()
        )
    })?;
    let stamp = utc_stamp(secs);
    let mut dir = paths.backups_dir.join(&stamp);
    let mut n = 1;
    while dir.exists() {
        n += 1;
        dir = paths.backups_dir.join(format!("{stamp}-{n}"));
    }
    fs::create_dir(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    copy_dir(&paths.root, &paths.root, &dir.join("jobs"))?;
    for (_, name) in VSCODE_AGENTS {
        let f = paths.agents_dir.join(name);
        if f.is_file() {
            fs::create_dir_all(dir.join("vscode-agents")).map_err(|e| e.to_string())?;
            fs::copy(&f, dir.join("vscode-agents").join(name))
                .map_err(|e| format!("cannot copy {}: {e}", f.display()))?;
        }
    }
    let e = edits(paths);
    let version = shipped_version(paths).unwrap_or_else(|| "unknown".into());
    let text = edits_markdown(
        &e,
        "MY-EDITS: what you changed in the exposed folder",
        &format!(
            "Backup made because: {reason}. These are your edits to the files shipped by J.O.B.S {version}, as a diff against \
             the shipped version. The full copy of your folder is in `jobs/` next to this file; re-apply what you still want."
        ),
    );
    let source_edits = source::backup_patch(paths, &dir)?;
    let text = if source_edits > 0 {
        format!(
            "{text}\n## Source edits\n\n{source_edits} file(s) under `source/` were edited. Their patch is `{}` next to this file; \
             apply it to the new source with `git apply` or `patch -p1` from the source folder.\n",
            source::PATCH_FILE
        )
    } else {
        text
    };
    let my_edits = dir.join("MY-EDITS.md");
    fs::write(&my_edits, text).map_err(|e| format!("cannot write {}: {e}", my_edits.display()))?;
    let mut edited: Vec<String> = e.into_iter().map(|x| x.file).collect();
    if source_edits > 0 {
        edited.push(format!("source/ ({source_edits} files)"));
    }
    Ok(Backup {
        dir,
        my_edits,
        edited,
    })
}

// ------------------------------------------------------------------------ export

#[derive(Debug, Clone, Serialize)]
pub struct ExportReport {
    pub root: PathBuf,
    pub version: String,
    pub written: Vec<String>,
    pub kept: Vec<String>,
    pub backup: Option<Backup>,
}

/// Write the folder. When it already holds anything, a backup (with MY-EDITS.md)
/// is made first and, if that fails, nothing is touched.
pub fn export(paths: &Paths, input: &ExportInput) -> Result<ExportReport, String> {
    let has_content = paths.root.is_dir()
        && fs::read_dir(&paths.root)
            .map(|mut d| d.next().is_some())
            .unwrap_or(false);
    let bak = if has_content {
        Some(backup(
            paths,
            "Expose Mechanism was run over an existing folder",
        )?)
    } else {
        None
    };
    write_defaults(paths, input, bak)
}

/// On a VSIX version change: back up, then overwrite the shipped defaults.
/// `Ok(None)` when nothing is exposed or the version is the same.
pub fn upgrade(paths: &Paths, input: &ExportInput) -> Result<Option<ExportReport>, String> {
    match read_manifest(&paths.root) {
        None => Ok(None),
        Some(m) if m.version == input.version => Ok(None),
        Some(m) => {
            let bak = backup(
                paths,
                &format!("J.O.B.S changed from {} to {}", m.version, input.version),
            )?;
            write_defaults(paths, input, Some(bak)).map(Some)
        }
    }
}

fn write_defaults(
    paths: &Paths,
    input: &ExportInput,
    backup: Option<Backup>,
) -> Result<ExportReport, String> {
    fs::create_dir_all(&paths.root)
        .map_err(|e| format!("cannot create {}: {e}", paths.root.display()))?;
    let old = read_manifest(&paths.root);
    let mut manifest = Manifest {
        version: input.version.clone(),
        files: BTreeMap::new(),
    };
    let (mut written, mut kept) = (Vec::new(), Vec::new());
    for f in shipped_files(paths, input) {
        let existing = read_rel(&paths.root, &f.rel);
        if f.kind == Kind::UserData && existing.is_some() {
            // The user's data: backed up above, not replaced.
            let sha = old
                .as_ref()
                .and_then(|m| m.files.get(&f.rel))
                .map(|(h, _)| h.clone())
                .unwrap_or_else(|| hash_text(existing.as_deref().unwrap_or("")));
            manifest.files.insert(f.rel.clone(), (sha, Kind::UserData));
            kept.push(f.rel);
            continue;
        }
        write_rel(&paths.root, &f.rel, &f.content)?;
        write_rel(&paths.root, &format!(".shipped/{}", f.rel), &f.content)?;
        manifest
            .files
            .insert(f.rel.clone(), (hash_text(&f.content), f.kind));
        written.push(f.rel);
    }
    // Keep user-data entries that are in the old manifest but not in this seed.
    if let Some(o) = &old {
        for (rel, (sha, kind)) in &o.files {
            if *kind == Kind::UserData && !manifest.files.contains_key(rel) {
                manifest.files.insert(rel.clone(), (sha.clone(), *kind));
            }
        }
    }
    write_rel(&paths.root, "manifest.json", &manifest.to_text())?;
    retire_vscode_agents(paths).map_err(|e| format!("the old VS Code agent copies: {e}"))?;
    Ok(ExportReport {
        root: paths.root.clone(),
        version: input.version.clone(),
        written,
        kept,
        backup,
    })
}

/// SHA-256 of every text J.O.B.S has installed as `jobs-dev.agent.md` or `jobs-po.agent.md`: the defaults this build ships, the
/// exposed files as they are now, and the exposed files as the manifest recorded them when they were written (an older install).
pub fn installed_agent_shas(paths: &Paths) -> Vec<String> {
    let manifest = read_manifest(&paths.root);
    let mut out = Vec::new();
    for (rel, _) in VSCODE_AGENTS {
        let role = rel
            .trim_start_matches("agents/")
            .trim_end_matches(".agent.md");
        if let Some((_, text)) = AGENT_ROLES.iter().find(|(r, _)| *r == role) {
            out.push(sha256_hex(text.as_bytes()));
        }
        if let Some(text) = read_rel(&paths.root, rel) {
            out.push(sha256_hex(text.as_bytes()));
        }
        if let Some((sha, _)) = manifest.as_ref().and_then(|m| m.files.get(*rel)) {
            out.push(sha.clone());
        }
    }
    out.sort();
    out.dedup();
    out
}

/// Written in the exposed folder once the old copies were dealt with: after it, Expose leaves `~/.copilot/agents` alone for good, so a
/// copy the person installs on purpose later (the wizard's opt-in install, for the Copilot CLI) is never taken away again.
pub const AGENTS_RETIRED_MARKER: &str = ".vscode-agents-retired";

/// Expose no longer installs `jobs-dev` / `jobs-po` into `~/.copilot/agents` (they ship with the extension and would show
/// twice). ONCE per exposed folder, an OLD copy that J.O.B.S installed, byte for byte, is moved to `<backups>/retired-agents/` (never
/// deleted). A file with those names that is not one of J.O.B.S's texts is the person's: it is not touched. Returns the names retired.
pub fn retire_vscode_agents(paths: &Paths) -> Result<Vec<String>, String> {
    if paths.root.join(AGENTS_RETIRED_MARKER).exists() {
        return Ok(Vec::new());
    }
    let known = installed_agent_shas(paths);
    let stamp = utc_stamp(now_secs());
    let mut retired = Vec::new();
    for (_, name) in VSCODE_AGENTS {
        let dest = paths
            .backups_dir
            .join("retired-agents")
            .join(format!("{stamp}-{name}"));
        if crate::hardline::retire_unchanged_copy(&paths.agents_dir.join(name), &known, &dest)? {
            retired.push((*name).to_string());
        }
    }
    write_rel(&paths.root, AGENTS_RETIRED_MARKER, "Old J.O.B.S copies of the Dev and PO agents were retired from ~/.copilot/agents once. From now on Expose leaves that folder alone.\n")?;
    Ok(retired)
}

fn agent_problem(text: &str) -> Option<String> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = text.lines().map(|l| l.trim_end_matches('\r'));
    if lines.next().map(str::trim_end) != Some("---") {
        return Some("it must start with a '---' front matter block".into());
    }
    let (mut name, mut description, mut closed) = (false, false, false);
    for l in lines {
        if l.trim_end() == "---" {
            closed = true;
            break;
        }
        name |= l.starts_with("name:");
        description |= l.starts_with("description:");
    }
    if !closed {
        return Some("the front matter is not closed with '---'".into());
    }
    if !name || !description {
        return Some("the front matter needs 'name:' and 'description:'".into());
    }
    None
}

// ------------------------------------------------------------------------- reset

/// The way back to the contained version: back the folder up (never delete it)
/// and drop the loaded overrides. Not offered inside J.O.B.S: it runs only on the
/// first activation after an uninstall and reinstall (the caller turns
/// `jobs.expose.enabled` off).
pub fn unexpose(paths: &Paths) -> Result<Option<Backup>, String> {
    registry::clear();
    if !paths.root.is_dir() {
        return Ok(None);
    }
    let bak = backup(paths, "J.O.B.S was uninstalled and reinstalled")?;
    // The backup is whole and MY-EDITS.md is written: a reinstall starts clean from the new version.
    // There is no merge of the old edits into it; a fix that did not ship is recovered from the backup by hand.
    clear_folder(&paths.root);
    // Live mode's copies of the sidecar build (`~/.copilot/jobs-live`) belong to the setup that was just cleared.
    if let Some(copilot) = paths.agents_dir.parent() {
        clear_folder(&copilot.join("jobs-live"));
    }
    Ok(Some(bak))
}

/// Empty `root` of everything it holds (the folder itself stays). Best effort: one entry that cannot be
/// removed (locked, read-only) is skipped and the rest are still cleared.
fn clear_folder(root: &Path) -> Vec<String> {
    let mut left = Vec::new();
    let Ok(rd) = fs::read_dir(root) else {
        return left;
    };
    for entry in rd.flatten() {
        let p = entry.path();
        // The uninstall marker stays: the caller removes it once it has turned the setting off, so a
        // failed turn-off is retried on the next start.
        if entry.file_name() == ".uninstalled" {
            continue;
        }
        let r = if p.is_dir() {
            fs::remove_dir_all(&p)
        } else {
            fs::remove_file(&p)
        };
        if r.is_err() {
            left.push(p.display().to_string());
        }
    }
    left
}

// -------------------------------------------------------------------------- load

#[derive(Debug, Clone, Serialize)]
pub struct LoadReport {
    /// `disabled`, `not-exposed` or `loaded`
    pub status: String,
    pub root: PathBuf,
    pub version: Option<String>,
    pub overrides: Vec<OverrideRef>,
    pub warnings: Vec<Warning>,
    pub repos: usize,
    /// Set when loaded live: the hash of the source edits this process is running from.
    pub live: Option<registry::LiveInfo>,
}

fn warn(w: &mut Vec<Warning>, file: &str, problem: impl Into<String>) {
    w.push(Warning {
        file: file.to_string(),
        problem: problem.into(),
    });
}

/// Read the folder, validate every file and install the result in the registry.
/// `enabled == false` (the `jobs.expose.enabled` setting) clears every override.
pub fn load(paths: &Paths, enabled: bool) -> LoadReport {
    load_live(paths, enabled, false)
}

/// [`load`], and when `live` (the extension runs this sidecar from the exposed source) also record the hash of the
/// source edits so the trace, incident reports and `submission.md` carry it.
pub fn load_live(paths: &Paths, enabled: bool, live: bool) -> LoadReport {
    let mut report = LoadReport {
        status: "disabled".into(),
        root: paths.root.clone(),
        version: None,
        overrides: Vec::new(),
        warnings: Vec::new(),
        repos: 0,
        live: None,
    };
    if !enabled {
        registry::clear();
        return report;
    }
    let Some(manifest) = read_manifest(&paths.root) else {
        registry::clear();
        report.status = "not-exposed".into();
        return report;
    };
    report.status = "loaded".into();
    report.version = Some(manifest.version.clone());
    let mut state = State {
        root: Some(paths.root.clone()),
        paths: Some(paths.clone()),
        ..State::default()
    };
    let mut warnings: Vec<Warning> = Vec::new();
    let note_edit = |rel: &str, text: &str, state: &mut State| {
        let h = hash_text(text);
        if manifest.files.get(rel).map(|(s, _)| s.as_str()) != Some(h.as_str()) {
            state.refs.push(OverrideRef {
                file: rel.to_string(),
                sha256: h,
            });
        }
    };

    for p in PROMPTS {
        let rel = format!("prompts/{}", prompts::file_name(p.id));
        match read_rel(&paths.root, &rel) {
            None => warn(
                &mut warnings,
                &rel,
                "the file is missing; the built-in prompt is used",
            ),
            Some(text) => match prompts::validate_prompt_file(p.id, &text) {
                Ok(parsed) => {
                    let edited_before = state.refs.len();
                    note_edit(&rel, &text, &mut state);
                    if state.refs.len() > edited_before {
                        state.templates.insert(p.id.to_string(), parsed.body);
                    }
                }
                Err(problem) => warn(
                    &mut warnings,
                    &rel,
                    format!("{problem}; the built-in prompt is used"),
                ),
            },
        }
    }
    for (role, _) in AGENT_ROLES {
        let rel = format!("agents/{role}.agent.md");
        match read_rel(&paths.root, &rel) {
            None => warn(&mut warnings, &rel, "the file is missing"),
            Some(text) => match agent_problem(&text) {
                None => note_edit(&rel, &text, &mut state),
                Some(problem) => warn(
                    &mut warnings,
                    &rel,
                    format!("{problem}; the VS Code agent copy is not updated"),
                ),
            },
        }
    }
    match read_rel(&paths.root, "models.json") {
        None => warn(
            &mut warnings,
            "models.json",
            "the file is missing; every role uses the user's pick",
        ),
        Some(text) => match parse_models(&text) {
            Ok(m) => {
                note_edit("models.json", &text, &mut state);
                state.models = Some(m);
            }
            Err(problem) => warn(
                &mut warnings,
                "models.json",
                format!("{problem}; every role uses the user's pick"),
            ),
        },
    }
    let mut repos: Option<ReposConfig> = None;
    match read_rel(&paths.root, "repos.json") {
        None => warn(
            &mut warnings,
            "repos.json",
            "the file is missing; the jobs.routing.repos setting is used",
        ),
        Some(text) => match parse_repos(&text) {
            Ok(r) => {
                note_edit("repos.json", &text, &mut state);
                repos = Some(r);
            }
            Err(problem) => warn(
                &mut warnings,
                "repos.json",
                format!("{problem}; the jobs.routing.repos setting is used"),
            ),
        },
    }
    if let Ok(rd) = fs::read_dir(paths.root.join("repos")) {
        let mut names: Vec<String> = rd
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".md"))
            .collect();
        names.sort();
        for n in names {
            let rel = format!("repos/{n}");
            let stem = n.trim_end_matches(".md");
            let Some(text) = read_rel(&paths.root, &rel) else {
                continue;
            };
            match parse_profile(stem, &text) {
                Ok(p) => {
                    note_edit(&rel, &text, &mut state);
                    state.profiles.insert(p.repo.clone(), p);
                }
                Err(problem) => warn(
                    &mut warnings,
                    &rel,
                    format!("{problem}; this repo profile is ignored"),
                ),
            }
        }
    }
    if let Some(r) = &repos {
        for e in &r.repos {
            let rel = format!("agents/{}.agent.md", e.agent);
            if !paths.root.join(&rel).is_file() {
                warn(
                    &mut warnings,
                    "repos.json",
                    format!(
                        "repo '{}' names agent '{}' but {rel} does not exist",
                        e.name, e.agent
                    ),
                );
            }
        }
        report.repos = r.repos.len();
    }
    state.repos = repos.filter(|r| !r.repos.is_empty());
    if let Err(e) = retire_vscode_agents(paths) {
        warn(
            &mut warnings,
            "agents/dev.agent.md",
            format!("could not retire an old VS Code agent copy: {e}"),
        );
    }
    state.warnings = warnings.clone();
    report.overrides = state.refs.clone();
    if live {
        let p = source::patch(paths);
        state.live = Some(registry::LiveInfo {
            diff_sha256: p
                .as_ref()
                .map(|p| p.sha256.clone())
                .unwrap_or_else(|| sha256_hex(b"")),
            edited_files: p.as_ref().map(|p| p.changes.len()).unwrap_or(0),
        });
        report.live = state.live.clone();
    }
    report.warnings = warnings;
    registry::install(state);
    report
}

// ---------------------------------------------------------------------- add repo

#[derive(Debug, Clone, Serialize)]
pub struct AddRepoOutcome {
    pub repos_json: bool,
    pub profile: Option<String>,
}

/// Add an approved repo (and its profile) to `repos.json` / `repos/`. An existing
/// entry or profile is never replaced. Errors when nothing is exposed or
/// `repos.json` is invalid, so a user's file is never overwritten blindly.
pub fn add_repo(
    paths: &Paths,
    entry: &RepoEntry,
    profile: &RepoProfile,
) -> Result<AddRepoOutcome, String> {
    let mut manifest = read_manifest(&paths.root).ok_or(
        "Expose Mechanism has not been run (no manifest.json), so there is nowhere to put the repo",
    )?;
    let text = read_rel(&paths.root, "repos.json")
        .unwrap_or_else(|| ReposConfig::default().to_json_text());
    let mut cfg =
        parse_repos(&text).map_err(|e| format!("repos.json is invalid ({e}); fix it first"))?;
    let mut out = AddRepoOutcome {
        repos_json: false,
        profile: None,
    };
    if cfg.find(&entry.name).is_none() {
        cfg.repos.push(entry.clone());
        let new_text = cfg.to_json_text();
        write_rel(&paths.root, "repos.json", &new_text)?;
        // J.O.B.S wrote this change, so it is not one of the user's edits: only an
        // unedited file has its recorded hash moved along with it.
        let unedited =
            manifest.files.get("repos.json").map(|(h, _)| h.clone()) == Some(hash_text(&text));
        if unedited || !manifest.files.contains_key("repos.json") {
            write_rel(&paths.root, ".shipped/repos.json", &new_text)?;
            manifest
                .files
                .insert("repos.json".into(), (hash_text(&new_text), Kind::UserData));
        }
        out.repos_json = true;
    }
    let rel = format!("repos/{}.md", repo_file_stem(&profile.repo));
    if !paths.root.join(&rel).exists() {
        let md = profile.to_markdown();
        write_rel(&paths.root, &rel, &md)?;
        write_rel(&paths.root, &format!(".shipped/{rel}"), &md)?;
        manifest
            .files
            .insert(rel.clone(), (hash_text(&md), Kind::UserData));
        out.profile = Some(rel);
    }
    write_rel(&paths.root, "manifest.json", &manifest.to_text())?;
    Ok(out)
}

/// The prompt files as `(rel path, text)` that an export would write, for tests
/// and for the "built-in equals exported" check.
pub fn exported_prompt_files() -> Vec<(String, String)> {
    PROMPTS
        .iter()
        .map(|p| {
            (
                format!("prompts/{}", prompts::file_name(p.id)),
                prompts::prompt_file(p, p.template),
            )
        })
        .collect()
}
