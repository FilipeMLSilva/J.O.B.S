// A7's decision/approval popup — TS-side mirror of
// jobs-pipeline/src/dev/decision.rs's data model and jobs-core/src/
// decision_rpc.rs's wire shapes. `Decision`'s own fields stay snake_case
// (`ticket_id`) because they come straight from `serde_json::to_value` on
// the Rust struct with no `rename_all`; the RPC wrapper shapes
// (`PendingItem`, `decision/init`'s result) are camelCase because
// decision_rpc.rs builds those by hand with `json!` — same mixed
// convention record_rpc.rs already uses (`storagePath`, `eventCount`
// alongside snake_case `Event` fields).

export interface DecisionOption {
  label: string;
  confidence: number;
  recommended: boolean;
}

/** A decision stop: exactly 3 options plus the implicit Other every
 * Decision carries (kink #13) — `options` is always length-3 on anything
 * that actually came from the sidecar; nothing here re-enforces that at the
 * type level the way Rust's `[DecisionOption; 3]` does, so callers that
 * render `options` should still tolerate an unexpected length rather than
 * assume it blindly. */
export interface Decision {
  id: string;
  ticket_id: string;
  question: string;
  context: string;
  options: DecisionOption[];
}

/** One pending item as `decision/list` reports it. `kind` is currently
 * always `'decision'` — `'approval'` exists in the Rust model (kink #13)
 * but nothing raises one yet (see decision.rs's own doc comment). */
export interface PendingItem {
  id: string;
  ticketId: string;
  kind: 'decision' | 'approval';
  payload: Decision;
  raisedAt: number;
}

/** How a Decision is answered — matches jobs-pipeline's `Answer` enum
 * (`#[serde(tag = "kind", rename_all = "snake_case")]`) field for field.
 * `option` is 1-based, matching the popup's own keyboard numbering (1-3
 * pick that option; 4 picks Other). */
export type Answer =
  | { kind: 'chosen'; option: 1 | 2 | 3; why: string | null }
  | { kind: 'other'; text: string; why: string | null };

export function isPendingDecision(item: PendingItem): boolean {
  return item.kind === 'decision';
}
