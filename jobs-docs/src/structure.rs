//!the STRUCTURE of a source file, read from the code without a model: its types, functions and modules, and what each type
//! extends, implements, mixes in, conforms to, embeds or is implemented for. One set of line rules per language family, chosen by
//! the shared knowledge ([`crate::knowledge`]); no parser, no network, the same text always gives the same structure.
//!
//! It goes three places: the docs writer's prompt (so the model states inheritance as the code has it, even for a file it saw only
//! in part), the outline of a cut file, and a "Structure" section of every generated document, refreshed after each update.

use crate::knowledge::language_of;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rel {
    /// `extends`, `: Base()`, `< Base`, `(Base)`, `is Base`, `<: Base`, `inherit`.
    Extends,
    /// `implements`, a Kotlin or C# interface, `impl Trait for`, `@behaviour`, `instance`.
    Implements,
    /// Dart `with`, Scala `with`, Ruby `include`, PHP `use Trait`, Elixir `use`.
    Mixes,
    /// Swift and Objective-C: a superclass or a protocol (the code does not say which).
    Inherits,
    /// Go: a type embedded in a struct or an interface.
    Embeds,
    /// Rust `impl Trait for Type`, Elixir `defimpl P, for: T`, Haskell `instance`: the type it is for.
    For,
    /// Dart `mixin M on T`, `extension E on T`; Kotlin and Swift extensions of a type.
    On,
}

impl Rel {
    pub fn word(self) -> &'static str {
        match self {
            Rel::Extends => "extends",
            Rel::Implements => "implements",
            Rel::Mixes => "mixes in",
            Rel::Inherits => "inherits from or conforms to",
            Rel::Embeds => "embeds",
            Rel::For => "for",
            Rel::On => "on",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decl {
    /// 1-based.
    pub line: usize,
    /// `class`, `interface`, `object`, `struct`, `trait`, `protocol`, `enum`, `record`, `mixin`, `module`, `function`, `type`, `impl` ...
    pub kind: String,
    pub name: String,
    pub relations: Vec<(Rel, String)>,
    /// A member of the type declared above (a method), not top level.
    pub member: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Structure {
    pub language: Option<String>,
    pub decls: Vec<Decl>,
}

impl Structure {
    pub fn types(&self) -> impl Iterator<Item = &Decl> {
        self.decls.iter().filter(|d| !is_callable(&d.kind))
    }
    pub fn is_empty(&self) -> bool {
        self.decls.is_empty()
    }
}

const MAX_DECLS: usize = 5_000;

fn is_callable(kind: &str) -> bool {
    matches!(kind, "function" | "method")
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Family {
    TsJs,
    Java,
    CSharp,
    Kotlin,
    Scala,
    Swift,
    Dart,
    Php,
    Python,
    Ruby,
    Rust,
    Go,
    Cpp,
    ObjC,
    Solidity,
    Elixir,
    Erlang,
    Haskell,
    Clojure,
    Ml,
    Lua,
    Perl,
    Shell,
    PowerShell,
    Zig,
    Nim,
    Julia,
    R,
    Terraform,
    Elm,
    VisualBasic,
}

fn family_of(language: &str) -> Option<Family> {
    Some(match language {
        "TypeScript" | "JavaScript" | "Vue" | "Svelte" | "Astro" => Family::TsJs,
        "Java" | "Groovy" => Family::Java,
        "C#" => Family::CSharp,
        "Kotlin" => Family::Kotlin,
        "Scala" => Family::Scala,
        "Swift" => Family::Swift,
        "Dart" => Family::Dart,
        "PHP" => Family::Php,
        "Python" => Family::Python,
        "Ruby" => Family::Ruby,
        "Rust" => Family::Rust,
        "Go" => Family::Go,
        "C" | "C++" => Family::Cpp,
        "Objective-C" => Family::ObjC,
        "Solidity" => Family::Solidity,
        "Elixir" => Family::Elixir,
        "Erlang" => Family::Erlang,
        "Haskell" => Family::Haskell,
        "Clojure" => Family::Clojure,
        "OCaml" | "F#" => Family::Ml,
        "Lua" => Family::Lua,
        "Perl" => Family::Perl,
        "Shell" => Family::Shell,
        "PowerShell" => Family::PowerShell,
        "Zig" => Family::Zig,
        "Nim" => Family::Nim,
        "Julia" => Family::Julia,
        "R" => Family::R,
        "Terraform" => Family::Terraform,
        "Elm" => Family::Elm,
        "Visual Basic" => Family::VisualBasic,
        _ => return None,
    })
}

// ------------------------------------------------------------------------------------------------ small text helpers

fn is_ident_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

/// A leading identifier (dots and `::` kept: `React.Component`, `std::fmt::Display`) and what follows it.
fn take_name(s: &str) -> Option<(String, &str)> {
    let s = s.trim_start();
    let mut end = 0;
    let b = s.as_bytes();
    while end < s.len() {
        let c = s[end..].chars().next().unwrap();
        if is_ident_char(c) {
            end += c.len_utf8();
        } else if (c == '.' || c == '\\')
            && end > 0
            && s[end + 1..].starts_with(|n: char| is_ident_char(n))
        {
            end += 1;
        } else if c == ':' && b.get(end + 1) == Some(&b':') && end > 0 {
            end += 2;
        } else {
            break;
        }
    }
    if end == 0 {
        return None;
    }
    Some((s[..end].to_string(), &s[end..]))
}

/// Skips one balanced group opening at the start (`<...>`, `(...)`, `[...]`, `{...}`); the rest otherwise unchanged.
fn skip_group(s: &str) -> &str {
    let s = s.trim_start();
    let Some(open) = s.chars().next() else {
        return s;
    };
    let close = match open {
        '<' => '>',
        '(' => ')',
        '[' => ']',
        '{' => '}',
        _ => return s,
    };
    let mut depth = 0i32;
    for (i, c) in s.char_indices() {
        if c == open {
            depth += 1;
        } else if c == close {
            depth -= 1;
            if depth == 0 {
                return &s[i + 1..];
            }
        }
    }
    ""
}

/// Splits at `sep` outside any bracket.
fn split_top(s: &str, sep: char) -> Vec<&str> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut start = 0;
    for (i, c) in s.char_indices() {
        match c {
            '<' | '(' | '[' | '{' => depth += 1,
            '>' | ')' | ']' | '}' => depth -= 1,
            _ if c == sep && depth == 0 => {
                out.push(&s[start..i]);
                start = i + c.len_utf8();
            }
            _ => {}
        }
    }
    out.push(&s[start..]);
    out
}

/// The type a relation names: `Base<T>(args)` -> `Base`, `public Foo` -> `Foo`, `*Bar` -> `Bar`.
fn type_of(s: &str) -> Option<String> {
    let mut t = s.trim();
    for w in [
        "public ",
        "private ",
        "protected ",
        "virtual ",
        "internal ",
        "open ",
        "final ",
        "abstract ",
        "readonly ",
        "type ",
    ] {
        if let Some(r) = t.strip_prefix(w) {
            t = r.trim_start();
        }
    }
    let t = t.trim_start_matches(['*', '&', '@', '~', '\'', '"', ':']);
    let (name, _) = take_name(t)?;
    let name = name.trim_end_matches('.').to_string();
    (!name.is_empty() && !matches!(name.as_str(), "where" | "do" | "is" | "then")).then_some(name)
}

/// The text up to the first of these stop words or characters, outside any bracket.
fn until_top<'a>(s: &'a str, stops: &[&str]) -> &'a str {
    let mut depth = 0i32;
    for (i, c) in s.char_indices() {
        match c {
            '<' | '(' | '[' => depth += 1,
            '>' | ')' | ']' => depth -= 1,
            _ => {}
        }
        if depth <= 0 {
            let rest = &s[i..];
            if stops.iter().any(|w| {
                rest.starts_with(w)
                    && (w.len() == 1
                        || !w.starts_with(char::is_alphabetic)
                        || i == 0
                        || !is_ident_char(s[..i].chars().last().unwrap_or(' ')))
                    && (!w.ends_with(char::is_alphabetic)
                        || !rest[w.len()..].starts_with(is_ident_char))
            }) {
                return &s[..i];
            }
        }
    }
    s
}

/// Drops the leading words that are modifiers.
fn strip_mods<'a>(mut s: &'a str, mods: &[&str]) -> &'a str {
    loop {
        let t = s.trim_start();
        let Some(word) = t.split(|c: char| c.is_whitespace()).next() else {
            return t;
        };
        if !word.is_empty() && mods.contains(&word) {
            s = &t[word.len()..];
        } else if t.starts_with('@')
            && !t.starts_with("@interface")
            && !t.starts_with("@protocol")
            && !t.starts_with("@implementation")
        {
            // Java, Kotlin and Dart annotations before a declaration on the same line.
            let after = skip_group(
                t.trim_start_matches('@')
                    .trim_start_matches(|c: char| is_ident_char(c) || c == '.'),
            );
            if after.len() == t.len() {
                return t;
            }
            s = after;
        } else {
            return t;
        }
    }
}

/// `keyword Name...` at the start: the keyword matched and what follows it.
fn keyword<'a>(s: &'a str, words: &[&'a str]) -> Option<(&'a str, &'a str)> {
    let t = s.trim_start();
    for w in words {
        if let Some(rest) = t.strip_prefix(w) {
            if rest.starts_with(|c: char| {
                c.is_whitespace() || c == '(' || c == '<' || c == '{' || c == '['
            }) || rest.is_empty()
            {
                return Some((w, rest));
            }
        }
    }
    None
}

fn names(list: &str, sep: char) -> Vec<String> {
    split_top(list, sep)
        .into_iter()
        .filter_map(type_of)
        .collect()
}

fn decl(line: usize, kind: &str, name: String, relations: Vec<(Rel, String)>) -> Decl {
    Decl {
        line,
        kind: kind.to_string(),
        name,
        relations,
        member: false,
    }
}

fn indent_of(line: &str) -> usize {
    line.chars()
        .take_while(|c| c.is_whitespace())
        .map(|c| if c == '\t' { 4 } else { 1 })
        .sum()
}

fn is_comment(t: &str) -> bool {
    [
        "//", "/*", "*", "#", "--", ";;", "%", "'", "{-", "(*", "<!--", "\"\"\"", "'''", "=begin",
        "=pod", "=head",
    ]
    .iter()
    .any(|p| t.starts_with(p))
}

// ------------------------------------------------------------------------------------------------ the families

const C_MODS: &[&str] = &[
    "export",
    "default",
    "declare",
    "abstract",
    "async",
    "public",
    "private",
    "protected",
    "internal",
    "static",
    "final",
    "sealed",
    "non-sealed",
    "strictfp",
    "readonly",
    "partial",
    "unsafe",
    "new",
    "virtual",
    "override",
    "extern",
    "ref",
    "open",
    "data",
    "inner",
    "value",
    "annotation",
    "enum",
    "companion",
    "expect",
    "actual",
    "inline",
    "suspend",
    "operator",
    "infix",
    "tailrec",
    "external",
    "lateinit",
    "const",
    "case",
    "implicit",
    "lazy",
    "fileprivate",
    "mutating",
    "nonmutating",
    "convenience",
    "required",
    "dynamic",
    "indirect",
    "nonisolated",
    "distributed",
    "base",
    "interface",
    "mixin",
    "synchronized",
    "transient",
    "volatile",
    "native",
    "file",
];

fn kinds_of(f: Family) -> &'static [&'static str] {
    match f {
        Family::TsJs => &[
            "class",
            "interface",
            "type",
            "enum",
            "namespace",
            "module",
            "function",
            "function*",
        ],
        Family::Java => &["class", "interface", "@interface", "enum", "record"],
        Family::CSharp => &[
            "class",
            "interface",
            "struct",
            "record",
            "enum",
            "namespace",
            "delegate",
        ],
        Family::Kotlin => &["class", "interface", "object", "typealias", "fun"],
        Family::Scala => &["class", "trait", "object", "enum", "type", "def", "given"],
        Family::Swift => &[
            "class",
            "struct",
            "enum",
            "protocol",
            "actor",
            "extension",
            "typealias",
            "func",
            "init",
        ],
        Family::Dart => &["class", "mixin", "extension", "enum", "typedef"],
        Family::Php => &["class", "interface", "trait", "enum", "function"],
        Family::Solidity => &[
            "contract",
            "interface",
            "library",
            "function",
            "event",
            "modifier",
            "struct",
            "enum",
            "error",
        ],
        Family::Cpp => &["class", "struct", "union", "enum", "namespace", "concept"],
        Family::PowerShell => &["class", "function", "enum", "filter"],
        Family::Zig => &["fn"],
        _ => &[],
    }
}

/// Drops the leading modifiers. A word that is a modifier AND a declaring keyword (`interface class`, `enum class`, `mixin class`,
/// `type` in `type class`) is dropped only when a declaring keyword or another modifier follows it, so `interface Foo` stays a declaration.
fn strip_kind_mods<'a>(s: &'a str, kinds: &[&str]) -> &'a str {
    let mut t = strip_mods(s, &[]);
    loop {
        let mut it = t.split_whitespace();
        let Some(w) = it.next() else { return t };
        let next = it.next().unwrap_or("");
        let next_word = next.split(['(', '<', '{']).next().unwrap_or("");
        let is_mod = C_MODS.contains(&w);
        if !is_mod
            || (kinds.contains(&w) && !kinds.contains(&next_word) && !C_MODS.contains(&next_word))
        {
            return t;
        }
        t = strip_mods(t[w.len()..].trim_start(), &[]);
    }
}

/// One line of TS/JS, Java/Groovy, C#, Kotlin, Scala, Swift, Dart, PHP, Solidity, C/C++, Objective-C, PowerShell, Zig.
fn c_like(f: Family, raw: &str, n: usize) -> Option<Decl> {
    let t = raw.trim();
    // Objective-C
    if f == Family::ObjC {
        if let Some((kw, rest)) = keyword(t, &["@interface", "@protocol", "@implementation"]) {
            let (name, rest) = take_name(rest)?;
            let kind = match kw {
                "@interface" => "class",
                "@protocol" => "protocol",
                _ => "implementation",
            };
            let mut rel = Vec::new();
            let rest = rest.trim_start();
            let rest = if let Some(r) = rest.strip_prefix(':') {
                if let Some(s) = type_of(r) {
                    rel.push((Rel::Extends, s));
                }
                r.trim_start()
                    .trim_start_matches(|c: char| is_ident_char(c))
                    .trim_start()
            } else {
                rest
            };
            if let Some(r) = rest.strip_prefix('<') {
                for p in names(r.split('>').next().unwrap_or(""), ',') {
                    rel.push((Rel::Implements, p));
                }
            }
            return Some(decl(n, kind, name, rel));
        }
        return None;
    }
    let rest = if f == Family::Zig {
        t.strip_prefix("pub ").unwrap_or(t)
    } else {
        t
    };
    let rest = strip_kind_mods(rest, kinds_of(f));
    let kinds: &[&str] = kinds_of(f);
    if let Some((kw, after)) = keyword(rest, kinds) {
        // `enum class` (C++/Kotlin) and `enum struct`.
        let after = keyword(after, &["class", "struct"]).map_or(after, |(_, a)| a);
        let after = if f == Family::Kotlin && kw == "fun" {
            // `fun <T> Type.name(`: the receiver goes, the name stays.
            let a = skip_group(after);
            let a = if a.len() == after.len() { after } else { a };
            let (full, rest) = take_name(a)?;
            let short = full.rsplit('.').next().unwrap_or(&full).to_string();
            let on: Vec<(Rel, String)> = full
                .rsplit_once('.')
                .map(|(r, _)| vec![(Rel::On, r.to_string())])
                .unwrap_or_default();
            let _ = rest;
            return Some(Decl {
                line: n,
                kind: "function".into(),
                name: short,
                relations: on,
                member: indent_of(raw) > 0,
            });
        } else {
            after
        };
        let (name, mut tail) = match take_name(after) {
            Some(_) if f == Family::PowerShell && matches!(kw, "function" | "filter") => {
                let a = after.trim_start();
                let end = a
                    .find(|c: char| !(is_ident_char(c) || c == '-' || c == ':'))
                    .unwrap_or(a.len());
                (a[..end].to_string(), &a[end..])
            }
            Some(x) => x,
            // `companion object {` and `object : Listener {` have no name of their own.
            None if f == Family::Kotlin && kw == "object" => ("(anonymous)".to_string(), after),
            None => return None,
        };
        if matches!(
            kw,
            "function" | "function*" | "fun" | "def" | "func" | "init" | "fn" | "filter"
        ) {
            return Some(Decl {
                line: n,
                kind: "function".into(),
                name,
                relations: Vec::new(),
                member: indent_of(raw) > 0,
            });
        }
        tail = skip_group(tail); // generics
        if matches!(
            f,
            Family::Kotlin | Family::Scala | Family::CSharp | Family::Dart | Family::PowerShell
        ) || kw == "record"
        {
            // A primary constructor: `class A(val x: Int) : B()`, `record R(int x) implements I`.
            let t2 = skip_group(tail);
            if t2.len() != tail.len() {
                tail = t2;
            }
        }
        let enum_class = matches!(f, Family::Cpp | Family::Kotlin)
            && kw == "class"
            && find_word(t.split(kw).next().unwrap_or(""), "enum").is_some();
        let kind = match kw {
            _ if enum_class => "enum",
            "@interface" => "annotation",
            "typealias" | "typedef" => "type",
            k => k,
        };
        return Some(decl(n, kind, name, relations(f, kind, tail)));
    }
    // A member function with an access modifier (Java, C#, TS class bodies): `public int total(`.
    if matches!(
        f,
        Family::Java | Family::CSharp | Family::TsJs | Family::Php | Family::Dart
    ) && indent_of(raw) > 0
        && t != rest
        && !t.ends_with(';')
    {
        let head = rest.split('(').next()?;
        if rest.contains('(') && !head.contains('=') && !head.contains(" new ") {
            let name = head
                .split_whitespace()
                .last()?
                .trim_start_matches(['*', '&']);
            if !name.is_empty()
                && name.chars().all(is_ident_char)
                && !matches!(name, "if" | "for" | "while" | "switch" | "catch" | "return")
            {
                return Some(Decl {
                    line: n,
                    kind: "method".into(),
                    name: name.to_string(),
                    relations: Vec::new(),
                    member: true,
                });
            }
        }
    }
    // TS/JS: `export const name = (` / `= async (` / `= function`; Zig: `pub const Name = struct {`.
    if matches!(f, Family::TsJs | Family::Zig) {
        if let Some((_, after)) = keyword(
            strip_mods(t, &["export", "declare", "default", "pub"]),
            &["const", "let", "var"],
        ) {
            let (name, tail) = take_name(after)?;
            let value = tail
                .trim_start()
                .trim_start_matches(|c: char| c != '=')
                .trim_start_matches('=')
                .trim_start();
            if f == Family::Zig {
                if let Some((k, _)) = keyword(
                    value,
                    &["struct", "enum", "union", "opaque", "extern", "packed"],
                ) {
                    return Some(decl(
                        n,
                        if k == "extern" || k == "packed" {
                            "struct"
                        } else {
                            k
                        },
                        name,
                        Vec::new(),
                    ));
                }
                return None;
            }
            if value.starts_with("class") {
                let rel = value
                    .find(" extends ")
                    .and_then(|i| type_of(&value[i + 9..]))
                    .map(|b| vec![(Rel::Extends, b)])
                    .unwrap_or_default();
                return Some(decl(n, "class", name, rel));
            }
            if t != rest || indent_of(raw) == 0 {
                let v = value.trim_start_matches("async").trim_start();
                if v.starts_with('(')
                    || v.starts_with("function")
                    || (v.contains("=>") && !v.starts_with('{') && !v.starts_with('['))
                {
                    return Some(decl(n, "function", name, Vec::new()));
                }
            }
        }
    }
    None
}

/// What a declaration's head says it extends, implements, mixes in or conforms to.
fn relations(f: Family, kind: &str, tail: &str) -> Vec<(Rel, String)> {
    let mut out = Vec::new();
    let tail = tail.trim_start();
    let body_stops: &[&str] = &["{", " where ", " permits ", "=>", " = "];
    match f {
        Family::TsJs | Family::Java | Family::Php => {
            if let Some(i) = find_word(tail, "extends") {
                let list = until_top(&tail[i + 7..], &["implements", "{", " permits "]);
                for b in names(list, ',') {
                    out.push((Rel::Extends, b));
                }
            }
            if let Some(i) = find_word(tail, "implements") {
                for b in names(until_top(&tail[i + 10..], &["{", " permits "]), ',') {
                    out.push((Rel::Implements, b));
                }
            }
            // PHP 8.1 backed enums `enum Suit: string implements HasLabel`.
        }
        Family::Dart => {
            if let Some(i) = find_word(tail, "extends") {
                for b in names(until_top(&tail[i + 7..], &["with", "implements", "{"]), ',') {
                    out.push((Rel::Extends, b));
                }
            }
            if let Some(i) = find_word(tail, "with") {
                for b in names(until_top(&tail[i + 4..], &["implements", "{"]), ',') {
                    out.push((Rel::Mixes, b));
                }
            }
            if let Some(i) = find_word(tail, "implements") {
                for b in names(until_top(&tail[i + 10..], &["{"]), ',') {
                    out.push((Rel::Implements, b));
                }
            }
            if let Some(i) = find_word(tail, "on") {
                for b in names(until_top(&tail[i + 2..], &["implements", "{"]), ',') {
                    out.push((Rel::On, b));
                }
            }
        }
        Family::Scala => {
            if let Some(i) = find_word(tail, "extends") {
                let list = until_top(&tail[i + 7..], &["{", ":", " derives "]);
                let parts: Vec<&str> = list.split(" with ").collect();
                for (k, p) in parts.iter().enumerate() {
                    for b in names(p, ',') {
                        out.push((if k == 0 { Rel::Extends } else { Rel::Mixes }, b));
                    }
                }
            }
        }
        Family::Solidity => {
            if let Some(i) = find_word(tail, "is") {
                for b in names(until_top(&tail[i + 2..], &["{"]), ',') {
                    out.push((Rel::Extends, b));
                }
            }
        }
        Family::Kotlin | Family::CSharp | Family::Swift | Family::Cpp | Family::PowerShell => {
            let Some(list) = tail.strip_prefix(':') else {
                return out;
            };
            let list = until_top(list, body_stops);
            for (k, part) in split_top(list, ',').into_iter().enumerate() {
                let p = part.trim();
                let Some(b) = type_of(p) else { continue };
                let rel = match f {
                    // Kotlin: a supertype called with `()` is the superclass; one without is an interface.
                    Family::Kotlin => {
                        let after = p[p.find(b.as_str()).map_or(0, |i| i + b.len())..].trim_start();
                        let after = if after.starts_with('<') {
                            skip_group(after).trim_start()
                        } else {
                            after
                        };
                        if kind == "interface" || after.starts_with('(') {
                            Rel::Extends
                        } else {
                            Rel::Implements
                        }
                    }
                    // C#: by the `I` naming convention; the first base of a class may be its superclass.
                    Family::CSharp => {
                        if kind == "interface" {
                            Rel::Extends
                        } else if b.len() > 1
                            && b.starts_with('I')
                            && b[1..].starts_with(|c: char| c.is_ascii_uppercase())
                        {
                            Rel::Implements
                        } else if k == 0 && kind != "struct" {
                            Rel::Extends
                        } else {
                            Rel::Implements
                        }
                    }
                    Family::Swift => {
                        if kind == "protocol" {
                            Rel::Extends
                        } else if kind == "extension"
                            || kind == "struct"
                            || kind == "enum"
                            || kind == "actor"
                        {
                            Rel::Implements
                        } else {
                            Rel::Inherits
                        }
                    }
                    _ => Rel::Extends,
                };
                out.push((rel, b));
            }
        }
        _ => {}
    }
    out
}

fn find_word(s: &str, w: &str) -> Option<usize> {
    let mut from = 0;
    while let Some(i) = s[from..].find(w) {
        let at = from + i;
        let before = s[..at].chars().last().is_none_or(|c| !is_ident_char(c));
        let after = s[at + w.len()..]
            .chars()
            .next()
            .is_none_or(|c| !is_ident_char(c));
        if before && after {
            return Some(at);
        }
        from = at + w.len();
    }
    None
}

// ------------------------------------------------------------------------------------------------ the extractor

/// The structure of one source file, `None` language for a file no family reads.
pub fn extract(path: &str, text: &str) -> Structure {
    let Some(lang) = language_of(path) else {
        return Structure::default();
    };
    let Some(f) = family_of(&lang.name) else {
        return Structure {
            language: Some(lang.name.clone()),
            decls: Vec::new(),
        };
    };
    let mut decls: Vec<Decl> = Vec::new();
    // The type the lines below belong to (Ruby `include`, PHP `use`, Elixir `@behaviour`, VB `Inherits`, Go embedding ...).
    let mut current: Option<(usize, usize)> = None; // (index in decls, indentation)
    let mut go_block: Option<(usize, bool)> = None; // (index, is interface)
    let mut in_block_comment = false;
    for (i, raw) in text.lines().enumerate() {
        if decls.len() >= MAX_DECLS {
            break;
        }
        let n = i + 1;
        let t = raw.trim();
        if in_block_comment {
            if t.contains("*/") || t.contains("-}") || t.ends_with("\"\"\"") {
                in_block_comment = false;
            }
            continue;
        }
        if t.is_empty() {
            continue;
        }
        if (t.starts_with("/*") && !t.contains("*/")) || (t.starts_with("{-") && !t.contains("-}"))
        {
            in_block_comment = true;
            continue;
        }
        let ind = indent_of(raw);
        // Go: a struct or interface body, line by line.
        if let Some((idx, iface)) = go_block {
            if t.starts_with('}') {
                go_block = None;
                continue;
            }
            let one = t.trim_start_matches('*');
            if !one.contains(' ')
                && !one.contains('(')
                && one.chars().next().is_some_and(|c| c.is_alphabetic())
                && !is_comment(one)
            {
                decls[idx].relations.push((
                    if iface { Rel::Extends } else { Rel::Embeds },
                    one.trim_end_matches(';').to_string(),
                ));
            }
            continue;
        }
        // The type's closing line (`}`, `end`, `End Class`) at its own level ends it.
        if let Some((_, cind)) = current {
            let lower = t.to_ascii_lowercase();
            if ind <= cind
                && (t.starts_with('}')
                    || lower == "end"
                    || lower.starts_with("end ")
                    || t.starts_with("@end"))
            {
                current = None;
                continue;
            }
        }
        if is_comment(t)
            && !(f == Family::Elixir && t.starts_with("@"))
            && !(f == Family::Erlang && t.starts_with('-'))
        {
            continue;
        }
        if let Some(mut d) = line_decl(f, raw, t, n) {
            if f == Family::Go && (d.kind == "struct" || d.kind == "interface") && t.ends_with('{')
            {
                go_block = Some((decls.len(), d.kind == "interface"));
            }
            // Rust `impl Trait for Type`, Elixir `defimpl`, Haskell `instance`: the type's own entry learns it too.
            if d.kind == "impl" {
                if let (Some((Rel::Implements, tr)), Some((Rel::For, ty))) =
                    (d.relations.first().cloned(), d.relations.get(1).cloned())
                {
                    let container = |k: &str| matches!(k, "module" | "namespace" | "package");
                    let at = decls
                        .iter()
                        .rposition(|x| {
                            x.name == ty
                                && !is_callable(&x.kind)
                                && x.kind != "impl"
                                && !container(&x.kind)
                        })
                        .or_else(|| {
                            decls
                                .iter()
                                .rposition(|x| x.name == ty && container(&x.kind))
                        });
                    if let Some(owner) = at.map(|i| &mut decls[i]) {
                        owner.relations.push((Rel::Implements, tr));
                    }
                }
            }
            if !is_callable(&d.kind) && d.kind != "impl" {
                current = Some((decls.len(), ind));
            } else if let Some((_, cind)) = current {
                d.member = d.member || ind > cind;
            }
            decls.push(d);
            continue;
        }
        // Lines inside a type that add to what it is.
        if let Some((idx, cind)) = current {
            if ind > cind || matches!(f, Family::Perl | Family::Erlang | Family::VisualBasic) {
                if let Some((rel, names)) = member_relation(f, t) {
                    for name in names {
                        decls[idx].relations.push((rel, name));
                    }
                }
            }
        }
    }
    Structure {
        language: Some(lang.name.clone()),
        decls,
    }
}

/// A declaration on this line, for the families that are not C-like (or the C-like ones).
fn line_decl(f: Family, raw: &str, t: &str, n: usize) -> Option<Decl> {
    let top = indent_of(raw) == 0;
    match f {
        Family::TsJs
        | Family::Java
        | Family::CSharp
        | Family::Kotlin
        | Family::Scala
        | Family::Swift
        | Family::Dart
        | Family::Php
        | Family::Solidity
        | Family::Cpp
        | Family::ObjC
        | Family::PowerShell
        | Family::Zig => {
            // Swift `extension Type: Proto` is a relation on Type; Kotlin `class` with modifiers; C++ `template<...>` lines are skipped.
            if t.starts_with("template") || t.starts_with("#") {
                return None;
            }
            let mut d = c_like(f, raw, n)?;
            if f == Family::Swift && d.kind == "extension" {
                d.relations.insert(0, (Rel::On, d.name.clone()));
            }
            if f == Family::Cpp && t.ends_with(';') && !t.contains('{') && d.relations.is_empty() {
                return None; // a forward declaration
            }
            Some(d)
        }
        Family::Python => {
            let t2 = t.strip_prefix("async ").unwrap_or(t);
            if let Some((kw, rest)) = keyword(t2, &["class", "def"]) {
                let (name, tail) = take_name(rest)?;
                if kw == "def" {
                    return Some(Decl {
                        line: n,
                        kind: "function".into(),
                        name,
                        relations: Vec::new(),
                        member: !top,
                    });
                }
                let tail = tail.trim_start();
                let tail = if tail.starts_with('[') {
                    skip_group(tail)
                } else {
                    tail
                }; // Python 3.12 `class A[T](B)`
                let mut rel = Vec::new();
                if let Some(inner) = tail.trim_start().strip_prefix('(') {
                    let inner = inner.rsplit_once(')').map_or(inner, |(a, _)| a);
                    for p in split_top(inner, ',') {
                        if !p.contains('=') {
                            if let Some(b) = type_of(p) {
                                if b != "object" {
                                    rel.push((Rel::Extends, b));
                                }
                            }
                        }
                    }
                }
                return Some(decl(n, "class", name, rel));
            }
            None
        }
        Family::Ruby => {
            if let Some((kw, rest)) = keyword(t, &["class", "module", "def"]) {
                if kw == "def" {
                    let (name, _) = take_name(rest.trim_start().trim_start_matches("self."))?;
                    return Some(Decl {
                        line: n,
                        kind: "function".into(),
                        name,
                        relations: Vec::new(),
                        member: !top,
                    });
                }
                if rest.trim_start().starts_with("<<") {
                    return None; // `class << self`
                }
                let (name, tail) = take_name(rest)?;
                let rel = tail
                    .trim_start()
                    .strip_prefix('<')
                    .and_then(type_of)
                    .map(|b| vec![(Rel::Extends, b)])
                    .unwrap_or_default();
                return Some(decl(n, kw, name, rel));
            }
            None
        }
        Family::Rust => {
            let rest = strip_mods(
                t,
                &[
                    "pub",
                    "pub(crate)",
                    "pub(super)",
                    "pub(self)",
                    "unsafe",
                    "async",
                    "const",
                    "extern",
                    "default",
                ],
            );
            let rest = if rest.starts_with("pub(in") {
                skip_group(rest.trim_start_matches("pub"))
            } else {
                rest
            };
            if let Some((kw, after)) = keyword(
                rest,
                &[
                    "struct",
                    "enum",
                    "union",
                    "trait",
                    "type",
                    "mod",
                    "fn",
                    "impl",
                    "macro_rules!",
                ],
            ) {
                if kw == "impl" {
                    let after = skip_group(after);
                    let head = until_top(after, &["{", " where "]);
                    if let Some(i) = find_word(head, "for") {
                        let tr = type_of(head[..i].trim_start_matches('!'))?;
                        let ty = type_of(&head[i + 3..])?;
                        return Some(decl(
                            n,
                            "impl",
                            format!("{tr} for {ty}"),
                            vec![(Rel::Implements, tr), (Rel::For, ty)],
                        ));
                    }
                    return None; // an inherent `impl Type`: its functions follow
                }
                let (name, tail) = take_name(after)?;
                if kw == "fn" {
                    return Some(Decl {
                        line: n,
                        kind: "function".into(),
                        name,
                        relations: Vec::new(),
                        member: !top,
                    });
                }
                let mut rel = Vec::new();
                if kw == "trait" {
                    let tail = skip_group(tail).trim_start();
                    if let Some(list) = tail.strip_prefix(':') {
                        for b in names(until_top(list, &["{", " where "]), '+') {
                            rel.push((Rel::Extends, b));
                        }
                    }
                }
                return Some(decl(
                    n,
                    if kw == "macro_rules!" { "macro" } else { kw },
                    name,
                    rel,
                ));
            }
            None
        }
        Family::Go => {
            if let Some((_, after)) = keyword(t, &["func"]) {
                let after = after.trim_start();
                if let Some(inner) = after.strip_prefix('(') {
                    let recv = inner.split(')').next().unwrap_or("");
                    let ty = recv.split_whitespace().last().and_then(type_of);
                    let (name, _) = take_name(skip_group(after))?;
                    return Some(Decl {
                        line: n,
                        kind: "method".into(),
                        name,
                        relations: ty.map(|t| vec![(Rel::On, t)]).unwrap_or_default(),
                        member: true,
                    });
                }
                let (name, _) = take_name(after)?;
                return Some(decl(n, "function", name, Vec::new()));
            }
            if let Some((_, after)) = keyword(t, &["type"]) {
                let (name, tail) = take_name(after)?;
                let tail = skip_group(tail).trim_start();
                let kind = if tail.starts_with("struct") {
                    "struct"
                } else if tail.starts_with("interface") {
                    "interface"
                } else {
                    "type"
                };
                return Some(decl(n, kind, name, Vec::new()));
            }
            None
        }
        Family::Elixir => {
            if let Some((kw, rest)) = keyword(
                t,
                &[
                    "defmodule",
                    "defprotocol",
                    "defimpl",
                    "def",
                    "defp",
                    "defmacro",
                    "defmacrop",
                    "defguard",
                    "defdelegate",
                    "defstruct",
                    "defexception",
                ],
            ) {
                return match kw {
                    "defmodule" | "defprotocol" => Some(decl(
                        n,
                        if kw == "defmodule" {
                            "module"
                        } else {
                            "protocol"
                        },
                        take_name(rest)?.0,
                        Vec::new(),
                    )),
                    "defimpl" => {
                        let (p, tail) = take_name(rest)?;
                        let ty = tail.find("for:").and_then(|i| type_of(&tail[i + 4..]));
                        let mut rel = vec![(Rel::Implements, p.clone())];
                        if let Some(ty) = &ty {
                            rel.push((Rel::For, ty.clone()));
                        }
                        Some(decl(
                            n,
                            "impl",
                            format!("{p}{}", ty.map(|t| format!(" for {t}")).unwrap_or_default()),
                            rel,
                        ))
                    }
                    "defstruct" | "defexception" => {
                        Some(decl(n, "struct", kw.to_string(), Vec::new()))
                    }
                    _ => Some(Decl {
                        line: n,
                        kind: "function".into(),
                        name: take_name(rest)?.0,
                        relations: Vec::new(),
                        member: true,
                    }),
                };
            }
            None
        }
        Family::Erlang => {
            if let Some(m) = t.strip_prefix("-module(") {
                return Some(decl(
                    n,
                    "module",
                    m.split(')').next()?.trim().to_string(),
                    Vec::new(),
                ));
            }
            if top && t.ends_with("->") && t.starts_with(|c: char| c.is_ascii_lowercase()) {
                return Some(decl(n, "function", take_name(t)?.0, Vec::new()));
            }
            None
        }
        Family::Haskell => {
            if !top {
                return None;
            }
            if let Some((kw, rest)) = keyword(
                t,
                &["data", "newtype", "type", "class", "instance", "module"],
            ) {
                if kw == "class" || kw == "instance" {
                    let (ctx, head) = match rest.find("=>") {
                        Some(i) => (&rest[..i], &rest[i + 2..]),
                        None => ("", rest),
                    };
                    let head = until_top(head, &[" where"]);
                    let mut words = head.split_whitespace();
                    let cls = words.next()?.to_string();
                    let ctx_classes: Vec<String> = ctx
                        .trim()
                        .trim_matches(['(', ')'])
                        .split(',')
                        .filter_map(|c| c.split_whitespace().next().map(str::to_string))
                        .filter(|c| !c.is_empty())
                        .collect();
                    if kw == "class" {
                        return Some(decl(
                            n,
                            "class",
                            cls,
                            ctx_classes.into_iter().map(|c| (Rel::Extends, c)).collect(),
                        ));
                    }
                    let ty = words
                        .next()
                        .map(|w| w.trim_matches(['(', ')']).to_string())
                        .unwrap_or_default();
                    return Some(decl(
                        n,
                        "impl",
                        format!("{cls} for {ty}"),
                        vec![(Rel::Implements, cls), (Rel::For, ty)],
                    ));
                }
                let rest = if kw == "type" {
                    rest.trim_start().strip_prefix("family").unwrap_or(rest)
                } else {
                    rest
                };
                return Some(decl(
                    n,
                    if kw == "module" { "module" } else { "type" },
                    take_name(rest)?.0,
                    Vec::new(),
                ));
            }
            if let Some(i) = t.find(" :: ") {
                let name = t[..i].trim();
                if name.chars().all(|c| is_ident_char(c) || c == '\'')
                    && name.starts_with(|c: char| c.is_lowercase())
                {
                    return Some(decl(n, "function", name.to_string(), Vec::new()));
                }
            }
            None
        }
        Family::Clojure => {
            let t2 = t.strip_prefix('(')?;
            let (kw, rest) = keyword(
                t2,
                &[
                    "ns",
                    "defn",
                    "defn-",
                    "def",
                    "defmacro",
                    "defprotocol",
                    "defrecord",
                    "deftype",
                    "defmulti",
                    "defmethod",
                    "definterface",
                ],
            )?;
            // Clojure names hold `-`, `?`, `!`, `*`, `>`; metadata (`^:private`, `^String`) comes first.
            let mut rest = rest.trim_start();
            while rest.starts_with('^') {
                rest = rest
                    .split_once(char::is_whitespace)
                    .map_or("", |(_, r)| r)
                    .trim_start();
            }
            let end = rest
                .find(|c: char| c.is_whitespace() || "()[]{}\"".contains(c))
                .unwrap_or(rest.len());
            if end == 0 {
                return None;
            }
            let (name, tail) = (rest[..end].to_string(), &rest[end..]);
            let kind = match kw {
                "ns" => "module",
                "defprotocol" | "definterface" => "protocol",
                "defrecord" | "deftype" => "record",
                "def" => "value",
                _ => "function",
            };
            let mut rel = Vec::new();
            if kind == "record" {
                // `(defrecord R [a b] Proto (m [x]) Other ...)`: the bare capitalised names after the fields.
                let after = skip_group(tail);
                for w in after.split(|c: char| c.is_whitespace() || c == '(' || c == ')') {
                    if w.starts_with(|c: char| c.is_uppercase())
                        && w.chars().all(|c| is_ident_char(c) || c == '.')
                    {
                        rel.push((Rel::Implements, w.to_string()));
                    }
                }
            }
            Some(decl(n, kind, name, rel))
        }
        Family::Ml => {
            let t2 = strip_mods(
                t,
                &[
                    "rec", "inline", "private", "public", "internal", "abstract", "static",
                    "member", "override", "default", "and",
                ],
            );
            let (kw, rest) = keyword(
                t2,
                &["let", "type", "module", "class", "exception", "interface"],
            )?;
            if kw == "interface" {
                return None;
            }
            let rest = strip_mods(
                rest,
                &["rec", "inline", "private", "public", "internal", "virtual"],
            );
            let module_type = kw == "module" && keyword(rest, &["type"]).is_some();
            let rest = keyword(rest, &["type"])
                .filter(|_| module_type)
                .map_or(rest, |(_, r)| r);
            let rest = rest.trim_start().trim_start_matches('\'').trim_start();
            let (name, _) = take_name(rest)?;
            let kind = match kw {
                "module" if module_type => "module type",
                "let" => {
                    if t2.contains('(')
                        || rest
                            .split('=')
                            .next()
                            .is_some_and(|h| h.split_whitespace().count() > 1)
                    {
                        "function"
                    } else {
                        "value"
                    }
                }
                k => k,
            };
            Some(Decl {
                line: n,
                kind: kind.into(),
                name,
                relations: Vec::new(),
                member: !top && kind == "function",
            })
        }
        Family::Lua => {
            let t2 = t.strip_prefix("local ").unwrap_or(t);
            if let Some((_, rest)) = keyword(t2, &["function"]) {
                let (name, _) = take_name(rest)?;
                let name = name.replace(':', ".");
                return Some(decl(n, "function", name, Vec::new()));
            }
            None
        }
        Family::Perl => {
            if let Some((kw, rest)) = keyword(t, &["package", "sub", "class"]) {
                let (name, _) = take_name(rest)?;
                return Some(decl(
                    n,
                    if kw == "sub" { "function" } else { "package" },
                    name,
                    Vec::new(),
                ));
            }
            None
        }
        Family::Shell => {
            if let Some((_, rest)) = keyword(t, &["function"]) {
                return Some(decl(n, "function", take_name(rest)?.0, Vec::new()));
            }
            let (name, tail) = take_name(t)?;
            tail.trim_start()
                .starts_with("()")
                .then(|| decl(n, "function", name, Vec::new()))
        }
        Family::Nim => {
            let (kw, rest) = keyword(
                t,
                &[
                    "proc",
                    "func",
                    "method",
                    "iterator",
                    "template",
                    "macro",
                    "converter",
                ],
            )
            .or_else(|| {
                (indent_of(raw) > 0
                    && t.contains("= ")
                    && (t.contains("object") || t.contains("enum") || t.contains("concept")))
                .then_some(("type", t))
            })?;
            let (name, tail) = take_name(rest)?;
            if kw != "type" {
                return Some(decl(n, "function", name, Vec::new()));
            }
            let value = tail.split('=').nth(1).unwrap_or("");
            let rel = value
                .find(" of ")
                .and_then(|i| type_of(&value[i + 4..]))
                .map(|b| vec![(Rel::Extends, b)])
                .unwrap_or_default();
            let kind = if value.contains("enum") {
                "enum"
            } else if value.contains("concept") {
                "concept"
            } else {
                "object"
            };
            Some(decl(n, kind, name, rel))
        }
        Family::Julia => {
            let t2 = strip_mods(t, &["mutable", "abstract", "primitive", "Base."]);
            let (kw, rest) = keyword(t2, &["function", "struct", "type", "module", "macro"])?;
            let (name, tail) = take_name(rest)?;
            let rel = tail
                .find("<:")
                .and_then(|i| type_of(&tail[i + 2..]))
                .map(|b| vec![(Rel::Extends, b)])
                .unwrap_or_default();
            Some(decl(
                n,
                if kw == "type" { "abstract type" } else { kw },
                name,
                rel,
            ))
        }
        Family::R => {
            if let Some(i) = t.find("<- function").or_else(|| t.find("= function")) {
                let name = t[..i].trim().trim_matches('`');
                return name
                    .chars()
                    .all(|c| is_ident_char(c) || c == '.')
                    .then(|| decl(n, "function", name.to_string(), Vec::new()));
            }
            if let Some(rest) = t.strip_prefix("setClass(") {
                let name = rest
                    .trim_start()
                    .trim_start_matches(['"', '\''])
                    .split(['"', '\''])
                    .next()?
                    .to_string();
                let rel = rest
                    .find("contains")
                    .and_then(|i| rest[i..].split(['"', '\'']).nth(1))
                    .map(|b| vec![(Rel::Extends, b.to_string())])
                    .unwrap_or_default();
                return Some(decl(n, "class", name, rel));
            }
            if let Some(i) = t.find("R6Class(") {
                let name = t[..i].split("<-").next()?.trim().to_string();
                let rel = t
                    .find("inherit")
                    .and_then(|j| {
                        type_of(t[j + 7..].trim_start().trim_start_matches('=').trim_start())
                    })
                    .map(|b| vec![(Rel::Extends, b)])
                    .unwrap_or_default();
                return Some(decl(n, "class", name, rel));
            }
            None
        }
        Family::Terraform => {
            let (kw, rest) = keyword(
                t,
                &[
                    "resource", "data", "module", "variable", "output", "provider",
                ],
            )?;
            let parts: Vec<&str> = rest
                .split('"')
                .filter(|p| !p.trim().is_empty() && !p.contains('{'))
                .collect();
            let name = parts.iter().map(|p| p.trim()).collect::<Vec<_>>().join(".");
            (!name.is_empty()).then(|| decl(n, kw, name, Vec::new()))
        }
        Family::Elm => {
            if !top {
                return None;
            }
            if let Some((_, rest)) = keyword(t, &["type"]) {
                let rest = rest.trim_start().strip_prefix("alias").unwrap_or(rest);
                return Some(decl(n, "type", take_name(rest)?.0, Vec::new()));
            }
            if let Some(i) = t.find(" : ") {
                let name = &t[..i];
                if name.chars().all(is_ident_char) && name.starts_with(|c: char| c.is_lowercase()) {
                    return Some(decl(n, "function", name.to_string(), Vec::new()));
                }
            }
            None
        }
        Family::VisualBasic => {
            let lower = t.to_ascii_lowercase();
            let stripped = strip_mods(
                &lower,
                &[
                    "public",
                    "private",
                    "protected",
                    "friend",
                    "shared",
                    "overrides",
                    "overridable",
                    "mustinherit",
                    "notinheritable",
                    "partial",
                    "readonly",
                    "async",
                    "iterator",
                    "overloads",
                    "mustoverride",
                ],
            );
            let offset = lower.len() - stripped.len();
            let (kw, rest) = keyword(
                stripped,
                &[
                    "class",
                    "interface",
                    "structure",
                    "module",
                    "enum",
                    "sub",
                    "function",
                ],
            )?;
            let (name, _) = take_name(&t[offset + (stripped.len() - rest.len())..])?;
            let kind = match kw {
                "sub" | "function" => "function",
                "structure" => "struct",
                k => k,
            };
            Some(decl(n, kind, name, Vec::new()))
        }
    }
}

/// A line inside a type that adds a relation to it.
fn member_relation(f: Family, t: &str) -> Option<(Rel, Vec<String>)> {
    let list = |s: &str| names(s.trim_end_matches(';'), ',');
    match f {
        Family::Ruby => {
            let (kw, rest) = keyword(t, &["include", "extend", "prepend"])?;
            let _ = kw;
            Some((Rel::Mixes, list(rest)))
        }
        Family::Php => {
            keyword(t, &["use"]).map(|(_, r)| (Rel::Mixes, list(r.split('{').next().unwrap_or(r))))
        }
        Family::Elixir => {
            if let Some(r) = t
                .strip_prefix("@behaviour")
                .or_else(|| t.strip_prefix("@behavior"))
            {
                return Some((Rel::Implements, list(r)));
            }
            keyword(t, &["use"]).map(|(_, r)| (Rel::Mixes, list(r.split(',').next().unwrap_or(r))))
        }
        Family::Erlang => t
            .strip_prefix("-behaviour(")
            .or_else(|| t.strip_prefix("-behavior("))
            .map(|r| {
                (
                    Rel::Implements,
                    vec![r.split(')').next().unwrap_or("").trim().to_string()],
                )
            }),
        Family::Perl => {
            if let Some(r) = t
                .strip_prefix("use parent")
                .or_else(|| t.strip_prefix("use base"))
            {
                let r = r
                    .replace("-norequire,", "")
                    .replace("qw(", "")
                    .replace([')', ';', '\'', '"'], " ");
                return Some((
                    Rel::Extends,
                    r.split([' ', ','])
                        .filter(|w| !w.is_empty())
                        .map(str::to_string)
                        .collect(),
                ));
            }
            if t.starts_with("our @ISA") || t.starts_with("@ISA") {
                let r = t
                    .split('=')
                    .nth(1)?
                    .replace("qw(", "")
                    .replace(['(', ')', ';', '\'', '"', ','], " ");
                return Some((
                    Rel::Extends,
                    r.split_whitespace().map(str::to_string).collect(),
                ));
            }
            None
        }
        Family::VisualBasic => {
            let lower = t.to_ascii_lowercase();
            if lower.starts_with("inherits ") {
                return Some((Rel::Extends, list(&t[9..])));
            }
            if lower.starts_with("implements ") {
                return Some((Rel::Implements, list(&t[11..])));
            }
            None
        }
        Family::Ml => {
            let (kw, rest) = keyword(t, &["inherit", "interface"])?;
            let rest = rest.split(" with").next().unwrap_or(rest);
            Some((
                if kw == "inherit" {
                    Rel::Extends
                } else {
                    Rel::Implements
                },
                type_of(rest).into_iter().collect(),
            ))
        }
        _ => None,
    }
}

// ------------------------------------------------------------------------------------------------ rendering

fn relation_text(d: &Decl) -> String {
    let mut groups: Vec<(Rel, Vec<&str>)> = Vec::new();
    for (r, name) in &d.relations {
        match groups.iter_mut().find(|(g, _)| g == r) {
            Some((_, v)) => {
                if !v.contains(&name.as_str()) {
                    v.push(name)
                }
            }
            None => groups.push((*r, vec![name])),
        }
    }
    groups
        .iter()
        .map(|(r, v)| format!("{} {}", r.word(), v.join(", ")))
        .collect::<Vec<_>>()
        .join("; ")
}

/// One line per declaration, for the outline of a cut file and the prompt: `L12 class Offer: extends Base; implements Refreshable`.
pub fn decl_line(d: &Decl) -> String {
    let rel = relation_text(d);
    format!(
        "L{} {} {}{}",
        d.line,
        d.kind,
        d.name,
        if rel.is_empty() {
            String::new()
        } else {
            format!(": {rel}")
        }
    )
}

/// The block the docs writer reads after a file: its types and what they relate to, then its top-level functions; at most `max_lines`
/// lines and `max_chars` characters (an empty block when not even its header fits).
pub fn prompt_block(path: &str, s: &Structure, max_lines: usize, max_chars: usize) -> String {
    if s.is_empty() {
        return String::new();
    }
    let lang = s.language.as_deref().unwrap_or("source");
    let head =
        format!("--- STRUCTURE of {path} ({lang}, read from the code by J.O.B.S, exact) ---\n");
    let mut lines: Vec<String> = s
        .decls
        .iter()
        .filter(|d| !is_callable(&d.kind))
        .map(decl_line)
        .collect();
    let funcs: Vec<&str> = s
        .decls
        .iter()
        .filter(|d| is_callable(&d.kind) && !d.member)
        .map(|d| d.name.as_str())
        .collect();
    if !funcs.is_empty() {
        let shown = funcs.len().min(MAX_FUNCS_LISTED);
        let more = if funcs.len() > shown {
            format!(" ... and {} more", funcs.len() - shown)
        } else {
            String::new()
        };
        lines.push(format!("functions: {}{more}", funcs[..shown].join(", ")));
    }
    let mut out = head.clone();
    let total = lines.len();
    for (k, line) in lines.iter().enumerate() {
        let tail = total - k;
        if k >= max_lines || out.chars().count() + line.chars().count() + 24 > max_chars {
            out.push_str(&format!("... and {tail} more\n"));
            break;
        }
        out.push_str(line);
        out.push('\n');
    }
    if out.chars().count() > max_chars || out == head {
        return String::new();
    }
    out
}

/// At most this many top-level function names in a prompt block.
const MAX_FUNCS_LISTED: usize = 60;

pub const STRUCTURE_HEADING: &str = "## Structure (read from the code)";

/// The deterministic section of a generated document: every type of every file with what it extends, implements or mixes in, and
/// the top-level functions. Written by J.O.B.S, not the model, and written again whenever the document is.
pub fn markdown_section(files: &[(String, Structure)]) -> String {
    let mut out = format!("{STRUCTURE_HEADING}\n\nRead from the source by J.O.B.S, without a model: what each type extends, implements or mixes in.\n");
    let mut any = false;
    for (path, s) in files {
        if s.is_empty() {
            continue;
        }
        any = true;
        out.push_str(&format!(
            "\n### `{path}`{}\n\n",
            s.language
                .as_ref()
                .map(|l| format!(" ({l})"))
                .unwrap_or_default()
        ));
        let types: Vec<&Decl> = s.types().collect();
        if !types.is_empty() {
            out.push_str("| Declaration | Kind | Line | Relations |\n|---|---|---|---|\n");
            for d in types.iter().take(200) {
                let rel = relation_text(d);
                out.push_str(&format!(
                    "| `{}` | {} | {} | {} |\n",
                    d.name.replace('|', "\\|"),
                    d.kind,
                    d.line,
                    if rel.is_empty() {
                        "-".into()
                    } else {
                        rel.replace('|', "\\|")
                    }
                ));
            }
        }
        let funcs: Vec<String> = s
            .decls
            .iter()
            .filter(|d| is_callable(&d.kind) && !d.member)
            .take(200)
            .map(|d| format!("`{}`", d.name))
            .collect();
        if !funcs.is_empty() {
            out.push_str(&format!("\nFunctions: {}\n", funcs.join(", ")));
        }
    }
    if any {
        out
    } else {
        String::new()
    }
}

/// `text` with its Structure section replaced by `section` (added at the end when it had none; removed when `section` is empty).
pub fn replace_section(text: &str, section: &str) -> String {
    let start = text.find(STRUCTURE_HEADING);
    let body = match start {
        Some(i) => {
            let after = &text[i + STRUCTURE_HEADING.len()..];
            let end = after
                .find("\n## ")
                .map_or(text.len(), |j| i + STRUCTURE_HEADING.len() + j + 1);
            format!("{}{}", &text[..i], &text[end..])
        }
        None => text.to_string(),
    };
    let body = body.trim_end().to_string();
    if section.is_empty() {
        format!("{body}\n")
    } else {
        format!("{body}\n\n{}", section.trim_end()) + "\n"
    }
}

#[cfg(test)]
mod tests;
