//! P5 — HITL resolution (the design notes Stage P).
//!
//! Turns the gaps P1/P3 found (and what P4 could fill from the docs) into a
//! short list of questions for the PO, one at a time, each shaped like A7's
//! decision popup: 2-4 choices with the recommended one first, plus free
//! text ("Other"), plus an optional "why". Every answer is appended to a
//! resolution log; when the last question is answered the session produces
//! the formatted story (As a / I want / So that + Given/When/Then) and the
//! log.
//!
//! This module is pure: no I/O, no clock, no model. A [`RefineSession`] is
//! plain serialisable data; `jobs-core` persists it after every step, which
//! is what lets a VS Code kill mid-stop resume. The finished story is
//! recomputed from the original parse plus the answer log, in order, so a
//! resumed session and an uninterrupted one produce identical output.
//!
//! PO constraints (binding): nothing here calls a network or a model of its
//! own. [`start_refinement`] may use the injected [`ModelClient`] (routed to
//! `vscode.lm` by `jobs-core`) for P3's edge-case proposals only, and runs
//! without one.

use super::detector::{detect, Finding, FindingKind, Glossary};
use super::fill::{fill_gaps, Citation, DocIndexPort, FillResult};
use super::model_client::ModelClient;
use super::parser::parse;
use super::propose::{propose_edge_cases, EdgeCase};
use super::schema::{Scenario, Story};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fmt;

pub const MIN_OPTIONS: usize = 2;
pub const MAX_OPTIONS: usize = 4;

/// What the gap was about — decides how an answer is applied to the story.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Target {
    AsA,
    IWant,
    SoThat,
    AcceptanceCriteria,
    Vague { term: String },
    Term { term: String },
    List { phrase: String },
    Technical { category: String },
    EdgeCase { description: String },
}

/// What picking an option does to the story.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Effect {
    /// Write this text into the story at the question's target.
    Apply { text: String },
    /// Leave the gap in the story's "Open questions".
    OpenQuestion,
    /// Accept the story as written.
    Keep,
    /// Hand the item to Dev mode (technical items).
    HandToDev,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuestionOption {
    pub label: String,
    pub recommended: bool,
    pub effect: Effect,
    /// Present when the option's text came from the docs.
    pub citation: Option<Citation>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Question {
    pub id: String,
    pub finding_key: String,
    pub prompt: String,
    pub context: String,
    pub target: Target,
    /// 2-4 options, the recommended one first.
    pub options: Vec<QuestionOption>,
}

/// How a question is answered: the same shape as A7's `Answer` (option is
/// 1-based; anything else is free text).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Answer {
    Chosen { option: usize, why: Option<String> },
    Other { text: String, why: Option<String> },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogEntry {
    pub seq: usize,
    pub question_id: String,
    pub finding_key: String,
    pub prompt: String,
    /// "option" or "free_text".
    pub how: String,
    pub choice_label: Option<String>,
    pub effect: Effect,
    /// "docs" when the resolution was cited from a doc, otherwise "po".
    pub source: String,
    pub citation: Option<Citation>,
    pub why: Option<String>,
    pub at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RefineError {
    UnknownQuestion(String),
    AlreadyAnswered(String),
    OptionOutOfRange { option: usize, max: usize },
    EmptyFreeText,
}

impl fmt::Display for RefineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RefineError::UnknownQuestion(id) => write!(f, "no question '{id}' in this session"),
            RefineError::AlreadyAnswered(id) => write!(f, "question '{id}' is already answered"),
            RefineError::OptionOutOfRange { option, max } => {
                write!(f, "option {option} is out of range (1-{max})")
            }
            RefineError::EmptyFreeText => write!(f, "a free-text answer cannot be empty"),
        }
    }
}

impl std::error::Error for RefineError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefineSession {
    pub id: String,
    pub source_text: String,
    /// The story as parsed, before any answer.
    pub story: Story,
    pub questions: Vec<Question>,
    pub answers: Vec<LogEntry>,
}

/// The finished result of a session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefineOutput {
    pub story: Story,
    pub story_text: String,
    pub log: Vec<LogEntry>,
    pub log_markdown: String,
}

/// Run P1 (+ P3 when a model is supplied) + P4 over `story_text` and build
/// the question list. Never fails: a missing model or an empty doc index
/// only means fewer proposals and fewer doc-fills.
pub fn start_refinement(
    id: &str,
    story_text: &str,
    glossary: &Glossary,
    docs: &dyn DocIndexPort,
    model: Option<&dyn ModelClient>,
) -> RefineSession {
    let parsed = parse(story_text);
    let mut findings = detect(story_text, &parsed, glossary);
    let mut edge_cases: Vec<EdgeCase> = Vec::new();
    if let Some(client) = model {
        let proposed = propose_edge_cases(client, story_text, &findings);
        findings.extend(proposed.findings);
        edge_cases = proposed.edge_cases;
    }
    let fills = fill_gaps(story_text, &findings, docs);
    build_session(id, story_text, parsed.story, &findings, &fills, &edge_cases)
}

/// Pure question builder, separate so tests can drive it with hand-made
/// findings.
pub fn build_session(
    id: &str,
    source_text: &str,
    story: Story,
    findings: &[Finding],
    fills: &FillResult,
    edge_cases: &[EdgeCase],
) -> RefineSession {
    let mut questions: Vec<Question> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for finding in findings {
        let key = finding.eval_key();
        if !seen.insert(key.clone()) {
            continue;
        }
        let fill = fills.filled.iter().find(|f| f.finding.eval_key() == key);
        let (target, prompt, context) = describe(&finding.kind);
        let options = options_for(&target, fill.map(|f| &f.citation));
        questions.push(Question {
            id: format!("q{}", questions.len() + 1),
            finding_key: key,
            prompt,
            context,
            target,
            options,
        });
    }

    for edge in edge_cases {
        let key = format!("edge_case:{}", edge.description.to_lowercase());
        if !seen.insert(key.clone()) {
            continue;
        }
        let target = Target::EdgeCase {
            description: edge.description.clone(),
        };
        questions.push(Question {
            id: format!("q{}", questions.len() + 1),
            finding_key: key,
            prompt: format!("Edge case not covered: {}", edge.description),
            context: format!("Suggested behaviour: {}", edge.expected_behaviour),
            target,
            options: vec![
                QuestionOption {
                    label: format!("Add a scenario: {}", edge.expected_behaviour),
                    recommended: true,
                    effect: Effect::Apply {
                        text: edge.expected_behaviour.clone(),
                    },
                    citation: None,
                },
                open_question_option(false),
                QuestionOption {
                    label: "Not needed".into(),
                    recommended: false,
                    effect: Effect::Keep,
                    citation: None,
                },
            ],
        });
    }

    RefineSession {
        id: id.to_string(),
        source_text: source_text.to_string(),
        story,
        questions,
        answers: Vec::new(),
    }
}

fn describe(kind: &FindingKind) -> (Target, String, String) {
    match kind {
        FindingKind::MissingActor => (
            Target::AsA,
            "Who is this story for?".into(),
            "The story has no \"As a ...\" role.".into(),
        ),
        FindingKind::MissingTrigger => (
            Target::IWant,
            "What does the user want to be able to do?".into(),
            "The story has no \"I want ...\" goal.".into(),
        ),
        FindingKind::MissingOutcome => (
            Target::SoThat,
            "What is the benefit, the \"so that ...\"?".into(),
            "The story does not say why the user wants this.".into(),
        ),
        FindingKind::NoAcceptanceCriteria => (
            Target::AcceptanceCriteria,
            "How will we know this story is done?".into(),
            "There are no Given/When/Then acceptance criteria.".into(),
        ),
        FindingKind::VagueQuantifier { term } => (
            Target::Vague { term: term.clone() },
            format!("\"{term}\" is vague. What exactly should it be?"),
            "Give a measurable value or a clear rule.".into(),
        ),
        FindingKind::UndefinedTerm { term } => (
            Target::Term { term: term.clone() },
            format!("What does \"{term}\" mean here?"),
            "The term is not in the glossary.".into(),
        ),
        FindingKind::UnboundedList { phrase } => (
            Target::List {
                phrase: phrase.clone(),
            },
            format!("\"{phrase}\" leaves a list open. What is the full list?"),
            "An open-ended list cannot be tested.".into(),
        ),
        FindingKind::Technical { category, mention } => (
            Target::Technical {
                category: category.as_str().to_string(),
            },
            format!("\"{mention}\" is a technical detail. What is the business need behind it?"),
            "PO mode keeps stories to business rules; technical items go to Dev.".into(),
        ),
    }
}

fn open_question_option(recommended: bool) -> QuestionOption {
    QuestionOption {
        label: "Leave as an open question".into(),
        recommended,
        effect: Effect::OpenQuestion,
        citation: None,
    }
}

fn options_for(target: &Target, citation: Option<&Citation>) -> Vec<QuestionOption> {
    let keep = QuestionOption {
        label: "Keep as written".into(),
        recommended: false,
        effect: Effect::Keep,
        citation: None,
    };
    if let Some(c) = citation {
        return vec![
            QuestionOption {
                label: format!("Use the docs: {}", c.quote),
                recommended: true,
                effect: Effect::Apply {
                    text: c.quote.clone(),
                },
                citation: Some(c.clone()),
            },
            open_question_option(false),
            keep,
        ];
    }
    if matches!(target, Target::Technical { .. }) {
        return vec![
            QuestionOption {
                label: "Hand to Dev mode".into(),
                recommended: true,
                effect: Effect::HandToDev,
                citation: None,
            },
            open_question_option(false),
            keep,
        ];
    }
    // The missing story parts cannot be "kept as written": the gap is the
    // missing part itself.
    let mut options = vec![open_question_option(true)];
    if !matches!(
        target,
        Target::AsA | Target::IWant | Target::SoThat | Target::AcceptanceCriteria
    ) {
        options.push(keep);
    } else {
        options.push(QuestionOption {
            label: "Not needed for this story".into(),
            recommended: false,
            effect: Effect::Keep,
            citation: None,
        });
    }
    options
}

impl RefineSession {
    pub fn total(&self) -> usize {
        self.questions.len()
    }

    pub fn answered(&self) -> usize {
        self.answers.len()
    }

    pub fn is_complete(&self) -> bool {
        self.answered() >= self.total()
    }

    /// The first unanswered question.
    pub fn current(&self) -> Option<&Question> {
        self.questions
            .iter()
            .find(|q| !self.answers.iter().any(|a| a.question_id == q.id))
    }

    pub fn answer(
        &mut self,
        question_id: &str,
        answer: Answer,
        at_ms: Option<u64>,
    ) -> Result<(), RefineError> {
        let question = self
            .questions
            .iter()
            .find(|q| q.id == question_id)
            .ok_or_else(|| RefineError::UnknownQuestion(question_id.to_string()))?;
        if self.answers.iter().any(|a| a.question_id == question_id) {
            return Err(RefineError::AlreadyAnswered(question_id.to_string()));
        }

        let clean_why =
            |why: Option<String>| why.map(|w| w.trim().to_string()).filter(|w| !w.is_empty());

        let entry = match answer {
            Answer::Chosen { option, why } => {
                let max = question.options.len();
                if option < 1 || option > max {
                    return Err(RefineError::OptionOutOfRange { option, max });
                }
                let chosen = &question.options[option - 1];
                LogEntry {
                    seq: self.answers.len() + 1,
                    question_id: question.id.clone(),
                    finding_key: question.finding_key.clone(),
                    prompt: question.prompt.clone(),
                    how: "option".into(),
                    choice_label: Some(chosen.label.clone()),
                    effect: chosen.effect.clone(),
                    source: if chosen.citation.is_some() {
                        "docs"
                    } else {
                        "po"
                    }
                    .into(),
                    citation: chosen.citation.clone(),
                    why: clean_why(why),
                    at_ms,
                }
            }
            Answer::Other { text, why } => {
                let text = text.trim().to_string();
                if text.is_empty() {
                    return Err(RefineError::EmptyFreeText);
                }
                LogEntry {
                    seq: self.answers.len() + 1,
                    question_id: question.id.clone(),
                    finding_key: question.finding_key.clone(),
                    prompt: question.prompt.clone(),
                    how: "free_text".into(),
                    choice_label: None,
                    effect: Effect::Apply { text },
                    source: "po".into(),
                    citation: None,
                    why: clean_why(why),
                    at_ms,
                }
            }
        };
        self.answers.push(entry);
        Ok(())
    }

    /// The formatted story and the resolution log; `None` until every
    /// question is answered.
    pub fn finalize(&self) -> Option<RefineOutput> {
        if !self.is_complete() {
            return None;
        }
        let mut story = self.story.clone();
        let mut extras = Extras::default();
        for entry in &self.answers {
            let Some(question) = self.questions.iter().find(|q| q.id == entry.question_id) else {
                continue;
            };
            apply(&mut story, &mut extras, question, entry);
        }
        let story_text = format_story(&story, &extras);
        let log_markdown = format_log(self);
        Some(RefineOutput {
            story,
            story_text,
            log: self.answers.clone(),
            log_markdown,
        })
    }
}

#[derive(Default)]
struct Extras {
    clarifications: Vec<String>,
    open_questions: Vec<String>,
    handed_to_dev: Vec<String>,
}

fn apply(story: &mut Story, extras: &mut Extras, question: &Question, entry: &LogEntry) {
    let source_note = entry
        .citation
        .as_ref()
        .map(|c| format!(" (source: {})", c.reference()))
        .unwrap_or_default();

    match &entry.effect {
        Effect::Keep => {}
        Effect::OpenQuestion => extras.open_questions.push(question.prompt.clone()),
        Effect::HandToDev => extras
            .handed_to_dev
            .push(technical_label(&question.prompt, &question.target)),
        Effect::Apply { text } => match &question.target {
            Target::AsA => story.as_a = Some(strip_prefix_ci(text, "as a ")),
            Target::IWant => story.i_want = Some(strip_prefix_ci(text, "i want ")),
            Target::SoThat => story.so_that = Some(strip_prefix_ci(text, "so that ")),
            Target::AcceptanceCriteria => {
                let parsed = parse(text).story.acceptance_criteria;
                if parsed.iter().any(|s| !s.is_empty()) {
                    story.acceptance_criteria.extend(parsed);
                } else {
                    story.acceptance_criteria.push(Scenario {
                        then: vec![text.clone()],
                        ..Default::default()
                    });
                }
            }
            // A doc-filled sentence is evidence, not a drop-in word: it goes to
            // Clarifications with its source and the original wording stays. A
            // free-text answer is the PO's own replacement wording.
            Target::Vague { term: gap } | Target::List { phrase: gap } => {
                if entry.citation.is_some() || !replace_in_story(story, gap, text) {
                    extras
                        .clarifications
                        .push(format!("{gap}: {text}{source_note}"));
                }
            }
            Target::Term { term } => extras
                .clarifications
                .push(format!("{term}: {text}{source_note}")),
            Target::Technical { .. } => {
                extras.clarifications.push(format!("Business need: {text}"))
            }
            Target::EdgeCase { description } => story.acceptance_criteria.push(Scenario {
                name: Some(description.clone()),
                then: vec![text.clone()],
                ..Default::default()
            }),
        },
    }
}

fn technical_label(prompt: &str, _target: &Target) -> String {
    prompt.to_string()
}

fn strip_prefix_ci(text: &str, prefix: &str) -> String {
    let t = text.trim();
    if t.len() >= prefix.len()
        && t.is_char_boundary(prefix.len())
        && t[..prefix.len()].eq_ignore_ascii_case(prefix)
    {
        t[prefix.len()..].trim().to_string()
    } else {
        t.to_string()
    }
}

/// Replace `needle` (ASCII case-insensitive) in the story's clause and
/// scenario text; true if it was found anywhere.
fn replace_in_story(story: &mut Story, needle: &str, with: &str) -> bool {
    let mut hit = false;
    let mut fix = |s: &mut String| {
        if let Some(replaced) = replace_ci(s, needle, with) {
            *s = replaced;
            hit = true;
        }
    };
    for s in [
        &mut story.title,
        &mut story.as_a,
        &mut story.i_want,
        &mut story.so_that,
    ]
    .into_iter()
    .flatten()
    {
        fix(s);
    }
    for scenario in &mut story.acceptance_criteria {
        for s in scenario
            .given
            .iter_mut()
            .chain(scenario.when.iter_mut())
            .chain(scenario.then.iter_mut())
        {
            fix(s);
        }
    }
    hit
}

fn replace_ci(haystack: &str, needle: &str, with: &str) -> Option<String> {
    let needle = needle.trim();
    if needle.is_empty() {
        return None;
    }
    let lower_h = haystack.to_ascii_lowercase();
    let lower_n = needle.to_ascii_lowercase();
    let pos = lower_h.find(&lower_n)?;
    let mut end = pos + lower_n.len();
    if lower_n == "etc" && haystack[end..].starts_with('.') {
        end += 1;
    }
    Some(format!("{}{}{}", &haystack[..pos], with, &haystack[end..]))
}

fn format_story(story: &Story, extras: &Extras) -> String {
    let mut out = String::new();
    if let Some(title) = &story.title {
        out.push_str(&format!("# {title}\n\n"));
    }
    out.push_str(&format!(
        "As a {}\nI want {}\nSo that {}\n",
        story.as_a.as_deref().unwrap_or("[to be defined]"),
        story.i_want.as_deref().unwrap_or("[to be defined]"),
        story.so_that.as_deref().unwrap_or("[to be defined]"),
    ));

    out.push_str("\n## Acceptance criteria\n");
    if story.acceptance_criteria.is_empty() {
        out.push_str("\n[to be defined]\n");
    }
    for scenario in &story.acceptance_criteria {
        out.push('\n');
        match &scenario.name {
            Some(name) => out.push_str(&format!("Scenario: {name}\n")),
            None => out.push_str("Scenario:\n"),
        }
        push_steps(&mut out, "Given", &scenario.given);
        push_steps(&mut out, "When", &scenario.when);
        push_steps(&mut out, "Then", &scenario.then);
    }

    push_list(&mut out, "Clarifications", &extras.clarifications);
    push_list(&mut out, "Open questions", &extras.open_questions);
    push_list(&mut out, "Handed to Dev", &extras.handed_to_dev);
    out
}

fn push_steps(out: &mut String, keyword: &str, steps: &[String]) {
    for (i, step) in steps.iter().enumerate() {
        let word = if i == 0 { keyword } else { "  And" };
        out.push_str(&format!("{word} {step}\n"));
    }
}

fn push_list(out: &mut String, heading: &str, items: &[String]) {
    if items.is_empty() {
        return;
    }
    out.push_str(&format!("\n## {heading}\n"));
    for item in items {
        out.push_str(&format!("- {item}\n"));
    }
}

fn format_log(session: &RefineSession) -> String {
    let mut out = String::from("# Resolution log\n\n");
    out.push_str(&format!(
        "Session {}: {} of {} questions resolved.\n",
        session.id,
        session.answered(),
        session.total()
    ));
    for entry in &session.answers {
        out.push_str(&format!("\n## {}. {}\n\n", entry.seq, entry.prompt));
        out.push_str(&format!("- Gap: {}\n", entry.finding_key));
        let resolved = match (&entry.choice_label, &entry.effect) {
            (Some(label), _) => label.clone(),
            (None, Effect::Apply { text }) => format!("Free text: {text}"),
            (None, _) => "-".to_string(),
        };
        out.push_str(&format!("- Resolved: {resolved}\n"));
        out.push_str(&format!(
            "- Source: {}\n",
            match &entry.citation {
                Some(c) => format!("docs, {}", c.reference()),
                None => "the PO".to_string(),
            }
        ));
        if let Some(why) = &entry.why {
            out.push_str(&format!("- Why: {why}\n"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::po::fill::{DocPassage, GapFill};
    use crate::po::schema::Span;

    struct NoDocs;
    impl DocIndexPort for NoDocs {
        fn search(&self, _q: &str, _l: usize) -> Vec<DocPassage> {
            vec![]
        }
        fn resolve(&self, _f: &str, _a: &str) -> Option<String> {
            None
        }
    }

    fn finding(kind: FindingKind) -> Finding {
        Finding {
            kind,
            span: Span::new(0, 1),
        }
    }

    const STORY: &str = "As a customer\nI want search to be fast\n";

    fn session() -> RefineSession {
        start_refinement("s1", STORY, &Glossary::empty(), &NoDocs, None)
    }

    #[test]
    fn every_question_has_two_to_four_options_with_the_recommended_one_first() {
        let s = session();
        assert!(s.total() >= 3, "{:?}", s.questions);
        for q in &s.questions {
            assert!(
                (MIN_OPTIONS..=MAX_OPTIONS).contains(&q.options.len()),
                "{q:?}"
            );
            assert!(q.options[0].recommended, "{q:?}");
            assert_eq!(q.options.iter().filter(|o| o.recommended).count(), 1);
        }
    }

    #[test]
    fn answering_everything_produces_the_formatted_story_and_the_log() {
        let mut s = session();
        while let Some(q) = s.current().cloned() {
            let answer = match q.target {
                Target::Vague { .. } => Answer::Other {
                    text: "within 2 seconds".into(),
                    why: Some("per support".into()),
                },
                Target::SoThat => Answer::Other {
                    text: "I can buy quickly".into(),
                    why: None,
                },
                Target::AcceptanceCriteria => Answer::Other {
                    text: "Given a catalogue When I search Then results show within 2 seconds"
                        .into(),
                    why: None,
                },
                _ => Answer::Chosen {
                    option: 1,
                    why: None,
                },
            };
            s.answer(&q.id, answer, Some(5)).unwrap();
        }
        let out = s.finalize().expect("complete");
        assert!(
            out.story_text.contains("As a customer"),
            "{}",
            out.story_text
        );
        assert!(out
            .story_text
            .contains("I want search to be within 2 seconds"));
        assert!(out.story_text.contains("So that I can buy quickly"));
        assert!(out.story_text.contains("Given a catalogue"));
        assert!(out
            .story_text
            .contains("Then results show within 2 seconds"));
        assert_eq!(out.log.len(), s.total());
        assert!(out.log_markdown.contains("Why: per support"));
    }

    #[test]
    fn a_doc_fill_is_the_recommended_first_option_and_is_logged_with_its_citation() {
        let citation = Citation {
            file: "glossary.md".into(),
            anchor: "berth-tier".into(),
            heading: "Berth Tier".into(),
            quote: "Berth Tier is the price band of a berth.".into(),
        };
        let f = finding(FindingKind::UndefinedTerm {
            term: "Berth Tier".into(),
        });
        let fills = FillResult {
            filled: vec![GapFill {
                finding: f.clone(),
                proposal: citation.quote.clone(),
                citation: citation.clone(),
            }],
            to_user: vec![],
        };
        let mut s = build_session("s", "x", Story::new(), &[f], &fills, &[]);
        assert_eq!(s.questions[0].options[0].citation.as_ref(), Some(&citation));
        s.answer(
            "q1",
            Answer::Chosen {
                option: 1,
                why: None,
            },
            None,
        )
        .unwrap();
        let out = s.finalize().unwrap();
        assert_eq!(out.log[0].source, "docs");
        assert!(out.story_text.contains("source: glossary.md#berth-tier"));
    }

    #[test]
    fn bad_answers_are_rejected_and_do_not_change_the_session() {
        let mut s = session();
        let id = s.current().unwrap().id.clone();
        assert_eq!(
            s.answer(
                &id,
                Answer::Chosen {
                    option: 9,
                    why: None
                },
                None
            ),
            Err(RefineError::OptionOutOfRange {
                option: 9,
                max: s.questions[0].options.len()
            })
        );
        assert_eq!(
            s.answer(
                &id,
                Answer::Other {
                    text: "  ".into(),
                    why: None
                },
                None
            ),
            Err(RefineError::EmptyFreeText)
        );
        assert_eq!(
            s.answer(
                "nope",
                Answer::Chosen {
                    option: 1,
                    why: None
                },
                None
            ),
            Err(RefineError::UnknownQuestion("nope".into()))
        );
        assert_eq!(s.answered(), 0);
        s.answer(
            &id,
            Answer::Chosen {
                option: 1,
                why: None,
            },
            None,
        )
        .unwrap();
        assert_eq!(
            s.answer(
                &id,
                Answer::Chosen {
                    option: 1,
                    why: None
                },
                None
            ),
            Err(RefineError::AlreadyAnswered(id))
        );
    }

    #[test]
    fn finalize_waits_for_every_question() {
        let s = session();
        assert!(s.finalize().is_none());
    }

    #[test]
    fn a_session_survives_a_json_round_trip_mid_way() {
        let mut s = session();
        let id = s.current().unwrap().id.clone();
        s.answer(
            &id,
            Answer::Chosen {
                option: 1,
                why: None,
            },
            None,
        )
        .unwrap();
        let back: RefineSession =
            serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
        assert_eq!(back, s);
        assert_eq!(
            back.current().map(|q| q.id.clone()),
            s.current().map(|q| q.id.clone())
        );
    }

    #[test]
    fn unbounded_list_etc_is_replaced_including_its_dot() {
        let mut story = Story::new();
        story.i_want = Some("export pdf, csv, etc. files".into());
        assert!(replace_in_story(&mut story, "etc", "and xlsx"));
        assert_eq!(
            story.i_want.as_deref(),
            Some("export pdf, csv, and xlsx files")
        );
    }
}
