// /W: a run's questions, as that run's ledger row sees them. While a question waits for the person, THAT ticket's row is
// "Needs you" (the ledger's gate); when it is answered the row is Running again. Runs go side by side, and each has its own wrapper over
// its own ticket, so a decision on one run never touches another run's row. `vscode`-free.

import type { DevAgentUi } from '../engine.js';
import type { WorkLedger } from '../../cockpit/ledger.js';
import type { ApprovalPort } from '../../autonomy/approvals.js';

export function ledgerUiFor<U extends DevAgentUi>(base: U, ledger: Pick<WorkLedger, 'gate' | 'clearGate'> | undefined, ticket: string): U {
  const wrapped = Object.create(base) as U;
  wrapped.confirm = async (title, detail, label, meta) => {
    ledger?.gate(ticket, 'decision', title);
    try {
      return await base.confirm(title, detail, label, meta);
    } finally {
      ledger?.clearGate(ticket);
    }
  };
  return wrapped;
}

/**
 * A run the person stopped on its own row (Stop, control/itemStops.ts): every question it would still ask is declined at once and nobody is asked,
 * so nothing more is applied, committed, pushed or opened. Its approvals (`ApprovalPort.request`: the push, the pull request, an autonomous step) are
 * refused the same way. The other runs are not touched.
 */
export function stoppableUi<U extends DevAgentUi>(base: U, stopped: () => string | undefined): U {
  const wrapped = Object.create(base) as U;
  wrapped.confirm = async (title, detail, label, meta) => (stopped() !== undefined ? false : base.confirm(title, detail, label, meta));
  if (base.confirmGate) wrapped.confirmGate = async (title, detail, label, meta) => (stopped() !== undefined ? { action: 'decline' } : base.confirmGate!(title, detail, label, meta));
  return wrapped;
}

export function stoppablePort<P extends Pick<ApprovalPort, 'request'>>(base: P, stopped: () => string | undefined): P {
  const wrapped = Object.create(base) as P;
  wrapped.request = async (req) => (stopped() !== undefined ? { approved: false, how: 'refused' } : base.request(req));
  return wrapped;
}
