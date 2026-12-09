//! Environment facts a breakage report carries (the design notes B7):
//! "environment facts (OS, VS Code version, whether Copilot/gh/uvx are
//! present; no values)". Presence is a bool, never a path or a version
//! string of the tool itself — "no values" is the whole point: knowing
//! `uvx` is missing is useful to the maintainers, the path it would have been found
//! at is not, and is exactly the kind of machine-specific detail this
//! report exists to leave out.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnvironmentFacts {
    /// e.g. "darwin-arm64", "win32-x64" — the same platform slug
    /// `scripts/package.mjs` builds against, not a free-text `uname`
    /// string.
    pub os: String,
    /// VS Code's own version string (e.g. "1.94.2"). Not sensitive on its
    /// own — this is public product-version information, not an
    /// environment secret — so it is carried as reported rather than
    /// reduced to a bool.
    pub vscode_version: Option<String>,
    pub copilot_present: bool,
    pub gh_present: bool,
    pub uvx_present: bool,
}

impl EnvironmentFacts {
    pub fn new(os: impl Into<String>) -> Self {
        Self {
            os: os.into(),
            vscode_version: None,
            copilot_present: false,
            gh_present: false,
            uvx_present: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_defaults_every_presence_flag_to_false() {
        let env = EnvironmentFacts::new("darwin-arm64");
        assert_eq!(env.os, "darwin-arm64");
        assert!(env.vscode_version.is_none());
        assert!(!env.copilot_present);
        assert!(!env.gh_present);
        assert!(!env.uvx_present);
    }
}
