//! E6 / M1 leak test: company values planted in every field a caller can fill
//! must not appear anywhere in the usage file on disk.

use jobs_record::{RawUsage, UsageStore};

include!("support/scratch.rs");

#[test]
fn planted_company_values_leave_zero_hits() {
    let dir = scratch_register(
        std::env::temp_dir().join(format!("jobs-usage-leak-{}", std::process::id())),
    );
    let _ = std::fs::remove_dir_all(&dir);
    let file = dir.join("usage.jsonl");
    let mut store = UsageStore::open(&file).unwrap();
    let plants = [
        "AcmeCorp",
        "acme-payments",
        "ghp_0123456789abcdef0123456789abcdef0123",
        "C:\\Users\\example-user\\AcmeCorp",
        "PROJ-4242",
        "secret-project-zephyr",
    ];
    for p in plants {
        store
            .record(&RawUsage {
                at: 10,
                tool: p,
                mode: p,
                repo: Some(&format!("https://github.com/{p}/{p}")),
                kind: p,
                outcome: p,
                correction: Some(p),
            })
            .unwrap();
    }
    // A legitimate event alongside them, to prove the file is not simply empty.
    store
        .record(&RawUsage {
            at: 11,
            tool: "jobs_reviewDraft",
            mode: "dev",
            repo: Some("AcmeCorp/payments"),
            kind: "pr_review",
            outcome: "ok",
            correction: Some("undo"),
        })
        .unwrap();
    let text = std::fs::read_to_string(&file).unwrap().to_ascii_lowercase();
    assert!(text.contains("jobs_reviewdraft"));
    let hits = [
        "acme",
        "ghp_",
        "jdoe",
        "proj-4242",
        "zephyr",
        "payments",
        "github.com",
        "users",
    ]
    .iter()
    .filter(|n| text.contains(**n))
    .count();
    assert_eq!(hits, 0, "leaked into usage.jsonl:\n{text}");
    let _ = std::fs::remove_dir_all(&dir);
}
