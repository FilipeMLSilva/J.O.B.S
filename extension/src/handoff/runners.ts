// Item 4: the role runners a handoff goes to. They are the EXISTING J.O.B.S role runners, reached through the registered LM
// tools, so the E1 guard (kill switch, degraded mode, mode lock) and each tool's own confirmation still run: the Dev writer is the E2
// developer agent, the PO refiner is the story checker, the reviewer drafts a review (nothing is posted), the checker reads the stored
// plan, docs searches the project docs. No pipeline is rewritten; a role with no existing runner here is reported as not wired.
// `vscode`-free.

import type { HandoffRole } from '../context/types.js';
import type { RoleRunner } from './board.js';

export type InvokeTool = (name: string, input: Record<string, unknown>) => Promise<string>;

const PR_REF = /(\S+\/\S+)#(\d+)/;
/** What `refusalFor` (lmtools/core.ts) says when it stops a tool: every refusal ends "Nothing was run" / "so nothing was run". */
const REFUSED = /nothing was run/i;

/** How each role calls its tool. The tool names are the E1 tools declared in package.json. */
export function toolRunners(invokeTool: InvokeTool): Partial<Record<HandoffRole, RoleRunner>> {
  const via = (milestones: [string, string?], call: (goal: string, ticket: string) => Promise<string>): RoleRunner => ({
    async run(_brief, input, hooks) {
      hooks.milestone(milestones[0], 'started');
      const text = await call(input.goal, input.ticket);
      // The E1 guard (kill switch, degraded mode, the mode lock, a silent sidecar) answers with a sentence saying nothing was run. That is
      // a BLOCKED handoff, in the report's own shape, not a finished one.
      if (REFUSED.test(text)) return ['STATUS: blocked', 'MILESTONE: not started', `SUMMARY: ${text.replace(/\s+/g, ' ').trim()}`, 'NEXT: fix what the message says, then run the handoff again'].join('\n');
      hooks.milestone(milestones[1] ?? milestones[0], 'finished');
      return text;
    },
  });
  return {
    'dev-writer': via(['edits proposed', 'edits applied to the working tree'], (goal, ticket) => invokeTool('jobs_devAgent', goal.trim() === ticket ? { ticketKey: ticket } : { task: `${ticket}: ${goal}` })),
    checker: via(['plan read', 'result reported'], (_goal, ticket) => invokeTool('jobs_planTicket', { ticketKey: ticket })),
    reviewer: via(['diff read', 'review drafted'], async (goal, ticket) => {
      const pr = PR_REF.exec(goal);
      if (!pr) throw new Error('the reviewer needs a pull request in the goal, for example owner/repo#12');
      return invokeTool('jobs_reviewDraft', { repo: pr[1], number: Number(pr[2]), ticketKey: ticket });
    }),
    'po-refiner': via(['story read', 'questions drafted'], (goal) => invokeTool('jobs_storyCheck', { storyText: goal })),
    docs: via(['sources found', 'answer drafted'], (goal) => invokeTool('jobs_docsSearch', { query: goal })),
  };
}

const ALIASES: Record<string, HandoffRole> = {
  'dev-writer': 'dev-writer',
  dev: 'dev-writer',
  writer: 'dev-writer',
  checker: 'checker',
  check: 'checker',
  reviewer: 'reviewer',
  review: 'reviewer',
  'po-refiner': 'po-refiner',
  po: 'po-refiner',
  refiner: 'po-refiner',
  docs: 'docs',
};

const TICKET = /\b[A-Z][A-Z0-9]+-\d+\b/;

export interface ParsedHandoff {
  role: HandoffRole;
  ticket: string;
  goal: string;
}

/** `/handoff dev-writer ABC-1 fix the date bug` -> role, ticket, goal. A string explains what is missing. */
export function parseHandoffArgs(args: string): ParsedHandoff | string {
  const text = args.trim();
  const first = text.split(/\s+/)[0]?.toLowerCase() ?? '';
  const role = ALIASES[first];
  if (!role) return `Give a role first: ${[...new Set(Object.values(ALIASES))].join(', ')}. For example \`/handoff dev-writer ABC-1 fix the date bug\`.`;
  const rest = text.slice(first.length).trim();
  const ticket = TICKET.exec(rest)?.[0];
  if (!ticket) return `Give the ticket key after the role, for example \`/handoff ${role} ABC-1 <goal>\`.`;
  const goal = rest.replace(ticket, '').trim() || ticket;
  return { role, ticket, goal };
}

const registered: Partial<Record<HandoffRole, RoleRunner>> = {};

/** A pipeline stage that can take a handoff directly (a role runner that is not an LM tool) registers here and wins over the tool runner. */
export function registerHandoffRunner(role: HandoffRole, runner: RoleRunner | undefined): void {
  if (runner) registered[role] = runner;
  else delete registered[role];
}

/** The runner for `role`: a registered pipeline runner, else the guarded tool. */
export function runnerFor(role: HandoffRole, invokeTool: InvokeTool): RoleRunner | undefined {
  return registered[role] ?? toolRunners(invokeTool)[role];
}
