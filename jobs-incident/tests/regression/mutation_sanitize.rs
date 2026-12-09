//! Mutation-killing tests for `sanitize.rs`: how far a redacted secret reaches (token runs, PEM blocks, overlapping
//! matches) and which host a URL is keyed by. Secrets are built at run time so this file holds no secret-shaped text.

use jobs_incident::sanitize::{KnownValues, Redactor};

fn redact(text: &str) -> String {
    Redactor::new(KnownValues::default()).redact(text)
}

fn github_token() -> String {
    format!("ghp_{}", "a1B2".repeat(9))
}

fn pem(body: &str) -> String {
    format!(
        "-----BEGIN {k}-----\n{body}\n-----END {k}-----",
        k = "PRIVATE KEY"
    )
}

#[test]
fn a_token_is_redacted_whole_and_its_surroundings_stay() {
    let t = github_token();
    assert_eq!(redact(&format!("token {t}.")), "token <secret-1>.");
    assert_eq!(redact(&format!("{t} next")), "<secret-1> next");
    assert_eq!(
        redact(&format!("a\u{e9} \"{t}\"")),
        "a\u{e9} \"<secret-1>\""
    );
}

#[test]
fn a_token_run_covers_dashes_and_underscores_but_stops_at_other_characters() {
    let pat = format!("github_pat_{}", "Ab_9".repeat(8));
    assert_eq!(redact(&format!("use {pat}, then")), "use <secret-1>, then");
    let slack = format!("xoxb-{}-{}", "1234567890", "abcdefghij");
    assert_eq!(redact(&format!("({slack})")), "(<secret-1>)");
    let google = format!("AIza{}", "Ab-_".repeat(9) + "Ab-");
    assert_eq!(redact(&format!("key={google}&x=1")), "key=<secret-1>&x=1");
}

#[test]
fn two_secrets_apart_get_two_placeholders_and_the_text_between_stays() {
    let a = github_token();
    let b = format!("sk-{}", "Zz9".repeat(8));
    assert_eq!(
        redact(&format!("first {a} and then {b} end")),
        "first <secret-1> and then <secret-2> end"
    );
    assert_eq!(redact(&format!("{a} {a}")), "<secret-1> <secret-1>");
}

#[test]
fn a_pem_block_is_redacted_through_its_end_marker_and_no_further() {
    let key = pem("MIIBVgIBADANBgkq");
    assert_eq!(
        redact(&format!("before\n{key}\nafter")),
        "before\n<secret-1>\nafter"
    );
    assert_eq!(redact(&format!("{key}tail")), "<secret-1>tail");
}

#[test]
fn a_token_that_runs_into_a_pem_block_is_one_secret() {
    let t = github_token();
    let key = pem("MIIBVgIBADANBgkq");
    assert_eq!(redact(&format!("x {t}{key} y")), "x <secret-1> y");
}

#[test]
fn a_secret_inside_a_pem_block_does_not_split_it() {
    let t = github_token();
    let key = pem(&format!("MIIB {t} CAQ"));
    assert_eq!(redact(&format!("a\n{key}\nb")), "a\n<secret-1>\nb");
}

#[test]
fn urls_are_keyed_by_their_host() {
    assert_eq!(
        redact("see https://alpha.example.test/a and https://beta.example.test/b?x=1"),
        "see <host-1> and <host-2>"
    );
    assert_eq!(
        redact("https://alpha.example.test/a then http://alpha.example.test:8080/b"),
        "<host-1> then <host-1>"
    );
    assert_eq!(
        redact("https://gamma.example.test#frag and https://delta.example.test"),
        "<host-1> and <host-2>"
    );
}
