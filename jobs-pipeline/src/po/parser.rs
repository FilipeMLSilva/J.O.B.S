//! P1 — deterministic parser from loosely formatted story text (Jira-style
//! plain text or markdown) into the `Story` schema.
//!
//! The parser never fails: a source text missing a clause or the whole
//! acceptance-criteria block still parses to a `ParseResult`, with the
//! missing parts reported in `ParseResult::missing` rather than raised as an
//! error. That tolerance is the point — real Jira tickets are inconsistent.

use super::schema::{MissingPart, ParseResult, Scenario, Story};
use regex::Regex;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Clause {
    AsA,
    IWant,
    SoThat,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StepKind {
    Given,
    When,
    Then,
}

fn re_as_a() -> Regex {
    Regex::new(r"(?i)\bas\s+an?\b\s*").unwrap()
}

fn re_i_want() -> Regex {
    Regex::new(r"(?i)\bi\s+(?:want|need|would\s+like)(?:\s+to)?\b\s*").unwrap()
}

fn re_so_that() -> Regex {
    // Accepts the four ways a story states its outcome clause: the textbook
    // "so that", the two first-person variants ("so I can" / "so we can")
    // that Jira authors write just as often, and "in order to".
    Regex::new(r"(?i)\b(?:so\s+that|so\s+(?:i|we)\s+can|in\s+order\s+to)\b\s*").unwrap()
}

/// Marks where a clause block ends: the start of an "Acceptance criteria" /
/// "Scenario" heading or the first "Given" line, whichever comes first after
/// the clauses.
fn re_block_stop() -> Regex {
    Regex::new(r"(?im)^[ \t]*#{0,6}[ \t]*(acceptance\s+criteria|scenario(?:s)?\b|given\b)").unwrap()
}

fn re_scenario_header() -> Regex {
    Regex::new(r"(?i)^\s*[-*]?\s*\*{0,2}\s*scenario\s*\d*\s*[:\-]?\s*(.*)$").unwrap()
}

fn re_step_line() -> Regex {
    Regex::new(r"(?i)^\s*[-*]?\s*\*{0,2}\s*(given|when|then|and|but)\*{0,2}\s*[:\-]?\s*(.*)$")
        .unwrap()
}

fn re_heading_line() -> Regex {
    Regex::new(r"^\s*#{1,6}\s+(.*)$").unwrap()
}

fn re_whitespace() -> Regex {
    Regex::new(r"\s+").unwrap()
}

/// Parse loosely formatted story text into the schema, reporting whichever
/// parts (As a / I want / So that / acceptance criteria) could not be found.
pub fn parse(text: &str) -> ParseResult {
    let (mut story, mut missing) = extract_clauses(text);
    story.title = extract_title(text);
    story.acceptance_criteria = extract_scenarios(text);
    if story.acceptance_criteria.is_empty() {
        missing.push(MissingPart::AcceptanceCriteria);
    }
    ParseResult { story, missing }
}

fn extract_clauses(text: &str) -> (Story, Vec<MissingPart>) {
    let mut boundaries: Vec<(Clause, usize, usize)> = Vec::new();
    if let Some(m) = re_as_a().find(text) {
        boundaries.push((Clause::AsA, m.start(), m.end()));
    }
    if let Some(m) = re_i_want().find(text) {
        boundaries.push((Clause::IWant, m.start(), m.end()));
    }
    if let Some(m) = re_so_that().find(text) {
        boundaries.push((Clause::SoThat, m.start(), m.end()));
    }
    boundaries.sort_by_key(|b| b.1);

    let search_from = boundaries.last().map(|b| b.2).unwrap_or(0);
    let hard_stop = re_block_stop()
        .find_at(text, search_from.min(text.len()))
        .map(|m| m.start())
        .unwrap_or(text.len());

    let mut story = Story::new();
    for (i, (kind, _start, clause_start)) in boundaries.iter().enumerate() {
        let clause_end = boundaries
            .get(i + 1)
            .map(|b| b.1)
            .unwrap_or(hard_stop)
            .min(text.len())
            .max(*clause_start);
        let cleaned = clean_clause_text(&text[*clause_start..clause_end]);
        let value = if cleaned.is_empty() {
            None
        } else {
            Some(cleaned)
        };
        match kind {
            Clause::AsA => story.as_a = value,
            Clause::IWant => story.i_want = value,
            Clause::SoThat => story.so_that = value,
        }
    }

    let mut missing = Vec::new();
    if story.as_a.is_none() {
        missing.push(MissingPart::AsA);
    }
    if story.i_want.is_none() {
        missing.push(MissingPart::IWant);
    }
    if story.so_that.is_none() {
        missing.push(MissingPart::SoThat);
    }

    (story, missing)
}

fn clean_clause_text(raw: &str) -> String {
    let collapsed = re_whitespace().replace_all(raw.trim(), " ").to_string();
    collapsed
        .trim_matches(|c: char| c == ',' || c == ';' || c == '.' || c.is_whitespace())
        .to_string()
}

fn extract_title(text: &str) -> Option<String> {
    let heading = re_heading_line();
    for line in text.lines() {
        if let Some(caps) = heading.captures(line.trim_end()) {
            let content = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("");
            let lower = content.to_lowercase();
            if !content.is_empty()
                && !lower.contains("user story")
                && !lower.contains("acceptance criteria")
                && !lower.starts_with("scenario")
            {
                return Some(content.to_string());
            }
        }
    }
    None
}

fn extract_scenarios(text: &str) -> Vec<Scenario> {
    let scenario_header = re_scenario_header();
    let step_line = re_step_line();

    let mut scenarios: Vec<Scenario> = Vec::new();
    let mut current: Option<Scenario> = None;
    let mut last_kind: Option<StepKind> = None;

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }

        if let Some(caps) = scenario_header.captures(line) {
            if let Some(s) = current.take() {
                if !s.is_empty() {
                    scenarios.push(s);
                }
            }
            let name = caps
                .get(1)
                .map(|m| m.as_str().trim())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());
            current = Some(Scenario {
                name,
                ..Default::default()
            });
            last_kind = None;
            continue;
        }

        if let Some(caps) = step_line.captures(line) {
            let keyword = caps.get(1).unwrap().as_str().to_lowercase();
            let rest = caps
                .get(2)
                .map(|m| m.as_str().trim())
                .unwrap_or("")
                .to_string();
            if rest.is_empty() {
                continue;
            }

            let kind = match keyword.as_str() {
                "given" => StepKind::Given,
                "when" => StepKind::When,
                "then" => StepKind::Then,
                "and" | "but" => last_kind.unwrap_or(StepKind::Given),
                _ => continue,
            };

            // An explicit new "Given" following a scenario that already
            // reached "Then" starts an implicit new scenario, even with no
            // "Scenario:" header — Jira text often lists several scenarios
            // back to back without one.
            if kind == StepKind::Given && keyword == "given" {
                if let Some(s) = &current {
                    if !s.then.is_empty() {
                        if let Some(done) = current.take() {
                            scenarios.push(done);
                        }
                    }
                }
            }

            let scenario = current.get_or_insert_with(Scenario::default);
            match kind {
                StepKind::Given => scenario.given.push(rest),
                StepKind::When => scenario.when.push(rest),
                StepKind::Then => scenario.then.push(rest),
            }
            last_kind = Some(kind);
        }
    }

    if let Some(s) = current {
        if !s.is_empty() {
            scenarios.push(s);
        }
    }

    scenarios
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_classic_block_with_full_clauses_and_one_scenario() {
        let text = "As a customer\nI want to reset my password\nSo that I can log back in\n\nAcceptance Criteria:\nGiven I am on the login page\nWhen I click \"forgot password\"\nThen I receive a reset email";
        let result = parse(text);
        assert!(result.missing.is_empty(), "missing: {:?}", result.missing);
        assert_eq!(result.story.as_a.as_deref(), Some("customer"));
        assert_eq!(result.story.i_want.as_deref(), Some("reset my password"));
        assert_eq!(result.story.so_that.as_deref(), Some("I can log back in"));
        assert_eq!(result.story.acceptance_criteria.len(), 1);
        let scenario = &result.story.acceptance_criteria[0];
        assert_eq!(scenario.given, vec!["I am on the login page"]);
        assert_eq!(scenario.when, vec!["I click \"forgot password\""]);
        assert_eq!(scenario.then, vec!["I receive a reset email"]);
    }

    #[test]
    fn reports_missing_so_that_when_absent() {
        let text = "As a customer\nI want to reset my password\n\nGiven I am on the login page\nWhen I click forgot password\nThen I receive an email";
        let result = parse(text);
        assert_eq!(result.missing, vec![MissingPart::SoThat]);
        assert_eq!(result.story.so_that, None);
    }

    #[test]
    fn reports_missing_as_a_when_absent() {
        let text = "I want to export my invoices\nSo that I can file them with my accountant";
        let result = parse(text);
        assert!(result.missing.contains(&MissingPart::AsA));
        assert!(result.missing.contains(&MissingPart::AcceptanceCriteria));
    }

    #[test]
    fn reports_missing_acceptance_criteria_when_no_gwt_present() {
        let text = "As a customer\nI want to export my invoices\nSo that I can file them with my accountant";
        let result = parse(text);
        assert_eq!(result.missing, vec![MissingPart::AcceptanceCriteria]);
        assert!(result.story.acceptance_criteria.is_empty());
    }

    #[test]
    fn parses_a_single_inline_paragraph() {
        let text = "As a customer, I want to update my billing address, so that my invoices are correct.\n\nGiven I am on the billing page\nWhen I update my address\nThen my invoices use the new address";
        let result = parse(text);
        assert!(result.missing.is_empty(), "missing: {:?}", result.missing);
        assert_eq!(result.story.as_a.as_deref(), Some("customer"));
        assert_eq!(
            result.story.i_want.as_deref(),
            Some("update my billing address")
        );
        assert_eq!(
            result.story.so_that.as_deref(),
            Some("my invoices are correct")
        );
    }

    #[test]
    fn parses_markdown_headings_and_bullet_scenario_steps() {
        let text = "## User Story\nAs a shopper\nI want to save items for later\nSo that I can buy them another time\n\n## Acceptance Criteria\n- Given an item is in my cart\n- When I choose \"save for later\"\n- Then the item moves to my saved list";
        let result = parse(text);
        assert!(result.missing.is_empty(), "missing: {:?}", result.missing);
        assert_eq!(result.story.acceptance_criteria.len(), 1);
        assert_eq!(
            result.story.acceptance_criteria[0].then,
            vec!["the item moves to my saved list"]
        );
    }

    #[test]
    fn groups_explicit_scenario_headers_separately() {
        let text = "As a shopper\nI want to check out\nSo that I receive my order\n\nScenario: happy path\nGiven my cart has items\nWhen I check out\nThen I see an order confirmation\n\nScenario: empty cart\nGiven my cart is empty\nWhen I try to check out\nThen I see an error";
        let result = parse(text);
        assert_eq!(result.story.acceptance_criteria.len(), 2);
        assert_eq!(
            result.story.acceptance_criteria[0].name.as_deref(),
            Some("happy path")
        );
        assert_eq!(
            result.story.acceptance_criteria[1].name.as_deref(),
            Some("empty cart")
        );
    }

    #[test]
    fn groups_implicit_scenarios_without_headers() {
        let text = "As a shopper\nI want to check out\nSo that I receive my order\n\nGiven my cart has items\nWhen I check out\nThen I see an order confirmation\nGiven my cart is empty\nWhen I try to check out\nThen I see an error";
        let result = parse(text);
        assert_eq!(result.story.acceptance_criteria.len(), 2);
    }

    #[test]
    fn extracts_a_markdown_title_before_the_clauses() {
        let text = "## Save items for later\nAs a shopper\nI want to save items for later\nSo that I can buy them another time\n\nGiven an item is in my cart\nWhen I choose save for later\nThen it moves to my list";
        let result = parse(text);
        assert_eq!(result.story.title.as_deref(), Some("Save items for later"));
    }

    #[test]
    fn recognizes_so_i_can_and_so_we_can_as_the_so_that_clause() {
        let text = "As a passenger\nI want route search to be fast so I can find my crossing quickly\n\nGiven a search\nWhen I search\nThen I see results";
        let result = parse(text);
        assert!(!result.missing.contains(&MissingPart::SoThat));
        assert_eq!(
            result.story.so_that.as_deref(),
            Some("find my crossing quickly")
        );

        let text_we = "As a team\nI want a shared dashboard so we can track crossings together\n\nGiven a dashboard\nWhen we open it\nThen we see crossings";
        let result_we = parse(text_we);
        assert!(!result_we.missing.contains(&MissingPart::SoThat));
    }

    #[test]
    fn and_but_steps_continue_the_previous_step_category() {
        let text = "As a shopper\nI want to check out\nSo that I receive my order\n\nGiven my cart has items\nAnd I am logged in\nWhen I check out\nThen I see a confirmation\nAnd I receive an email";
        let result = parse(text);
        let scenario = &result.story.acceptance_criteria[0];
        assert_eq!(scenario.given, vec!["my cart has items", "I am logged in"]);
        assert_eq!(
            scenario.then,
            vec!["I see a confirmation", "I receive an email"]
        );
    }
}
