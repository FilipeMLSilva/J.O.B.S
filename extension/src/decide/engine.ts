// A7's decide-panel engine (the design notes milestone A7, M2): pure logic
// behind the "J.O.B.S: Waiting on me" panel, free of `vscode` so it is unit
// testable with fakes (ports.ts) — panel.ts is the production wiring, never
// imported by a test, same split as wizard/wizardPanel.ts vs
// wizard/engine.ts.
//
// "Never blocking. It opens as a J.O.B.S panel with a toast pointing to it,
// not a modal dialog" (kink #14) is enforced here at the engine level, not
// just by panel.ts's choice of API: `refresh` only ever *notifies*, it
// never awaits an answer before returning, and it fires the notifier once
// per batch of newly-arrived items rather than once per item — so a burst
// of decisions raised together (e.g. several tickets failing near the same
// moment) never produces a burst of toasts.

import type { Answer, Decision, PendingItem } from './types.js';
import type { DecisionSidecar, Notifier } from './ports.js';

export class DecideEngine {
  private items: readonly PendingItem[] = [];

  constructor(
    private readonly sidecar: DecisionSidecar,
    private readonly notifier: Notifier,
  ) {}

  /** Everything currently waiting on a human — the panel's "Waiting on me"
   * list, read straight off the last `refresh()`. */
  get waitingOnMe(): readonly PendingItem[] {
    return this.items;
  }

  find(id: string): PendingItem | undefined {
    return this.items.find((i) => i.id === id);
  }

  /** Open the per-ticket ledger/pending store at `storagePath` — mirrors
   * record/sink.ts's `init`, same "extension's global storage directory,
   * survives a VSIX update" path (Kink #19). */
  async init(storagePath: string): Promise<{ pendingCount: number; ledgerCount: number }> {
    return this.sidecar.request('decision/init', { storagePath });
  }

  /** Pull the current pending list. If items are pending that weren't on
   * the previous list, fires exactly one toast for the whole batch — never
   * once per item, and never something that blocks on being answered. */
  async refresh(): Promise<readonly PendingItem[]> {
    const result = await this.sidecar.request<{ pending: PendingItem[] }>('decision/list', {});
    const previousIds = new Set(this.items.map((i) => i.id));
    const newlyArrived = result.pending.filter((i) => !previousIds.has(i.id));
    this.items = result.pending;
    if (newlyArrived.length > 0) {
      await this.notifier.notifyWaiting(this.items.length);
    }
    return this.items;
  }

  /** Answer a pending item. Removes it from `waitingOnMe` on success —
   * never left showing as pending after its own answer round-trips. */
  async answer(id: string, answer: Answer): Promise<unknown> {
    const result = await this.sidecar.request('decision/answer', { id, answer });
    this.items = this.items.filter((i) => i.id !== id);
    return result;
  }
}

/** Keyboard 1-4 → an `Answer` for `decision` (A7 M2: "Keyboard 1-4 picks an
 * option"). 1-3 pick that option, 1-based to match the popup's own
 * numbering; 4 (or `o`/`O`, the mock's own affordance for "Other") picks
 * Other, using whatever `otherText()` currently holds — empty/missing text
 * resolves to `undefined` rather than sending a blank Other, since there is
 * nothing useful to record yet. Any other key is `undefined`: "not a valid
 * pick for this decision", left for the caller to ignore silently. */
export function keyToAnswer(
  key: string,
  decision: Pick<Decision, 'options'>,
  otherText: () => string | undefined,
): Answer | undefined {
  if (/^[1-3]$/.test(key)) {
    const option = Number(key);
    if (option <= decision.options.length) {
      return { kind: 'chosen', option: option as 1 | 2 | 3, why: null };
    }
    return undefined;
  }
  if (key === '4' || key.toLowerCase() === 'o') {
    const text = otherText()?.trim();
    if (!text) {
      return undefined;
    }
    return { kind: 'other', text, why: null };
  }
  return undefined;
}
