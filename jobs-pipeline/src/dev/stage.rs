//

/// One step of a Dev-mode pipeline run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DevStage {
    Fetch,
    Refine,
    Plan,
    Assign,
    Poll,
    Verify,
    /// Reached only on a fully verified outcome.
    Done,
    /// Reached on any stopped run, including a flagged one — see
    /// `dev::pipeline::PipelineOutcome`.
    Failed,
}

impl DevStage {
    /// The stage that follows this one on the happy path, or `None` once
    /// terminal. `Failed` can be reached from any earlier stage, not only
    /// from `next()` — this only describes the forward walk when nothing
    /// goes wrong.
    pub fn next(self) -> Option<DevStage> {
        match self {
            DevStage::Fetch => Some(DevStage::Refine),
            DevStage::Refine => Some(DevStage::Plan),
            DevStage::Plan => Some(DevStage::Assign),
            DevStage::Assign => Some(DevStage::Poll),
            DevStage::Poll => Some(DevStage::Verify),
            DevStage::Verify => Some(DevStage::Done),
            DevStage::Done => None,
            DevStage::Failed => None,
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, DevStage::Done | DevStage::Failed)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            DevStage::Fetch => "fetch",
            DevStage::Refine => "refine",
            DevStage::Plan => "plan",
            DevStage::Assign => "assign",
            DevStage::Poll => "poll",
            DevStage::Verify => "verify",
            DevStage::Done => "done",
            DevStage::Failed => "failed",
        }
    }
}

/// The mode every Dev-mode pipeline step is tagged with. A constant rather
/// than a per-instance field because Dev mode is the only mode this crate
/// runs it under — PO mode (Stage P) never touches this stage machine.
pub const MODE: &str = "dev";

/// One recorded step of a pipeline run: which stage, which mode it ran
/// under, and a short human-readable detail. `mode` is on every record
/// (the design notes A6: "the pipeline records its mode on every step"),
/// not just on the run as a whole, so a consumer reading steps out of order
/// (or a future merged Dev+PO ledger) never has to look elsewhere to know
/// which pipeline produced a given step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepRecord {
    pub stage: DevStage,
    pub mode: &'static str,
    pub detail: String,
}

impl StepRecord {
    pub fn new(stage: DevStage, detail: impl Into<String>) -> Self {
        Self {
            stage,
            mode: MODE,
            detail: detail.into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn walks_every_stage_in_order_to_done() {
        let mut stage = DevStage::Fetch;
        let mut seen = vec![stage];
        while let Some(next) = stage.next() {
            seen.push(next);
            stage = next;
        }

        assert_eq!(
            seen,
            vec![
                DevStage::Fetch,
                DevStage::Refine,
                DevStage::Plan,
                DevStage::Assign,
                DevStage::Poll,
                DevStage::Verify,
                DevStage::Done,
            ]
        );
        assert!(stage.is_terminal());
    }

    #[test]
    fn failed_has_no_next_stage_and_is_terminal() {
        assert_eq!(DevStage::Failed.next(), None);
        assert!(DevStage::Failed.is_terminal());
    }

    #[test]
    fn non_terminal_stages_are_not_terminal() {
        assert!(!DevStage::Fetch.is_terminal());
        assert!(!DevStage::Poll.is_terminal());
    }

    #[test]
    fn step_record_always_carries_the_dev_mode_tag() {
        let step = StepRecord::new(DevStage::Fetch, "fetched T-1");
        assert_eq!(step.mode, "dev");
        assert_eq!(step.detail, "fetched T-1");
    }
}
