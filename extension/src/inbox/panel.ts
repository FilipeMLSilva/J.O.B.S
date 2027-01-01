//

import { projectMap } from '../projects/projects.js';
import { archiveMergedReviews } from '../chats/switchVscode.js';
import type { TicketSourcePort } from '../live/ports.js';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { contributeReload } from '../live/reloadVscode.js';
import { configuredRepo, liveSettings, workspaceCwd } from '../live/liveSettingsVscode.js';
import type { DegradedMonitor } from '../degraded/monitor.js';
import { GuardedRunner } from '../live/allowList.js';
import type { DefaultHost } from '../githubHost.js';
import { vsCodeDefaultHost } from '../githubHostVscode.js';
import { nodeCheckouts } from '../repoHostNode.js';
import { Gh } from '../github/gh.js';
import { resilience } from '../resilience/report.js';
import { readRouting } from '../live/settings.js';
import { AcceptanceFieldResolver } from '../live/acceptanceField.js';
import { GhRepoResolver, JiraTicketSource } from '../live/ticketSource.js';
import { registerReview } from '../review/panel.js';
import type { SidecarManager } from '../sidecarManager.js';
import { NodeCommandRunner } from '../wizard/nodePorts.js';
import { InboxEngine, type InboxFilters } from './engine.js';
import { hiddenTypesFrom, JiraBoard } from './board.js';
import { backlogEvents } from '../backlog/register.js';
import { notifyService } from '../notify/register.js';
import { describeOutside, fileActionSink, OUTSIDE_TITLE, outsideActions, PrActionLog, prActionLog, setPrActionLog } from '../github/outsideActions.js';
import type { ItemState } from '../notify/types.js';
import { playChime } from './chime.js';
import { vsCodeBudgetSettings } from '../budget/vscodePorts.js';
import { readContextMaxChars } from '../live/settings.js';
import { sidecarRoleAsk } from '../models/ask.js';
import { summaryMaxChars } from '../models/register.js';
import { EventSummarizer } from '../models/summarize.js';
import { FeedEngine } from './feedEngine.js';
import { FileFeedStore } from './feedStore.js';
import type { FeedSettings, FeedView } from './feedTypes.js';
import { ignoreEventFor } from '../queue/ignore.js';
import { vsCodeGitHub, registerGitHubCommands } from '../github/vscodeGithub.js';
import { registerConfluenceCommands, vsCodeConfluence } from '../confluence/vscodeConfluence.js';
import { registerJiraCommands, vsCodeJira } from '../jira/vscodeJira.js';
import { registerLifecycleCommands, vsCodeLifecycle, vsCodeLifecycleFeed } from '../jira/lifecycleVscode.js';
import type { GitHubClient } from '../github/client.js';
import type { JiraClient } from '../jira/client.js';
import { currentMode } from '../mode/statusBar.js';
import { isDevMode, modeChanges } from '../mode/modeChanges.js';
import { GhPrFeed } from './prFeed.js';
import { chimeFor } from './sounds.js';
import { GhPrLister, JiraTicketSearch } from './sources.js';

const LAST_FETCH_KEY = 'jobs.inbox.lastFetch';

/** What the cockpit hides from the lists, as the settings say now. */
export const inboxFilters = (): InboxFilters => {
  const cfg = vscode.workspace.getConfiguration('jobs');
  const list = (k: string): string[] => {
    const v = cfg.get<unknown>(k);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  };
  return {
    prs: liveSettings.prsIgnore(),
    tickets: liveSettings.ticketsIgnore(),
    hiddenTypes: [...hiddenTypesFrom((key) => cfg.get<unknown>(key)), ...list('po.hiddenTypes')],
    hiddenLabels: list('po.hiddenLabels'),
  };
};

let lmSources: { inbox: InboxEngine; tickets: TicketSourcePort } | undefined;
/** E1: the inbox engine and ticket source, for the language-model tools to reuse. */
export function inboxSources(): { inbox: InboxEngine; tickets: TicketSourcePort } | undefined {
  return lmSources;
}

let lastView: FeedView | undefined;

/** What a PR or ticket is now, from the live feed's last poll (the bell uses it to tell a replayed entry that it changed). */
export function feedItemState(kind: 'pr' | 'ticket', item: string): ItemState | undefined {
  if (!lastView) return undefined;
  if (kind === 'pr') {
    const pr = lastView.prs.find((p) => p.key === item);
    return pr ? { state: pr.state, live: pr.state === 'open' } : undefined;
  }
  const ticket = lastView.board?.tickets.find((t) => t.key === item);
  return ticket ? { state: ticket.status, live: true } : undefined;
}

/** Stage H2: what the PRs and Ticket viewers reuse from the Inbox instead of reading again (the live feed's PRs and board, J.O.B.S's own Jira client, the guarded runner). */
export interface InboxShared {
  feedView(): FeedView;
  refreshFeed(): Promise<void>;
  /** The viewers' Refresh button: honours a backoff, joins a running poll, uses the stored ETags. */
  refreshOnDemand(): Promise<FeedView>;
  board: JiraBoard;
  /** J.O.B.S's own Jira client (REST), shared by the Inbox, the viewers, the PO writer and the standup. */
  jira: JiraClient;
  tickets: TicketSourcePort;
  runner: GuardedRunner;
  cwd: string | undefined;
  repos: GhRepoResolver;
  /** The host a bare `owner/name` belongs to (GitHub Enterprise), shared so every repo reference agrees. */
  defaultHost: DefaultHost;
  /** J.O.B.S's own GitHub client (HTTPS, GraphQL), shared by the Inbox feed and the PRs Viewer. */
  github: GitHubClient;
  /** The `gh` wrapper (github/gh.ts): the cockpit's open-diff and anything else that needs a repo's host. */
  gh: Gh;
}
let inboxSharedHandles: InboxShared | undefined;
/** Whoever rides the inbox polling (the cockpit's ITSM read) registers here; each feed poll calls them, so ITSM keeps the same cadence and the session keep-alive. */
const pollListeners = new Set<(manual: boolean) => void>();
export function onInboxPoll(cb: (manual: boolean) => void): () => void {
  pollListeners.add(cb);
  return () => void pollListeners.delete(cb);
}
/** The Inbox's handles for the viewers; undefined until `registerInbox` ran. */
export function inboxShared(): InboxShared | undefined {
  return inboxSharedHandles;
}

type UnreadListener = (unread: number, tooltip: string) => void;
const unreadListeners = new Set<UnreadListener>();
let lastUnread = 0;

/** How many events the live feed has not shown you yet (the badge, Home and the status bar read this). */
export function inboxUnread(): number {
  return lastUnread;
}

/** Calls `listener` now and on every change of the unread count. */
export function onInboxUnread(listener: UnreadListener): { dispose(): void } {
  unreadListeners.add(listener);
  listener(lastUnread, '');
  return { dispose: () => void unreadListeners.delete(listener) };
}

const readFeedSettings = (): FeedSettings => liveSettings.feed();

export function registerInbox(
  context: vscode.ExtensionContext,
  sidecar: SidecarManager,
  getDegraded: () => DegradedMonitor | undefined,
): InboxEngine {
  const storageDir = context.globalStorageUri.fsPath;
  // What J.O.B.S merged and approved itself, kept across windows, so a merge or approval it did NOT make can be noticed (github/outsideActions.ts).
  if (!prActionLog()) setPrActionLog(new PrActionLog(fileActionSink(vscode.Uri.joinPath(context.globalStorageUri, 'pr-actions.jsonl').fsPath)));
  const outsideRaised = new Set<string>();
  const runner = new GuardedRunner(new NodeCommandRunner());
  const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const defaultHost = vsCodeDefaultHost();
  const repos = new GhRepoResolver(runner, workspaceCwd, configuredRepo, defaultHost);
  const github = vsCodeGitHub(context, runner, cwd, (line) => console.log(line));
  // The `gh` wrapper (github/gh.ts): one wrapper for the Inbox's gh calls (PR list, diff) and for the cockpit: a bare repo is asked on the host its checkout's origin names, not on github.com (FX3).
  const ghw = new Gh({
    runner,
    cwd,
    // C2: the Merge button's own runner, the only one that can run the merge command, and only with the person's click.
    mergeRunner: (click) => new GuardedRunner(new NodeCommandRunner(), click),
    // The Update with main button's own runner, the only one that can run `gh pr update-branch`, bound to the person's click.
    updateRunner: (click) => new GuardedRunner(new NodeCommandRunner(), click),
    report: (e) => resilience.report(e),
    configuredRepo: () => vscode.workspace.getConfiguration('jobs').get<string>('repo') || undefined,
    checkouts: () => nodeCheckouts((vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath), readRouting().repos.map((r) => r.path)),
  });
  registerGitHubCommands(context, github);
  const jira = vsCodeJira(context, (line) => console.log(line));
  registerJiraCommands(context, jira);
  registerConfluenceCommands(context, vsCodeConfluence(context, (line) => console.log(line)));
  const lifecycle = vsCodeLifecycle(context, jira, sidecar);
  registerLifecycleCommands(context, lifecycle);
  const lifecycleFeed = vsCodeLifecycleFeed(lifecycle, jira, github);

  const engine = new InboxEngine({
    sidecar,
    degraded: getDegraded,
    storagePath: storageDir,
    repos,
    prs: new GhPrLister(runner, cwd, (r) => ghw.qualify(r)),
    tickets: new JiraTicketSearch(jira, () => [vscode.workspace.getConfiguration('jobs').get<string>('jira.projectKey') ?? '', ...(projectMap()?.configuredProjectKeys() ?? [])]),
    filters: inboxFilters,
    clock: { now: () => Date.now() },
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
    state: {
      lastFetch: () => context.globalState.get<number>(LAST_FETCH_KEY),
      setLastFetch: (ms) => void context.globalState.update(LAST_FETCH_KEY, ms),
    },
    log: (message) => console.log(message),
    active: () => isDevMode(currentMode()), // PO mode makes no Dev request
  });

  const announce = (view: FeedView): void => {
    lastUnread = view.unread;
    lastView = view;
    const fresh = view.events.filter((e) => e.at > view.seenAt);
    const tip = fresh
      .slice(0, 5)
      .map((e) => e.summary)
      .join('\n');
    for (const listener of unreadListeners) listener(view.unread, tip);
  };
  const board = new JiraBoard(jira, {
    // A project of `jobs.projects` names its own board; `jobs.jira.boardId` is the usual project's.
    boardId: (projectKey) => {
      const own = projectMap()?.byProjectKey(projectKey)?.board;
      if (own) return own;
      const n = Number(vscode.workspace.getConfiguration('jobs').get<number>('jira.boardId', 0));
      return Number.isInteger(n) && n > 0 && projectKey === (vscode.workspace.getConfiguration('jobs').get<string>('jira.projectKey') ?? '').trim().toUpperCase() ? n : undefined;
    },
    moreProjects: () => projectMap()?.configuredProjectKeys() ?? [],
    stageOverrides: (b) => {
      const all = vscode.workspace.getConfiguration('jobs.po').get<Record<string, Record<string, string>>>('stageMap') ?? {};
      const hit = Object.entries(all).find(([k]) => k === String(b.id) || k.trim().toLowerCase() === b.name.trim().toLowerCase());
      return hit && hit[1] && typeof hit[1] === 'object' ? hit[1] : {};
    },
    boardOnly: () => vscode.workspace.getConfiguration('jobs').get<boolean>('jira.boardOnly', true) !== false,
    hiddenTypes: () => {
      const cfg = vscode.workspace.getConfiguration('jobs');
      return hiddenTypesFrom((key) => cfg.get<unknown>(key));
    },
    trace: (line) => console.log(line),
  });
  const summarizer = new EventSummarizer({
    ask: sidecarRoleAsk(sidecar, { storagePath: storageDir, budget: () => vsCodeBudgetSettings.read(), maxContextChars: readContextMaxChars }),
    maxChars: summaryMaxChars,
    log: (m) => console.log(m),
  });
  const feed = new FeedEngine({
    sidecar,
    degraded: getDegraded,
    repos,
    defaultHost: () => defaultHost.resolve(),
    prFeed: (host) => new GhPrFeed(ghw.api(host), host), // gh is the transport: the same conditional (ETag / Last-Modified) reads, through the wrapper
    board,
    store: new FileFeedStore(storageDir),
    clock: { now: () => Date.now() },
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
    focus: { focused: () => vscode.window.state.focused },
    settings: readFeedSettings,
    active: () => isDevMode(currentMode()), // in PO mode no automatic poll is made and no timer is armed
    // An ignored pull request or ticket raises nothing: no toast, no bell entry, no refine, not counted unread.
    ignoreEvent: ignoreEventFor(() => {
      return { prs: liveSettings.prsIgnore(), tickets: liveSettings.ticketsIgnore(), me: {} };
    }),
    summarize: (events) => summarizer.apply(events), // Stage I: the summarize model, a small context, one request per poll
    onChange: (view) => {
      announce(view);
      void lifecycleFeed.onView(view.prs.filter((p) => p.state === 'open')); // your open PRs that link a ticket: a one-click offer to move it to In Review
    },
    onNewEvents: (events, ctx) => {
      notifyService()?.ingest(backlogEvents(events, feed.view.board, storageDir)); // a toast per event type, coalesced; it never waits on anything. New backlog tickets carry "Refine in PO mode".
      void lifecycleFeed.onEvents(events); // a merged PR of yours: "Mark ABC-1 Done and leave this note?" (a decision, unless jobs.jira.autoTransitions)
      archiveMergedReviews(events, feed.view.prs); // a ticket you reviewed in its own chat is merged: that chat is archived, and you are told
      // A merge or an approval J.O.B.S has no record of is raised under Needs you (detection, not prevention).
      const log = prActionLog();
      if (log) {
        for (const o of outsideActions(events, feed.view.prs, log, ctx.me, outsideRaised)) {
          notifyService()?.raise({ type: 'completion', item: o.key, title: `${OUTSIDE_TITLE}: ${o.repo}#${o.number}`, text: describeOutside(o), tone: 'needs_you' });
          console.log(`[jobs-outside] ${o.kind} outside J.O.B.S: ${o.repo}#${o.number}`);
        }
      }
      const chime = chimeFor(events, { enabled: readFeedSettings().sound, focused: ctx.focused });
      if (chime) playChime(vscode.Uri.joinPath(context.extensionUri, 'media').fsPath, chime);
    },
    log: (message) => console.log(message),
    alongside: (manual) => {
      for (const cb of pollListeners) cb(manual);
    },
  });

  // Tickets for PR review come from the same Jira client.
  const ticketSource = new JiraTicketSource(jira, repos, new AcceptanceFieldResolver(jira, () => vscode.workspace.getConfiguration('jobs').get<string>('jira.acceptanceCriteriaField')));
  const review = registerReview(context, sidecar, getDegraded, ticketSource);
  lmSources = { inbox: engine, tickets: ticketSource };
  inboxSharedHandles = { defaultHost, feedView: () => feed.view, refreshFeed: () => feed.refresh({ manual: true }).then(() => undefined), refreshOnDemand: () => feed.refreshOnDemand(), board, jira, tickets: ticketSource, runner, cwd, repos, github, gh: ghw };

  contributeReload({
    feed: { rearm: () => feed.rearm(), reconfigure: (c) => feed.reconfigure(c), poll: () => feed.refresh({ manual: false }), redraw: () => undefined },
    defaultHost,
  });

  const report = (what: string) => (err: unknown) => {
    console.log(`[jobs-inbox] ${what} failed: ${err instanceof Error ? err.message : String(err)}`);
  };

  context.subscriptions.push(
    { dispose: () => engine.dispose() },
    { dispose: () => feed.dispose() },
    vscode.window.onDidChangeWindowState((e) => feed.setFocused(e.focused)),
    // Back in Dev the feed and the inbox read at once; in PO both go quiet.
    modeChanges.on(() => (feed.modeChanged(), engine.modeChanged())),
    vscode.commands.registerCommand('jobs.refreshInbox', () => feed.refresh({ manual: true }).catch(report('refresh the live inbox'))),
    vscode.commands.registerCommand('jobs.markInboxSeen', () => feed.markSeen().catch(report('mark the inbox seen'))),
    // The board and the inbox page are in the cockpit; these open it (the queue holds the same PRs and tickets, and the tray the changes).
    vscode.commands.registerCommand('jobs.openBoard', () => vscode.commands.executeCommand('jobs.openCockpit', { filter: 'tickets' })),
    // Opening it is looking at what is new: the live feed's unread count is cleared (it used to clear when the inbox page closed).
    vscode.commands.registerCommand('jobs.openInbox', () => {
      void feed.markSeen().catch(report('mark the inbox seen'));
      return vscode.commands.executeCommand('jobs.openCockpit', { tray: true });
    }),
  );

  // Fetch on open; the daily fetch is one re-armed timer owned by the engine
  // and cleared with it, so nothing runs when the window is closed.
  engine.start();
  feed.start();
  return engine;
}
