// The decision card's buttons answer the question the card SHOWS, never "whatever is oldest": every gate button carries the gate's runId and
// gateId (`gateRefData`), and the handler answers exactly that gate through the SAME registry the popup and the `jobs_answerGate` tool use
// (devagent/pipeline/gates.ts), so the first answer wins and the other surfaces are told. A gate that is no longer pending (the chat answered it,
// the run moved on) is refused, never swapped for another. The pipeline card never answers a `live` (AWS / ITSM) gate. `vscode`-free.

import type { GateRegistry, PendingGate } from '../devagent/pipeline/gates.js';
import type { WorkRecord } from './ledger.js';
import { inCurrentOrder, openSteps, type OpenStep } from './stepDone.js';

export type GateApproveResult = { ok: true; message: string; gate: PendingGate } | { ok: false; message: string };

/** What a click on a stale card says. */
export const STALE_QUESTION = 'That question changed. Look again.';

export interface GateRef {
  runId: string;
  gateId: string;
}

/** The button data that binds a click to its question. */
export const gateRefData = (g: GateRef): string => JSON.stringify([g.runId, g.gateId]);

export function parseGateRef(data: string | undefined): GateRef | undefined {
  if (!data) return undefined;
  try {
    const v: unknown = JSON.parse(data);
    return Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string' && v[0] && v[1] ? { runId: v[0], gateId: v[1] } : undefined;
  } catch {
    return undefined;
  }
}

type Pending = Pick<GateRegistry, 'pending'>;

/** B6: a dispute card's verdict button binds the click to its question AND says which verdict: [runId, gateId, verdict]. */
export const disputePickData = (g: GateRef, verdict: string): string => JSON.stringify([g.runId, g.gateId, verdict]);

export function parseDisputePick(data: string | undefined): (GateRef & { verdict: string }) | undefined {
  if (!data) return undefined;
  try {
    const v: unknown = JSON.parse(data);
    return Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === 'string' && x) ? { runId: v[0] as string, gateId: v[1] as string, verdict: v[2] as string } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * B6: the person's click on a dispute card: a verdict button (`data` = [runId, gateId, verdict]) or Other (`data` = [runId, gateId], `other`, with their
 * words). Answered through the same registry as every gate; a gate that is gone, another ticket's, not a dispute, or a verdict that is not one is refused (stale).
 */
export function answerDisputeGate(
  registry: Pick<GateRegistry, 'pending' | 'answer'>,
  key: string | undefined,
  click: { data: string | undefined; other?: boolean; text?: string },
): GateApproveResult {
  const picked = click.other ? undefined : parseDisputePick(click.data);
  const gate = boundGate(registry, key, click.other ? parseGateRef(click.data) : picked);
  if (!gate || gate.step !== 'dispute') return { ok: false, message: STALE_QUESTION };
  if (click.other) {
    const words = (click.text ?? '').trim().slice(0, 4000);
    if (!words) return { ok: false, message: 'Write what the writer should do instead in the box first: Other is your own answer.' };
    const out = registry.answer(gate.runId, gate.gateId, { action: 'pick', verdict: 'other', text: words }, 'the cockpit');
    return out.ok ? { ok: true, gate, message: 'Sent back with your words. This teaches RLCD.' } : { ok: false, message: out.message };
  }
  const verdict = picked?.verdict;
  if (verdict !== 'fix_now' && verdict !== 'follow_up' && verdict !== 'disregard') return { ok: false, message: STALE_QUESTION };
  const out = registry.answer(gate.runId, gate.gateId, { action: 'pick', verdict }, 'the cockpit');
  return out.ok ? { ok: true, gate, message: `${{ fix_now: 'Fix now', follow_up: 'Follow-up story', disregard: 'Disregard' }[verdict]}: done. This teaches RLCD.` } : { ok: false, message: out.message };
}

/** The pending gate a click was bound to, or undefined when it is gone, belongs to another run or ticket, or the click carried no gate. */
export function boundGate(registry: Pending, key: string | undefined, ref: GateRef | undefined): PendingGate | undefined {
  if (!key || !ref) return undefined;
  return registry.pending().find((g) => g.gateId === ref.gateId && g.runId === ref.runId && g.key.toUpperCase() === key.toUpperCase());
}

/** "Check in chat" opens the chat of the question the card showed. No gate on the card: the item's own chat. A gone or foreign gate: stale. */
export function chatGateFor(registry: Pending, key: string | undefined, data: string | undefined): { kind: 'gate'; gate: PendingGate } | { kind: 'stale'; message: string } | { kind: 'none' } {
  const ref = parseGateRef(data);
  if (!ref) return { kind: 'none' };
  const gate = boundGate(registry, key, ref);
  return gate ? { kind: 'gate', gate } : { kind: 'stale', message: STALE_QUESTION };
}

/** Approves the gate the card showed. `allowLive`: only the live-action card sets it; the pipeline card never answers a live gate. */
export function approveTicketGate(registry: Pick<GateRegistry, 'pending' | 'answer'>, key: string | undefined, ref: GateRef | undefined, opts: { allowLive?: boolean } = {}): GateApproveResult {
  if (!key) return { ok: false, message: 'This item has no ticket key, so there is no pipeline question to answer.' };
  const gate = boundGate(registry, key, ref);
  if (!gate) return { ok: false, message: STALE_QUESTION };
  if (gate.step === 'live' && !opts.allowLive) return { ok: false, message: 'That is a live action (AWS or ITSM). It is answered on its own card, or in the chat.' };
  const out = registry.answer(gate.runId, gate.gateId, { action: 'approve' }, 'the cockpit');
  return out.ok ? { ok: true, gate, message: `Approved for ${gate.repos.map((r) => r.repo).join(', ') || key}. J.O.B.S goes on.` } : { ok: false, message: out.message };
}

/** The steps behind a gate's step with progress still open: what approving that gate "as it is" confirms. From the ANSWERED gate's step. */
export function stepsBehindGate(record: Pick<WorkRecord, 'steps' | 'progress' | 'confirmedSteps'> & Partial<Pick<WorkRecord, 'kind' | 'status' | 'stage'>> | undefined, gateStep: string | undefined): OpenStep[] {
  // a position on the bar (today's order), as openSteps reads it
  // The Validation question is the end of Checks: the steps behind it are Checks and every step before it
  const inChecks = gateStep === 'validation';
  const found = inCurrentOrder(record)?.steps?.findIndex((x) => x.id === (inChecks ? 'checks' : gateStep) || (x.id === 'commit-push' && (gateStep === 'git-commit' || gateStep === 'push'))) ?? -1;
  const at = found >= 0 && inChecks ? found + 1 : found;
  return record && at > 0 ? openSteps(record, at) : [];
}

/** The heading of the Validation question's section with the steps a person follows to test it by hand. */
export const MANUAL_HEADING = '## Test it by hand';

/** The lines of that section (for the terminal Test manually opens). */
export function manualSteps(message: string): string[] {
  const at = message.indexOf(MANUAL_HEADING);
  if (at < 0) return [];
  const body = message.slice(at + MANUAL_HEADING.length).split(/\n## /)[0]!;
  return body.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim() !== '').slice(0, 30);
}
