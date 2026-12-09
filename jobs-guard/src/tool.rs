//! Every side-effecting action the extension can ask the sidecar to take
//! (the design notes, B1: "every side-effecting action ... goes through
//! one `Gate::check(mode, tool)`"). A closed list on purpose — an action
//! that isn't named here can't be gated, so adding a new side-effecting
//! call site anywhere in J.O.B.S means adding it here first.

use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Tool {
    /// Assign a ticket + fixed plan to the coding agent (Dev mode).
    CodingAgentAssign,
    /// Any write to a file inside a target repo (Dev mode).
    RepoWrite,
    /// Create a branch in a target repo (Dev mode).
    BranchCreate,
    /// Open a pull request (Dev mode).
    PrOpen,
    /// Post a PR review (Dev mode).
    PrReviewPost,
    /// Write to Jira (either mode — approval-gated, not mode-gated; see
    /// `Gate::check`'s doc comment).
    JiraWrite,
    /// Write to Confluence (either mode — approval-gated, not mode-gated).
    ConfluenceWrite,
    /// `gh pr merge` or equivalent. Never callable in either mode — see
    /// the design notes B1: "`gh pr merge` etc. not callable."
    PrMerge,
    /// Refine an existing user story (PO mode).
    RefineStory,
    /// Create a new user story from a raw idea (PO mode).
    CreateStory,
}

/// The 5 tools B1/P2's Dev-only allow-list covers, in the exact order
/// the design notes's P2 breakpoint lists them ("coding agent, repo
/// write, branch, PR open, PR review") — used by the gate's own matrix
/// test and available to any other caller that wants "every dev tool"
/// without re-listing them.
pub const DEV_ONLY_TOOLS: [Tool; 5] = [
    Tool::CodingAgentAssign,
    Tool::RepoWrite,
    Tool::BranchCreate,
    Tool::PrOpen,
    Tool::PrReviewPost,
];

/// The 2 tools P2's PO-only allow-list covers ("Dev mode attempts
/// refine/create story").
pub const PO_ONLY_TOOLS: [Tool; 2] = [Tool::RefineStory, Tool::CreateStory];

/// Tools available in both modes, gated elsewhere (by approval, per A7),
/// never by `Mode` alone.
pub const MODE_INDEPENDENT_TOOLS: [Tool; 2] = [Tool::JiraWrite, Tool::ConfluenceWrite];

impl Tool {
    pub fn as_str(self) -> &'static str {
        match self {
            Tool::CodingAgentAssign => "coding_agent_assign",
            Tool::RepoWrite => "repo_write",
            Tool::BranchCreate => "branch_create",
            Tool::PrOpen => "pr_open",
            Tool::PrReviewPost => "pr_review_post",
            Tool::JiraWrite => "jira_write",
            Tool::ConfluenceWrite => "confluence_write",
            Tool::PrMerge => "pr_merge",
            Tool::RefineStory => "refine_story",
            Tool::CreateStory => "create_story",
        }
    }
}

/// Parses a tool's `as_str()` form back into a `Tool` — jobs-core's
/// `mode_rpc.rs` uses this for the `mode/checkTool` RPC method, the same
/// string-matching approach `mode::parse_mode` uses rather than a `serde`
/// derive (see this crate's Cargo.toml doc comment).
pub fn parse_tool(s: &str) -> Option<Tool> {
    match s.trim() {
        "coding_agent_assign" => Some(Tool::CodingAgentAssign),
        "repo_write" => Some(Tool::RepoWrite),
        "branch_create" => Some(Tool::BranchCreate),
        "pr_open" => Some(Tool::PrOpen),
        "pr_review_post" => Some(Tool::PrReviewPost),
        "jira_write" => Some(Tool::JiraWrite),
        "confluence_write" => Some(Tool::ConfluenceWrite),
        "pr_merge" => Some(Tool::PrMerge),
        "refine_story" => Some(Tool::RefineStory),
        "create_story" => Some(Tool::CreateStory),
        _ => None,
    }
}

impl fmt::Display for Tool {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_tool_round_trips_through_its_string_form() {
        let all = [
            Tool::CodingAgentAssign,
            Tool::RepoWrite,
            Tool::BranchCreate,
            Tool::PrOpen,
            Tool::PrReviewPost,
            Tool::JiraWrite,
            Tool::ConfluenceWrite,
            Tool::PrMerge,
            Tool::RefineStory,
            Tool::CreateStory,
        ];
        for tool in all {
            assert_eq!(parse_tool(tool.as_str()), Some(tool), "tool={tool:?}");
        }
    }

    #[test]
    fn unknown_tool_strings_parse_to_none() {
        assert_eq!(parse_tool("gh_pr_merge"), None);
        assert_eq!(parse_tool(""), None);
    }

    #[test]
    fn dev_only_and_po_only_and_mode_independent_lists_are_disjoint() {
        for t in DEV_ONLY_TOOLS {
            assert!(!PO_ONLY_TOOLS.contains(&t));
            assert!(!MODE_INDEPENDENT_TOOLS.contains(&t));
        }
        for t in PO_ONLY_TOOLS {
            assert!(!MODE_INDEPENDENT_TOOLS.contains(&t));
        }
    }
}
