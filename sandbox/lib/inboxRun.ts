// The sandbox's way to run the REAL live inbox (extension/src/inbox/feedEngine.ts) headlessly, N01 to N04:
//   jobs-entry.mjs --config <file> inbox-poll --project ABC --polls 4 [--first-manual] [--sleep-ms 2500] [--summarize [--again]]
// It starts the real sidecar through the headless host, wires the same feed engine the extension builds (the real guarded
// `gh` runner, the real Jira REST client over loopback HTTP to the Jira stand-in, the real file store in J.O.B.S storage), and
// polls N times, printing one JSON line per poll. The only thing it replaces is the timer: a poll runs when this loop says,
// not when VS Code's clock does, so a scenario takes seconds. Automatic polls (everything after `--first-manual`) respect
// the backoff exactly as the engine does. No model is configured by default; a `copilot` call here would be a defect, and the scenario
// asserts there are none. `--notify` (H17) also wires the real toast service and the backlog trigger the editor wires: a new backlog ticket
// raises ONE "New in backlog" toast, printed as `toasts` on the poll's line. `--summarize` (Stage I, scenarios i01, i02, i05) wires the same summary hook the editor wires: one
// request per poll with news, on the summarize model, through the real sidecar and the headless model routing.

import * as path from 'node:path';
import { HeadlessHost, EnvSecretInputPort } from '../../headless/src/host.js';
import { loadConfig } from '../../headless/src/config.js';
import { JiraBoard } from '../../extension/src/inbox/board.js';
import { FeedEngine } from '../../extension/src/inbox/feedEngine.js';
import { FileFeedStore } from '../../extension/src/inbox/feedStore.js';
import type { FeedSettings, FeedView, StoredEvent } from '../../extension/src/inbox/feedTypes.js';
import { createGitHubClient } from '../../extension/src/github/factory.js';
import { chimeFor } from '../../extension/src/inbox/sounds.js';
import { markBacklog } from '../../extension/src/backlog/trigger.js';
import { MemoryHistoryStore } from '../../extension/src/notify/history.js';
import { NotifyService } from '../../extension/src/notify/service.js';
import { DEFAULT_NOTIFY_SETTINGS, type Toast } from '../../extension/src/notify/types.js';
import { sidecarRoleAsk } from '../../extension/src/models/ask.js';
import { EventSummarizer } from '../../extension/src/models/summarize.js';
import { GhPrFeed } from '../../extension/src/inbox/prFeed.js';
import { GuardedRunner } from '../../extension/src/live/allowList.js';
import { loadAtlassianConfig } from '../../extension/src/live/atlassianConfig.js';
import { GhRepoResolver } from '../../extension/src/live/ticketSource.js';
import { NodeCommandRunner, NodeFsPort } from '../../extension/src/wizard/nodePorts.js';

function option(args: string[], name: string, dflt?: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
}

const summary = (poll: number, skipped: boolean, v: FeedView, chime: string | null, toasts?: Toast[]) => ({
  ...(toasts ? { toasts: toasts.map((t) => ({ text: t.text, buttons: t.buttons.map((b) => b.label) })) } : {}),
  poll,
  skipped,
  chime,
  unread: v.unread,
  events: v.events.filter((e) => e.at > v.seenAt).map((e) => e.type),
  summaries: v.events.map((e) => e.summary),
  prs: v.prs.map((p) => `${p.key} ${p.state}`),
  board: v.board ? v.board.tickets.map((t) => `${t.key}:${t.status}:${t.assignee ?? '-'}`) : null,
  errors: v.errors,
  backoffUntil: v.backoffUntil ?? null,
  backoffSec: v.backoffUntil ? Math.round((v.backoffUntil - Date.now()) / 1000) : null,
});

export async function runInboxPolls(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const rest = [...argv];
  const ci = rest.indexOf('--config');
  const configFile = ci >= 0 ? rest[ci + 1] : undefined;
  if (ci >= 0) rest.splice(ci, 2);
  const args = rest.slice(1); // after `inbox-poll`
  const polls = Number(option(args, '--polls', '1'));
  const project = option(args, '--project', 'ABC')!;
  const sleepMs = Number(option(args, '--sleep-ms', '0'));
  const sleepBefore = Number(option(args, '--sleep-before', '0'));
  const firstManual = args.includes('--first-manual');

  const config = loadConfig({ file: configFile, env });
  const host = await HeadlessHost.start(config, { reporter: { note: (l) => console.error(l) } }, env);
  const runner = new GuardedRunner(new NodeCommandRunner());
  let asked = 0;
  const batches: StoredEvent[][] = []; // what the summary hook was given, as the diff wrote it (template sentences)
  const realAsk = sidecarRoleAsk(host.sidecar, { storagePath: config.storagePath, budget: () => config.budget, maxContextChars: () => config.contextMaxChars });
  const summarizer = args.includes('--summarize')
    ? new EventSummarizer({
        ask: {
          ask: (prompt, vars, opts) => {
            asked++;
            return realAsk.ask(prompt, vars, opts);
          },
        },
        maxChars: () => config.summaryMaxChars,
        log: (m) => console.error(m),
      })
    : undefined;
  const settings: FeedSettings = { focusedMinutes: 10, unfocusedMinutes: 30, sound: false, projectKey: project };
  let pollChime: string | null = null;
  const toasts: Toast[] = [];
  const notify = args.includes('--notify')
    ? new NotifyService({
        toasts: { show: (t) => void toasts.push(t) },
        history: new MemoryHistoryStore([]),
        commands: { has: async () => true, run: async () => ({}) },
        settings: () => ({ ...DEFAULT_NOTIFY_SETTINGS, updatesTrayOnly: false }),
        now: Date.now,
        schedule: (ms, fn) => {
          const t = setTimeout(fn, ms);
          t.unref();
          return { cancel: () => clearTimeout(t) };
        },
        autonomous: () => config.autonomous,
        notAvailable: () => undefined,
      })
    : undefined;
  const github = createGitHubClient({ runner, cwd: config.workspaceRoot });
  const feed: FeedEngine = new FeedEngine({
    sidecar: host.sidecar,
    degraded: () => undefined,
    repos: new GhRepoResolver(runner, config.workspaceRoot, config.repo),
    prFeed: (h) => new GhPrFeed(github.rest(h, { inlineRateLimit: false }), h),
    board: new JiraBoard(host.kit.jira),
    store: new FileFeedStore(config.storagePath),
    clock: { now: () => Date.now() },
    timers: { setTimeout: () => undefined, clearTimeout: () => undefined },
    focus: { focused: () => true },
    onNewEvents: (events) => {
      pollChime = chimeFor(events, { enabled: true, focused: true }) ?? null;
      notify?.ingest(markBacklog(events, feed.view.board, { settings: { refineTypes: config.backlogRefineTypes ?? [] } }));
    },
    settings: () => settings,
    ...(summarizer
      ? {
          summarize: (events) => {
            batches.push(events);
            return summarizer.apply(events);
          },
        }
      : {}),
    log: (m) => console.error(m),
  });

  try {
    for (let i = 1; i <= polls; i++) {
      if (i === 1 && sleepBefore > 0) await new Promise((r) => setTimeout(r, sleepBefore));
      const manual = firstManual && i === 1;
      const before = feed.view.fetchedAt;
      pollChime = null;
      const view = await feed.refresh({ manual });
      console.log(JSON.stringify(summary(i, view.fetchedAt === before && before !== undefined, view, pollChime, notify ? toasts.splice(0) : undefined)));
      if (i < polls && sleepMs > 0 && option(args, '--sleep-after') === String(i)) await new Promise((r) => setTimeout(r, sleepMs));
    }
    if (summarizer && args.includes('--again')) {
      // What a retried poll does when the same events come back: the summary cache answers, so no second request is made.
      const before = asked;
      const first = await summarizer.apply(batches[0] ?? []);
      const second = await summarizer.apply(batches[0] ?? []);
      console.log(JSON.stringify({ again: true, askedBefore: before, askedAfter: asked, sameSummaries: first.map((e) => e.summary).join('|') === second.map((e) => e.summary).join('|') }));
    }
    return 0;
  } finally {
    notify?.dispose();
    feed.dispose();
    await host.flushReports().catch(() => undefined); // a recovery report still on its way is written before the sidecar goes
    host.dispose();
  }
}
