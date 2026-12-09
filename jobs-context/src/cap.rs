//! D7 context cap. [`ContextGuard::model`] wraps a `ModelClient` at
//! construction (the seam jobs-trace's recorder and jobs-audit's budget guard
//! already use), so no pipeline code changes: every prompt that reaches the
//! wrapped client is at most the cap, in characters.
//!
//! Trimming is by priority, read off the prompt's own structure. A prompt is
//! the system framing and output contract (highest priority, kept) around
//! fenced untrusted data blocks (`<<<LABEL_START>>> ... <<<LABEL_END>>>`,
//! the shape jobs-guard's `fence_untrusted` and the pipelines' prompt builders
//! emit). Only the data blocks are trimmed, largest first, each keeping its
//! head and tail with an omission marker in the middle; the framing and
//! contract are touched only when the data blocks alone cannot make it fit.
//! The prompt then opens with a note saying what was trimmed, and the run's
//! scratchpad records it.
//!
//! Tokens are not measured (`vscode.lm` has no offline tokenizer); a token cap
//! is converted to characters at [`CHARS_PER_TOKEN`] and the cap is
//! enforced in characters, the unit that can be counted.

use std::path::Path;
use std::sync::{Arc, Mutex};

use jobs_pipeline::model_client::{ModelClient, ModelClientError};

use crate::scratchpad::{scratchpad_dir, Scratchpad};

pub const DEFAULT_MAX_CONTEXT_CHARS: usize = 48_000;
/// A cap below this is raised to it: the note and the markers need room.
pub const MIN_CAP_CHARS: usize = 512;
pub const CHARS_PER_TOKEN: usize = 4;
/// A data block is never trimmed below this many characters (marker included).
const BODY_FLOOR: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContextCap {
    /// 0 = unlimited.
    pub max_chars: usize,
}

impl Default for ContextCap {
    fn default() -> Self {
        Self::chars(DEFAULT_MAX_CONTEXT_CHARS)
    }
}

impl ContextCap {
    pub fn chars(n: usize) -> Self {
        Self { max_chars: n }
    }
    pub fn tokens(n: usize) -> Self {
        Self {
            max_chars: n.saturating_mul(CHARS_PER_TOKEN),
        }
    }
    /// The limit actually enforced, or `None` for unlimited.
    pub fn effective(&self) -> Option<usize> {
        (self.max_chars > 0).then(|| self.max_chars.max(MIN_CAP_CHARS))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DroppedItem {
    pub label: String,
    pub original_chars: usize,
    pub kept_chars: usize,
    pub omitted_chars: usize,
    /// FNV-1a of the original block, so a dropped item can be matched later
    /// without keeping its text.
    pub hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Capped {
    pub text: String,
    pub dropped: Vec<DroppedItem>,
    pub original_chars: usize,
    pub final_chars: usize,
}

impl Capped {
    pub fn trimmed(&self) -> bool {
        !self.dropped.is_empty()
    }
}

pub fn fnv_hex(s: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

fn count(s: &str) -> usize {
    s.chars().count()
}

fn head_chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

fn tail_chars(s: &str, n: usize) -> String {
    let total = count(s);
    s.chars().skip(total.saturating_sub(n)).collect()
}

enum Seg {
    Text(String),
    Data { label: String, body: String },
}

fn parse(prompt: &str) -> Vec<Seg> {
    let mut segs = Vec::new();
    let mut text = String::new();
    let mut rest = prompt;
    loop {
        let Some(i) = rest.find("<<<") else {
            text.push_str(rest);
            break;
        };
        let after = &rest[i + 3..];
        let Some(j) = after.find(">>>") else {
            text.push_str(rest);
            break;
        };
        let inner = &after[..j];
        let marker_end = i + 3 + j + 3;
        let mut consumed = false;
        if let Some(base) = inner.strip_suffix("_START") {
            if !inner.contains('\n') && !inner.contains('<') {
                let end_marker = format!("<<<{base}_END>>>");
                let from = &rest[marker_end..];
                if let Some(k) = from.find(&end_marker) {
                    text.push_str(&rest[..marker_end]);
                    segs.push(Seg::Text(std::mem::take(&mut text)));
                    segs.push(Seg::Data {
                        label: base.to_string(),
                        body: from[..k].to_string(),
                    });
                    text.push_str(&end_marker);
                    rest = &from[k + end_marker.len()..];
                    consumed = true;
                }
            }
        }
        if !consumed {
            text.push_str(&rest[..marker_end]);
            rest = &rest[marker_end..];
        }
    }
    segs.push(Seg::Text(text));
    segs
}

fn marker(omitted: usize) -> String {
    format!("\n[... {omitted} characters omitted by the J.O.B.S context cap ...]\n")
}

/// Shrink `s` to about `target` characters (marker included), keeping the
/// head (70%) and the tail (30%). `None` when that would not make it shorter.
fn shrink(s: &str, target: usize) -> Option<(String, usize)> {
    let n = count(s);
    if n <= target {
        return None;
    }
    let budget = target.saturating_sub(count(&marker(n)));
    let head = budget * 7 / 10;
    let tail = budget - head;
    let omitted = n - head - tail;
    let out = format!(
        "{}{}{}",
        head_chars(s, head),
        marker(omitted),
        tail_chars(s, tail)
    );
    (count(&out) < n).then_some((out, omitted))
}

fn note_for(max: usize, dropped: &[DroppedItem]) -> String {
    let mut parts: Vec<String> = dropped
        .iter()
        .take(5)
        .map(|d| {
            format!(
                "{}: {} -> {} chars",
                d.label, d.original_chars, d.kept_chars
            )
        })
        .collect();
    if dropped.len() > 5 {
        parts.push(format!("and {} more", dropped.len() - 5));
    }
    format!(
        "[J.O.B.S context cap: this input exceeded {max} characters and was trimmed ({}). \
         Content marked as omitted is not available; say so rather than guessing at it.]",
        parts.join("; ")
    )
}

/// Make `prompt` fit in `max_chars` characters (raised to [`MIN_CAP_CHARS`]).
/// A prompt already within the cap is returned unchanged.
pub fn cap_prompt(prompt: &str, max_chars: usize) -> Capped {
    let max = max_chars.max(MIN_CAP_CHARS);
    let total = count(prompt);
    if total <= max {
        return Capped {
            text: prompt.to_string(),
            dropped: Vec::new(),
            original_chars: total,
            final_chars: total,
        };
    }

    let mut segs = parse(prompt);
    let mut dropped: Vec<DroppedItem> = Vec::new();
    let body_lens: Vec<usize> = segs
        .iter()
        .filter_map(|s| match s {
            Seg::Data { body, .. } => Some(count(body)),
            _ => None,
        })
        .collect();
    let reserve = 200 + 100 * body_lens.len().min(5);
    let excess = total.saturating_sub(max.saturating_sub(reserve));

    if !body_lens.is_empty() {
        let cut =
            |level: usize| -> usize { body_lens.iter().map(|l| l.saturating_sub(level)).sum() };
        // The largest level at which the data blocks still give up at least
        // `excess` characters (water-filling: the biggest blocks come down first).
        let mut lo = BODY_FLOOR;
        let mut hi = body_lens
            .iter()
            .copied()
            .max()
            .unwrap_or(BODY_FLOOR)
            .max(BODY_FLOOR);
        while lo < hi {
            let mid = (lo + hi).div_ceil(2);
            if cut(mid) >= excess {
                lo = mid;
            } else {
                hi = mid - 1;
            }
        }
        for seg in segs.iter_mut() {
            if let Seg::Data { label, body } = seg {
                if let Some((new_body, omitted)) = shrink(body, lo) {
                    dropped.push(DroppedItem {
                        label: label.clone(),
                        original_chars: count(body),
                        kept_chars: count(&new_body),
                        omitted_chars: omitted,
                        hash: fnv_hex(body),
                    });
                    *body = new_body;
                }
            }
        }
    }

    let mut body_text: String = segs
        .iter()
        .map(|s| match s {
            Seg::Text(t) => t.as_str(),
            Seg::Data { body, .. } => body.as_str(),
        })
        .collect();
    let mut note = if dropped.is_empty() {
        String::new()
    } else {
        note_for(max, &dropped)
    };

    // Last resort: the data blocks at their floor still do not fit, or there
    // were none. Elide the middle of the whole prompt, which keeps the opening
    // framing and the closing output contract.
    let mut guard = 0;
    while count(&note) + 2 + count(&body_text) > max && guard < 6 {
        guard += 1;
        let before = count(&body_text);
        let est_note = if note.is_empty() {
            260
        } else {
            count(&note) + 120
        };
        let allowed = max.saturating_sub(est_note + 2 + 20 * guard);
        let Some((shrunk, omitted)) = shrink(&body_text, allowed) else {
            break;
        };
        if guard == 1 {
            dropped.push(DroppedItem {
                label: "(whole prompt, framing included)".to_string(),
                original_chars: before,
                kept_chars: count(&shrunk),
                omitted_chars: omitted,
                hash: fnv_hex(&body_text),
            });
        } else if let Some(last) = dropped.last_mut() {
            last.kept_chars = count(&shrunk);
            last.omitted_chars += omitted;
        }
        body_text = shrunk;
        note = note_for(max, &dropped);
    }

    let text = if note.is_empty() {
        body_text
    } else {
        format!("{note}\n\n{body_text}")
    };
    let final_chars = count(&text);
    Capped {
        text,
        dropped,
        original_chars: total,
        final_chars,
    }
}

struct State {
    cap: ContextCap,
    pad: Scratchpad,
    calls: u64,
    trimmed_calls: u64,
    largest_sent: usize,
}

/// One run's context cap and scratchpad. Clone freely; clones share state.
#[derive(Clone)]
pub struct ContextGuard {
    state: Arc<Mutex<State>>,
}

impl ContextGuard {
    pub fn new(cap: ContextCap, run_id: &str) -> Self {
        Self {
            state: Arc::new(Mutex::new(State {
                cap,
                pad: Scratchpad::new(run_id),
                calls: 0,
                trimmed_calls: 0,
                largest_sent: 0,
            })),
        }
    }

    pub fn model<M: ModelClient>(&self, inner: M) -> ContextCapModel<M> {
        ContextCapModel {
            inner,
            guard: self.clone(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().expect("context mutex poisoned")
    }

    pub fn calls(&self) -> u64 {
        self.lock().calls
    }
    pub fn trimmed_calls(&self) -> u64 {
        self.lock().trimmed_calls
    }
    /// The longest prompt (in characters) that was actually sent.
    pub fn largest_sent_chars(&self) -> usize {
        self.lock().largest_sent
    }
    pub fn scratchpad(&self) -> Scratchpad {
        self.lock().pad.clone()
    }
    /// A stage's own short memory for this run (refused if it holds a secret).
    pub fn remember(&self, key: &str, text: &str) -> bool {
        self.lock().pad.remember(key, text)
    }
    pub fn recall(&self, key: &str) -> Option<String> {
        self.lock().pad.recall(key).map(str::to_string)
    }

    /// Write the scratchpad to `<storage>/scratchpad/<run>.json`.
    pub fn save(&self, storage_path: &str) -> std::io::Result<std::path::PathBuf> {
        self.save_in(&scratchpad_dir(storage_path))
    }

    pub fn save_in(&self, dir: &Path) -> std::io::Result<std::path::PathBuf> {
        self.lock().pad.save(dir)
    }
}

pub struct ContextCapModel<M> {
    inner: M,
    guard: ContextGuard,
}

impl<M: ModelClient> ModelClient for ContextCapModel<M> {
    fn complete(&self, prompt: &str) -> Result<String, ModelClientError> {
        let capped = {
            let mut st = self.guard.lock();
            let capped = match st.cap.effective() {
                Some(max) => cap_prompt(prompt, max),
                None => cap_prompt(prompt, usize::MAX),
            };
            st.calls += 1;
            st.largest_sent = st.largest_sent.max(capped.final_chars);
            if capped.trimmed() {
                st.trimmed_calls += 1;
                let call = st.calls;
                for d in &capped.dropped {
                    st.pad.record_dropped(
                        &format!("call {call} / {}", d.label),
                        &format!(
                            "{} -> {} chars ({} omitted, hash {})",
                            d.original_chars, d.kept_chars, d.omitted_chars, d.hash
                        ),
                    );
                }
            }
            capped
        };
        self.inner.complete(&capped.text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as M;

    fn fenced(label: &str, n: usize, ch: char) -> String {
        format!(
            "<<<{label}_START>>>\n{}\n<<<{label}_END>>>",
            ch.to_string().repeat(n)
        )
    }

    fn prompt(parts: &[(&str, usize)]) -> String {
        let mut p =
            String::from("You are the J.O.B.S refiner. Follow the contract at the end.\n\n");
        for (i, (label, n)) in parts.iter().enumerate() {
            p.push_str(&fenced(label, *n, (b'a' + i as u8) as char));
            p.push_str("\n\n");
        }
        p.push_str("Respond with ONLY a JSON object: {\"ok\": true}");
        p
    }

    #[test]
    fn a_prompt_under_the_cap_is_untouched() {
        let p = prompt(&[("TICKET", 100)]);
        let c = cap_prompt(&p, 10_000);
        assert_eq!(c.text, p);
        assert!(!c.trimmed());
    }

    #[test]
    fn data_blocks_are_trimmed_and_framing_and_contract_survive() {
        let p = prompt(&[("TICKET", 30_000), ("COMMENTS", 5_000)]);
        let c = cap_prompt(&p, 8_000);
        assert!(c.final_chars <= 8_000, "{}", c.final_chars);
        assert!(c.text.starts_with("[J.O.B.S context cap"));
        assert!(c.text.contains("You are the J.O.B.S refiner."));
        assert!(c.text.ends_with("{\"ok\": true}"));
        assert!(c.text.contains("<<<TICKET_START>>>") && c.text.contains("<<<TICKET_END>>>"));
        assert!(c
            .text
            .contains("characters omitted by the J.O.B.S context cap"));
        // Largest block comes down first; the small one is only trimmed as needed.
        let t = c.dropped.iter().find(|d| d.label == "TICKET").unwrap();
        assert!(t.omitted_chars > 20_000);
    }

    #[test]
    fn an_unfenced_oversized_prompt_still_fits_with_a_note() {
        let p = format!("Start of prompt. {} End of prompt.", "x".repeat(20_000));
        let c = cap_prompt(&p, 2_000);
        assert!(c.final_chars <= 2_000, "{}", c.final_chars);
        assert!(c.text.contains("context cap"));
        assert!(c.text.starts_with("[J.O.B.S"));
        assert!(c.text.ends_with("End of prompt."));
    }

    #[test]
    fn multibyte_text_is_cut_on_character_boundaries() {
        let p = prompt(&[("TICKET", 9_000)]).replace('a', "é");
        let c = cap_prompt(&p, 3_000);
        assert!(c.final_chars <= 3_000);
    }

    #[test]
    fn a_tiny_cap_is_raised_to_the_minimum() {
        let p = prompt(&[("TICKET", 9_000)]);
        let c = cap_prompt(&p, 10);
        assert!(c.final_chars <= MIN_CAP_CHARS);
    }

    #[test]
    fn token_caps_convert_to_chars_and_zero_is_unlimited() {
        assert_eq!(ContextCap::tokens(1_000).max_chars, 4_000);
        assert_eq!(ContextCap::chars(0).effective(), None);
        assert_eq!(ContextCap::chars(100).effective(), Some(MIN_CAP_CHARS));
    }

    struct Seen(M<Vec<usize>>);
    impl ModelClient for &Seen {
        fn complete(&self, p: &str) -> Result<String, ModelClientError> {
            self.0.lock().unwrap().push(p.chars().count());
            Ok("{}".into())
        }
    }

    #[test]
    fn the_decorator_caps_what_the_inner_client_receives_and_fills_the_scratchpad() {
        let seen = Seen(M::new(Vec::new()));
        let g = ContextGuard::new(ContextCap::chars(4_000), "run-t");
        let m = g.model(&seen);
        m.complete(&prompt(&[("TICKET", 50_000)])).unwrap();
        m.complete("short").unwrap();
        let sizes = seen.0.lock().unwrap().clone();
        assert!(sizes.iter().all(|s| *s <= 4_000), "{sizes:?}");
        assert_eq!(g.calls(), 2);
        assert_eq!(g.trimmed_calls(), 1);
        let pad = g.scratchpad();
        assert_eq!(pad.dropped_count(), 1);
        assert!(pad.summary().contains("TICKET"));
        assert!(!pad.summary().contains("aaaa"));
    }

    include!("../tests/support/scratch.rs");

    #[test]
    fn scratchpad_round_trips_and_refuses_secrets() {
        let g = ContextGuard::new(ContextCap::default(), "run/odd id");
        assert!(g.remember("plan", "refine the story, then draft the PR"));
        let secret = format!("ghp_{}", "Q".repeat(36));
        assert!(!g.remember("oops", &secret));
        assert_eq!(
            g.recall("plan").unwrap(),
            "refine the story, then draft the PR"
        );
        let dir = scratch_register(
            std::env::temp_dir().join(format!("jobs-ctx-pad-{}", std::process::id())),
        );
        let path = g.save_in(&dir).unwrap();
        let back = Scratchpad::load(&dir, "run/odd id").unwrap();
        assert_eq!(back, g.scratchpad());
        assert!(path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
