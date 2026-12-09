//! "Expose Mechanism" over the bridge. The exposed folder (`~/.copilot/jobs`), what it
//! holds and the rules for it are in `jobs-expose`; this file decodes params,
//! composes the pieces that need other crates (the repo probe) and answers.
//!
//! - `expose/export` -- `{home, root?, version, routeConfig?}` -> `{ok, ...}`.
//!   Writes the folder (backing up first if it already holds anything), then
//!   loads it. Called only by the **Expose Mechanism** button.
//! - `expose/load` -- `{home, root?, enabled}` -> load report (`status`,
//!   `overrides` with hashes, `warnings`). Read-only apart from mirroring the two
//!   VS Code agent files. Installs the validated overrides for this process.
//! - `expose/upgrade` -- `{home, root?, version, routeConfig?}` -> `{status}`:
//!   `unchanged`, `not-exposed`, `upgraded` (with the backup folder and the edited
//!   files) or `backup-failed` (nothing was overwritten).
//! - `expose/unexpose` -- `{home, root?}` -> `{ok, backup}`: backs up (with MY-EDITS.md), clears the
//!   folder and turns the overrides off. There is no merge: a reinstall starts clean from the new
//!   version. There is no button for it: it runs only on the first activation after an uninstall and
//!   reinstall.
//! - `expose/repos` -- `{}` -> `{exposed, repos, defaultRepo}`: the repos the
//!   exposed `repos.json` lists (the fleet and drift views read these).
//! - `expose/mechanism` -- `{}` -> the Mechanism view's data (stages per mode,
//!   roles with prompt file, model and edited state, repos, fallbacks).
//! - `expose/editsReport` -- `{home, root?}` -> `{markdown, count}`.
//! - `expose/status` -- `{home, root?}` -> what is exposed and edited, plus `source`
//!   (is source exposed, how many files differ, the local build if one was made).
//! - `expose/sourceDiff` -- `{home, root?}` -> `{count, changes, sha256, path}`: writes the
//!   unified patch of the exposed source against the shipped copy (no file when nothing changed).
//! - `expose/markLocalBuild` -- `{home, root?, localVersion}` -> the `local-build.json` record.
//!
//! `expose/export` and `expose/upgrade` also take `sourceDir` (the packaged `source/` folder
//! of the extension) and answer with `source: {files}` or `source: {error}`.
//! - `expose/liveInfo` -- `{}` -> `{label, version, exe, live}`: what this process is. `label` is
//!   [`LIVE_PROBE_LABEL`], a public constant a live edit of the exposed source can change and observe.
//! - `expose/sanitize` -- `{texts: [string]}` -> `{texts}`: the breakage reports' redaction pass over each
//!   text (one placeholder numbering across all of them), for the live build reports and the patch package.
//! - `expose/patchPackage` -- `{home, root?, note?, results?, known?: {hosts, repos}}` -> the improvement patch package (see
//!   `jobs_expose::patch`), sanitised with the redaction pass in its source-code mode; `known` names the person's own hosts and repos.
//! - `expose/prompt` -- `{id}` -> `{template, overridden}`: the active template of
//!   a prompt the TypeScript side renders itself (the chat system prompt).
//! - `expose/modelHint` -- `{}` -> the model the next call should ask for.

use std::path::{Path, PathBuf};

use jobs_bridge::{error_codes, RpcErrorObject};
use jobs_expose::config::{RepoEntry, RepoProfile, ReposConfig};
use jobs_expose::folder::{self, ExportInput, Paths};
use jobs_route::{probe, RepoConfig, RepoProbe, RouteConfig};
use serde_json::{json, Value};

fn invalid(msg: impl Into<String>) -> RpcErrorObject {
    RpcErrorObject::new(error_codes::INVALID_PARAMS, msg)
}

pub fn dispatch() -> impl FnMut(&str, &Value) -> Option<Result<Value, RpcErrorObject>> {
    move |method, params| match method {
        "expose/export" => Some(handle_export(params)),
        "expose/load" => Some(handle_load(params)),
        "expose/upgrade" => Some(handle_upgrade(params)),
        "expose/unexpose" => Some(handle_unexpose(params)),
        "expose/repos" => Some(Ok(repos_json())),
        "expose/mechanism" => Some(Ok(
            serde_json::to_value(jobs_expose::mechanism::describe()).unwrap_or(Value::Null)
        )),
        "expose/editsReport" => Some(handle_edits(params)),
        "expose/status" => Some(handle_status(params)),
        "expose/sourceDiff" => Some(handle_source_diff(params)),
        "expose/markLocalBuild" => Some(handle_mark_local_build(params)),
        "expose/prompt" => Some(handle_prompt(params)),
        "expose/liveInfo" => Some(Ok(live_info())),
        "expose/sanitize" => Some(handle_sanitize(params)),
        "expose/patchPackage" => Some(handle_patch_package(params)),
        "expose/modelHint" => Some(Ok(
            serde_json::to_value(jobs_expose::model_hint()).unwrap_or(Value::Null)
        )),
        _ => None,
    }
}

/// A label a live edit of the exposed source can change and see answered back: the shipped value is
/// `shipped`. (Sandbox x01 edits it in `<root>/source`, lets the watcher rebuild, and reads it again.)
pub const LIVE_PROBE_LABEL: &str = "shipped";

fn live_info() -> Value {
    json!({
        "label": LIVE_PROBE_LABEL,
        "version": env!("CARGO_PKG_VERSION"),
        "exe": std::env::current_exe().ok().map(|p| p.to_string_lossy().to_string()),
        "live": jobs_expose::registry::live(),
        "liveMark": jobs_expose::registry::live_mark(),
    })
}

/// The breakage reports' redaction pass (`jobs_incident::sanitize::Redactor`) over every text, with one
/// placeholder numbering across them all.
/// The machine folders the caller knows (home, workspace, storage) are replaced literally, on top of the process
/// environment's.
pub fn redact_all_with_roots(texts: &[String], roots: &[String]) -> Vec<String> {
    let mut red = jobs_incident::sanitize::Redactor::with_roots(
        jobs_incident::sanitize::KnownValues::default(),
        roots,
    );
    texts.iter().map(|t| red.redact(t)).collect()
}

fn handle_sanitize(params: &Value) -> Result<Value, RpcErrorObject> {
    let texts: Vec<String> = params
        .get("texts")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("an array 'texts' param is required"))?
        .iter()
        .map(|t| t.as_str().unwrap_or_default().to_string())
        .collect();
    let roots: Vec<String> = params
        .get("roots")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|r| r.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    // Caveat 8: `source: true` is the patch package's own pass (source-code mode, the person's hosts and repos as `known`), for what goes
    // to and comes back from the model that writes the patch note.
    if params.get("source").and_then(Value::as_bool) == Some(true) {
        let mut red =
            jobs_incident::sanitize::Redactor::with_roots(known_hosts_repos(params), &roots)
                .for_source();
        return Ok(json!({ "texts": texts.iter().map(|t| red.redact(t)).collect::<Vec<_>>() }));
    }
    Ok(json!({ "texts": redact_all_with_roots(&texts, &roots) }))
}

/// `known: {hosts, repos}`: the person's own hosts and repos (from their settings), redacted literally whatever their suffix.
fn known_hosts_repos(params: &Value) -> jobs_incident::sanitize::KnownValues {
    let list = |key: &str| -> Vec<String> {
        params
            .get("known")
            .and_then(|k| k.get(key))
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| s.len() >= 3)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default()
    };
    jobs_incident::sanitize::KnownValues {
        hosts: list("hosts"),
        repos: list("repos"),
        ..Default::default()
    }
}

/// `{home, root?}` -> the paths. `home` must be absolute: nothing here guesses a
/// home (the extension resolves it with `os.homedir()` for Windows and macOS).
pub fn paths_from(params: &Value) -> Result<Paths, RpcErrorObject> {
    let home = params
        .get("home")
        .and_then(Value::as_str)
        .filter(|h| !h.is_empty())
        .ok_or_else(|| invalid("a string 'home' param is required"))?;
    let home = Path::new(home);
    if !home.is_absolute() {
        return Err(invalid("'home' must be an absolute path"));
    }
    Ok(
        match params
            .get("root")
            .and_then(Value::as_str)
            .filter(|r| !r.is_empty())
        {
            Some(root) if Path::new(root).is_absolute() => Paths::with_root(home, Path::new(root)),
            Some(_) => return Err(invalid("'root' must be an absolute path")),
            None => Paths::for_home(home),
        },
    )
}

/// The per-repo profile a probe supports, in the shape of `repos/<owner>__<repo>.md`.
pub fn profile_from_probe(p: &RepoProbe) -> RepoProfile {
    let mut stack = p.languages.join(", ");
    if !p.frameworks.is_empty() {
        if stack.is_empty() {
            stack = p.frameworks.join(", ");
        } else {
            stack.push_str(&format!(" ({})", p.frameworks.join(", ")));
        }
    }
    RepoProfile {
        repo: p.repo.clone(),
        stack,
        build: p.build_command.clone().unwrap_or_default(),
        test: p.test_command.clone().unwrap_or_default(),
        lint: p.lint_command.clone().unwrap_or_default(),
        conventions: vec![
            "Match the style and structure of the code around your change.".to_string(),
            "A change is done when the test command exits 0 on the branch.".to_string(),
            "Keep changes small and focused: one concern per pull request.".to_string(),
        ],
        notes: if p.evidence.is_empty() {
            String::new()
        } else {
            format!(
                "Detected from the repo's own files:\n{}",
                p.evidence
                    .iter()
                    .map(|e| format!("- {e}"))
                    .collect::<Vec<_>>()
                    .join("\n")
            )
        },
    }
}

pub fn entry_from_config(c: &RepoConfig) -> RepoEntry {
    RepoEntry {
        name: c.name.clone(),
        path: c.path.clone(),
        path_prefixes: c.path_prefixes.clone(),
        labels: c.labels.clone(),
        keywords: c.keywords.clone(),
        depends_on: c.depends_on.clone(),
        ..RepoEntry::default()
    }
}

fn config_from_entry(e: &RepoEntry) -> RepoConfig {
    RepoConfig {
        name: e.name.clone(),
        path: e.path.clone(),
        path_prefixes: e.path_prefixes.clone(),
        labels: e.labels.clone(),
        keywords: e.keywords.clone(),
        depends_on: e.depends_on.clone(),
    }
}

/// The routing config to use: when an exposed `repos.json` lists repos it is the
/// single source of truth and replaces `base` (the `jobs.routing.repos`
/// setting); otherwise `base` is used as it came.
pub fn effective_route_config(base: Option<RouteConfig>) -> Option<RouteConfig> {
    match jobs_expose::registry::repos_config() {
        Some(m) if !m.repos.is_empty() => Some(RouteConfig {
            repos: m.repos.iter().map(config_from_entry).collect(),
            default_repo: m
                .default_repo
                .clone()
                .or_else(|| base.and_then(|b| b.default_repo)),
        }),
        _ => base,
    }
}

fn export_input(params: &Value) -> Result<ExportInput, RpcErrorObject> {
    let version = params
        .get("version")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| invalid("a string 'version' param is required"))?
        .to_string();
    let seed: RouteConfig = match params.get("routeConfig") {
        Some(v) if !v.is_null() => serde_json::from_value(v.clone())
            .map_err(|e| invalid(format!("'routeConfig' is malformed: {e}")))?,
        _ => RouteConfig::default(),
    };
    let mut profiles = Vec::new();
    for r in &seed.repos {
        if let Some(dir) = r.path.as_deref().filter(|d| Path::new(d).is_dir()) {
            profiles.push(profile_from_probe(&probe(&r.name, Path::new(dir))));
        }
    }
    Ok(ExportInput {
        version,
        repos: ReposConfig {
            default_repo: seed.default_repo.clone(),
            repos: seed.repos.iter().map(entry_from_config).collect(),
        },
        profiles,
    })
}

fn load_json(paths: &Paths, enabled: bool) -> Value {
    serde_json::to_value(folder::load(paths, enabled)).unwrap_or(Value::Null)
}

/// Whether the extension runs this sidecar from the exposed source (`live` param of `expose/load`).
fn live_param(params: &Value) -> bool {
    params.get("live").and_then(Value::as_bool).unwrap_or(false)
}

fn handle_export(params: &Value) -> Result<Value, RpcErrorObject> {
    let paths = paths_from(params)?;
    let input = export_input(params)?;
    match folder::export(&paths, &input) {
        Ok(report) => Ok(json!({
            "ok": true,
            "report": report,
            "source": install_source(&paths, params, true),
            "load": load_json(&paths, true),
        })),
        Err(e) => Ok(json!({ "ok": false, "error": e })),
    }
}

/// Write the packaged source (`sourceDir`) into the exposed folder. `replace` is true after a
/// backup was made (export, upgrade); false only fills in a missing copy. `null` without `sourceDir`.
fn install_source(paths: &Paths, params: &Value, replace: bool) -> Value {
    let Some(dir) = params
        .get("sourceDir")
        .and_then(Value::as_str)
        .filter(|d| !d.is_empty())
    else {
        return Value::Null;
    };
    if !replace && jobs_expose::source::is_installed(paths) {
        return Value::Null;
    }
    match jobs_expose::source::install(paths, Path::new(dir)) {
        Ok(n) => json!({ "files": n }),
        Err(e) => json!({ "error": e }),
    }
}

fn handle_source_diff(params: &Value) -> Result<Value, RpcErrorObject> {
    let paths = paths_from(params)?;
    if !jobs_expose::source::is_installed(&paths) {
        return Ok(json!({ "present": false, "count": 0 }));
    }
    match jobs_expose::source::write_patch(&paths) {
        Ok(Some((file, p))) => Ok(json!({
            "present": true,
            "count": p.changes.len(),
            "changes": p.changes,
            "sha256": p.sha256,
            "path": file,
        })),
        Ok(None) => Ok(json!({ "present": true, "count": 0 })),
        Err(e) => Ok(json!({ "present": true, "error": e })),
    }
}

fn handle_patch_package(params: &Value) -> Result<Value, RpcErrorObject> {
    let paths = paths_from(params)?;
    if !jobs_expose::source::is_installed(&paths) {
        return Ok(json!({ "present": false, "count": 0 }));
    }
    let input = jobs_expose::patch::PatchInput {
        note: params
            .get("note")
            .and_then(Value::as_str)
            .map(str::to_string),
        results: params
            .get("results")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|r| {
                        Some(jobs_expose::patch::ResultFile {
                            name: r.get("name")?.as_str()?.to_string(),
                            text: r.get("text")?.as_str()?.to_string(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default(),
    };
    // One Redactor for the whole package, so a value is the same placeholder wherever it recurs. Source mode: the patch is code and must
    // still compile and pass its tests once applied (a member chain like `this.store.all` is not a host, `ABC-1` is a fixture).
    // `known`: the person's own hosts and repos (from their J.O.B.S settings), redacted literally whatever their suffix.
    let mut red = jobs_incident::sanitize::Redactor::new(known_hosts_repos(params)).for_source();
    match jobs_expose::patch::build(&paths, &input, &mut |t| red.redact(t)) {
        Ok(Some(r)) => Ok(json!({ "present": true, "count": r.changed.len(), "package": r })),
        Ok(None) => Ok(json!({ "present": true, "count": 0 })),
        Err(e) => Ok(json!({ "present": true, "error": e })),
    }
}

fn handle_mark_local_build(params: &Value) -> Result<Value, RpcErrorObject> {
    let paths = paths_from(params)?;
    let local = params
        .get("localVersion")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| invalid("a string 'localVersion' param is required"))?;
    let shipped = folder::shipped_version(&paths).unwrap_or_default();
    match jobs_expose::source::mark_local_build(&paths, &shipped, local) {
        Ok(lb) => Ok(json!({ "ok": true, "localBuild": lb })),
        Err(e) => Ok(json!({ "ok": false, "error": e })),
    }
}

fn handle_load(params: &Value) -> Result<Value, RpcErrorObject> {
    let paths = paths_from(params)?;
    let enabled = params
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let report = folder::load_live(&paths, enabled, live_param(params));
    // Incident reports say "LIVE: running from exposed source" with the hash of the edits (or stop saying it).
    jobs_incident::report::set_live_mark(jobs_expose::registry::live_mark());
    Ok(serde_json::to_value(report).unwrap_or(Value::Null))
}

fn handle_upgrade(params: &Value) -> Result<Value, RpcErrorObject> {
    let paths = paths_from(params)?;
    let input = export_input(params)?;
    if !folder::is_exposed(&paths) {
        return Ok(json!({ "status": "not-exposed" }));
    }
    match folder::upgrade(&paths, &input) {
        Ok(None) => Ok(json!({
            "status": "unchanged",
            "source": install_source(&paths, params, false),
            "load": load_json(&paths, true),
        })),
        Ok(Some(report)) => Ok(json!({
            "status": "upgraded",
            "report": report,
            "source": install_source(&paths, params, true),
            "load": load_json(&paths, true),
        })),
        Err(e) => Ok(json!({
            "status": "backup-failed",
            "error": e,
            "load": load_json(&paths, true),
        })),
    }
}

/// The repos of the exposed `repos.json`, in the shape of one `jobs.routing.repos`
/// entry; `exposed` is false (and `repos` empty) when no exposed mapping is loaded.
fn repos_json() -> Value {
    match jobs_expose::registry::repos_config() {
        Some(m) if !m.repos.is_empty() => json!({
            "exposed": true,
            "defaultRepo": m.default_repo,
            "repos": m.repos.iter().map(|e| json!({
                "name": e.name,
                "path": e.path,
                "pathPrefixes": e.path_prefixes,
                "labels": e.labels,
                "keywords": e.keywords,
                "dependsOn": e.depends_on,
                "codeWrittenBy": e.code_written_by,
            })).collect::<Vec<_>>(),
        }),
        _ => json!({ "exposed": false, "defaultRepo": Value::Null, "repos": [] }),
    }
}

fn handle_unexpose(params: &Value) -> Result<Value, RpcErrorObject> {
    let paths = paths_from(params)?;
    match folder::unexpose(&paths) {
        Ok(backup) => Ok(json!({ "ok": true, "backup": backup })),
        Err(e) => Ok(json!({ "ok": false, "error": e })),
    }
}

fn handle_edits(params: &Value) -> Result<Value, RpcErrorObject> {
    let paths = paths_from(params)?;
    Ok(json!({
        "markdown": folder::export_edits_markdown(&paths),
        "count": folder::edits(&paths).len(),
    }))
}

fn handle_status(params: &Value) -> Result<Value, RpcErrorObject> {
    let paths = paths_from(params)?;
    Ok(json!({
        "root": paths.root,
        "exposed": folder::is_exposed(&paths),
        "version": folder::shipped_version(&paths),
        "edited": folder::edits(&paths).iter().map(|e| e.file.clone()).collect::<Vec<_>>(),
        "source": jobs_expose::source::status(&paths),
    }))
}

fn handle_prompt(params: &Value) -> Result<Value, RpcErrorObject> {
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("a string 'id' param is required"))?;
    let def =
        jobs_expose::prompts::def(id).ok_or_else(|| invalid(format!("unknown prompt '{id}'")))?;
    let over = jobs_expose::registry::override_template(id);
    Ok(json!({
        "overridden": over.is_some(),
        "template": over.unwrap_or_else(|| def.template.to_string()),
    }))
}

/// Put an approved repo proposal into the exposed folder (`repos.json` and
/// `repos/<owner>__<repo>.md`), and, when the checkout is at `repo_dir`, into
/// the repo's `AGENTS.md` managed block so the coding agent reads the profile.
/// `Ok(None)` when no exposed folder is loaded (nothing is written anywhere).
pub fn land_proposal(
    repo: &str,
    repo_dir: Option<&Path>,
    p: &RepoProbe,
) -> Result<Option<LandedProposal>, String> {
    let Some(paths) = jobs_expose::registry::paths() else {
        return Ok(None);
    };
    let profile = profile_from_probe(p);
    let entry = RepoEntry {
        name: repo.to_string(),
        path: repo_dir.map(|d| d.to_string_lossy().to_string()),
        ..RepoEntry::default()
    };
    let added = folder::add_repo(&paths, &entry, &profile)?;
    // Reload so this process routes with the new mapping straight away.
    let _ = folder::load(&paths, true);
    let mut agents_md = None;
    if let Some(dir) = repo_dir.filter(|d| d.is_dir()) {
        let written = jobs_context::instructions::apply_repo_with_profile(
            dir,
            true,
            None,
            &profile.block_lines(),
        )
        .map_err(|e| format!("could not write {}: {e}", dir.display()))?;
        agents_md = Some(written);
    }
    Ok(Some(LandedProposal {
        added,
        agents_md,
        root: paths.root,
    }))
}

pub struct LandedProposal {
    pub added: folder::AddRepoOutcome,
    pub agents_md: Option<Vec<String>>,
    pub root: PathBuf,
}

/// The exposed profile lines for the repo checked out at `dir`, if one is loaded:
/// matched by the `path` in `repos.json`, else by the folder name against the
/// repo's short name. Empty when nothing is exposed or nothing matches.
pub fn profile_lines_for_dir(dir: &Path) -> Vec<String> {
    let norm = |p: &Path| {
        p.canonicalize()
            .unwrap_or_else(|_| p.to_path_buf())
            .to_string_lossy()
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_ascii_lowercase()
    };
    let target = norm(dir);
    let folder = dir
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let mut name: Option<String> = None;
    if let Some(cfg) = jobs_expose::registry::repos_config() {
        name = cfg
            .repos
            .iter()
            .find(|r| {
                r.path
                    .as_deref()
                    .is_some_and(|p| norm(Path::new(p)) == target)
            })
            .map(|r| r.name.clone());
    }
    let profile = match name {
        Some(n) => jobs_expose::registry::profile_for(&n),
        None => jobs_expose::registry::profile_for(&folder),
    };
    let Some(profile) = profile else {
        return Vec::new();
    };
    let mut lines = profile.block_lines();
    if let Some(e) =
        jobs_expose::registry::repos_config().and_then(|c| c.find(&profile.repo).cloned())
    {
        lines.push(format!(
            "- Code is written by: {}",
            if e.code_written_by == jobs_expose::config::WRITTEN_BY_LOCAL {
                "the local developer agent (E2), reviewed by a person"
            } else {
                "the GitHub Copilot coding agent"
            }
        ));
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    include!("../tests/support/scratch.rs");

    fn tmp(name: &str) -> PathBuf {
        let d = scratch_register(
            std::env::temp_dir().join(format!("jobs-expose-rpc-{}-{name}", std::process::id())),
        );
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn export_seeds_repos_and_profiles_and_the_profile_reaches_the_repos_agents_md_block() {
        let home = tmp("home");
        let repo = tmp("web");
        fs::write(
            repo.join("package.json"),
            r#"{"scripts":{"test":"vitest run","build":"vite build"},"devDependencies":{"vitest":"1"}}"#,
        )
        .unwrap();
        let mut d = dispatch();
        let out = d(
            "expose/export",
            &json!({
                "home": home.to_string_lossy(),
                "version": "0.1.0",
                "routeConfig": {"repos": [{"name": "acme/web", "path": repo.to_string_lossy(), "labels": ["web"]}]},
            }),
        )
        .unwrap()
        .unwrap();
        assert_eq!(out["ok"], true, "{out}");
        assert_eq!(out["load"]["status"], "loaded");
        assert_eq!(out["load"]["repos"], 1);
        let root = home.join(".copilot").join("jobs");
        assert!(fs::read_to_string(root.join("repos.json"))
            .unwrap()
            .contains("acme/web"));
        let profile = fs::read_to_string(root.join("repos/acme__web.md")).unwrap();
        assert!(profile.contains("test: npm test"), "{profile}");

        // The profile flows into the repo's D4 managed block (plan shows it, apply writes it).
        let plan =
            crate::agentsmd_rpc::handle_plan(&json!({"repoPath": repo.to_string_lossy()})).unwrap();
        let diff = plan["files"][0]["diff"].to_string();
        assert!(
            diff.contains("Repo profile (J.O.B.S exposed config)"),
            "{diff}"
        );
        crate::agentsmd_rpc::handle_apply(
            &json!({"repoPath": repo.to_string_lossy(), "approved": true}),
        )
        .unwrap();
        let agents = fs::read_to_string(repo.join("AGENTS.md")).unwrap();
        assert!(
            agents.contains("- Test: `npm test`")
                && agents.contains(
                    "Code is written by: the local developer agent (E2), reviewed by a person"
                ),
            "{agents}"
        );

        // status / unchanged upgrade / edits report / reset
        let st = d("expose/status", &json!({"home": home.to_string_lossy()}))
            .unwrap()
            .unwrap();
        assert_eq!(st["exposed"], true);
        let up = d(
            "expose/upgrade",
            &json!({"home": home.to_string_lossy(), "version": "0.1.0"}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(up["status"], "unchanged");
        let rep = d(
            "expose/editsReport",
            &json!({"home": home.to_string_lossy()}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(rep["count"], 0);
        let reset = d("expose/unexpose", &json!({"home": home.to_string_lossy()}))
            .unwrap()
            .unwrap();
        assert_eq!(reset["ok"], true);
        assert!(
            !root.join("manifest.json").exists(),
            "unexpose clears the folder once the backup is whole"
        );
        // A relative home is refused rather than guessed.
        assert!(d("expose/status", &json!({"home": "relative"}))
            .unwrap()
            .is_err());
        jobs_expose::registry::clear();
        let _ = fs::remove_dir_all(&home);
        let _ = fs::remove_dir_all(&repo);
    }
    #[test]
    fn export_writes_the_packaged_source_and_source_diff_and_local_build_answer_for_it() {
        let home = tmp("src-home");
        let pkg = tmp("src-pkg");
        fs::write(pkg.join("Cargo.toml"), "[workspace]\n").unwrap();
        let mut d = dispatch();
        let h = home.to_string_lossy().to_string();
        let out = d(
            "expose/export",
            &json!({"home": h, "version": "1.0.0", "sourceDir": pkg.to_string_lossy()}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(out["ok"], true, "{out}");
        assert_eq!(out["source"]["files"], 1);
        let root = home.join(".copilot").join("jobs");
        assert!(
            root.join("source/Cargo.toml").is_file()
                && root.join(".shipped/source/Cargo.toml").is_file()
        );
        // Nothing edited: no patch file.
        let none = d("expose/sourceDiff", &json!({"home": h}))
            .unwrap()
            .unwrap();
        assert_eq!(
            (none["present"].clone(), none["count"].clone()),
            (json!(true), json!(0))
        );
        fs::write(
            root.join("source/Cargo.toml"),
            "[workspace]\nresolver = \"2\"\n",
        )
        .unwrap();
        let diff = d("expose/sourceDiff", &json!({"home": h}))
            .unwrap()
            .unwrap();
        assert_eq!(diff["count"], 1, "{diff}");
        let sha = diff["sha256"].as_str().unwrap().to_string();
        assert!(root.join("my-source-edits.patch").is_file());
        let lb = d(
            "expose/markLocalBuild",
            &json!({"home": h, "localVersion": "1.0.0-local.1"}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(lb["localBuild"]["patchSha256"], sha.as_str());
        let st = d("expose/status", &json!({"home": h})).unwrap().unwrap();
        assert_eq!(st["source"]["editedFiles"], 1);
        assert_eq!(st["source"]["localBuild"]["localVersion"], "1.0.0-local.1");
        // A new VSIX version replaces the source after a backup that keeps the edit as a patch.
        let up = d(
            "expose/upgrade",
            &json!({"home": h, "version": "1.1.0", "sourceDir": pkg.to_string_lossy()}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(up["status"], "upgraded", "{up}");
        assert_eq!(up["source"]["files"], 1);
        assert!(up["report"]["backup"]["edited"]
            .to_string()
            .contains("source/"));
        assert_eq!(
            fs::read_to_string(root.join("source/Cargo.toml")).unwrap(),
            "[workspace]\n"
        );
        // A relative or missing 'sourceDir' is reported, never guessed.
        let bad = d(
            "expose/upgrade",
            &json!({"home": h, "version": "1.2.0", "sourceDir": "/no/such/dir"}),
        )
        .unwrap()
        .unwrap();
        assert!(bad["source"]["error"].is_string(), "{bad}");
        jobs_expose::registry::clear();
        let _ = fs::remove_dir_all(&home);
        let _ = fs::remove_dir_all(&pkg);
    }

    #[test]
    fn repos_and_mechanism_answer_from_the_exposed_files_only_while_exposed() {
        let home = tmp("repos-mech");
        let mut d = dispatch();
        // Nothing exposed: no repos, the built-in mechanism.
        jobs_expose::registry::clear();
        let none = d("expose/repos", &json!({})).unwrap().unwrap();
        assert_eq!(none["exposed"], false);
        assert_eq!(none["repos"], json!([]));
        let paths = Paths::for_home(&home);
        folder::export(
            &paths,
            &ExportInput {
                version: "0.1.0".into(),
                repos: ReposConfig {
                    default_repo: None,
                    repos: vec![RepoEntry {
                        name: "acme/lib".into(),
                        path: Some("/r/lib".into()),
                        code_written_by: jobs_expose::config::WRITTEN_BY_LOCAL.into(),
                        ..RepoEntry::default()
                    }],
                },
                profiles: Vec::new(),
            },
        )
        .unwrap();
        folder::load(&paths, true);
        let on = d("expose/repos", &json!({})).unwrap().unwrap();
        assert_eq!(on["exposed"], true);
        assert_eq!(on["repos"][0]["name"], "acme/lib");
        assert_eq!(on["repos"][0]["path"], "/r/lib");
        let m = d("expose/mechanism", &json!({})).unwrap().unwrap();
        assert_eq!(m["exposed"], true);
        assert_eq!(m["repos"][0]["codeDestination"], "local");
        jobs_expose::registry::clear();
        let _ = fs::remove_dir_all(&home);
    }
}
