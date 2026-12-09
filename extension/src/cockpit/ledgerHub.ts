// The one work ledger of this window, reachable by the files that start or finish work (the Dev pipeline host, the ad-hoc promotion, the
// chat scope guard) without importing the cockpit's panel. Until the cockpit is registered every call is a no-op. `vscode`-free.

import type { WorkLedger } from './ledger.js';
import type { StartControl } from './startControl.js';

let current: WorkLedger | undefined;

export function setWorkLedger(l: WorkLedger | undefined): void {
  current = l;
}

/** The ledger, or undefined before `registerCockpit` ran (then nothing is recorded, nothing breaks). */
export function workLedger(): WorkLedger | undefined {
  return current;
}

let control: StartControl | undefined;

/** The ONE "Assign to me" -> "Start" control (the cockpit builds it); the Ticket Viewer's "Assign & start" uses the same one. */
export function setStartControl(c: StartControl | undefined): void {
  control = c;
}

export function startControlNow(): StartControl | undefined {
  return control;
}

let visibleProbe: (() => boolean) | undefined;

/** The cockpit says whether a webview of it (tab or side view) is open and visible. Absent: none is. */
export function setCockpitVisible(p: (() => boolean) | undefined): void {
  visibleProbe = p;
}

export type CockpitGone = 'hidden' | 'closed';

const hiddenListeners = new Set<(reason: CockpitGone) => void>();

/** Called when the cockpit closes or hides, with why (`hidden` is still open in a background tab, `closed` is disposed); returns the unsubscribe. */
export function onCockpitHidden(listener: (reason: CockpitGone) => void): () => void {
  hiddenListeners.add(listener);
  return () => void hiddenListeners.delete(listener);
}

/** The cockpit's webview closed or was hidden: whoever waits on it as a surface is told once. No reason means closed (the safe, loud one). */
export function notifyCockpitHidden(reason: CockpitGone = 'closed'): void {
  for (const l of [...hiddenListeners]) {
    try {
      l(reason);
    } catch {
      /* a listener must not stop the others */
    }
  }
}

export function cockpitVisible(): boolean {
  try {
    return visibleProbe?.() === true;
  } catch {
    return false;
  }
}
