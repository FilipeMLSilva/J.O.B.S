//! The tunables registry, Rust side. One list; each entry has a key, a default, a range and a doc line; one accessor,
//! [`tunable`], reads the value at CALL time (never cached at import), taking a live override first.
//!
//! Agent X (live Expose) will feed exposed files into [`set_overrides`] (the sidecar's `tunables/set`), and a changed
//! value then applies to the next call without a restart. Keys that also exist in `extension/src/resilience/tunables.ts`
//! must carry the same default (a test in jobs-core pins it).

use std::collections::BTreeMap;
use std::sync::RwLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Tunable {
    pub key: &'static str,
    pub default: u64,
    pub min: u64,
    pub max: u64,
    pub doc: &'static str,
}

/// Every timeout, retry count and cap the resilience pass touches on the Rust side.
pub const TUNABLES: &[Tunable] = &[
    Tunable { key: "retry.storage.attempts", default: 4, min: 1, max: 10, doc: "Tries in all (the first included) for a write to J.O.B.S storage that was refused for a moment (antivirus, an indexer, two windows)." },
    Tunable { key: "retry.storage.baseMs", default: 50, min: 5, max: 5_000, doc: "First wait before repeating a refused storage write, in ms; it doubles each time up to 1 s." },
    Tunable { key: "report.sampleMaxChars", default: 300, min: 50, max: 2_000, doc: "Characters of the raw error text a recovery report keeps (it is redacted first)." },
    Tunable { key: "agent.maxWaitMinutes", default: 60, min: 1, max: 1_440, doc: "How long a live run waits for the coding agent before it stops (jobs.agent.maxWaitMinutes overrides it)." },
    Tunable { key: "agent.pollIntervalSeconds", default: 45, min: 1, max: 3_600, doc: "How often a live run asks whether the coding agent has finished (jobs.agent.pollIntervalSeconds overrides it)." },
];

static OVERRIDES: RwLock<BTreeMap<String, u64>> = RwLock::new(BTreeMap::new());

pub fn find(key: &str) -> Option<&'static Tunable> {
    TUNABLES.iter().find(|t| t.key == key)
}

/// The value of `key` now: a live override (clamped to the range) or the default. An unknown key is a programming error
/// (a test walks every call site's key), and answers 0 rather than panic in a release build.
pub fn tunable(key: &str) -> u64 {
    let Some(t) = find(key) else {
        debug_assert!(false, "unknown tunable '{key}'");
        return 0;
    };
    let overridden = OVERRIDES.read().ok().and_then(|m| m.get(key).copied());
    overridden
        .map(|v| v.clamp(t.min, t.max))
        .unwrap_or(t.default)
}

/// Replace the live overrides. Unknown keys are refused (returned), known ones outside the range are clamped on read.
pub fn set_overrides(values: &BTreeMap<String, u64>) -> Vec<String> {
    let mut rejected = Vec::new();
    let mut next = BTreeMap::new();
    for (k, v) in values {
        if find(k).is_some() {
            next.insert(k.clone(), *v);
        } else {
            rejected.push(k.clone());
        }
    }
    if let Ok(mut m) = OVERRIDES.write() {
        *m = next;
    }
    rejected
}

pub fn clear_overrides() {
    if let Ok(mut m) = OVERRIDES.write() {
        m.clear();
    }
}

/// `(tunable, current value, overridden)` for every key: what `tunables/list` and the Mechanism view show.
pub fn describe() -> Vec<(&'static Tunable, u64, bool)> {
    TUNABLES
        .iter()
        .map(|t| {
            (
                t,
                tunable(t.key),
                OVERRIDES
                    .read()
                    .ok()
                    .map(|m| m.contains_key(t.key))
                    .unwrap_or(false),
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    // The overrides are process-global, so tests that touch them take turns.
    static LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn keys_are_unique_documented_and_in_range() {
        let mut seen = std::collections::HashSet::new();
        for t in TUNABLES {
            assert!(seen.insert(t.key), "duplicate key {}", t.key);
            assert!(!t.doc.trim().is_empty(), "{} has no doc line", t.key);
            assert!(
                t.min <= t.default && t.default <= t.max,
                "{} default is outside its range",
                t.key
            );
        }
    }

    #[test]
    fn a_value_is_read_at_call_time_and_a_change_applies_to_the_next_call() {
        let _g = LOCK.lock().unwrap();
        clear_overrides();
        assert_eq!(tunable("agent.maxWaitMinutes"), 60);
        let mut m = BTreeMap::new();
        m.insert("agent.maxWaitMinutes".to_string(), 2);
        m.insert("not.a.key".to_string(), 9);
        assert_eq!(set_overrides(&m), vec!["not.a.key".to_string()]);
        assert_eq!(tunable("agent.maxWaitMinutes"), 2, "no restart needed");
        m.insert("agent.maxWaitMinutes".to_string(), 99_999);
        set_overrides(&m);
        assert_eq!(
            tunable("agent.maxWaitMinutes"),
            1_440,
            "clamped to the range"
        );
        clear_overrides();
        assert_eq!(tunable("agent.maxWaitMinutes"), 60);
    }

    #[test]
    fn describe_lists_every_key_and_marks_the_overridden_ones() {
        let _g = LOCK.lock().unwrap();
        clear_overrides();
        let mut m = BTreeMap::new();
        m.insert("report.sampleMaxChars".to_string(), 120);
        set_overrides(&m);
        let d = describe();
        assert_eq!(d.len(), TUNABLES.len());
        assert!(d
            .iter()
            .any(|(t, v, o)| t.key == "report.sampleMaxChars" && *v == 120 && *o));
        clear_overrides();
    }
}
