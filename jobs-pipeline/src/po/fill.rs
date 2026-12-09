//! P4 — cited gap-filling (the design notes Stage P).
//!
//! For a gap P1/P3 found (an undefined term, a vague quantifier, an unbounded
//! list), look the answer up in the repo's doc index (C10) and propose a fill
//! **that carries a citation**: the doc path, the heading anchor and the
//! verbatim sentence the fill was taken from. The rule the P4 breakpoint
//! checks is absolute: *no citation, no doc-fill*. A gap no doc can answer
//! with a verifiable quote goes to the user (P5) instead; nothing here ever
//! invents a value.
//!
//! Deterministic by construction: no model call, no network. The fill is an
//! extracted sentence, never a generated one, which is what makes every
//! citation checkable. Every fill is re-resolved through the index port
//! before it is returned: the cited chunk must exist and contain the quote
//! verbatim, or the gap is sent to the user with the reason.
//!
//! The index is reached through [`DocIndexPort`] so this crate keeps no
//! dependency on `jobs-docs` (`jobs-core` adapts C10's `DocIndex` to it).
//! The index's citation grain is file + heading anchor (chunks carry no
//! line numbers), so a citation is `file#anchor` plus the exact quote.

use super::detector::{Finding, FindingKind};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// One doc passage as the index returns it: a heading-delimited chunk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocPassage {
    pub file: String,
    /// Heading anchor; empty for the preamble before a file's first heading.
    pub anchor: String,
    pub heading: String,
    /// The chunk's full text (not a truncated snippet).
    pub text: String,
}

/// Read-only view of the C10 doc index.
pub trait DocIndexPort {
    /// Best-first passages for `query`.
    fn search(&self, query: &str, limit: usize) -> Vec<DocPassage>;
    /// The full text of the chunk at `file` + `anchor`, if the index holds it.
    fn resolve(&self, file: &str, anchor: &str) -> Option<String>;
}

/// Where a fill came from: enough for a reader to open the doc and see it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Citation {
    pub file: String,
    pub anchor: String,
    pub heading: String,
    /// The exact sentence taken from the chunk.
    pub quote: String,
}

impl Citation {
    /// `file#anchor` (or just `file` for the preamble).
    pub fn reference(&self) -> String {
        if self.anchor.is_empty() {
            self.file.clone()
        } else {
            format!("{}#{}", self.file, self.anchor)
        }
    }
}

/// Does `citation` resolve in the index: the chunk exists and contains the
/// quote verbatim?
pub fn citation_resolves(port: &dyn DocIndexPort, citation: &Citation) -> bool {
    if citation.quote.trim().is_empty() {
        return false;
    }
    port.resolve(&citation.file, &citation.anchor)
        .is_some_and(|text| text.contains(&citation.quote))
}

/// A gap a doc answered, with the evidence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GapFill {
    pub finding: Finding,
    /// The proposed fill text (the cited sentence).
    pub proposal: String,
    pub citation: Citation,
}

/// Why a gap was not doc-filled.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unfilled {
    pub finding: Finding,
    pub reason: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FillResult {
    pub filled: Vec<GapFill>,
    /// Everything not doc-filled: these go to the user.
    pub to_user: Vec<Unfilled>,
}

const SEARCH_LIMIT: usize = 5;

/// Try to fill each finding from the doc index. Every finding ends up in
/// exactly one of `filled` (with a citation that resolves) or `to_user`.
pub fn fill_gaps(story_text: &str, findings: &[Finding], port: &dyn DocIndexPort) -> FillResult {
    let story_words = content_words(story_text);
    let mut result = FillResult::default();

    for finding in findings {
        let attempt = match &finding.kind {
            FindingKind::UndefinedTerm { term } => fill_term(term, port),
            FindingKind::VagueQuantifier { term } => fill_vague(term, &story_words, port),
            FindingKind::UnboundedList { phrase } => fill_list(phrase, &story_words, port),
            FindingKind::Technical { .. } => Err("technical item: handed to Dev mode".to_string()),
            FindingKind::MissingActor
            | FindingKind::MissingTrigger
            | FindingKind::MissingOutcome
            | FindingKind::NoAcceptanceCriteria => {
                Err("a missing story part is the PO's call, not something a doc can supply".into())
            }
        };

        match attempt {
            Ok(citation) => {
                if citation_resolves(port, &citation) {
                    result.filled.push(GapFill {
                        finding: finding.clone(),
                        proposal: citation.quote.clone(),
                        citation,
                    });
                } else {
                    result.to_user.push(Unfilled {
                        finding: finding.clone(),
                        reason: "the cited passage did not resolve in the index".into(),
                    });
                }
            }
            Err(reason) => result.to_user.push(Unfilled {
                finding: finding.clone(),
                reason,
            }),
        }
    }
    result
}

fn fill_term(term: &str, port: &dyn DocIndexPort) -> Result<Citation, String> {
    let needle = term.to_lowercase();
    let mut best: Option<(i32, Citation)> = None;
    for passage in port.search(term, SEARCH_LIMIT) {
        for sentence in sentences(&passage.text) {
            if !contains_word(&sentence.to_lowercase(), &needle) {
                continue;
            }
            // A sentence that defines the term beats one that merely uses it.
            let lower = sentence.to_lowercase();
            let defines = [" is ", " means ", " are ", " refers to ", ": ", " = "]
                .iter()
                .any(|m| lower.contains(m));
            let score = if defines { 2 } else { 1 };
            if best.as_ref().is_none_or(|(s, _)| score > *s) {
                best = Some((score, citation_for(&passage, sentence)));
            }
        }
    }
    best.map(|(_, c)| c)
        .ok_or_else(|| format!("no doc defines '{term}'"))
}

fn fill_vague(
    term: &str,
    story_words: &HashSet<String>,
    port: &dyn DocIndexPort,
) -> Result<Citation, String> {
    let query = context_query(term, story_words);
    let mut best: Option<(usize, Citation)> = None;
    for passage in port.search(&query, SEARCH_LIMIT) {
        for sentence in sentences(&passage.text) {
            if !sentence.chars().any(|c| c.is_ascii_digit()) {
                continue;
            }
            let overlap = overlap(&sentence, story_words, term);
            if overlap >= 2 && best.as_ref().is_none_or(|(s, _)| overlap > *s) {
                best = Some((overlap, citation_for(&passage, sentence)));
            }
        }
    }
    best.map(|(_, c)| c)
        .ok_or_else(|| format!("no doc gives a measurable value for '{term}'"))
}

fn fill_list(
    phrase: &str,
    story_words: &HashSet<String>,
    port: &dyn DocIndexPort,
) -> Result<Citation, String> {
    let query = context_query(phrase, story_words);
    let mut best: Option<(usize, Citation)> = None;
    for passage in port.search(&query, SEARCH_LIMIT) {
        for sentence in sentences(&passage.text) {
            if sentence.matches(',').count() < 2 {
                continue;
            }
            let overlap = overlap(&sentence, story_words, phrase);
            if overlap >= 2 && best.as_ref().is_none_or(|(s, _)| overlap > *s) {
                best = Some((overlap, citation_for(&passage, sentence)));
            }
        }
    }
    best.map(|(_, c)| c)
        .ok_or_else(|| format!("no doc enumerates the full list behind '{phrase}'"))
}

fn citation_for(passage: &DocPassage, quote: String) -> Citation {
    Citation {
        file: passage.file.clone(),
        anchor: passage.anchor.clone(),
        heading: passage.heading.clone(),
        quote,
    }
}

const STOPWORDS: &[&str] = &[
    "the", "and", "for", "with", "that", "this", "from", "have", "will", "should", "must", "when",
    "then", "given", "want", "user", "users", "able", "into", "each", "some", "many", "more",
    "than", "they", "them", "their", "there", "about", "which", "while", "where", "being", "also",
];

fn content_words(text: &str) -> HashSet<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .map(str::to_lowercase)
        .filter(|w| w.len() >= 4 && !STOPWORDS.contains(&w.as_str()))
        .collect()
}

fn context_query(term: &str, story_words: &HashSet<String>) -> String {
    let mut words: Vec<&str> = story_words.iter().map(String::as_str).collect();
    words.sort_unstable();
    format!("{term} {}", words.join(" "))
}

/// Distinct story content words (other than the gap term itself) that the
/// sentence shares.
fn overlap(sentence: &str, story_words: &HashSet<String>, term: &str) -> usize {
    let term_words = content_words(term);
    content_words(sentence)
        .iter()
        .filter(|w| story_words.contains(*w) && !term_words.contains(*w))
        .count()
}

fn contains_word(haystack_lower: &str, needle_lower: &str) -> bool {
    let mut start = 0;
    while let Some(pos) = haystack_lower[start..].find(needle_lower) {
        let abs = start + pos;
        let before_ok = haystack_lower[..abs]
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_alphanumeric());
        let after_ok = haystack_lower[abs + needle_lower.len()..]
            .chars()
            .next()
            .is_none_or(|c| !c.is_alphanumeric());
        if before_ok && after_ok {
            return true;
        }
        start = abs + needle_lower.len().max(1);
    }
    false
}

/// Verbatim sentences of a chunk: per line, bullets stripped, split after a
/// `.`/`;` that is followed by whitespace. Sentences are substrings of the
/// chunk text, so a quote always resolves against the chunk it came from.
fn sentences(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_fence = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence || trimmed.is_empty() || trimmed.chars().all(|c| "|-: ".contains(c)) {
            continue;
        }
        let body = trimmed
            .trim_start_matches(['-', '*', '>'])
            .trim_start_matches(|c: char| c.is_ascii_digit() || c == '.')
            .trim();
        let mut start = 0;
        let bytes = body.as_bytes();
        for (i, &b) in bytes.iter().enumerate() {
            let boundary = (b == b'.' || b == b';')
                && bytes.get(i + 1).is_none_or(|n| n.is_ascii_whitespace())
                && !body[..=i].ends_with("etc.");
            if boundary {
                push_sentence(&mut out, &body[start..=i]);
                start = i + 1;
            }
        }
        if start < body.len() {
            push_sentence(&mut out, &body[start..]);
        }
    }
    out
}

fn push_sentence(out: &mut Vec<String>, raw: &str) {
    let s = raw.trim();
    if s.len() >= 8 {
        out.push(s.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::po::schema::Span;
    use crate::po::{detect, parse, Glossary};

    struct FakeIndex {
        passages: Vec<DocPassage>,
    }

    impl DocIndexPort for FakeIndex {
        fn search(&self, _query: &str, limit: usize) -> Vec<DocPassage> {
            self.passages.iter().take(limit).cloned().collect()
        }
        fn resolve(&self, file: &str, anchor: &str) -> Option<String> {
            self.passages
                .iter()
                .find(|p| p.file == file && p.anchor == anchor)
                .map(|p| p.text.clone())
        }
    }

    fn passage(file: &str, anchor: &str, text: &str) -> DocPassage {
        DocPassage {
            file: file.into(),
            anchor: anchor.into(),
            heading: anchor.into(),
            text: text.into(),
        }
    }

    fn undefined(term: &str) -> Finding {
        Finding {
            kind: FindingKind::UndefinedTerm { term: term.into() },
            span: Span::new(0, 1),
        }
    }

    #[test]
    fn an_undefined_term_is_filled_with_its_defining_sentence() {
        let index = FakeIndex {
            passages: vec![passage(
                "glossary.md",
                "berth-tier",
                "Berth Tier is the price band of a berth: Standard, Premium or Deluxe. Other text.",
            )],
        };
        let result = fill_gaps("x", &[undefined("Berth Tier")], &index);
        assert_eq!(result.filled.len(), 1);
        assert!(result.to_user.is_empty());
        let c = &result.filled[0].citation;
        assert_eq!(c.reference(), "glossary.md#berth-tier");
        assert!(c.quote.starts_with("Berth Tier is the price band"));
        assert!(citation_resolves(&index, c));
    }

    #[test]
    fn no_matching_sentence_means_the_gap_goes_to_the_user() {
        let index = FakeIndex {
            passages: vec![passage(
                "a.md",
                "x",
                "Nothing relevant lives in here at all.",
            )],
        };
        let result = fill_gaps("x", &[undefined("Berth Tier")], &index);
        assert!(result.filled.is_empty());
        assert_eq!(result.to_user.len(), 1);
    }

    #[test]
    fn a_citation_that_does_not_resolve_is_never_a_doc_fill() {
        let real = passage("a.md", "x", "Berth Tier is a price band for berths.");
        struct Lying(DocPassage);
        impl DocIndexPort for Lying {
            fn search(&self, _q: &str, _l: usize) -> Vec<DocPassage> {
                vec![self.0.clone()]
            }
            fn resolve(&self, _f: &str, _a: &str) -> Option<String> {
                None
            }
        }
        let result = fill_gaps("x", &[undefined("Berth Tier")], &Lying(real));
        assert!(result.filled.is_empty());
        assert!(result.to_user[0].reason.contains("did not resolve"));
    }

    #[test]
    fn a_vague_quantifier_needs_a_measurable_sentence_sharing_the_story_context() {
        let story = "As a customer\nI want search results to load fast\nSo that I can shop";
        let index = FakeIndex {
            passages: vec![passage(
                "perf.md",
                "search",
                "Search results must load within 2 seconds for customers. Nightly jobs run at 2am.",
            )],
        };
        let parsed = parse(story);
        let findings = detect(story, &parsed, &Glossary::empty());
        let result = fill_gaps(story, &findings, &index);
        let fills: Vec<_> = result
            .filled
            .iter()
            .filter(|f| matches!(f.finding.kind, FindingKind::VagueQuantifier { .. }))
            .collect();
        assert_eq!(fills.len(), 1, "{result:?}");
        assert!(fills[0].proposal.contains("2 seconds"));
    }

    #[test]
    fn missing_parts_and_technical_items_are_never_doc_filled() {
        let index = FakeIndex { passages: vec![] };
        let findings = vec![
            Finding {
                kind: FindingKind::MissingActor,
                span: Span::new(0, 1),
            },
            Finding {
                kind: FindingKind::NoAcceptanceCriteria,
                span: Span::new(0, 1),
            },
        ];
        let result = fill_gaps("x", &findings, &index);
        assert!(result.filled.is_empty());
        assert_eq!(result.to_user.len(), 2);
    }

    #[test]
    fn sentence_splitting_keeps_etc_together_and_strips_bullets() {
        let s = sentences("- Covers pdf, csv, etc. exports. Second one here.");
        assert_eq!(s[0], "Covers pdf, csv, etc. exports.");
        assert_eq!(s[1], "Second one here.");
    }
}
