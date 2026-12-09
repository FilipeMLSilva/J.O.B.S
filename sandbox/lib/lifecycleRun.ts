// The Jira lifecycle's orders and the draft pull request, with the REAL Jira REST client and
// TicketLifecycle against the Jira stand-in. The one thing played by the harness is the person (they carry out the order, and mark the draft ready).
//   jobs-entry.mjs --config <file> lifecycle-run --key ABC-101 --branch feature/ABC-101-x
// Prints `[lifecycle-run] key=value` lines at the end.
import { createJiraClient } from '../../extension/src/jira/factory.js';
import { MemoryLifecycleMemory, TicketLifecycle } from '../../extension/src/jira/lifecycle.js';
import { MemoryTransitionMemory } from '../../extension/src/viewers/transitions.js';

export async function runLifecycle(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const arg = (name: string): string => argv[argv.indexOf(name) + 1] ?? '';
  const key = arg('--key');
  const branch = arg('--branch');
  const lines: string[] = [];
  const out = (k: string, v: unknown) => lines.push(`[lifecycle-run] ${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
  const jira = createJiraClient({ env: { ...env, JOBS_JIRA_PAT: env.JOBS_JIRA_PAT ?? env.JOBS_ATLASSIAN_TOKEN }, url: () => env.JOBS_JIRA_URL });
  const memory = new MemoryLifecycleMemory();
  const notes: string[] = [];
  const life = new TicketLifecycle({
    jira,
    config: () => ({ transitions: {}, autoTransitions: false }),
    memory,
    transitionMemory: new MemoryTransitionMemory(),
    chooseTransition: async () => undefined,
    notify: (text, tone) => void notes.push(tone),
    trace: (l) => console.error(l),
  });

  const first = await life.workStarted(key, branch, 'run-1');
  out('work_started', first.status);
  out('order_label', first.status === 'offered' ? first.item.kind : '');
  out('repeat', (await life.workStarted(key, branch, 'run-1')).status);
  out('order_count', memory.items().length);
  out('notified', notes.join(','));
  out('opened_draft', (await life.pullRequestOpenedByJobs(key, { repo: 'acme/widget-api', number: 1, title: 't' }, 'run-1')).status);
  out('settle_before', await life.settle());
  const id = first.status === 'offered' ? first.item.id : '';
  const carried = await life.accept(id, 'run-1');
  out('carried_out', carried.status);
  out('orders_after', memory.items().length);
  out('start_again', (await life.workStarted(key, branch, 'run-1')).status);
  const ready = await life.readyForReview(key, 'run-1');
  out('ready_for_review', ready.status);
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}
