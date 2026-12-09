// Where Mark as Ready takes a ticket, from the PO boards the window watches. The cockpit sets the
// lookup when its board watch starts; the PO actions read it. Unknown (no watch, or the ticket on no watched board): the Backlog ready mark stands in.

export type ReadyMove = { already: true } | { already: false; to: string };

let lookup: ((key: string) => ReadyMove | undefined) | undefined;

export function setReadyMove(fn: ((key: string) => ReadyMove | undefined) | undefined): void {
  lookup = fn;
}

let statuses: (() => ReadonlySet<string>) | undefined;

/** The watched boards' Ready-column statuses (lower case), as last read; empty when none is known. */
export function setReadyStatuses(fn: (() => ReadonlySet<string>) | undefined): void {
  statuses = fn;
}

export function readyStatusesKnown(): string[] {
  try {
    return [...(statuses?.() ?? [])];
  } catch {
    return [];
  }
}

export function readyMoveOf(key: string): ReadyMove | undefined {
  try {
    return lookup?.(key);
  } catch {
    return undefined;
  }
}
