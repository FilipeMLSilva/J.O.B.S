//! Mutant-killing tests for jobs-guard (mutation/REPORT.md): the names the bridge and the reports print, and the
//! offsets the secret scan reports when a text holds more than one PEM block.

use jobs_guard::secrets::find_probable_secrets;
use jobs_guard::{Mode, Tool};

#[test]
fn mode_names_are_the_wire_names() {
    assert_eq!(Mode::Dev.as_str(), "dev");
    assert_eq!(Mode::Po.as_str(), "po");
    assert_eq!(Mode::Dev.to_string(), "dev");
    assert_eq!(format!("{}", Mode::Po), "po");
}

#[test]
fn tool_display_is_the_wire_name() {
    assert_eq!(Tool::PrMerge.to_string(), "pr_merge");
    assert_eq!(format!("{}", Tool::RepoWrite), "repo_write");
}

fn pem(kind: &str, body: &str) -> String {
    format!("-----BEGIN {kind}-----\n{body}\n-----END {kind}-----")
}

#[test]
fn two_pem_blocks_are_each_reported_at_their_own_start() {
    let first = pem("RSA PRIVATE KEY", "AAAA");
    let second = pem("RSA PRIVATE KEY", "BBBB");
    let text = format!("lead {first} middle {second} tail");
    let found = find_probable_secrets(&text);
    assert_eq!(found.len(), 2);
    assert_eq!(found[0].start, "lead ".len());
    assert_eq!(
        found[1].start,
        "lead ".len() + first.len() + " middle ".len()
    );
}

#[test]
fn a_block_after_an_empty_marker_pair_is_still_found() {
    // The empty pair is skipped, and the search must resume after its begin marker, not before or inside it.
    let empty = "-----BEGIN PRIVATE KEY----------END PRIVATE KEY-----";
    let real = pem("PRIVATE KEY", "CCCC");
    let text = format!("x{empty}y{real}");
    let found = find_probable_secrets(&text);
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].start, 1 + empty.len() + 1);
}

#[test]
fn different_key_kinds_in_one_text_are_ordered_by_position() {
    let a = pem("OPENSSH PRIVATE KEY", "DDDD");
    let b = pem("RSA PRIVATE KEY", "EEEE");
    let found = find_probable_secrets(&format!("{a}\n{b}"));
    assert_eq!(
        found.iter().map(|m| m.label).collect::<Vec<_>>(),
        ["OpenSSH private key", "RSA private key"]
    );
    assert_eq!(found[1].start, a.len() + 1);
}

#[test]
fn a_begin_marker_inside_a_block_does_not_start_a_second_match() {
    // One block whose body ends with another begin marker: the scan resumes after the END marker, not inside the body.
    let begin = "-----BEGIN RSA PRIVATE KEY-----";
    let text = format!("{begin}\nA{begin}-----END RSA PRIVATE KEY-----");
    assert_eq!(find_probable_secrets(&text).len(), 1);
    let text = format!("{begin}A{begin}\n-----END RSA PRIVATE KEY-----tail");
    assert_eq!(find_probable_secrets(&text).len(), 1);
}
