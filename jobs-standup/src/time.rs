/// `90` -> `1h 30m`, `60` -> `1h`, `45` -> `45m`. The shape Jira's worklog
/// `time_spent` accepts.
pub fn format_duration(minutes: u64) -> String {
    let (h, m) = (minutes / 60, minutes % 60);
    match (h, m) {
        (0, m) => format!("{m}m"),
        (h, 0) => format!("{h}h"),
        (h, m) => format!("{h}h {m}m"),
    }
}

/// Unix milliseconds as `YYYY-MM-DDTHH:MM:SS.000+0000` (UTC), the timestamp
/// shape Jira's worklog `started` accepts. Howard Hinnant's civil_from_days,
/// the same hand-rolled conversion jobs-docs uses, so no date crate is needed.
pub fn iso_utc_ms(ms: u64) -> String {
    let secs = ms / 1000;
    let (days, rem) = (secs / 86_400, secs % 86_400);
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.000+0000",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn durations() {
        assert_eq!(format_duration(45), "45m");
        assert_eq!(format_duration(60), "1h");
        assert_eq!(format_duration(90), "1h 30m");
    }

    #[test]
    fn iso_is_utc_and_jira_shaped() {
        assert_eq!(iso_utc_ms(0), "1970-01-01T00:00:00.000+0000");
        assert_eq!(
            iso_utc_ms(1_759_314_245_000),
            "2025-10-01T10:24:05.000+0000"
        );
    }
}
