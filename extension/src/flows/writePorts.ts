// What the writing steps of a flow stand on in a window: the same review engine and record of decisions as the buttons, and the
// Jira of the inbox. With writes.ts the only file of this folder that reaches a write (flows.guard.test.ts). Free of `vscode`.

import type { JiraPort } from '../jira/types.js';
import { GuardedRunner } from '../live/allowList.js';
import type { ReviewDrafter } from '../viewers/reviewDrafter.js';
import { NodeCommandRunner } from '../wizard/nodePorts.js';
import type { WritePorts } from './writes.js';

export interface FlowWriteDeps {
  /** The review engine as the window built it: it alone puts a review on GitHub, and only after the decision is recorded. */
  drafter(): ReviewDrafter;
  jira(): JiraPort | undefined;
  cwd(): string | undefined;
  ticketOf(pr: string): Promise<string | undefined>;
  madeMine: WritePorts['madeMine'];
}

export function flowWrites(p: FlowWriteDeps): WritePorts {
  const gh = new GuardedRunner(new NodeCommandRunner());
  return {
    jira: () => {
      const j = p.jira();
      if (!j) throw new Error('J.O.B.S is still starting.');
      return j;
    },
    postReview: async ({ repo, number, body }) => {
      const d = p.drafter();
      const s = await d.stage({ key: (await p.ticketOf(`${repo}#${number}`)) ?? `PR-${number}`, repo, number, body, notAddressed: 0, partly: 0 });
      if (s.kind !== 'staged') return { posted: false, message: s.message };
      // the person approved this very text in the flow's question (only that step gives an `approved` one); here it goes into the record of decisions
      return d.post(s.decisionId, { verdict: 'comment' });
    },
    reviewsOn: async (repo, number) => {
      const r = await gh.run('gh', ['pr', 'view', String(number), '--repo', repo, '--json', 'reviews'], { cwd: p.cwd() });
      if (r.code !== 0) throw new Error(r.stderr.slice(0, 200));
      return ((JSON.parse(r.stdout) as { reviews?: { body?: string }[] }).reviews ?? []).map((x) => x.body ?? '');
    },
    madeMine: p.madeMine,
  };
}
