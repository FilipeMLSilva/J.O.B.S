//! Mutation-killing tests for `dev/decision.rs`: the error text of a refused build and the reason carried by each approval choice.

use jobs_pipeline::dev::decision::{
    ApprovalChoice, Decision, DecisionAction, DecisionKind, DecisionOption,
};

#[test]
fn a_refused_build_names_the_decision_and_the_rule() {
    let err = Decision::build(
        "T-SEC:sensitive-ticket".to_string(),
        "T-SEC".to_string(),
        DecisionKind::SensitiveTicket,
        "q".to_string(),
        "c".to_string(),
        [
            DecisionOption::new("proceed", 0.2, false, DecisionAction::RetryPipeline),
            DecisionOption::new("take over", 0.55, true, DecisionAction::TakeOver),
            DecisionOption::new("park", 0.25, false, DecisionAction::Park),
        ],
    )
    .unwrap_err();
    let text = err.to_string();
    assert!(
        text.starts_with("Decision::build refused 'T-SEC:sensitive-ticket': "),
        "{text}"
    );
    assert!(text.contains("never offer an option"), "{text}");
}

#[test]
fn every_approval_choice_hands_back_its_own_why() {
    let why = || Some("because".to_string());
    assert_eq!(
        ApprovalChoice::Approve { why: why() }.why(),
        Some("because")
    );
    assert_eq!(
        ApprovalChoice::EditFirst { why: why() }.why(),
        Some("because")
    );
    assert_eq!(ApprovalChoice::Reject { why: why() }.why(), Some("because"));
    assert_eq!(
        ApprovalChoice::Other {
            text: "x".to_string(),
            why: why()
        }
        .why(),
        Some("because")
    );
    assert_eq!(ApprovalChoice::Approve { why: None }.why(), None);
    assert_eq!(
        ApprovalChoice::Other {
            text: "x".to_string(),
            why: None
        }
        .why(),
        None
    );
}
