// E7: event triggers that come from the inbox. A watcher compares each inbox
// snapshot with the previous one and reports what is new: a PR that was not
// there before (`prOpened`), a ticket newly assigned to the person
// (`ticketAssigned`). The first snapshot only primes the baseline, so opening
// VS Code never fires an event for everything already in the inbox. An event
// that happens while VS Code is closed is not replayed: only time triggers
// catch up. Free of `vscode`.

import type { InboxSnapshot } from '../inbox/types.js';

export interface InboxEventKeys {
  prs: string[];
  tickets: string[];
}

export function keysOf(snapshot: InboxSnapshot): InboxEventKeys | undefined {
  // A snapshot that failed or was refused says nothing about what is new.
  if (!snapshot.result || snapshot.refused || snapshot.errors.prs || snapshot.errors.tickets) return undefined;
  const prs: string[] = [];
  const tickets: string[] = [];
  for (const g of snapshot.result.groups) {
    for (const p of g.prs) prs.push(`${p.repo}#${p.number}`);
    for (const t of g.tickets) if (t.kind === 'assigned') tickets.push(t.key);
  }
  return { prs, tickets };
}

export class InboxEventWatcher {
  private known: { prs: Set<string>; tickets: Set<string> } | undefined;

  /** Feeds a snapshot; returns the keys that are new since the last usable one. */
  observe(snapshot: InboxSnapshot): InboxEventKeys {
    const keys = keysOf(snapshot);
    if (!keys) return { prs: [], tickets: [] };
    if (!this.known) {
      this.known = { prs: new Set(keys.prs), tickets: new Set(keys.tickets) };
      return { prs: [], tickets: [] };
    }
    const fresh = { prs: keys.prs.filter((k) => !this.known!.prs.has(k)), tickets: keys.tickets.filter((k) => !this.known!.tickets.has(k)) };
    for (const k of keys.prs) this.known.prs.add(k);
    for (const k of keys.tickets) this.known.tickets.add(k);
    return fresh;
  }
}
