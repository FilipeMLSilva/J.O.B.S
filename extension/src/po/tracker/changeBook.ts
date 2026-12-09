// The changes others made to the PO's tickets, as the tracker found them and as `keepChange` / `revertChange` look them up.
// `vscode`-free. The tracker's Jira source (sources.ts) fills it; the PO actions read it.

import type { PoChange, PoChangePort } from '../actions/types.js';

export class ChangeBook implements PoChangePort {
  private readonly byId = new Map<string, PoChange>();

  /** Replaces what is known about one ticket. */
  setFor(key: string, changes: readonly PoChange[]): void {
    for (const k of [...this.byId.keys()]) if (k.startsWith(`${key}|`)) this.byId.delete(k);
    for (const c of changes) this.byId.set(`${key}|${c.id}`, c);
  }

  async get(key: string, changeId: string): Promise<PoChange | undefined> {
    return this.byId.get(`${key}|${changeId}`);
  }

  list(key?: string): PoChange[] {
    return [...this.byId.values()].filter((c) => !key || c.key === key);
  }
}

let shared: ChangeBook | undefined;
/** The one book of this window. */
export function poChangeBook(): ChangeBook {
  shared ??= new ChangeBook();
  return shared;
}
