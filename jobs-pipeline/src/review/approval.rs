//! C2 approval: a drafted review is posted only after an approval event, and
//! the approval event is the A7 popup's answer recorded in the decision
//! ledger. The popup offers exactly three options; only option 1
//! (`DecisionAction::PostReview`) authorises a post. Hold and Discard, an
//! "Other" answer, an unanswered popup and a decision that does not exist all
//! authorise nothing.

use crate::dev::decision::{Decision, DecisionAction, DecisionKind, DecisionOption};

pub const POST_LABEL: &str = "Post this draft as a comment review";
pub const HOLD_LABEL: &str = "Hold: keep the draft, post nothing";
pub const DISCARD_LABEL: &str = "Discard the draft";

/// Stable id for one draft's popup: the same PR and body always map to the
/// same id, so re-drafting an unchanged review does not stack popups.
pub fn decision_id(key: &str, repo: &str, number: u64, body_hash: &str) -> String {
    format!("{key}:review:{repo}#{number}:{body_hash}")
}

/// The popup for one draft. Confidences are placeholders until C9 calibrates
/// them, same as the promotion decision's; none of the options merges or
/// approves the PR.
pub fn build_review_decision(
    id: String,
    key: &str,
    repo: &str,
    number: u64,
    unmet: usize,
    unclear: usize,
) -> Decision {
    Decision::build(
        id,
        key.to_string(),
        DecisionKind::ReviewPost,
        format!("Post the drafted review on {repo}#{number}?"),
        format!(
            "drafted against {key}'s acceptance criteria: {unmet} not met, {unclear} unclear. \
             It posts as a plain comment, never an approval or a merge."
        ),
        [
            DecisionOption::new(POST_LABEL, 0.50, true, DecisionAction::PostReview),
            DecisionOption::new(HOLD_LABEL, 0.30, false, DecisionAction::HoldReview),
            DecisionOption::new(DISCARD_LABEL, 0.20, false, DecisionAction::DiscardReview),
        ],
    )
    .expect("a review decision is not a SensitiveTicket decision")
}

/// The popup for a Re-check draft (the PRs Viewer): the same three options, so the same ledger check authorises the post;
/// only the words differ. `key` is the PR's ticket key when it names one, else a fixed label.
pub fn build_recheck_decision(
    id: String,
    key: &str,
    repo: &str,
    number: u64,
    not_addressed: usize,
    partly: usize,
) -> Decision {
    Decision::build(
        id,
        key.to_string(),
        DecisionKind::ReviewPost,
        format!("Post the re-check on {repo}#{number}?"),
        format!(
            "a verdict for each earlier review comment: {not_addressed} not addressed, {partly} partly addressed.              It posts as a plain comment, never an approval or a merge."
        ),
        [
            DecisionOption::new(POST_LABEL, 0.50, true, DecisionAction::PostReview),
            DecisionOption::new(HOLD_LABEL, 0.30, false, DecisionAction::HoldReview),
            DecisionOption::new(DISCARD_LABEL, 0.20, false, DecisionAction::DiscardReview),
        ],
    )
    .expect("a review decision is not a SensitiveTicket decision")
}

/// True only for a ledger row that records option 1 chosen on a popup whose
/// option 1 was the post option. The ledger stores the option labels it was
/// shown, so the choice is checked against what the human actually saw.
pub fn approves_post(choice: &str, option_labels: &[&str]) -> bool {
    choice == "option:1" && option_labels.first().copied() == Some(POST_LABEL)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_popup_has_three_options_and_only_the_first_posts() {
        let d = build_review_decision("id".into(), "A-1", "o/r", 4, 1, 2);
        assert_eq!(d.kind, DecisionKind::ReviewPost);
        assert_eq!(d.options.len(), 3);
        let posting: Vec<_> = d
            .options
            .iter()
            .filter(|o| o.action == DecisionAction::PostReview)
            .collect();
        assert_eq!(posting.len(), 1);
        assert_eq!(d.options[0].action, DecisionAction::PostReview);
        assert!(d.options.iter().all(|o| !o.action.reaches_coding_agent()));
    }

    #[test]
    fn only_option_one_on_a_post_popup_approves() {
        let labels = [POST_LABEL, HOLD_LABEL, DISCARD_LABEL];
        assert!(approves_post("option:1", &labels));
        assert!(!approves_post("option:2", &labels));
        assert!(!approves_post("option:3", &labels));
        assert!(!approves_post("other", &labels));
        assert!(!approves_post("", &labels));
        // option 1 of some other popup is not an approval to post
        assert!(!approves_post("option:1", &["Retry once more", "x", "y"]));
        assert!(!approves_post("option:1", &[]));
    }

    #[test]
    fn the_id_is_stable_per_pr_and_body() {
        assert_eq!(
            decision_id("A-1", "o/r", 4, "abc"),
            decision_id("A-1", "o/r", 4, "abc")
        );
        assert_ne!(
            decision_id("A-1", "o/r", 4, "abc"),
            decision_id("A-1", "o/r", 4, "abd")
        );
    }
}
