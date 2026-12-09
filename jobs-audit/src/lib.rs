//! jobs-audit: D2 and D5 of the design notes Stage D.
//!
//! - [`spend`]: the spend log (`<storage>/spend.jsonl`). J.O.B.S reaches
//!   Copilot through `vscode.lm`, which reports no dollar figure, so spend is
//!   counted in units that can be grounded: model requests and input/output
//!   characters. A cost is never estimated; the export says "unavailable".
//! - [`budget`]: D5 enforcement. A `ModelClient` decorator counts requests per
//!   run and per day; on breach it trips the run's `CancelToken` (the same
//!   token the kill switch uses) and refuses the call.
//! - [`export`]: D2. A month of PRs, ledger decisions, spend units and trace
//!   ids, rendered to markdown and JSON, every string passed through
//!   jobs-incident's `Redactor`.

pub mod budget;
pub mod export;
pub mod spend;

pub use budget::{
    write_breach_report, Breach, BreachScope, BudgetGuard, BudgetLimits, BudgetModel,
    DEFAULT_MAX_REQUESTS_PER_DAY, DEFAULT_MAX_REQUESTS_PER_RUN,
};
pub use export::{export_month, write_export, AuditError, AuditExport, AuditTotals};
pub use spend::{day_usage, totals, DayUsage, SpendLog, SpendRow, SpendTotals};
