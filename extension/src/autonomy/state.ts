// The effective autonomous state, published for display: the status bar, the bell, Home, the Mechanism view, chat. It is
// NOT the decision (that is `approvals.ts`, the one approval port); it only says what the port will answer right now.
// `vscode`-free.

import { allOn, autonomyChip, NONE_SKIPPED, type AutonomyChip, type SkipSettings } from './perGate.js';

let on = false;
const listeners = new Set<(on: boolean) => void>();

export function isAutonomous(): boolean {
  return on;
}

export function setAutonomousState(next: boolean): void {
  if (next === on) return;
  on = next;
  for (const l of listeners) l(on);
}

let suspended: string | undefined;

/** The kill switch is engaged (a reason) or not (undefined). While engaged, nothing is answered autonomously. */
export function setSuspended(reason: string | undefined): void {
  suspended = reason;
}

export function suspendedReason(): string | undefined {
  return suspended;
}

export function onAutonomousChanged(listener: (on: boolean) => void): { dispose(): void } {
  listeners.add(listener);
  return { dispose: () => void listeners.delete(listener) };
}

let skips: SkipSettings = { ...NONE_SKIPPED };
const skipListeners = new Set<(skips: SkipSettings) => void>();

export function setSkipState(next: SkipSettings): void {
  if (JSON.stringify(next) === JSON.stringify(skips)) return;
  skips = { ...next };
  setAutonomousState(allOn(skips));
  for (const l of skipListeners) l({ ...skips });
}

/** The confirmed switches. While the kill switch is engaged nothing is answered autonomously, so none of them counts. */
export function skipState(): SkipSettings {
  return suspended === undefined ? { ...skips } : { ...NONE_SKIPPED };
}

/** What the cockpit's chip shows and opens: `{ on, of: 7, skips }`. */
export function autonomyChipState(): AutonomyChip {
  return autonomyChip(skipState());
}

// Flow is at work (flow/host.ts sets it through the cockpit). What only marks a change "not verified" does not stop a run then: the person meets it on
// the merge card, which they alone press. Everything `approvals.ts` never answers by itself stays a question.
let flowAtWork: () => boolean = () => false;
export function setFlowAtWork(read: () => boolean): void {
  flowAtWork = read;
}
export function flowIsAtWork(): boolean {
  return suspended === undefined && flowAtWork();
}

export function onSkipsChanged(listener: (skips: SkipSettings) => void): { dispose(): void } {
  skipListeners.add(listener);
  return { dispose: () => void skipListeners.delete(listener) };
}
