//! Package scan: `.claude` is flagged as a real path segment only, never as the front of a `claude-` model id, including in a
//! binary whose string table holds both side by side.

use std::fs;
use std::path::Path;

use jobs_lint::package_scan::{has_claude_dir, scan_directory, scan_text};

fn hits(text: &str) -> usize {
    scan_text(Path::new("x"), text).len()
}

#[test]
fn real_claude_folder_segments_are_flagged() {
    for text in [
        r"C:\Users\example-user\.claude\settings.json",
        "/home/someone/.claude/projects",
        "~/.claude",
        "\".claude\"",
        ".claude/agents",
        "path = '.claude'",
    ] {
        assert!(has_claude_dir(text), "{text}");
        assert_eq!(hits(text), 1, "{text}");
    }
}

#[test]
fn model_ids_and_look_alikes_are_not_flagged() {
    for text in [
        "claude-sonnet-5.5",
        ".claude-haiku-4.5",
        "x.claude-sonnet",
        "|grok-4.7|claude-haiku-4.5|claude-sonnet-5.5|",
        "foo.claude/bar",
        ".claudex",
        "anthropic.claude-3",
        "",
    ] {
        assert!(!has_claude_dir(text), "{text}");
        assert_eq!(hits(text), 0, "{text}");
    }
}

include!("../support/scratch.rs");

#[test]
fn bytes_holding_both_flag_only_the_real_path() {
    let mut bytes = Vec::new();
    bytes.extend_from_slice(
        b"\x00\x7fELF junk .\x00claude-haiku-4.5\x00.claude-sonnet-5.5\x00model=claude-opus\n",
    );
    bytes.extend_from_slice(b"\xff\xfe config at C:/Users/example-user/.claude/settings.json \x00\n");
    let dir = scratch_register(
        std::env::temp_dir().join(format!("jobs-reg-scan-{}", std::process::id())),
    );
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("blob.bin"), &bytes).unwrap();
    let found = scan_directory(&dir);
    assert_eq!(found.len(), 1, "{found:?}");
    assert!(found[0].detail.contains(".claude"));
    // Without the real path the same binary is clean.
    fs::write(
        dir.join("blob.bin"),
        &bytes[..bytes.iter().position(|b| *b == 0xff).unwrap()],
    )
    .unwrap();
    assert!(scan_directory(&dir).is_empty());
    let _ = fs::remove_dir_all(&dir);
}
