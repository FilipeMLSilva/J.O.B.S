//! 90-day retention on the record's content ("Kinks ironed out" #18:
//! "Retention is split" -- this crate keeps content for `DEFAULT_RETENTION_DAYS`;
//! the decision ledger, which keeps longer because it is what calibration
//! learns from, lives elsewhere and is not this crate's concern -- it is not
//! touched anywhere in this milestone).

pub const DEFAULT_RETENTION_DAYS: u64 = 90;
const MS_PER_DAY: u64 = 24 * 60 * 60 * 1000;

/// The oldest `at` (Unix milliseconds) still inside the retention window,
/// given `now_ms` (Unix milliseconds) and a window in days. Anything
/// strictly older than this cutoff is purged by `RecordStore::purge_before`.
pub fn retention_cutoff_ms(now_ms: u64, retention_days: u64) -> u64 {
    now_ms.saturating_sub(retention_days.saturating_mul(MS_PER_DAY))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cutoff_is_now_minus_the_window() {
        let now = 100 * MS_PER_DAY;
        assert_eq!(retention_cutoff_ms(now, 90), 10 * MS_PER_DAY);
    }

    #[test]
    fn cutoff_never_underflows_before_the_epoch() {
        assert_eq!(retention_cutoff_ms(0, 90), 0);
        assert_eq!(retention_cutoff_ms(5, 90), 0);
    }
}
