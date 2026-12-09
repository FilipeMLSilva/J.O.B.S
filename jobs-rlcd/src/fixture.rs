//! A synthetic ledger for tests: deterministic (seeded LCG), three stages of
//! different difficulty so the model has something to learn and something to
//! stay unsure about.

use std::collections::BTreeMap;

use jobs_decision::{LedgerOption, LedgerRow};

use crate::engine::{DecisionRequest, ReqOption};

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> f64 {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        ((self.0 >> 33) as f64) / ((1u64 << 31) as f64)
    }
}

/// `n` answered decisions of ledger kind `kind`. `easy_a` is answered
/// option 1 99.5% of the time, `easy_b` option 2 99%, `hard` is a coin
/// between option 1 and option 3 (60/40).
pub(crate) fn synthetic_rows(kind: &str, n: usize, seed: u64) -> Vec<LedgerRow> {
    let mut rng = Rng(seed.wrapping_mul(0x9E3779B97F4A7C15) | 1);
    (0..n)
        .map(|i| {
            let stage = ["easy_a", "easy_b", "hard"][(rng.next() * 3.0) as usize % 3];
            let (usual, other, p_usual) = match stage {
                "easy_a" => (0, 2, 0.995),
                "easy_b" => (1, 0, 0.99),
                _ => (0, 2, 0.6),
            };
            let right = if rng.next() < p_usual { usual } else { other };
            let options = (0..3)
                .map(|o| LedgerOption {
                    label: format!("opt{o}"),
                    confidence: Some(0.2 + 0.5 * rng.next() + if o == right { 0.1 } else { 0.0 }),
                })
                .collect();
            let mut features = BTreeMap::new();
            features.insert("stage".to_string(), stage.to_string());
            features.insert(
                "attempt".to_string(),
                format!("{}", 1 + (rng.next() * 3.0) as u8),
            );
            features.insert("decision_kind".to_string(), kind.to_string());
            LedgerRow {
                id: format!("s{seed}-{i}"),
                ticket_id: format!("T-{i}"),
                kind: "decision".into(),
                features,
                options,
                choice: format!("option:{}", right + 1),
                why: None,
                outcome: None,
                decided_by: None,
                at: i as u64,
            }
        })
        .collect()
}

/// The request a gate would send for the same decision a row records.
pub(crate) fn request(kind: &str, row: &LedgerRow) -> DecisionRequest {
    DecisionRequest {
        id: row.id.clone(),
        ticket_id: row.ticket_id.clone(),
        kind: kind.to_string(),
        features: row.features.clone(),
        options: row
            .options
            .iter()
            .map(|o| ReqOption {
                label: o.label.clone(),
                confidence: o.confidence,
                action: None,
            })
            .collect(),
        enabled: true,
        pinned: vec![],
        guard_flagged: false,
    }
}

/// `n` answered `review-dispute` rows. The person's tie-break follows a stable habit: a blocking finding is fixed now, a minor one whose fix is large becomes a
/// follow-up story, any other minor one is disregarded (99.5% of the time; the rest is noise). Options are fix_now, follow_up, disregard in that order.
pub(crate) fn dispute_rows(n: usize, seed: u64) -> Vec<LedgerRow> {
    let mut rng = Rng(seed.wrapping_mul(0x9E3779B97F4A7C15) | 1);
    (0..n)
        .map(|i| {
            let severity = if rng.next() < 0.4 {
                "blocking"
            } else {
                "minor"
            };
            let fix_size = if rng.next() < 0.5 { "large" } else { "small" };
            let usual = match (severity, fix_size) {
                ("blocking", _) => 0,
                (_, "large") => 1,
                _ => 2,
            };
            let right = if rng.next() < 0.995 {
                usual
            } else {
                (usual + 1) % 3
            };
            let options = ["fix_now", "follow_up", "disregard"]
                .iter()
                .enumerate()
                .map(|(o, l)| LedgerOption {
                    label: (*l).to_string(),
                    confidence: Some(0.2 + 0.5 * rng.next() + if o == usual { 0.1 } else { 0.0 }),
                })
                .collect();
            let mut features = BTreeMap::new();
            features.insert("severity".to_string(), severity.to_string());
            features.insert("fix_size".to_string(), fix_size.to_string());
            features.insert(
                "reach".to_string(),
                ["none", "some", "wide"][(rng.next() * 3.0) as usize % 3].to_string(),
            );
            features.insert(
                "test_fails".to_string(),
                if rng.next() < 0.5 { "yes" } else { "no" }.to_string(),
            );
            features.insert(
                "rounds".to_string(),
                format!("{}", 1 + (rng.next() * 5.0) as u8),
            );
            features.insert(
                "cites_criterion".to_string(),
                if rng.next() < 0.5 { "yes" } else { "no" }.to_string(),
            );
            features.insert("decision_kind".to_string(), "review-dispute".to_string());
            LedgerRow {
                id: format!("d{seed}-{i}"),
                ticket_id: format!("T-{i}"),
                kind: "decision".into(),
                features,
                options,
                choice: format!("option:{}", right + 1),
                why: None,
                outcome: None,
                decided_by: None,
                at: i as u64,
            }
        })
        .collect()
}

/// The request a gate sends for a dispute row: the follow-up option names the action that creates a story, which is never an internal action.
pub(crate) fn dispute_request(row: &LedgerRow) -> DecisionRequest {
    let mut req = request("review-dispute", row);
    req.options[1].action = Some("create_story".to_string());
    req
}
