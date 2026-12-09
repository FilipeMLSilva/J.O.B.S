//! The git-verification seam. Production shells out to `git`/`gh` against
//! the real repo (wired in `jobs-core`, relayed through the shell like
//! everything else in Dev mode); tests and the sandbox demo use scripted
//! fakes. This is the trait `dev::pipeline::DevPipeline` uses to check the
//! coding agent's claim instead of trusting it — every method here reports
//! what git actually shows, nothing the agent said.

use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitInspectorError(pub String);

impl fmt::Display for GitInspectorError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "git inspector error: {}", self.0)
    }
}

impl std::error::Error for GitInspectorError {}

/// Read-only queries against a repo's real state. No method here takes the
/// agent's word for anything — each one is a direct fact about `repo` at
/// `branch`.
pub trait GitInspector {
    /// Does `branch` exist at all in `repo`?
    fn branch_exists(&self, repo: &str, branch: &str) -> Result<bool, GitInspectorError>;
    /// Commit identifiers/messages on `branch`, empty if there are none
    /// (including if the branch doesn't exist).
    fn commits(&self, repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError>;
    /// File paths the diff on `branch` touches, empty if there is no diff
    /// (including if the branch doesn't exist).
    fn diff_files(&self, repo: &str, branch: &str) -> Result<Vec<String>, GitInspectorError>;

    /// The diff's actual text content on `branch` — what B1's pre-PR
    /// secret scan (`dev::pipeline::DevPipeline::verify`) scans before a
    /// run can reach `PipelineOutcome::Verified`. A default method
    /// (rather than a required one) on purpose: it's new as of B1, and
    /// every existing `GitInspector` fixture across this crate's tests
    /// only ever modelled file *names*, never diff bodies, so a required
    /// method here would break every one of them. The default answers
    /// "no diff content available" (an empty string — nothing for the
    /// scanner to find), which is a safe default: it never manufactures a
    /// false block, it just means this particular fixture can't yet
    /// exercise the secret-scan path. Real production wiring (Stage B,
    /// not built yet) and any fixture that wants to exercise the scan
    /// override it.
    fn diff_content(&self, _repo: &str, _branch: &str) -> Result<String, GitInspectorError> {
        Ok(String::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_displays_the_message() {
        let err = GitInspectorError("branch not found".to_string());
        assert_eq!(err.to_string(), "git inspector error: branch not found");
    }
}
