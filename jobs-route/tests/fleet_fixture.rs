//! C4 fixtures: a 3-repo ticket routed and planned, a drift fixture flagged,
//! an unrouted repo probed and given a proposal. Fixture repos are written to
//! a temp directory at run time so no stray manifest sits in the workspace.

use std::fs;
use std::path::{Path, PathBuf};

use jobs_plan::State;
use jobs_route::{
    build_plan, drift, fleet_view, probe, propose, read_manifest, route, DriftKind, PlanBuildError,
    RepoConfig, RepoState, RouteConfig, RouteTicket,
};

include!("support/scratch.rs");

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("jobs-route-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    scratch_register(d)
}

fn write(dir: &Path, rel: &str, body: &str) {
    let p = dir.join(rel);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, body).unwrap();
}

fn s(v: &[&str]) -> Vec<String> {
    v.iter().map(|x| x.to_string()).collect()
}

fn config() -> RouteConfig {
    RouteConfig {
        repos: vec![
            RepoConfig {
                name: "acme/web".into(),
                labels: s(&["frontend"]),
                path_prefixes: s(&["web/"]),
                depends_on: s(&["acme/api"]),
                ..Default::default()
            },
            RepoConfig {
                name: "acme/api".into(),
                path_prefixes: s(&["api/"]),
                keywords: s(&["endpoint"]),
                depends_on: s(&["acme/shared-lib"]),
                ..Default::default()
            },
            RepoConfig {
                name: "acme/shared-lib".into(),
                path_prefixes: s(&["shared/"]),
                ..Default::default()
            },
        ],
        default_repo: None,
    }
}

fn three_repo_ticket() -> RouteTicket {
    RouteTicket {
        id: "ACME-42".into(),
        title: "Show order totals".into(),
        description: "Add the `Money` type in `shared/src/money.ts`, expose it from a new \
                      endpoint in `api/src/orders.ts`, and render it in `web/src/Orders.tsx`."
            .into(),
        labels: s(&["frontend"]),
    }
}

#[test]
fn three_repo_ticket_is_routed_and_planned_per_repo() {
    let routing = route(&config(), &three_repo_ticket());
    let repos: Vec<&str> = routing.routes.iter().map(|r| r.repo.as_str()).collect();
    assert_eq!(repos, ["acme/web", "acme/api", "acme/shared-lib"]); // config order
    assert!(routing.unrouted.is_empty());
    let web = &routing.routes[0];
    assert!(web.reasons.iter().any(|r| r.contains("label 'frontend'")));
    assert_eq!(web.files, ["web/src/Orders.tsx"]);
    assert!(routing.routes[1]
        .reasons
        .iter()
        .any(|r| r.contains("keyword 'endpoint'")));

    // Same input, same output: routing is deterministic.
    assert_eq!(routing, route(&config(), &three_repo_ticket()));

    let plan = build_plan(&config(), &routing).unwrap();
    assert_eq!(plan.milestones.len(), 9);
    assert!(plan.invariant_violation().is_none());
    // Landing order: dependencies first.
    let order: Vec<&str> = plan
        .milestones
        .iter()
        .filter(|m| m.id.ends_with(":implement"))
        .map(|m| m.repo.as_deref().unwrap())
        .collect();
    assert_eq!(order, ["acme/shared-lib", "acme/api", "acme/web"]);
    let api_impl = plan.get("acme/api:implement").unwrap();
    assert_eq!(api_impl.deps, ["acme/shared-lib:pr"]);
    assert!(plan
        .get("acme/shared-lib:implement")
        .unwrap()
        .breakpoint
        .contains("shared/src/money.ts"));
    assert!(plan.history[0].reason.contains("ACME-42"));
}

#[test]
fn fleet_view_follows_the_plan_and_reopen_cascades_across_repos() {
    let routing = route(&config(), &three_repo_ticket());
    let mut plan = build_plan(&config(), &routing).unwrap();

    let fleet = fleet_view(&plan);
    assert_eq!(fleet.len(), 3);
    let state_of =
        |f: &[jobs_route::RepoStatus], r: &str| f.iter().find(|x| x.repo == r).unwrap().state;
    assert_eq!(state_of(&fleet, "acme/shared-lib"), RepoState::Waiting);
    assert_eq!(state_of(&fleet, "acme/api"), RepoState::Blocked);
    assert_eq!(
        fleet
            .iter()
            .find(|x| x.repo == "acme/api")
            .unwrap()
            .blocked_on,
        ["acme/shared-lib"]
    );

    // Land everything in order.
    for repo in ["acme/shared-lib", "acme/api", "acme/web"] {
        for step in ["implement", "test", "pr"] {
            let id = format!("{repo}:{step}");
            plan.start(&id, "begin").unwrap();
            plan.pass(&id, "verified against git").unwrap();
        }
    }
    assert!(fleet_view(&plan).iter().all(|r| r.state == RepoState::Done));

    // The shared library's PR is reopened: api and web must re-run.
    let marked = plan
        .reopen("acme/shared-lib:pr", "review asked for a rename")
        .unwrap();
    assert!(marked.contains(&"acme/api:implement".to_string()));
    assert!(marked.contains(&"acme/web:pr".to_string()));
    assert!(!marked.iter().any(|m| m.starts_with("acme/shared-lib")));
    let fleet = fleet_view(&plan);
    assert_eq!(state_of(&fleet, "acme/api"), RepoState::NeedsRerun);
    assert_eq!(state_of(&fleet, "acme/web"), RepoState::NeedsRerun);
    assert_eq!(plan.get("acme/web:pr").unwrap().state, State::NeedsRerun);
}

#[test]
fn a_dependency_cycle_between_routed_repos_is_refused() {
    let mut cfg = config();
    cfg.repos[2].depends_on = s(&["acme/web"]);
    let routing = route(&cfg, &three_repo_ticket());
    assert!(matches!(
        build_plan(&cfg, &routing),
        Err(PlanBuildError::DependencyCycle(_))
    ));
}

#[test]
fn drift_fixture_is_flagged() {
    let a = tmp("drift-a");
    let b = tmp("drift-b");
    let c = tmp("drift-c");
    write(
        &a,
        "package.json",
        r#"{"dependencies":{"react":"^18.2.0","lodash":"4.17.21"},"devDependencies":{"typescript":"~5.4.0"}}"#,
    );
    write(
        &b,
        "package.json",
        r#"{"dependencies":{"react":"^17.0.2","lodash":"^4.17.21"},"devDependencies":{"typescript":"5.3.3"}}"#,
    );
    write(
        &c,
        "Cargo.toml",
        "[package]\nname = \"x\"\n[dependencies]\nserde = \"1.0\"\n",
    );
    write(&c, "requirements.txt", "flask==2.0.1\n");
    write(&b, "requirements.txt", "flask==2.3.0\n");
    let manifests = vec![
        read_manifest("acme/web", &a),
        read_manifest("acme/admin", &b),
        read_manifest("acme/api", &c),
    ];
    let found = drift(&manifests);
    let names: Vec<&str> = found.iter().map(|d| d.package.as_str()).collect();
    // lodash agrees once ranges are normalised, serde is in one repo only.
    assert_eq!(names, ["npm:react", "npm:typescript", "pip:flask"]);
    assert_eq!(found[0].kind, DriftKind::Major); // 18 vs 17
    assert_eq!(found[1].kind, DriftKind::Minor); // 5.4 vs 5.3
    assert_eq!(found[2].kind, DriftKind::Minor); // 2.0 vs 2.3
    assert_eq!(found[0].versions[0].repo, "acme/web");
}

#[test]
fn unrouted_repo_is_probed_and_gets_a_proposal() {
    let cfg = config();
    let ticket = RouteTicket {
        id: "ACME-77".into(),
        title: "Update the billing worker repo:acme/billing-worker".into(),
        description: "Retry failed jobs.".into(),
        labels: vec![],
    };
    let routing = route(&cfg, &ticket);
    assert!(routing.routes.is_empty());
    assert_eq!(routing.unrouted, ["acme/billing-worker"]);

    let dir = tmp("billing-worker");
    write(
        &dir,
        "package.json",
        r#"{"scripts":{"build":"tsc","typecheck":"tsc --noEmit","test":"vitest run","lint":"eslint ."},
            "dependencies":{"express":"4.19.0"},"devDependencies":{"vitest":"1.0.0","typescript":"5.4.0"}}"#,
    );
    write(&dir, "pnpm-lock.yaml", "lockfileVersion: 9\n");
    write(&dir, "tsconfig.json", "{}");
    write(&dir, "src/index.ts", "export {};\n");
    write(&dir, ".github/workflows/ci.yml", "name: ci\n");
    write(&dir, "README.md", "# worker\n");

    let p = probe("acme/billing-worker", &dir);
    assert!(p.exists && p.has_ci && p.has_readme);
    assert_eq!(p.package_manager.as_deref(), Some("pnpm"));
    assert_eq!(p.test_command.as_deref(), Some("pnpm test"));
    assert_eq!(
        p.build_command.as_deref(),
        Some("pnpm run typecheck"),
        "2.4.4: a typecheck script, never `build`"
    );
    assert_eq!(p.languages, ["JavaScript", "TypeScript"]);
    assert_eq!(p.frameworks, ["Express", "Vitest"]);
    assert_eq!(p.top_dirs, ["src"]);
    assert_eq!(p, probe("acme/billing-worker", &dir)); // deterministic

    let prop = propose(&p);
    assert_eq!(prop.agent_name, "billing-worker-agent");
    assert_eq!(prop.skill_name, "billing-worker-repo");
    assert!(prop.agent_markdown.contains("`pnpm test`"));
    assert!(prop.agent_markdown.contains("status: proposed"));
    assert!(prop.agent_markdown.contains("Never merge"));
    assert!(prop.skill_markdown.contains("Top-level folders: src"));
    assert!(!prop.evidence.is_empty());
    // Proposing writes nothing into the repo.
    assert!(!dir.join("agents").exists());
}

#[test]
fn the_e2e_setup_is_part_of_the_stack_in_any_ecosystem() {
    // A React Native app with Detox (and jest-cucumber specs) was profiled as "Jest, React" only.
    let rn = tmp("rn-detox");
    write(
        &rn,
        "package.json",
        r#"{"dependencies":{"react":"18"},"devDependencies":{"jest":"30","detox":"20","jest-cucumber":"4"}}"#,
    );
    write(&rn, ".detoxrc.js", "module.exports = {};\n");
    let p = probe("acme/mobile", &rn);
    assert_eq!(p.frameworks, ["Detox", "Jest", "React"]);
    assert!(
        p.evidence.iter().any(|e| e == "E2E: Detox (.detoxrc.js)"),
        "{:?}",
        p.evidence
    );
    assert!(propose(&p).agent_markdown.contains("(Detox, Jest, React)"));

    // A Detox dependency with no e2e/ folder and no config is not a setup; with e2e/ it is.
    let lib = tmp("rn-detox-dep");
    write(
        &lib,
        "package.json",
        r#"{"devDependencies":{"detox":"20"}}"#,
    );
    assert!(probe("acme/lib", &lib).frameworks.is_empty());
    write(&lib, "e2e/starter.test.js", "");
    assert!(probe("acme/lib", &lib)
        .evidence
        .iter()
        .any(|e| e == "E2E: Detox (e2e/ with detox in package.json)"));

    // Native Android and Flutter, and Maestro flows, from their own files.
    let android = tmp("android-espresso");
    write(&android, "app/build.gradle.kts", "dependencies { androidTestImplementation(\"androidx.test.espresso:espresso-core:3.6.1\") }\n");
    assert!(probe("acme/android", &android)
        .frameworks
        .contains(&"Espresso".to_string()));
    let flutter = tmp("flutter-it");
    write(
        &flutter,
        "pubspec.yaml",
        "dev_dependencies:\n  integration_test:\n    sdk: flutter\n",
    );
    write(
        &flutter,
        ".maestro/login.yaml",
        "appId: com.acme\n---\n- launchApp\n",
    );
    assert_eq!(
        probe("acme/flutter", &flutter).frameworks,
        ["Flutter integration_test", "Maestro"]
    );
}

#[test]
fn every_ecosystem_names_its_language_and_its_own_test_command() {
    // Beyond Node, Rust, Python, Go, Maven, Gradle and .NET.
    let ex = tmp("elixir");
    write(&ex, "mix.exs", "defmodule App.MixProject do\nend\n");
    let p = probe("acme/billing", &ex);
    assert_eq!(p.languages, ["Elixir"]);
    assert_eq!(p.test_command.as_deref(), Some("mix test"));

    let fl = tmp("flutter");
    write(
        &fl,
        "pubspec.yaml",
        "dependencies:\n  flutter:\n    sdk: flutter\n",
    );
    assert_eq!(
        probe("acme/app", &fl).test_command.as_deref(),
        Some("flutter test")
    );

    // A React Native app's Gemfile that only holds fastlane and CocoaPods is not Ruby.
    let rn = tmp("rn-gemfile");
    write(
        &rn,
        "package.json",
        r#"{"dependencies":{"react-native":"0.76"}}"#,
    );
    write(
        &rn,
        "Gemfile",
        "source 'https://gems.example.test'\ngem 'fastlane'\ngem 'cocoapods'\n",
    );
    assert!(!probe("acme/mobile", &rn)
        .languages
        .contains(&"Ruby".to_string()));
    write(&rn, "Gemfile", "gem 'rails'\n");
    assert!(probe("acme/mobile", &rn)
        .languages
        .contains(&"Ruby".to_string()));
}

#[test]
fn a_missing_repo_path_probes_as_absent_with_a_reason() {
    let p = probe("acme/ghost", Path::new("definitely/not/here"));
    assert!(!p.exists);
    assert!(p.evidence[0].contains("does not exist"));
    assert!(propose(&p).agent_markdown.contains("not detected"));
}

/// The probe names the same typecheck scripts as the extension's scriptSafety.ts (TYPECHECK_SCRIPTS), in the same order.
#[test]
fn the_probe_knows_every_typecheck_script_the_extension_accepts() {
    for (script, want) in [
        ("types:check", "npm run types:check"),
        ("typecheck:all", "npm run typecheck:all"),
        ("check-types", "npm run check-types"),
    ] {
        let dir = tmp(&format!("tc-{}", script.replace(':', "-")));
        write(
            &dir,
            "package.json",
            &format!(r#"{{"scripts":{{"build":"tsc","{script}":"tsc --noEmit"}}}}"#),
        );
        let p = probe("acme/tc", &dir);
        assert_eq!(p.build_command.as_deref(), Some(want), "{script}");
    }
}
