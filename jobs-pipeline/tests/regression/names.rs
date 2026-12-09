//! Names and text: tickets with Unicode, emoji, RTL and very long titles; slugs and branch patterns that could
//! produce an invalid git ref; key case (lower-case keys in, upper-case keys out). Branch names are checked by the real
//! `git check-ref-format`, not by a copy of its rules.

use jobs_pipeline::dev::adhoc::{
    branch_name, branch_pattern_problem, is_real_key, is_valid_key, plan_rekey, pr_title,
    render_branch, slug_words, slugify, DEFAULT_BRANCH_PATTERN,
};
use std::process::Command;

fn valid_ref(name: &str) -> bool {
    Command::new("git")
        .args(["check-ref-format", "--branch", name])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

const NASTY_TITLES: &[&str] = &[
    "",
    "   ",
    "Fix the login \u{1F680} flow",
    "\u{1F680}\u{1F680}\u{1F680}",
    "\u{05DE}\u{05E2}\u{05E8}\u{05DB}\u{05EA} \u{05D4}\u{05EA}\u{05D7}\u{05D1}\u{05E8}\u{05D5}\u{05EA}",
    "\u{0627}\u{0644}\u{062A}\u{0633}\u{062C}\u{064A}\u{0644} fails with ABC-1",
    "r\u{00E9}sum\u{00E9} export \u{4E2D}\u{6587}",
    "a.lock",
    "..",
    "-leading-dash",
    "@{upstream}",
    r"has spaces and/slashes\and:colons?*[~^",
    "trailing dot.",
    "new\nline\ttab",
    "x.lock x.lock x.lock x.lock x.lock",
    "...hidden",
];

#[test]
fn slugs_are_plain_ascii_words_whatever_the_title() {
    for t in NASTY_TITLES {
        let s = slugify(t);
        assert!(!s.is_empty(), "{t:?} gave an empty slug");
        assert!(s.len() <= 40, "{t:?} gave {} characters", s.len());
        assert!(
            s.chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-'),
            "{t:?} -> {s:?}"
        );
        assert!(!s.starts_with('-') && !s.ends_with('-') && !s.contains("--"));
    }
}

#[test]
fn a_title_with_no_usable_characters_is_work() {
    assert_eq!(slugify(""), "work");
    assert_eq!(slugify("\u{1F680}\u{1F680}"), "work");
    assert_eq!(slugify("\u{05DE}\u{05E2}\u{05E8}"), "work");
    assert_eq!(slugify("...."), "work");
}

#[test]
fn unicode_inside_a_title_splits_words_and_keeps_the_ascii_ones() {
    assert_eq!(
        slugify("Fix the login \u{1F680} flow"),
        "fix-the-login-flow"
    );
    assert_eq!(slugify("r\u{00E9}sum\u{00E9} export"), "r-sum-export");
}

#[test]
fn a_title_over_500_characters_gives_a_short_slug_and_a_valid_branch() {
    let long = "word ".repeat(120);
    assert!(long.len() > 500);
    let s = slugify(&long);
    assert!(s.len() <= 40 && !s.ends_with('-'), "{s:?}");
    let one_word = "x".repeat(600);
    assert_eq!(slugify(&one_word).len(), 40);
    let b = branch_name("ABC-1", &long);
    assert!(valid_ref(&b), "{b}");
    assert!(
        b.len() <= "feature/ABC-1-".len() + 100 && b.ends_with("-word"),
        "{b}"
    );
}

#[test]
fn slug_words_keeps_the_title_verbatim_up_to_a_hundred_characters() {
    let long = "alpha beta gamma delta epsilon zeta eta theta ".repeat(40);
    let s = slug_words(&long);
    assert!(
        s.len() <= 100 && s.starts_with("alpha-beta-gamma-delta-epsilon-zeta") && !s.ends_with('-'),
        "{s}"
    );
    // never cut mid-word
    assert!(
        ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"]
            .iter()
            .any(|w| s.ends_with(w)),
        "{s}"
    );
    assert_eq!(slug_words("one"), "one");
    assert_eq!(
        slug_words("widget-api: Decouple the cache dependency to keep serving"),
        "widget-api-decouple-the-cache-dependency-to-keep-serving"
    );
}

#[test]
fn every_nasty_title_renders_a_branch_git_accepts() {
    for t in NASTY_TITLES {
        for key in ["ABC-1", "abc-1", "TASK-0000"] {
            let b = branch_name(key, t);
            assert!(valid_ref(&b), "title {t:?} key {key} gave {b:?}");
            let custom = render_branch("jobs/{ticket}/{slug}", key, t);
            assert!(valid_ref(&custom), "title {t:?} gave {custom:?}");
        }
    }
}

#[test]
fn the_default_pattern_upper_cases_the_key_and_a_lower_pattern_lower_cases_it() {
    // J4: the work repos' hooks need branch feature/<KEY>-<n>-... with the key in upper case.
    assert_eq!(
        render_branch(DEFAULT_BRANCH_PATTERN, "abc-101", "Add a limiter"),
        "feature/ABC-101-add-a-limiter"
    );
    assert_eq!(
        render_branch("jobs/{ticket}-{slug}", "ABC-101", "Add a limiter"),
        "jobs/abc-101-add-a-limiter"
    );
    assert_eq!(render_branch("   ", "ABC-1", "x"), "feature/ABC-1-x");
}

#[test]
fn key_shapes_lower_case_and_look_alikes_are_not_valid_keys() {
    for ok in ["ABC-1", "A-1", "AB_C2-123", "TASK-0000"] {
        assert!(is_valid_key(ok), "{ok}");
    }
    for bad in [
        "abc-1",
        "ABC-",
        "-1",
        "ABC",
        "ABC-1\n",
        "ABC-1 ",
        " ABC-1",
        "ABC--1",
        "AB-C-1",
        "1BC-1",
        "\u{0391}\u{0392}\u{0393}-1",
        "ABC-\u{0661}",
        "",
    ] {
        assert!(!is_valid_key(bad), "{bad:?}");
    }
    assert!(is_real_key("ABC-1") && !is_real_key("task-0000") && !is_real_key("TASK-0000"));
}

#[test]
fn a_branch_pattern_that_fills_into_an_invalid_ref_is_refused() {
    // Each of these passes a "letters, digits and . _ - /" character test but git refuses the name.
    for bad in [
        "feature/{TICKET}.lock",
        "feature/{TICKET}-{slug}.lock",
        "feature/.{TICKET}",
        "feature/{TICKET}/.hidden",
        "feature/{TICKET}.",
        "{TICKET}.lock/{slug}",
        "feature/{TICKET}/{slug}.lock",
    ] {
        assert!(branch_pattern_problem(bad).is_some(), "{bad} was accepted");
    }
    for bad in [
        "{slug}",
        "feature/{TICKET} {slug}",
        "feature/{TICKET}..{slug}",
        "-{TICKET}",
        "/{TICKET}",
        "feature//{TICKET}",
        "feature/{TICKET}@{slug}",
        "feature/{TICKET}~{slug}",
        "feature/{TICKET}:{slug}",
        "",
    ] {
        assert!(
            branch_pattern_problem(bad).is_some(),
            "{bad:?} was accepted"
        );
    }
    for ok in [
        "feature/{TICKET}-{slug}",
        "jobs/{ticket}-{slug}",
        "{TICKET}",
        "bug/{ticket}/{slug}",
        "release.{TICKET}",
    ] {
        assert!(branch_pattern_problem(ok).is_none(), "{ok} was refused");
        assert!(valid_ref(&render_branch(ok, "ABC-1", "Some title")), "{ok}");
    }
}

#[test]
fn a_pr_title_keeps_the_ticket_title_verbatim() {
    assert_eq!(
        pr_title("ABC-1", "  Fix \u{1F680}  "),
        "[ABC-1] - Fix \u{1F680}"
    );
    assert_eq!(pr_title("ABC-1", ""), "[ABC-1] - ");
}

#[test]
fn rekeying_with_a_hostile_title_still_names_a_valid_branch() {
    for t in NASTY_TITLES {
        let plan = plan_rekey(
            "TASK-0000",
            "abc-9".to_uppercase().as_str(),
            "scratch",
            t,
            None,
        )
        .expect("a real key re-keys");
        assert!(valid_ref(&plan.new_branch), "{t:?} -> {}", plan.new_branch);
        assert!(plan.new_pr_title.starts_with("[ABC-9]"));
    }
    assert!(plan_rekey("TASK-0000", "abc-9", "b", "t", None).is_err());
    assert!(plan_rekey("ABC-1", "ABC-9", "b", "t", None).is_err());
}
