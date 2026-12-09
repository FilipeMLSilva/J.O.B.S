// Recording a criterion's proof, the one path for the chat tool (jobs_proveCriterion) and the cockpit card (Verified externally): the proof is
// checked (criterionProof.ts), kept on the criterion (acceptance/marks.ts, shown in the Criteria tab with who verified it), written into the ticket's run
// record, and, when the run waits on "nothing more to change" for criteria that are now all verified, that question is answered "check again".
// `vscode`-free.

import type { CriteriaMarks, CriterionProof } from '../../acceptance/marks.js';
import { proofNote } from '../../acceptance/marks.js';
import { checkProof, type ProofInput, type ProofPorts } from './criterionProof.js';
import { isNoFurtherChange, type GateRegistry } from './gates.js';
import { runJournal } from './runJournal.js';

/** The criteria a "nothing more to change" question is about (its detail lists "ACC-2 is not met: ..."). */
export function failingCriteria(message: string): string[] {
  return [...new Set([...message.matchAll(/\b(ACC-\d+) is not met\b/g)].map((m) => m[1]!))];
}

export interface RecordProofInput extends ProofInput {
  /** The criterion: its label (ACC-2), number or text. */
  criterion: string;
}

export async function recordProof(
  i: RecordProofInput,
  d: { rows: readonly { text: string }[]; marks: CriteriaMarks; ports: ProofPorts; gates?: GateRegistry; via: string },
): Promise<{ ok: true; acc: string; proof: CriterionProof; text: string; rechecked: boolean } | { ok: false; reason: string }> {
  const checked = await checkProof(i, d.ports);
  if (!checked.ok) return checked;
  const idx = d.marks.prove(i.key, d.rows, i.criterion, checked.proof);
  if (idx === undefined) return { ok: false, reason: `"${i.criterion}" is not one of ${i.key}'s ${d.rows.length} acceptance criteria (give ACC-n or its text)` };
  const acc = `ACC-${idx + 1}`;
  runJournal()?.append(i.key, 'proof', { acc, ...checked.proof });
  let rechecked = false;
  const gate = d.gates?.pendingFor(i.key).find(isNoFurtherChange);
  if (gate) {
    const failing = failingCriteria(gate.message);
    const proofs = d.marks.proofsFor(i.key, d.rows);
    const open = failing.filter((a) => !proofs[Number(a.slice(4)) - 1]);
    if (failing.length && !open.length) rechecked = d.gates!.answer(gate.runId, gate.gateId, { action: 'recheck' }, d.via).ok;
  }
  const text = `${acc} of ${i.key} is recorded as verified: ${proofNote(checked.proof)}.${rechecked ? ' Every criterion the failing check named is verified now, so the check runs again on the same change.' : gate ? ` The run still waits: ${failingCriteria(gate.message).filter((a) => a !== acc).join(', ') || 'its question'} still open.` : ''}`;
  return { ok: true, acc, proof: checked.proof, text, rechecked };
}
