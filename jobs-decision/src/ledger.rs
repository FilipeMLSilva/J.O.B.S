//! The per-ticket decision ledger: an append-only JSONL log, one row per
//! answered Decision or Approval. Rows are grouped by `ticket_id` rather
//! than split into one file per ticket — [`Ledger::for_ticket`] is the
//! "per-ticket ledger" the design notes A7 asks for, read out of one shared
//! store instead of managing a directory of small files.
//!
//! Structurally mirrors `jobs-record::store::RecordStore` (open/append,
//! cached in memory, defensive redaction on the way in) — same shape,
//! different content and no retention purge (the ledger is kept longer than
//! the 90-day record, per "Kinks ironed out" #18, and nothing here purges
//! it).

use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Debug)]
pub enum LedgerError {
    Io(std::io::Error),
    Json(serde_json::Error),
}

impl fmt::Display for LedgerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            LedgerError::Io(err) => write!(f, "ledger io error: {err}"),
            LedgerError::Json(err) => write!(f, "ledger json error: {err}"),
        }
    }
}

impl std::error::Error for LedgerError {}

impl From<std::io::Error> for LedgerError {
    fn from(err: std::io::Error) -> Self {
        LedgerError::Io(err)
    }
}

impl From<serde_json::Error> for LedgerError {
    fn from(err: serde_json::Error) -> Self {
        LedgerError::Json(err)
    }
}

/// One option as it appeared on the popup at answer time — just enough to
/// reconstruct what was offered without re-deriving it later (label +
/// confidence; `recommended`/ordering is implicit in the array position).
///
/// `confidence` is `None` when the option never had a real model/estimator
/// score (PO-mode questions only know "recommended or not"). It is then
/// absent on disk, never a stand-in number: C9 calibration reads
/// [`LedgerRow::scored_options`], which skips unscored options instead of
/// treating them as 0.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LedgerOption {
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub confidence: Option<f64>,
}

/// One row: a decision or approval, what it offered, what was picked, why,
/// and its eventual outcome. the design notes A7: "Ledger rows are
/// features, options, choice and outcome, with no raw ticket text."
/// `features` is small typed metadata (decision kind, stage, attempt
/// number, ...) — developer-authored keys/values describing the *shape* of
/// the decision, never the ticket's own text.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LedgerRow {
    pub id: String,
    pub ticket_id: String,
    /// "decision" | "approval" — kept as a plain string rather than an enum
    /// so this crate never has to know about `jobs-pipeline`'s types (the
    /// composition root converts; see the crate doc's layering note).
    pub kind: String,
    pub features: std::collections::BTreeMap<String, String>,
    pub options: Vec<LedgerOption>,
    pub choice: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub why: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub outcome: Option<String>,
    /// Who made the choice: `"human"` or `"model"` (C9's local decision
    /// model). Absent on rows written before the field existed and on rows
    /// nobody tagged; both read as human, see [`LedgerRow::decided_by`].
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub decided_by: Option<String>,
    pub at: u64,
}

/// [`LedgerRow::decided_by`] value for a choice the person made.
pub const DECIDED_BY_HUMAN: &str = "human";
/// [`LedgerRow::decided_by`] value for a choice C9's model made alone.
pub const DECIDED_BY_MODEL: &str = "model";
/// `outcome` of a model row the person took back (C9 counts it as wrong).
pub const OUTCOME_UNDONE: &str = "undone";

impl LedgerRow {
    /// `"model"` when the local model made the choice, otherwise `"human"`
    /// (absent, `"human"` and any unrecognised value all read as human, so
    /// an old ledger parses and trains exactly as before).
    pub fn decided_by(&self) -> &str {
        match self.decided_by.as_deref() {
            Some(DECIDED_BY_MODEL) => DECIDED_BY_MODEL,
            _ => DECIDED_BY_HUMAN,
        }
    }

    /// The options that carry a real confidence, with it. This is the only
    /// way a calibration reader should look at confidences: an option with
    /// none is skipped, never read as 0.
    pub fn scored_options(&self) -> impl Iterator<Item = (&LedgerOption, f64)> {
        self.options
            .iter()
            .filter_map(|o| o.confidence.map(|c| (o, c)))
    }
}

/// Feature key carrying which mode wrote a row.
pub const MODE_FEATURE: &str = "mode";

fn row_mode(row: &LedgerRow) -> &str {
    row.features
        .get(MODE_FEATURE)
        .map(String::as_str)
        .unwrap_or("dev")
}

pub struct Ledger {
    path: PathBuf,
    rows: Vec<LedgerRow>,
}

impl Ledger {
    /// Open (creating if absent) the ledger at `path`, loading every row
    /// already on disk. A blank line is skipped; a line that fails to parse
    /// is a real error — this crate would rather fail loudly than silently
    /// drop recorded history, same rule as jobs-record.
    pub fn open(path: impl AsRef<Path>) -> Result<Self, LedgerError> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }

        let mut rows = Vec::new();
        if path.exists() {
            let file = File::open(&path)?;
            for line in BufReader::new(file).lines() {
                let line = line?;
                if line.trim().is_empty() {
                    continue;
                }
                rows.push(serde_json::from_str(&line)?);
            }
        }

        Ok(Self { path, rows })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn len(&self) -> usize {
        self.rows.len()
    }

    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }

    pub fn all(&self) -> &[LedgerRow] {
        &self.rows
    }

    pub fn for_ticket(&self, ticket_id: &str) -> Vec<&LedgerRow> {
        self.rows
            .iter()
            .filter(|r| r.ticket_id == ticket_id)
            .collect()
    }

    /// Rows tagged `mode: <mode>`. A row with no `mode` feature predates the
    /// tag and counts as Dev, the only mode that wrote rows before PO mode.
    pub fn with_mode(&self, mode: &str) -> Vec<&LedgerRow> {
        self.rows.iter().filter(|r| row_mode(r) == mode).collect()
    }

    /// Every row except those tagged `mode: <mode>` (what C9 calibration
    /// uses to leave PO answers out, or to include them by not calling this).
    pub fn excluding_mode(&self, mode: &str) -> Vec<&LedgerRow> {
        self.rows.iter().filter(|r| row_mode(r) != mode).collect()
    }

    /// Append one row: redacted defensively, written to disk and flushed
    /// before this returns, then kept in the in-memory cache.
    pub fn append(&mut self, row: LedgerRow) -> Result<(), LedgerError> {
        let row = redact(row);
        let line = serde_json::to_string(&row)?;
        let mut file = jobs_resilience::retry_io("decision ledger", || {
            OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.path)
        })?;
        writeln!(file, "{line}")?;
        file.flush()?;
        self.rows.push(row);
        Ok(())
    }
}

/// Defence-in-depth on `why` (the one field a human types freely) and on
/// each feature/option value — mirrors jobs-record::store::redact.
fn redact(mut row: LedgerRow) -> LedgerRow {
    row.why = row.why.map(|w| redact_text(&w));
    for value in row.features.values_mut() {
        *value = redact_text(value);
    }
    for opt in &mut row.options {
        opt.label = redact_text(&opt.label);
    }
    row.choice = redact_text(&row.choice);
    row
}

fn redact_text(text: &str) -> String {
    let matches = jobs_guard::secrets::find_probable_secrets(text);
    if matches.is_empty() {
        return text.to_string();
    }
    let labels: Vec<&str> = matches.iter().map(|m| m.label).collect();
    format!("[REDACTED: {}]", labels.join(", "))
}

#[cfg(test)]
mod tests {
    use super::*;

    include!("../tests/support/scratch.rs");

    fn temp_path(name: &str) -> PathBuf {
        scratch_register(std::env::temp_dir().join(format!(
            "jobs-decision-ledger-test-{}-{name}",
            std::process::id()
        )))
    }

    fn row(id: &str, ticket_id: &str, at: u64) -> LedgerRow {
        LedgerRow {
            id: id.to_string(),
            ticket_id: ticket_id.to_string(),
            kind: "decision".to_string(),
            features: std::collections::BTreeMap::from([
                ("stage".to_string(), "poll".to_string()),
                ("attempt".to_string(), "2".to_string()),
            ]),
            options: vec![
                LedgerOption {
                    label: "Retry once more".to_string(),
                    confidence: Some(0.71),
                },
                LedgerOption {
                    label: "Take over yourself".to_string(),
                    confidence: Some(0.18),
                },
            ],
            choice: "option:1".to_string(),
            why: Some("gut feel".to_string()),
            outcome: Some("verified".to_string()),
            decided_by: None,
            at,
        }
    }

    #[test]
    fn a_calibration_reader_skips_options_without_a_confidence_rather_than_reading_them_as_zero() {
        let mut r = row("p1", "po:s1", 1);
        r.options = vec![
            LedgerOption {
                label: "scored".into(),
                confidence: Some(0.6),
            },
            LedgerOption {
                label: "unscored".into(),
                confidence: None,
            },
        ];
        let scored: Vec<(&str, f64)> = r
            .scored_options()
            .map(|(o, c)| (o.label.as_str(), c))
            .collect();
        assert_eq!(scored, [("scored", 0.6)]);
        // Absent on disk, and an absent field reads back as None.
        let text = serde_json::to_string(&r).unwrap();
        assert_eq!(text.matches("confidence").count(), 1);
        let back: LedgerRow = serde_json::from_str(&text).unwrap();
        assert_eq!(back.options[1].confidence, None);
    }

    #[test]
    fn an_old_row_without_decided_by_parses_and_reads_as_human() {
        let old = r#"{"id":"d1","ticket_id":"T-1","kind":"decision","features":{},"options":[],"choice":"option:1","at":1}"#;
        let r: LedgerRow = serde_json::from_str(old).unwrap();
        assert_eq!(r.decided_by, None);
        assert_eq!(r.decided_by(), DECIDED_BY_HUMAN);
        // Absent stays absent on disk.
        assert!(!serde_json::to_string(&r).unwrap().contains("decided_by"));
        let mut m = r.clone();
        m.decided_by = Some(DECIDED_BY_MODEL.into());
        let back: LedgerRow = serde_json::from_str(&serde_json::to_string(&m).unwrap()).unwrap();
        assert_eq!(back.decided_by(), DECIDED_BY_MODEL);
        m.decided_by = Some("garbage".into());
        assert_eq!(m.decided_by(), DECIDED_BY_HUMAN);
    }

    #[test]
    fn rows_can_be_split_by_the_mode_tag() {
        let path = temp_path("mode-split");
        let _ = fs::remove_file(&path);
        let mut ledger = Ledger::open(&path).unwrap();
        ledger.append(row("d1", "T-1", 1)).unwrap(); // untagged: Dev
        let mut po = row("p1", "po:s1", 2);
        po.features.insert(MODE_FEATURE.into(), "po".into());
        ledger.append(po).unwrap();
        assert_eq!(ledger.with_mode("po").len(), 1);
        assert_eq!(ledger.with_mode("dev").len(), 1);
        assert_eq!(ledger.excluding_mode("po").len(), 1);
        assert_eq!(ledger.excluding_mode("po")[0].id, "d1");
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn appended_rows_are_readable_back_in_order() {
        let dir = temp_path("order");
        let mut ledger = Ledger::open(dir.join("ledger.jsonl")).unwrap();
        ledger.append(row("d1", "T-1", 1)).unwrap();
        ledger.append(row("d2", "T-1", 2)).unwrap();
        assert_eq!(ledger.len(), 2);
        assert_eq!(ledger.all()[0].id, "d1");
        assert_eq!(ledger.all()[1].id, "d2");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reopening_loads_what_was_persisted() {
        let dir = temp_path("reopen");
        let file_path = dir.join("ledger.jsonl");
        {
            let mut ledger = Ledger::open(&file_path).unwrap();
            ledger.append(row("d1", "T-1", 1)).unwrap();
        }
        let reopened = Ledger::open(&file_path).unwrap();
        assert_eq!(reopened.len(), 1);
        assert_eq!(reopened.all()[0].id, "d1");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn for_ticket_filters_to_that_ticket_only() {
        let dir = temp_path("filter");
        let mut ledger = Ledger::open(dir.join("ledger.jsonl")).unwrap();
        ledger.append(row("d1", "T-1", 1)).unwrap();
        ledger.append(row("d2", "T-2", 2)).unwrap();
        ledger.append(row("d3", "T-1", 3)).unwrap();
        let for_t1 = ledger.for_ticket("T-1");
        assert_eq!(for_t1.len(), 2);
        assert!(for_t1.iter().all(|r| r.ticket_id == "T-1"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_planted_secret_in_why_is_never_persisted_raw() {
        let dir = temp_path("secret");
        let file_path = dir.join("ledger.jsonl");
        let mut ledger = Ledger::open(&file_path).unwrap();
        let token = format!("ghp_{}", "A".repeat(36));
        let mut r = row("d1", "T-1", 1);
        r.why = Some(format!("use {token} to auth"));
        ledger.append(r).unwrap();

        assert!(!ledger.all()[0].why.as_ref().unwrap().contains(&token));
        let raw = fs::read_to_string(&file_path).unwrap();
        assert!(!raw.contains(&token));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn no_raw_ticket_text_field_exists_on_the_row_type() {
        // Structural guard for kink #18: LedgerRow simply has no field a
        // caller could put a ticket's title/description into — id,
        // ticket_id (an identifier, not the ticket's content), kind,
        // features/options/choice/why/outcome/at. This test documents that
        // shape so a future field addition has to consciously break it.
        let r = row("d1", "T-1", 1);
        let json = serde_json::to_value(&r).unwrap();
        let obj = json.as_object().unwrap();
        let allowed = [
            "id",
            "ticket_id",
            "kind",
            "features",
            "options",
            "choice",
            "why",
            "outcome",
            "decided_by",
            "at",
        ];
        for key in obj.keys() {
            assert!(
                allowed.contains(&key.as_str()),
                "unexpected field on LedgerRow: {key}"
            );
        }
    }
}
