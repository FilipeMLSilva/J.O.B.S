// Stop on ONE item, beside Stop all. Several runs go side by side (Start (N), Review (N)), so each Running row has its own Stop: it marks
// that ticket's work as stopped by the person, and only that ticket's. What reads it: the pipeline run's questions and approvals (declined without
// asking: nothing more is applied, committed, pushed or opened), a model call made for that ticket (refused before it is sent: models/routing.ts,
// by the ticket in scope), and the in-depth review's next step. The kill switch stays the one global stop. The owner of the work clears the mark
// when its run ends, so a later Resume runs again. In memory: a reload ends the runs anyway. No `vscode` import.

import { AsyncLocalStorage } from 'node:async_hooks';

// The mark is per KIND of work and ticket (`dev:KEY`, `review:KEY`): a pipeline run and an in-depth review of one ticket stop and clear
// independently. A call that names no kind (a model call from a chat tool) is stopped by either.
export type RunKind = 'dev' | 'review';
const stops = new Map<string, string>();
const kinds = new AsyncLocalStorage<RunKind>();

const K = (key: string): string => key.trim().toUpperCase();
const slot = (kind: RunKind, key: string): string => `${kind}:${K(key)}`;

/** Runs `fn` as work of `kind`: a model call made inside it (models/routing.ts) is stopped only by that kind's mark. */
export function withRunKind<T>(kind: RunKind, fn: () => T): T {
  return kinds.run(kind, fn);
}

/** The kind of work the current call runs as, if any. */
export function runKindInScope(): RunKind | undefined {
  return kinds.getStore();
}

/** The person stopped the `kind` work on `key`; `reason` is what its run says when it ends. */
export function stopItem(key: string, reason: string, kind: RunKind = 'dev'): void {
  if (key.trim()) stops.set(slot(kind, key), reason);
}

/** Why the work on `key` was stopped, or undefined when it was not. With `kind`: only that kind's mark; without: either. No key: undefined. */
export function itemStopReason(key: string | undefined, kind?: RunKind): string | undefined {
  if (!key || !key.trim()) return undefined;
  if (kind) return stops.get(slot(kind, key));
  return stops.get(slot('dev', key)) ?? stops.get(slot('review', key));
}

/** The run of `key` ended: a later run of it starts unstopped. Only the ending kind's mark goes; the other kind's stays. */
export function clearItemStop(key: string, kind: RunKind = 'dev'): void {
  stops.delete(slot(kind, key));
}

/**
 * Does a Stop pressed on a row still take effect on the run that just ended with `resultKind`? Not when the work already landed:
 * a delivered or committed run is history, so it completes normally (the stop mark is cleared).
 */
export function stopStillApplies(resultKind: string): boolean {
  return resultKind !== 'delivered' && resultKind !== 'committed';
}
