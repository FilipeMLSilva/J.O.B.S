//! The JSON and markdown files of the exposed folder that carry configuration:
//! `models.json`, `repos.json` and `repos/<owner>__<repo>.md`. Parsing is strict
//! and returns a plain-words problem, which the loader turns into a visible
//! warning that names the file; the built-in value is used for that file only.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::prompts::PROMPTS;

pub const SCHEMA_VERSION: u64 = 1;
pub const USER_PICK: &str = "user-pick";
pub const WRITTEN_BY_CODING_AGENT: &str = "coding-agent";
pub const WRITTEN_BY_LOCAL: &str = "local";

/// The three model roles. A prompt belongs to exactly one (`prompts::model_role_of`).
pub const MODEL_ROLES: [&str; 3] = ["summarize", "light", "development"];

/// The model each role asks for until `models.json` or a setting says otherwise. The ids at work are probed, never assumed
/// (extension/src/models).
pub fn default_role_model(role: &str) -> &'static str {
    match role {
        "summarize" => "claude-haiku-5.5",
        "light" => "claude-haiku-5.5",
        _ => "claude-sonnet-5.5",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelsConfig {
    /// role (a prompt id) -> `user-pick` or a concrete model id/family/name.
    pub roles: BTreeMap<String, String>,
    /// model role (`summarize`, `light`, `development`) -> `user-pick` or a concrete model. A prompt's own entry in `roles` wins.
    #[serde(default)]
    pub role_models: BTreeMap<String, String>,
}

impl ModelsConfig {
    pub fn shipped() -> ModelsConfig {
        ModelsConfig {
            roles: PROMPTS
                .iter()
                .map(|p| (p.id.to_string(), USER_PICK.to_string()))
                .collect(),
            role_models: MODEL_ROLES
                .iter()
                .map(|r| (r.to_string(), default_role_model(r).to_string()))
                .collect(),
        }
    }
    pub fn to_json_text(&self) -> String {
        let v = json!({
            "version": SCHEMA_VERSION,
            "description": "models: the three model roles (summarize, light, development) -> model; these defaults apply even when the mechanism is not exposed. roles: one prompt -> model, which wins over its model role. \"user-pick\" means the model chosen in the Copilot Chat picker (or jobs.chat.model when the picker is on Auto). Put a concrete model id, family or name to pin a role. A repo's own \"model\" in repos.json wins over this file.",
            "models": self.role_models,
            "roles": self.roles,
        });
        serde_json::to_string_pretty(&v).expect("models serialize") + "\n"
    }
    /// The model for a model role (`summarize`, ...): the file's entry, else the built-in default. `None` is "the user's pick".
    pub fn model_for_model_role(&self, model_role: &str) -> Option<String> {
        let m = self
            .role_models
            .get(model_role)
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty())
            .unwrap_or_else(|| default_role_model(model_role).to_string());
        (!m.eq_ignore_ascii_case(USER_PICK)).then_some(m)
    }
    /// A concrete model for `role`, or `None` for "user's pick".
    pub fn model_for(&self, role: &str) -> Option<String> {
        self.roles
            .get(role)
            .map(|m| m.trim())
            .filter(|m| !m.is_empty() && !m.eq_ignore_ascii_case(USER_PICK))
            .map(str::to_string)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RepoEntry {
    pub name: String,
    pub path: Option<String>,
    pub path_prefixes: Vec<String>,
    pub labels: Vec<String>,
    pub keywords: Vec<String>,
    pub depends_on: Vec<String>,
    /// A concrete model for every call made for this repo; `None` is the user's pick.
    pub model: Option<String>,
    /// `local` (the E2 developer agent; the default, because a work GitHub Enterprise host has no `copilot`
    /// assignable actor) or `coding-agent` (the Copilot coding agent on GitHub, behind a capability probe).
    pub code_written_by: String,
    /// The role file under `agents/` that works this repo.
    pub agent: String,
}

impl Default for RepoEntry {
    fn default() -> Self {
        RepoEntry {
            name: String::new(),
            path: None,
            path_prefixes: Vec::new(),
            labels: Vec::new(),
            keywords: Vec::new(),
            depends_on: Vec::new(),
            model: None,
            code_written_by: WRITTEN_BY_LOCAL.to_string(),
            agent: "dev".to_string(),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReposConfig {
    pub default_repo: Option<String>,
    pub repos: Vec<RepoEntry>,
}

impl ReposConfig {
    pub fn to_json_text(&self) -> String {
        let v = json!({
            "version": SCHEMA_VERSION,
            "description": "Which repos a ticket can go to and which agent works them. When Expose Mechanism is on and this list is not empty it replaces the jobs.routing.repos setting (this file is the one source of truth); an empty list falls back to the setting.",
            "defaultRepo": self.default_repo,
            "repos": self.repos,
        });
        serde_json::to_string_pretty(&v).expect("repos serialize") + "\n"
    }
    pub fn find(&self, name: &str) -> Option<&RepoEntry> {
        self.repos.iter().find(|r| same_repo(&r.name, name))
    }
}

/// `owner/name` and the short `name` refer to the same repo when the short parts match
/// and either side has no owner.
pub fn same_repo(a: &str, b: &str) -> bool {
    if a.eq_ignore_ascii_case(b) {
        return true;
    }
    let short = |s: &str| s.rsplit('/').next().unwrap_or(s).to_ascii_lowercase();
    (!a.contains('/') || !b.contains('/')) && short(a) == short(b)
}

pub fn repo_file_stem(name: &str) -> String {
    name.replace('/', "__")
}

fn valid_repo_name(n: &str) -> bool {
    !n.is_empty()
        && n.len() <= 120
        && !n.contains("..")
        && !n.starts_with('/')
        && !n.ends_with('/')
        && n.matches('/').count() <= 1
        && n.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/'))
}

fn str_list(v: &Value, what: &str) -> Result<Vec<String>, String> {
    match v {
        Value::Null => Ok(Vec::new()),
        Value::Array(a) => a
            .iter()
            .map(|x| {
                x.as_str()
                    .map(str::to_string)
                    .ok_or_else(|| format!("{what} must be a list of text"))
            })
            .collect(),
        _ => Err(format!("{what} must be a list of text")),
    }
}

fn check_version(v: &Value) -> Result<(), String> {
    match v.get("version").and_then(Value::as_u64) {
        Some(SCHEMA_VERSION) => Ok(()),
        Some(n) => Err(format!(
            "version {n} is not supported (this J.O.B.S reads version {SCHEMA_VERSION})"
        )),
        None => Err("\"version\" is missing or not a number".to_string()),
    }
}

pub fn parse_models(text: &str) -> Result<ModelsConfig, String> {
    // Windows editors (Notepad, PowerShell's `Set-Content -Encoding UTF8`) save a byte order mark; JSON does not allow one.
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let v: Value = serde_json::from_str(text).map_err(|e| format!("not valid JSON: {e}"))?;
    check_version(&v)?;
    let roles = v
        .get("roles")
        .and_then(Value::as_object)
        .ok_or("\"roles\" must be an object of role -> model")?;
    let mut out = ModelsConfig::shipped();
    if let Some(models) = v.get("models") {
        let models = models
            .as_object()
            .ok_or("\"models\" must be an object of model role -> model")?;
        for (role, model) in models {
            if !MODEL_ROLES.contains(&role.as_str()) {
                return Err(format!(
                    "unknown model role '{role}' (model roles are: {})",
                    MODEL_ROLES.join(", ")
                ));
            }
            let m = model.as_str().ok_or_else(|| {
                format!("model role '{role}' must be text (\"user-pick\" or a model id)")
            })?;
            out.role_models.insert(role.clone(), m.trim().to_string());
        }
    }
    for (role, model) in roles {
        if !PROMPTS.iter().any(|p| p.id == role) {
            return Err(format!(
                "unknown role '{role}' (roles are: {})",
                PROMPTS.iter().map(|p| p.id).collect::<Vec<_>>().join(", ")
            ));
        }
        let m = model
            .as_str()
            .ok_or_else(|| format!("role '{role}' must be text (\"user-pick\" or a model id)"))?;
        out.roles.insert(role.clone(), m.trim().to_string());
    }
    Ok(out)
}

pub fn parse_repos(text: &str) -> Result<ReposConfig, String> {
    // Windows editors (Notepad, PowerShell's `Set-Content -Encoding UTF8`) save a byte order mark; JSON does not allow one.
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let v: Value = serde_json::from_str(text).map_err(|e| format!("not valid JSON: {e}"))?;
    check_version(&v)?;
    let default_repo = match v.get("defaultRepo") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.trim().is_empty() => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return Err("\"defaultRepo\" must be text or null".to_string()),
    };
    let list = v
        .get("repos")
        .and_then(Value::as_array)
        .ok_or("\"repos\" must be a list")?;
    let mut repos: Vec<RepoEntry> = Vec::new();
    for (i, r) in list.iter().enumerate() {
        let at = format!("repos[{i}]");
        let obj = r.as_object().ok_or(format!("{at} must be an object"))?;
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .ok_or(format!("{at}.name is required"))?;
        if !valid_repo_name(name) {
            return Err(format!(
                "{at}.name '{name}' is not a repo name (use owner/name; letters, digits, . _ - only)"
            ));
        }
        if repos.iter().any(|e| e.name.eq_ignore_ascii_case(name)) {
            return Err(format!("{at}.name '{name}' appears twice"));
        }
        let opt_str = |k: &str| -> Result<Option<String>, String> {
            match obj.get(k) {
                None | Some(Value::Null) => Ok(None),
                Some(Value::String(s)) if s.trim().is_empty() => Ok(None),
                Some(Value::String(s)) => Ok(Some(s.clone())),
                Some(_) => Err(format!("{at}.{k} must be text or null")),
            }
        };
        let list_of = |k: &str| str_list(obj.get(k).unwrap_or(&Value::Null), &format!("{at}.{k}"));
        let written = opt_str("codeWrittenBy")?.unwrap_or_else(|| WRITTEN_BY_LOCAL.into());
        if written != WRITTEN_BY_CODING_AGENT && written != WRITTEN_BY_LOCAL {
            return Err(format!(
                "{at}.codeWrittenBy must be \"coding-agent\" or \"local\", not '{written}'"
            ));
        }
        let agent = opt_str("agent")?.unwrap_or_else(|| "dev".into());
        if !agent
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        {
            return Err(format!(
                "{at}.agent '{agent}' must be a role file name such as \"dev\""
            ));
        }
        repos.push(RepoEntry {
            name: name.to_string(),
            path: opt_str("path")?,
            path_prefixes: list_of("pathPrefixes")?,
            labels: list_of("labels")?,
            keywords: list_of("keywords")?,
            depends_on: list_of("dependsOn")?,
            model: opt_str("model")?,
            code_written_by: written,
            agent,
        });
    }
    Ok(ReposConfig {
        default_repo,
        repos,
    })
}

/// What `repos/<owner>__<repo>.md` carries: the per-repo agent profile.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RepoProfile {
    pub repo: String,
    pub stack: String,
    pub build: String,
    pub test: String,
    pub lint: String,
    pub conventions: Vec<String>,
    pub notes: String,
}

impl RepoProfile {
    pub fn to_markdown(&self) -> String {
        let mut s = String::new();
        s.push_str("---\n");
        s.push_str(&format!("repo: {}\n", self.repo));
        s.push_str(&format!("stack: {}\n", self.stack));
        s.push_str(&format!("build: {}\n", self.build));
        s.push_str(&format!("test: {}\n", self.test));
        s.push_str(&format!("lint: {}\n", self.lint));
        s.push_str("---\n\n");
        s.push_str("## Conventions\n");
        for c in &self.conventions {
            s.push_str(&format!("- {c}\n"));
        }
        s.push_str("\n## Notes\n");
        s.push_str(self.notes.trim_end());
        s.push('\n');
        s
    }

    /// The lines the repo's `AGENTS.md` managed block carries for this profile
    /// (empty when the profile has nothing to say).
    pub fn block_lines(&self) -> Vec<String> {
        let mut l: Vec<String> = Vec::new();
        let kv = |k: &str, v: &str| (!v.trim().is_empty()).then(|| format!("- {k}: {}", v.trim()));
        l.extend(kv("Stack", &self.stack));
        let cmd =
            |k: &str, v: &str| (!v.trim().is_empty()).then(|| format!("- {k}: `{}`", v.trim()));
        l.extend(cmd("Build", &self.build));
        l.extend(cmd("Test", &self.test));
        l.extend(cmd("Lint", &self.lint));
        for c in &self.conventions {
            if !c.trim().is_empty() {
                l.push(format!("- {}", c.trim()));
            }
        }
        l
    }
}

pub fn parse_profile(stem: &str, text: &str) -> Result<RepoProfile, String> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = text.lines().map(|l| l.trim_end_matches('\r'));
    if lines.next().map(str::trim_end) != Some("---") {
        return Err("it must start with a '---' front matter block".to_string());
    }
    let mut p = RepoProfile::default();
    let mut closed = false;
    for line in lines.by_ref() {
        if line.trim_end() == "---" {
            closed = true;
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            let v = v.trim().to_string();
            match k.trim() {
                "repo" => p.repo = v,
                "stack" => p.stack = v,
                "build" => p.build = v,
                "test" => p.test = v,
                "lint" => p.lint = v,
                _ => {}
            }
        }
    }
    if !closed {
        return Err("the front matter is not closed with '---'".to_string());
    }
    if p.repo.is_empty() {
        return Err("the front matter has no 'repo:' line".to_string());
    }
    if repo_file_stem(&p.repo) != stem {
        return Err(format!(
            "its 'repo: {}' does not match the file name ({stem}.md)",
            p.repo
        ));
    }
    let mut section = "";
    let mut notes: Vec<&str> = Vec::new();
    for line in lines {
        let t = line.trim_end();
        if let Some(h) = t.strip_prefix("## ") {
            section = match h.trim() {
                "Conventions" => "conv",
                "Notes" => "notes",
                _ => "",
            };
            continue;
        }
        match section {
            "conv" => {
                if let Some(c) = t.strip_prefix("- ") {
                    p.conventions.push(c.trim().to_string());
                }
            }
            "notes" => notes.push(t),
            _ => {}
        }
    }
    p.notes = notes.join("\n").trim().to_string();
    Ok(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_repo_is_written_locally_unless_the_file_says_otherwise() {
        // J1: the work GitHub Enterprise host has no `copilot` assignable actor, so the coding agent is opt-in.
        assert_eq!(RepoEntry::default().code_written_by, WRITTEN_BY_LOCAL);
        let c = parse_repos(
            r#"{"version":1,"repos":[{"name":"acme/widget-app"},{"name":"acme/other","codeWrittenBy":"coding-agent"}]}"#,
        )
        .unwrap();
        assert_eq!(c.repos[0].code_written_by, WRITTEN_BY_LOCAL);
        assert_eq!(c.repos[1].code_written_by, WRITTEN_BY_CODING_AGENT);
    }
}
