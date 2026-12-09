//! UTC calendar formatting with no timezone-database dependency. Every
//! caller in this crate passes a Unix timestamp (seconds) in — never wall
//! clock read here directly — so a report built from a fixture is exactly
//! reproducible in a test, and [`unix_now_secs`] is the one place that
//! actually reads the clock, kept separate so it's never accidentally
//! exercised by a test that wants determinism.
//!
//! Deliberately no `chrono`/`time` dependency: this crate is expected to
//! eventually ride inside `jobs-core`'s shipped binary (once a later
//! dispatch wires it into the pipelines' failure paths), and the workspace
//! already avoids adding dependencies where a small amount of arithmetic
//! does the job — the same reasoning `jobs-guard`'s module doc gives for
//! staying small. The calendar math below is Howard Hinnant's
//! `civil_from_days` algorithm (public domain,
//! <http://howardhinnant.github.io/date_algorithms.html>), proleptic
//! Gregorian, valid for the whole range this crate cares about.

use std::time::{SystemTime, UNIX_EPOCH};

/// The clock, in Unix seconds. The only function in this module that isn't
/// pure — everything else takes a timestamp as input.
pub fn unix_now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock is after the Unix epoch")
        .as_secs()
}

/// `2026-09-29T12:03:22Z` — the report body's own "Timestamp (UTC)" field.
pub fn format_iso8601(unix_secs: u64) -> String {
    let (y, mo, d, h, mi, s) = to_utc_parts(unix_secs);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}Z")
}

/// `2026-09-29T12-03-22Z` — colons replaced with hyphens so the string is a
/// valid filename component on every platform this crate targets (Windows
/// forbids `:` in a filename; macOS/Linux allow it but the report name
/// should look identical everywhere). This is the exact format
/// `filename::report_filename` embeds.
pub fn format_filename_stamp(unix_secs: u64) -> String {
    let (y, mo, d, h, mi, s) = to_utc_parts(unix_secs);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}-{mi:02}-{s:02}Z")
}

fn to_utc_parts(unix_secs: u64) -> (i64, u32, u32, u32, u32, u32) {
    let secs = unix_secs as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, mo, d) = civil_from_days(days);
    let h = (rem / 3600) as u32;
    let mi = ((rem % 3600) / 60) as u32;
    let s = (rem % 60) as u32;
    (y, mo, d, h, mi, s)
}

/// Days since the Unix epoch (1970-01-01) -> (year, month `1..=12`, day
/// `1..=31`), proleptic Gregorian, UTC. See the module doc for the source.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32; // [1, 12]
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn epoch_is_1970_01_01() {
        assert_eq!(format_iso8601(0), "1970-01-01T00:00:00Z");
    }

    #[test]
    fn a_known_recent_timestamp_formats_correctly() {
        // 2026-09-29T12:00:00Z, computed independently against the Unix
        // epoch day count.
        assert_eq!(format_iso8601(1_790_683_200), "2026-09-29T12:00:00Z");
    }

    #[test]
    fn filename_stamp_uses_hyphens_not_colons() {
        let stamp = format_filename_stamp(1_790_683_200);
        assert_eq!(stamp, "2026-09-29T12-00-00Z");
        assert!(!stamp.contains(':'));
    }

    #[test]
    fn leap_day_2028_round_trips() {
        // 2028-02-29T00:00:00Z (2028 is a leap year).
        // Days from epoch to 2028-02-29: computed via the same algorithm's
        // inverse is out of scope here; instead assert month/day parse
        // sanely around the boundary by checking Mar 1 follows Feb 29.
        let feb29 = 1_835_395_200u64; // 2028-02-29T00:00:00Z
        let mar1 = feb29 + 86_400;
        assert_eq!(format_iso8601(feb29), "2028-02-29T00:00:00Z");
        assert_eq!(format_iso8601(mar1), "2028-03-01T00:00:00Z");
    }

    #[test]
    fn end_of_year_boundary_rolls_over() {
        let dec31 = 1_798_761_599u64; // 2026-12-31T23:59:59Z
        assert_eq!(format_iso8601(dec31), "2026-12-31T23:59:59Z");
        assert_eq!(format_iso8601(dec31 + 1), "2027-01-01T00:00:00Z");
    }
}
