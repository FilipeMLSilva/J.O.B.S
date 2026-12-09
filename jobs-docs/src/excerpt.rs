//! how much of a file the docs writer is shown, and what it is told when that is not all of it.
//!
//! A file that fits its allowance is sent whole. A file that does not is cut at a line boundary, and the cut is
//! never silent: the text sent ends with a note ("the file continues: N of M characters shown; an outline of the
//! rest follows") and an OUTLINE of the omitted part (its declarations, with their line numbers), all within the
//! allowance. the outline is the file's structure ([`crate::structure`]: every declaration of every known
//! language, with what each type extends, implements or mixes in); a file no language rule reads falls back to the
//! generic line patterns. No parser, no model.

/// The most one file (or one document) may carry when the docs writer works on ONE file: the docs step's
/// `docs/generate` with a single file, and `docs-update`'s source and document. Always bounded by the person's
/// context cap (`jobs.context.maxChars`) too.
pub const LARGE_SOURCE_CHARS: usize = 120_000;

/// At most this share (1/n) of a cut file's allowance goes to the outline of the rest.
const OUTLINE_SHARE: usize = 5;
const OUTLINE_MAX_CHARS: usize = 12_000;
const OUTLINE_LINE_MAX_CHARS: usize = 160;
/// Room kept for the note and the closing marker.
const NOTE_RESERVE: usize = 240;

/// What is sent of one file: `text` (whole, or cut with its note and outline), and how much of the file it shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Excerpt {
    pub text: String,
    pub shown_chars: usize,
    pub total_chars: usize,
}

impl Excerpt {
    pub fn is_cut(&self) -> bool {
        self.shown_chars < self.total_chars
    }
}

#[derive(Clone, Copy)]
enum Kind<'a> {
    Code,
    Document,
    Structured(&'a crate::structure::Structure),
}

/// A source file within `limit` characters: whole, or cut with the note and an outline of its declarations.
pub fn excerpt_code(text: &str, limit: usize) -> Excerpt {
    excerpt(text, limit, Kind::Code)
}

/// A source file within `limit` characters, its outline taken from `structure` (read from the whole file) when it has one.
pub fn excerpt_code_with(
    text: &str,
    limit: usize,
    structure: &crate::structure::Structure,
) -> Excerpt {
    if structure.is_empty() {
        return excerpt_code(text, limit);
    }
    excerpt(text, limit, Kind::Structured(structure))
}

/// A markdown document within `limit` characters: whole, or cut with the note and an outline of its headings.
pub fn excerpt_document(text: &str, limit: usize) -> Excerpt {
    excerpt(text, limit, Kind::Document)
}

/// `1234567` -> `1,234,567`.
pub fn group(n: usize) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// Shares `total` characters among items of the given lengths, none above `per_item_max`: the shorter items get
/// all they need and what they leave goes to the longer ones (so one long file among short ones is cut least).
pub fn share(lengths: &[usize], total: usize, per_item_max: usize) -> Vec<usize> {
    let mut order: Vec<usize> = (0..lengths.len()).collect();
    order.sort_by_key(|&i| lengths[i]);
    let mut out = vec![0; lengths.len()];
    let mut remaining = total;
    for (k, &i) in order.iter().enumerate() {
        let fair = remaining / (order.len() - k);
        let give = lengths[i].min(fair).min(per_item_max);
        out[i] = give;
        remaining -= give;
    }
    out
}

fn byte_at(text: &str, chars: usize) -> usize {
    text.char_indices()
        .nth(chars)
        .map_or(text.len(), |(b, _)| b)
}

/// The head of `text` within `budget` characters, ending at a line break when one is in its second half.
fn head(text: &str, budget: usize) -> &str {
    let end = byte_at(text, budget);
    let cut = &text[..end];
    match cut.rfind('\n') {
        Some(nl) if cut[..nl].chars().count() >= budget / 2 => &text[..=nl],
        _ => cut,
    }
}

const MODIFIERS: &[&str] = &[
    "export",
    "default",
    "declare",
    "abstract",
    "async",
    "pub",
    "pub(crate)",
    "pub(super)",
    "unsafe",
    "const",
    "extern",
    "public",
    "private",
    "protected",
    "internal",
    "static",
    "final",
    "open",
    "override",
    "sealed",
    "data",
    "inline",
    "suspend",
    "fileprivate",
    "mutating",
    "readonly",
    "virtual",
    "partial",
    "annotation",
    "value",
    "companion",
    "case",
    "local",
    "mutable",
];
const ACCESS: &[&str] = &[
    "export",
    "pub",
    "pub(crate)",
    "pub(super)",
    "public",
    "protected",
    "internal",
];
const KEYWORDS: &[&str] = &[
    "function",
    "function*",
    "class",
    "interface",
    "type",
    "enum",
    "def",
    "fn",
    "struct",
    "impl",
    "trait",
    "func",
    "fun",
    "object",
    "protocol",
    "extension",
    "mod",
    "record",
    "namespace",
    "module",
    // The declaring words of the other languages J.O.B.S knows.
    "mixin",
    "actor",
    "typealias",
    "typedef",
    "contract",
    "library",
    "sub",
    "proc",
    "method",
    "defmodule",
    "defprotocol",
    "defimpl",
    "defp",
    "defn",
    "newtype",
    "instance",
    "package",
    "union",
    "concept",
    "resource",
    "variable",
    "output",
];

/// One line of a code outline, or `None`: a declaration line by its leading words (an access modifier then
/// anything, or a declaring keyword after any modifiers), not deeper than two levels of indentation.
fn is_declaration(line: &str) -> bool {
    let indent: usize = line
        .chars()
        .take_while(|c| c.is_whitespace())
        .map(|c| if c == '\t' { 4 } else { 1 })
        .sum();
    let t = line.trim();
    if indent > 8 || t.is_empty() {
        return false;
    }
    if ["//", "/*", "*", "#", "--", "@"]
        .iter()
        .any(|p| t.starts_with(p))
    {
        return false;
    }
    let mut words = t.split_whitespace().peekable();
    let mut access = false;
    while let Some(w) = words.peek() {
        if MODIFIERS.contains(w) {
            access |= ACCESS.contains(w);
            words.next();
        } else {
            break;
        }
    }
    let Some(first) = words.next() else {
        return false;
    };
    let word = first.split(['(', '<', '{', ':']).next().unwrap_or(first);
    if KEYWORDS.contains(&word) {
        return true;
    }
    // `export const x = ..`, `pub use ..`, Java/Kotlin members (`public int total(..)`), Go's `var`/`const` blocks.
    access && !t.ends_with(',')
}

fn is_heading(line: &str) -> bool {
    let t = line.trim_start();
    let hashes = t.chars().take_while(|c| *c == '#').count();
    (1..=6).contains(&hashes) && t[hashes..].starts_with(' ')
}

/// The outline of `rest` (starting at line `first_line`, 1-based), within `budget` characters.
fn outline(rest: &str, first_line: usize, budget: usize, kind: Kind) -> String {
    let mut out = String::new();
    let mut more = 0;
    let entries: Vec<String> = match kind {
        // The structure's declarations in the part not shown, each with its relations.
        Kind::Structured(s) => s
            .decls
            .iter()
            .filter(|d| d.line >= first_line && d.line < first_line + rest.lines().count().max(1))
            .map(|d| {
                format!(
                    "{}\n",
                    crate::structure::decl_line(d).replacen(' ', ": ", 1)
                )
            })
            .collect(),
        _ => rest
            .lines()
            .enumerate()
            .filter(|(_, line)| match kind {
                Kind::Document => is_heading(line),
                _ => is_declaration(line),
            })
            .map(|(i, line)| {
                let mut sig: String = line.trim().chars().take(OUTLINE_LINE_MAX_CHARS).collect();
                if line.trim().chars().count() > OUTLINE_LINE_MAX_CHARS {
                    sig.push_str(" ...");
                }
                format!("L{}: {}\n", first_line + i, sig)
            })
            .collect(),
    };
    for entry in entries {
        if more > 0 || out.chars().count() + entry.chars().count() > budget {
            more += 1;
            continue;
        }
        out.push_str(&entry);
    }
    if more > 0 {
        out.push_str(&format!("... and {more} more\n"));
    }
    out
}

fn excerpt(text: &str, limit: usize, kind: Kind) -> Excerpt {
    let total = text.chars().count();
    if total <= limit {
        return Excerpt {
            text: text.to_string(),
            shown_chars: total,
            total_chars: total,
        };
    }
    let what = match kind {
        Kind::Code | Kind::Structured(_) => ("file", "declarations"),
        Kind::Document => ("document", "headings"),
    };
    let outline_budget = (limit / OUTLINE_SHARE).min(OUTLINE_MAX_CHARS);
    let build = |head_budget: usize| -> (String, usize) {
        let shown = head(text, head_budget);
        let shown_chars = shown.chars().count();
        let first_line = shown.matches('\n').count() + 1;
        let rest = &text[shown.len()..];
        let mut listed = outline(rest, first_line, outline_budget, kind);
        if listed.is_empty() {
            listed = format!("(no {} found in the rest)\n", what.1);
        }
        let mut out = shown.to_string();
        if !out.ends_with('\n') {
            out.push('\n');
        }
        out.push_str(&format!(
            "[J.O.B.S: the {} continues: {} of {} characters shown; an outline of the rest follows ({}, by line number)]\n{}[J.O.B.S: end of the outline; the rest of the {} was not shown]\n",
            what.0,
            group(shown_chars),
            group(total),
            what.1,
            listed,
            what.0
        ));
        (out, shown_chars)
    };
    let first_budget = limit.saturating_sub(outline_budget + NOTE_RESERVE);
    let (mut out, mut shown_chars) = build(first_budget);
    // The outline is usually shorter than its share: give the head what it left, and keep the whole within `limit`.
    let used = out.chars().count();
    if used < limit {
        let wider = first_budget + (limit - used);
        let (o, s) = build(wider);
        if o.chars().count() <= limit {
            (out, shown_chars) = (o, s);
        }
    }
    Excerpt {
        text: out,
        shown_chars,
        total_chars: total,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_within_its_allowance_is_sent_whole() {
        let e = excerpt_code("export const a = 1;\n", 100);
        assert_eq!(e.text, "export const a = 1;\n");
        assert!(!e.is_cut());
    }

    #[test]
    fn a_cut_file_says_so_and_outlines_the_rest_within_the_limit() {
        let mut text = String::from("export function head() {}\n");
        text.push_str(&"// filler line of the head part\n".repeat(200));
        for (i, decl) in [
            "export function priceOf(cart: Cart): number {",
            "class Basket {",
            "  def total(self, items):",
            "pub fn discount(rate: f64) -> f64 {",
            "impl Basket {",
            "func (b *Basket) Add(item Item) error {",
            "public int count(List<Item> items) {",
            "    fun refresh(): Unit {",
            "struct Line {",
            "interface Totals {",
            "type Id = string;",
        ]
        .iter()
        .enumerate()
        {
            text.push_str(decl);
            text.push('\n');
            text.push_str(&format!("    let local{i} = {i};\n"));
            text.push_str(&"    body();\n".repeat(30));
        }
        let limit = 4_000;
        let e = excerpt_code(&text, limit);
        assert!(e.is_cut());
        assert!(
            e.text.chars().count() <= limit,
            "{} > {limit}",
            e.text.chars().count()
        );
        assert_eq!(e.total_chars, text.chars().count());
        assert!(e.text.contains(&format!(
            "the file continues: {} of {} characters shown; an outline of the rest follows",
            group(e.shown_chars),
            group(e.total_chars)
        )));
        for decl in [
            "export function priceOf(cart: Cart): number {",
            "class Basket {",
            "def total(self, items):",
            "pub fn discount(rate: f64) -> f64 {",
            "impl Basket {",
            "func (b *Basket) Add(item Item) error {",
            "public int count(List<Item> items) {",
            "fun refresh(): Unit {",
            "struct Line {",
            "interface Totals {",
            "type Id = string;",
        ] {
            assert!(e.text.contains(decl), "outline misses {decl}");
        }
        assert!(!e.text.contains("let local0"), "bodies are not outlined");
        assert!(
            text.starts_with(&e.text[..e.text.find("[J.O.B.S").unwrap()]),
            "the head is the file's own start"
        );
    }

    #[test]
    fn a_cut_document_outlines_its_headings() {
        let text = format!(
            "# Title\n{}## Later section\nmore\n",
            "words words\n".repeat(500)
        );
        let e = excerpt_document(&text, 1_000);
        assert!(
            e.is_cut()
                && e.text.contains("the document continues")
                && e.text.contains("## Later section")
        );
    }

    #[test]
    fn sharing_gives_short_items_what_they_need_and_the_rest_to_long_ones() {
        assert_eq!(
            share(&[100, 50_000, 200], 10_000, 120_000),
            vec![100, 9_700, 200]
        );
        assert_eq!(
            share(&[50_000, 50_000], 60_000, 120_000),
            vec![30_000, 30_000]
        );
        assert_eq!(
            share(&[200_000], usize::MAX, LARGE_SOURCE_CHARS),
            vec![LARGE_SOURCE_CHARS]
        );
        assert_eq!(group(1_234_567), "1,234,567");
        assert_eq!(group(999), "999");
    }
}
