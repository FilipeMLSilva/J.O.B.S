//! The statistics that replace guessed constants: the Wilson lower bound,
//! the data-sufficiency minimum derived from it, isotonic calibration and
//! reliability bins.

use serde::Serialize;

/// 95% two-sided normal quantile for the Wilson interval.
pub const Z: f64 = 1.96;
/// Default target accuracy (kink 3: 95%, the owner's to change).
pub const TARGET_ACCURACY: f64 = 0.95;

/// Lower end of the Wilson score interval for `correct` out of `n`.
pub fn wilson_lower(correct: usize, n: usize, z: f64) -> f64 {
    if n == 0 {
        return 0.0;
    }
    let n = n as f64;
    let p = correct as f64 / n;
    let z2 = z * z;
    let centre = p + z2 / (2.0 * n);
    let spread = z * (p * (1.0 - p) / n + z2 / (4.0 * n * n)).sqrt();
    ((centre - spread) / (1.0 + z2 / n)).max(0.0)
}

/// The minimum number of held-out decisions before a target can be proven at
/// all: the smallest `n` at which even a perfect record (n of n right) has a
/// Wilson lower bound at or above `target`. Below this, no accuracy,
/// however good, is statistically distinguishable from "below target", so
/// the model reports "not enough data yet". For 95% / z=1.96 this is 73.
pub fn min_evaluated(target: f64, z: f64) -> usize {
    (1..1_000_000)
        .find(|&n| wilson_lower(n, n, z) >= target)
        .unwrap_or(usize::MAX)
}

/// Isotonic (monotone non-decreasing) calibration map, fitted by pool
/// adjacent violators, with each block's mean shrunk by a Laplace prior so a
/// small all-correct block never states 1.0.
#[derive(Debug, Clone, Default)]
pub struct Isotonic {
    uppers: Vec<f64>,
    values: Vec<f64>,
}

impl Isotonic {
    /// `pairs` are (raw score, 1.0 if right else 0.0).
    pub fn fit(pairs: &[(f64, f64)]) -> Self {
        let mut sorted = pairs.to_vec();
        sorted.sort_by(|a, b| a.0.total_cmp(&b.0));
        // (sum_y, count, max_x)
        let mut blocks: Vec<(f64, f64, f64)> = Vec::new();
        for (x, y) in sorted {
            blocks.push((y, 1.0, x));
            while blocks.len() >= 2 {
                let n = blocks.len();
                let (a, b) = (blocks[n - 2], blocks[n - 1]);
                // `>=`: equal means pool too, so a run of identical outcomes is one
                // block, not many single-sample blocks each shrunk by the prior.
                if a.0 / a.1 >= b.0 / b.1 {
                    blocks.truncate(n - 2);
                    blocks.push((a.0 + b.0, a.1 + b.1, b.2));
                } else {
                    break;
                }
            }
        }
        Self {
            uppers: blocks.iter().map(|b| b.2).collect(),
            values: blocks.iter().map(|b| (b.0 + 1.0) / (b.1 + 2.0)).collect(),
        }
    }

    pub fn is_fitted(&self) -> bool {
        !self.values.is_empty()
    }

    pub fn predict(&self, x: f64) -> f64 {
        if self.values.is_empty() {
            return 0.0;
        }
        let i = self
            .uppers
            .iter()
            .position(|u| x <= *u)
            .unwrap_or(self.values.len() - 1);
        self.values[i]
    }
}

/// One reliability bin: what was stated versus how often it was right.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Bin {
    pub lo: f64,
    pub hi: f64,
    pub n: usize,
    pub mean_stated: f64,
    pub accuracy: f64,
}

/// Ten equal bins over [0, 1] of (stated probability, was right).
pub fn reliability(samples: &[(f64, bool)]) -> Vec<Bin> {
    (0..10)
        .filter_map(|i| {
            let (lo, hi) = (i as f64 / 10.0, (i + 1) as f64 / 10.0);
            let inb: Vec<&(f64, bool)> = samples
                .iter()
                .filter(|(p, _)| *p >= lo && (*p < hi || (i == 9 && *p <= 1.0)))
                .collect();
            if inb.is_empty() {
                return None;
            }
            let n = inb.len();
            Some(Bin {
                lo,
                hi,
                n,
                mean_stated: inb.iter().map(|s| s.0).sum::<f64>() / n as f64,
                accuracy: inb.iter().filter(|s| s.1).count() as f64 / n as f64,
            })
        })
        .collect()
}

/// The Brier score of (stated probability, was right) samples: the mean squared
/// gap between what was stated and what happened (0 is perfect, 0.25 is a
/// coin-flip statement of 0.5). `None` with no samples: never a made-up 0.
pub fn brier(samples: &[(f64, bool)]) -> Option<f64> {
    if samples.is_empty() {
        return None;
    }
    let sum: f64 = samples
        .iter()
        .map(|(p, ok)| {
            let y = if *ok { 1.0 } else { 0.0 };
            (p - y) * (p - y)
        })
        .sum();
    Some(sum / samples.len() as f64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn brier_is_the_mean_squared_gap_with_a_known_value() {
        // (0.1^2 + 0.2^2 + 0.3^2 + 0.6^2) / 4 = 0.5 / 4
        let s = [(0.9, true), (0.8, true), (0.3, false), (0.6, false)];
        assert!((brier(&s).unwrap() - 0.125).abs() < 1e-12);
        assert_eq!(brier(&[(1.0, true), (0.0, false)]), Some(0.0));
        assert_eq!(brier(&[(1.0, false)]), Some(1.0));
        assert_eq!(brier(&[]), None);
    }

    #[test]
    fn rule_min_evaluated_is_the_smallest_n_where_a_perfect_record_clears_the_target() {
        let n = min_evaluated(TARGET_ACCURACY, Z);
        assert_eq!(n, 73);
        assert!(wilson_lower(n, n, Z) >= TARGET_ACCURACY);
        assert!(wilson_lower(n - 1, n - 1, Z) < TARGET_ACCURACY);
        // A stricter target needs more data, a looser one less.
        assert!(min_evaluated(0.99, Z) > n);
        assert!(min_evaluated(0.90, Z) < n);
    }

    #[test]
    fn wilson_lower_is_below_the_observed_rate_and_tightens_with_n() {
        assert!(wilson_lower(95, 100, Z) < 0.95);
        assert!(wilson_lower(950, 1000, Z) > wilson_lower(95, 100, Z));
        assert_eq!(wilson_lower(0, 0, Z), 0.0);
    }

    #[test]
    fn isotonic_is_monotone_and_pools_violations() {
        let pairs = [(0.1, 0.0), (0.2, 1.0), (0.3, 0.0), (0.8, 1.0), (0.9, 1.0)];
        let iso = Isotonic::fit(&pairs);
        let mut last = 0.0;
        for i in 0..=100 {
            let v = iso.predict(i as f64 / 100.0);
            assert!(v >= last - 1e-12);
            last = v;
        }
        assert!(iso.predict(0.95) > iso.predict(0.05));
    }

    #[test]
    fn reliability_bins_count_every_sample_once() {
        let s: Vec<(f64, bool)> = (0..100).map(|i| (i as f64 / 99.0, i % 2 == 0)).collect();
        let bins = reliability(&s);
        assert_eq!(bins.iter().map(|b| b.n).sum::<usize>(), 100);
    }
}
