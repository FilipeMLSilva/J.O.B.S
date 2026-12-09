// Backlog refine-first (Stage H, 2026-10-09): the shapes. Free of `vscode`.
//
// The user: "when a new TASK enters the Backlog a toast appears with a prompt to refine in PO Mode, so that we track ambiguities
// first rather than during development." A new ticket in the backlog raises a toast; Refine runs the existing PO story checker on
// it (in PO mode, queued behind running work), and what it finds is stored against the ticket so the Ticket Viewer can badge it
// and Start development can warn.

/** One thing the checker found: a question the story leaves open. */
export interface Ambiguity {
  id: string;
  prompt: string;
  /** The checker's target: `acceptance_criteria` is a missing criterion; the rest (`vague`, `term`, `list`, `technical`, `as_a`, ...) are ambiguities. */
  kind: string;
}

/** What a person chose when Start development met open ambiguities. */
export interface StartChoice {
  at: number;
  choice: 'resolve-first' | 'start-anyway';
  /** How many were open at the time. */
  open: number;
  /** `asked` (a person answered) or `autonomous`. */
  how: string;
}

export interface BacklogWrite {
  at: number;
  kind: 'comment' | 'text';
  ok: boolean;
  /** `asked` or `autonomous`. */
  how: string;
}

/** The record kept per ticket in `backlog-refine.json`. */
export interface BacklogRecord {
  key: string;
  /** The checker session that holds the questions; `Refine story` resumes it. */
  sessionId?: string;
  refinedAt: number;
  /** Open ambiguities, then open missing acceptance criteria. Empty lists = refined. */
  ambiguities: Ambiguity[];
  missingAccs: Ambiguity[];
  resolvedAt?: number;
  /** Set when the refine fell back (no model answered, or the budget stopped it): the checker's deterministic rules alone ran. */
  fallback?: string;
  startChoices: StartChoice[];
  writes: BacklogWrite[];
  /**
   */
  markedRefined?: number;
}

/** the record with the person's "Mark as refined" (a new one when the ticket was never refined here). */
export function markRefined(prior: BacklogRecord | undefined, key: string, now: number): BacklogRecord {
  return { ...(prior ?? { key, refinedAt: now, ambiguities: [], missingAccs: [], startChoices: [], writes: [] }), markedRefined: now };
}

export const openCount = (r: BacklogRecord | undefined): number => (r ? r.ambiguities.length + r.missingAccs.length : 0);

export type BadgeState = 'refined' | 'open' | 'not-refined';

export interface Badge {
  state: BadgeState;
  open: number;
  /** "refined", "2 open ambiguities" or "not refined". */
  label: string;
}

/** The Ticket Viewer's badge for a ticket. A missing acceptance criterion counts as an open ambiguity. */
export function badgeOf(record: BacklogRecord | undefined): Badge {
  if (!record) return { state: 'not-refined', open: 0, label: 'not refined' };
  if (record.markedRefined) return { state: 'refined', open: 0, label: 'marked refined' };
  const open = openCount(record);
  if (open === 0) return { state: 'refined', open: 0, label: 'refined' };
  return { state: 'open', open, label: `${open} open ${open === 1 ? 'ambiguity' : 'ambiguities'}` };
}
