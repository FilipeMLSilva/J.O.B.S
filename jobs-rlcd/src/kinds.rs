//! The allow-list (C9: "only reversible internal decisions qualify"). It is
//! positive: a kind not listed here can never be auto-decided, so a new
//! decision kind (or a posting/merge/Jira-write one) defaults to "ask".

/// Decision kinds the model may ever act on. Each is calibrated separately.
pub const ALLOWED_KINDS: [&str; 5] = [
    "route_repo",
    "retry_or_stop",
    "read_ambiguity",
    "split_milestone",
    "review-dispute",
];

/// The verdicts of a disputed review finding, in option order (`review-dispute`'s labels). Fix now and Disregard are reversible. A follow-up story is a
/// Jira write, so its option carries [`STORY_ACTION`], which is never in [`ALLOWED_ACTIONS`]: that verdict always asks, whatever the model says.
pub const REVIEW_DISPUTE_VERDICTS: [&str; 3] = ["fix_now", "follow_up", "disregard"];

/// The action a follow-up story option names (a Jira write).
pub const STORY_ACTION: &str = "create_story";

/// The typed features of a `review-dispute` request: severity, the evidence (call-graph reach, whether a test fails), fix size, rounds spent and whether
/// the finding cites a criterion. Short typed values only; the finding's text is never a feature.
pub const REVIEW_DISPUTE_FEATURES: [&str; 6] = [
    "severity",
    "reach",
    "test_fails",
    "fix_size",
    "rounds",
    "cites_criterion",
];

/// Option actions (`DecisionAction`, snake_case) an auto-decision may pick.
/// Anything else (posting a review, reclassifying a sensitive ticket, Jira
/// creation) always asks even inside an allowed kind. An option with no
/// action (a repo name, an ambiguity reading) is fine.
pub const ALLOWED_ACTIONS: [&str; 4] = ["retry_pipeline", "take_over", "park", "route_to_repo"];

/// Raw request/ledger kinds that feed each allow-listed kind. The data of
/// every raw kind under one canonical kind is one pool, but each canonical
/// kind keeps its own data-sufficiency gate and its own calibrated threshold.
///
/// - `route_repo`: which repo a ticket goes to when routing is ambiguous.
/// - `retry_or_stop`: the A7 `breakpoint_failed_twice` stop and the
///   retry-vs-park variants.
/// - `read_ambiguity`: a Dev-mode choice between internal readings of a
///   ticket. P5's PO interpretation choices are not here: see
///   [`PO_ASK_ONLY_WHY`].
pub const MAPPED: [(&str, &[&str]); 3] = [
    ("route_repo", &["route_repo", "route_ambiguous"]),
    (
        "retry_or_stop",
        &[
            "retry_or_stop",
            "breakpoint_failed_twice",
            "retry_or_park",
            "retry_or_take_over",
        ],
    ),
    (
        "read_ambiguity",
        &["read_ambiguity", "interpretation_choice"],
    ),
];

/// Kinds that look close to an allowed one but never auto-decide, with the
/// plain reason shown in the Local decisions view.
pub const ASK_ONLY: [(&str, &str); 7] = [
    ("unrouted_repo", "writes agent and skill files"),
    ("review_post", "posts a review"),
    ("worklog_post", "posts a Jira worklog"),
    ("sensitive_ticket", "security ticket"),
    ("secret_in_diff", "possible secret in the diff"),
    ("adhoc_promotion", "writes to the ticket pipeline"),
    ("merge", "merging"),
];

/// Why PO interpretation kinds stay ask-only (2 lines, per the C9 brief).
pub const PO_ASK_ONLY_WHY: &str = "PO rows carry no stated confidence, so the model has only a bare option position to learn from, and a reading there can feed a story write. They stay ask-only until PO answers carry a scored confidence.";

/// Map a ledger/request kind onto an allow-listed kind, or `None`.
/// `unrouted_repo` (it writes agent/skill files), `secret_in_diff`,
/// `sensitive_ticket`, `adhoc_promotion`, `review_post`, `worklog_post` and
/// every approval deliberately map to nothing.
pub fn canonical_kind(raw: &str) -> Option<&'static str> {
    if let Some((k, _)) = MAPPED.iter().find(|(_, raws)| raws.contains(&raw)) {
        return Some(k);
    }
    ALLOWED_KINDS.iter().copied().find(|k| *k == raw)
}
