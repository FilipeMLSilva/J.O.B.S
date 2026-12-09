//! The redaction pass (the design notes B7): "Redaction BEFORE writing, as
//! a separate pure `sanitize()` step." [`Redactor::redact`] is that pure
//! function — no I/O, no clock, deterministic given the same input and the
//! same [`KnownValues`] — and `report::sanitize` is the only caller that
//! turns raw report input into the sanitized [`crate::report::IncidentReport`].
//!
//! What gets redacted, and how each category is found:
//!
//! - **Secrets** — detected by reusing `jobs_guard::secrets`
//!   (`find_probable_secrets`), never reimplemented here. That function
//!   only reports a match's label and start offset (not its length), so
//!   this module derives the redacted span itself: a contiguous run of
//!   `[A-Za-z0-9_-]` characters from the start for an ordinary token, or
//!   through to the closing `-----END ...-----` marker for a PEM block.
//!   Both are conservative widenings of "at least the token itself", never
//!   narrower.
//! - **Known values** (repo names, org names, person names, and branch
//!   names that contain a ticket key) — supplied by the caller via
//!   [`KnownValues`], never guessed from prose. These get replaced as
//!   *whole values*, longest first, so e.g. an org name that is a prefix of
//!   a known repo name doesn't fragment the repo's placeholder.
//! - **Absolute paths** — the machine roots known at runtime (home, temp, `JOBS_DATA_DIR`, workspace and storage
//!   folders) are replaced literally in any spelling; any other drive-rooted, UNC or `/Users`-`/home`-`/tmp`-style path
//!   is found by shape and followed across spaced folder names. The whole path becomes one `<path-N>`.
//! - **Emails, URLs/hostnames, IPs, ticket keys** —
//!   pattern-matched directly (see the regex builders below). Ticket keys
//!   run a small denylist (`UTF-8`, `ISO-8601`, `SHA-256`, ...) so common
//!   non-ticket dash-number tokens aren't mistaken for one.
//!
//! **Ticket, PR and doc free text is never accepted by this crate at all**
//! — there is no field anywhere in [`crate::report::IncidentReportInput`]
//! for a raw ticket/PR/doc body, by design (the design notes B7: "omit it
//! entirely rather than trying to clean it"). A caller building that input
//! must not paste one into `error_chain`/`steps`/`attempt` either; those
//! are for short technical strings (an error message, a step summary), not
//! prose lifted from a ticket.
//!
//! Placeholders are stable *within one [`Redactor`]* — the same original
//! value always gets the same `<category-N>` placeholder wherever it
//! recurs, and a fresh number is only minted the first time a distinct
//! value in that category is seen. A [`Redactor`] is built once per report
//! and threaded through every field so that stability holds across the
//! whole report, not just within one field.

use std::collections::HashMap;
use std::sync::OnceLock;

use regex::Regex;

/// Caller-supplied values this report's text might contain, so they can be
/// redacted as whole units rather than guessed at with a pattern. Every
/// list may be empty; an empty list simply never matches.
#[derive(Debug, Clone, Default)]
pub struct KnownValues {
    pub repos: Vec<String>,
    pub orgs: Vec<String>,
    pub persons: Vec<String>,
    /// Only entries that contain a ticket-key-shaped substring are ever
    /// redacted (the design notes B7: "branch names containing ticket
    /// keys") — an ordinary branch name like `main` or `chore/cleanup` is
    /// left alone.
    pub branches: Vec<String>,
    /// Host names (a GitHub Enterprise host, the Jira host): redacted literally, whatever their suffix, before any pattern runs.
    pub hosts: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Category {
    Secret,
    Email,
    Host,
    Ip,
    Path,
    Ticket,
    Repo,
    Org,
    Person,
    Branch,
}

impl Category {
    fn word(self) -> &'static str {
        match self {
            Category::Secret => "secret",
            Category::Email => "email",
            Category::Host => "host",
            Category::Ip => "ip",
            Category::Path => "path",
            Category::Ticket => "ticket",
            Category::Repo => "repo",
            Category::Org => "org",
            Category::Person => "person",
            Category::Branch => "branch",
        }
    }
}

/// Holds the per-report placeholder assignment. Build one per report, feed
/// every text field through [`Redactor::redact`] in whatever order the
/// report is assembled, and the same original value always comes back as
/// the same placeholder.
pub struct Redactor {
    known: KnownValues,
    roots: Vec<KnownRoot>,
    seen: HashMap<(Category, String), String>,
    counts: HashMap<Category, usize>,
    /// Source-code mode (see [`Redactor::for_source`]).
    code: bool,
}

impl Redactor {
    /// A redactor whose machine roots are the process environment's
    /// (`USERPROFILE`, `HOME`, `TEMP`, `TMP`, `TMPDIR`, `JOBS_DATA_DIR`, the OS
    /// temp dir). Callers that know more (workspace roots, the extension's
    /// storage dir) use [`Redactor::with_roots`].
    pub fn new(known: KnownValues) -> Self {
        Self::with_roots(known, Vec::<String>::new())
    }

    /// `roots` are machine folders known at runtime. Each is replaced
    /// literally, with the rest of the path under it, in any spelling (see
    /// `KnownRoot`), longest first. The environment's roots are always added.
    pub fn with_roots<I, S>(known: KnownValues, roots: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut all: Vec<String> = roots.into_iter().map(|r| r.as_ref().to_string()).collect();
        all.extend(env_roots());
        Self::with_roots_only(known, all)
    }

    /// Like [`Redactor::with_roots`] but takes exactly the roots given, ignoring
    /// the process environment (deterministic; what the tests use).
    pub fn with_roots_only<I, S>(known: KnownValues, roots: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let all: Vec<String> = roots.into_iter().map(|r| r.as_ref().to_string()).collect();
        Self {
            known,
            roots: build_roots(&all),
            seen: HashMap::new(),
            counts: HashMap::new(),
            code: false,
        }
    }

    /// Source-code mode, for the improvement patch: the redacted text is code that must still compile and pass its tests. A dotted
    /// name is a host only when it ends in a host suffix ([`HOST_SUFFIXES`]) and is not a call (`this.store.all(` is code, not a
    /// host); the reserved example domains (`.test`, `.example`, `.invalid`, `.localhost`, `example.com`) and the usual fixture ticket
    /// keys (`ABC-1`, `TASK-0000`) are left as they are. Real hosts, keys, e-mails, paths and secrets are redacted exactly as before.
    pub fn for_source(mut self) -> Self {
        self.code = true;
        self
    }

    /// Run every redaction pass over `text` in order: secrets first (most
    /// sensitive), then the caller's known values, then the general
    /// patterns.
    pub fn redact(&mut self, text: &str) -> String {
        let text = self.redact_secrets(text);
        let text = self.redact_known_values(&text);
        let text = self.redact_pattern(&text, email_re(), Category::Email);
        let text = self.redact_urls(&text);
        let text = self.redact_paths(&text);
        let text = self.redact_pattern(&text, ipv4_re(), Category::Ip);
        let text = self.redact_pattern(&text, ipv6_re(), Category::Ip);
        let text = self.redact_bare_hosts(&text);
        self.redact_tickets(&text)
    }

    fn placeholder(&mut self, category: Category, original: &str) -> String {
        let key = (category, original.to_string());
        if let Some(existing) = self.seen.get(&key) {
            return existing.clone();
        }
        let n = self.counts.entry(category).or_insert(0);
        *n += 1;
        let ph = format!("<{}-{}>", category.word(), n);
        self.seen.insert(key, ph.clone());
        ph
    }

    /// Apply `re` to `text`, replacing every match with a placeholder keyed
    /// by the matched text itself.
    fn redact_pattern(&mut self, text: &str, re: &Regex, category: Category) -> String {
        let mut result = String::with_capacity(text.len());
        let mut last = 0;
        for m in re.find_iter(text) {
            result.push_str(&text[last..m.start()]);
            let ph = self.placeholder(category, m.as_str());
            result.push_str(&ph);
            last = m.end();
        }
        result.push_str(&text[last..]);
        result
    }

    fn redact_known_values(&mut self, text: &str) -> String {
        let branches: Vec<String> = self
            .known
            .branches
            .iter()
            .filter(|b| ticket_re().is_match(b))
            .cloned()
            .collect();
        let repos = self.known.repos.clone();
        let orgs = self.known.orgs.clone();
        let persons = self.known.persons.clone();
        let hosts = self.known.hosts.clone();

        // Branches (whole descriptive name) before repos/orgs before
        // persons: the longer, more specific known values go first so a
        // short org name can't fragment a longer repo or branch match that
        // contains it.
        let text = self.redact_literal_set(text, &hosts, Category::Host);
        let text = self.redact_literal_set(&text, &branches, Category::Branch);
        let text = self.redact_literal_set(&text, &repos, Category::Repo);
        let text = self.redact_literal_set(&text, &orgs, Category::Org);
        self.redact_literal_set(&text, &persons, Category::Person)
    }

    /// Exact-substring redaction over a caller-supplied list, longest value
    /// first so overlapping known values (an org name that is a prefix of
    /// a repo name, say) don't fragment each other's match.
    fn redact_literal_set(&mut self, text: &str, values: &[String], category: Category) -> String {
        let mut values: Vec<&String> = values.iter().filter(|v| !v.is_empty()).collect();
        if values.is_empty() {
            return text.to_string();
        }
        values.sort_by_key(|v| std::cmp::Reverse(v.len()));
        let pattern = values
            .iter()
            .map(|v| regex::escape(v))
            .collect::<Vec<_>>()
            .join("|");
        let re = Regex::new(&pattern).expect("known-value pattern is a plain escaped alternation");
        self.redact_pattern(text, &re, category)
    }

    fn redact_urls(&mut self, text: &str) -> String {
        let re = url_re();
        let mut result = String::with_capacity(text.len());
        let mut last = 0;
        for m in re.find_iter(text) {
            let host = extract_host(m.as_str());
            if self.code && (is_reserved_host(host) || !is_literal_host(host)) {
                continue;
            }
            result.push_str(&text[last..m.start()]);
            let ph = self.placeholder(Category::Host, host);
            result.push_str(&ph);
            last = m.end();
        }
        result.push_str(&text[last..]);
        result
    }

    /// [`host_re`] alone can't tell a hostname from a dotted version number
    /// or a semver string (`0.1.0` has three dot-separated labels too, the
    /// exact shape a 3-label hostname has) — a version number never
    /// contains a letter in *every* label the way an ordinary hostname
    /// does, but it can share a match shape with one. The cheap, reliable
    /// discriminator applied here: skip a match with no ASCII letter in it
    /// at all (a purely numeric dotted string), since no real hostname
    /// this crate needs to protect is ever letter-free. A pre-release
    /// version like `0.1.0-beta` still slips through as a false positive —
    /// a documented, narrow gap rather than a silent one.
    fn redact_bare_hosts(&mut self, text: &str) -> String {
        let re = host_re();
        let mut result = String::with_capacity(text.len());
        let mut last = 0;
        for m in re.find_iter(text) {
            let candidate = m.as_str();
            if !candidate.chars().any(|c| c.is_ascii_alphabetic()) {
                continue;
            }
            if self.code && !is_code_host(text, m.start(), m.end()) {
                continue;
            }
            result.push_str(&text[last..m.start()]);
            let ph = self.placeholder(Category::Host, candidate);
            result.push_str(&ph);
            last = m.end();
        }
        result.push_str(&text[last..]);
        result
    }

    /// Paths: the known machine roots first (literal, exact even with
    /// spaces), then any other absolute path by shape. The whole path becomes
    /// one `<path-N>` placeholder, as home paths always did.
    fn redact_paths(&mut self, text: &str) -> String {
        let mut text = text.to_string();
        let roots = std::mem::take(&mut self.roots);
        for root in &roots {
            text = self.redact_path_spans(&text, &root.re, Some(root.windows_like), true);
        }
        self.roots = roots;
        self.redact_path_spans(&text, path_start_re(), None, false)
    }

    fn redact_path_spans(
        &mut self,
        text: &str,
        re: &Regex,
        windows_like: Option<bool>,
        literal_root: bool,
    ) -> String {
        let mut result = String::with_capacity(text.len());
        let mut last = 0;
        for m in re.find_iter(text) {
            if m.start() < last {
                continue;
            }
            if literal_root {
                let after = text[m.end()..].chars().next();
                if after.is_some_and(|c| c.is_alphanumeric() || c == '_' || c == '-') {
                    continue;
                }
            } else if !boundary_before_ok(text, m.start())
                || (self.code && is_escaped_drive(text, m.start()))
            {
                continue;
            }
            let end = extend_path(text, m.end());
            let span = &text[m.start()..end];
            let win = windows_like.unwrap_or_else(|| {
                span.as_bytes().get(1) == Some(&b':') || span.starts_with(r"\\")
            });
            let key = if win {
                span.replace('/', r"\").to_lowercase()
            } else {
                span.to_string()
            };
            result.push_str(&text[last..m.start()]);
            let ph = self.placeholder(Category::Path, &key);
            result.push_str(&ph);
            last = end;
        }
        result.push_str(&text[last..]);
        result
    }

    fn redact_tickets(&mut self, text: &str) -> String {
        let re = ticket_re();
        let mut result = String::with_capacity(text.len());
        let mut last = 0;
        for caps in re.captures_iter(text) {
            let m = caps
                .get(0)
                .expect("capture group 0 is always the whole match");
            let prefix = &caps[1];
            if TICKET_PREFIX_DENYLIST.contains(&prefix)
                || (self.code && FIXTURE_TICKET_PREFIXES.contains(&prefix))
                || (self.code && in_char_range(text, m.start()))
            {
                continue;
            }
            result.push_str(&text[last..m.start()]);
            let ph = self.placeholder(Category::Ticket, m.as_str());
            result.push_str(&ph);
            last = m.end();
        }
        result.push_str(&text[last..]);
        result
    }

    /// Detection comes from `jobs_guard::secrets::find_probable_secrets`
    /// (label + start offset only); the span each match actually covers is
    /// derived here — see the module doc for why and how.
    fn redact_secrets(&mut self, text: &str) -> String {
        let matches = jobs_guard::secrets::find_probable_secrets(text);
        if matches.is_empty() {
            return text.to_string();
        }

        let mut spans: Vec<(usize, usize)> = matches
            .iter()
            .map(|m| {
                let is_pem = m.label.to_ascii_lowercase().contains("private key");
                let end = if is_pem {
                    pem_span_end(text, m.start)
                } else {
                    token_span_end(text, m.start)
                };
                (m.start, end.max(m.start + 1))
            })
            .collect();
        spans.sort_unstable();

        let mut merged: Vec<(usize, usize)> = Vec::new();
        for (s, e) in spans.drain(..) {
            if let Some(last) = merged.last_mut() {
                if s <= last.1 {
                    if e > last.1 {
                        last.1 = e;
                    }
                    continue;
                }
            }
            merged.push((s, e));
        }

        let mut result = String::with_capacity(text.len());
        let mut last = 0;
        for (s, e) in merged {
            result.push_str(&text[last..s]);
            let ph = self.placeholder(Category::Secret, &text[s..e]);
            result.push_str(&ph);
            last = e;
        }
        result.push_str(&text[last..]);
        result
    }
}

/// How far an ordinary (non-PEM) secret token runs from its detected start:
/// a contiguous run of alphanumerics, `-` and `_`, which covers every
/// shape `jobs_guard::secrets::TOKEN_PATTERNS` matches (`ghp_...`,
/// `AKIA...`, `sk-...`, ...).
fn token_span_end(text: &str, start: usize) -> usize {
    let mut end = start;
    for (i, ch) in text[start..].char_indices() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            end = start + i + ch.len_utf8();
        } else {
            break;
        }
    }
    end
}

/// How far a PEM block runs from its detected `-----BEGIN...-----` start:
/// through the matching `-----END...-----` marker's closing dashes, or to
/// the end of the text if no closing marker is found (better to
/// over-redact a truncated block than leave half a key on the page).
fn pem_span_end(text: &str, start: usize) -> usize {
    match text[start..].find("-----END") {
        Some(rel) => {
            let after_end_word = start + rel + "-----END".len();
            match text[after_end_word..].find("-----") {
                Some(rel2) => after_end_word + rel2 + 5,
                None => text.len(),
            }
        }
        None => text.len(),
    }
}

/// Pulls `host[:port]`'s host part out of a matched URL, used as the
/// placeholder's stable key so the same host reused across several URLs in
/// one report collapses to one placeholder number.
fn extract_host(url: &str) -> &str {
    let after_scheme = url.split_once("://").map_or(url, |(_, rest)| rest);
    let host_and_rest = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or(after_scheme);
    let host_and_port = host_and_rest.rsplit('@').next().unwrap_or(host_and_rest);
    host_and_port.split(':').next().unwrap_or(host_and_port)
}

/// Common non-ticket `WORD-DIGITS` tokens that would otherwise false-
/// positive against the ticket-key pattern.
const TICKET_PREFIX_DENYLIST: &[&str] = &[
    "UTF", "ISO", "RFC", "SHA", "TLS", "SSL", "HTTP", "HTTPS", "IPV", "POSIX", "GMT", "UTC",
    "OAUTH", "JSON", "YAML", "TOML", "HTML", "CSS", "MD", "UUID", "JWT", "IEEE", "USB", "PCI",
];

/// Source-code mode: ticket prefixes that are test fixtures and placeholders in J.O.B.S's own code, never a real project. `ACC` is J.O.B.S's own
/// label of an acceptance criterion (`ACC-1: ...`, the checker's lines).
const FIXTURE_TICKET_PREFIXES: &[&str] = &[
    "ABC", "XABC", "ABCD", "TASK", "KEY", "PROJ", "PRJ", "TEST", "DEMO", "FOO", "BAR", "XYZ", "EX",
    "ACC", "GOLD",
];

/// Source-code mode: the last label a dotted name must end in to be a host. Curated, not the full IANA list: many gTLDs are ordinary
/// member names (`.map`, `.zip`, `.app` aside, `.id`, `.is`, `.in`, `.to`), and a call (`x.y.at(`) is never a host anyway.
const HOST_SUFFIXES: &[&str] = &[
    "com", "net", "org", "edu", "gov", "mil", "int", "info", "biz", "io", "co", "ai", "dev", "app",
    "cloud", "tech", "online", "site", "eu", "de", "uk", "us", "ch", "fr", "nl", "be", "lu", "at",
    "dk", "se", "fi", "es", "pt", "pl", "cz", "ie", "it", "jp", "cn", "au", "ca", "br", "corp",
    "internal", "intranet", "intra", "local", "lan", "home", "private",
];

/// Source-code mode: public vendor hosts code and docs link to (never the person's own; `KnownValues.hosts` names those).
const PUBLIC_HOSTS: &[&str] = &[
    "github.com",
    "githubusercontent.com",
    "github.io",
    "visualstudio.com",
    "microsoft.com",
    "atlassian.com",
    "atlassian.net",
    "npmjs.com",
    "npmjs.org",
    "nodejs.org",
    "rust-lang.org",
    "crates.io",
    "docs.rs",
    "mozilla.org",
    "ietf.org",
    "rfc-editor.org",
    "w3.org",
    // Lab extras: other well-known namespace/schema URI hosts; identifiers in shipped assets, never a private host.
    "xmlsoap.org",
    "purl.org",
    "json-schema.org",
    "schema.org",
    "openxmlformats.org",
    "oasis-open.org",
];

/// RFC 2606 / 6761 names (reserved for examples and tests) and the public vendor hosts: never anyone's private host.
fn is_reserved_host(host: &str) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    let under = |d: &str| h == d || h.ends_with(&format!(".{d}"));
    ["test", "example", "invalid", "localhost"]
        .iter()
        .any(|t| under(t))
        || ["example.com", "example.net", "example.org"]
            .iter()
            .any(|d| under(d))
        || PUBLIC_HOSTS.iter().any(|d| under(d))
        || is_public_aws_host(&h)
}

/// AWS's public documentation and console hosts, matched EXACTLY (never "this host or any subdomain"): a sign-in host
/// (`<account>.signin.aws.amazon.com`), an Identity Center host (`*.awsapps.com`) or anything with a 12-digit account id names an account or a
/// company, so it is redacted. The regional console (`eu-west-1.console.aws.amazon.com`) is public.
fn is_public_aws_host(h: &str) -> bool {
    const EXACT: &[&str] = &[
        "aws.amazon.com",
        "docs.aws.amazon.com",
        "console.aws.amazon.com",
        "signin.aws.amazon.com",
    ];
    if EXACT.contains(&h) {
        return true;
    }
    match h.strip_suffix(".console.aws.amazon.com") {
        Some(region) => {
            let parts: Vec<&str> = region.split('-').collect();
            parts.len() >= 3
                && parts.iter().all(|p| {
                    !p.is_empty()
                        && p.chars()
                            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
                })
                && parts[0].len() == 2
                && parts
                    .last()
                    .is_some_and(|n| n.len() == 1 && n.chars().all(|c| c.is_ascii_digit()))
        }
        None => false,
    }
}

/// Source-code mode: a URL whose host is built in code (`https://${host}/...`, `https://{intra}/...`) names no host; only a literal one does.
fn is_literal_host(host: &str) -> bool {
    !host.is_empty()
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
}

/// Source-code mode: is the dotted name at `text[start..end]` a host, not a member chain?
fn is_code_host(text: &str, start: usize, end: usize) -> bool {
    let candidate = &text[start..end];
    if is_reserved_host(candidate) {
        return false;
    }
    let last = candidate
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if !HOST_SUFFIXES.contains(&last.as_str()) {
        return false;
    }
    // One-letter names before the suffix (`a.e.at`, `b.x.de`) are variables in a member chain; no host is named like that.
    if candidate
        .rsplit('.')
        .skip(1)
        .all(|label| label.chars().count() == 1)
    {
        return false;
    }
    // A call or an optional call (`a.b.com(`, `a.b.com?.(`) is code.
    let after = text[end..].trim_start_matches('?');
    !(after.starts_with('(') || after.starts_with(".("))
}

fn email_re() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    CELL.get_or_init(|| {
        Regex::new(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
            .expect("email regex is valid")
    })
}

fn url_re() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    CELL.get_or_init(|| Regex::new(r#"https?://[^\s"'<>]+"#).expect("url regex is valid"))
}

fn ipv4_re() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    CELL.get_or_init(|| {
        Regex::new(
            r"\b(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\b",
        )
        .expect("ipv4 regex is valid")
    })
}

/// Full 8-group IPv6 form only (no `::` abbreviation) — a deliberately
/// conservative pattern to keep false positives out of ordinary colon-
/// separated text (timestamps, commit ranges); an abbreviated IPv6 address
/// slipping through is a known, documented gap rather than a silent one.
fn ipv6_re() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    CELL.get_or_init(|| {
        Regex::new(r"\b(?:[A-Fa-f0-9]{1,4}:){7}[A-Fa-f0-9]{1,4}\b").expect("ipv6 regex is valid")
    })
}

/// A bare hostname (not already part of an email or URL): at least three
/// dot-separated labels, so an ordinary two-part filename like `report.md`
/// or `engine.ts` is never mistaken for one.
fn host_re() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    CELL.get_or_init(|| {
        Regex::new(
            r"\b[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?){2,}\b",
        )
        .expect("host regex is valid")
    })
}

/// Where an absolute path starts: a drive-rooted Windows path on any drive
/// (optionally behind `\?\`), a UNC share, or one of the well-known POSIX roots.
fn path_start_re() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    CELL.get_or_init(|| {
        Regex::new(
            r"(?:\\\\\?\\(?:UNC\\)?)?[A-Za-z]:[\\/]|\\\\\?\\UNC\\|\\\\[A-Za-z0-9_.$-]+\\|/(?:Users|home|tmp|var/folders|private)/",
        )
        .expect("path start regex is valid")
    })
}

/// Source-code mode: a "drive" right after a backslash (`/^\d\d:\d\d$/`) or a one-letter "share server" (`\\d\\d` written in a
/// string) is a regex or string escape, not a Windows path: no drive follows a backslash and no server is named with one letter.
fn is_escaped_drive(text: &str, start: usize) -> bool {
    let rest = &text.as_bytes()[start..];
    (rest.get(1) == Some(&b':') && text[..start].ends_with('\\'))
        || (rest.starts_with(b"\\\\") && rest.get(2).is_some_and(u8::is_ascii_alphanumeric) && rest.get(3) == Some(&b'\\'))
        // `\\.` is an escaped dot in a regex written in a string (`J\\.O\\.B\\.S`): no share server's name starts with a dot.
        || rest.starts_with(b"\\\\.")
}

fn boundary_before_ok(text: &str, start: usize) -> bool {
    match text[..start].chars().next_back() {
        None => true,
        Some(c) => {
            if text[start..].starts_with(r"\\") {
                c != '\\'
            } else {
                !(c.is_alphanumeric() || matches!(c, '_' | '.' | '-' | '~' | '$' | '%'))
            }
        }
    }
}

fn is_sep(c: char) -> bool {
    c == '\\' || c == '/'
}

/// Characters that can never be inside the path text: a quote, a bracket
/// close, a newline, a colon (`file:line:col` after a path), `;` and shell
/// metacharacters.
fn is_hard_stop(c: char) -> bool {
    matches!(
        c,
        '"' | '\''
            | '`'
            | '<'
            | '>'
            | '|'
            | '*'
            | '?'
            | ')'
            | ']'
            | '}'
            | '\n'
            | '\r'
            | '\t'
            | ':'
            | ';'
    )
}

/// From `from` (just past the part of the path already matched), the end of
/// the path: it runs through further segments, crossing single spaces only
/// when a separator follows within a few words, and drops sentence
/// punctuation at the end.
fn extend_path(text: &str, from: usize) -> usize {
    let mut cur: String = text[..from]
        .chars()
        .rev()
        .take_while(|c| !is_sep(*c))
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    let mut i = from;
    while let Some(c) = text[i..].chars().next() {
        if is_hard_stop(c) {
            break;
        }
        if c == ',' && text[i + 1..].chars().next().is_none_or(|n| n == ' ') {
            break;
        }
        if c == ' ' {
            if space_continues(text, i, &cur) {
                cur.push(' ');
                i += 1;
                continue;
            }
            break;
        }
        if is_sep(c) {
            cur.clear();
        } else {
            cur.push(c);
        }
        i += c.len_utf8();
    }
    while i > from && matches!(text.as_bytes()[i - 1], b'.' | b',' | b'!') {
        i -= 1;
    }
    i
}

/// A space at `at` belongs to the path when the segment so far is not a file
/// name with an extension and, within the next few words, a word with a
/// separator follows that does not itself start a new absolute path.
fn space_continues(text: &str, at: usize, cur: &str) -> bool {
    if let Some(dot) = cur.rfind('.') {
        let ext = &cur[dot + 1..];
        if (1..=5).contains(&ext.len()) && ext.chars().all(|c| c.is_ascii_alphanumeric()) {
            return false;
        }
    }
    let mut rest = &text[at + 1..];
    for _ in 0..5 {
        let end = rest
            .find(|c: char| c == ' ' || is_hard_stop(c))
            .unwrap_or(rest.len());
        let word = &rest[..end];
        let term = rest[end..].chars().next();
        if word.is_empty() || word.ends_with(',') || word.starts_with(is_sep) {
            return false;
        }
        if term == Some(':') && word.len() == 1 {
            return false;
        }
        if word.contains(is_sep) {
            return true;
        }
        if term != Some(' ') {
            return false;
        }
        rest = &rest[end + 1..];
    }
    false
}

/// A machine folder known at runtime, with a regex covering its spellings:
/// `\` or `/` (or doubled `\`) separators, a `\?\` prefix, 8.3 short names
/// for the segments that would be shortened, and case-insensitivity for
/// Windows paths.
struct KnownRoot {
    re: Regex,
    windows_like: bool,
    len: usize,
}

fn build_roots(raw: &[String]) -> Vec<KnownRoot> {
    let mut out: Vec<KnownRoot> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for r in raw {
        let mut r = r.trim().trim_matches('"').to_string();
        for p in [r"\\?\", "//?/"] {
            if let Some(rest) = r.strip_prefix(p) {
                r = rest.to_string();
            }
        }
        while r.len() > 1 && r.ends_with(is_sep) {
            r.pop();
        }
        if r.len() < 4 {
            continue;
        }
        let key = r.replace('/', r"\").to_lowercase();
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        let windows_like = r.as_bytes().get(1) == Some(&b':') || r.starts_with(r"\\");
        let lead = r.chars().take_while(|c| is_sep(*c)).count();
        let segs: Vec<&str> = r.split(is_sep).filter(|s| !s.is_empty()).collect();
        if segs.is_empty() {
            continue;
        }
        let mut pat = String::new();
        if windows_like {
            pat.push_str(r"(?i)(?:\\\\\?\\|//\?/)?");
        }
        if lead >= 2 {
            pat.push_str(r"[\\/]{2}");
        } else if lead == 1 {
            pat.push_str(r"[\\/]");
        }
        let parts: Vec<String> = segs
            .iter()
            .enumerate()
            .map(|(i, seg)| {
                let esc = regex::escape(seg);
                let drive = i == 0 && seg.ends_with(':');
                let shortenable =
                    !drive && (seg.contains(' ') || seg.len() > 8 || seg.contains('.'));
                if shortenable && windows_like {
                    format!(r#"(?:{esc}|[^\s\\/:*?"<>|]{{1,6}}~[0-9]+)"#)
                } else {
                    esc
                }
            })
            .collect();
        pat.push_str(&parts.join(r"[\\/]{1,2}"));
        if let Ok(re) = Regex::new(&pat) {
            out.push(KnownRoot {
                re,
                windows_like,
                len: r.len(),
            });
        }
    }
    out.sort_by_key(|k| std::cmp::Reverse(k.len));
    out
}

fn env_roots() -> Vec<String> {
    let mut v: Vec<String> = [
        "USERPROFILE",
        "HOME",
        "TEMP",
        "TMP",
        "TMPDIR",
        "JOBS_DATA_DIR",
    ]
    .iter()
    .filter_map(|k| std::env::var(k).ok())
    .collect();
    v.push(std::env::temp_dir().to_string_lossy().to_string());
    v
}

/// Source-code mode: a match that directly follows `X-` sits inside a regex character range (`[A-Z0-9]` reads as `A-` then `Z0-9`), not a ticket key.
fn in_char_range(text: &str, start: usize) -> bool {
    let b = text.as_bytes();
    start >= 2 && b[start - 1] == b'-' && b[start - 2].is_ascii_alphanumeric()
}

/// A Jira-style ticket key: an all-caps project prefix (2-10 letters/
/// digits, starting with a letter) plus a dash and a number.
fn ticket_re() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    CELL.get_or_init(|| {
        Regex::new(r"\b([A-Z][A-Z0-9]{1,9})-(\d{1,6})\b").expect("ticket key regex is valid")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn redactor() -> Redactor {
        Redactor::with_roots_only(KnownValues::default(), Vec::<String>::new())
    }

    #[test]
    fn redacts_a_full_shape_github_token() {
        let mut r = redactor();
        let token = format!("ghp_{}", "A".repeat(36));
        let out = r.redact(&format!("token was {token} in the log"));
        assert!(!out.contains(&token));
        assert!(out.contains("<secret-1>"));
    }

    #[test]
    fn redacts_a_pem_block_end_to_end() {
        let mut r = redactor();
        let pem = "\x2d----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJB\n-----END RSA PRIVATE KEY-----";
        let out = r.redact(&format!("leaked key:\n{pem}\nend"));
        assert!(!out.contains("MIIBOgIBAAJB"));
        assert!(out.contains("<secret-1>"));
        assert!(out.ends_with("end"));
    }

    #[test]
    fn redacts_an_email() {
        let mut r = redactor();
        let out = r.redact("contact jane.doe@acmecorp.com for details");
        assert!(!out.contains("jane.doe@acmecorp.com"));
        assert!(out.contains("<email-1>"));
    }

    #[test]
    fn redacts_a_url_keyed_by_host_and_reuses_the_placeholder() {
        let mut r = redactor();
        let out = r.redact(
            "GET https://jira.acmecorp.com/browse/ACME-1 then https://jira.acmecorp.com/browse/ACME-2",
        );
        assert!(!out.contains("acmecorp.com"));
        assert_eq!(out.matches("<host-1>").count(), 2);
    }

    #[test]
    fn redacts_a_bare_ipv4_address() {
        let mut r = redactor();
        let out = r.redact("connect to 10.20.30.40 failed");
        assert!(!out.contains("10.20.30.40"));
        assert!(out.contains("<ip-1>"));
    }

    #[test]
    fn does_not_redact_an_ordinary_two_part_filename_as_a_host() {
        let mut r = redactor();
        let out = r.redact("wrote report.md and engine.ts");
        assert!(out.contains("report.md"));
        assert!(out.contains("engine.ts"));
    }

    #[test]
    fn does_not_redact_a_semver_style_version_number_as_a_host() {
        let mut r = redactor();
        let out = r.redact("jobs_version 0.1.0 on VS Code 1.94.2");
        assert_eq!(out, "jobs_version 0.1.0 on VS Code 1.94.2");
    }

    #[test]
    fn redacts_a_bare_hostname_with_three_labels() {
        let mut r = redactor();
        let out = r.redact("mcp-jira.internal.corp.example timed out");
        assert!(!out.contains("mcp-jira.internal.corp.example"));
        assert!(out.contains("<host-1>"));
    }

    #[test]
    fn redacts_windows_and_macos_and_linux_home_paths() {
        let mut r = redactor();
        let out = r.redact(
            r"C:\Users\example-user\repo\file.rs and /Users/jane.doe/repo/file.rs and /home/jane/repo",
        );
        assert!(!out.contains("jane.doe"));
        assert!(!out.contains(r"C:\Users"));
        assert!(!out.contains("/Users/"));
        assert!(!out.contains("/home/jane"));
        assert_eq!(out.matches("<path-").count(), 3);
    }

    #[test]
    fn a_home_path_with_a_space_in_the_user_name_is_redacted_whole() {
        let mut r = redactor();
        // a made-up home folder with a space, built at run time (a literal one is itself redacted when the source travels in a
        // patch). The lab's real name was rewritten to `<user>` when the source copy was packed, and `<` ends a path.
        let home = ["C:", "Users", "Jane Doe"].join("\\");
        let out = r.redact(&format!(r"open {home}\AppData\Local\x.rs now"));
        assert_eq!(out, "open <path-1> now");
        let out = r.redact(&format!(r"in {home}\AppData\x.rs"));
        assert!(!out.contains("Silva") && !out.contains("AppData"));
    }

    #[test]
    fn a_path_on_any_drive_is_redacted_with_spaced_folders() {
        let mut r = redactor();
        let out = r.redact(r"saved D:\Example Data\JOBS\tmp\jobs-sbx-x02-abc\live.exe ok");
        assert_eq!(out, "saved <path-1> ok");
        assert!(!out.contains("jobs-sbx"));
    }

    #[test]
    fn verbatim_unc_and_forward_slash_windows_paths_are_redacted() {
        let mut r = redactor();
        let out = r.redact(r"a \\?\C:\Work Files\proj\x.rs b");
        assert_eq!(out, "a <path-1> b");
        let out = r.redact(r"a \\fileserver\share\Team Docs\x.txt b");
        assert_eq!(out, "a <path-2> b");
        let out = r.redact("a C:/Users/example-user Doe/repo/x.rs b");
        assert_eq!(out, "a <path-3> b");
        let out = r.redact(r"a \\?\UNC\srv\share\x.txt b");
        assert!(!out.contains("srv"));
    }

    #[test]
    fn posix_roots_with_spaces_are_redacted() {
        let mut r = redactor();
        assert_eq!(
            r.redact("in /Users/Jane Doe/repo/x.rs now"),
            "in <path-1> now"
        );
        assert_eq!(r.redact("at /tmp/jobs-sbx-1/x ok"), "at <path-2> ok");
        let out = r.redact("a /var/folders/ab/cd/T/x and /private/var/x and /home/jane/y");
        assert!(!out.contains("folders") && !out.contains("/private") && !out.contains("jane"));
    }

    #[test]
    fn a_path_ends_at_a_quote_a_bracket_or_a_comma() {
        let mut r = redactor();
        assert_eq!(
            r.redact(&format!(
                r#"file "{}\x y\z.rs" missing"#,
                ["C:", "Users", "Jane Doe"].join("\\")
            )),
            r#"file "<path-1>" missing"#
        );
        assert_eq!(
            r.redact(r"(see D:\data\a b\c.log) done"),
            "(see <path-2>) done"
        );
        assert_eq!(r.redact(r"[D:\data\c.log] and"), "[<path-3>] and");
        assert_eq!(
            r.redact(r"tried D:\data\q.log, then gave up"),
            "tried <path-4>, then gave up"
        );
        assert_eq!(
            r.redact(r"at D:\data\q.log:12:5 boom"),
            "at <path-4>:12:5 boom"
        );
    }

    #[test]
    fn prose_after_a_path_is_kept() {
        let mut r = redactor();
        assert_eq!(
            r.redact(r"cannot read C:\proj\src\main.rs because the file is locked"),
            "cannot read <path-1> because the file is locked"
        );
        assert_eq!(
            r.redact("cannot read /tmp/jobs-sbx-1/x because the disk is full."),
            "cannot read <path-2> because the disk is full."
        );
        assert_eq!(
            r.redact(r"from C:\a\b.rs and then C:\x\y.rs end"),
            "from <path-3> and then <path-4> end"
        );
        assert_eq!(r.redact(r"wrote D:\data\out."), "wrote <path-5>.");
    }

    #[test]
    fn non_paths_are_left_alone() {
        let mut r = redactor();
        for t in [
            "a:b and key:value",
            "at 12:30 the ratio was 3/4 and 1:2",
            "see src/home/x and lib/tmp/y and ./tmp/z",
            "x=a:b/c",
        ] {
            assert_eq!(r.redact(t), t);
        }
    }

    #[test]
    fn a_known_root_is_replaced_in_every_spelling_with_one_placeholder() {
        let mut r = Redactor::with_roots_only(
            KnownValues::default(),
            vec![r"E:\Work Space\My Repo\".to_string()],
        );
        let out = r.redact(
            r"a E:\Work Space\My Repo\src\a.rs b e:/work space/my repo/x.rs c \\?\E:\Work Space\My Repo\y.rs d WORKSP~1",
        );
        assert!(!out.to_lowercase().contains("work space"), "{out}");
        assert!(!out.contains("My Repo"), "{out}");
        assert!(
            out.starts_with("a <path-1> b <path-2> c <path-3> d"),
            "{out}"
        );
        // The bare root is the same placeholder wherever it recurs.
        let again = r.redact(r"root E:\Work Space\My Repo and E:/Work Space/My Repo.");
        assert_eq!(again, "root <path-4> and <path-4>.");
    }

    #[test]
    fn a_known_root_matches_its_8_3_short_name_and_respects_word_edges() {
        let mut r = Redactor::with_roots_only(
            KnownValues::default(),
            vec![r"C:\Users\<user>".to_string(), "/opt/jobs data".to_string()],
        );
        let out = r.redact(r"C:\Users\example-user\AppData\x.rs");
        assert_eq!(out, "<path-1>");
        let out = r.redact("see /opt/jobs data/cache/z and /opt/jobs database/q");
        assert!(!out.contains("cache"), "{out}");
        assert!(out.contains("/opt/jobs database/q"), "{out}");
    }

    #[test]
    fn a_known_root_with_spaces_is_exact_inside_prose() {
        let mut r =
            Redactor::with_roots_only(KnownValues::default(), vec![r"X:\My Data".to_string()]);
        let out = r.redact(r"the folder X:\My Data is full");
        assert_eq!(out, "the folder <path-1> is full");
    }

    #[test]
    fn a_url_is_still_a_host_not_a_path() {
        let mut r = redactor();
        let out = r.redact("GET https://jira.acmecorp.com/home/x then");
        assert!(out.contains("<host-1>") && !out.contains("<path-"));
    }

    #[test]
    fn redacts_a_ticket_key() {
        let mut r = redactor();
        let out = r.redact("ticket ACME-4521 keeps failing at poll");
        assert!(!out.contains("ACME-4521"));
        assert!(out.contains("<ticket-1>"));
    }

    #[test]
    fn does_not_redact_common_non_ticket_tokens() {
        let mut r = redactor();
        let out = r.redact("encoded as UTF-8 per RFC-2119, hashed with SHA-256");
        assert!(out.contains("UTF-8"));
        assert!(out.contains("RFC-2119"));
        assert!(out.contains("SHA-256"));
    }

    #[test]
    fn redacts_a_branch_name_that_contains_a_ticket_key_wholesale() {
        let known = KnownValues {
            branches: vec!["feature/ACME-4521-oauth-sso-for-acmecorp-idp".to_string()],
            ..Default::default()
        };
        let mut r = Redactor::new(known);
        let out = r.redact("pushed to feature/ACME-4521-oauth-sso-for-acmecorp-idp");
        assert!(!out.contains("ACME-4521"));
        assert!(!out.contains("oauth-sso"));
        assert!(out.contains("<branch-1>"));
    }

    #[test]
    fn an_ordinary_branch_without_a_ticket_key_is_left_alone() {
        let known = KnownValues {
            branches: vec!["main".to_string(), "chore/cleanup".to_string()],
            ..Default::default()
        };
        let mut r = Redactor::new(known);
        let out = r.redact("merged chore/cleanup into main");
        assert_eq!(out, "merged chore/cleanup into main");
    }

    #[test]
    fn redacts_known_repo_org_and_person_names() {
        let known = KnownValues {
            repos: vec!["acmecorp/payments-service".to_string()],
            orgs: vec!["acmecorp".to_string()],
            persons: vec!["Jane Doe".to_string()],
            branches: vec![],
            hosts: vec![],
        };
        let mut r = Redactor::new(known);
        let out = r.redact("Jane Doe cloned acmecorp/payments-service for acmecorp");
        assert!(!out.contains("Jane Doe"));
        assert!(!out.contains("acmecorp"));
        assert!(out.contains("<person-1>"));
        assert!(out.contains("<repo-1>"));
        // The longer repo match consumes "acmecorp/payments-service" first,
        // so the standalone "acmecorp" mention afterwards gets its own org
        // placeholder rather than being swallowed or left raw.
        assert!(out.contains("<org-1>"));
    }

    #[test]
    fn the_same_original_value_reuses_its_placeholder_across_separate_calls() {
        let mut r = redactor();
        let first = r.redact("host is db.internal.corp.example");
        let second = r.redact("also saw db.internal.corp.example again");
        assert!(first.contains("<host-1>"));
        assert!(second.contains("<host-1>"));
        assert!(!second.contains("<host-2>"));
    }

    #[test]
    fn distinct_values_in_the_same_category_get_distinct_numbers() {
        let mut r = redactor();
        let out = r.redact("alice@acmecorp.com wrote to bob@acmecorp.com");
        assert!(out.contains("<email-1>"));
        assert!(out.contains("<email-2>"));
    }

    #[test]
    fn clean_text_passes_through_unchanged() {
        let mut r = redactor();
        let out = r.redact("poll 3: pending, no PR yet");
        assert_eq!(out, "poll 3: pending, no PR yet");
    }

    #[test]
    fn source_mode_keeps_code_compiling_and_still_redacts_real_values() {
        let mut r = redactor().for_source();
        let code = "const all = this.store.all().find((r) => r.uri === uri);\n\
                    if (item.ref.key || x) return input.goal.slice(0, 9);\n\
                    this.deps.onPosted?.({ kind });\n\
                    // J.O.B.S reads com.okapya.jira.checklist:checklist\n\
                    const A = 'ghe.example.test/acme/api'; const u = 'https://jira.example.test/browse/ABC-1';\n\
                    if (key !== 'TASK-0000' && label !== 'ACC-2') {}\n\
                    const golden = '[GOLD-212] - Add a request rate limiter';\n\
                    const api = `https://${host}/rest/api/2/issue/${key}`;\n\
                    // see https://github.com/cli/cli and https://code.visualstudio.com/api";
        assert_eq!(
            r.redact(code),
            code,
            "code and fixtures are left exactly as they are"
        );
        // Built at run time, so this very test survives the source-mode pass when it travels in a patch.
        let (host, intra) = (
            ["git", "acme-cloud", "com"].join("."),
            ["jira", "acme-intra", "corp"].join("."),
        );
        let (k1, k2) = (format!("{}-{}", "PAY", 1950), format!("{}-{}", "PAY", 2015));
        let out = r.redact(&format!(
            "host {host}, url https://{intra}/browse/{k1}, key {k2}"
        ));
        assert!(!out.contains(&host), "{out}");
        assert!(!out.contains(&intra), "{out}");
        assert!(!out.contains(&k1) && !out.contains(&k2), "{out}");
    }

    #[test]
    fn source_mode_keeps_one_letter_member_chains_and_regex_escapes() {
        let mut r = redactor().for_source();
        let code = ".sort((a, b) => (a.e.at ?? now) - (b.e.at ?? now));\n\
                    assert.match(t, /^\\d\\d:\\d\\d$/);";
        assert_eq!(r.redact(code), code);
        let escaped = "Regex::new(\"^\\\\d\\\\d:\\\\d\\\\d$\")";
        assert_eq!(
            r.redact(escaped),
            escaped,
            "the same regex written in a Rust string"
        );
        let share = ["", "", "fileserver", "team", "notes.txt"].join("\\");
        assert!(
            !r.redact(&format!("open {share}")).contains("fileserver"),
            "a real share is still redacted"
        );
        let home = ["C:", "Users", "someone", "repo"].join("\\");
        assert!(
            !r.redact(&format!("const p = '{home}';"))
                .contains("someone"),
            "a real drive path is still redacted"
        );
        let mut report = redactor();
        assert!(!report.redact("/^\\d\\d:\\d\\d$/").is_empty());
        let dotted = "new RegExp(`Posted by J\\\\.O\\\\.B\\\\.S`)";
        assert_eq!(
            r.redact(dotted),
            dotted,
            "escaped dots in a regex string are not a share"
        );
    }

    #[test]
    fn source_mode_keeps_regex_character_ranges_that_look_like_a_ticket() {
        let mut r = redactor().for_source();
        let code = "const TICKET = /^[A-Z][A-Z0-9]+-\\d+$/;\nkey.replace(/[^A-Z0-9-]/g, '_');";
        assert_eq!(r.redact(code), code);
        let key = format!("{}-{}", "ACME", 4521);
        assert!(
            !r.redact(&format!("const k = '{key}';")).contains(&key),
            "a real ticket key is still redacted"
        );
    }

    #[test]
    fn the_report_mode_is_unchanged_by_the_source_mode() {
        let mut r = redactor();
        let host = ["mcp-jira", "internal", "corp", "example"].join(".");
        assert!(!r.redact(&format!("{host} timed out")).contains(&host));
        let key = format!("{}-{}", "ABC", 12);
        assert!(!r.redact(&format!("ticket {key} failed")).contains(&key));
    }

    #[test]
    fn source_mode_keeps_the_w3c_namespace_and_still_redacts_every_address() {
        let mut r = redactor().for_source();
        let svg = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\">";
        assert_eq!(r.redact(svg), svg);
        // Built in code, so this very test survives the package's own sanitiser.
        let (ada, remote) = (
            ["ada", "example.test"].join("@"),
            ["git", "ghe.example.test"].join("@"),
        );
        let out = r.redact(&format!("{ada} and {remote}:o/r.git"));
        assert!(!out.contains(&ada) && !out.contains(&remote), "{out}");
    }

    #[test]
    fn source_mode_redacts_the_configured_hosts_and_repos_whatever_their_suffix() {
        // A brand suffix is in no list: the caller names the host (built at run time, so this test survives the pass in a patch).
        let host = ["ghe", "acme", "brand"].join(".");
        let repo = ["acme-org", "payments"].join("/");
        let known = KnownValues {
            hosts: vec![host.clone()],
            repos: vec![repo.clone()],
            ..Default::default()
        };
        let mut r = Redactor::with_roots_only(known, Vec::<String>::new()).for_source();
        let out = r.redact(&format!(
            "const A = '{host}/{repo}'; // see https://{host}/{repo}/pull/1"
        ));
        assert!(!out.contains(&host) && !out.contains(&repo), "{out}");
        assert!(out.contains("<host-1>"), "{out}");
    }

    #[test]
    fn source_mode_keeps_well_known_namespace_and_schema_uris() {
        // Field patch: the SVG namespace in two shipped icons became `<host-1>` and the icons stopped rendering.
        let mut r = redactor().for_source();
        let ns = r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="24"/>
<!-- http://schemas.xmlsoap.org/soap/envelope/ https://json-schema.org/draft/2020-12/schema http://purl.org/dc/elements/1.1/ -->
const NS = 'http://www.w3.org/2000/svg'; // https://schema.org/Thing"#;
        assert_eq!(r.redact(ns), ns, "public namespace and schema URIs stay");
        // The other way: a company-looking host in the same file is still redacted.
        let company = ["git", "acme-cloud", "com"].join(".");
        let text =
            format!(r#"<svg xmlns="http://www.w3.org/2000/svg"/> <a href="https://{company}/x"/>"#);
        let out = r.redact(&text);
        assert!(
            out.contains(r#"xmlns="http://www.w3.org/2000/svg""#),
            "{out}"
        );
        assert!(!out.contains(&company), "{out}");
        // A host that merely ends like a namespace host is not one.
        let evil = ["www", "w3", "org", "acme-cloud", "com"].join(".");
        assert!(!r.redact(&format!("https://{evil}/x")).contains(&evil));
        // The report mode is unchanged: it redacts every host, namespaces included.
        let mut report = redactor();
        assert!(!report
            .redact("http://www.w3.org/2000/svg")
            .contains("w3.org"));
    }

    // AWS's public documentation and console hosts are public; a host that names an account is not.
    #[test]
    fn source_mode_keeps_public_aws_hosts_but_redacts_account_identifying_ones() {
        let mut r = redactor().for_source();
        let public = "see https://docs.aws.amazon.com/IAM/latest/UserGuide/ and https://console.aws.amazon.com/iam and https://aws.amazon.com/premiumsupport/ and https://eu-west-1.console.aws.amazon.com/ec2";
        assert_eq!(r.redact(public), public, "public AWS hosts stay");
        // The other way: hosts that carry an account id or a company alias are redacted, in a URL and bare.
        let account = "123456789012";
        let private = [
            format!("https://{account}.signin.aws.amazon.com/console"),
            "https://acme-corp.signin.aws.amazon.com/console".to_string(),
            "https://d-1234567890.awsapps.com/start".to_string(),
            "https://acme.awsapps.com/start".to_string(),
            format!("https://{account}.dkr.ecr.eu-west-1.amazonaws.com/img"),
            format!("https://{account}.console.aws.amazon.com/x"),
        ];
        for text in &private {
            let out = r.redact(text);
            assert!(!out.contains(account), "{text} -> {out}");
            assert!(!out.contains("acme"), "{text} -> {out}");
            assert!(!out.contains("d-1234567890"), "{text} -> {out}");
            assert!(out.contains("<host-"), "{text} -> {out}");
        }
        // A host that merely ends like a public one is not one.
        let evil = ["docs", "aws", "amazon", "com", "acme-cloud", "net"].join(".");
        assert!(!r.redact(&format!("https://{evil}/x")).contains(&evil));
        // The report mode redacts every host, AWS's public ones included.
        let mut report = redactor();
        assert!(!report
            .redact("https://docs.aws.amazon.com/x")
            .contains("amazon.com"));
    }

    #[test]
    fn is_reserved_host_matches_exact_public_aws_hosts_not_every_subdomain() {
        for h in [
            "aws.amazon.com",
            "docs.aws.amazon.com",
            "console.aws.amazon.com",
            "us-east-1.console.aws.amazon.com",
            "signin.aws.amazon.com",
        ] {
            assert!(is_reserved_host(h), "{h} is public");
        }
        for h in [
            "123456789012.signin.aws.amazon.com",
            "acme.signin.aws.amazon.com",
            "123456789012.console.aws.amazon.com",
            "acme.awsapps.com",
            "d-1234567890.awsapps.com",
            "x.docs.aws.amazon.com",
            "docs.aws.amazon.com.evil.example.net.acme.io",
        ] {
            assert!(!is_reserved_host(h), "{h} is not public");
        }
    }
}
