//! The fixed plan a Dev-mode ticket gets turned into: a deterministic list
//! of milestones, plus the set of files the plan expects the coding agent
//! to touch. "Fixed" means this builder never calls a model and never
//! varies its milestone shape by ticket content — only the *planned files*
//! it fills in vary, extracted deterministically from the ticket's own text
//! (and the refine step's text) by looking for backtick-quoted paths, e.g.
//! `` `src/health.rs` ``. That list is what `dev::pipeline`'s verify step
//! checks the real git diff against later — never the agent's word.

use regex::Regex;
use std::sync::OnceLock;

use super::ticket::Ticket;

fn backtick_span_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"`([^`]+)`").expect("static regex is valid"))
}

/// A backtick-quoted span counts as a file path when it has a `/` (so it's
/// not just an inline code identifier like `` `foo()` ``) and the segment
/// after the last `/` has a `.` in it (a file extension), with no
/// whitespace anywhere in the span.
fn looks_like_file_path(candidate: &str) -> bool {
    if candidate.is_empty() || candidate.chars().any(char::is_whitespace) {
        return false;
    }
    if !candidate.contains('/') {
        return false;
    }
    let last_segment = candidate.rsplit('/').next().unwrap_or(candidate);
    last_segment.contains('.')
}

/// Pull every backtick-quoted file path out of `text`, in first-seen order,
/// de-duplicated. Pure and deterministic — no model call, same input always
/// gives the same output.
pub fn extract_planned_files(text: &str) -> Vec<String> {
    let mut files = Vec::new();
    for caps in backtick_span_re().captures_iter(text) {
        let candidate = &caps[1];
        if looks_like_file_path(candidate) && !files.iter().any(|f| f == candidate) {
            files.push(candidate.to_string());
        }
    }
    files
}

/// One step of the fixed plan. `breakpoint` is a human-readable description
/// of what "this milestone passed" means — not itself machine-checked here;
/// `dev::pipeline`'s verify step is the actual deterministic check against
/// git for the plan as a whole.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Milestone {
    pub name: String,
    pub breakpoint: String,
}

/// The fixed plan for one ticket: always the same three milestones, plus
/// the files the plan expects touched, gathered from the ticket and its
/// refined description.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    pub milestones: Vec<Milestone>,
    pub planned_files: Vec<String>,
}

/// Build the fixed plan for `ticket`, given the refine step's output
/// (`refined_description` — pass the ticket's own description again if
/// refine degraded). Always the same three milestones in the same order;
/// only `planned_files` varies with the ticket.
pub fn build_plan(ticket: &Ticket, refined_description: &str) -> Plan {
    let mut planned_files = extract_planned_files(&ticket.description);
    for file in extract_planned_files(refined_description) {
        if !planned_files.iter().any(|f| f == &file) {
            planned_files.push(file);
        }
    }

    let files_list = if planned_files.is_empty() {
        "no files named in the ticket".to_string()
    } else {
        planned_files.join(", ")
    };

    let milestones = vec![
        Milestone {
            name: "Implement".to_string(),
            breakpoint: format!("the diff touches every planned file: {files_list}"),
        },
        Milestone {
            name: "Test".to_string(),
            breakpoint: "the repo's own test command exits 0 on the branch".to_string(),
        },
        Milestone {
            name: "PR".to_string(),
            breakpoint: format!(
                "a PR is opened from a branch with real commits against {}",
                ticket.repo
            ),
        },
    ];

    Plan {
        milestones,
        planned_files,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ticket_with(description: &str) -> Ticket {
        Ticket {
            id: "T-1".into(),
            title: "Sample".into(),
            description: description.into(),
            repo: "org/repo".into(),
            labels: Vec::new(),
        }
    }

    #[test]
    fn extracts_a_single_backtick_path() {
        let files = extract_planned_files("Touch `src/health.rs` please.");
        assert_eq!(files, vec!["src/health.rs".to_string()]);
    }

    #[test]
    fn extracts_multiple_paths_in_order_deduped() {
        let files = extract_planned_files(
            "Edit `src/a.rs` and `tests/a_test.rs`, then edit `src/a.rs` again.",
        );
        assert_eq!(
            files,
            vec!["src/a.rs".to_string(), "tests/a_test.rs".to_string()]
        );
    }

    #[test]
    fn ignores_backticked_spans_that_are_not_paths() {
        let files = extract_planned_files("Call `foo()` and check `bar` is set.");
        assert!(files.is_empty());
    }

    #[test]
    fn ignores_paths_with_whitespace() {
        let files = extract_planned_files("Something like `src/ a.rs` is not a path.");
        assert!(files.is_empty());
    }

    #[test]
    fn build_plan_has_three_fixed_milestones_in_order() {
        let plan = build_plan(&ticket_with("Touch `src/a.rs`."), "Touch `src/a.rs`.");
        let names: Vec<&str> = plan.milestones.iter().map(|m| m.name.as_str()).collect();
        assert_eq!(names, vec!["Implement", "Test", "PR"]);
    }

    #[test]
    fn build_plan_merges_files_from_ticket_and_refined_text() {
        let plan = build_plan(
            &ticket_with("Touch `src/a.rs`."),
            "Also update `tests/a_test.rs` to cover it.",
        );
        assert_eq!(
            plan.planned_files,
            vec!["src/a.rs".to_string(), "tests/a_test.rs".to_string()]
        );
    }

    #[test]
    fn build_plan_with_no_named_files_still_has_three_milestones() {
        let plan = build_plan(&ticket_with("No files mentioned here."), "Still none.");
        assert!(plan.planned_files.is_empty());
        assert_eq!(plan.milestones.len(), 3);
        assert!(plan.milestones[0].breakpoint.contains("no files named"));
    }
}
