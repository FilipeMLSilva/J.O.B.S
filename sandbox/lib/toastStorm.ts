// H03: the real toast service (extension/src/notify), fed a storm of events WHILE a pipeline runs beside it. The runner
// starts this next to the step (`alongside`), and ends its stdin when the step ends. It plays the editor's part with
// the worst toast host it can: a command that never returns, and a toast port that sometimes throws. It prints
// `[toast-storm] ...` lines; the scenario asserts them next to the pipeline's own result. The pipeline is the real
// headless CLI in the other process: nothing here can reach it, which is the rule being proved.
import { NotifyService } from '../../extension/src/notify/service.js';
import { MemoryHistoryStore } from '../../extension/src/notify/history.js';
import { DEFAULT_NOTIFY_SETTINGS, type Toast } from '../../extension/src/notify/types.js';
import type { StoredEvent } from '../../extension/src/inbox/feedTypes.js';

const PRS = ['ghe.example.test/acme/widget-api#12', 'ghe.example.test/acme/widget-api#13', 'ghe.example.test/acme/widget-web#4'];
const PR_TYPES = ['review_requested', 'new_commits', 'ci_failed', 'approved', 'comment_addressed', 'mentioned'] as const;

function event(type: StoredEvent['type'], item: string, ticket: boolean, i: number): StoredEvent {
  return {
    kind: ticket ? 'ticket' : 'pr',
    item,
    type,
    title: ticket ? 'A ticket' : 'Remove request',
    url: 'https://ghe.example.test/x',
    actor: 'bob-dev',
    tone: type === 'ci_failed' || type === 'review_requested' ? 'needs_you' : 'info',
    count: 1,
    from: null,
    to: null,
    commits: [],
    files: [],
    additions: 0,
    deletions: 0,
    compared: false,
    summary: `${type} #${i}`,
    at: 0,
  };
}

export async function runToastStorm(_argv: string[]): Promise<number> {
  const toasts: Toast[] = [];
  let throwNext = false;
  const hangs: Promise<unknown>[] = [];
  const registered = new Set(['jobs.prs.open', 'jobs.prs.dispatchReview', 'jobs.tickets.open']);
  const svc = new NotifyService({
    toasts: {
      show: (t) => {
        toasts.push(t);
        if (throwNext) throw new Error('the window is gone');
      },
    },
    history: new MemoryHistoryStore([]),
    commands: {
      has: async (c) => registered.has(c),
      run: (c) => {
        const never = new Promise<unknown>(() => undefined); // a quick action that never comes back
        hangs.push(never);
        return never;
      },
    },
    settings: () => ({ ...DEFAULT_NOTIFY_SETTINGS }),
    now: Date.now,
    schedule: (ms, fn) => {
      const t = setTimeout(fn, ms);
      t.unref();
      return { cancel: () => clearTimeout(t) };
    },
    autonomous: () => false,
    notAvailable: () => undefined,
  });

  let ticks = 0;
  let slowest = 0;
  let thrown = 0;
  let activated = 0;
  const tick = (): void => {
    const i = ticks++;
    throwNext = i % 4 === 3;
    const started = process.hrtime.bigint();
    try {
      const events = [event(PR_TYPES[i % PR_TYPES.length]!, PRS[i % PRS.length]!, false, i), event('status_changed', 'ABC-101', true, i), event('new_commits', PRS[0]!, false, i)];
      svc.ingest(events);
      if (toasts.length && i % 3 === 0) {
        svc.activate(toasts[toasts.length - 1]!.entryId, 'open');
        svc.activate(toasts[toasts.length - 1]!.entryId, 'dispatch-review');
        activated++;
      }
    } catch {
      thrown++;
    }
    slowest = Math.max(slowest, Number(process.hrtime.bigint() - started) / 1e6);
  };

  const timer = setInterval(tick, 150);
  process.stdin.resume();
  await new Promise<void>((resolve) => {
    process.stdin.on('end', resolve);
    process.stdin.on('close', resolve);
  });
  clearInterval(timer);
  console.log(`[toast-storm] ticks=${ticks} toasts=${toasts.length} entries=${svc.view().total} unread=${svc.unread} activated=${activated} hungActions=${hangs.length} thrown=${thrown} slowestCallMs=${slowest.toFixed(2)}`);
  return thrown === 0 ? 0 : 1;
}
