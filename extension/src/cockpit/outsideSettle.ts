// The person's Adopt / Keep on "Delivered outside the run: PR #n". The ledger records the choice; Adopt ALSO settles the live question in the in-memory GateRegistry
// (through its `replace`, the existing "work went another way" path), so the run that waits at the gate learns why and ends quietly. Keep leaves the question and the run alone.
import type { GateRegistry } from '../devagent/pipeline/gates.js';
import type { WorkLedger } from './ledger.js';

export function settleOutside(ledger: WorkLedger, gates: Pick<GateRegistry, 'replace'>, key: string, choice: 'adopt' | 'keep'): boolean {
  if (choice === 'keep') return ledger.keepOutside(key);
  const ok = ledger.adoptOutside(key);
  if (ok) gates.replace(key, 'the ticket was delivered outside the run (you adopted the pull request)');
  return ok;
}
