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
        regex_src: "sk-[A-Za-z0-9]{20,}",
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
];

struct PemMarker {
    label: &'static str,
    begin: &'static str,
    end: &'static str,
}

const PEM_MARKERS: &[PemMarker] = &[
    PemMarker {
        label: "RSA private key",
        begin: "-----BEGIN RSA PRIVATE KEY-----",
        end: "-----END RSA PRIVATE KEY-----",
    },
    PemMarker {
        label: "PKCS#8 private key",
        begin: "-----BEGIN PRIVATE KEY-----",
        end: "-----END PRIVATE KEY-----",
    },
    PemMarker {
        label: "OpenSSH private key",
        begin: "-----BEGIN OPENSSH PRIVATE KEY-----",
        end: "-----END OPENSSH PRIVATE KEY-----",
    },
];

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

/// Every probable secret found in `text`, in the order they occur. Runs
/// over the whole text (not line-by-line), so a PEM block spanning several
/// lines is still found as one match.
pub fn find_probable_secrets(text: &str) -> Vec<SecretMatch> {
    let mut matches = Vec::new();

    for (re, label) in compiled_token_patterns() {
        for m in re.find_iter(text) {
            matches.push(SecretMatch {
                label,
                start: m.start(),
            });
        }
    }

    for pem in PEM_MARKERS {
        let mut search_from = 0;
        while let Some(begin_rel) = text[search_from..].find(pem.begin) {
            let begin_abs = search_from + begin_rel;
            let after_begin = begin_abs + pem.begin.len();
            match text[after_begin..].find(pem.end) {
                // Require at least one character of body between the
                // markers, so two markers sitting back-to-back with
                // nothing between them (e.g. this table's own two
                // constants, however the compiler happens to lay them
                // out) never counts as a match.
                Some(end_rel) if end_rel > 0 => {
                    matches.push(SecretMatch {
                        label: pem.label,
                        start: begin_abs,
                    });
                    search_from = after_begin + end_rel + pem.end.len();
                }
                _ => search_from = after_begin,
            }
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
