//! The loaded overrides, per thread.
//!
//! The sidecar serves its RPCs on one thread, so a thread-local is the process's
//! single registry in production and gives every test its own, which keeps a
//! test that installs an override from leaking into the others.
//!
//! The registry holds only *content* that the folder loader already validated:
//! prompt templates, the role->model map, the repo mapping and the repo profiles.
//! It carries no switch that touches a safety rule; those are compiled elsewhere
//! and never read from here.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::config::{ModelsConfig, RepoProfile, ReposConfig};
use crate::folder::Paths;

/// A file the user edited that J.O.B.S is now running from, with its hash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OverrideRef {
    pub file: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Warning {
    pub file: String,
    pub problem: String,
}

/// "Expose goes live": the running J.O.B.S is the exposed source (the extension launches a build of
/// `<root>/source`). Carried so the trace, incident reports and `submission.md` can say so, with the hash
/// of the user's edits at the time the folder was loaded.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LiveInfo {
    #[serde(rename = "diffSha256")]
    pub diff_sha256: String,
    #[serde(rename = "editedFiles")]
    pub edited_files: usize,
}

/// The label every surface shows while the exposed source is what runs.
pub const LIVE_LABEL: &str = "LIVE: running from exposed source";
/// The trace's `overrides` entry for a live run (its `sha256` is the diff hash).
pub const LIVE_REF_FILE: &str = "source/ (LIVE: running from exposed source)";

#[derive(Debug, Clone, Default)]
pub struct State {
    pub live: Option<LiveInfo>,
    pub root: Option<PathBuf>,
    pub paths: Option<Paths>,
    pub templates: BTreeMap<String, String>,
    pub refs: Vec<OverrideRef>,
    pub warnings: Vec<Warning>,
    pub models: Option<ModelsConfig>,
    pub repos: Option<ReposConfig>,
    /// by repo name as written in the profile's front matter
    pub profiles: BTreeMap<String, RepoProfile>,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
    static ROLE: RefCell<Option<String>> = const { RefCell::new(None) };
    static REPO: RefCell<Option<String>> = const { RefCell::new(None) };
}

pub fn install(state: State) {
    STATE.with(|s| *s.borrow_mut() = state);
}

pub fn clear() {
    install(State::default());
    set_repo(None);
}

pub fn override_template(id: &str) -> Option<String> {
    STATE.with(|s| s.borrow().templates.get(id).cloned())
}

/// Every edited file the sidecar is running from (prompts, models, repo files).
pub fn active_overrides() -> Vec<OverrideRef> {
    STATE.with(|s| {
        let s = s.borrow();
        let mut refs = s.refs.clone();
        if let Some(l) = &s.live {
            // The bridge from a run back to the source it ran: the hash of the edits at load time.
            refs.push(OverrideRef {
                file: LIVE_REF_FILE.to_string(),
                sha256: l.diff_sha256.clone(),
            });
        }
        refs
    })
}

/// Is this process the exposed source running live? (`None` when not.)
pub fn live() -> Option<LiveInfo> {
    STATE.with(|s| s.borrow().live.clone())
}

/// `LIVE: running from exposed source (diff sha256 <64 hex>)`, or `None` when not live.
pub fn live_mark() -> Option<String> {
    live().map(|l| format!("{LIVE_LABEL} (diff sha256 {})", l.diff_sha256))
}

pub fn warnings() -> Vec<Warning> {
    STATE.with(|s| s.borrow().warnings.clone())
}

/// The folder paths the loaded overrides came from.
pub fn paths() -> Option<Paths> {
    STATE.with(|s| s.borrow().paths.clone())
}

pub fn root() -> Option<PathBuf> {
    STATE.with(|s| s.borrow().root.clone())
}

/// Is an exposed folder loaded?
pub fn is_active() -> bool {
    STATE.with(|s| s.borrow().root.is_some())
}

pub fn repos_config() -> Option<ReposConfig> {
    STATE.with(|s| s.borrow().repos.clone())
}

pub fn models_config() -> Option<ModelsConfig> {
    STATE.with(|s| s.borrow().models.clone())
}

pub fn profile_for(repo: &str) -> Option<RepoProfile> {
    STATE.with(|s| {
        s.borrow()
            .profiles
            .values()
            .find(|p| crate::config::same_repo(&p.repo, repo))
            .cloned()
    })
}

pub fn set_role(role: &str) {
    ROLE.with(|r| *r.borrow_mut() = Some(role.to_string()));
}

pub fn set_repo(repo: Option<&str>) {
    REPO.with(|r| *r.borrow_mut() = repo.map(str::to_string));
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
pub struct ModelHint {
    pub role: Option<String>,
    pub repo: Option<String>,
    /// A concrete model to ask for; `None` is "the user's pick".
    pub model: Option<String>,
    /// The model role the call belongs to (`summarize`, `light`, `development`); `None` for the wizard probe.
    pub model_role: Option<String>,
    /// Where `model` came from: `repo`, `prompt` (its own models.json entry), `role` (models.json) or `default` (built in).
    pub source: Option<String>,
}

/// The model the next model call should use: the current repo's own `model`, else the prompt's own entry in models.json,
/// else its model role's entry (the built-in default when no folder is exposed), else nothing (user's pick). A call made
/// with no prompt rendered first (the writer and the checkers build their own) is a `development` call.
pub fn model_hint() -> ModelHint {
    let role = ROLE.with(|r| r.borrow().clone());
    let repo = REPO.with(|r| r.borrow().clone());
    let model_role: Option<&'static str> = match role.as_deref() {
        Some(id) => crate::prompts::model_role_of(id),
        None => Some("development"),
    };
    let (model, source) = STATE.with(|s| {
        let s = s.borrow();
        let from_repo = repo.as_deref().and_then(|name| {
            s.repos.as_ref()?.find(name)?.model.clone().filter(|m| {
                !m.trim().is_empty() && !m.eq_ignore_ascii_case(crate::config::USER_PICK)
            })
        });
        if let Some(m) = from_repo {
            return (Some(m), Some("repo"));
        }
        if let Some(m) = role
            .as_deref()
            .and_then(|r| s.models.as_ref()?.model_for(r))
        {
            return (Some(m), Some("prompt"));
        }
        let Some(mr) = model_role else {
            return (None, None);
        };
        match s.models.as_ref() {
            Some(cfg) => (cfg.model_for_model_role(mr), Some("role")),
            None => (
                ModelsConfig::shipped().model_for_model_role(mr),
                Some("default"),
            ),
        }
    });
    ModelHint {
        role,
        repo,
        model,
        model_role: model_role.map(str::to_string),
        source: source.map(str::to_string),
    }
}

/// Forget the prompt noted by the last render, so a call that renders none is a plain `development` call (the sidecar does
/// this at the start of every request).
pub fn clear_role() {
    ROLE.with(|r| *r.borrow_mut() = None);
}
