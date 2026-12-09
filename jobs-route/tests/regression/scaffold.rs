//! Stage K: the scaffold is deterministic (golden files) and an unknown stack asks for its commands.

use std::fs;
use std::path::PathBuf;

use jobs_route::{
    scaffold, suggest_name, Commands, RepoProbe, Scaffold, ScaffoldInput, Stack, StackId,
};

/// Set `JOBS_UPDATE_GOLDEN=1` to rewrite the golden files, then read the diff before committing it.
fn check_golden(name: &str, actual: &str) {
    if std::env::var_os("JOBS_UPDATE_GOLDEN").is_some() {
        let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests")
            .join("golden")
            .join(name);
        fs::write(p, actual).unwrap();
    }
    assert_eq!(actual, golden(name), "golden file {name}");
}

fn golden(name: &str) -> String {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("golden")
        .join(name);
    fs::read_to_string(&p).unwrap_or_else(|e| panic!("{}: {e}", p.display()))
}

fn s(v: &str) -> Option<String> {
    Some(v.to_string())
}

fn kotlin_input(commands: Option<Commands>) -> ScaffoldInput {
    ScaffoldInput {
        name: "payments-agent".into(),
        repos: vec![
            "acme/payments-b".into(),
            "acme/payments-a".into(),
            "acme/payments-a".into(),
        ],
        stack: Stack {
            id: StackId::Unhandled,
            signature: "kotlin+gradle".into(),
            evidence: vec!["build.gradle.kts present".into()],
        },
        probe: RepoProbe {
            repo: "acme/payments-a".into(),
            exists: true,
            top_dirs: vec!["src".into(), "app".into()],
            // the probe's own guess for gradle: only ever a suggestion
            test_command: s("gradle test"),
            ..Default::default()
        },
        commands,
    }
}

fn node_input() -> ScaffoldInput {
    ScaffoldInput {
        name: "web-agent".into(),
        repos: vec!["acme/web".into()],
        stack: Stack {
            id: StackId::Unhandled,
            signature: "node+next+pnpm".into(),
            evidence: vec![
                "package.json depends on a Node server framework (next)".into(),
                "pnpm chosen from the lockfile (npm when there is none)".into(),
            ],
        },
        probe: RepoProbe {
            repo: "acme/web".into(),
            exists: true,
            top_dirs: vec!["pages".into(), "lib".into()],
            build_command: s("pnpm run build"),
            test_command: s("pnpm test"),
            lint_command: s("pnpm run lint"),
            ..Default::default()
        },
        commands: None,
    }
}

fn ready(sc: Scaffold) -> String {
    match sc {
        Scaffold::Ready { markdown, .. } => markdown,
        other => panic!("expected a ready scaffold, got {other:?}"),
    }
}

#[test]
fn unknown_stack_asks_for_build_and_test_and_never_guesses() {
    match scaffold(&kotlin_input(None)) {
        Scaffold::NeedsCommands {
            missing,
            suggestions,
        } => {
            assert_eq!(missing, vec!["build", "test"]);
            // The probe's `gradle test` is offered as a suggestion for the question, not used.
            assert_eq!(suggestions.test.as_deref(), Some("gradle test"));
        }
        other => panic!("must ask, got {other:?}"),
    }
}

#[test]
fn only_the_missing_command_is_asked_for() {
    let c = Commands {
        build: s("./gradlew assemble"),
        ..Default::default()
    };
    match scaffold(&kotlin_input(Some(c))) {
        Scaffold::NeedsCommands { missing, .. } => assert_eq!(missing, vec!["test"]),
        other => panic!("{other:?}"),
    }
}

#[test]
fn blank_answers_count_as_missing() {
    let c = Commands {
        build: s("   "),
        test: s(""),
        lint: None,
    };
    match scaffold(&kotlin_input(Some(c))) {
        Scaffold::NeedsCommands { missing, .. } => assert_eq!(missing, vec!["build", "test"]),
        other => panic!("{other:?}"),
    }
}

#[test]
fn generic_scaffold_with_given_commands_matches_the_golden_file() {
    let c = Commands {
        build: s("  ./gradlew assemble "),
        test: s("./gradlew test"),
        lint: None,
    };
    let md = ready(scaffold(&kotlin_input(Some(c))));
    check_golden("scaffold_generic.md", &md);
}

#[test]
fn a_node_repo_is_scaffolded_from_the_commands_it_is_given_golden() {
    // The probe's package.json scripts are suggestions for the question, never taken on their own; the commands are given.
    let mut i = node_input();
    i.commands = Some(Commands {
        build: s("pnpm run build"),
        test: s("pnpm test"),
        lint: s("pnpm run lint"),
    });
    let md = ready(scaffold(&i));
    check_golden("scaffold_node.md", &md);
}

#[test]
fn the_probes_scripts_are_only_suggested_never_used_on_their_own() {
    match scaffold(&node_input()) {
        Scaffold::NeedsCommands {
            missing,
            suggestions,
        } => {
            assert_eq!(missing, vec!["build", "test"]);
            assert_eq!(suggestions.build.as_deref(), Some("pnpm run build"));
            assert_eq!(suggestions.test.as_deref(), Some("pnpm test"));
        }
        other => panic!("must ask, got {other:?}"),
    }
}

#[test]
fn given_commands_beat_the_probe() {
    let mut i = node_input();
    i.commands = Some(Commands {
        build: s("pnpm run build"),
        test: s("pnpm vitest run"),
        ..Default::default()
    });
    let md = ready(scaffold(&i));
    assert!(md.contains("- Test: `pnpm vitest run`"));
    assert!(md.contains("- Build: `pnpm run build`"));
    assert!(!md.contains("`pnpm test`"));
}

#[test]
fn the_same_input_gives_the_same_bytes() {
    let c = Commands {
        build: s("b"),
        test: s("t"),
        lint: s("l"),
    };
    let a = ready(scaffold(&kotlin_input(Some(c.clone()))));
    let b = ready(scaffold(&kotlin_input(Some(c))));
    assert_eq!(a, b);
}

#[test]
fn a_detected_stack_without_scripts_still_asks() {
    let mut i = node_input();
    i.probe.build_command = None;
    i.probe.test_command = None;
    match scaffold(&i) {
        Scaffold::NeedsCommands { missing, .. } => assert_eq!(missing, vec!["build", "test"]),
        other => panic!("{other:?}"),
    }
}

#[test]
fn names_are_slugs() {
    assert_eq!(
        suggest_name("node+next+pnpm", &["acme/Web_App".into()]),
        "web-app-agent"
    );
    assert_eq!(
        suggest_name("kotlin+gradle", &["a/x".into(), "a/y".into()]),
        "kotlin-gradle-agent"
    );
    assert_eq!(suggest_name("", &[]), "custom-agent");
    assert_eq!(suggest_name("++", &[]), "custom-agent");
}
