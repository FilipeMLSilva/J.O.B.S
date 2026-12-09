//! Probe an unrouted repo and propose an agent/skill from what it holds.
//!
//! Detection is deterministic and file-based: top-level manifests, lockfiles,
//! the `scripts` of `package.json`, CI directories. No model is asked and
//! nothing is written; [`propose`] returns the text of an agent file and a
//! skill file for the caller to show and confirm (a write is a decision
//! popup, not something this crate does).

use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::short_name;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RepoProbe {
    pub repo: String,
    pub exists: bool,
    pub manifests: Vec<String>,
    pub languages: Vec<String>,
    pub package_manager: Option<String>,
    pub frameworks: Vec<String>,
    pub build_command: Option<String>,
    pub test_command: Option<String>,
    pub lint_command: Option<String>,
    pub has_ci: bool,
    pub has_readme: bool,
    /// Visible top-level directories, sorted.
    pub top_dirs: Vec<String>,
    /// One line per finding, naming the file it came from.
    pub evidence: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentProposal {
    pub repo: String,
    pub agent_name: String,
    pub skill_name: String,
    pub description: String,
    /// Proposed `agents/<agentName>.md`.
    pub agent_markdown: String,
    /// Proposed `skills/<skillName>/SKILL.md`.
    pub skill_markdown: String,
    pub evidence: Vec<String>,
}

const FRAMEWORKS: [(&str, &str); 12] = [
    ("react", "React"),
    ("next", "Next.js"),
    ("vue", "Vue"),
    ("@angular/core", "Angular"),
    ("svelte", "Svelte"),
    ("express", "Express"),
    ("fastify", "Fastify"),
    ("@nestjs/core", "NestJS"),
    ("vite", "Vite"),
    ("jest", "Jest"),
    ("vitest", "Vitest"),
    ("playwright", "Playwright"),
];

/// The end-to-end frameworks a repository's root gives away, mirroring the extension's catalogue
/// (`extension/src/knowledge/e2e.ts`): (label, root config files or folders, package.json dependencies,
/// text that names it in a Gradle, pubspec, Python, Gemfile or Podfile manifest). A dependency that is also a plain library
/// (Detox without `e2e/`) is not enough on its own: `E2E_NEEDS_DIR` names the folder it needs.
/// (label, root files or folders, package.json dependencies, text in another manifest).
type E2eSignal = (
    &'static str,
    &'static [&'static str],
    &'static [&'static str],
    &'static [&'static str],
);

const E2E: [E2eSignal; 16] = [
    (
        "Playwright",
        &[
            "playwright.config.ts",
            "playwright.config.js",
            "playwright.config.mjs",
            "playwright.config.cjs",
        ],
        &["@playwright/test"],
        &["pytest-playwright", "com.microsoft.playwright"],
    ),
    (
        "Cypress",
        &[
            "cypress.config.ts",
            "cypress.config.js",
            "cypress.config.mjs",
            "cypress.config.cjs",
            "cypress.json",
            "cypress",
        ],
        &["cypress"],
        &[],
    ),
    (
        "WebdriverIO",
        &["wdio.conf.ts", "wdio.conf.js", "wdio.conf.mjs"],
        &["@wdio/cli"],
        &[],
    ),
    (
        "TestCafe",
        &[".testcaferc.json", ".testcaferc.js", ".testcaferc.cjs"],
        &["testcafe"],
        &[],
    ),
    (
        "Nightwatch",
        &[
            "nightwatch.conf.js",
            "nightwatch.conf.cjs",
            "nightwatch.conf.ts",
            "nightwatch.json",
        ],
        &["nightwatch"],
        &[],
    ),
    (
        "CodeceptJS",
        &["codecept.conf.js", "codecept.conf.ts"],
        &["codeceptjs"],
        &[],
    ),
    ("Protractor", &["protractor.conf.js"], &["protractor"], &[]),
    (
        "Detox",
        &[
            ".detoxrc.js",
            ".detoxrc.json",
            ".detoxrc",
            ".detoxrc.cjs",
            "detox.config.js",
            "detox.config.cjs",
            "detox.config.json",
        ],
        &["detox"],
        &[],
    ),
    (
        "Appium",
        &[
            ".appiumrc.json",
            ".appiumrc.yaml",
            ".appiumrc.yml",
            "appium.config.js",
        ],
        &["@wdio/appium-service"],
        &["Appium-Python-Client", "io.appium", "appium_lib"],
    ),
    ("Maestro", &[".maestro"], &[], &[]),
    ("Espresso", &[], &[], &["androidx.test.espresso"]),
    ("Flutter integration_test", &[], &[], &["integration_test:"]),
    ("Patrol", &["patrol_test"], &[], &["patrol:"]),
    ("Robot Framework", &["robot.toml"], &[], &["robotframework"]),
    (
        "Karate",
        &["karate-config.js"],
        &[],
        &["com.intuit.karate", "io.karatelabs"],
    ),
    (
        "Selenium",
        &[],
        &["selenium-webdriver"],
        &["org.seleniumhq.selenium", "Selenium.WebDriver"],
    ),
];
const E2E_NEEDS_DIR: [(&str, &str); 1] = [("Detox", "e2e")];
const E2E_MANIFESTS: [&str; 12] = [
    "build.gradle",
    "build.gradle.kts",
    "app/build.gradle",
    "app/build.gradle.kts",
    "android/app/build.gradle",
    "android/app/build.gradle.kts",
    "gradle/libs.versions.toml",
    "pom.xml",
    "pubspec.yaml",
    "requirements.txt",
    "pyproject.toml",
    "Gemfile",
];

/// The E2E frameworks and what gave each away ("Detox (.detoxrc.js)"), in the table's order.
fn e2e_of(dir: &Path, pkg: &serde_json::Value) -> Vec<(String, String)> {
    let deps: Vec<String> = ["dependencies", "devDependencies"]
        .iter()
        .filter_map(|k| pkg.get(*k).and_then(|d| d.as_object()))
        .flat_map(|o| o.keys().cloned())
        .collect();
    let text: String = E2E_MANIFESTS
        .iter()
        .filter_map(|n| read_small(&dir.join(n)))
        .collect::<Vec<_>>()
        .join("\n");
    let mut out = Vec::new();
    for (label, files, npm, named) in E2E {
        let mut why = files
            .iter()
            .find(|f| dir.join(f).exists())
            .map(|f| f.to_string());
        if why.is_none()
            && label == "Detox"
            && pkg.get("detox").map(|v| v.is_object()).unwrap_or(false)
        {
            why = Some("\"detox\" in package.json".into());
        }
        if why.is_none() {
            if let Some(d) = npm.iter().find(|d| deps.iter().any(|x| x == *d)) {
                let need = E2E_NEEDS_DIR
                    .iter()
                    .find(|(l, _)| *l == label)
                    .map(|(_, d)| *d);
                why = match need {
                    Some(n) if dir.join(n).is_dir() => {
                        Some(format!("{n}/ with {d} in package.json"))
                    }
                    Some(_) => None,
                    None => Some(format!("{d} in package.json")),
                };
            }
        }
        if why.is_none() {
            why = named
                .iter()
                .find(|n| text.contains(*n))
                .map(|n| format!("{} in a manifest", n.trim_end_matches(':')));
        }
        if label == "Selenium" && !out.is_empty() {
            continue; // a framework found above already drives it
        }
        if let Some(w) = why {
            out.push((label.to_string(), w));
        }
    }
    out
}

fn read_small(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > 1_000_000 {
        return None;
    }
    fs::read_to_string(path).ok()
}

fn add(v: &mut Vec<String>, s: &str) {
    if !v.iter().any(|x| x == s) {
        v.push(s.to_string());
    }
}

pub fn probe(repo: &str, dir: &Path) -> RepoProbe {
    let mut p = RepoProbe {
        repo: repo.to_string(),
        ..Default::default()
    };
    if !dir.is_dir() {
        p.evidence
            .push("the repo path does not exist on this machine".into());
        return p;
    }
    p.exists = true;
    let has = |n: &str| dir.join(n).is_file();

    // Top-level listing (names only; never file contents beyond manifests).
    let mut names: Vec<(String, bool)> = fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(Result::ok)
                .map(|e| {
                    (
                        e.file_name().to_string_lossy().to_string(),
                        e.path().is_dir(),
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    p.top_dirs = names
        .iter()
        .filter(|(n, d)| *d && !n.starts_with('.') && n != "node_modules" && n != "target")
        .map(|(n, _)| n.clone())
        .collect();
    p.has_ci = dir.join(".github").join("workflows").is_dir()
        || has(".gitlab-ci.yml")
        || has("azure-pipelines.yml")
        || has("Jenkinsfile");
    p.has_readme = names
        .iter()
        .any(|(n, d)| !*d && n.to_lowercase().starts_with("readme"));
    if p.has_ci {
        p.evidence.push("CI configuration present".into());
    }

    if has("package.json") {
        add(&mut p.manifests, "package.json");
        add(&mut p.languages, "JavaScript");
        let text = read_small(&dir.join("package.json")).unwrap_or_default();
        let v: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
        let pm = if has("pnpm-lock.yaml") {
            "pnpm"
        } else if has("yarn.lock") {
            "yarn"
        } else if has("bun.lockb") || has("bun.lock") {
            "bun"
        } else {
            "npm"
        };
        p.package_manager = Some(pm.to_string());
        let run = |s: &str| {
            if s == "test" {
                format!("{pm} test")
            } else {
                format!("{pm} run {s}")
            }
        };
        if let Some(scripts) = v.get("scripts").and_then(|s| s.as_object()) {
            // The build step is the typecheck, so only a script named like one: a generic `build` can be a release
            // (stash, version bump, fastlane). With none, J.O.B.S runs `tsc --noEmit` itself when the checkout has TypeScript.
            // Same list, same order as TYPECHECK_SCRIPTS in extension/src/devagent/pipeline/scriptSafety.ts.
            if let Some(name) = [
                "typecheck",
                "type-check",
                "tsc",
                "check-types",
                "types:check",
                "typecheck:all",
            ]
            .into_iter()
            .find(|n| scripts.contains_key(*n))
            {
                p.build_command = Some(run(name));
            }
            if scripts.contains_key("test") {
                p.test_command = Some(run("test"));
            }
            if scripts.contains_key("lint") {
                p.lint_command = Some(run("lint"));
            }
            p.evidence.push(format!(
                "package.json scripts: {}",
                scripts.keys().cloned().collect::<Vec<_>>().join(", ")
            ));
        }
        for key in ["dependencies", "devDependencies"] {
            if let Some(obj) = v.get(key).and_then(|d| d.as_object()) {
                for (dep, label) in FRAMEWORKS {
                    if obj.contains_key(dep) {
                        add(&mut p.frameworks, label);
                    }
                }
                if obj.contains_key("typescript") {
                    add(&mut p.languages, "TypeScript");
                }
            }
        }
        if has("tsconfig.json") {
            add(&mut p.languages, "TypeScript");
        }
        p.evidence
            .push(format!("{pm} detected from lockfile or default"));
    }
    if has("Cargo.toml") {
        add(&mut p.manifests, "Cargo.toml");
        add(&mut p.languages, "Rust");
        p.package_manager.get_or_insert("cargo".into());
        p.build_command.get_or_insert("cargo build".into());
        p.test_command.get_or_insert("cargo test".into());
        p.lint_command
            .get_or_insert("cargo clippy -- -D warnings".into());
        p.evidence.push("Cargo.toml present".into());
    }
    if has("pyproject.toml") || has("requirements.txt") || has("setup.py") {
        for m in ["pyproject.toml", "requirements.txt", "setup.py"] {
            if has(m) {
                add(&mut p.manifests, m);
            }
        }
        add(&mut p.languages, "Python");
        let blob = ["pyproject.toml", "requirements.txt"]
            .iter()
            .filter_map(|n| read_small(&dir.join(n)))
            .collect::<String>()
            .to_lowercase();
        p.package_manager.get_or_insert("pip".into());
        if blob.contains("pytest") {
            p.test_command.get_or_insert("python -m pytest".into());
            add(&mut p.frameworks, "pytest");
        }
        for (needle, label) in [
            ("django", "Django"),
            ("flask", "Flask"),
            ("fastapi", "FastAPI"),
        ] {
            if blob.contains(needle) {
                add(&mut p.frameworks, label);
            }
        }
        if blob.contains("ruff") {
            p.lint_command.get_or_insert("ruff check".into());
        }
        p.evidence.push("Python manifest present".into());
    }
    if has("go.mod") {
        add(&mut p.manifests, "go.mod");
        add(&mut p.languages, "Go");
        p.package_manager.get_or_insert("go".into());
        p.build_command.get_or_insert("go build ./...".into());
        p.test_command.get_or_insert("go test ./...".into());
        p.evidence.push("go.mod present".into());
    }
    if has("pom.xml") {
        add(&mut p.manifests, "pom.xml");
        add(&mut p.languages, "Java");
        p.package_manager.get_or_insert("maven".into());
        p.build_command.get_or_insert("mvn -q package".into());
        p.test_command.get_or_insert("mvn -q test".into());
        p.evidence.push("pom.xml present".into());
    }
    if has("build.gradle") || has("build.gradle.kts") {
        add(&mut p.manifests, "build.gradle");
        add(&mut p.languages, "Java/Kotlin");
        p.package_manager.get_or_insert("gradle".into());
        p.test_command.get_or_insert("gradle test".into());
        p.evidence.push("Gradle build file present".into());
    }
    if names
        .iter()
        .any(|(n, d)| !*d && (n.ends_with(".sln") || n.ends_with(".csproj")))
    {
        add(&mut p.manifests, ".NET project");
        add(&mut p.languages, "C#");
        p.package_manager.get_or_insert("dotnet".into());
        p.build_command.get_or_insert("dotnet build".into());
        p.test_command.get_or_insert("dotnet test".into());
        p.evidence.push(".NET solution or project present".into());
    }
    // Every other ecosystem J.O.B.S knows (manifests.rs): its language, and its own test command when it needs nothing else.
    for e in crate::manifests::ecosystems(dir) {
        add(&mut p.manifests, &e.evidence);
        add(&mut p.languages, e.language);
        if let Some(t) = e.test {
            p.test_command.get_or_insert(t.to_string());
        }
        p.evidence.push(format!("{} present", e.evidence));
    }
    // The end-to-end setup, in any ecosystem (a Detox, Maestro or Espresso app was "Jest, React" only).
    let pkg: serde_json::Value = read_small(&dir.join("package.json"))
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    let e2e = e2e_of(dir, &pkg);
    for (label, _) in &e2e {
        add(&mut p.frameworks, label);
    }
    if !e2e.is_empty() {
        p.evidence.push(format!(
            "E2E: {}",
            e2e.iter()
                .map(|(l, w)| format!("{l} ({w})"))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    if p.manifests.is_empty() {
        p.evidence.push("no known manifest at the top level".into());
    }
    p.manifests.sort();
    p.languages.sort();
    p.frameworks.sort();
    p
}

/// Turn a probe into a proposed agent and skill (text only, nothing written).
pub fn propose(p: &RepoProbe) -> AgentProposal {
    let short = short_name(&p.repo);
    let slug: String = short
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    let agent_name = format!("{slug}-agent");
    let skill_name = format!("{slug}-repo");
    let stack = if p.languages.is_empty() {
        "unknown stack".to_string()
    } else {
        let mut s = p.languages.join(", ");
        if !p.frameworks.is_empty() {
            s.push_str(&format!(" ({})", p.frameworks.join(", ")));
        }
        s
    };
    let description = format!(
        "Works in {} ({stack}); proposed from the repo's own files.",
        p.repo
    );
    let cmd = |label: &str, c: &Option<String>| match c {
        Some(c) => format!("- {label}: `{c}`\n"),
        None => format!("- {label}: not detected; ask before guessing\n"),
    };
    let mut commands = String::new();
    commands.push_str(&cmd("Build", &p.build_command));
    commands.push_str(&cmd("Test", &p.test_command));
    commands.push_str(&cmd("Lint", &p.lint_command));
    let evidence = p
        .evidence
        .iter()
        .map(|e| format!("- {e}\n"))
        .collect::<String>();

    let agent_markdown = format!(
        "---\nname: {agent_name}\ndescription: {description}\nstatus: proposed\n---\n\n\
         You work only in {repo}. Stack: {stack}.\n\n\
         ## How this repo builds and tests\n{commands}\n\
         ## Rules\n\
         - Stay inside {repo}; changes in other repos are separate milestones.\n\
         - A change is done when the test command above exits 0 on the branch.\n\
         - Never merge a pull request.\n\n\
         ## Why this was proposed\n{evidence}",
        repo = p.repo,
    );
    let skill_markdown = format!(
        "---\nname: {skill_name}\ndescription: How {repo} builds, tests and is laid out.\nstatus: proposed\n---\n\n\
         Top-level folders: {dirs}.\n\n{commands}\n{evidence}",
        repo = p.repo,
        dirs = if p.top_dirs.is_empty() {
            "none".to_string()
        } else {
            p.top_dirs.join(", ")
        },
    );
    AgentProposal {
        repo: p.repo.clone(),
        agent_name,
        skill_name,
        description,
        agent_markdown,
        skill_markdown,
        evidence: p.evidence.clone(),
    }
}
