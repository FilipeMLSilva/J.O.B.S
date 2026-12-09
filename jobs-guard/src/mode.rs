//! The Dev/PO mode boundary (the design notes, "Mode gate" / milestone P2):
//! "a hard boundary enforced in code, like the tool allow-list — never a
//! prompt instruction the model could be talked out of." `Mode` is the
//! value [`crate::gate::Gate::check`] gates every [`crate::tool::Tool`]
//! call against.
//!
//! Deliberately just two variants and a handful of string-conversion
//! helpers: this crate stays free of `serde` (see its Cargo.toml's doc
//! comment for why it stays small and dependency-light), so JSON framing
//! of a `Mode` is `jobs-core`'s job (`mode_rpc.rs`), done by matching
//! `as_str()`/`parse_mode()` rather than a derive here.

use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Mode {
    Dev,
    Po,
}

impl Mode {
    pub const DEFAULT: Mode = Mode::Dev;

    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Dev => "dev",
            Mode::Po => "po",
        }
    }

    /// The mode a "Switch to X mode" pointer would send a refused caller
    /// to — always the other one, since there are only two.
    pub fn other(self) -> Mode {
        match self {
            Mode::Dev => Mode::Po,
            Mode::Po => Mode::Dev,
        }
    }

    /// The exact wording B1/P2's pointer uses ("a clear message and a
    /// 'Switch to Dev mode' pointer", the design notes's Mode gate
    /// section) — kept as one function so `gate.rs` and any other caller
    /// never has to reassemble this string themselves.
    pub fn switch_pointer(self) -> String {
        format!("Switch to {} mode", self.display_name())
    }

    /// The mode's name as a user-facing message should render it: "Dev"
    /// (title case) or "PO" (an initialism, not a word — title-casing it
    /// would produce the wrong, unreadable "Po").
    fn display_name(self) -> &'static str {
        match self {
            Mode::Dev => "Dev",
            Mode::Po => "PO",
        }
    }
}

/// Parses `"dev"` / `"po"` (case-insensitively). Anything else is `None` —
/// callers decide what an unrecognised mode string means (jobs-core's
/// `mode_rpc.rs` turns it into an `invalid params` RPC error rather than
/// silently defaulting).
pub fn parse_mode(s: &str) -> Option<Mode> {
    match s.trim().to_lowercase().as_str() {
        "dev" => Some(Mode::Dev),
        "po" => Some(Mode::Po),
        _ => None,
    }
}

impl fmt::Display for Mode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn other_is_always_the_opposite() {
        assert_eq!(Mode::Dev.other(), Mode::Po);
        assert_eq!(Mode::Po.other(), Mode::Dev);
    }

    #[test]
    fn switch_pointer_is_capitalized() {
        assert_eq!(Mode::Dev.switch_pointer(), "Switch to Dev mode");
        assert_eq!(Mode::Po.switch_pointer(), "Switch to PO mode");
    }

    #[test]
    fn parse_mode_is_case_insensitive() {
        assert_eq!(parse_mode("DEV"), Some(Mode::Dev));
        assert_eq!(parse_mode(" po "), Some(Mode::Po));
    }

    #[test]
    fn parse_mode_rejects_unknown_strings() {
        assert_eq!(parse_mode("developer"), None);
        assert_eq!(parse_mode(""), None);
    }

    #[test]
    fn default_is_dev() {
        assert_eq!(Mode::DEFAULT, Mode::Dev);
    }
}
