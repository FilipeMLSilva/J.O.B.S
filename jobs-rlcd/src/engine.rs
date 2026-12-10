//! Training from the ledger, the per-kind status, and the act-or-ask verdict.
//!
//! Labels (kink 4): a popup answer of `option:N` marks option N right and the
//! others wrong; `Other` marks all of them wrong; an auto-decision the human
//! undid (`outcome == "undone"`) marks the model's pick wrong. Approvals,
//! PO-mode rows and kinds outside the allow-list are never examples.
//!
//! Split (deterministic, by row id): 3/5 train the regression, 1/5 fit the
//! isotonic calibration, 1/5 is held out to measure reliability and to
//! confirm the threshold once. The threshold is selected on the calibration
//! rows; neither step sees training rows, so neither is flattered by
//! memorisation, and the reported bound is not on the rows that picked it.

use std::collections::BTreeMap;

use jobs_decision::{
    Ledger, LedgerOption, LedgerRow, DECIDED_BY_MODEL, MODE_FEATURE, OUTCOME_UNDONE,
};
use serde::Serialize;

use crate::kinds::{canonical_kind, ALLOWED_ACTIONS, ALLOWED_KINDS};
use crate::model::{tokens, Example, Lr};
use crate::stats::{
    brier, min_evaluated, reliability, wilson_lower, Bin, Isotonic, TARGET_ACCURACY, Z,
};

/// One audit sample in this many auto-decisions still goes to the popup
/// (kink 5: "1 in 10 to begin with"), so calibration keeps getting labels.
pub const AUDIT_ONE_IN: u64 = 10;

#[derive(Debug, Clone, Copy)]
pub struct Config {
    pub target: f64,
    pub z: f64,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            target: TARGET_ACCURACY,
            z: Z,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum KindState {
    /// Fewer than `needed` labelled decisions in a split: always ask.
    NotEnoughData {
        train: usize,
        calibration: usize,
        evaluated: usize,
        needed: usize,
    },
    /// Enough data, but no threshold's held-out accuracy clears the target.
    AlwaysAsk {
        accuracy: f64,
        evaluated: usize,
        needed: usize,
    },
    Calibrated {
        threshold: f64,
        wilson_lower: f64,
        accuracy: f64,
        /// How many held-out decisions were at or above the threshold.
        covered: usize,
        evaluated: usize,
    },
}

#[derive(Debug, Clone, Serialize)]
pub struct KindStatus {
    pub kind: String,
    pub labelled: usize,
    #[serde(flatten)]
    pub state: KindState,
    pub reliability: Vec<Bin>,
    /// Brier score of the calibrated probabilities on the held-out rows; `None` until there is enough data to hold any out.
    pub brier: Option<f64>,
}

#[derive(Debug, Clone)]
pub(crate) struct KindModel {
    pub(crate) lr: Lr,
    pub(crate) iso: Isotonic,
    pub(crate) status: KindStatus,
}

pub struct Engine {
    pub(crate) config: Config,
    pub(crate) kinds: BTreeMap<String, KindModel>,
}

struct Labelled {
    id: String,
    features: BTreeMap<String, String>,
    confs: Vec<f64>,
    /// 0-based right option, or `None` when every option was wrong.
    label: Option<usize>,
}

fn fnv(s: &str) -> u64 {
    s.bytes().fold(0xcbf29ce484222325u64, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x100000001b3)
    })
}

fn labelled(row: &LedgerRow) -> Option<(&'static str, Labelled)> {
    if row.kind != "decision" {
        return None;
    }
    let kind = canonical_kind(row.features.get("decision_kind")?)?;
    if row.options.len() < 2 || row.options.iter().any(|o| o.confidence.is_none()) {
        return None;
    }
    let confs: Vec<f64> = row.scored_options().map(|(_, c)| c).collect();
    let by_model = row.decided_by() == DECIDED_BY_MODEL;
    let label = if by_model {
        // A model decision is a label only if it was undone (wrong).
        if row.outcome.as_deref() != Some(OUTCOME_UNDONE) {
            return None;
        }
        None
    } else {
        row.choice
            .strip_prefix("option:")
            .and_then(|n| n.parse::<usize>().ok())
            .and_then(|n| n.checked_sub(1))
            .filter(|i| *i < confs.len())
    };
    Some((
        kind,
        Labelled {
            id: row.id.clone(),
            features: row.features.clone(),
            confs,
            label,
        },
    ))
}

fn examples(rows: &[&Labelled]) -> Vec<Example> {
    rows.iter()
        .flat_map(|r| {
            r.confs.iter().enumerate().map(|(i, c)| Example {
                toks: tokens(&r.features, i),
                conf: *c,
                label: r.label == Some(i),
            })
        })
        .collect()
}

fn top1(lr: &Lr, features: &BTreeMap<String, String>, confs: &[f64]) -> (usize, f64) {
    confs
        .iter()
        .enumerate()
        .map(|(i, c)| (i, lr.score(&tokens(features, i), *c)))
        .fold(
            (0, f64::MIN),
            |best, cur| if cur.1 > best.1 { cur } else { best },
        )
}

impl Engine {
    /// Train every allow-listed kind from the ledger (PO rows excluded).
    pub fn from_ledger(ledger: &Ledger, config: Config) -> Engine {
        Engine::from_rows(ledger.excluding_mode("po"), config)
    }

    pub fn from_rows(rows: Vec<&LedgerRow>, config: Config) -> Engine {
        let mut by_kind: BTreeMap<&str, Vec<Labelled>> = BTreeMap::new();
        for r in rows {
            if let Some((k, l)) = labelled(r) {
                by_kind.entry(k).or_default().push(l);
            }
        }
        let kinds = ALLOWED_KINDS
            .iter()
            .map(|k| {
                let rows = by_kind.remove(k).unwrap_or_default();
                (k.to_string(), train_kind(k, &rows, config))
            })
            .collect();
        Engine { config, kinds }
    }

    pub fn config(&self) -> Config {
        self.config
    }

    pub fn status(&self) -> Vec<KindStatus> {
        self.kinds.values().map(|k| k.status.clone()).collect()
    }

    /// Calibrated best option for a known, trained kind (no policy applied).
    pub fn predict(
        &self,
        kind: &str,
        features: &BTreeMap<String, String>,
        confs: &[f64],
    ) -> Option<(usize, f64)> {
        let m = self.kinds.get(kind)?;
        if !m.iso.is_fitted() || confs.is_empty() {
            return None;
        }
        let (i, raw) = top1(&m.lr, features, confs);
        Some((i, m.iso.predict(raw)))
    }

    /// The act-or-ask verdict. Policy order matters: the allow-list and the
    /// switches come before the model is ever consulted.
    pub fn decide(&self, req: &DecisionRequest) -> Verdict {
        use AskReason::*;
        if !req.enabled {
            return Verdict::Ask(Disabled);
        }
        // Rule: allow-list. Independent of what the engine has trained.
        let Some(kind) = canonical_kind(&req.kind) else {
            return Verdict::Ask(NotAllowListed);
        };
        if req.pinned.iter().any(|p| canonical_kind(p) == Some(kind)) {
            return Verdict::Ask(Pinned);
        }
        if req.features.get(MODE_FEATURE).map(String::as_str) == Some("po") {
            return Verdict::Ask(PoAskOnly);
        }
        if req.guard_flagged {
            return Verdict::Ask(GuardFlagged);
        }
        let Some(model) = self.kinds.get(kind) else {
            return Verdict::Ask(NotAllowListed);
        };
        let threshold = match &model.status.state {
            KindState::Calibrated { threshold, .. } => *threshold,
            KindState::NotEnoughData { .. } => return Verdict::Ask(NotEnoughData),
            KindState::AlwaysAsk { .. } => return Verdict::Ask(BelowTarget),
        };
        let confs: Option<Vec<f64>> = req.options.iter().map(|o| o.confidence).collect();
        let Some(confs) = confs.filter(|c| c.len() >= 2) else {
            return Verdict::Ask(Unscored);
        };
        let Some((index, probability)) = self.predict(kind, &req.features, &confs) else {
            return Verdict::Ask(NotEnoughData);
        };
        if probability < threshold {
            return Verdict::Ask(BelowThreshold {
                probability,
                threshold,
            });
        }
        if let Some(a) = &req.options[index].action {
            if !ALLOWED_ACTIONS.contains(&a.as_str()) {
                return Verdict::Ask(ActionNotAllowed);
            }
        }
        if fnv(&req.id).is_multiple_of(AUDIT_ONE_IN) {
            return Verdict::Ask(AuditSample);
        }
        // Belt and braces: never act on a kind outside the list.
        if !ALLOWED_KINDS.contains(&kind) {
            return Verdict::Ask(NotAllowListed);
        }
        Verdict::Act {
            kind: kind.to_string(),
            option_index: index,
            probability,
            threshold,
        }
    }
}

fn train_kind(kind: &str, rows: &[Labelled], config: Config) -> KindModel {
    let needed = min_evaluated(config.target, config.z);
    let part = |p: u64| -> Vec<&Labelled> {
        rows.iter()
            .filter(|r| {
                let b = fnv(&r.id) % 5;
                match p {
                    0 => b <= 2,
                    1 => b == 3,
                    _ => b == 4,
                }
            })
            .collect()
    };
    let (train, calib, eval) = (part(0), part(1), part(2));
    let mk = |state, bins, brier_score, lr, iso| KindModel {
        lr,
        iso,
        status: KindStatus {
            kind: kind.to_string(),
            labelled: rows.len(),
            state,
            reliability: bins,
            brier: brier_score,
        },
    };
    if train.len() < needed || calib.len() < needed || eval.len() < needed {
        return mk(
            KindState::NotEnoughData {
                train: train.len(),
                calibration: calib.len(),
                evaluated: eval.len(),
                needed,
            },
            vec![],
            None,
            Lr::default(),
            Isotonic::default(),
        );
    }
    let lr = Lr::train(&examples(&train));
    let scored = |set: &[&Labelled]| -> Vec<(f64, bool)> {
        set.iter()
            .map(|r| {
                let (i, raw) = top1(&lr, &r.features, &r.confs);
                (raw, r.label == Some(i))
            })
            .collect()
    };
    let iso = Isotonic::fit(
        &scored(&calib)
            .iter()
            .map(|(x, ok)| (*x, if *ok { 1.0 } else { 0.0 }))
            .collect::<Vec<_>>(),
    );
    let held: Vec<(f64, bool)> = scored(&eval)
        .into_iter()
        .map(|(raw, ok)| (iso.predict(raw), ok))
        .collect();
    let bins = reliability(&held);
    let accuracy = held.iter().filter(|s| s.1).count() as f64 / held.len() as f64;

    // The threshold is selected on the calibration split and confirmed once
    // on the held-out evaluation split, so the reported Wilson bound is not
    // flattered by having picked the threshold on the very rows it describes.
    let calib_scored: Vec<(f64, bool)> = scored(&calib)
        .into_iter()
        .map(|(raw, ok)| (iso.predict(raw), ok))
        .collect();
    let chosen = select_threshold(&calib_scored, needed, config)
        .and_then(|t| confirm_threshold(&held, t, needed, config));
    let state = match chosen {
        Some((threshold, lower, acc, covered)) => KindState::Calibrated {
            threshold,
            wilson_lower: lower,
            accuracy: acc,
            covered,
            evaluated: held.len(),
        },
        None => KindState::AlwaysAsk {
            accuracy,
            evaluated: held.len(),
            needed,
        },
    };
    mk(state, bins, brier(&held), lr, iso)
}

/// Lowest threshold whose rows at or above it clear the Wilson target.
/// Reads only the rows it is given (the calibration split in `train_kind`).
fn select_threshold(rows: &[(f64, bool)], needed: usize, config: Config) -> Option<f64> {
    let mut candidates: Vec<f64> = rows
        .iter()
        .map(|s| s.0)
        .filter(|p| *p >= config.target)
        .collect();
    candidates.sort_by(f64::total_cmp);
    candidates.dedup();
    candidates.into_iter().find(|&t| {
        let sub: Vec<&(f64, bool)> = rows.iter().filter(|s| s.0 >= t).collect();
        let correct = sub.iter().filter(|s| s.1).count();
        sub.len() >= needed && wilson_lower(correct, sub.len(), config.z) >= config.target
    })
}

/// One confirmation of a chosen threshold on unseen rows: `(threshold,
/// wilson lower bound, accuracy, covered)` if it still clears the target.
fn confirm_threshold(
    held: &[(f64, bool)],
    t: f64,
    needed: usize,
    config: Config,
) -> Option<(f64, f64, f64, usize)> {
    let sub: Vec<&(f64, bool)> = held.iter().filter(|s| s.0 >= t).collect();
    let correct = sub.iter().filter(|s| s.1).count();
    let lower = wilson_lower(correct, sub.len(), config.z);
    (sub.len() >= needed && lower >= config.target)
        .then(|| (t, lower, correct as f64 / sub.len() as f64, sub.len()))
}

#[derive(Debug, Clone)]
pub struct ReqOption {
    pub label: String,
    pub confidence: Option<f64>,
    /// `DecisionAction` snake_case, when the option has one.
    pub action: Option<String>,
}

#[derive(Debug, Clone)]
pub struct DecisionRequest {
    pub id: String,
    pub ticket_id: String,
    pub kind: String,
    pub features: BTreeMap<String, String>,
    pub options: Vec<ReqOption>,
    /// `jobs.localDecisions.enabled`; false means everything asks.
    pub enabled: bool,
    /// Kinds the owner pinned to always ask.
    pub pinned: Vec<String>,
    /// The runtime guard flagged instruction-like text in the input.
    pub guard_flagged: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum AskReason {
    Disabled,
    NotAllowListed,
    Pinned,
    GuardFlagged,
    NotEnoughData,
    BelowTarget,
    Unscored,
    BelowThreshold {
        probability: f64,
        threshold: f64,
    },
    ActionNotAllowed,
    AuditSample,
    LedgerUnavailable,
    /// A PO-mode row: no stated confidence to learn from, see `kinds::PO_ASK_ONLY_WHY`.
    PoAskOnly,
}

impl AskReason {
    pub fn code(&self) -> &'static str {
        match self {
            AskReason::Disabled => "disabled",
            AskReason::NotAllowListed => "not_allow_listed",
            AskReason::Pinned => "pinned",
            AskReason::GuardFlagged => "guard_flagged",
            AskReason::NotEnoughData => "not_enough_data",
            AskReason::BelowTarget => "below_target",
            AskReason::Unscored => "unscored",
            AskReason::BelowThreshold { .. } => "below_threshold",
            AskReason::ActionNotAllowed => "action_not_allowed",
            AskReason::AuditSample => "audit_sample",
            AskReason::LedgerUnavailable => "ledger_unavailable",
            AskReason::PoAskOnly => "po_ask_only",
        }
    }

    pub fn message(&self) -> &'static str {
        match self {
            AskReason::NotEnoughData => "not enough data yet",
            AskReason::Disabled => "local decisions are off",
            AskReason::NotAllowListed => "this kind of decision always asks",
            AskReason::Pinned => "pinned to always ask",
            AskReason::GuardFlagged => "input flagged by the guard",
            AskReason::BelowTarget => "accuracy has not cleared the target",
            AskReason::Unscored => "options carry no confidence",
            AskReason::BelowThreshold { .. } => "below the calibrated threshold",
            AskReason::ActionNotAllowed => "the chosen action is not an internal one",
            AskReason::AuditSample => "audit sample, asking to keep calibration honest",
            AskReason::LedgerUnavailable => "could not log the decision first",
            AskReason::PoAskOnly => "PO interpretations always ask",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Verdict {
    Ask(AskReason),
    Act {
        kind: String,
        /// 0-based.
        option_index: usize,
        probability: f64,
        threshold: f64,
    },
}

/// Decide and, on `Act`, write the ledger row (`decided_by: model`) before
/// returning, so a caller can only ever act on a decision that is already
/// auditable. If the row cannot be written the verdict becomes `Ask`.
pub fn decide_and_log(
    engine: &Engine,
    ledger: &mut Ledger,
    req: &DecisionRequest,
    now_ms: u64,
) -> (Verdict, Option<String>) {
    let verdict = engine.decide(req);
    let Verdict::Act {
        kind,
        option_index,
        probability,
        threshold,
    } = &verdict
    else {
        return (verdict, None);
    };
    let mut features = req.features.clone();
    features.insert("decision_kind".into(), kind.clone());
    features.insert("model_probability".into(), format!("{probability:.4}"));
    features.insert("model_threshold".into(), format!("{threshold:.4}"));
    let row_id = format!("model:{}", req.id);
    let row = LedgerRow {
        id: row_id.clone(),
        ticket_id: req.ticket_id.clone(),
        kind: "decision".into(),
        features,
        options: req
            .options
            .iter()
            .map(|o| LedgerOption {
                label: o.label.clone(),
                confidence: o.confidence,
            })
            .collect(),
        choice: format!("option:{}", option_index + 1),
        why: None,
        outcome: None,
        decided_by: Some(DECIDED_BY_MODEL.into()),
        at: now_ms,
    };
    match ledger.append(row) {
        Ok(()) => (verdict, Some(row_id)),
        Err(_) => (Verdict::Ask(AskReason::LedgerUnavailable), None),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn threshold_selection_does_not_read_evaluation_rows() {
        let config = Config::default();
        let needed = min_evaluated(config.target, config.z);
        let calib: Vec<(f64, bool)> = (0..needed * 2).map(|_| (0.99, true)).collect();
        let t = select_threshold(&calib, needed, config).expect("calibration clears the target");
        // Selection takes only the calibration rows: evaluation rows are not an argument.
        // Confirmation then judges the choice on evaluation rows alone.
        let good: Vec<(f64, bool)> = (0..needed * 2).map(|_| (0.99, true)).collect();
        let bad: Vec<(f64, bool)> = (0..needed * 2).map(|i| (0.99, i % 2 == 0)).collect();
        assert!(confirm_threshold(&good, t, needed, config).is_some());
        assert!(confirm_threshold(&bad, t, needed, config).is_none());
        assert_eq!(select_threshold(&calib, needed, config), Some(t));
    }

    use super::*;
    include!("../tests/support/scratch.rs");
    use crate::fixture::{request, synthetic_rows};
    use std::time::Instant;

    fn engine_from(rows: &[LedgerRow]) -> Engine {
        Engine::from_rows(rows.iter().collect(), Config::default())
    }

    fn confs(r: &LedgerRow) -> Vec<f64> {
        r.scored_options().map(|(_, c)| c).collect()
    }

    #[test]
    fn m1_reliability_stated_090_is_right_at_least_90_percent_on_held_out_rows() {
        let engine = engine_from(&synthetic_rows("retry_or_stop", 3000, 1));
        let held_out = synthetic_rows("retry_or_stop", 1500, 99);
        let preds: Vec<(f64, bool)> = held_out
            .iter()
            .map(|r| {
                let (i, p) = engine
                    .predict("retry_or_stop", &r.features, &confs(r))
                    .expect("trained");
                (p, r.choice == format!("option:{}", i + 1))
            })
            .collect();
        let confident: Vec<&(f64, bool)> = preds.iter().filter(|p| p.0 >= 0.9).collect();
        assert!(confident.len() > 300, "too few confident predictions");
        let acc = confident.iter().filter(|p| p.1).count() as f64 / confident.len() as f64;
        assert!(acc >= 0.9, "stated >= 0.9 was right only {acc}");
        for b in reliability(&preds).iter().filter(|b| b.n >= 30) {
            assert!(
                b.accuracy >= b.mean_stated - 0.08,
                "bin {:.1}-{:.1} stated {:.3} but right {:.3}",
                b.lo,
                b.hi,
                b.mean_stated,
                b.accuracy
            );
        }
    }

    #[test]
    fn m1_latency_p50_is_under_5_ms() {
        let rows = synthetic_rows("retry_or_stop", 3000, 1);
        let engine = engine_from(&rows);
        let mut times: Vec<f64> = rows
            .iter()
            .take(1000)
            .map(|r| {
                let t = Instant::now();
                let _ = engine.decide(&request("retry_or_stop", r));
                t.elapsed().as_secs_f64() * 1000.0
            })
            .collect();
        times.sort_by(f64::total_cmp);
        assert!(times[500] < 5.0, "p50 was {} ms", times[500]);
    }

    #[test]
    fn rule_not_enough_data_yet_below_the_derived_minimum_everything_asks() {
        let need = min_evaluated(TARGET_ACCURACY, Z);
        // Perfectly predictable rows, but too few to prove it.
        let few = synthetic_rows("retry_or_stop", need * 2, 3);
        let engine = engine_from(&few);
        let st = engine
            .status()
            .into_iter()
            .find(|s| s.kind == "retry_or_stop")
            .unwrap();
        assert!(matches!(st.state, KindState::NotEnoughData { needed, .. } if needed == need));
        for r in &few {
            assert_eq!(
                engine.decide(&request("retry_or_stop", r)),
                Verdict::Ask(AskReason::NotEnoughData)
            );
        }
        // A kind with no rows at all is "not enough data" too.
        assert!(engine
            .status()
            .iter()
            .filter(|s| s.kind != "retry_or_stop")
            .all(|s| matches!(s.state, KindState::NotEnoughData { .. })));
    }

    #[test]
    fn c9_brier_on_the_fixture_ledger_equals_an_independent_recomputation_from_held_out_rows() {
        let rows = synthetic_rows("retry_or_stop", 3000, 1);
        let engine = engine_from(&rows);
        let st = engine
            .status()
            .into_iter()
            .find(|s| s.kind == "retry_or_stop")
            .unwrap();
        // Independently: the held-out rows are the ones whose id hashes to 4 (mod 5); score each with
        // the public predict() and check the stated probability against the recorded choice.
        let mut held: Vec<(f64, bool)> = Vec::new();
        for r in rows.iter().filter(|r| fnv(&r.id) % 5 == 4) {
            let (i, p) = engine
                .predict("retry_or_stop", &r.features, &confs(r))
                .unwrap();
            held.push((p, r.choice == format!("option:{}", i + 1)));
        }
        let expected: f64 = held
            .iter()
            .map(|(p, ok)| (p - if *ok { 1.0 } else { 0.0 }).powi(2))
            .sum::<f64>()
            / held.len() as f64;
        let got = st.brier.expect("enough data: a Brier score");
        assert!((got - expected).abs() < 1e-9, "brier {got} vs {expected}");
        assert!(
            got > 0.0 && got < 0.25,
            "a calibrated model beats a coin: {got}"
        );
        // The reliability table counts exactly the same held-out rows.
        assert_eq!(
            st.reliability.iter().map(|b| b.n).sum::<usize>(),
            held.len()
        );
    }

    #[test]
    fn c9_no_brier_score_below_the_minimum_never_a_made_up_number() {
        let engine = engine_from(&synthetic_rows("retry_or_stop", 40, 3));
        assert!(engine
            .status()
            .iter()
            .all(|s| s.brier.is_none() && s.reliability.is_empty()));
    }

    #[test]
    fn rule_enough_data_calibrates_a_threshold_that_clears_the_target() {
        let engine = engine_from(&synthetic_rows("retry_or_stop", 3000, 1));
        let st = engine
            .status()
            .into_iter()
            .find(|s| s.kind == "retry_or_stop")
            .unwrap();
        match st.state {
            KindState::Calibrated {
                threshold,
                wilson_lower,
                covered,
                ..
            } => {
                assert!(threshold >= TARGET_ACCURACY);
                assert!(wilson_lower >= TARGET_ACCURACY);
                assert!(covered >= min_evaluated(TARGET_ACCURACY, Z));
            }
            other => panic!("expected calibrated, got {other:?}"),
        }
        assert!(!st.reliability.is_empty());
    }

    #[test]
    fn a_calibrated_kind_acts_on_the_easy_stage_and_asks_on_the_hard_one() {
        let rows = synthetic_rows("retry_or_stop", 3000, 1);
        let engine = engine_from(&rows);
        let held = synthetic_rows("retry_or_stop", 600, 7);
        let (mut acted, mut acted_hard, mut right, mut asked_hard) = (0, 0, 0, 0);
        for r in &held {
            let mut req = request("retry_or_stop", r);
            req.id = format!("x{}", r.id);
            let hard = r.features["stage"] == "hard";
            match engine.decide(&req) {
                Verdict::Act { option_index, .. } => {
                    acted += 1;
                    acted_hard += usize::from(hard);
                    right += usize::from(r.choice == format!("option:{}", option_index + 1));
                }
                Verdict::Ask(_) if hard => asked_hard += 1,
                Verdict::Ask(_) => {}
            }
        }
        // It may occasionally act on a hard row (calibration promises a rate,
        // not a stage), but acting must be accurate and overwhelmingly easy.
        assert!(acted_hard * 10 < acted, "{acted_hard} of {acted} were hard");
        assert!(right as f64 / acted as f64 >= 0.95);
        assert!(acted > 100 && asked_hard > 50);
    }

    #[test]
    fn rule_allow_list_zero_auto_decisions_outside_it_even_when_the_model_is_certain() {
        // Inject a maximally confident, threshold-0 model for every kind a
        // human might not want automated, then ask it for a decision.
        let rows = synthetic_rows("retry_or_stop", 3000, 1);
        let mut engine = engine_from(&rows);
        let template = engine.kinds["retry_or_stop"].clone();
        let mut certain = template;
        certain.status.state = KindState::Calibrated {
            threshold: 0.0,
            wilson_lower: 1.0,
            accuracy: 1.0,
            covered: 1000,
            evaluated: 1000,
        };
        let forbidden = [
            "review_post",
            "sensitive_ticket",
            "secret_in_diff",
            "adhoc_promotion",
            "approval",
            "post_comment",
            "jira_write",
            "confluence_write",
            "merge",
            "security_ticket",
            "unrouted_repo",
            "worklog_post",
            "",
            "ROUTE_REPO",
            "retry_or_stop ",
        ];
        for k in forbidden {
            engine.kinds.insert(k.to_string(), certain.clone());
        }
        for k in forbidden {
            for r in rows.iter().take(200) {
                let mut req = request(k, r);
                req.id = format!("q{}", r.id);
                assert_eq!(
                    engine.decide(&req),
                    Verdict::Ask(AskReason::NotAllowListed),
                    "kind {k:?} must always ask"
                );
            }
        }
        // And the allow-list itself is exactly the five kinds (B6 added review-dispute).
        assert_eq!(
            ALLOWED_KINDS,
            [
                "route_repo",
                "retry_or_stop",
                "read_ambiguity",
                "split_milestone",
                "review-dispute"
            ]
        );
    }

    #[test]
    fn rule_allowed_kind_still_asks_when_the_chosen_option_is_not_an_internal_action() {
        let rows = synthetic_rows("retry_or_stop", 3000, 1);
        let engine = engine_from(&rows);
        for r in synthetic_rows("retry_or_stop", 300, 5) {
            let mut req = request("retry_or_stop", &r);
            req.id = format!("a{}", r.id);
            for o in &mut req.options {
                o.action = Some("post_review".into());
            }
            assert!(matches!(
                engine.decide(&req),
                Verdict::Ask(AskReason::ActionNotAllowed)
                    | Verdict::Ask(AskReason::BelowThreshold { .. })
                    | Verdict::Ask(AskReason::AuditSample)
            ));
        }
    }

    #[test]
    fn switches_off_pinned_and_guard_flagged_always_ask() {
        let rows = synthetic_rows("retry_or_stop", 3000, 1);
        let engine = engine_from(&rows);
        let r = rows
            .iter()
            .find(|r| r.features["stage"] == "easy_a")
            .unwrap();
        let base = request("retry_or_stop", r);
        let mut off = base.clone();
        off.enabled = false;
        assert_eq!(engine.decide(&off), Verdict::Ask(AskReason::Disabled));
        let mut pinned = base.clone();
        pinned.pinned = vec!["retry_or_stop".into()];
        assert_eq!(engine.decide(&pinned), Verdict::Ask(AskReason::Pinned));
        let mut flagged = base.clone();
        flagged.guard_flagged = true;
        assert_eq!(
            engine.decide(&flagged),
            Verdict::Ask(AskReason::GuardFlagged)
        );
        let mut unscored = base;
        unscored.options[0].confidence = None;
        assert_eq!(engine.decide(&unscored), Verdict::Ask(AskReason::Unscored));
    }

    #[test]
    fn rule_every_auto_decision_is_logged_as_decided_by_model_before_it_is_returned() {
        let rows = synthetic_rows("retry_or_stop", 3000, 1);
        let engine = engine_from(&rows);
        let dir = scratch_register(
            std::env::temp_dir().join(format!("jobs-rlcd-log-{}", std::process::id())),
        );
        let path = dir.join("ledger.jsonl");
        let _ = std::fs::remove_dir_all(&dir);
        let mut ledger = Ledger::open(&path).unwrap();
        let mut acted = 0;
        for (n, r) in synthetic_rows("retry_or_stop", 400, 11).iter().enumerate() {
            let mut req = request("retry_or_stop", r);
            req.id = format!("live{n}");
            let before = ledger.len();
            let (v, row_id) = decide_and_log(&engine, &mut ledger, &req, 1);
            match v {
                Verdict::Act {
                    option_index,
                    probability,
                    ..
                } => {
                    acted += 1;
                    assert_eq!(ledger.len(), before + 1, "row must exist when Act returns");
                    let row = ledger.all().last().unwrap();
                    assert_eq!(Some(row.id.clone()), row_id);
                    assert_eq!(row.decided_by.as_deref(), Some("model"));
                    assert!(!row.features.contains_key("decided_by"));
                    let logged: f64 = row.features["model_probability"].parse().unwrap();
                    assert!((logged - probability).abs() < 1e-3);
                    assert_eq!(row.choice, format!("option:{}", option_index + 1));
                }
                Verdict::Ask(_) => assert_eq!(ledger.len(), before),
            }
        }
        assert!(acted > 20);
        // Model rows are not human labels: retraining from this ledger
        // ignores them (none were undone).
        let again = Engine::from_ledger(&ledger, Config::default());
        assert!(again
            .status()
            .iter()
            .all(|s| matches!(s.state, KindState::NotEnoughData { .. })));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_undone_model_decision_becomes_a_wrong_label() {
        let mut r = synthetic_rows("retry_or_stop", 1, 1).remove(0);
        r.decided_by = Some("model".into());
        r.outcome = Some("undone".into());
        let (_, l) = labelled(&r).expect("undone model row is a label");
        assert_eq!(l.label, None);
        r.outcome = None;
        assert!(labelled(&r).is_none());
    }

    #[test]
    fn approvals_and_po_rows_and_foreign_kinds_are_never_examples() {
        let mut r = synthetic_rows("retry_or_stop", 1, 1).remove(0);
        r.kind = "approval".into();
        assert!(labelled(&r).is_none());
        r.kind = "decision".into();
        r.features
            .insert("decision_kind".into(), "review_post".into());
        assert!(labelled(&r).is_none());
    }

    /// Every raw kind that feeds each newly mapped kind, with the canonical
    /// kind it must land on.
    const MAPPED_RAW: [(&str, &str); 6] = [
        ("route_ambiguous", "route_repo"),
        ("retry_or_park", "retry_or_stop"),
        ("retry_or_take_over", "retry_or_stop"),
        ("breakpoint_failed_twice", "retry_or_stop"),
        ("interpretation_choice", "read_ambiguity"),
        ("read_ambiguity", "read_ambiguity"),
    ];

    #[test]
    fn m1_raw_kinds_map_to_their_canonical_kind_and_write_kinds_map_to_nothing() {
        for (raw, canon) in MAPPED_RAW {
            assert_eq!(canonical_kind(raw), Some(canon), "{raw}");
        }
        for raw in [
            "unrouted_repo",
            "review_post",
            "worklog_post",
            "sensitive_ticket",
            "merge",
        ] {
            assert_eq!(canonical_kind(raw), None, "{raw} must stay ask-only");
        }
    }

    #[test]
    fn m1_each_new_kind_has_its_own_gate_below_the_minimum_then_acts_above_it() {
        let need = min_evaluated(TARGET_ACCURACY, Z);
        for (raw, canon) in [
            ("route_ambiguous", "route_repo"),
            ("retry_or_park", "retry_or_stop"),
            ("interpretation_choice", "read_ambiguity"),
        ] {
            // Below the minimum: not enough data yet, every request asks.
            let few = synthetic_rows(raw, need * 2, 3);
            let engine = engine_from(&few);
            for r in few.iter().take(30) {
                assert_eq!(
                    engine.decide(&request(raw, r)),
                    Verdict::Ask(AskReason::NotEnoughData),
                    "{raw}"
                );
            }
            // Data for this kind alone leaves every other kind ungated.
            assert!(engine
                .status()
                .iter()
                .filter(|s| s.kind != canon)
                .all(|s| matches!(s.state, KindState::NotEnoughData { .. })));
            // Above it: calibrated, acts, and is mostly right.
            let engine = engine_from(&synthetic_rows(raw, 3000, 1));
            let st = engine
                .status()
                .into_iter()
                .find(|s| s.kind == canon)
                .unwrap();
            assert!(
                matches!(st.state, KindState::Calibrated { .. }),
                "{raw}: {st:?}"
            );
            let (mut acted, mut right) = (0, 0);
            for r in synthetic_rows(raw, 600, 7) {
                let mut req = request(raw, &r);
                req.id = format!("x{}", r.id);
                if let Verdict::Act {
                    kind, option_index, ..
                } = engine.decide(&req)
                {
                    assert_eq!(kind, canon);
                    acted += 1;
                    right += usize::from(r.choice == format!("option:{}", option_index + 1));
                }
            }
            assert!(
                acted > 100 && right as f64 / acted as f64 >= 0.95,
                "{raw}: {right}/{acted}"
            );
        }
    }

    #[test]
    fn m1_trained_route_data_never_lets_a_write_kind_or_po_row_act() {
        let engine = engine_from(&synthetic_rows("route_ambiguous", 3000, 1));
        for r in synthetic_rows("route_ambiguous", 50, 7) {
            let mut req = request("unrouted_repo", &r);
            req.id = format!("u{}", r.id);
            assert_eq!(engine.decide(&req), Verdict::Ask(AskReason::NotAllowListed));
            let mut po = request("interpretation_choice", &r);
            po.features.insert("mode".into(), "po".into());
            assert_eq!(engine.decide(&po), Verdict::Ask(AskReason::PoAskOnly));
        }
    }

    #[test]
    fn m1_po_rows_are_not_training_data_for_read_ambiguity() {
        let mut rows = synthetic_rows("interpretation_choice", 3000, 1);
        for r in &mut rows {
            r.features.insert("mode".into(), "po".into());
        }
        let dir = scratch_register(
            std::env::temp_dir().join(format!("jobs-rlcd-po-{}", std::process::id())),
        );
        let _ = std::fs::remove_dir_all(&dir);
        let mut ledger = Ledger::open(dir.join("l.jsonl")).unwrap();
        for r in rows {
            ledger.append(r).unwrap();
        }
        let e = Engine::from_ledger(&ledger, Config::default());
        let st = e
            .status()
            .into_iter()
            .find(|s| s.kind == "read_ambiguity")
            .unwrap();
        assert_eq!(st.labelled, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---- mutation-killing tests (the design notes, Mutation) ----

    #[test]
    fn fnv_is_the_64_bit_fnv_1a_hash() {
        assert_eq!(fnv(""), 0xcbf29ce484222325);
        assert_eq!(fnv("a"), 0xaf63dc4c8601ec8c);
        assert_eq!(fnv("foobar"), 0x85944171f73967e8);
    }

    fn row_with(options: &[Option<f64>], choice: &str) -> LedgerRow {
        let mut r = synthetic_rows("retry_or_stop", 1, 1).remove(0);
        r.options = options
            .iter()
            .enumerate()
            .map(|(i, c)| LedgerOption {
                label: format!("o{i}"),
                confidence: *c,
            })
            .collect();
        r.choice = choice.into();
        r
    }

    #[test]
    fn a_row_needs_two_or_more_options_and_every_option_scored() {
        let two = row_with(&[Some(0.4), Some(0.6)], "option:2");
        assert_eq!(labelled(&two).map(|(_, l)| l.label), Some(Some(1)));
        assert!(labelled(&row_with(&[Some(0.4)], "option:1")).is_none());
        assert!(labelled(&row_with(&[], "option:1")).is_none());
        assert!(labelled(&row_with(&[Some(0.4), None, Some(0.6)], "option:1")).is_none());
        assert!(labelled(&row_with(&[Some(0.4), Some(0.5), Some(0.6)], "option:1")).is_some());
    }

    #[test]
    fn a_choice_outside_the_options_marks_every_option_wrong() {
        let three = [Some(0.2), Some(0.3), Some(0.5)];
        let label = |choice: &str| labelled(&row_with(&three, choice)).unwrap().1.label;
        assert_eq!(label("option:1"), Some(0));
        assert_eq!(label("option:3"), Some(2));
        assert_eq!(label("option:4"), None);
        assert_eq!(label("option:0"), None);
        assert_eq!(label("other"), None);
    }

    #[test]
    fn a_tie_between_options_goes_to_the_first() {
        let features = BTreeMap::new();
        assert_eq!(top1(&Lr::default(), &features, &[0.3, 0.3, 0.3]), (0, 0.5));
    }

    #[test]
    fn the_engine_keeps_the_config_it_was_given() {
        let cfg = Config {
            target: 0.9,
            z: 1.5,
        };
        let e = Engine::from_rows(Vec::new(), cfg);
        assert_eq!((e.config().target, e.config().z), (0.9, 1.5));
    }

    #[test]
    fn predict_needs_a_fitted_kind_and_at_least_one_option() {
        let rows = synthetic_rows("retry_or_stop", 3000, 1);
        let engine = engine_from(&rows);
        let r = &rows[0];
        assert!(engine
            .predict("retry_or_stop", &r.features, &confs(r))
            .is_some());
        assert!(engine.predict("retry_or_stop", &r.features, &[]).is_none());
        // Trained on nothing, so its calibration is not fitted.
        assert!(engine
            .predict("route_repo", &r.features, &confs(r))
            .is_none());
        assert!(engine.predict("nope", &r.features, &confs(r)).is_none());
    }

    /// `counts` = rows for training (hash buckets 0 to 2), calibration (3) and evaluation (4).
    fn rows_by_part(counts: [usize; 3]) -> Vec<LedgerRow> {
        let mut src = synthetic_rows("retry_or_stop", counts.iter().sum(), 1).into_iter();
        let mut out = Vec::new();
        let mut serial = 0u64;
        for (part, n) in counts.iter().enumerate() {
            for _ in 0..*n {
                let mut r = src.next().unwrap();
                loop {
                    serial += 1;
                    let id = format!("b{serial}");
                    let b = fnv(&id) % 5;
                    if match part {
                        0 => b <= 2,
                        1 => b == 3,
                        _ => b == 4,
                    } {
                        r.id = id;
                        break;
                    }
                }
                out.push(r);
            }
        }
        out
    }

    fn state_of(rows: &[LedgerRow]) -> KindState {
        engine_from(rows)
            .status()
            .into_iter()
            .find(|s| s.kind == "retry_or_stop")
            .unwrap()
            .state
    }

    #[test]
    fn rows_are_split_three_ways_by_the_hash_of_their_id() {
        let rows = synthetic_rows("retry_or_stop", 120, 3);
        let part = |f: fn(u64) -> bool| rows.iter().filter(|r| f(fnv(&r.id) % 5)).count();
        match state_of(&rows) {
            KindState::NotEnoughData {
                train,
                calibration,
                evaluated,
                needed,
            } => {
                assert_eq!(train, part(|b| b <= 2));
                assert_eq!(calibration, part(|b| b == 3));
                assert_eq!(evaluated, part(|b| b == 4));
                assert_eq!(needed, 73);
                assert_eq!(train + calibration + evaluated, 120);
            }
            other => panic!("expected NotEnoughData, got {other:?}"),
        }
    }

    #[test]
    fn each_split_needs_the_minimum_and_exactly_the_minimum_is_enough() {
        let need = min_evaluated(TARGET_ACCURACY, Z);
        assert!(!matches!(
            state_of(&rows_by_part([need, need, need])),
            KindState::NotEnoughData { .. }
        ));
        for short in 0..3 {
            let mut counts = [200, 200, 200];
            counts[short] = need - 1;
            match state_of(&rows_by_part(counts)) {
                KindState::NotEnoughData {
                    train,
                    calibration,
                    evaluated,
                    ..
                } => assert_eq!([train, calibration, evaluated], counts, "split {short}"),
                other => panic!("split {short} one short: {other:?}"),
            }
        }
    }

    /// Independent recomputation: the held-out rows (hash bucket 4) as `(calibrated probability, was right)`.
    fn held_out(engine: &Engine, rows: &[LedgerRow]) -> Vec<(f64, bool)> {
        rows.iter()
            .filter(|r| fnv(&r.id) % 5 == 4)
            .map(|r| {
                let (i, p) = engine
                    .predict("retry_or_stop", &r.features, &confs(r))
                    .unwrap();
                (p, r.choice == format!("option:{}", i + 1))
            })
            .collect()
    }

    #[test]
    fn an_always_ask_kind_reports_the_held_out_accuracy() {
        let rows: Vec<LedgerRow> = synthetic_rows("retry_or_stop", 6000, 1)
            .into_iter()
            .filter(|r| r.features["stage"] == "hard")
            .collect();
        let engine = engine_from(&rows);
        let held = held_out(&engine, &rows);
        let expected = held.iter().filter(|h| h.1).count() as f64 / held.len() as f64;
        let st = engine
            .status()
            .into_iter()
            .find(|s| s.kind == "retry_or_stop")
            .unwrap();
        match st.state {
            KindState::AlwaysAsk {
                accuracy,
                evaluated,
                needed,
            } => {
                assert!(
                    (accuracy - expected).abs() < 1e-12,
                    "{accuracy} vs {expected}"
                );
                assert!(accuracy > 0.3 && accuracy < 0.9);
                assert_eq!((evaluated, needed), (held.len(), 73));
            }
            other => panic!("a coin-flip stage cannot calibrate: {other:?}"),
        }
    }

    #[test]
    fn a_calibrated_kind_reports_the_accuracy_of_the_rows_at_or_above_its_threshold() {
        let rows = synthetic_rows("retry_or_stop", 3000, 1);
        let engine = engine_from(&rows);
        let held = held_out(&engine, &rows);
        let st = engine
            .status()
            .into_iter()
            .find(|s| s.kind == "retry_or_stop")
            .unwrap();
        match st.state {
            KindState::Calibrated {
                threshold,
                accuracy,
                covered,
                evaluated,
                wilson_lower: lower,
            } => {
                let sub: Vec<_> = held.iter().filter(|h| h.0 >= threshold).collect();
                let right = sub.iter().filter(|h| h.1).count();
                assert_eq!(covered, sub.len());
                assert_eq!(evaluated, held.len());
                assert!((accuracy - right as f64 / sub.len() as f64).abs() < 1e-12);
                assert!((TARGET_ACCURACY..=1.0).contains(&accuracy));
                assert!((lower - crate::stats::wilson_lower(right, sub.len(), Z)).abs() < 1e-12);
            }
            other => panic!("expected calibrated, got {other:?}"),
        }
    }

    #[test]
    fn a_record_that_reaches_the_target_only_on_paper_is_not_trusted() {
        // Every row looks the same and one in 30 is answered differently: the calibrated chance is above
        // the target, but the Wilson lower bound of the held-out record is below it, so the kind must ask.
        let mut rows = synthetic_rows("retry_or_stop", 1500, 1);
        for (i, r) in rows.iter_mut().enumerate() {
            r.features.insert("stage".into(), "same".into());
            for o in &mut r.options {
                o.confidence = Some(0.5);
            }
            r.choice = if i % 30 == 0 { "option:2" } else { "option:1" }.into();
        }
        let engine = engine_from(&rows);
        let held = held_out(&engine, &rows);
        assert!(
            held.iter().all(|h| h.0 >= TARGET_ACCURACY),
            "precondition: the calibrated chance clears the target ({:?})",
            held.first()
        );
        let right = held.iter().filter(|h| h.1).count();
        assert!(crate::stats::wilson_lower(right, held.len(), Z) < TARGET_ACCURACY);
        assert!(matches!(state_of(&rows), KindState::AlwaysAsk { .. }));
    }

    #[test]
    fn every_ask_reason_has_its_own_code_and_message() {
        let all = [
            (AskReason::Disabled, "disabled", "local decisions are off"),
            (
                AskReason::NotAllowListed,
                "not_allow_listed",
                "this kind of decision always asks",
            ),
            (AskReason::Pinned, "pinned", "pinned to always ask"),
            (
                AskReason::GuardFlagged,
                "guard_flagged",
                "input flagged by the guard",
            ),
            (
                AskReason::NotEnoughData,
                "not_enough_data",
                "not enough data yet",
            ),
            (
                AskReason::BelowTarget,
                "below_target",
                "accuracy has not cleared the target",
            ),
            (
                AskReason::Unscored,
                "unscored",
                "options carry no confidence",
            ),
            (
                AskReason::BelowThreshold {
                    probability: 0.5,
                    threshold: 0.9,
                },
                "below_threshold",
                "below the calibrated threshold",
            ),
            (
                AskReason::ActionNotAllowed,
                "action_not_allowed",
                "the chosen action is not an internal one",
            ),
            (
                AskReason::AuditSample,
                "audit_sample",
                "audit sample, asking to keep calibration honest",
            ),
            (
                AskReason::LedgerUnavailable,
                "ledger_unavailable",
                "could not log the decision first",
            ),
            (
                AskReason::PoAskOnly,
                "po_ask_only",
                "PO interpretations always ask",
            ),
        ];
        for (reason, code, message) in all {
            assert_eq!(reason.code(), code);
            assert_eq!(reason.message(), message);
        }
    }

    #[test]
    fn b6_review_dispute_with_no_data_asks_and_the_gate_text_says_not_enough_data() {
        let engine = engine_from(&[]);
        let st = engine
            .status()
            .into_iter()
            .find(|s| s.kind == "review-dispute")
            .expect("review-dispute is a listed kind");
        assert!(
            matches!(st.state, KindState::NotEnoughData { .. }),
            "{st:?}"
        );
        for r in crate::fixture::dispute_rows(40, 3) {
            assert_eq!(
                engine.decide(&crate::fixture::dispute_request(&r)),
                Verdict::Ask(AskReason::NotEnoughData)
            );
        }
        // A handful of rows is still below the derived minimum.
        let few = engine_from(&crate::fixture::dispute_rows(need_rows() / 4, 1));
        assert_eq!(
            few.decide(&crate::fixture::dispute_request(
                &crate::fixture::dispute_rows(1, 9)[0]
            )),
            Verdict::Ask(AskReason::NotEnoughData)
        );
    }

    fn need_rows() -> usize {
        min_evaluated(TARGET_ACCURACY, Z) * 5
    }

    #[test]
    fn b6_review_dispute_with_enough_consistent_labels_clears_the_gate_and_decides_the_reversible_verdicts_only(
    ) {
        let engine = engine_from(&crate::fixture::dispute_rows(3000, 1));
        let st = engine
            .status()
            .into_iter()
            .find(|s| s.kind == "review-dispute")
            .unwrap();
        assert!(matches!(st.state, KindState::Calibrated { .. }), "{st:?}");
        let (mut acted, mut right) = (0, 0);
        for r in crate::fixture::dispute_rows(600, 7) {
            let mut req = crate::fixture::dispute_request(&r);
            req.id = format!("x{}", r.id);
            if let Verdict::Act {
                kind, option_index, ..
            } = engine.decide(&req)
            {
                assert_eq!(kind, "review-dispute");
                // A follow-up story is a Jira write: it is never decided by the model.
                assert_ne!(option_index, 1, "a follow-up story must always ask");
                acted += 1;
                right += usize::from(r.choice == format!("option:{}", option_index + 1));
            }
        }
        assert!(
            acted > 100 && right as f64 / acted as f64 >= 0.95,
            "{right}/{acted}"
        );
    }
}
