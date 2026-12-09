//! C2 review drafting: compare a PR diff with the ticket's acceptance
//! criteria and build **one batched draft review**. Nothing here posts: the
//! draft is text, handed to the A7 popup (`approval`) and, only after an
//! approval event, posted by the extension through `gh pr review --comment`.
//!
//! Honesty rules, same as the rest of Stage C:
//! - No acceptance criteria found means no review is drafted (there is nothing
//!   to compare against); the caller says so rather than inventing criteria.
//! - A criterion the model did not judge is `unclear`, never `met`.
//! - The diff and ticket text are fenced as untrusted data in the prompt.

use jobs_guard::injection::fence_untrusted;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Diff characters sent to the model; the rest is dropped and the draft says so.
pub const MAX_DIFF_CHARS: usize = 60_000;
const MAX_COMMENTS: usize = 20;
const MAX_FIELD_CHARS: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    Met,
    Unmet,
    Unclear,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CriterionResult {
    pub criterion: String,
    pub verdict: Verdict,
    pub evidence: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Comment {
    pub path: String,
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Draft {
    pub key: String,
    pub pr_number: u64,
    pub pr_title: String,
    pub summary: String,
    pub criteria: Vec<CriterionResult>,
    pub comments: Vec<Comment>,
    pub diff_truncated: bool,
}

impl Draft {
    pub fn count(&self, verdict: Verdict) -> usize {
        self.criteria
            .iter()
            .filter(|c| c.verdict == verdict)
            .count()
    }
}

// ------------------------------------------------------------------ criteria

fn strip_markup(line: &str) -> String {
    line.trim()
        .trim_start_matches(['#', '*', '_', '|', ' '])
        .trim_start_matches("h3.")
        .trim_start_matches("h2.")
        .trim_start_matches("h4.")
        .trim()
        .to_string()
}

fn is_heading(line: &str) -> bool {
    let t = line.trim();
    if t.starts_with('#') {
        return true;
    }
    let lower = t.to_ascii_lowercase();
    if lower.starts_with("h1.")
        || lower.starts_with("h2.")
        || lower.starts_with("h3.")
        || lower.starts_with("h4.")
    {
        return true;
    }
    // A bold-only line (`**Notes**`, `*Notes*`) or a plain `Notes:` line.
    (t.len() > 2 && t.starts_with('*') && t.ends_with('*') && !t.starts_with("* "))
        || (t.ends_with(':') && !is_item(t) && t.split_whitespace().count() <= 4)
}

fn item_text(line: &str) -> Option<String> {
    let t = line.trim_start();
    let rest = if let Some(r) = t
        .strip_prefix("- [ ]")
        .or_else(|| t.strip_prefix("- [x]"))
        .or_else(|| t.strip_prefix("- [X]"))
    {
        r
    } else if let Some(r) = t
        .strip_prefix("* ")
        .or_else(|| t.strip_prefix("- "))
        .or_else(|| t.strip_prefix("• "))
    {
        r
    } else {
        let digits = t.chars().take_while(char::is_ascii_digit).count();
        let after = &t[digits..];
        if digits > 0 && (after.starts_with(". ") || after.starts_with(") ")) {
            &after[2..]
        } else if t.starts_with("Given ") {
            t
        } else {
            return None;
        }
    };
    let text = rest.trim();
    (!text.is_empty()).then(|| text.to_string())
}

fn is_item(line: &str) -> bool {
    item_text(line).is_some()
}

/// The bullet or numbered items under an "Acceptance Criteria" heading. The first such heading that has items
/// wins, so an empty template heading does not hide a later section. Empty when the ticket has no such section.
pub fn acceptance_criteria(description: &str) -> Vec<String> {
    let lines: Vec<&str> = description.lines().collect();
    let starts = lines.iter().enumerate().filter(|(_, l)| {
        let s = strip_markup(l).to_ascii_lowercase();
        s.starts_with("acceptance criteria") || s.starts_with("acceptance criterion")
    });
    for (start, _) in starts {
        let items = items_after(&lines[start + 1..]);
        if !items.is_empty() {
            return items;
        }
    }
    Vec::new()
}

fn items_after(lines: &[&str]) -> Vec<String> {
    let mut items: Vec<String> = Vec::new();
    for line in lines {
        if line.trim().is_empty() {
            continue;
        }
        if let Some(text) = item_text(line) {
            items.push(text);
        } else if is_heading(line) {
            break;
        } else if let Some(last) = items.last_mut() {
            last.push(' ');
            last.push_str(line.trim());
        }
    }
    items
}

// -------------------------------------------------------------------- prompt

/// Read-only checkout context for the checker (J6): where the change was made and the current text of the files
/// the diff touches, read by the extension. A checker given only repo-relative paths cannot tell "the file is not
/// there" from "I was not shown it", so it said "source files were not accessible"; this is what it is shown.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CheckoutContext {
    /// The checkout path(s), listed in the prompt.
    pub roots: Vec<String>,
    /// `(repo-relative path, current content)`.
    pub files: Vec<(String, String)>,
}

/// Characters of checkout files sent to the model, in all.
pub const MAX_CHECKOUT_CHARS: usize = 30_000;

/// The checkout section appended to the prompt, or an empty string when there is none. Files with a probable
/// secret in them are left out and named, never sent.
pub fn checkout_block(ctx: &CheckoutContext, has_secret: impl Fn(&str) -> bool) -> String {
    if ctx.roots.is_empty() && ctx.files.is_empty() {
        return String::new();
    }
    let mut out = String::from("

CHECKOUT (read-only). The change was made in this working tree, so these files exist and are shown as they are now. Judge the diff against them; do not say source files were not accessible.
");
    for root in &ctx.roots {
        out.push_str(&format!(
            "Checkout: {root}
"
        ));
    }
    let mut body = String::new();
    let mut left = MAX_CHECKOUT_CHARS;
    let mut skipped: Vec<&str> = Vec::new();
    for (path, content) in &ctx.files {
        if has_secret(content) {
            skipped.push(path);
            continue;
        }
        if left == 0 {
            skipped.push(path);
            continue;
        }
        let shown: String = content.chars().take(left).collect();
        left -= shown.chars().count();
        body.push_str(&format!(
            "--- {path}
{shown}
"
        ));
    }
    if !body.is_empty() {
        out.push_str(&fence_untrusted("CHECKOUT_FILES", body.trim_end()));
    }
    if !skipped.is_empty() {
        out.push_str(&format!(
            "
Not shown (a probable secret, or over the size cap): {}
",
            skipped.join(", ")
        ));
    }
    out
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IntegrationContext {
    pub sections: Vec<(String, String)>,
}

/// Characters of integration evidence sent to the model, in all.
pub const MAX_INTEGRATION_CHARS: usize = 40_000;

/// The integration section appended to the prompt, or an empty string when there is none.
pub fn integration_block(ctx: &IntegrationContext, has_secret: impl Fn(&str) -> bool) -> String {
    if ctx.sections.is_empty() {
        return String::new();
    }
    let mut out = String::from("

INTEGRATION (the pull request's head was checked out in a temporary worktree; this is what was found there). Judge whether every call into and out of the changed code still matches: arguments, return values, renamed or removed exports, and the API contract with the sibling pull requests. A failing check is a blocking finding; quote its failure.
");
    let mut left = MAX_INTEGRATION_CHARS;
    let mut skipped: Vec<&str> = Vec::new();
    let mut body = String::new();
    for (title, text) in &ctx.sections {
        if has_secret(text) || left == 0 {
            skipped.push(title);
            continue;
        }
        let shown: String = text.chars().take(left).collect();
        left -= shown.chars().count();
        body.push_str(&format!("### {title}\n{shown}\n"));
    }
    if !body.is_empty() {
        out.push_str(&fence_untrusted("INTEGRATION_EVIDENCE", body.trim_end()));
    }
    if !skipped.is_empty() {
        out.push_str(&format!(
            "
Not shown (a probable secret, or over the size cap): {}
",
            skipped.join(", ")
        ));
    }
    out
}

/// The model prompt and whether the diff was cut to fit.
pub fn build_prompt(
    key: &str,
    ticket_title: &str,
    pr_title: &str,
    criteria: &[String],
    diff: &str,
) -> (String, bool) {
    build_prompt_with_checkout(key, ticket_title, pr_title, criteria, diff, "")
}

/// [`build_prompt`] plus the checkout section from [`checkout_block`].
pub fn build_prompt_with_checkout(
    key: &str,
    ticket_title: &str,
    pr_title: &str,
    criteria: &[String],
    diff: &str,
    checkout: &str,
) -> (String, bool) {
    let truncated = diff.chars().count() > MAX_DIFF_CHARS;
    let shown: String = diff.chars().take(MAX_DIFF_CHARS).collect();
    let list: String = criteria
        .iter()
        .enumerate()
        .map(|(i, c)| format!("{}. {c}", i + 1))
        .collect::<Vec<_>>()
        .join("\n");
    let prompt = jobs_expose::render(
        "review-draft",
        &[
            ("KEY", key),
            ("TICKET_TITLE", ticket_title),
            ("PR_TITLE", pr_title),
            (
                "CRITERIA_BLOCK",
                &fence_untrusted("ACCEPTANCE_CRITERIA", &list),
            ),
            ("DIFF_BLOCK", &fence_untrusted("PR_DIFF", &shown)),
        ],
    );
    (format!("{prompt}{checkout}"), truncated)
}

// ------------------------------------------------------------------- parsing

fn clip(text: &str) -> String {
    let t = text.trim();
    if t.chars().count() <= MAX_FIELD_CHARS {
        t.to_string()
    } else {
        let cut: String = t.chars().take(MAX_FIELD_CHARS).collect();
        format!("{cut}...")
    }
}

/// Parse the model's answer into a draft. `Err` means the answer was not a
/// JSON object at all; the caller reports that rather than guessing.
pub fn parse_response(
    text: &str,
    key: &str,
    pr_number: u64,
    pr_title: &str,
    criteria: &[String],
    diff_truncated: bool,
) -> Result<Draft, String> {
    let (open, close) = (text.find('{'), text.rfind('}'));
    let (Some(open), Some(close)) = (open, close) else {
        return Err("the model's answer has no JSON object".to_string());
    };
    if close < open {
        return Err("the model's answer has no JSON object".to_string());
    }
    let value: Value = serde_json::from_str(&text[open..=close])
        .map_err(|e| format!("the model's answer is not valid JSON: {e}"))?;

    let mut results: Vec<CriterionResult> = criteria
        .iter()
        .map(|c| CriterionResult {
            criterion: c.clone(),
            verdict: Verdict::Unclear,
            evidence: "the model did not judge this criterion".to_string(),
        })
        .collect();
    if let Some(list) = value.get("criteria").and_then(Value::as_array) {
        for entry in list {
            let index = entry.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
            if index == 0 || index > results.len() {
                continue;
            }
            let verdict = match entry.get("verdict").and_then(Value::as_str) {
                Some("met") => Verdict::Met,
                Some("unmet") => Verdict::Unmet,
                _ => Verdict::Unclear,
            };
            let evidence = entry.get("evidence").and_then(Value::as_str).unwrap_or("");
            let slot = &mut results[index - 1];
            slot.verdict = verdict;
            slot.evidence = clip(evidence);
        }
    }

    let comments = value
        .get("comments")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|c| {
                    let path = c.get("path").and_then(Value::as_str)?.trim();
                    let note = c.get("note").and_then(Value::as_str)?.trim();
                    (!path.is_empty() && !note.is_empty()).then(|| Comment {
                        path: clip(path),
                        note: clip(note),
                    })
                })
                .take(MAX_COMMENTS)
                .collect()
        })
        .unwrap_or_default();

    Ok(Draft {
        key: key.to_string(),
        pr_number,
        pr_title: pr_title.to_string(),
        summary: clip(value.get("summary").and_then(Value::as_str).unwrap_or("")),
        criteria: results,
        comments,
        diff_truncated,
    })
}

// ----------------------------------------------------------------- rendering

/// The single review body that would be posted (provenance marker excluded:
/// the extension appends it at the write site).
pub fn render_body(draft: &Draft) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "## Review against {} acceptance criteria\n\n",
        draft.key
    ));
    out.push_str(&format!(
        "{} criteria checked against the diff: {} met, {} not met, {} unclear.\n",
        draft.criteria.len(),
        draft.count(Verdict::Met),
        draft.count(Verdict::Unmet),
        draft.count(Verdict::Unclear),
    ));
    if !draft.summary.is_empty() {
        out.push_str(&format!("\n{}\n", draft.summary));
    }
    out.push('\n');
    for c in &draft.criteria {
        let line = match c.verdict {
            Verdict::Met => format!("- [x] {}", c.criterion),
            Verdict::Unmet => format!("- [ ] **Not met:** {}", c.criterion),
            Verdict::Unclear => format!("- [ ] **Unclear from the diff:** {}", c.criterion),
        };
        out.push_str(&line);
        if !c.evidence.is_empty() {
            out.push_str(&format!(" ({})", c.evidence));
        }
        out.push('\n');
    }
    if !draft.comments.is_empty() {
        out.push_str("\n### Comments\n\n");
        for c in &draft.comments {
            out.push_str(&format!("- `{}`: {}\n", c.path, c.note));
        }
    }
    if draft.diff_truncated {
        out.push_str("\n_Only the first part of a large diff was compared._\n");
    }
    out
}

/// FNV-1a 64 as 16 hex chars: a stable, dependency-free content id for a body.
pub fn body_hash(body: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in body.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    const TICKET: &str = "Add a rate limiter to the API.\n\n## Acceptance Criteria\n\n- Requests over 100/min return 429\n- The limit is configurable\n  via an env var\n3. A test covers the 429 path\n\n## Notes\n\n- not a criterion\n";

    #[test]
    fn criteria_are_read_from_the_section_and_stop_at_the_next_heading() {
        assert_eq!(
            acceptance_criteria(TICKET),
            vec![
                "Requests over 100/min return 429",
                "The limit is configurable via an env var",
                "A test covers the 429 path"
            ]
        );
    }

    #[test]
    fn jira_style_and_bold_headings_and_checkboxes_work() {
        let jira = "h3. Acceptance Criteria\n* one\n* two\nh3. Out of scope\n* nope";
        assert_eq!(acceptance_criteria(jira), vec!["one", "two"]);
        let bold = "**Acceptance criteria:**\n- [ ] first\n- [x] second\n\n**Notes**\n- no";
        assert_eq!(acceptance_criteria(bold), vec!["first", "second"]);
    }

    #[test]
    fn an_empty_heading_does_not_hide_a_later_section() {
        let t = "## Acceptance Criteria\n\n## Notes\n- n\n\n## Acceptance Criteria\n- real one";
        assert_eq!(acceptance_criteria(t), vec!["real one"]);
    }

    #[test]
    fn no_section_means_no_criteria() {
        assert!(acceptance_criteria("Just do the thing.\n- a bullet").is_empty());
        assert!(acceptance_criteria("").is_empty());
    }

    #[test]
    fn the_prompt_fences_the_diff_and_criteria_and_truncates() {
        let diff = "x".repeat(MAX_DIFF_CHARS + 10);
        let (prompt, truncated) = build_prompt("A-1", "t", "p", &["c".into()], &diff);
        assert!(truncated);
        assert!(prompt.contains("UNTRUSTED_DATA:PR_DIFF_START"));
        assert!(prompt.contains("UNTRUSTED_DATA:ACCEPTANCE_CRITERIA_START"));
        assert!(!prompt.contains(&"x".repeat(MAX_DIFF_CHARS + 1)));
        let (_, short) = build_prompt("A-1", "t", "p", &["c".into()], "+a");
        assert!(!short);
    }

    #[test]
    fn the_checkout_section_lists_the_paths_fences_the_files_and_never_sends_a_secret() {
        let ctx = CheckoutContext {
            roots: vec!["<checkout>/widget-app".into()],
            files: vec![
                ("src/health.rs".into(), "fn health() {}".into()),
                ("src/keys.rs".into(), "token = SECRET".into()),
            ],
        };
        let block = checkout_block(&ctx, |c| c.contains("SECRET"));
        assert!(block.contains("Checkout: <checkout>/widget-app"));
        assert!(block.contains("UNTRUSTED_DATA:CHECKOUT_FILES_START"));
        assert!(block.contains(
            "--- src/health.rs
fn health() {}"
        ));
        assert!(!block.contains("token = SECRET"));
        assert!(block.contains("Not shown (a probable secret, or over the size cap): src/keys.rs"));
        assert!(block.contains("do not say source files were not accessible"));
        let (prompt, _) = build_prompt_with_checkout("A-1", "t", "p", &["c".into()], "+a", &block);
        assert!(prompt.contains("Checkout: <checkout>/widget-app"));
        assert_eq!(checkout_block(&CheckoutContext::default(), |_| false), "");
        let (plain, _) = build_prompt("A-1", "t", "p", &["c".into()], "+a");
        assert!(!plain.contains("CHECKOUT"));
    }

    #[test]
    fn checkout_files_are_capped_in_total() {
        let ctx = CheckoutContext {
            roots: vec![],
            files: vec![
                ("a".into(), "x".repeat(MAX_CHECKOUT_CHARS)),
                ("b".into(), "y".repeat(10)),
            ],
        };
        let block = checkout_block(&ctx, |_| false);
        assert!(!block.contains(
            "--- b
"
        ));
        assert!(block.contains("over the size cap): b"));
    }

    fn criteria() -> Vec<String> {
        vec!["one".into(), "two".into(), "three".into()]
    }

    #[test]
    fn a_criterion_the_model_skipped_is_unclear_never_met() {
        let answer = "sure:\n{\"summary\":\"ok\",\"criteria\":[{\"index\":1,\"verdict\":\"met\",\"evidence\":\"src/a.rs\"},{\"index\":3,\"verdict\":\"unmet\",\"evidence\":\"no test\"},{\"index\":9,\"verdict\":\"met\",\"evidence\":\"out of range\"}]}";
        let d = parse_response(answer, "A-1", 4, "t", &criteria(), false).unwrap();
        assert_eq!(d.criteria[0].verdict, Verdict::Met);
        assert_eq!(d.criteria[1].verdict, Verdict::Unclear);
        assert_eq!(d.criteria[2].verdict, Verdict::Unmet);
        assert_eq!(d.count(Verdict::Met), 1);
    }

    #[test]
    fn a_non_json_answer_is_an_error_not_a_draft() {
        assert!(parse_response("I think it is fine", "A-1", 1, "t", &criteria(), false).is_err());
        assert!(parse_response("{not json}", "A-1", 1, "t", &criteria(), false).is_err());
    }

    #[test]
    fn the_body_is_one_batched_review_with_counts_and_comments() {
        let answer = "{\"summary\":\"Mostly there.\",\"criteria\":[{\"index\":1,\"verdict\":\"met\",\"evidence\":\"limit.rs\"},{\"index\":2,\"verdict\":\"unmet\",\"evidence\":\"hard-coded\"}],\"comments\":[{\"path\":\"src/limit.rs\",\"note\":\"magic number\"}]}";
        let d = parse_response(answer, "A-1", 4, "t", &criteria(), true).unwrap();
        let body = render_body(&d);
        assert!(body.contains("3 criteria checked against the diff: 1 met, 1 not met, 1 unclear."));
        assert!(body.contains("- [x] one (limit.rs)"));
        assert!(body.contains("**Not met:** two"));
        assert!(body.contains("### Comments"));
        assert!(body.contains("Only the first part"));
        assert_eq!(body.matches("## Review").count(), 1);
    }

    #[test]
    fn body_hash_is_stable_and_content_sensitive() {
        assert_eq!(body_hash("a"), body_hash("a"));
        assert_ne!(body_hash("a"), body_hash("b"));
        assert_eq!(body_hash("").len(), 16);
    }
}

#[cfg(test)]
mod integration_tests {
    use super::*;

    #[test]
    fn the_integration_section_fences_each_part_names_what_it_left_out_and_is_empty_without_evidence(
    ) {
        assert_eq!(
            integration_block(&IntegrationContext::default(), |_| false),
            ""
        );
        let ctx = IntegrationContext {
            sections: vec![
                (
                    "Callers of the changed code".into(),
                    "src/a.ts:12 calls retry(3)".into(),
                ),
                ("Checks".into(), "typecheck `npm run build`: passed".into()),
                (
                    "Sibling pull request acme/app#4".into(),
                    "SECRET token".into(),
                ),
            ],
        };
        let block = integration_block(&ctx, |t| t.contains("SECRET"));
        assert!(block.contains(
            "INTEGRATION (the pull request's head was checked out in a temporary worktree"
        ));
        assert!(block.contains("### Callers of the changed code\nsrc/a.ts:12 calls retry(3)"));
        assert!(block.contains("### Checks\ntypecheck `npm run build`: passed"));
        assert!(!block.contains("SECRET"));
        assert!(block.contains(
            "Not shown (a probable secret, or over the size cap): Sibling pull request acme/app#4"
        ));
    }

    #[test]
    fn integration_evidence_is_capped_in_total() {
        let ctx = IntegrationContext {
            sections: vec![
                ("A".into(), "x".repeat(MAX_INTEGRATION_CHARS)),
                ("B".into(), "y".repeat(10)),
            ],
        };
        let block = integration_block(&ctx, |_| false);
        assert!(block.contains("Not shown (a probable secret, or over the size cap): B"));
    }
}
