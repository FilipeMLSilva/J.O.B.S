//! The runtime guard's central chokepoint (the design notes B1 + P2):
//! "every side-effecting action ... goes through one `Gate::check(mode,
//! tool)`". `jobs-pipeline`'s `dev` and `po` modules call this at their
//! real tool-call sites; `jobs-core`'s `mode_rpc.rs` exposes it to the
//! extension over the bridge (`mode/checkTool`) so the UI can pre-flight a
//! command before ever reaching the sidecar's own execution path.
//!
//! `Gate::check` is a pure function over a fixed table — no I/O, no
//! `Mutex`, nothing to initialize — deliberately, so both callers above
//! can use it identically and a test never has to construct anything more
//! than a `Mode` and a `Tool`.
//!
//! **The rule table, stated once here rather than scattered per call
//! site:**
//! - [`crate::tool::Tool::PrMerge`] is refused in every mode. There is no
//!   mode that unlocks it (the design notes B1: "`gh pr merge` etc. not
//!   callable"), so its refusal carries no "switch mode" pointer.
//! - [`crate::tool::DEV_ONLY_TOOLS`] are allowed only in [`Mode::Dev`];
//!   refused in [`Mode::Po`] with a "Switch to Dev mode" pointer.
//! - [`crate::tool::PO_ONLY_TOOLS`] are allowed only in [`Mode::Po`];
//!   refused in [`Mode::Dev`] with a "Switch to PO mode" pointer.
//! - [`crate::tool::MODE_INDEPENDENT_TOOLS`] (Jira/Confluence writes) are
//!   allowed in both modes — "Jira write-back stays approval-gated as
//!   everywhere else" (the design notes's Mode gate section): the mode
//!   gate is not what stops these, A7's Approval popup is.
//!
//! **Never auto-switches.** [`GateRefusal`] only ever *describes* the
//! refusal and the pointer to follow; nothing in this module changes
//! `mode` on a caller's behalf.

use crate::mode::Mode;
use crate::tool::{Tool, DEV_ONLY_TOOLS, PO_ONLY_TOOLS};
use std::fmt;

/// A refused `Gate::check` call: which tool, under which mode, why, and
/// (when one applies) the exact pointer a user-facing message should
/// show. Never constructed to represent success — see `Gate::check`'s
/// `Result`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GateRefusal {
    pub tool: Tool,
    pub mode: Mode,
    pub message: String,
    /// `Some("Switch to Dev mode")` / `Some("Switch to PO mode")` — the
    /// one thing a refused caller can do about it. `None` only for
    /// `Tool::PrMerge`, which no mode switch unlocks.
    pub pointer: Option<String>,
}

impl fmt::Display for GateRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.pointer {
            Some(pointer) => write!(f, "{} ({pointer})", self.message),
            None => write!(f, "{}", self.message),
        }
    }
}

impl std::error::Error for GateRefusal {}

pub struct Gate;

impl Gate {
    /// The single chokepoint every side-effecting tool call must pass
    /// through. `Ok(())` means the call may proceed *as far as the mode
    /// gate is concerned* — approval gating (A7), secret scanning and
    /// sensitive-ticket routing are separate, independent checks a caller
    /// still has to apply where they're relevant.
    pub fn check(mode: Mode, tool: Tool) -> Result<(), GateRefusal> {
        if tool == Tool::PrMerge {
            return Err(GateRefusal {
                tool,
                mode,
                message: "gh pr merge is never callable".to_string(),
                pointer: None,
            });
        }

        if DEV_ONLY_TOOLS.contains(&tool) {
            return if mode == Mode::Dev {
                Ok(())
            } else {
                Err(GateRefusal {
                    tool,
                    mode,
                    message: format!("'{tool}' is a Dev-mode tool, not callable in PO mode"),
                    pointer: Some(Mode::Dev.switch_pointer()),
                })
            };
        }

        if PO_ONLY_TOOLS.contains(&tool) {
            return if mode == Mode::Po {
                Ok(())
            } else {
                Err(GateRefusal {
                    tool,
                    mode,
                    message: format!("'{tool}' is a PO-mode tool, not callable in Dev mode"),
                    pointer: Some(Mode::Po.switch_pointer()),
                })
            };
        }

        // Mode-independent tools (Jira/Confluence writes): the mode gate
        // never blocks them.
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tool::MODE_INDEPENDENT_TOOLS;

    /// M1 breakpoint: "in PO mode all 5 dev tools are refused, each with
    /// the pointer."
    #[test]
    fn po_mode_refuses_every_dev_tool_with_the_dev_pointer() {
        let mut refused = 0;
        for tool in DEV_ONLY_TOOLS {
            let err = Gate::check(Mode::Po, tool)
                .expect_err(&format!("{tool} should be refused in PO mode"));
            assert_eq!(err.pointer.as_deref(), Some("Switch to Dev mode"));
            refused += 1;
        }
        assert_eq!(refused, DEV_ONLY_TOOLS.len());
    }

    /// M1 breakpoint: "in Dev mode both story tools are refused."
    #[test]
    fn dev_mode_refuses_every_po_tool_with_the_po_pointer() {
        let mut refused = 0;
        for tool in PO_ONLY_TOOLS {
            let err = Gate::check(Mode::Dev, tool)
                .expect_err(&format!("{tool} should be refused in Dev mode"));
            assert_eq!(err.pointer.as_deref(), Some("Switch to PO mode"));
            refused += 1;
        }
        assert_eq!(refused, PO_ONLY_TOOLS.len());
    }

    /// M1 breakpoint: "gh pr merge is refused in both modes."
    #[test]
    fn pr_merge_is_refused_in_both_modes() {
        for mode in [Mode::Dev, Mode::Po] {
            let err =
                Gate::check(mode, Tool::PrMerge).expect_err("pr_merge must never be callable");
            assert_eq!(err.pointer, None);
        }
    }

    #[test]
    fn dev_mode_allows_every_dev_tool() {
        for tool in DEV_ONLY_TOOLS {
            assert!(
                Gate::check(Mode::Dev, tool).is_ok(),
                "{tool} should be allowed in Dev mode"
            );
        }
    }

    #[test]
    fn po_mode_allows_every_po_tool() {
        for tool in PO_ONLY_TOOLS {
            assert!(
                Gate::check(Mode::Po, tool).is_ok(),
                "{tool} should be allowed in PO mode"
            );
        }
    }

    #[test]
    fn mode_independent_tools_are_allowed_in_both_modes() {
        for tool in MODE_INDEPENDENT_TOOLS {
            assert!(
                Gate::check(Mode::Dev, tool).is_ok(),
                "{tool} should be allowed in Dev mode"
            );
            assert!(
                Gate::check(Mode::Po, tool).is_ok(),
                "{tool} should be allowed in PO mode"
            );
        }
    }

    #[test]
    fn refusal_display_includes_the_pointer_when_there_is_one() {
        let err = Gate::check(Mode::Po, Tool::PrOpen).unwrap_err();
        let text = err.to_string();
        assert!(text.contains("Switch to Dev mode"));
    }

    #[test]
    fn refusal_display_has_no_pointer_text_for_pr_merge() {
        let err = Gate::check(Mode::Dev, Tool::PrMerge).unwrap_err();
        assert!(!err.to_string().contains("Switch to"));
    }
}
