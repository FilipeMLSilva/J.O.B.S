// The one gate registry of this window (Stage Q), reachable by the approval port, the `jobs_answerGate` tool and the handoff context without
// importing each other. While a gate is pending the ticket's row in the cockpit is "Needs you" (the work ledger's gate); the registry's
// open/close events drive it, so a question answered in chat or in the popup both clear it, and a push or pull request question (which
// goes through the approval port, not the pipeline UI) bumps the row too. `vscode`-free.

import { randomUUID } from 'node:crypto';
import { workLedger } from '../../cockpit/ledgerHub.js';
import type { WorkLedger } from '../../cockpit/ledger.js';
import { GateRegistry, type PendingGate } from './gates.js';

let current: GateRegistry | undefined;

/** This window's id: the mark in its gate ids and the owner of the questions it puts on the shared ledger (and of its window lease). */
const WINDOW_ID = randomUUID().replace(/-/g, '').slice(0, 8);
export const windowId = (): string => WINDOW_ID;

/** The window's registry, made on first use and bound to the work ledger. */
export function gateRegistry(): GateRegistry {
  if (!current) {
    current = new GateRegistry(Date.now, `${WINDOW_ID}-`);
    bindLedger(current, workLedger);
  }
  return current;
}

/** Tests: swap the registry (or clear it). */
export function setGateRegistry(r: GateRegistry | undefined): void {
  current = r;
}

type LedgerPort = Pick<WorkLedger, 'gate' | 'clearGate'> & Partial<Pick<WorkLedger, 'list' | 'startRun' | 'remove' | 'finishRun' | 'askOpen' | 'askClose'>>;

/** A pending gate bumps its ticket's row to Needs you; the answer (from anywhere) clears it. Returns the unsubscribe. */
export function bindLedger(registry: GateRegistry, ledger: () => LedgerPort | undefined): () => void {
  // A live-action gate (lmtools/liveGate.ts) can come with no run of its ticket in the ledger (the Dev chat acts outside a pipeline run), or on a
  // delivered one: it gets a row of its own for as long as it waits, and a finished run gets its state back once it is answered.
  const liveRows = new Map<string, { was: 'created' | 'done' | 'failed'; stage?: string | undefined }>();
  return registry.subscribe({
    // The REAL step id is the ledger's gate (the cockpit picks its primary button's label from it).
    onOpen: (g: PendingGate) => {
      const L = ledger();
      if (!L) return;
      // An agent's own question marks its item (Needs input) without touching a run's own gate or status
      if (g.step === 'ask') {
        L.askOpen?.({ ...(g.ask?.recordId ? { id: g.ask.recordId } : {}), key: g.key }, g.gateId, g.ask?.question ?? g.title, WINDOW_ID);
        return;
      }
      if (g.step === 'live' && L.list && L.startRun && !liveRows.has(g.key)) {
        const run = L.list().find((r) => r.kind === 'run' && r.key === g.key);
        if (!run) {
          L.startRun(g.key, g.key);
          liveRows.set(g.key, { was: 'created' });
        } else if (run.status === 'done' || run.status === 'failed') liveRows.set(g.key, { was: run.status, stage: run.stage });
      }
      L.gate(g.key, g.step, g.title);
    },
    onClose: (g: PendingGate, a, via) => {
      const L = ledger();
      if (!L) return;
      if (g.step === 'ask') {
        L.askClose?.(g.gateId, `${a.action === 'choose' ? `chose ${a.options.map((id) => g.ask?.options.find((o) => o.id === id)?.label ?? id).join(', ')}` : a.action === 'revise' ? 'in your own words' : 'put aside'}${via ? ` via ${via}` : ''}`);
        return;
      }
      L.clearGate(g.key);
      const own = liveRows.get(g.key);
      if (!own) return;
      const run = L.list?.().find((r) => r.kind === 'run' && r.key === g.key);
      if (run?.status === 'waiting') return; // another question of the ticket still waits
      liveRows.delete(g.key);
      if (!run || run.status !== 'running') return;
      // A row made only for this question goes away again, and a finished run is finished again, unless a pipeline run took it over meanwhile
      // (its stage moved).
      if (own.was === 'created') {
        if (!run.stage && !run.steps?.length) L.remove?.(run.id);
      } else if (run.stage === own.stage) L.finishRun?.(g.key, own.was === 'done');
    },
  });
}
