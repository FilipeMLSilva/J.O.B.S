//! Cheap, shared text preprocessing for the no-network lint (`network_lint`)
//! and the line-number math the package scan needs.
//!
//! Not a real tokenizer, and it doesn't need to be: the only two things being
//! guarded against are (1) a banned word sitting in a comment or a doc-string
//! and (2) a banned word sitting in a string literal — which matters a great
//! deal here, because this crate's own banned-symbol lists are Rust string
//! literals containing the words "reqwest", "hyper" and friends. If the
//! identifier scan ran over raw source text, jobs-lint would fail its own
//! build the moment it lists what it bans.
//!
//! `strip_comments` keeps string contents intact (import specifiers live
//! inside strings, and we still want to read those). `strip_comments_and_strings`
//! additionally blanks string/template bodies, for the identifier scan.
//! Both preserve every newline so line numbers computed on the result still
//! match the original file.

/// Blank out `//...` line comments and `/* ... */` block comments (shared C-
/// style syntax between TypeScript and Rust), leaving string and template
/// literal contents untouched. Newlines are preserved so line numbers stay
/// correct.
pub(crate) fn strip_comments(source: &str) -> String {
    let chars: Vec<char> = source.chars().collect();
    let mut out = String::with_capacity(source.len());
    let mut i = 0;
    let mut in_string: Option<char> = None;

    while i < chars.len() {
        let c = chars[i];

        if let Some(delim) = in_string {
            out.push(c);
            if c == '\\' && i + 1 < chars.len() {
                out.push(chars[i + 1]);
                i += 2;
                continue;
            }
            if c == delim {
                in_string = None;
            }
            i += 1;
            continue;
        }

        if c == '/' && chars.get(i + 1) == Some(&'/') {
            i += 2;
            while i < chars.len() && chars[i] != '\n' {
                out.push(' ');
                i += 1;
            }
            continue;
        }

        if c == '/' && chars.get(i + 1) == Some(&'*') {
            i += 2;
            while i < chars.len() && !(chars[i] == '*' && chars.get(i + 1) == Some(&'/')) {
                out.push(if chars[i] == '\n' { '\n' } else { ' ' });
                i += 1;
            }
            i = (i + 2).min(chars.len());
            out.push_str("  ");
            continue;
        }

        if c == '/' && regex_allowed_after(&out) {
            if let Some(end) = regex_literal_end(&chars, i) {
                out.push('/');
                for _ in i + 1..end {
                    out.push(' ');
                }
                out.push('/');
                i = end + 1;
                continue;
            }
        }

        if c == '"' || c == '\'' || c == '`' {
            in_string = Some(c);
            out.push(c);
            i += 1;
            continue;
        }

        out.push(c);
        i += 1;
    }

    out
}

/// Keywords after which a `/` starts a regular expression rather than dividing.
const REGEX_KEYWORDS: &[&str] = &[
    "return",
    "typeof",
    "instanceof",
    "in",
    "of",
    "new",
    "delete",
    "void",
    "throw",
    "case",
    "do",
    "else",
    "yield",
    "await",
];

/// Does a `/` that follows `before` (the already-emitted text) begin a JS/TS
/// regex literal? The usual disambiguation: it does unless the previous
/// significant token is a value (identifier, number, `)`, `]`, `}` or a string).
fn regex_allowed_after(before: &str) -> bool {
    let trimmed = before.trim_end();
    let Some(last) = trimmed.chars().next_back() else {
        return true;
    };
    if is_word_char(last) || last == '$' {
        let word: String = trimmed
            .chars()
            .rev()
            .take_while(|&c| is_word_char(c) || c == '$')
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        return REGEX_KEYWORDS.contains(&word.as_str());
    }
    !matches!(last, ')' | ']' | '}' | '"' | '\'' | '`')
}

/// If the `/` at `start` opens a regex literal on this line, the index of its
/// closing `/`. A backslash escapes the next character; a `/` inside a `[...]`
/// class does not close it. A regex cannot span lines, so no closer by end of
/// line means it was not a regex after all.
fn regex_literal_end(chars: &[char], start: usize) -> Option<usize> {
    let mut i = start + 1;
    let mut in_class = false;
    while i < chars.len() {
        match chars[i] {
            '\n' => return None,
            '\\' => i += 1,
            '[' => in_class = true,
            ']' => in_class = false,
            '/' if !in_class => return if i > start + 1 { Some(i) } else { None },
            _ => {}
        }
        i += 1;
    }
    None
}

/// Blank out string and template literal contents (keeping the delimiters,
/// so nesting stays balanced-looking), preserving newlines. Meant to run on
/// the output of `strip_comments`.
pub(crate) fn strip_strings(source: &str) -> String {
    let chars: Vec<char> = source.chars().collect();
    let mut out = String::with_capacity(source.len());
    let mut i = 0;
    let mut in_string: Option<char> = None;

    while i < chars.len() {
        let c = chars[i];

        if let Some(delim) = in_string {
            if c == delim {
                in_string = None;
                out.push(c);
                i += 1;
                continue;
            }
            if c == '\\' && i + 1 < chars.len() {
                out.push(' ');
                out.push(' ');
                i += 2;
                continue;
            }
            out.push(if c == '\n' { '\n' } else { ' ' });
            i += 1;
            continue;
        }

        if c == '"' || c == '\'' || c == '`' {
            in_string = Some(c);
            out.push(c);
            i += 1;
            continue;
        }

        out.push(c);
        i += 1;
    }

    out
}

/// Comments and string/template contents both blanked out. What the
/// identifier scan runs on.
pub(crate) fn strip_comments_and_strings(source: &str) -> String {
    strip_strings(&strip_comments(source))
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// Every byte offset in `haystack` where `needle` occurs without an
/// identifier character glued to either side — a crude word boundary, good
/// enough for the fixed identifiers this lint looks for (`fetch`, `reqwest`,
/// `std::net`, ...).
pub(crate) fn find_word_boundary_matches(haystack: &str, needle: &str) -> Vec<usize> {
    let mut matches = Vec::new();
    if needle.is_empty() {
        return matches;
    }
    let mut start = 0;
    while let Some(pos) = haystack[start..].find(needle) {
        let abs = start + pos;
        let before_ok = haystack[..abs]
            .chars()
            .next_back()
            .is_none_or(|c| !is_word_char(c));
        let after_idx = abs + needle.len();
        let after_ok = haystack[after_idx..]
            .chars()
            .next()
            .is_none_or(|c| !is_word_char(c));
        if before_ok && after_ok {
            matches.push(abs);
        }
        start = abs + needle.len().max(1);
    }
    matches
}

/// 1-based line number of the given byte offset into `source`.
pub(crate) fn line_of(source: &str, byte_offset: usize) -> usize {
    1 + source
        .as_bytes()
        .iter()
        .take(byte_offset.min(source.len()))
        .filter(|&&b| b == b'\n')
        .count()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_line_comment_but_keeps_strings() {
        let src = "let x = 1; // fetch is banned\nlet s = \"// not a comment\";";
        let cleaned = strip_comments(src);
        assert!(!cleaned.contains("fetch"));
        assert!(cleaned.contains("// not a comment"));
        assert_eq!(cleaned.matches('\n').count(), src.matches('\n').count());
    }

    #[test]
    fn strips_block_comment_across_lines() {
        let src = "let x = 1;\n/* reqwest\n   hyper */\nlet y = 2;";
        let cleaned = strip_comments(src);
        assert!(!cleaned.contains("reqwest"));
        assert!(!cleaned.contains("hyper"));
        assert_eq!(cleaned.matches('\n').count(), src.matches('\n').count());
    }

    #[test]
    fn strip_comments_and_strings_blanks_string_literal_contents() {
        let src = "const BANNED: &[&str] = &[\"reqwest\", \"hyper\"]; // list";
        let cleaned = strip_comments_and_strings(src);
        assert!(!cleaned.contains("reqwest"));
        assert!(!cleaned.contains("hyper"));
    }

    #[test]
    fn find_word_boundary_matches_avoids_substrings() {
        let hits = find_word_boundary_matches("hyperlink to hyper::Client", "hyper");
        assert_eq!(hits.len(), 1);
    }

    #[test]
    fn line_of_counts_newlines() {
        let src = "a\nb\nc";
        assert_eq!(line_of(src, 0), 1);
        assert_eq!(line_of(src, 2), 2);
        assert_eq!(line_of(src, 4), 3);
    }

    // ---- JS/TS regex literals (the setupInspect.ts `(fetch)` false positive) ----

    use crate::network_lint::scan_ts_source;
    use std::path::Path;

    fn fetch_lines(src: &str) -> Vec<usize> {
        scan_ts_source(Path::new("x.ts"), src)
            .into_iter()
            .filter(|v| v.detail.contains("'fetch'"))
            .map(|v| v.line)
            .collect()
    }

    #[test]
    fn a_plain_fetch_call_is_still_caught() {
        assert_eq!(fetch_lines("const r = fetch(url);"), vec![1]);
    }

    #[test]
    fn fetch_inside_a_regex_literal_is_not_flagged() {
        assert!(fetch_lines(r"const m = /\(fetch\)/.test(line);").is_empty());
        assert!(fetch_lines(r"const m = line.match(/origin\s+(\S+)\s+\(fetch\)/);").is_empty());
        assert!(fetch_lines(r"return /\(fetch\)/;").is_empty());
        assert!(fetch_lines("/(fetch)/g.test(x);").is_empty());
    }

    #[test]
    fn fetch_right_after_a_regex_on_the_same_line_is_caught() {
        assert_eq!(
            fetch_lines(r"const m = /\(fetch\)/.test(s); fetch(u);"),
            vec![1]
        );
    }

    #[test]
    fn fetch_after_a_division_is_caught() {
        assert_eq!(fetch_lines("const h = a / b; fetch(u);"), vec![1]);
        assert_eq!(fetch_lines("const h = (a + b) / 2; fetch(u);"), vec![1]);
        assert_eq!(fetch_lines("const h = a / b / c; fetch(u);"), vec![1]);
        assert_eq!(fetch_lines("const h = xs[0] / 2; fetch(u);"), vec![1]);
    }

    #[test]
    fn a_division_does_not_swallow_the_rest_of_the_line() {
        // `a / b ... c / d` must not read as a regex `/ b ... c /`.
        assert_eq!(fetch_lines("const h = a / fetch(b) / c;"), vec![1]);
        assert_eq!(fetch_lines("x = n / 2 + fetch(u) / 3;"), vec![1]);
    }

    #[test]
    fn a_slash_in_a_regex_class_does_not_end_it() {
        assert!(fetch_lines(r"const m = /[/]\(fetch\)/;").is_empty());
        assert_eq!(fetch_lines(r"const m = /[/]x/; fetch(u);"), vec![1]);
    }

    #[test]
    fn an_escaped_slash_does_not_end_a_regex() {
        assert!(fetch_lines(r"const m = /a\/\(fetch\)/;").is_empty());
        assert_eq!(fetch_lines(r"const m = /a\/b/; fetch(u);"), vec![1]);
    }

    #[test]
    fn comments_still_work_next_to_regexes_and_divisions() {
        assert!(fetch_lines("const a = b / c; // fetch(x)").is_empty());
        assert!(fetch_lines("const m = /x/; /* fetch(x) */").is_empty());
        assert_eq!(fetch_lines("const m = /x/; // c\nfetch(u);"), vec![2]);
    }

    #[test]
    fn a_regex_holding_a_quote_does_not_open_a_string() {
        assert_eq!(fetch_lines("const m = /\"/;\nfetch(u);"), vec![2]);
        assert_eq!(fetch_lines("const m = /'/;\nfetch(u);"), vec![2]);
    }

    #[test]
    fn regex_blanking_keeps_the_line_count() {
        let src = "a = /x/;\nb = 1;\nc = /y/;";
        assert_eq!(strip_comments(src).matches('\n').count(), 2);
    }
}
