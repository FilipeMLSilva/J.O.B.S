//! P1 — story schema for PO mode.
//!
//! Target template (the design notes, Stage P / TODO.md Batch PO, Q2):
//! As a / I want / So that, plus Given/When/Then acceptance criteria. Every
//! field is `Option`/`Vec` rather than required, because the parser must be
//! tolerant of loosely formatted Jira text and *report* what is missing
//! instead of failing to parse.

use serde::{Deserialize, Serialize};

/// One Given/When/Then acceptance-criteria scenario.
///
/// Each of `given`/`when`/`then` is a list because Gherkin-style text often
/// chains steps with "And"/"But" ("Given X and Y").
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Scenario {
    /// Explicit "Scenario: ..." title, if the text gave one.
    pub name: Option<String>,
    pub given: Vec<String>,
    pub when: Vec<String>,
    pub then: Vec<String>,
}

impl Scenario {
    pub fn is_empty(&self) -> bool {
        self.name.is_none() && self.given.is_empty() && self.when.is_empty() && self.then.is_empty()
    }
}

/// The As a / I want / So that + acceptance-criteria story schema.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Story {
    /// Free-text title/summary line, when the source text had one (e.g. a
    /// Jira ticket summary or a markdown `#` heading before the clauses).
    pub title: Option<String>,
    /// The "As a <role>" clause, role text only (the "As a" prefix stripped).
    pub as_a: Option<String>,
    /// The "I want <goal>" clause, goal text only.
    pub i_want: Option<String>,
    /// The "So that <benefit>" clause, benefit text only.
    pub so_that: Option<String>,
    pub acceptance_criteria: Vec<Scenario>,
}

impl Story {
    pub fn new() -> Self {
        Self::default()
    }
}

/// Which required part of the schema the parser could not find in the
/// source text. Reported rather than treated as a parse failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum MissingPart {
    AsA,
    IWant,
    SoThat,
    AcceptanceCriteria,
}

impl MissingPart {
    pub fn as_str(self) -> &'static str {
        match self {
            MissingPart::AsA => "as_a",
            MissingPart::IWant => "i_want",
            MissingPart::SoThat => "so_that",
            MissingPart::AcceptanceCriteria => "acceptance_criteria",
        }
    }
}

/// The result of parsing loosely formatted story text: the best-effort
/// schema plus which parts were missing from the source.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParseResult {
    pub story: Story,
    pub missing: Vec<MissingPart>,
}

impl ParseResult {
    pub fn is_missing(&self, part: MissingPart) -> bool {
        self.missing.contains(&part)
    }
}

/// A byte-offset span into the original source text, `[start, end)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Span {
    pub start: usize,
    pub end: usize,
}

impl Span {
    pub fn new(start: usize, end: usize) -> Self {
        Self { start, end }
    }

    /// A span with no useful location in the source (e.g. a story-level
    /// finding like "no acceptance criteria" that isn't anchored to a
    /// specific substring).
    pub fn whole(len: usize) -> Self {
        Self { start: 0, end: len }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scenario_is_empty_when_default() {
        assert!(Scenario::default().is_empty());
    }

    #[test]
    fn scenario_is_not_empty_with_a_given_step() {
        let s = Scenario {
            given: vec!["a logged in user".into()],
            ..Default::default()
        };
        assert!(!s.is_empty());
    }

    #[test]
    fn story_round_trips_through_json() {
        let mut story = Story::new();
        story.as_a = Some("customer".into());
        story.i_want = Some("reset my password".into());
        story.so_that = Some("I can log back in".into());
        story.acceptance_criteria.push(Scenario {
            name: None,
            given: vec!["I am on the login page".into()],
            when: vec!["I click \"forgot password\"".into()],
            then: vec!["I receive a reset email".into()],
        });

        let json = serde_json::to_string(&story).expect("serialize");
        let back: Story = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(story, back);
    }

    #[test]
    fn missing_part_as_str_is_stable() {
        assert_eq!(MissingPart::AsA.as_str(), "as_a");
        assert_eq!(MissingPart::IWant.as_str(), "i_want");
        assert_eq!(MissingPart::SoThat.as_str(), "so_that");
        assert_eq!(
            MissingPart::AcceptanceCriteria.as_str(),
            "acceptance_criteria"
        );
    }
}
