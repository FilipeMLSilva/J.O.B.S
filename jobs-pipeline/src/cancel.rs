//! A cooperative cancellation token (the design notes B2: "kill switch ...
//! cancels every running pipeline"). Deliberately the simplest thing that
//! works: one `Arc<AtomicBool>`, checked by the pipeline itself between
//! stages and inside its poll loop — never pre-empted, never torn down mid
//! step. A stage already in flight when `cancel()` is called always finishes
//! that one step; the check happens at the *next* boundary, which is what
//! "cooperative" means here.
//!
//! `jobs-core`'s `control_rpc::KillSwitch` is the registry that hands these
//! out and cancels every one it holds on `control/stopAll` — this type
//! itself knows nothing about "every running pipeline"; it is the unit one
//! registry entry is built from.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[derive(Debug, Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    pub fn new() -> Self {
        Self(Arc::new(AtomicBool::new(false)))
    }

    /// Request cancellation. Idempotent — calling this more than once has no
    /// further effect.
    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fresh_token_is_not_cancelled() {
        assert!(!CancelToken::new().is_cancelled());
    }

    #[test]
    fn cancel_is_visible_through_every_clone() {
        let token = CancelToken::new();
        let clone = token.clone();
        token.cancel();
        assert!(clone.is_cancelled());
    }

    #[test]
    fn cancel_is_idempotent() {
        let token = CancelToken::new();
        token.cancel();
        token.cancel();
        assert!(token.is_cancelled());
    }
}
