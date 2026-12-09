// The hook in the pipeline start: Start development on a ticket whose refinement still has open ambiguities warns first. The answer
// goes through the approval port (so autonomous mode is decided there and nowhere else): yes = "Start anyway", no = "Resolve first".
// Either way the choice is recorded against the ticket. A ticket that was never refined, or has nothing open, starts as before.
// `vscode`-free.

import type { ApprovalPort } from '../autonomy/approvals.js';
import type { BacklogStore } from './store.js';
import { badgeOf, openCount, type BacklogRecord } from './types.js';

export type StartGateAnswer = { go: true } | { go: false; reason: string };

export interface StartGateDeps {
  store: BacklogStore;
  port: ApprovalPort;
  trace: (line: string) => void;
  /** Re-reads the session's questions first, so an ambiguity resolved since is not warned about. */
  sync?: (key: string) => Promise<BacklogRecord | undefined>;
  now?: () => number;
}

export function createStartGate(deps: StartGateDeps): (key: string) => Promise<StartGateAnswer> {
  return async (key) => {
    const record = (await deps.sync?.(key)) ?? deps.store.get(key);
    const open = openCount(record);
    if (!record || open === 0) return { go: true };
    const items = [...record.ambiguities, ...record.missingAccs].map((a) => `- ${a.prompt}`).join('\n');
    const decision = await deps.port.request({
      action: 'start-with-ambiguities',
      title: `${key} has ${badgeOf(record).label}`,
      detail: `The backlog refinement left these open:\n\n${items}\n\nStart anyway builds on the story as written. Resolve first stops here so they can be answered (run "J.O.B.S: Refine story").`,
      label: 'Start anyway',
      subject: key,
    });
    const choice = decision.approved ? 'start-anyway' : 'resolve-first';
    try {
      deps.store.put({ ...record, startChoices: [...record.startChoices, { at: (deps.now ?? Date.now)(), choice, open, how: decision.how === 'asked' ? 'asked' : 'autonomous' }] });
    } catch {
      // The choice is still honoured; only its record is lost.
    }
    deps.trace(`[jobs-backlog] ${key}: ${open} open, ${choice === 'start-anyway' ? 'Start anyway' : 'Resolve first'} (${decision.how})`);
    if (decision.approved) return { go: true };
    return { go: false, reason: `${key} has ${badgeOf(record).label}. Resolve them first: run "J.O.B.S: Refine story" (it resumes the open session), then start development again.` };
  };
}
