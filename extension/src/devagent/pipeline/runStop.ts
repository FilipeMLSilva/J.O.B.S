// Stops ONE ticket's pipeline run. Its stop mark (control/itemStops.ts) declines its questions and refuses its model calls and new commands;
// its open questions close; the commands it started (suites, servers, probes) are ended now. The other runs and the kill switch are untouched. No `vscode`.

import { stopItem } from '../../control/itemStops.js';
import { haltChecksFor } from './checks.js';
import type { GateRegistry } from './gates.js';

export function stopRun(key: string, why: string, gates: Pick<GateRegistry, 'pendingFor' | 'closeRun'>): { closed: number; killed: number } {
  const k = key.trim().toUpperCase();
  stopItem(k, why, 'dev');
  let closed = 0;
  for (const g of gates.pendingFor(k)) if (g.step !== 'live') closed += gates.closeRun(g.runId, why);
  return { closed, killed: haltChecksFor(k) };
}
