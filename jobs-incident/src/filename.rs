//! The report's on-disk filename (the design notes B7): `YYYY-MM-
//! DDTHH-MM-SSZ_<system>_<stage>.report.md`, written under
//! `<globalStorage>/incident-reports/` (the extension owns handing this
//! crate that directory — see `report::write_report`'s doc comment).

use crate::system::SystemComponent;
use crate::timestamp::format_filename_stamp;

/// Lowercase, `[a-z0-9-]` only, no repeated or edge hyphens. Used for both
/// `SystemComponent::Other`'s slug and the `stage` segment of the
/// filename, so a stage like "Poll (retry 2)" becomes "poll-retry-2".
pub fn slugify(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut last_was_hyphen = true; // starts true so a leading separator is dropped
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_was_hyphen = false;
        } else if !last_was_hyphen {
            out.push('-');
            last_was_hyphen = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "unspecified".to_string()
    } else {
        out
    }
}

/// `2026-09-29T12-00-00Z_jobs-pipeline-dev_poll.report.md`.
pub fn report_filename(unix_secs: u64, system: &SystemComponent, stage: &str) -> String {
    format!(
        "{}_{}_{}.report.md",
        format_filename_stamp(unix_secs),
        system.slug(),
        slugify(stage)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugify_lowercases_and_collapses_separators() {
        assert_eq!(slugify("Poll (retry 2)"), "poll-retry-2");
        assert_eq!(slugify("  leading/trailing  "), "leading-trailing");
        assert_eq!(slugify("already-slug"), "already-slug");
    }

    #[test]
    fn slugify_of_an_empty_or_all_punctuation_string_is_never_empty() {
        assert_eq!(slugify(""), "unspecified");
        assert_eq!(slugify("***"), "unspecified");
    }

    #[test]
    fn report_filename_matches_the_specified_format() {
        let name = report_filename(1_790_683_200, &SystemComponent::JobsPipelineDev, "poll");
        assert_eq!(
            name,
            "2026-09-29T12-00-00Z_jobs-pipeline-dev_poll.report.md"
        );
    }

    #[test]
    fn report_filename_has_no_colons_or_spaces() {
        let name = report_filename(1_790_683_200, &SystemComponent::Wizard, "Copilot Step");
        assert!(!name.contains(':'));
        assert!(!name.contains(' '));
    }
}
