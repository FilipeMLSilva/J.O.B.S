// The closed set of 13 pills a PO tracker item may carry. Nothing else renders as a pill; the specifics go to the item's detail line.
//   Needs you   Reply | Decide | Review | Refine (amber), Unblock | Retry (red)
//   Running     Creating | Researching | Drafting (blue)
//   Watching    the Jira priority: Highest (red) | High (amber) | Medium (green) | Low (grey), toned like Dev's backlog
// `pillForKind` is an EXHAUSTIVE switch: a new item kind that is not mapped is a compile error, never a free-text pill.

import type { TrackerKind, TrackerTone } from './types.js';

// + Queued (Running): a ticket waiting its turn in a mass Jira action (jira/pacer.ts)
export const TRACKER_PILLS = ['Needs input', 'Reply', 'Decide', 'Review', 'Refine', 'Unblock', 'Retry', 'Creating', 'Researching', 'Drafting', 'Queued', 'Highest', 'High', 'Medium', 'Low'] as const;
export type TrackerPill = (typeof TRACKER_PILLS)[number];

export type PriorityPill = 'Highest' | 'High' | 'Medium' | 'Low';

/** Jira's priority as one of four pills, from its rank (0 = most urgent .. 1, see queue/states.ts `priorityRank`); no priority, or an unknown one, is Low. */
export function priorityPill(rank: number): PriorityPill {
  // by name the ranks are 0, .25, .5, .75, 1; by position in a 4-level scheme 0, .33, .67, 1 (a 3-level one 0, .5, 1)
  if (rank < 0.125) return 'Highest';
  if (rank < 0.45) return 'High';
  if (rank < 0.72) return 'Medium';
  return 'Low';
}

/** The pill of an item of this kind. Only a Watching item (`watching`) reads the priority rank. */
export function pillForKind(kind: TrackerKind, priorityRank = 2): TrackerPill {
  switch (kind) {
    // An agent of the PO waits for the person's answer: the same tag as in Dev mode
    case 'needs-input':
      return 'Needs input';
    case 'developer-question':
    case 'comment':
      return 'Reply';
    case 'gap':
    case 'decision':
    case 'pending':
    case 'priority-changed':
    case 'moved-back': // Unblock instead when a blocker is linked or the ticket is flagged (jira.ts classifyIssue)
      return 'Decide';
    case 'changed':
    case 'draft-ready':
    case 'flag':
    case 'refined':
      return 'Review';
    case 'stale':
    case 'needs-refinement':
    case 'incomplete':
      return 'Refine';
    case 'blocked':
      return 'Unblock';
    case 'refused-create':
      return 'Retry';
    case 'creating-ticket':
    case 'creating-batch':
    case 'adhoc':
      return 'Creating';
    case 'researching':
      return 'Researching';
    case 'drafting':
      return 'Drafting';
    case 'queued':
      return 'Queued';
    case 'watching':
      return priorityPill(priorityRank);
    default: {
      const unmapped: never = kind;
      throw new Error(`unmapped tracker kind: ${String(unmapped)}`);
    }
  }
}

export function toneForPill(p: TrackerPill): TrackerTone {
  switch (p) {
    case 'Needs input':
    case 'Reply':
    case 'Decide':
    case 'Review':
    case 'Refine':
      return 'yellow';
    case 'Unblock':
    case 'Retry':
    case 'Highest':
      return 'red';
    case 'Creating':
    case 'Researching':
    case 'Drafting':
    case 'Queued':
      return 'blue';
    case 'High':
      return 'yellow';
    case 'Medium':
      return 'green';
    case 'Low':
      return 'grey';
  }
}

/** Pill and tone together. */
export function pillOfKind(kind: TrackerKind, priorityRank?: number): { pill: TrackerPill; tone: TrackerTone } {
  const pill = pillForKind(kind, priorityRank);
  return { pill, tone: toneForPill(pill) };
}
