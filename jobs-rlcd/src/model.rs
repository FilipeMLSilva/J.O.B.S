//! The model itself: one logistic regression scoring "is this option the
//! one the person picks", over sparse categorical tokens plus the option's
//! stated confidence. Deterministic (fixed epochs, no randomness), trained
//! in a few milliseconds on a ledger-sized set.

use std::collections::BTreeMap;

/// Feature keys that are free text or bookkeeping, never model inputs.
const IGNORED_KEYS: [&str; 8] = [
    "question",
    "context",
    "why",
    "mode",
    "decision_kind",
    "decided_by",
    "model_probability",
    "model_threshold",
];

/// Values longer than this look like prose, not typed state; skipped so the
/// model never learns from (or is steered by) ticket text.
const MAX_VALUE_LEN: usize = 40;

const EPOCHS: usize = 600;
const LEARNING_RATE: f64 = 4.0;
const L2: f64 = 1e-4;

/// Tokens for option `idx` of a decision: each typed feature on its own and
/// crossed with the option's position, plus the position itself.
pub fn tokens(features: &BTreeMap<String, String>, idx: usize) -> Vec<String> {
    let mut out = vec![format!("pos={idx}")];
    for (k, v) in features {
        if IGNORED_KEYS.contains(&k.as_str()) || v.len() > MAX_VALUE_LEN {
            continue;
        }
        out.push(format!("{k}={v}"));
        out.push(format!("o{idx}|{k}={v}"));
    }
    out
}

pub struct Example {
    pub toks: Vec<String>,
    pub conf: f64,
    pub label: bool,
}

#[derive(Debug, Clone, Default)]
pub struct Lr {
    vocab: BTreeMap<String, usize>,
    w: Vec<f64>,
    w_conf: f64,
    bias: f64,
}

fn sigmoid(z: f64) -> f64 {
    1.0 / (1.0 + (-z).exp())
}

impl Lr {
    pub fn train(examples: &[Example]) -> Lr {
        let mut vocab: BTreeMap<String, usize> = BTreeMap::new();
        for e in examples {
            for t in &e.toks {
                let next = vocab.len();
                vocab.entry(t.clone()).or_insert(next);
            }
        }
        let idx: Vec<Vec<usize>> = examples
            .iter()
            .map(|e| e.toks.iter().map(|t| vocab[t]).collect())
            .collect();
        let mut m = Lr {
            w: vec![0.0; vocab.len()],
            vocab,
            w_conf: 0.0,
            bias: 0.0,
        };
        let n = examples.len().max(1) as f64;
        for _ in 0..EPOCHS {
            let mut gw = vec![0.0; m.w.len()];
            let (mut gc, mut gb) = (0.0, 0.0);
            for (e, ix) in examples.iter().zip(&idx) {
                let z = m.bias + m.w_conf * e.conf + ix.iter().map(|&i| m.w[i]).sum::<f64>();
                let err = sigmoid(z) - if e.label { 1.0 } else { 0.0 };
                for &i in ix {
                    gw[i] += err;
                }
                gc += err * e.conf;
                gb += err;
            }
            for (w, g) in m.w.iter_mut().zip(&gw) {
                *w -= LEARNING_RATE * (g / n + L2 * *w);
            }
            m.w_conf -= LEARNING_RATE * (gc / n + L2 * m.w_conf);
            m.bias -= LEARNING_RATE * gb / n;
        }
        m
    }

    /// Raw (uncalibrated) probability that this option is the one picked.
    pub fn score(&self, toks: &[String], conf: f64) -> f64 {
        let z = self.bias
            + self.w_conf * conf
            + toks
                .iter()
                .filter_map(|t| self.vocab.get(t))
                .map(|&i| self.w[i])
                .sum::<f64>();
        sigmoid(z)
    }
}
