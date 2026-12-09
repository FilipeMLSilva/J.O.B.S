//! E6 / M2 fixture: one recorded week. A repeated pattern becomes a proposal,
//! noise does not, a removed rule never comes back, and a thin record says
//! "not enough data yet".

use jobs_learn::{analyze, RuleStatus, RuleStore, Scope, Status};
use jobs_record::UsageEvent;

const DAY: u64 = 86_400_000;

fn ev(day: u64, tool: &str, mode: &str, repo: Option<&str>, kind: &str) -> UsageEvent {
    UsageEvent {
        at: day * DAY + 1_000,
        tool: tool.into(),
        mode: mode.into(),
        repo: repo.map(String::from),
        kind: kind.into(),
        outcome: "ok".into(),
        correction: None,
    }
}

fn week() -> Vec<UsageEvent> {
    let mut v = Vec::new();
    // The habit: PR reviews in repo #2 (r2) go through the review-draft tool,
    // six times over three days.
    for d in [0, 0, 1, 1, 2, 2] {
        v.push(ev(d, "jobs_reviewDraft", "dev", Some("r2"), "pr_review"));
    }
    // A second habit, mode-wide: in PO mode, story checks, across three repos, seven times over seven days.
    for (d, r) in [
        (0, "r1"),
        (1, "r2"),
        (2, "r3"),
        (3, "r1"),
        (4, "r3"),
        (5, "r2"),
        (6, "r1"),
    ] {
        v.push(ev(d, "jobs_storyCheck", "po", Some(r), "story_check"));
    }
    // Noise: one-offs, a same-day burst, and a pair on two days.
    v.push(ev(0, "jobs_inbox", "dev", Some("r1"), "inbox"));
    v.push(ev(1, "jobs_docsSearch", "any", None, "docs_search"));
    v.push(ev(2, "jobs_planTicket", "dev", Some("r3"), "ticket_plan"));
    v.push(ev(3, "jobs_archiveSearch", "any", None, "archive_search"));
    v.push(ev(4, "jobs_secretScan", "dev", Some("r1"), "secret_scan"));
    v.push(ev(4, "jobs_secretScan", "dev", Some("r1"), "secret_scan"));
    v.push(ev(1, "jobs_docsSearch", "any", Some("r4"), "docs_search"));
    v.push(ev(5, "jobs_docsSearch", "any", Some("r4"), "docs_search"));
    // A command is recorded but never turned into a rule.
    v.push(ev(5, "jobs.openInbox", "any", None, "command"));
    v
}

#[test]
fn the_habit_becomes_a_proposal_and_noise_does_not() {
    let a = analyze(&week(), &Default::default());
    assert_eq!(a.status, Status::Ready, "{}", a.message);
    let pairs: Vec<(Scope, &str, &str)> = a
        .proposals
        .iter()
        .map(|p| (p.scope, p.kind.as_str(), p.tool.as_str()))
        .collect();
    assert!(
        pairs.contains(&(Scope::Repo, "pr_review", "jobs_reviewDraft")),
        "{pairs:?}"
    );
    assert!(
        pairs.contains(&(Scope::Mode, "story_check", "jobs_storyCheck")),
        "{pairs:?}"
    );
    assert_eq!(a.proposals.len(), 2, "noise leaked in: {pairs:?}");
    let repo_rule = a.proposals.iter().find(|p| p.scope == Scope::Repo).unwrap();
    assert_eq!(repo_rule.repo.as_deref(), Some("r2"));
    assert!(repo_rule.text.contains("PR reviews") && repo_rule.text.contains("`jobs_reviewDraft`"));
    let mode_rule = a.proposals.iter().find(|p| p.scope == Scope::Mode).unwrap();
    assert!(mode_rule.text.starts_with("In PO mode, for story checks"));
    assert!(a.alpha > 0.0 && a.alpha < 1.0 && a.cells_tested > 0);
}

#[test]
fn a_thin_record_says_not_enough_data() {
    let thin = vec![
        ev(0, "jobs_reviewDraft", "dev", Some("r2"), "pr_review"),
        ev(1, "jobs_inbox", "dev", Some("r1"), "inbox"),
        ev(2, "jobs_docsSearch", "any", None, "docs_search"),
    ];
    let a = analyze(&thin, &Default::default());
    assert_eq!(a.status, Status::NotEnoughData);
    assert!(
        a.message.starts_with("Not enough data yet"),
        "{}",
        a.message
    );
    assert!(a.proposals.is_empty());
    assert_eq!(
        analyze(&[], &Default::default()).status,
        Status::NotEnoughData
    );
}

#[test]
fn a_tool_the_person_keeps_correcting_is_not_a_preference() {
    let mut v = week();
    for e in v.iter_mut().filter(|e| e.tool == "jobs_reviewDraft") {
        e.correction = Some("rejected_draft".into());
    }
    let a = analyze(&v, &Default::default());
    assert!(a.proposals.iter().all(|p| p.tool != "jobs_reviewDraft"));
}

#[test]
fn a_same_day_burst_is_not_a_habit() {
    let burst: Vec<UsageEvent> = (0..8)
        .map(|_| ev(3, "jobs_reviewDraft", "dev", Some("r2"), "pr_review"))
        .collect();
    assert_eq!(
        analyze(&burst, &Default::default()).status,
        Status::NotEnoughData
    );
}

include!("support/scratch.rs");

#[test]
fn a_removed_rule_never_comes_back() {
    let dir = scratch_register(
        std::env::temp_dir().join(format!("jobs-learn-fixture-{}", std::process::id())),
    );
    let _ = std::fs::remove_dir_all(&dir);
    let file = dir.join("learn.json");
    let mut store = RuleStore::open(&file).unwrap();

    let first = analyze(&week(), &store.known_ids());
    let target = first
        .proposals
        .iter()
        .find(|p| p.scope == Scope::Repo)
        .unwrap()
        .clone();
    store.approve(&target).unwrap();
    assert_eq!(store.repo_texts("r2").len(), 1);
    store.remove(&target.id).unwrap();
    assert!(store.repo_texts("r2").is_empty());

    // Same week again, and again after a reload from disk: no proposal for it.
    let reopened = RuleStore::open(&file).unwrap();
    for s in [&store, &reopened] {
        let again = analyze(&week(), &s.known_ids());
        assert!(again.proposals.iter().all(|p| p.id != target.id));
    }
    // It cannot be approved back, and the tombstone holds no text.
    assert!(store.approve(&target).is_err());
    let r = reopened
        .state
        .rules
        .iter()
        .find(|r| r.id == target.id)
        .unwrap();
    assert_eq!(r.status, RuleStatus::Removed);
    assert!(r.text.is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}
