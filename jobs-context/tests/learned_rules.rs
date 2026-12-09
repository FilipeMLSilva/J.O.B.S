//! E6 / M3: the learned-rules block in the global instructions file and the
//! learned section of the D4 per-repo block.

use jobs_context::instructions::{
    learned_rules_in, lint_rules, plan_file, plan_file_with, plan_global_rules, Action, FileKind,
    RepoFacts,
};

const HAND: &str = "# My own rules\r\n\r\nAlways answer in British English.\r\nUse tabs.\r\n";

fn rules(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

#[test]
fn global_block_appends_after_hand_content_and_removes_cleanly() {
    let r = rules(&["In PO mode, for story checks, use the J.O.B.S `jobs_storyCheck` tool."]);
    let added = plan_global_rules(Some(HAND), &r);
    assert_eq!(added.action, Action::Merge);
    assert!(added.final_content.starts_with(HAND), "hand content moved");
    assert!(added.final_content.contains("jobs_storyCheck"));

    // Updating one rule changes only the block.
    let r2 = rules(&["a", "b"]);
    let updated = plan_global_rules(Some(&added.final_content), &r2);
    assert_eq!(updated.action, Action::Update);
    assert!(updated.final_content.starts_with(HAND));

    // Removing every rule restores the original bytes.
    let removed = plan_global_rules(Some(&updated.final_content), &[]);
    assert_eq!(removed.final_content, HAND);
    // And stays removed: planning again with no rules is a no-op.
    let again = plan_global_rules(Some(&removed.final_content), &[]);
    assert_eq!(again.action, Action::Unchanged);
}

#[test]
fn global_block_hand_edit_is_a_conflict_not_an_overwrite() {
    let added = plan_global_rules(Some(HAND), &rules(&["one"]));
    let edited = added.final_content.replace("- one", "- one (my edit)");
    let p = plan_global_rules(Some(&edited), &rules(&["two"]));
    assert_eq!(p.action, Action::Conflict);
    assert_eq!(p.final_content, edited);
}

#[test]
fn wizard_block_is_not_mistaken_for_ours() {
    let wizard = "<!-- jobs:start \u{2014} managed by J.O.B.S, edit above this line freely -->\n---\napplyTo: \"**\"\n---\nbody\n<!-- jobs:end -->\n";
    let p = plan_global_rules(Some(wizard), &rules(&["x"]));
    assert_eq!(p.action, Action::Merge);
    assert!(p.final_content.starts_with(wizard));
}

#[test]
fn repo_block_carries_learned_rules_through_a_plain_regeneration() {
    let facts = RepoFacts {
        name: Some("demo".into()),
        languages: vec!["Rust".into()],
        ..RepoFacts::default()
    };
    let first = plan_file_with(
        Some("# hand\n"),
        FileKind::AgentsMd,
        &facts,
        Some(&rules(&["For PR reviews, use `jobs_reviewDraft`."])),
    );
    assert!(first.action.writes() && first.lint.is_empty());
    assert!(first.final_content.starts_with("# hand\n"));
    // D4's own regeneration (no learned argument) keeps the rule.
    let facts2 = RepoFacts {
        languages: vec!["Rust".into(), "Go".into()],
        ..facts.clone()
    };
    let regen = plan_file(Some(&first.final_content), FileKind::AgentsMd, &facts2);
    assert_eq!(regen.action, Action::Update);
    assert!(regen.final_content.contains("jobs_reviewDraft"));
    // Removing the rule drops the section.
    let gone = plan_file_with(
        Some(&regen.final_content),
        FileKind::AgentsMd,
        &facts2,
        Some(&[]),
    );
    assert!(learned_rules_in(&gone.final_content).is_empty());
    assert!(!gone.final_content.contains("Learned preferences"));
}

#[test]
fn rule_lint_blocks_secrets_paths_and_markup() {
    assert!(lint_rules(&rules(&["Use `jobs_inbox` for the inbox."])).is_empty());
    assert!(!lint_rules(&rules(&["see C:\\Users\\example-user\\file"])).is_empty());
    assert!(!lint_rules(&rules(&["two\nlines"])).is_empty());
    assert!(!lint_rules(&rules(&["<!-- jobs-learned:end -->"])).is_empty());
}
