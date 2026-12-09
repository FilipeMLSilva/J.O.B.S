// With the REAL parts: the cockpit's queue and focus builders (26), the Jira client and TicketLifecycle (26, 31),
// and Revert & Let Go over the real Jira client, a real git checkout and the Jira stand-in (32). The one thing played by the harness is the person
// (they click, and confirm the plan).
//   jobs-entry.mjs --config <file> field222-run --mode w26|w31|w32 --key ABC-101
// Prints `[field222-run] key=value` lines at the end.
import { spawnSync } from 'node:child_process';
import { createJiraClient } from '../../extension/src/jira/factory.js';
import { MemoryLifecycleMemory, TicketLifecycle } from '../../extension/src/jira/lifecycle.js';
import { MemoryTransitionMemory } from '../../extension/src/viewers/transitions.js';
import { buildQueue, type PrInput } from '../../extension/src/queue/states.js';
import { groupByTicket } from '../../extension/src/cockpit/model.js';
import { buildFocus } from '../../extension/src/cockpit/focus.js';
import { letGo } from '../../extension/src/cockpit/letGo.js';
import { tidyTicketGit, type GitRunner } from '../../extension/src/cockpit/letGoGit.js';

const NOW = Date.parse('2026-10-22T12:00:00Z');

function lifecycleOf(env: NodeJS.ProcessEnv) {
  const jira = createJiraClient({ env: { ...env, JOBS_JIRA_PAT: env.JOBS_JIRA_PAT ?? env.JOBS_ATLASSIAN_TOKEN }, url: () => env.JOBS_JIRA_URL });
  const memory = new MemoryLifecycleMemory();
  const toasts: string[] = [];
  const life = new TicketLifecycle({
    jira,
    config: () => ({ transitions: {}, autoTransitions: false }),
    memory,
    transitionMemory: new MemoryTransitionMemory(),
    chooseTransition: async () => undefined,
    notify: (_text, tone) => void toasts.push(tone),
    trace: (l) => console.error(l),
  });
  return { jira, memory, toasts, life };
}

/** Change 26: the card of my ticket with drafts, as the cockpit builds it; then the click's Jira half: ONE move to In Review. */
async function w26(key: string, env: NodeJS.ProcessEnv, out: (k: string, v: unknown) => void): Promise<void> {
  const at = (n: number) => `h.example.test/acme/r${n}`;
  const pr = (n: number, over: Partial<PrInput> = {}): PrInput => ({ repo: at(n), number: n, title: `[${key}] part ${n}`, author: 'alice-dev', createdAt: new Date(NOW - 86_400_000).toISOString(), draft: true, ci: 'passing', review: 'pending', merge: 'clean', headRef: `feature/${key}-x`, ...over });
  const keys = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`${at(n)}#${n}`, key]));
  const card = (prs: PrInput[]) => {
    const g = groupByTicket(buildQueue({ now: NOW, me: { github: 'alice-dev' }, prs }).items, keys).find((i) => i.kind === 'prgroup')!;
    return buildFocus({ item: g, now: NOW, ownTicket: true, ticketTitle: 'Sandbox ticket', branches: [] }).decision!;
  };
  const many = card([pr(1), pr(2), pr(3), pr(4, { ci: 'pending' }), pr(5, { draft: false })]);
  out('buttons', many.buttons.map((b) => b.label).join(' | '));
  const ready = many.buttons.find((b) => b.id === 'group-pr-ready');
  out('ready_count', ready ? ready.data!.split(' ').length : 0);
  out('tooltip_names_the_running_one', /1 draft is still running and is left as it is/.test(ready?.title ?? ''));
  const one = card([pr(1), pr(5, { draft: false })]);
  out('single_label', one.buttons.find((b) => b.id === 'group-pr-ready')?.label ?? 'none');
  out('only_running_has_button', card([pr(3, { ci: 'pending' }), pr(4, { ci: 'pending' })]).buttons.some((b) => b.id === 'group-pr-ready'));
  // The click's Jira half: the three marked drafts order the ticket to In Review ONCE, and the person carries it out.
  const { life } = lifecycleOf(env);
  const moved = await life.readyForReview(key, 'run-1');
  out('ticket_moved', moved.status);
}

/** Change 31: a ticket's pull requests move to In Review as a whole: one order per ticket, offered once. */
async function w31(key: string, env: NodeJS.ProcessEnv, out: (k: string, v: unknown) => void): Promise<void> {
  const { life, memory, toasts } = lifecycleOf(env);
  const prs = [7, 8, 9].map((n) => ({ repo: `acme/r${n}`, number: n, title: `[${key}] part ${n}` }));
  const first = await life.pullRequestSeen(key, prs[0]!, 'r1');
  out('first', first.status);
  const second = await life.pullRequestSeen(key, prs[1]!, 'r2');
  out('second', second.status);
  out('second_says', 'message' in second ? second.message : '');
  out('third', (await life.pullRequestSeen(key, prs[2]!, 'r3')).status);
  out('order_count', memory.items().length);
  out('asked_once', toasts.length);
  const id = first.status === 'offered' ? first.item.id : '';
  out('carried_out', (await life.accept(id, 'r4')).status);
  out('orders_after', memory.items().length);
}

const git: GitRunner = {
  run: async (cmd, args, opts) => {
    const r = spawnSync(cmd, args, { cwd: opts.cwd, encoding: 'utf8', windowsHide: true });
    return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  },
};

/** Change 32: Revert & Let Go over the real Jira client, a real checkout and the Jira stand-in. */
async function w32(key: string, env: NodeJS.ProcessEnv, out: (k: string, v: unknown) => void): Promise<void> {
  const { jira } = lifecycleOf(env);
  let planned: string[] = [];
  const outcome = await letGo(key, {
    history: (x) => jira.history!(x),
    me: async () => (await jira.myself()).name,
    transitions: (x) => jira.transitions(x),
    transition: async (x, id, runId) => void (await jira.transition(x, { id }, { runId })),
    assign: (x, u, runId) => jira.assign(x, u, { runId }),
    unassign: (x, runId) => jira.unassign(x, { runId }),
    moveToBacklog: (x, runId) => jira.moveToBacklog!([x], { runId }),
    moveToSprint: (id, x, runId) => jira.moveToSprint!(id, [x], { runId }),
    confirm: async (_title, lines) => ((planned = lines), true),
    clearRecords: async () => ['its plan, research memory and setup'],
    tidyGit: (x) => tidyTicketGit(git, x, [process.cwd()]),
  });
  out('plan', planned.slice(0, 3).join(' '));
  out('outcome', outcome.status);
  out('lines', outcome.status === 'done' ? outcome.lines.join(' ') : '');
  const heads = git.run('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { cwd: process.cwd() });
  out('branches', (await heads).stdout.split('\n').filter(Boolean).sort().join(','));
}

export async function runField222(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const arg = (name: string): string => argv[argv.indexOf(name) + 1] ?? '';
  const mode = arg('--mode');
  const key = arg('--key') || 'ABC-101';
  const lines: string[] = [];
  const out = (k: string, v: unknown) => lines.push(`[field222-run] ${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
  if (mode === 'w26') await w26(key, env, out);
  else if (mode === 'w31') await w31(key, env, out);
  else if (mode === 'w32') await w32(key, env, out);
  else {
    process.stderr.write(`field222-run: unknown --mode ${mode}\n`);
    return 2;
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}
