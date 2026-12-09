// `jobs run prs | pr-status | pr-review | pr-recheck | tickets | ticket-open | ticket-start | adhoc-promote | backlog-refine | backlog-status | backlog-write`: the Stage H viewers'
// headless entry points. They drive the SAME services the editor's viewers use (extension/src/viewers) over the same ports,
// so the sandbox can test the viewers without VS Code. Each prints ONE JSON object on stdout; progress milestones go to
// stderr. They are for a person at a terminal (a write asks through the terminal approval question), so they are not exportable
// into a workflow, like `answer`.

import { portFor } from './autonomyPort.js';
import { AUTONOMOUS_SETTING, AUTONOMOUS_WARNING, createApprovalPort, type ApprovalPort } from '../../extension/src/autonomy/approvals.js';
import type { FeedView } from '../../extension/src/inbox/feedTypes.js';
import { fromApprovalPort, type ViewerApprovals } from '../../extension/src/viewers/approvals.js';
import { applyFilter, FILTER_LABEL } from '../../extension/src/viewers/prModel.js';
import { filterItems, prFilterItem, ticketFilterItem, type FilterResult } from '../../extension/src/viewers/filter.js';
import { JiraBoard } from '../../extension/src/inbox/board.js';
import { buildPrServices, buildPromotionServices, buildTicketServices, sidecarBreakage, type PrServices, type TicketServices } from '../../extension/src/viewers/services.js';
import { BacklogRefiner } from '../../extension/src/backlog/refiner.js';
import { jiraContextSource } from '../../extension/src/research/jiraContext.js';
import { memoResearch } from '../../extension/src/research/jiraMemo.js';
import { defaultSources } from '../../extension/src/research/pipelineSources.js';
import type { ResearchSource } from '../../extension/src/research/sources.js';
import { sidecarResearchReport } from '../../extension/src/research/wiring.js';
import { FileBacklogStore } from '../../extension/src/backlog/store.js';
import { FileTransitionMemory } from '../../extension/src/viewers/transitions.js';
import { FileSeenStore } from '../../extension/src/viewers/seenStore.js';
import type { Milestone, PrFilter } from '../../extension/src/viewers/types.js';
import { buildRecheckerFor } from '../../extension/src/viewers/recheck.js';
import { TICKET_KEY_RE } from '../../extension/src/live/ticketSource.js';
import { parseArgs, type BehaviourResult } from './behaviours.js';
import type { HeadlessHost } from './host.js';
import { appendTrace } from './trace.js';

export const VIEWER_BEHAVIOURS = ['prs', 'pr-status', 'pr-review', 'pr-recheck', 'tickets', 'ticket-open', 'ticket-start', 'adhoc-promote', 'backlog-refine', 'backlog-status', 'backlog-write'] as const;
export type ViewerBehaviourName = (typeof VIEWER_BEHAVIOURS)[number];

export function isViewerBehaviour(name: string): name is ViewerBehaviourName {
  return (VIEWER_BEHAVIOURS as readonly string[]).includes(name);
}

export const VIEWER_USAGE = `  prs             [--filter mine|review-requested|needs-attention|<query>] [--refresh]   (every open PR of every configured repo; read-only. A query is words, "phrases", /regex/, A || B, status:review; with no exact match it lists related items and prints semantic: true)
  pr-status       --repo owner/name --pr <n>                          (checks, reviews, mergeability, what blocks the merge; read-only)
  pr-review       --repo owner/name --pr <n> [--post]                 (the review draft; --post asks before posting)
  pr-recheck      --repo owner/name --pr <n> [--post]                 (a verdict per earlier comment; --post asks before posting)
  tickets         [--filter <query>] [--refresh]                       (the Jira board, each ticket classified; read-only. The query is the same as for prs)
  ticket-open     --key ABC-123                                        (the ticket card: state, owner, what a click would offer; read-only)
  adhoc-promote   [--key ABC-123] [--rank] [--create]                  (ad-hoc work to a ticket: a key in the branch or commits, else a Jira text search; confirms; re-keys the branch;
                                                                        --key types a key, --rank asks the model to rank, --create drafts a ticket and hands the one write off to PO mode)
  backlog-refine  --key ABC-123                                        (refine a new backlog ticket in PO mode: queues behind running work, runs the story checker, stores the ambiguities,
                                                                        then asks before it comments the questions on the ticket; returns to the mode it found)
  backlog-status  --key ABC-123                                        (the refinement badge: refined / N open ambiguities / not refined; read-only)
  backlog-write   --key ABC-123                                        (writes the refined story back to the ticket once every question is answered; asks first)
  ticket-start    --key ABC-123                                        ("Assign to me & start": one approved Jira write; asks before writing)`;

const json = (value: unknown): string => JSON.stringify(value);

/** What `--filter <query>` adds to the answer. `semantic: true` says the exact search found nothing and the related items are listed. */
function describeFilter(query: string, r: FilterResult): Record<string, unknown> {
  return {
    query,
    matched: r.ids.length,
    shown: r.shown.length,
    total: r.total,
    ...(r.error ? { queryError: r.error } : {}),
    ...(r.mode === 'related' ? { semantic: true, matchMode: 'semantic', related: r.related.map((x) => ({ id: x.id, relevance: Math.round(x.relevance * 100) })) } : { matchMode: r.mode }),
    ...(r.suggestions.length > 0 ? { didYouMean: r.suggestions.map((s) => s.query) } : {}),
  };
}

export function viewerTrace(host: HeadlessHost): (line: string) => void {
  return (line) => {
    host.note(line);
    appendTrace(host.config.storagePath, line);
  };
}

function milestonesNote(host: HeadlessHost): (key: string, action: string, m: readonly Milestone[]) => void {
  return (key, action, m) => host.note(`[milestones] ${action} ${key}: ${m.map((x) => `${x.id}=${x.state}`).join(' ')}`);
}

let warned = false;

/** THE approval port for the viewers' writes: the terminal question behind H1's port, so `jobs.autonomous` is decided there and only there. */
export function viewerApprovalPort(host: HeadlessHost): { port: ApprovalPort; approvals: ViewerApprovals } {
  const { config, kit } = host;
  const trace = viewerTrace(host);
  if (config.autonomous && !warned) {
    warned = true;
    host.note(`warning: ${AUTONOMOUS_SETTING} is ON. ${AUTONOMOUS_WARNING}`);
  }
  const port = createApprovalPort({ ask: kit.confirm, ...portFor(config), allowPushAndPr: () => false, trace });
  return { port, approvals: fromApprovalPort(port, { autoConfirmTicket: () => config.adhocAutoConfirmTicket, trace }) };
}

/** The PR services over this host's ports. */
export function prServicesFor(host: HeadlessHost): PrServices {
  const { config, kit } = host;
  return buildPrServices({
    approvals: viewerApprovalPort(host).approvals,
    gh: kit.gh,
    github: kit.github,
    cwd: config.workspaceRoot,
    sidecar: host.sidecar,
    storagePath: config.storagePath,
    tickets: host.tickets,
    repoNames: () => [config.repo, ...config.routingRepos.map((r) => r.name)],
    confirm: kit.confirm,
    seen: new FileSeenStore(config.storagePath),
    budget: () => config.budget,
    maxContextChars: () => config.contextMaxChars,
    recheck: (source) => buildRecheckerFor({ gh: kit.gh, github: kit.github, cwd: config.workspaceRoot, sidecar: host.sidecar, storagePath: config.storagePath, source, budget: () => config.budget, maxContextChars: () => config.contextMaxChars }),
    trace: viewerTrace(host),
    onMilestones: milestonesNote(host),
  });
}

/** The Ticket Viewer's services over this host's Jira client; the write goes through the same terminal approval port. */
export function ticketServicesFor(host: HeadlessHost): TicketServices {
  const { config, kit } = host;
  return buildTicketServices({
    jiraPort: kit.jira,
    board: new JiraBoard(kit.jira),
    projectKey: () => config.jiraProjectKey,
    approvals: viewerApprovalPort(host).approvals,
    transitions: () => config.jiraTransitions,
    memory: new FileTransitionMemory(config.storagePath),
    // Asked once when no configured name matches Jira's list: the terminal question, one transition at a time. A "y" picks it.
    chooseTransition: async (key, step, available) => {
      for (const t of available) {
        if (await kit.confirm(`Which Jira transition means '${step}' for ${key}? Use '${t.name}'? (asked once; J.O.B.S remembers the answer)`, `Jira offers: ${available.map((a) => a.name).join(', ')}. Nothing is written yet.`, `Use '${t.name}'`)) return t.name;
      }
      return undefined;
    },
    sidecar: host.sidecar,
    storagePath: config.storagePath,
    trace: viewerTrace(host),
    onMilestones: milestonesNote(host),
  });
}

export async function runViewer(host: HeadlessHost, name: ViewerBehaviourName, argv: string[]): Promise<BehaviourResult> {
  const { flags } = parseArgs(argv);
  if (name === 'backlog-refine' || name === 'backlog-status' || name === 'backlog-write') return runBacklog(host, name, flags);
  if (name === 'tickets' || name === 'ticket-open' || name === 'ticket-start') return runTicketViewer(host, name, flags);
  if (name === 'adhoc-promote') return runPromotion(host, flags);
  const services = prServicesFor(host);
  const { actions } = services;
  const repo = flags.repo ?? host.config.repo;
  const number = Number(flags.pr);
  const needsPr = (): BehaviourResult | undefined =>
    !repo || !Number.isInteger(number) || number <= 0 ? { exitCode: 1, text: `Needs --repo owner/name (or jobs.repo) and --pr <number>.` } : undefined;

  if (name === 'prs') {
    // A named button filter (mine, review-requested, needs-attention) or a text query; a query is never an error, only a message.
    const asked = flags.filter ?? 'all';
    const button = asked in FILTER_LABEL ? (asked as PrFilter) : 'all';
    const query = asked in FILTER_LABEL ? '' : asked;
    const listing = await actions.list();
    let groups = applyFilter(listing.groups, button);
    let found: FilterResult | undefined;
    if (query) {
      found = filterItems(groups.flatMap((g) => g.rows).map((r) => prFilterItem(r)), query, { me: listing.me });
      const keep = new Set(found.shown);
      groups = groups.map((g) => ({ ...g, rows: g.rows.filter((r) => keep.has(`${r.repo}#${r.number}`)) }));
    }
    const errors = groups.filter((g) => g.error).length;
    return { exitCode: errors > 0 && groups.every((g) => g.error) ? 1 : 0, text: json({ view: 'prs', me: listing.me, filter: button, ...(found ? describeFilter(query, found) : {}), ...(flags.refresh !== undefined ? { refreshedAt: Date.now() } : {}), groups }) };
  }
  const bad = needsPr();
  if (bad) return bad;
  if (name === 'pr-status') {
    const status = await actions.status(repo!, number);
    return { exitCode: 0, text: json({ view: 'pr-status', status }) };
  }
  const recheck = name === 'pr-recheck';
  const drafted = recheck ? await actions.draftRecheck(repo!, number) : await actions.draftReview(repo!, number);
  if (drafted.status !== 'draft_ready') return { exitCode: 1, text: json({ view: name, status: drafted.status, message: 'message' in drafted ? drafted.message : undefined }) };
  const extra = drafted.recheck ? { verdicts: drafted.recheck.items.map((i) => ({ id: i.id, path: i.path, verdict: i.verdict })) } : {};
  if (flags.post === undefined) {
    return { exitCode: 2, text: json({ view: name, status: 'draft_ready', draftReady: true, posted: false, ...extra, body: drafted.body }) };
  }
  const posted = await actions.approveAndPost(repo!, number);
  return {
    exitCode: posted.status === 'posted' ? 0 : posted.status === 'declined' ? 2 : 1,
    text: json({ view: name, status: posted.status, draftReady: posted.status !== 'posted', posted: posted.status === 'posted', ...extra, ...('message' in posted ? { message: posted.message } : {}) }),
  };
}

/** The `refine` research profile's sources for a headless host: the ticket's Jira context, the archive and the docs index. Nothing
 * here asks a question (the editor's "Re-index docs?" toast has no terminal twin), so a missing or stale index is simply searched as it is. */
export function refineResearchSources(host: Pick<HeadlessHost, 'sidecar' | 'config'>, jira: Parameters<typeof jiraContextSource>[0], trace: (line: string) => void): ResearchSource[] {
  return defaultSources(
    {
      jira: jiraContextSource(jira),
      sidecar: host.sidecar,
      storagePath: host.config.storagePath,
      workspaceRoot: () => host.config.workspaceRoot,
      ask: async () => false,
      reindex: async () => undefined,
      report: sidecarResearchReport(host.sidecar, host.config.storagePath, trace),
    },
    'refine',
  );
}

/** The backlog refiner over this host's ports: the same one the editor builds. */
export function backlogRefinerFor(host: HeadlessHost): BacklogRefiner {
  const { config } = host;
  return new BacklogRefiner({
    // One memo per refinement start, so the Jira source and the story read share one read of the ticket.
    research: { sources: () => refineResearchSources(host, memoResearch(host.kit.jira), viewerTrace(host)) },
    sidecar: host.sidecar,
    storagePath: config.storagePath,
    store: new FileBacklogStore(config.storagePath),
    tickets: host.tickets,
    approvals: viewerApprovalPort(host).approvals,
    jira: ticketServicesFor(host).jira,
    trace: viewerTrace(host),
    breakage: sidecarBreakage(host.sidecar, config.storagePath),
    announce: (key, text) => host.note(`[backlog] ${key ? `${key}: ` : ''}${text}`),
    workspaceRoot: () => config.workspaceRoot,
    budget: () => config.budget,
    maxContextChars: () => config.contextMaxChars,
    onQueued: (message) => host.note(message),
  });
}

/** Backlog refine-first. Exit 0 refined (or written), 2 declined, 4 queued (the lock never opened in time; nothing ran), 1 anything else. */
async function runBacklog(host: HeadlessHost, name: 'backlog-refine' | 'backlog-status' | 'backlog-write', flags: Record<string, string | undefined>): Promise<BehaviourResult> {
  const key = flags.key?.toUpperCase();
  if (!key || !TICKET_KEY_RE.test(key)) return { exitCode: 1, text: 'Needs --key ABC-123.' };
  const refiner = backlogRefinerFor(host);
  if (name === 'backlog-status') {
    const record = await refiner.sync(key);
    return { exitCode: 0, text: json({ view: 'backlog-status', key, badge: refiner.badge(key), ...(record ? { ambiguities: record.ambiguities.length, missingAccs: record.missingAccs.length, startChoices: record.startChoices.map((c) => c.choice) } : {}) }) };
  }
  if (name === 'backlog-write') {
    const out = await refiner.writeRefined(key);
    return { exitCode: out.status === 'written' ? 0 : out.status === 'declined' ? 2 : out.status === 'queued' ? 4 : 1, text: json({ view: 'backlog-write', key, ...out }) };
  }
  const out = await refiner.refine(key);
  return { exitCode: out.status === 'refined' ? 0 : out.status === 'queued' ? 4 : 1, text: json({ view: 'backlog-refine', key, ...out }) };
}

/** Ad-hoc work to a ticket. Exit 0 linked, 2 declined, 3 no match (type a key or --create), 4 queued (a pending decision was not answered in time; nothing written), 1 anything else. */
async function runPromotion(host: HeadlessHost, flags: Record<string, string | undefined>): Promise<BehaviourResult> {
  const { config, kit } = host;
  const tickets = ticketServicesFor(host);
  const { promotion } = buildPromotionServices({
    gh: kit.gh,
    cwd: config.workspaceRoot,
    sidecar: host.sidecar,
    storagePath: config.storagePath,
    jiraReads: kit.jira,
    repos: kit.repos,
    projectKey: () => config.jiraProjectKey,
    approvals: viewerApprovalPort(host).approvals,
    jira: tickets.jira,
    branchPattern: () => config.gitBranchPattern,
    budget: () => config.budget,
    maxContextChars: () => config.contextMaxChars,
    trace: viewerTrace(host),
    onMilestones: milestonesNote(host),
    onQueued: (message) => host.note(message),
  });
  const out = await promotion.promote({ ...(flags.key ? { key: flags.key } : {}), ...(flags.rank !== undefined ? { rank: true } : {}), ...(flags.create !== undefined ? { create: true } : {}) });
  const exitCode = out.status === 'linked' ? 0 : out.status === 'declined' ? 2 : out.status === 'no_match' ? 3 : out.status === 'queued' ? 4 : 1;
  return { exitCode, text: json({ view: 'adhoc-promote', ...out }) };
}

async function runTicketViewer(host: HeadlessHost, name: 'tickets' | 'ticket-open' | 'ticket-start', flags: Record<string, string | undefined>): Promise<BehaviourResult> {
  const { actions } = ticketServicesFor(host);
  if (name === 'tickets') {
    const board = await actions.board(host.config.jiraProjectKey);
    let tickets = board.tickets.map((t) => ({ key: t.key, summary: t.summary, status: t.status, assignee: t.assignee, kind: t.kind }));
    let found: FilterResult | undefined;
    if (flags.filter) {
      found = filterItems(tickets.map((t) => ticketFilterItem(t)), flags.filter, { me: board.me });
      const keep = new Set(found.shown);
      tickets = tickets.filter((t) => keep.has(t.key));
    }
    return { exitCode: 0, text: json({ view: 'tickets', me: board.me, ...(found ? describeFilter(flags.filter!, found) : {}), ...(flags.refresh !== undefined ? { refreshedAt: Date.now() } : {}), tickets }) };
  }
  const key = flags.key?.toUpperCase();
  if (!key || !TICKET_KEY_RE.test(key)) return { exitCode: 1, text: 'Needs --key ABC-123.' };
  if (name === 'ticket-open') {
    const card = await actions.open(key);
    return { exitCode: 0, text: json({ view: 'ticket', card }) };
  }
  const outcome = await actions.assignAndStart(key);
  return { exitCode: outcome.status === 'started' ? 0 : outcome.status === 'declined' ? 2 : 1, text: json({ view: 'ticket-start', key, ...outcome }) };
}

export type { FeedView };
