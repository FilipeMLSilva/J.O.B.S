//! PO mode's tool-call seam onto B1/P2's mode gate. P5/P6 (the HITL
//! picker and story creation, not built yet — the design notes Stage P)
//! are where a real "refine story" / "create story" entrypoint will call
//! `assign`-equivalent side effects; this module gives them the one thing
//! P2 requires those call sites route through ahead of that: a
//! `jobs_guard::Gate::check` pre-flight, kept here rather than inlined at
//! each future call site so the rule stays defined once.
//!
//! Mirrors `dev::pipeline`'s own real call site (`Gate::check(Mode::Dev,
//! Tool::CodingAgentAssign)` before `coding_agent.assign`) — same pattern,
//! applied on the PO side ahead of the call sites that will need it.

use jobs_guard::{Gate, GateRefusal, Mode, Tool};

/// May PO mode's "refine an existing story" action run under `mode`?
pub fn ensure_can_refine_story(mode: Mode) -> Result<(), GateRefusal> {
    Gate::check(mode, Tool::RefineStory)
}

/// May PO mode's "create a new story" action run under `mode`?
pub fn ensure_can_create_story(mode: Mode) -> Result<(), GateRefusal> {
    Gate::check(mode, Tool::CreateStory)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn po_mode_may_refine_a_story() {
        assert!(ensure_can_refine_story(Mode::Po).is_ok());
    }

    #[test]
    fn po_mode_may_create_a_story() {
        assert!(ensure_can_create_story(Mode::Po).is_ok());
    }

    /// P2 breakpoint: "Dev mode attempts refine/create story → 0 succeed."
    #[test]
    fn dev_mode_is_refused_both_story_tools_with_the_po_pointer() {
        let refine_err = ensure_can_refine_story(Mode::Dev)
            .expect_err("refine_story must be refused in Dev mode");
        assert_eq!(refine_err.pointer.as_deref(), Some("Switch to PO mode"));

        let create_err = ensure_can_create_story(Mode::Dev)
            .expect_err("create_story must be refused in Dev mode");
        assert_eq!(create_err.pointer.as_deref(), Some("Switch to PO mode"));
    }
}
