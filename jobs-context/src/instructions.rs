//! D4: per-repo `AGENTS.md` and `.github/copilot-instructions.md`, generated
//! from what the repo itself shows (manifests, lockfiles, top-level layout)
//! and kept current by regenerating when that detection changes.
//!
//! The one rule this module exists to enforce: **it never overwrites a
//! person's file.** J.O.B.S owns exactly one marked block per file
//! (`<!-- jobs:start ... -->` to `<!-- jobs:end ... -->`); everything outside it
//! is preserved byte for byte, line endings included. So:
//!
//! - no file: `Create` (a title and the block);
//! - a file with no block (a personal or hand-written config): `Merge`, which
//!   appends the block after the existing content and changes nothing above it;
//! - a file with our block: `Update` rewrites the block only, or `Unchanged`;
//! - a block someone edited by hand (its body no longer matches the hash in
//!   its own marker), or markers that are duplicated, reordered or half
//!   deleted: `Conflict`, which is proposed in words and never written.
//!
//! Nothing is written without `approved`. The generator is deterministic and
//! offline: no model, no network, and it renders command names, never script
//! bodies, so a repo's scripts cannot leak into the file.

use std::fs;
use std::path::{Path, PathBuf};

use crate::cap::fnv_hex;

pub const GENERATOR_VERSION: &str = "v1";
const START_PREFIX: &str = "<!-- jobs:start";
const END_PREFIX: &str = "<!-- jobs:end";
const MAX_BLOCK_CHARS: usize = 8_000;
const REQUIRED_SECTIONS: [&str; 4] = [
    "## Project",
    "## Commands",
    "## Conventions",
    "## Boundaries",
];

const IGNORED_DIRS: [&str; 12] = [
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    "venv",
    "__pycache__",
    "coverage",
    "vendor",
    "bin",
    "obj",
    "tmp",
];

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RepoFacts {
    pub name: Option<String>,
    pub languages: Vec<String>,
    pub package_manager: Option<String>,
    pub frameworks: Vec<String>,
    /// (purpose, command), in a fixed order.
    pub commands: Vec<(String, String)>,
    pub top_dirs: Vec<String>,
    pub has_ci: bool,
    /// Lines from the exposed per-repo profile (`~/.copilot/jobs/repos/<owner>__<repo>.md`),
    /// written as a "Repo profile" section. Not part of the fingerprint: a profile
    /// edit never reads as a stale repo.
    pub profile: Vec<String>,
}

impl RepoFacts {
    /// The text the fingerprint is taken over. Changes exactly when detection does.
    pub fn canonical(&self) -> String {
        format!(
            "{GENERATOR_VERSION}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{}",
            self.name,
            self.languages,
            self.package_manager,
            self.frameworks,
            self.commands,
            self.top_dirs,
            self.has_ci
        )
    }
    pub fn fingerprint(&self) -> String {
        fnv_hex(&self.canonical())
    }
}

fn push_unique(v: &mut Vec<String>, s: &str) {
    if !v.iter().any(|x| x == s) {
        v.push(s.to_string());
    }
}

/// A name that is safe to print: short, no path separators beyond a scope slash.
fn clean_name(raw: &str) -> Option<String> {
    let ok = !raw.is_empty()
        && raw.chars().count() <= 64
        && !raw.starts_with('/')
        && raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '@' | '/' | '.' | '_' | '-'));
    ok.then(|| raw.to_string())
}

fn read(dir: &Path, rel: &str) -> Option<String> {
    fs::read_to_string(dir.join(rel)).ok()
}

fn exists(dir: &Path, rel: &str) -> bool {
    dir.join(rel).exists()
}

fn toml_name(text: &str) -> Option<String> {
    let mut in_package = false;
    for line in text.lines() {
        let t = line.trim();
        if t.starts_with('[') {
            in_package = t == "[package]" || t == "[project]";
            continue;
        }
        if in_package {
            if let Some(rest) = t.strip_prefix("name") {
                let v = rest
                    .trim_start()
                    .strip_prefix('=')?
                    .trim()
                    .trim_matches('"');
                return clean_name(v);
            }
        }
    }
    None
}

/// Read what the repo at `dir` shows about itself.
pub fn detect(dir: &Path) -> RepoFacts {
    let mut f = RepoFacts::default();

    if let Some(text) = read(dir, "package.json") {
        let v: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
        push_unique(&mut f.languages, "JavaScript");
        f.name = v["name"].as_str().and_then(clean_name);
        let pm = if exists(dir, "pnpm-lock.yaml") {
            "pnpm"
        } else if exists(dir, "yarn.lock") {
            "yarn"
        } else if exists(dir, "bun.lockb") {
            "bun"
        } else {
            "npm"
        };
        f.package_manager = Some(pm.to_string());
        let mut deps: Vec<String> = Vec::new();
        for key in ["dependencies", "devDependencies"] {
            if let Some(o) = v[key].as_object() {
                deps.extend(o.keys().cloned());
            }
        }
        if exists(dir, "tsconfig.json") || deps.iter().any(|d| d == "typescript") {
            push_unique(&mut f.languages, "TypeScript");
        }
        let known = [
            ("react", "React"),
            ("next", "Next.js"),
            ("vue", "Vue"),
            ("@angular/core", "Angular"),
            ("svelte", "Svelte"),
            ("express", "Express"),
            ("vite", "Vite"),
            ("tailwindcss", "Tailwind CSS"),
            ("jest", "Jest"),
            ("vitest", "Vitest"),
            ("mocha", "Mocha"),
            ("@playwright/test", "Playwright"),
            ("eslint", "ESLint"),
            ("prettier", "Prettier"),
        ];
        for (dep, label) in known {
            if deps.iter().any(|d| d == dep) {
                push_unique(&mut f.frameworks, label);
            }
        }
        if let Some(scripts) = v["scripts"].as_object() {
            for (purpose, script) in [
                ("Install", ""),
                ("Build", "build"),
                ("Test", "test"),
                ("Lint", "lint"),
                ("Type-check", "typecheck"),
                ("Format", "format"),
                ("Dev server", "dev"),
            ] {
                if script.is_empty() {
                    f.commands
                        .push((purpose.to_string(), format!("{pm} install")));
                } else if scripts.contains_key(script) {
                    let cmd = if pm == "yarn" {
                        format!("yarn {script}")
                    } else {
                        format!("{pm} run {script}")
                    };
                    f.commands.push((purpose.to_string(), cmd));
                }
            }
        } else {
            f.commands
                .push(("Install".to_string(), format!("{pm} install")));
        }
    }

    if let Some(text) = read(dir, "Cargo.toml") {
        push_unique(&mut f.languages, "Rust");
        if f.name.is_none() {
            f.name = toml_name(&text);
        }
        if text.contains("[workspace]") {
            push_unique(&mut f.frameworks, "Cargo workspace");
        }
        for (p, c) in [
            ("Build", "cargo build"),
            ("Test", "cargo test"),
            ("Lint", "cargo clippy"),
            ("Format", "cargo fmt"),
        ] {
            f.commands.push((p.to_string(), c.to_string()));
        }
    }

    let py_manifest = read(dir, "pyproject.toml");
    let py_reqs = read(dir, "requirements.txt");
    if py_manifest.is_some() || py_reqs.is_some() || exists(dir, "setup.py") {
        push_unique(&mut f.languages, "Python");
        let blob = format!(
            "{}\n{}",
            py_manifest.clone().unwrap_or_default(),
            py_reqs.unwrap_or_default()
        )
        .to_lowercase();
        if f.name.is_none() {
            f.name = py_manifest.as_deref().and_then(toml_name);
        }
        for (needle, label) in [
            ("django", "Django"),
            ("flask", "Flask"),
            ("fastapi", "FastAPI"),
            ("pytest", "pytest"),
            ("ruff", "Ruff"),
            ("black", "Black"),
            ("mypy", "mypy"),
        ] {
            if blob.contains(needle) {
                push_unique(&mut f.frameworks, label);
            }
        }
        if blob.contains("pytest") {
            f.commands.push(("Test".to_string(), "pytest".to_string()));
        }
        if blob.contains("ruff") {
            f.commands
                .push(("Lint".to_string(), "ruff check .".to_string()));
        }
        if blob.contains("mypy") {
            f.commands
                .push(("Type-check".to_string(), "mypy .".to_string()));
        }
    }

    if exists(dir, "go.mod") {
        push_unique(&mut f.languages, "Go");
        f.commands
            .push(("Build".to_string(), "go build ./...".to_string()));
        f.commands
            .push(("Test".to_string(), "go test ./...".to_string()));
    }
    if exists(dir, "pom.xml") {
        push_unique(&mut f.languages, "Java");
        push_unique(&mut f.frameworks, "Maven");
        f.commands
            .push(("Test".to_string(), "mvn test".to_string()));
    } else if exists(dir, "build.gradle") || exists(dir, "build.gradle.kts") {
        push_unique(&mut f.languages, "Java/Kotlin");
        push_unique(&mut f.frameworks, "Gradle");
        f.commands
            .push(("Test".to_string(), "./gradlew test".to_string()));
    }

    let mut dirs: Vec<String> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| e.file_name().to_str().map(str::to_string))
        .filter(|n| !n.starts_with('.') && !IGNORED_DIRS.contains(&n.as_str()))
        .collect();
    dirs.sort();
    dirs.truncate(12);
    f.top_dirs = dirs;
    f.has_ci = exists(dir, ".github/workflows");
    f.languages.sort();
    f.frameworks.sort();
    f
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileKind {
    AgentsMd,
    CopilotInstructions,
}

impl FileKind {
    pub const ALL: [FileKind; 2] = [FileKind::AgentsMd, FileKind::CopilotInstructions];

    pub fn rel_path(self) -> &'static str {
        match self {
            FileKind::AgentsMd => "AGENTS.md",
            FileKind::CopilotInstructions => ".github/copilot-instructions.md",
        }
    }
    fn title(self) -> &'static str {
        match self {
            FileKind::AgentsMd => "# Agent instructions",
            FileKind::CopilotInstructions => "# Copilot instructions",
        }
    }
    fn tag(self) -> &'static str {
        match self {
            FileKind::AgentsMd => "agents-md",
            FileKind::CopilotInstructions => "copilot-instructions",
        }
    }
}

fn code_list(items: &[String]) -> String {
    items
        .iter()
        .map(|i| format!("`{i}`"))
        .collect::<Vec<_>>()
        .join(", ")
}

/// The generated body (no markers), `\n` line endings, no trailing newline.
pub fn render_body(kind: FileKind, f: &RepoFacts) -> String {
    render_body_with(kind, f, &[])
}

/// E6: the heading of the learned-preferences section the local record may add
/// to the end of the managed block, one `- rule` line per approved rule.
pub const LEARNED_HEADING: &str = "## Learned preferences";

/// The rules in the learned-preferences section of a block's text, in order.
pub fn learned_rules_in(block: &str) -> Vec<String> {
    let mut rules = Vec::new();
    let mut inside = false;
    for line in block.lines() {
        let t = line.trim_end();
        if t == LEARNED_HEADING {
            inside = true;
        } else if inside && t.starts_with("## ") {
            break;
        } else if inside {
            if let Some(r) = t.strip_prefix("- ") {
                rules.push(r.to_string());
            }
        }
    }
    rules
}

/// Heading of the section that carries the exposed per-repo profile.
pub const PROFILE_HEADING: &str = "## Repo profile (J.O.B.S exposed config)";

/// The profile lines (each one a `- ...` line, as written) in a block's text.
pub fn profile_in(block: &str) -> Vec<String> {
    let mut lines = Vec::new();
    let mut inside = false;
    for line in block.lines() {
        let t = line.trim_end();
        if t == PROFILE_HEADING {
            inside = true;
        } else if inside && t.starts_with("## ") {
            break;
        } else if inside && t.starts_with("- ") {
            lines.push(t.to_string());
        }
    }
    lines
}

/// `render_body` plus a learned-preferences section when `learned` is not empty.
pub fn render_body_with(kind: FileKind, f: &RepoFacts, learned: &[String]) -> String {
    let mut l: Vec<String> = Vec::new();
    if kind == FileKind::CopilotInstructions {
        l.push("Full agent guidance for this repo is in `AGENTS.md`; this file carries the same essentials for Copilot Chat.".to_string());
        l.push(String::new());
    }
    l.push("## Project".to_string());
    if let Some(n) = &f.name {
        l.push(format!("- Name: {n}"));
    }
    if f.languages.is_empty() {
        l.push(
            "- No language manifest was detected; read the code before assuming a stack."
                .to_string(),
        );
    } else {
        l.push(format!("- Languages: {}", f.languages.join(", ")));
    }
    if let Some(pm) = &f.package_manager {
        l.push(format!("- Package manager: {pm}"));
    }
    if !f.frameworks.is_empty() {
        l.push(format!(
            "- Frameworks and tooling: {}",
            f.frameworks.join(", ")
        ));
    }
    if !f.top_dirs.is_empty() {
        let dirs: Vec<String> = f.top_dirs.iter().map(|d| format!("{d}/")).collect();
        l.push(format!("- Top-level layout: {}", code_list(&dirs)));
    }
    l.push(String::new());
    l.push("## Commands".to_string());
    if f.commands.is_empty() {
        l.push("- No build or test commands were detected; ask before assuming any.".to_string());
    } else {
        for (purpose, cmd) in &f.commands {
            l.push(format!("- {purpose}: `{cmd}`"));
        }
    }
    l.push(String::new());
    l.push("## Conventions".to_string());
    l.push("- Match the style and structure of the code around your change.".to_string());
    let verifiers: Vec<&str> = f
        .commands
        .iter()
        .filter(|(p, _)| matches!(p.as_str(), "Test" | "Lint" | "Type-check"))
        .map(|(p, _)| p.as_str())
        .collect();
    if !verifiers.is_empty() {
        l.push(format!(
            "- Run the {} command(s) above before proposing a change.",
            verifiers.join(", ").to_lowercase()
        ));
    }
    l.push("- Keep changes small and focused: one concern per pull request.".to_string());
    if f.has_ci {
        l.push(
            "- CI runs from `.github/workflows/`; a change that breaks it is not done.".to_string(),
        );
    }
    l.push(String::new());
    l.push("## Boundaries".to_string());
    l.push("- Never commit secrets, tokens or credentials, and never paste them into prompts or files.".to_string());
    l.push("- Do not edit generated, vendored or build-output directories.".to_string());
    l.push(
        "- Ask before changing CI configuration, dependencies or public interfaces.".to_string(),
    );
    if !f.profile.is_empty() {
        l.push(String::new());
        l.push(PROFILE_HEADING.to_string());
        for line in &f.profile {
            l.push(line.clone());
        }
    }
    if !learned.is_empty() {
        l.push(String::new());
        l.push(LEARNED_HEADING.to_string());
        for r in learned {
            l.push(format!("- {r}"));
        }
    }
    l.join("\n")
}

fn start_line(kind: FileKind, fp: &str, body_hash: &str) -> String {
    format!(
        "{START_PREFIX} {} {GENERATOR_VERSION} fp={fp} body={body_hash} - managed by J.O.B.S; edit outside this block freely, J.O.B.S never touches anything outside it -->",
        kind.tag()
    )
}

fn end_line(kind: FileKind) -> String {
    format!("{END_PREFIX} {} -->", kind.tag())
}

/// The whole managed block with `\n` line endings.
pub fn render_block(kind: FileKind, f: &RepoFacts) -> String {
    render_block_with(kind, f, &[])
}

/// `render_block` carrying learned rules (E6). The `fp=` fingerprint is still
/// taken over the repo's detection only, so a rule change never reads as a
/// stale repo.
pub fn render_block_with(kind: FileKind, f: &RepoFacts, learned: &[String]) -> String {
    let body = render_body_with(kind, f, learned);
    format!(
        "{}\n{}\n{}",
        start_line(kind, &f.fingerprint(), &fnv_hex(&body)),
        body,
        end_line(kind)
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Create,
    Merge,
    Update,
    Unchanged,
    /// Proposed in words only; never written.
    Conflict,
}

impl Action {
    pub fn as_str(self) -> &'static str {
        match self {
            Action::Create => "create",
            Action::Merge => "merge",
            Action::Update => "update",
            Action::Unchanged => "unchanged",
            Action::Conflict => "conflict",
        }
    }
    pub fn writes(self) -> bool {
        matches!(self, Action::Create | Action::Merge | Action::Update)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FilePlan {
    pub kind: FileKind,
    pub rel_path: String,
    pub action: Action,
    /// What the file would contain after approval (the existing content for
    /// `Unchanged` and `Conflict`).
    pub final_content: String,
    pub reason: String,
    /// The existing block was generated from different detection than now.
    pub stale: bool,
    /// Problems in what J.O.B.S would write (empty when it passes lint).
    pub lint: Vec<String>,
}

fn attr<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("{key}=");
    line.split_whitespace()
        .find_map(|t| t.strip_prefix(needle.as_str()))
}

fn conflict(kind: FileKind, existing: &str, reason: &str) -> FilePlan {
    FilePlan {
        kind,
        rel_path: kind.rel_path().to_string(),
        action: Action::Conflict,
        final_content: existing.to_string(),
        reason: reason.to_string(),
        stale: false,
        lint: Vec::new(),
    }
}

/// Plan one file from its current content (`None` when it does not exist).
pub fn plan_file(existing: Option<&str>, kind: FileKind, facts: &RepoFacts) -> FilePlan {
    plan_file_with(existing, kind, facts, None)
}

/// `plan_file` with E6's learned rules. `None` carries forward whatever rules
/// the existing block already holds (so a plain D4 regeneration never erases
/// approved rules); `Some(rules)` replaces them (an empty slice removes the
/// section).
pub fn plan_file_with(
    existing: Option<&str>,
    kind: FileKind,
    facts: &RepoFacts,
    learned: Option<&[String]>,
) -> FilePlan {
    let carried: Vec<String> = match (learned, existing.and_then(block_of)) {
        (Some(l), _) => l.to_vec(),
        (None, Some(b)) => learned_rules_in(b),
        (None, None) => Vec::new(),
    };
    // A plain regeneration (no profile given) keeps the profile the block already holds.
    let mut facts = facts.clone();
    if facts.profile.is_empty() {
        if let Some(b) = existing.and_then(block_of) {
            facts.profile = profile_in(b);
        }
    }
    let facts = &facts;
    let block = render_block_with(kind, facts, &carried);
    let mk = |action: Action, content: String, reason: &str, stale: bool| FilePlan {
        kind,
        rel_path: kind.rel_path().to_string(),
        action,
        lint: lint_content(&content),
        final_content: content,
        reason: reason.to_string(),
        stale,
    };

    let existing = match existing {
        Some(e) if !e.trim().is_empty() => e,
        _ => {
            let content = format!("{}\n\n{}\n", kind.title(), block);
            return mk(
                Action::Create,
                content,
                "no file yet; a new one with the managed block",
                false,
            );
        }
    };

    let eol = if existing.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let block_eol = block.replace('\n', eol);
    let starts = existing.matches(START_PREFIX).count();
    let ends = existing.matches(END_PREFIX).count();

    if starts == 0 && ends == 0 {
        let mut content = existing.to_string();
        if !content.ends_with('\n') {
            content.push_str(eol);
        }
        content.push_str(eol);
        content.push_str(&block_eol);
        content.push_str(eol);
        return mk(
            Action::Merge,
            content,
            "existing hand-written file kept as is; the managed block is appended after it",
            false,
        );
    }
    if starts != 1 || ends != 1 {
        return conflict(
            kind,
            existing,
            "the managed block markers are duplicated or half removed; fix them by hand (keep one start and one end marker, or delete both) and run again",
        );
    }
    let s = existing.find(START_PREFIX).unwrap_or(0);
    let e = existing.find(END_PREFIX).unwrap_or(0);
    if e < s {
        return conflict(kind, existing, "the managed block's end marker comes before its start marker; fix it by hand and run again");
    }
    let Some(start_nl) = existing[s..].find('\n').map(|i| s + i) else {
        return conflict(
            kind,
            existing,
            "the managed block's start marker has no body; fix it by hand and run again",
        );
    };
    let Some(end_close) = existing[e..].find("-->").map(|i| e + i + 3) else {
        return conflict(
            kind,
            existing,
            "the managed block's end marker is not closed; fix it by hand and run again",
        );
    };
    let start_marker = existing[s..start_nl].trim_end_matches('\r');
    let body_now = existing[start_nl + 1..e]
        .trim_end_matches(['\r', '\n'])
        .replace('\r', "");
    let recorded_body = attr(start_marker, "body");
    if recorded_body != Some(fnv_hex(&body_now).as_str()) {
        return conflict(
            kind,
            existing,
            "the managed block was edited by hand (its content no longer matches the hash in its marker), so an update would erase those edits; move them outside the block, or delete the block and run again",
        );
    }
    let stale = attr(start_marker, "fp") != Some(facts.fingerprint().as_str());
    let content = format!("{}{}{}", &existing[..s], block_eol, &existing[end_close..]);
    if content == existing {
        let mut p = mk(Action::Unchanged, content, "already current", false);
        p.stale = false;
        return p;
    }
    mk(
        Action::Update,
        content,
        if stale {
            "the repo changed since the block was generated; the block is regenerated, nothing outside it moves"
        } else {
            "the generator's output changed; the block is regenerated, nothing outside it moves"
        },
        stale,
    )
}

/// Plan both files for the repo at `dir`.
pub fn plan_repo(dir: &Path) -> Vec<FilePlan> {
    let facts = detect(dir);
    FileKind::ALL
        .iter()
        .map(|k| {
            let existing = fs::read_to_string(dir.join(k.rel_path())).ok();
            plan_file(existing.as_deref(), *k, &facts)
        })
        .collect()
}

/// Write what `plan_repo(dir)` says to write, only when `approved`. The plan
/// is recomputed from the disk now, so a file edited since it was shown is
/// merged against its current content. Returns the relative paths written.
pub fn apply_repo(dir: &Path, approved: bool) -> std::io::Result<Vec<String>> {
    apply_repo_with(dir, approved, None)
}

/// `apply_repo_with`, carrying the exposed per-repo profile into the managed block
/// (`profile` are `- ...` lines; empty keeps whatever the block already holds).
pub fn apply_repo_with_profile(
    dir: &Path,
    approved: bool,
    learned: Option<&[String]>,
    profile: &[String],
) -> std::io::Result<Vec<String>> {
    apply_inner(dir, approved, learned, profile)
}

/// Plan both files for the repo at `dir`, carrying `profile` (see above).
pub fn plan_repo_with_profile(dir: &Path, profile: &[String]) -> Vec<FilePlan> {
    let mut facts = detect(dir);
    facts.profile = profile.to_vec();
    FileKind::ALL
        .iter()
        .map(|k| {
            let existing = fs::read_to_string(dir.join(k.rel_path())).ok();
            plan_file(existing.as_deref(), *k, &facts)
        })
        .collect()
}

/// `apply_repo` with E6's learned rules (see `plan_file_with` for `learned`).
pub fn apply_repo_with(
    dir: &Path,
    approved: bool,
    learned: Option<&[String]>,
) -> std::io::Result<Vec<String>> {
    apply_inner(dir, approved, learned, &[])
}

fn apply_inner(
    dir: &Path,
    approved: bool,
    learned: Option<&[String]>,
    profile: &[String],
) -> std::io::Result<Vec<String>> {
    if !approved {
        return Ok(Vec::new());
    }
    let mut facts = detect(dir);
    facts.profile = profile.to_vec();
    let mut written = Vec::new();
    for p in FileKind::ALL.iter().map(|k| {
        let existing = fs::read_to_string(dir.join(k.rel_path())).ok();
        plan_file_with(existing.as_deref(), *k, &facts, learned)
    }) {
        if !p.action.writes() || !p.lint.is_empty() {
            continue;
        }
        let path: PathBuf = dir.join(&p.rel_path);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&path, &p.final_content)?;
        written.push(p.rel_path);
    }
    Ok(written)
}

// --- E6: the global (user-scope) learned-rules block --------------------------
//
// The wizard (A5) owns `jobs.instructions.md` and its own `<!-- jobs:start`
// block. the local record's approved rules go in a *separate* marked block with
// its own prefix (`jobs-learned`, which the wizard's and D4's prefix scans do
// not match), appended after whatever is there. Same rules as D4: never touch
// anything outside the block, a hand-edited block is a conflict, no rules means
// the block is removed again and the rest of the file is byte-identical to
// what it was before the first rule.

const GLOBAL_START: &str = "<!-- jobs-learned:start";
const GLOBAL_END: &str = "<!-- jobs-learned:end";
const GLOBAL_FRONT_MATTER: &str = "---\napplyTo: \"**\"\n---\n";

/// The global learned-rules block, `\n` line endings.
pub fn render_global_block(rules: &[String]) -> String {
    let mut body = vec![LEARNED_HEADING.to_string()];
    body.extend(rules.iter().map(|r| format!("- {r}")));
    let body = body.join("\n");
    format!(
        "{GLOBAL_START} {GENERATOR_VERSION} body={} - the local record: rules you approved; edit or remove them with \"J.O.B.S: Learned preferences\", not here -->\n{body}\n{GLOBAL_END} -->",
        fnv_hex(&body)
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GlobalPlan {
    pub action: Action,
    pub final_content: String,
    pub reason: String,
}

fn global_plan(action: Action, final_content: String, reason: &str) -> GlobalPlan {
    GlobalPlan {
        action,
        final_content,
        reason: reason.to_string(),
    }
}

/// What `rules` do to the global instructions file whose content is `existing`.
/// Writes nothing; the caller writes only when the person approved.
pub fn plan_global_rules(existing: Option<&str>, rules: &[String]) -> GlobalPlan {
    let block = render_global_block(rules);
    let existing = match existing {
        Some(e) if !e.trim().is_empty() => e,
        _ if rules.is_empty() => {
            return global_plan(
                Action::Unchanged,
                existing.unwrap_or("").to_string(),
                "no file and no rules",
            )
        }
        _ => {
            return global_plan(
                Action::Create,
                format!("{GLOBAL_FRONT_MATTER}{block}\n"),
                "no instructions file yet; a new one holding only the learned-rules block",
            )
        }
    };
    let eol = if existing.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let starts = existing.matches(GLOBAL_START).count();
    let ends = existing.matches(GLOBAL_END).count();
    if starts == 0 && ends == 0 {
        if rules.is_empty() {
            return global_plan(Action::Unchanged, existing.to_string(), "no rules to write");
        }
        let mut content = existing.to_string();
        if !content.ends_with('\n') {
            content.push_str(eol);
        }
        content.push_str(eol);
        content.push_str(&block.replace('\n', eol));
        content.push_str(eol);
        return global_plan(
            Action::Merge,
            content,
            "existing content kept as is; the learned-rules block is appended after it",
        );
    }
    let bad = |why: &str| global_plan(Action::Conflict, existing.to_string(), why);
    if starts != 1 || ends != 1 {
        return bad("the learned-rules block markers are duplicated or half removed; fix them by hand and run again");
    }
    let s = existing.find(GLOBAL_START).unwrap_or(0);
    let e = existing.find(GLOBAL_END).unwrap_or(0);
    let (Some(start_nl), Some(end_close)) = (
        existing[s..].find('\n').map(|i| s + i),
        existing[e..].find("-->").map(|i| e + i + 3),
    ) else {
        return bad(
            "the learned-rules block markers are not well formed; fix them by hand and run again",
        );
    };
    if e < s || start_nl > e {
        return bad(
            "the learned-rules block markers are out of order; fix them by hand and run again",
        );
    }
    let marker = existing[s..start_nl].trim_end_matches('\r');
    let body_now = existing[start_nl + 1..e]
        .trim_end_matches(['\r', '\n'])
        .replace('\r', "");
    if attr(marker, "body") != Some(fnv_hex(&body_now).as_str()) {
        return bad("the learned-rules block was edited by hand; edit rules with \"J.O.B.S: Learned preferences\" instead, or delete the block and run again");
    }
    let before = &existing[..s];
    let after = &existing[end_close..];
    if rules.is_empty() {
        let before = before
            .strip_suffix(&format!("{eol}{eol}"))
            .map(|b| format!("{b}{eol}"))
            .unwrap_or_else(|| before.to_string());
        let after = after.strip_prefix(eol).unwrap_or(after);
        return global_plan(
            Action::Update,
            format!("{before}{after}"),
            "no rules left; the learned-rules block is removed",
        );
    }
    let content = format!("{before}{}{after}", block.replace('\n', eol));
    if content == existing {
        return global_plan(Action::Unchanged, content, "already current");
    }
    global_plan(
        Action::Update,
        content,
        "the learned rules changed; only the learned-rules block is rewritten",
    )
}

/// Problems in rule text that must never be written to an instructions file:
/// not one plain line, too long, credential-shaped, or carrying a local path.
pub fn lint_rules(rules: &[String]) -> Vec<String> {
    let mut issues = Vec::new();
    for r in rules {
        if r.trim().is_empty() || r.contains('\n') || r.contains('\r') {
            issues.push("a rule must be one non-empty line".to_string());
        } else if r.chars().count() > 240 {
            issues.push("a rule is longer than 240 characters".to_string());
        } else if jobs_guard::secrets::contains_probable_secret(r) {
            issues.push("a rule contains something shaped like a credential".to_string());
        } else if has_absolute_path(r).is_some() {
            issues.push("a rule contains a local path".to_string());
        } else if r.contains("<!--") || r.contains("-->") || r.starts_with("## ") {
            issues.push("a rule contains markup that would break the file".to_string());
        }
    }
    issues
}

fn has_absolute_path(text: &str) -> Option<&'static str> {
    let b = text.as_bytes();
    for i in 0..b.len().saturating_sub(2) {
        if b[i].is_ascii_alphabetic()
            && b[i + 1] == b':'
            && (b[i + 2] == b'\\' || b[i + 2] == b'/')
            && (i == 0 || !b[i - 1].is_ascii_alphanumeric())
        {
            return Some("a drive-letter path");
        }
    }
    for needle in ["/Users/", "/home/", "~/.", "\\Users\\"] {
        if text.contains(needle) {
            return Some("a home-directory path");
        }
    }
    None
}

/// The managed block of `content`, if it has exactly one well-ordered pair of markers.
fn block_of(content: &str) -> Option<&str> {
    if content.matches(START_PREFIX).count() != 1 || content.matches(END_PREFIX).count() != 1 {
        return None;
    }
    let s = content.find(START_PREFIX)?;
    let e = content.find(END_PREFIX)?;
    (s < e).then(|| &content[s..e])
}

/// Lint a generated file: structure, no secrets, no absolute or lab paths.
/// Empty means it passes. Only the managed block is held to the secret and
/// path rules; the person's own text outside it is theirs.
pub fn lint_content(content: &str) -> Vec<String> {
    let mut issues = Vec::new();
    let Some(block) = block_of(content) else {
        issues.push(
            "structure: need exactly one managed block (one start marker, then one end marker)"
                .to_string(),
        );
        return issues;
    };
    let first = block.lines().next().unwrap_or("");
    if attr(first, "fp").is_none() || attr(first, "body").is_none() {
        issues.push("structure: the start marker carries no fp= and body= attributes".to_string());
    }
    for section in REQUIRED_SECTIONS {
        if !block.lines().any(|l| l.trim_end() == section) {
            issues.push(format!("structure: missing section '{section}'"));
        }
    }
    if block.chars().count() > MAX_BLOCK_CHARS {
        issues.push(format!(
            "structure: block is longer than {MAX_BLOCK_CHARS} characters"
        ));
    }
    if jobs_guard::secrets::contains_probable_secret(block) {
        issues.push("secret: the block contains something shaped like a credential".to_string());
    }
    if let Some(what) = has_absolute_path(block) {
        issues.push(format!("path: the block contains {what}"));
    }
    issues
}
