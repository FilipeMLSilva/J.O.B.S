//! Secret-shaped pattern scanning. Used by the package scan (`jobs-lint`,
//! via this crate) and, from B1 (the design notes) on, by a pre-PR runtime
//! scan `jobs-core` runs directly.
//!
//! Deliberately full-token-shape matching, not a bare-prefix
//! `.contains()`: a GitHub token is `ghp_` plus exactly 36 alphanumeric
//! characters, an AWS access key id is `AKIA` plus exactly 16, and so on.
//! This is *not* just tighter matching for its own sake — it's what stops
//! this module's own pattern table from tripping the scan the moment
//! something statically links this crate. The old shape kept just the
//! prefixes (`"ghp_"`, `"AKIA"`, ...) as the literal strings to search for,
//! which meant those exact bytes, sitting in this crate's own rodata once
//! compiled in, satisfied the check on sight — a scanner matching its own
//! pattern table. A prefix alone can never satisfy a pattern that also
//! requires N more characters of a specific shape immediately after it,
//! because the regex source text right after the prefix is regex syntax
//! (`[A-Za-z0-9]{36}`), not 36 alphanumeric characters.
//!
//! The PEM patterns need the same guarantee for a different reason: a
//! naive single regex literal like
//! `"-----BEGIN...-----[\s\S]+?-----END...-----"` would have real
//! characters (the regex metacharacters themselves) sitting between its own
//! BEGIN and END markers once compiled into a binary's rodata, which *is*
//! enough to satisfy "at least one character of body" — a private key
//! detector that flags itself. So PEM markers are matched by plain
//! substring search over two independently-stored constants (`begin`,
//! `end`), or forbidding a zero-width body, so neither the source file nor
//! the two markers sitting anywhere in a compiled binary's rodata can
//! satisfy the check on their own.

use std::sync::OnceLock;

use regex::Regex;

/// One match: which kind of secret, and where its match starts (byte
/// offset into the text that was scanned).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SecretMatch {
    pub label: &'static str,
    pub start: usize,
}

struct TokenPattern {
    label: &'static str,
    regex_src: &'static str,
}

/// Quantified token shapes: a prefix plus an exact-or-minimum run of
/// characters of a specific class. Each `regex_src` is written so the
/// prefix, taken alone (as it sits in this constant table once compiled),
/// cannot satisfy its own pattern — see the module doc.
const TOKEN_PATTERNS: &[TokenPattern] = &[
    TokenPattern {
        label: "GitHub personal access token",
        regex_src: "ghp_[A-Za-z0-9]{36}",
    },
    TokenPattern {
        label: "GitHub OAuth token",
        regex_src: "gho_[A-Za-z0-9]{36}",
    },
    TokenPattern {
        label: "GitHub server-to-server token",
        regex_src: "ghs_[A-Za-z0-9]{36}",
    },
    TokenPattern {
        label: "GitHub refresh token",
        regex_src: "ghr_[A-Za-z0-9]{36}",
    },
    TokenPattern {
        label: "GitHub fine-grained personal access token",
        regex_src: "github_pat_[A-Za-z0-9_]{20,}",
    },
    TokenPattern {
        label: "OpenAI/Stripe-style secret key",
        regex_src: "sk-[A-Za-z0-9_-]{20,}",
    },
    TokenPattern {
        label: "Slack token",
        regex_src: "xox[baprs]-[A-Za-z0-9-]{10,}",
    },
    TokenPattern {
        label: "AWS access key id",
        regex_src: "AKIA[A-Z0-9]{16}",
    },
    TokenPattern {
        label: "AWS temporary access key id",
        regex_src: "ASIA[A-Z0-9]{16}",
    },
    TokenPattern {
        label: "Google API key",
        regex_src: "AIza[A-Za-z0-9_-]{35}",
    },
    TokenPattern {
        label: "JSON Web Token",
        regex_src: r"eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*",
    },
    TokenPattern {
        label: "Azure connection-string key",
        regex_src: r"(?:AccountKey|SharedAccessKey)=[A-Za-z0-9+/=]{20,}",
    },
    TokenPattern {
        label: "GCP service-account private_key",
        regex_src: r#""private_key"\s*:\s*"[^"]{20,}""#,
    },
];

fn pem_header_regex() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    CELL.get_or_init(|| {
        Regex::new(r"-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY-----").expect("pem regex is valid")
    })
}

fn compiled_token_patterns() -> &'static [(Regex, &'static str)] {
    static CELL: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    CELL.get_or_init(|| {
        TOKEN_PATTERNS
            .iter()
            .map(|p| {
                (
                    Regex::new(p.regex_src).expect("secret pattern regex is valid"),
                    p.label,
                )
            })
            .collect()
    })
}

/// `password = "..."`, `secret: ...`, `api_key=...` style assignments. The
/// value is captured and judged in `is_real_assignment_value`.
fn assignment_regex() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    CELL.get_or_init(|| {
        Regex::new(
            r#"(?i)(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)[A-Za-z0-9_-]{0,20}["']?\s*(?::=|=>|:|=)\s*(?:"([^"\s{}$<>]{8,})"|'([^'\s{}$<>]{8,})'|([A-Za-z0-9/+_.~=-]{12,}))"#,
        )
        .expect("assignment regex is valid")
    })
}

fn is_real_assignment_value(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    const PLACEHOLDERS: &[&str] = &[
        "example",
        "placeholder",
        "changeme",
        "change_me",
        "your",
        "xxxx",
        "****",
        "redacted",
        "dummy",
        "sample",
        "env",
        "todo",
        "password",
        "secret",
    ];
    if PLACEHOLDERS.iter().any(|p| lower.contains(p)) {
        return false;
    }
    let first = value.chars().next().unwrap_or(' ');
    if value.chars().all(|c| c == first) {
        return false;
    }
    looks_like_secret_data(value)
}

/// True when `value` looks like secret DATA rather than code or prose: 8+ characters, no whitespace, not a path / URL-ish
/// value / dotted identifier, not an ALL_CAPS env-var name, not a letters-only camelCase or kebab-case identifier, and a mix
/// of character classes (letters and digits, or 16+ characters with mixed case or symbols).
fn looks_like_secret_data(value: &str) -> bool {
    if value.chars().count() < 8 || value.chars().any(char::is_whitespace) {
        return false;
    }
    if value.contains('/') || value.contains('\\') {
        return false;
    }
    // `word.word` (dotted identifier, file name, domain).
    if value.contains('.')
        && value.split('.').all(|p| {
            !p.is_empty()
                && p.chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        })
    {
        return false;
    }
    // ALL_CAPS env-var name.
    if value
        .chars()
        .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        && value.chars().any(|c| c.is_ascii_uppercase())
        && !value.chars().any(|c| c.is_ascii_digit())
    {
        return false;
    }
    let letters = value.chars().any(|c| c.is_ascii_alphabetic());
    let digits = value.chars().any(|c| c.is_ascii_digit());
    // Letters-only identifiers (camelCase, kebab-case, snake_case, plain words).
    if !digits
        && value
            .chars()
            .all(|c| c.is_ascii_alphabetic() || c == '-' || c == '_')
    {
        return false;
    }
    let upper = value.chars().any(|c| c.is_ascii_uppercase());
    let lower = value.chars().any(|c| c.is_ascii_lowercase());
    let symbols = value.chars().any(|c| !c.is_ascii_alphanumeric());
    (letters && digits) || (value.chars().count() >= 16 && ((upper && lower) || symbols))
}

/// Every probable secret found in `text`, in the order they occur. Runs
/// over the whole text (not line-by-line), so a PEM block spanning several
/// lines is still found as one match.
pub fn find_probable_secrets(text: &str) -> Vec<SecretMatch> {
    let mut matches = Vec::new();

    let mut spans: Vec<(usize, usize)> = Vec::new();
    for (re, label) in compiled_token_patterns() {
        for m in re.find_iter(text) {
            spans.push((m.start(), m.end()));
            matches.push(SecretMatch {
                label,
                start: m.start(),
            });
        }
    }

    // Any `<BEGIN> [KIND ]PRIVATE KEY` header with a non-empty body and the
    // matching END marker (EC, DSA, ENCRYPTED, RSA, OPENSSH, plain PKCS#8, ...).
    let mut search_from = 0;
    while let Some(h) = pem_header_regex().captures_at(text, search_from) {
        let whole = h.get(0).expect("group 0 exists");
        let kind = h.get(1).map_or("", |k| k.as_str());
        let end_marker = format!("-----END {kind}PRIVATE KEY-----");
        let after_begin = whole.end();
        match text[after_begin..].find(&end_marker) {
            // Two markers back-to-back (e.g. this table's own constants) never count.
            Some(end_rel) if end_rel > 0 => {
                let label = match kind {
                    "RSA " => "RSA private key",
                    "" => "PKCS#8 private key",
                    "OPENSSH " => "OpenSSH private key",
                    _ => "Private key (PEM)",
                };
                let end_abs = after_begin + end_rel + end_marker.len();
                spans.push((whole.start(), end_abs));
                matches.push(SecretMatch {
                    label,
                    start: whole.start(),
                });
                search_from = end_abs;
            }
            _ => search_from = after_begin,
        }
    }

    for caps in assignment_regex().captures_iter(text) {
        let Some(value) = caps
            .get(1)
            .or(caps.get(2))
            .or(caps.get(3))
            .map(|m| m.as_str())
        else {
            continue;
        };
        let start = caps.get(0).map_or(0, |m| m.start());
        // A token already reported inside this assignment is not reported twice.
        let covered = spans
            .iter()
            .any(|&(s, e)| s >= start && s < start + caps[0].len() && e > s);
        if !covered && is_real_assignment_value(value) {
            matches.push(SecretMatch {
                label: "Credential assignment",
                start,
            });
        }
    }

    matches.sort_by_key(|m| m.start);
    matches
}

/// True if `text` contains anything that looks like a credential.
pub fn contains_probable_secret(text: &str) -> bool {
    !find_probable_secrets(text).is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_a_full_shape_github_token() {
        let token = format!("ghp_{}", "A".repeat(36));
        assert!(contains_probable_secret(&format!("token = \"{token}\"")));
    }

    #[test]
    fn a_bare_prefix_alone_is_not_a_match() {
        // The exact failure mode this module exists to avoid: a short
        // prefix, with nothing after it, must never itself count as a
        // secret — otherwise this table's own literal strings would flag
        // themselves the moment they're compiled into a binary.
        assert!(!contains_probable_secret("ghp_"));
        assert!(!contains_probable_secret("AKIA"));
        assert!(!contains_probable_secret("just the word AKIA on its own"));
    }

    #[test]
    fn a_too_short_token_body_is_not_a_match() {
        assert!(!contains_probable_secret("ghp_deadbeefdeadbeefdeadbeef"));
    }

    #[test]
    fn detects_an_aws_access_key_id() {
        assert!(contains_probable_secret("AKIAABCDEFGHIJKLMNOP"));
    }

    #[test]
    fn labels_what_it_found() {
        let token = format!("AKIA{}", "B".repeat(16));
        let matches = find_probable_secrets(&token);
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].label, "AWS access key id");
    }

    #[test]
    fn finds_multiple_distinct_secrets_in_one_blob() {
        let gh = format!("ghp_{}", "C".repeat(36));
        let aws = format!("AKIA{}", "D".repeat(16));
        let text = format!("{gh} and also {aws}");
        assert_eq!(find_probable_secrets(&text).len(), 2);
    }

    #[test]
    fn clean_text_has_no_secrets() {
        assert!(find_probable_secrets("just a normal log line").is_empty());
    }

    #[test]
    fn detects_a_multiline_pem_block() {
        let text = "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJB\n-----END RSA PRIVATE KEY-----";
        let matches = find_probable_secrets(text);
        assert!(matches.iter().any(|m| m.label == "RSA private key"));
    }

    #[test]
    fn pem_markers_with_no_body_between_them_are_not_a_match() {
        // The exact self-match trap this module's PEM logic is built to
        // avoid: the two markers with nothing between them.
        let text = "-----BEGIN RSA PRIVATE KEY----------END RSA PRIVATE KEY-----";
        assert!(find_probable_secrets(text).is_empty());
    }

    #[test]
    fn a_lone_pem_begin_marker_is_not_a_match() {
        assert!(find_probable_secrets("-----BEGIN RSA PRIVATE KEY-----").is_empty());
    }

    // Review-fix rules. Fake values are assembled at runtime or with concat!
    // so this file does not trip secret sweeps.
    #[test]
    fn detects_hyphenated_sk_keys() {
        let key = format!("{}{}", "sk-ant-api03-", "Ab1_".repeat(8));
        assert!(contains_probable_secret(&key));
        let key = format!("{}{}", "sk-proj-", "Zy9-".repeat(8));
        assert!(contains_probable_secret(&key));
    }

    #[test]
    fn detects_any_private_key_header() {
        for kind in ["EC ", "DSA ", "ENCRYPTED ", "RSA ", ""] {
            let text = format!(
                "{}{kind}{}\nMIIBfake\n{}{kind}{}",
                concat!("-----BEG", "IN "),
                "PRIVATE KEY-----",
                "-----END ",
                "PRIVATE KEY-----"
            );
            assert!(contains_probable_secret(&text), "kind {kind:?}");
        }
    }

    #[test]
    fn detects_credential_assignments() {
        for text in [
            concat!("pass", "word = \"hunter2hunter2\""),
            concat!("sec", "ret: \"abcd1234efgh\""),
            concat!("api", "_key=a1b2c3d4e5f6g7h8"),
            concat!("\"client_", "secret\": \"s3cr3tvalue99\""),
        ] {
            assert!(contains_probable_secret(text), "{text}");
        }
    }

    #[test]
    fn ordinary_code_shapes_assigned_to_secret_named_keys_pass() {
        for text in [
            "jobs_secretScan: 'read.worktree'",
            "jobs_setupSecret: 'ungranted'",
            "\"jobs.servicenow.setClientSecret\": \"servicenow/vscodeServiceNow.ts\"",
            "secrets: 'NPM_TOKEN'",
            "secret: \"dir\\\\temp\\\\vault.json\"",
            "secret: 'https-proxy-config'",
            "secret: 'someCamelCaseName'",
            "SecretAccessKey: 'wJalrXUtnFEMI'",
            "api_key = \"v1.2.3-beta.4\"",
        ] {
            assert!(!contains_probable_secret(text), "{text}");
        }
    }

    #[test]
    fn detects_a_jwt() {
        let jwt = format!(
            "{}.{}.{}",
            "eyJhbGciOiJIUzI1", "eyJzdWIiOiIxMjM0NTY3", "sig_fake-123"
        );
        assert!(contains_probable_secret(&format!("Bearer {jwt}")));
    }

    #[test]
    fn detects_azure_connection_string_keys() {
        let a = format!("{}{}", "AccountKey=", "QWJjZGVmZ2hpamtsbW5vcHFy+/==");
        let s = format!("{}{}", "SharedAccessKey=", "QWJjZGVmZ2hpamtsbW5vcHFy");
        assert!(contains_probable_secret(&a));
        assert!(contains_probable_secret(&s));
    }

    #[test]
    fn detects_gcp_service_account_private_key() {
        let text = format!(
            "{{\"{}\": \"{}\"}}",
            "private_key", "fakefakefakefakefakefake\\nfake"
        );
        assert!(contains_probable_secret(&text));
    }

    #[test]
    fn ordinary_code_and_prose_about_passwords_pass() {
        for text in [
            "Enter your password to continue.",
            "let password = read_password();",
            "password: String,",
            "fn check(password: &str, secret: &Secret) {}",
            "the api_key field is optional",
            "password = \"{}\"",
            "secret: administrator-approved",
            "password = \"changeme-example\"",
            "token = next_token",
            "max_tokens = 4096",
            "sk-short",
            "eyJ is a prefix",
        ] {
            assert!(!contains_probable_secret(text), "{text}");
        }
    }

    /// M0b (J.O.B.S A7 cleanup): the secret shapes exist twice — this
    /// module and the TS mirror at `extension/src/record/masking.ts` — so
    /// both sides run against one shared test-vector file
    /// (`guard-fixtures/secret-vectors.json`) instead of each keeping its
    /// own examples. If a pattern changes on one side without the other,
    /// this test (and masking.test.ts's matching one) is what catches the
    /// drift, not a human remembering to keep two tables in sync.
    #[test]
    fn matches_the_shared_secret_vectors() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("jobs-guard has a parent directory")
            .join("guard-fixtures")
            .join("secret-vectors.json");
        // guard-fixtures is left out of the shipped source copy by design (its planted samples cannot pass the package scan,
        // SOURCE-NOTES.md): there this test says so and does nothing; in the lab it runs in full.
        if !path.exists() {
            eprintln!(
                "skipped: {} is not in this source copy (guard-fixtures is left out by design)",
                path.display()
            );
            return;
        }
        let raw = std::fs::read_to_string(&path)
            .unwrap_or_else(|err| panic!("reading {}: {err}", path.display()));
        let parsed: serde_json::Value =
            serde_json::from_str(&raw).expect("secret-vectors.json is valid JSON");

        let matches = parsed["matches"].as_array().expect("'matches' is an array");
        let not_matches = parsed["not_matches"]
            .as_array()
            .expect("'not_matches' is an array");

        let mut matched = 0;
        for row in matches {
            let text = row["text"].as_str().expect("vector 'text' is a string");
            let label = row["label"].as_str().unwrap_or("<unlabeled>");
            assert!(
                contains_probable_secret(text),
                "expected a secret to be detected in vector '{label}': {text:?}"
            );
            matched += 1;
        }

        let mut clean = 0;
        for row in not_matches {
            let text = row["text"].as_str().expect("vector 'text' is a string");
            let label = row["label"].as_str().unwrap_or("<unlabeled>");
            assert!(
                !contains_probable_secret(text),
                "expected no secret to be detected in vector '{label}': {text:?}"
            );
            clean += 1;
        }

        // Belt-and-braces count check, printed so `cargo test -- --nocapture`
        // reports exactly how many shared vectors this run exercised.
        println!(
            "jobs-guard shared secret vectors: {matched} matches, {clean} not_matches (from {})",
            path.display()
        );
        assert!(
            matched > 0 && clean > 0,
            "the shared vector file must not be empty on either side"
        );
    }
}
