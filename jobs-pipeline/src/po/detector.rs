//! P1 — ambiguity detector. Deterministic, no model calls: everything here
//! is regex and keyword matching over the raw story text plus the parser's
//! `missing` list.
//!
//! Detected kinds (the design notes Stage P / TODO.md Batch PO):
//! vague quantifiers, missing actor / trigger / outcome, undefined terms
//! (capitalised/domain terms not in a supplied glossary), unbounded lists,
//! no acceptance criteria, and technical items — the last of these is
//! flagged for Dev mode to pick up, never solved here.

use super::schema::{MissingPart, ParseResult, Span};
use regex::Regex;
use std::collections::HashSet;

/// A caller-supplied set of known domain terms. A capitalised term — or, for
/// `undefined_term` detection, a whole capitalised *phrase* like "Berth
/// Tier" checked as one string — found in the glossary is not ambiguous;
/// it's a known name, not an undefined one.
#[derive(Debug, Clone, Default)]
pub struct Glossary(HashSet<String>);

impl Glossary {
    pub fn empty() -> Self {
        Self::default()
    }

    pub fn from_terms<I, S>(terms: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        Self(terms.into_iter().map(|t| t.into().to_lowercase()).collect())
    }

    pub fn contains(&self, term: &str) -> bool {
        self.0.contains(&term.to_lowercase())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TechnicalCategory {
    DbSchema,
    ApiEndpoint,
    Caching,
    Architecture,
}

impl TechnicalCategory {
    pub fn as_str(self) -> &'static str {
        match self {
            TechnicalCategory::DbSchema => "db_schema",
            TechnicalCategory::ApiEndpoint => "api_endpoint",
            TechnicalCategory::Caching => "caching",
            TechnicalCategory::Architecture => "architecture",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FindingKind {
    VagueQuantifier {
        term: String,
    },
    MissingActor,
    MissingTrigger,
    MissingOutcome,
    UndefinedTerm {
        term: String,
    },
    UnboundedList {
        phrase: String,
    },
    NoAcceptanceCriteria,
    /// Handed to Dev mode, never solved in PO mode.
    Technical {
        category: TechnicalCategory,
        mention: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Finding {
    pub kind: FindingKind,
    pub span: Span,
}

impl Finding {
    /// A stable, comparable key used by the evaluation harness (and by
    /// hand-labelled fixtures) to match a finding by *what* it is rather
    /// than by its exact wording or span. See
    /// `tests/po_fixtures.rs` for why matching is set-based per fixture.
    ///
    /// **The eval-key scheme (documented once here — every fixture file, in
    /// both `tests/fixtures/po/` and `tests/fixtures/po-heldout/`, MUST use
    /// exactly these strings):**
    /// - Findings with no variable payload are a single flat string:
    ///   `missing_actor`, `missing_trigger`, `missing_outcome`,
    ///   `no_acceptance_criteria`.
    /// - Findings with a variable payload are `<kind>:<normalized_detail>`,
    ///   where `<normalized_detail>` is lowercased with runs of whitespace
    ///   collapsed to a single `_` (see `normalize`): `vague_quantifier:fast`,
    ///   `undefined_term:sprocketpay`, `unbounded_list:etc`,
    ///   `technical:db_schema` (category name only, not the matched phrase).
    ///
    /// A held-out or independently authored label file that used a different
    /// scheme (e.g. `missing:as_a` derived from `MissingPart::as_str`) must
    /// be mechanically translated to this scheme before scoring — never the
    /// other way around, and never by changing what a fixture asserts.
    pub fn eval_key(&self) -> String {
        match &self.kind {
            FindingKind::VagueQuantifier { term } => {
                format!("vague_quantifier:{}", normalize(term))
            }
            FindingKind::MissingActor => "missing_actor".to_string(),
            FindingKind::MissingTrigger => "missing_trigger".to_string(),
            FindingKind::MissingOutcome => "missing_outcome".to_string(),
            FindingKind::UndefinedTerm { term } => format!("undefined_term:{}", normalize(term)),
            FindingKind::UnboundedList { phrase } => {
                format!("unbounded_list:{}", normalize(phrase))
            }
            FindingKind::NoAcceptanceCriteria => "no_acceptance_criteria".to_string(),
            FindingKind::Technical { category, .. } => format!("technical:{}", category.as_str()),
        }
    }
}

fn normalize(s: &str) -> String {
    let lower = s.trim().trim_end_matches('.').to_lowercase();
    re_whitespace().replace_all(&lower, "_").to_string()
}

fn re_whitespace() -> Regex {
    Regex::new(r"\s+").unwrap()
}

// Vague-quantifier terms, grouped by the kind of ambiguity they signal
// rather than by the fixture that happened to use them. A new synonym
// belongs in the family whose *kind* of vagueness it shares, not bolted on
// as a one-off — that keeps the lexicon growing by mechanism, not by
// memorizing a held-out story's exact wording.

/// Unquantified speed: neither a number nor a bound, just an adjective.
const VAGUE_TERMS_SPEED: &[&str] = &[
    "quickly",
    "quick",
    "fast",
    "slow",
    "sluggish",
    "snappy",
    "speedy",
    "instant",
    "instantly",
    "rapid",
    "rapidly",
    "in no time",
    "in a flash",
];

/// Unquantified amount: "some"/"a handful of" instead of a number or a rule.
const VAGUE_TERMS_AMOUNT: &[&str] = &[
    "a lot of",
    "lots of",
    "a handful of",
    "a bunch of",
    "plenty of",
    "numerous",
    "some",
    "many",
    "few",
    "several",
    "various",
    "most",
];

/// Unquantified duration: no deadline, timeout or bound is stated.
const VAGUE_TERMS_DURATION: &[&str] = &[
    "forever",
    "a while",
    "a long time",
    "eventually",
    "indefinitely",
    "briefly",
];

/// Subjective quality claims that can't be tested as written.
const VAGUE_TERMS_QUALITY: &[&str] = &[
    "user-friendly",
    "user friendly",
    "easy",
    "easily",
    "simple",
    "intuitive",
    "robust",
    "efficient",
    "seamless",
    "smooth",
    "scalable",
    "reasonable",
    "appropriate",
];

const UNBOUNDED_PHRASES: &[&str] = &[
    "etc\\.?",
    "and so on",
    "and so forth",
    "and more",
    "among others",
];

/// Words that would otherwise trip the "capitalised term" heuristic but are
/// ordinary vocabulary in a user story rather than an undefined domain term:
/// sentence-starters, pronouns and the schema's own keywords/headings.
const COMMON_CAPITALIZED_WORDS: &[&str] = &[
    "the",
    "this",
    "that",
    "these",
    "those",
    "and",
    "but",
    "for",
    "with",
    "when",
    "given",
    "then",
    "acceptance",
    "criteria",
    "scenario",
    "scenarios",
    "story",
    "user",
    "users",
    "should",
    "must",
    "will",
    "can",
    "may",
    "because",
    "since",
    "after",
    "before",
    "once",
    "while",
    "also",
    "currently",
    "note",
    "notes",
    "example",
    "examples",
    "system",
    "application",
    "feature",
    "requirement",
    "requirements",
    "customer",
    "customers",
    "admin",
    "team",
    "product",
    // Generic technical vocabulary: these are standard terms, not undefined
    // domain nouns — a mention of them is handled by `detect_technical`
    // instead, so they are not double-flagged here.
    "api",
    "apis",
    "rest",
    "http",
    "https",
    "sql",
    "json",
    "xml",
    "csv",
    "html",
    "css",
    "url",
    "uri",
    "id",
    "db",
    "ui",
    "ux",
    "pdf",
    "ttl",
    "graphql",
    "redis",
];

fn re_vague_terms() -> Regex {
    let pattern = VAGUE_TERMS_SPEED
        .iter()
        .chain(VAGUE_TERMS_AMOUNT)
        .chain(VAGUE_TERMS_DURATION)
        .chain(VAGUE_TERMS_QUALITY)
        .copied()
        .collect::<Vec<_>>()
        .join("|");
    Regex::new(&format!(r"(?i)\b(?:{})\b", pattern)).unwrap()
}

fn re_unbounded() -> Regex {
    let pattern = UNBOUNDED_PHRASES.join("|");
    Regex::new(&format!(r"(?i)\b(?:{})\b", pattern)).unwrap()
}

/// Matches a run of one or more capitalised words chained by single
/// spaces/tabs — "Berth", "Berth Tier", "Standby Waitlist Auto" are each one
/// match. Splitting a multi-word domain term ("Berth Tier") into two
/// single-word matches is exactly the bug this run-based approach avoids:
/// a glossary entry for the phrase, or a judgement about whether the
/// *phrase* looks like jargon, needs the whole run in hand at once.
fn re_capitalized_run() -> Regex {
    Regex::new(r"\b[A-Z][A-Za-z]{2,}(?:[ \t][A-Z][A-Za-z]{2,})*\b").unwrap()
}

fn re_word_token() -> Regex {
    Regex::new(r"\S+").unwrap()
}

/// True if `word` has an internal capital — a lowercase letter somewhere
/// before an uppercase one after the first character ("SprocketPay",
/// "GlimmerBoard"). This shape is a strong, general signal of a coined
/// product/module name: ordinary English words and plain proper nouns don't
/// capitalise mid-word, so a single such word is flagged as jargon even
/// without needing a second occurrence or a glossary.
fn is_camel_case(word: &str) -> bool {
    let first_upper = word.chars().next().is_some_and(|c| c.is_ascii_uppercase());
    first_upper
        && word.chars().skip(1).any(|c| c.is_ascii_uppercase())
        && word.chars().any(|c| c.is_ascii_lowercase())
}

fn is_common_capitalized_word(word: &str) -> bool {
    COMMON_CAPITALIZED_WORDS.contains(&word.to_lowercase().as_str())
}

/// True when `pos` is the start of a sentence, a line, or the content that
/// follows a "Label:" header (`Title:`, `Description:`, `Ticket:`, ...).
/// Ordinary English capitalises the first word of a sentence and of a title
/// regardless of whether that word is a domain term, so a capitalised run
/// beginning at one of these positions carries no signal either way and is
/// never flagged from here — only a capitalised run appearing *mid*-sentence
/// is a meaningful undefined-term signal.
fn precedes_content_start(text: &str, pos: usize) -> bool {
    let chars: Vec<char> = text[..pos].chars().collect();
    let mut i = chars.len();
    while i > 0 && matches!(chars[i - 1], ' ' | '\t') {
        i -= 1;
    }
    loop {
        if i == 0 {
            return true;
        }
        match chars[i - 1] {
            '\n' => return true,
            ' ' | '\t' | '#' | '-' | '*' | '+' | ')' => {
                i -= 1;
            }
            '.' | '!' | '?' | ':' => return true,
            _ => return false,
        }
    }
}

struct TechnicalPattern {
    category: TechnicalCategory,
    terms: &'static [&'static str],
}

const TECHNICAL_PATTERNS: &[TechnicalPattern] = &[
    TechnicalPattern {
        category: TechnicalCategory::DbSchema,
        terms: &[
            "database schema",
            "db schema",
            "schema migration",
            "foreign key",
            "primary key",
            "database table",
            "add a column",
            "new column",
        ],
    },
    TechnicalPattern {
        category: TechnicalCategory::ApiEndpoint,
        terms: &[
            "api endpoint",
            "rest endpoint",
            "rest api",
            "graphql",
            "http endpoint",
            "webhook",
        ],
    },
    TechnicalPattern {
        category: TechnicalCategory::Caching,
        terms: &[
            "caching layer",
            "caching",
            "cache layer",
            "cache invalidation",
            "in memory",
            "in-memory",
            "redis",
            "ttl cache",
        ],
    },
    TechnicalPattern {
        category: TechnicalCategory::Architecture,
        terms: &[
            "microservice",
            "backend service",
            "architecture diagram",
            "message queue",
            "message broker",
            "service bus",
            "load balancer",
        ],
    },
];

/// Single-word technical vocabulary, matched with a word-boundary regex
/// rather than the plain substring search `TECHNICAL_PATTERNS` uses — a bare
/// word like "table" or "cache" is common enough that substring matching
/// would false-hit inside unrelated words (e.g. "table" inside
/// "acceptable"), so these need a real `\b...\b` match.
struct TechnicalWordFamily {
    category: TechnicalCategory,
    words: &'static [&'static str],
}

const TECHNICAL_WORD_FAMILIES: &[TechnicalWordFamily] = &[
    // Indirect phrasing for schema work: "store it in a new table", "add an
    // index", "run the migration" — the noun alone is the signal, unlike
    // `TECHNICAL_PATTERNS`'s db_schema entries which need a verb phrase.
    TechnicalWordFamily {
        category: TechnicalCategory::DbSchema,
        words: &["table", "column", "migration", "index", "schema"],
    },
    // Deliberately excludes "route": ordinary prose ("route search feels
    // slow") uses the word non-technically far more often than a story
    // means an HTTP route. The `re_path_literal`/`re_http_verb_path` checks
    // below catch the technical sense precisely instead.
    TechnicalWordFamily {
        category: TechnicalCategory::ApiEndpoint,
        words: &["endpoint"],
    },
    TechnicalWordFamily {
        category: TechnicalCategory::Caching,
        words: &["cache", "caching", "ttl", "redis"],
    },
    TechnicalWordFamily {
        category: TechnicalCategory::Architecture,
        words: &["microservice", "queue", "broker"],
    },
];

fn re_technical_word_family(words: &[&str]) -> Regex {
    let pattern = words.join("|");
    Regex::new(&format!(r"(?i)\b(?:{})\b", pattern)).unwrap()
}

/// A route/path literal such as `/crossings/{id}` or
/// `/crossings/{id}/cancellation-reason`: a slash-prefixed segment followed
/// by at least one more segment or a `{param}` placeholder. Plain English
/// ("a scenic route") never has a second slash, so this doesn't need the
/// word "route" or "endpoint" to fire.
fn re_path_literal() -> Regex {
    Regex::new(r"(?i)\B/[a-z][a-z0-9_-]*(?:/(?:\{[a-z0-9_]+\}|[a-z0-9_-]+))+").unwrap()
}

/// An HTTP verb immediately followed by a path, e.g. `GET /crossings/{id}`.
fn re_http_verb_path() -> Regex {
    Regex::new(r"(?i)\b(?:GET|POST|PUT|PATCH|DELETE)\s+/[a-z0-9_/{}-]+").unwrap()
}

/// Run every ambiguity check over `text` (the raw source) plus the parser's
/// `parse` result. `glossary` holds domain terms that should not be flagged
/// as undefined.
pub fn detect(text: &str, parse: &ParseResult, glossary: &Glossary) -> Vec<Finding> {
    let mut findings = Vec::new();

    for part in &parse.missing {
        let kind = match part {
            MissingPart::AsA => Some(FindingKind::MissingActor),
            MissingPart::IWant => Some(FindingKind::MissingTrigger),
            MissingPart::SoThat => Some(FindingKind::MissingOutcome),
            MissingPart::AcceptanceCriteria => None,
        };
        if let Some(kind) = kind {
            findings.push(Finding {
                kind,
                span: Span::whole(text.len()),
            });
        }
    }
    if parse.is_missing(MissingPart::AcceptanceCriteria) {
        findings.push(Finding {
            kind: FindingKind::NoAcceptanceCriteria,
            span: Span::whole(text.len()),
        });
    }

    findings.extend(detect_vague_quantifiers(text));
    findings.extend(detect_unbounded_lists(text));
    findings.extend(detect_undefined_terms(text, glossary));
    findings.extend(detect_technical(text));

    findings
}

fn detect_vague_quantifiers(text: &str) -> Vec<Finding> {
    re_vague_terms()
        .find_iter(text)
        .map(|m| Finding {
            kind: FindingKind::VagueQuantifier {
                term: m.as_str().to_string(),
            },
            span: Span::new(m.start(), m.end()),
        })
        .collect()
}

fn detect_unbounded_lists(text: &str) -> Vec<Finding> {
    re_unbounded()
        .find_iter(text)
        .map(|m| Finding {
            kind: FindingKind::UnboundedList {
                phrase: m.as_str().to_string(),
            },
            span: Span::new(m.start(), m.end()),
        })
        .collect()
}

fn detect_undefined_terms(text: &str, glossary: &Glossary) -> Vec<Finding> {
    let mut findings = Vec::new();
    for run in re_capitalized_run().find_iter(text) {
        // A run opening a sentence/line/header is ordinary capitalisation,
        // not a domain-term signal — skip the whole run, even if it's a
        // multi-word phrase (e.g. a heading like "Standby Waitlist Auto").
        if precedes_content_start(text, run.start()) {
            continue;
        }

        let tokens: Vec<(usize, usize, &str)> = re_word_token()
            .find_iter(run.as_str())
            .map(|m| (run.start() + m.start(), run.start() + m.end(), m.as_str()))
            .collect();

        findings.extend(undefined_terms_in_tokens(text, &tokens, glossary));
    }
    findings
}

/// Recursively resolves a run of capitalised word tokens into findings:
/// first peel off any contiguous sub-phrase that matches a glossary entry
/// (longest match first, so "Berth Tier" in "Add Berth Tier" is suppressed
/// as one phrase rather than leaving stray words behind), then judge
/// whatever remains — a single word only if it looks coined (`is_camel_case`),
/// a multi-word remainder as one phrase unless every word in it is ordinary
/// English.
fn undefined_terms_in_tokens(
    text: &str,
    tokens: &[(usize, usize, &str)],
    glossary: &Glossary,
) -> Vec<Finding> {
    if tokens.is_empty() {
        return Vec::new();
    }

    for window_len in (1..=tokens.len()).rev() {
        for start in 0..=(tokens.len() - window_len) {
            let window = &tokens[start..start + window_len];
            let phrase = window.iter().map(|t| t.2).collect::<Vec<_>>().join(" ");
            if glossary.contains(&phrase) {
                let mut findings = undefined_terms_in_tokens(text, &tokens[..start], glossary);
                findings.extend(undefined_terms_in_tokens(
                    text,
                    &tokens[start + window_len..],
                    glossary,
                ));
                return findings;
            }
        }
    }

    if tokens.len() == 1 {
        let (start, end, word) = tokens[0];
        if is_camel_case(word) && !is_common_capitalized_word(word) {
            return vec![Finding {
                kind: FindingKind::UndefinedTerm {
                    term: word.to_string(),
                },
                span: Span::new(start, end),
            }];
        }
        return Vec::new();
    }

    if tokens.iter().all(|t| is_common_capitalized_word(t.2)) {
        return Vec::new();
    }

    let phrase_start = tokens.first().unwrap().0;
    let phrase_end = tokens.last().unwrap().1;
    vec![Finding {
        kind: FindingKind::UndefinedTerm {
            term: text[phrase_start..phrase_end].to_string(),
        },
        span: Span::new(phrase_start, phrase_end),
    }]
}

fn detect_technical(text: &str) -> Vec<Finding> {
    let lower = text.to_lowercase();
    let mut findings = Vec::new();
    for pattern in TECHNICAL_PATTERNS {
        for term in pattern.terms {
            if let Some(pos) = lower.find(term) {
                findings.push(Finding {
                    kind: FindingKind::Technical {
                        category: pattern.category,
                        mention: (*term).to_string(),
                    },
                    span: Span::new(pos, pos + term.len()),
                });
            }
        }
    }

    for family in TECHNICAL_WORD_FAMILIES {
        for m in re_technical_word_family(family.words).find_iter(text) {
            findings.push(Finding {
                kind: FindingKind::Technical {
                    category: family.category,
                    mention: m.as_str().to_lowercase(),
                },
                span: Span::new(m.start(), m.end()),
            });
        }
    }

    for m in re_path_literal().find_iter(text) {
        findings.push(Finding {
            kind: FindingKind::Technical {
                category: TechnicalCategory::ApiEndpoint,
                mention: m.as_str().to_string(),
            },
            span: Span::new(m.start(), m.end()),
        });
    }
    for m in re_http_verb_path().find_iter(text) {
        findings.push(Finding {
            kind: FindingKind::Technical {
                category: TechnicalCategory::ApiEndpoint,
                mention: m.as_str().to_string(),
            },
            span: Span::new(m.start(), m.end()),
        });
    }

    findings
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::po::parser::parse;

    fn keys(text: &str) -> HashSet<String> {
        let parsed = parse(text);
        detect(text, &parsed, &Glossary::empty())
            .into_iter()
            .map(|f| f.eval_key())
            .collect()
    }

    #[test]
    fn flags_no_acceptance_criteria_and_missing_outcome() {
        let text = "As a customer\nI want to export my invoices";
        let found = keys(text);
        assert!(found.contains("missing_outcome"));
        assert!(found.contains("no_acceptance_criteria"));
    }

    #[test]
    fn does_not_flag_missing_parts_when_all_present() {
        let text = "As a customer\nI want to export my invoices\nSo that I can file them\n\nGiven I have invoices\nWhen I export them\nThen I get a csv file";
        let found = keys(text);
        assert!(!found.contains("missing_actor"));
        assert!(!found.contains("missing_trigger"));
        assert!(!found.contains("missing_outcome"));
        assert!(!found.contains("no_acceptance_criteria"));
    }

    #[test]
    fn flags_vague_quantifiers() {
        let text = "As a customer\nI want the page to load fast\nSo that I am happy\n\nGiven I open the page\nWhen it loads\nThen it is fast";
        let found = keys(text);
        assert!(found.contains("vague_quantifier:fast"));
    }

    #[test]
    fn flags_unbounded_lists() {
        let text = "As a customer\nI want to export csv, json, xml, etc.\nSo that I can use any tool\n\nGiven data\nWhen I export\nThen I get a file";
        let found = keys(text);
        assert!(found.contains("unbounded_list:etc"));
    }

    #[test]
    fn flags_undefined_terms_not_in_glossary() {
        let text = "As a customer\nI want to pay with SprocketPay\nSo that checkout is faster\n\nGiven an order\nWhen I pay\nThen it succeeds";
        let found = keys(text);
        assert!(found.contains("undefined_term:sprocketpay"));
    }

    #[test]
    fn glossary_suppresses_a_known_term() {
        let text = "As a customer\nI want to pay with SprocketPay\nSo that checkout is faster\n\nGiven an order\nWhen I pay\nThen it succeeds";
        let parsed = parse(text);
        let glossary = Glossary::from_terms(["SprocketPay"]);
        let found: HashSet<String> = detect(text, &parsed, &glossary)
            .into_iter()
            .map(|f| f.eval_key())
            .collect();
        assert!(!found.contains("undefined_term:sprocketpay"));
    }

    #[test]
    fn flags_technical_items_by_category() {
        let text = "As a developer\nI want to add a database schema migration\nSo that orders have a new field\n\nGiven a migration\nWhen it runs\nThen the column exists";
        let found = keys(text);
        assert!(found.contains("technical:db_schema"));
    }

    #[test]
    fn does_not_flag_common_capitalized_words() {
        let text = "As a customer\nI want a clear receipt\nSo that I trust the total\n\nGiven an order\nWhen it completes\nThen I see a receipt";
        let found = keys(text);
        assert!(!found.iter().any(|k| k.starts_with("undefined_term")));
    }

    #[test]
    fn glossary_suppresses_a_multi_word_term_and_its_embedding() {
        let text = "As a passenger\nI want to reserve a Berth Tier cabin, and I want to \"Add Berth Tier\" from the menu\nSo that I travel in comfort\n\nGiven a crossing\nWhen I book it\nThen I get the cabin";
        let parsed = parse(text);
        let glossary = Glossary::from_terms(["Berth Tier"]);
        let found: HashSet<String> = detect(text, &parsed, &glossary)
            .into_iter()
            .map(|f| f.eval_key())
            .collect();
        // Neither the plain "Berth Tier" phrase nor its embedding inside
        // "Add Berth Tier" should leak a finding for the covered words, and
        // the leftover "Add" (a single, non-coined word) isn't flagged
        // either.
        assert!(!found.iter().any(|k| k.starts_with("undefined_term")));
    }

    #[test]
    fn flags_a_multi_word_term_without_a_glossary() {
        let text = "As a passenger\nI want to book a Berth Tier cabin during checkout\nSo that I travel in comfort\n\nGiven a crossing\nWhen I book it\nThen I get the cabin";
        let found = keys(text);
        assert!(found.contains("undefined_term:berth_tier"));
    }

    #[test]
    fn does_not_flag_a_sentence_or_title_initial_capitalized_word() {
        let text = "Title: Reserve a seat\n\nAs a passenger\nI want to reserve seat 14B\nSo that I sit by the window\n\nGiven a crossing\nWhen I book seat 14B\nThen it is held for me";
        let found = keys(text);
        assert!(!found.iter().any(|k| k.starts_with("undefined_term")));
    }

    #[test]
    fn flags_indirect_technical_phrasing() {
        let table = "As a manager\nI want to record cancellation reasons\nSo that I can report on them\n\nWe should store it in a new table.\n\nGiven a crossing\nWhen it is cancelled\nThen the reason is saved";
        assert!(keys(table).contains("technical:db_schema"));

        let route = "As a manager\nI want to read the reason back\nSo that support can see it\n\nHit the /crossings/{id}/cancellation-reason route to read it.\n\nGiven a crossing\nWhen it loads\nThen the reason shows";
        assert!(keys(route).contains("technical:api_endpoint"));

        let cache = "As a passenger\nI want the schedule to load fast\nSo that I don't wait\n\nWe can cache the schedule in memory for 5 minutes.\n\nGiven a schedule\nWhen it loads\nThen it is quick";
        assert!(keys(cache).contains("technical:caching"));
    }

    #[test]
    fn flags_broader_vague_quantifier_families() {
        let text = "As a passenger\nI want search to feel snappy instead of sluggish, with a handful of results in no time, not forever\nSo that I stay happy\n\nGiven a search\nWhen I search\nThen I see results";
        let found = keys(text);
        assert!(found.contains("vague_quantifier:snappy"));
        assert!(found.contains("vague_quantifier:sluggish"));
        assert!(found.contains("vague_quantifier:a_handful_of"));
        assert!(found.contains("vague_quantifier:in_no_time"));
        assert!(found.contains("vague_quantifier:forever"));
    }
}
