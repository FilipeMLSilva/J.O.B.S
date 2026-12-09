//! D7 check (the design notes Stage D): "Model input stays under the cap on
//! the fixture set". Every prompt in the set goes through the decorator; the
//! inner client records what it was actually handed.

use std::sync::Mutex;

use jobs_context::{ContextCap, ContextGuard, Scratchpad};
use jobs_guard::injection::fence_untrusted;
use jobs_pipeline::model_client::{ModelClient, ModelClientError};

struct Recorder(Mutex<Vec<String>>);
impl ModelClient for &Recorder {
    fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
        self.0.lock().unwrap().push(prompt.to_string());
        Ok("{\"ok\":true}".to_string())
    }
}

const FRAMING: &str = "You are the J.O.B.S story refiner. Use only the fenced data below.";
const CONTRACT: &str = "Respond with ONLY a single JSON object, no prose before or after.";

fn words(n: usize, seed: &str) -> String {
    (0..n)
        .map(|i| format!("{seed}{i}"))
        .collect::<Vec<_>>()
        .join(" ")
}

/// The fixture set: shapes the real prompt builders produce, at sizes from
/// "fits" to "absurd".
fn fixture_set() -> Vec<(&'static str, String)> {
    vec![
        (
            "small, fits",
            format!(
                "{FRAMING}\n\n<<<TICKET_START>>>\nfix the typo\n<<<TICKET_END>>>\n\n{CONTRACT}"
            ),
        ),
        (
            "one big hand-fenced block",
            format!(
                "{FRAMING}\n\n<<<TICKET_START>>>\n{}\n<<<TICKET_END>>>\n\n{CONTRACT}",
                words(20_000, "t")
            ),
        ),
        (
            "guard-fenced ticket plus comments plus docs",
            format!(
                "{FRAMING}\n\n{}\n\n{}\n\n{}\n\n{CONTRACT}",
                fence_untrusted("TICKET_DESCRIPTION", &words(9_000, "d")),
                fence_untrusted("COMMENTS", &words(30_000, "c")),
                fence_untrusted("DOC_PASSAGES", &words(4_000, "p")),
            ),
        ),
        ("many small blocks that add up", {
            let mut p = format!("{FRAMING}\n\n");
            for n in 0..40 {
                p.push_str(&format!(
                    "<<<DOC{n}_START>>>\n{}\n<<<DOC{n}_END>>>\n",
                    words(400, "x")
                ));
            }
            p.push_str(CONTRACT);
            p
        }),
        (
            "no fences at all",
            format!("{FRAMING} {} {CONTRACT}", words(40_000, "u")),
        ),
        (
            "multibyte",
            format!(
                "{FRAMING}\n\n<<<TICKET_START>>>\n{}\n<<<TICKET_END>>>\n\n{CONTRACT}",
                "é漢字🙂".repeat(15_000)
            ),
        ),
        (
            "unterminated fence",
            format!(
                "{FRAMING}\n\n<<<TICKET_START>>>\n{}\n\n{CONTRACT}",
                words(20_000, "z")
            ),
        ),
        (
            "oversized framing, tiny data",
            format!(
                "{}\n\n<<<TICKET_START>>>\nshort\n<<<TICKET_END>>>\n\n{CONTRACT}",
                words(20_000, "f")
            ),
        ),
    ]
}

include!("support/scratch.rs");

#[test]
fn every_model_input_in_the_fixture_set_stays_under_the_cap_with_the_note() {
    for cap_chars in [2_000usize, 8_000, 24_000] {
        let rec = Recorder(Mutex::new(Vec::new()));
        let guard = ContextGuard::new(ContextCap::chars(cap_chars), "run-fixture");
        let model = guard.model(&rec);
        let set = fixture_set();
        for (label, prompt) in &set {
            let original = prompt.chars().count();
            model.complete(prompt).unwrap();
            let sent = rec.0.lock().unwrap().last().unwrap().clone();
            let n = sent.chars().count();
            assert!(n <= cap_chars, "[{label}] cap {cap_chars}: sent {n} chars");
            if original > cap_chars {
                assert!(
                    sent.starts_with("[J.O.B.S context cap:"),
                    "[{label}] no dropped-content note"
                );
                assert!(sent.contains("omitted"), "[{label}] no omission marker");
            } else {
                assert_eq!(
                    &sent, prompt,
                    "[{label}] a prompt that fits must be untouched"
                );
            }
            // The output contract is the last thing the model reads, whatever was cut.
            if label != &"oversized framing, tiny data" || cap_chars > 2_000 {
                assert!(
                    sent.ends_with(CONTRACT),
                    "[{label}] contract lost at cap {cap_chars}"
                );
            }
        }
        assert_eq!(guard.calls() as usize, set.len());
        assert!(guard.largest_sent_chars() <= cap_chars);
        assert!(guard.trimmed_calls() >= 5);

        // Scratchpad: what was dropped is on record, per call, without the text.
        let pad = guard.scratchpad();
        assert!(pad.dropped_count() >= guard.trimmed_calls() as usize);
        assert!(pad.summary().contains("context cap dropped content"));
        assert!(
            !pad.summary().contains("t19999"),
            "dropped text must not be stored"
        );
        let dir = scratch_register(std::env::temp_dir().join(format!(
            "jobs-ctx-pad-fx-{}-{cap_chars}",
            std::process::id()
        )));
        guard.save_in(&dir).unwrap();
        assert_eq!(Scratchpad::load(&dir, "run-fixture").unwrap(), pad);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[test]
fn a_token_cap_is_enforced_in_characters() {
    let rec = Recorder(Mutex::new(Vec::new()));
    let guard = ContextGuard::new(ContextCap::tokens(1_000), "run-tokens");
    let model = guard.model(&rec);
    model.complete(&fixture_set()[2].1).unwrap();
    assert!(rec.0.lock().unwrap()[0].chars().count() <= 4_000);
}

#[test]
fn zero_means_unlimited_and_passes_everything_through() {
    let rec = Recorder(Mutex::new(Vec::new()));
    let guard = ContextGuard::new(ContextCap::chars(0), "run-unlimited");
    let model = guard.model(&rec);
    let p = fixture_set()[4].1.clone();
    model.complete(&p).unwrap();
    assert_eq!(rec.0.lock().unwrap()[0], p);
    assert_eq!(guard.trimmed_calls(), 0);
}
