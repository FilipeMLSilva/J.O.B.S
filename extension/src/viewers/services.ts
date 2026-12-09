// Builds the viewers' services from the same ports the editor and the headless host both have. vscode-free: the editor wires
// it in `register.ts`, the headless CLI in `headless/src/viewers.ts`, and the sandbox drives it through the CLI.

import type { PrCandidate } from '../review/siblings.js';
import type { BudgetLimits } from '../budget/ports.js';
import type { GhApiPort } from '../inbox/ghApi.js';
import type { GitHubClient } from '../github/client.js';
import { Gh } from '../github/gh.js';
import { conditionalApi } from './conditional.js';
import type { BoardPort, PrSnap } from '../inbox/feedTypes.js';
import { GitWorkspace } from '../adhoc/git.js';
import { GhPullRequests } from '../adhoc/pullRequests.js';
import type { JiraPort, JiraReadPort } from '../jira/types.js';
import type { CommandRunner, RepoResolver, TicketSourcePort } from '../live/ports.js';
import { GhPrDiff, GhReviewPoster } from '../review/ghReview.js';
import type { CheckoutReader } from '../review/checkout.js';
import { createViewerApprovals, type ConfirmFn, type ViewerApprovals } from './approvals.js';
import { PrActions, type Rechecker } from './prActions.js';
import { PoHandoff } from './handoff.js';
import { PortViewerJira, type ViewerJira } from './jira.js';
import { sidecarModelAsk } from './modelAsk.js';
import { AdhocPromotion, GitWork, SidecarRekey } from './promote.js';
import { JiraTicketFinder } from './ticketFinder.js';
import { PrSource, repoTargets, type RepoTarget } from './prSource.js';
import { engineReviewDrafter } from './reviewDrafter.js';
import type { ReReviewIgnores, SeenStore } from './seenStore.js';
import { TicketActions, type DevelopmentInfo } from './ticketActions.js';
import type { TransitionMemory } from './transitions.js';
import type { ResilienceEvent } from '../resilience/report.js';
import type { Milestone, PrRow, ViewerAction } from './types.js';

export interface ViewerSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export interface ViewerServicesDeps {
  /** `gh`, behind the allow-list. */
  gh: CommandRunner;
  cwd: string | undefined;
  sidecar: ViewerSidecar;
  storagePath: string;
  tickets: TicketSourcePort;
  /** `jobs.repo` and the names in `jobs.routing.repos`. */
  repoNames: () => (string | undefined)[];
  defaultHost?: () => string | undefined;
  /** FX3: a repo's own host (its checkout's remote, `jobs.repo`'s host); tried before `defaultHost`. */
  hostOf?: (name: string) => string | undefined;
  /** Concurrent repo reads in a listing (default 8). */
  listingConcurrency?: number;
  /** One closed event per classified `gh` failure (missing, signed out, wrong host, proxy, rate limit). */
  report?: (event: ResilienceEvent) => void;
  /** A credential or host changed: forget anything inferred about hosts. */
  onReset?: () => void;
  /** J.O.B.S's own GitHub client. Without it the viewers fall back to `gh api` (tests, a host with no client). */
  github?: GitHubClient;
  confirm: ConfirmFn;
  autoConfirmTicket?: () => boolean;
  /** Replaces the existing-path adapter when H1's approval port is wired in. */
  approvals?: ViewerApprovals;
  seen: SeenStore;
  ignores?: ReReviewIgnores;
  feed?: () => readonly PrSnap[];
  budget?: () => BudgetLimits;
  maxContextChars?: () => number | undefined;
  checkout?: CheckoutReader;
  /** the integration review (review/integration.ts). */
  integration?: Parameters<typeof engineReviewDrafter>[0]['integration'];
  /** The `review` research profile for the Review dispatch. */
  research?: Parameters<typeof engineReviewDrafter>[0]['research'];
  recheck?: (source: PrSource) => Rechecker;
  /** C3: opens the one Review chat of a multi-repo ticket (the editor wiring). Absent: every PR is reviewed on its own, as before. */
  openUnifiedReview?: (key: string, prs: PrCandidate[]) => Promise<void>;
  /** The ticket's in-depth review in the background (review/deepReview.ts). Absent: the review opens its chat. */
  backgroundReview?: (key: string, prs: PrCandidate[]) => Promise<{ message: string }>;
  /** A review or re-check was posted (see `PrActionsDeps.onPosted`). */
  onPosted?: ConstructorParameters<typeof PrActions>[0]['onPosted'];
  trace: (line: string) => void;
  onMilestones?: ConstructorParameters<typeof PrActions>[0]['onMilestones'];
}

/** A sanitised breakage report for a failed viewer write: a closed action and stage; optionally a failed post's message and decision id,
 * which the sidecar runs through its sanitizer. */
export function sidecarBreakage(sidecar: ViewerSidecar, storagePath: string): (action: string, stage: string, extra?: { detail?: string; decisionId?: string }) => Promise<string | undefined> {
  return async (action, stage, extra) => (await sidecar.request<{ incidentReport?: string | null }>('viewers/breakage', { storagePath, action, stage, ...(extra?.detail ? { detail: extra.detail } : {}), ...(extra?.decisionId ? { decisionId: extra.decisionId } : {}) })).incidentReport ?? undefined;
}

export interface PrServices {
  actions: PrActions;
  source: PrSource;
  approvals: ViewerApprovals;
  targets: () => RepoTarget[];
  /** A credential or host changed. Forgets the identity and the conditional-read memory of the old account. */
  reset: () => void;
}

export function buildPrServices(deps: ViewerServicesDeps): PrServices {
  const approvals = deps.approvals ?? createViewerApprovals({ confirm: deps.confirm, ...(deps.autoConfirmTicket ? { autoConfirmTicket: deps.autoConfirmTicket } : {}), trace: deps.trace });
  // One conditional reader per host: a Refresh sends the ETags it already holds, so GitHub answers 304 (free) for what did not change.
  const ghw = new Gh({ runner: deps.gh, cwd: deps.cwd, ...(deps.report ? { report: deps.report } : {}) });
  const apis = new Map<string, GhApiPort>();
  const apiFor = (host: string): GhApiPort => {
    let api = apis.get(host);
    if (!api) apis.set(host, (api = conditionalApi(deps.github ? deps.github.rest(host) : ghw.api(host))));
    return api;
  };
  // Without J.O.B.S's own client the listing still costs ONE `gh api graphql` call per repo (not ~5 REST calls per PR); an old server without GraphQL falls back to REST.
  const source = new PrSource({ apiFor, trace: deps.trace, github: deps.github ?? ghw.graphql(), ...(deps.listingConcurrency ? { concurrency: deps.listingConcurrency } : {}) });
  const targets = (): RepoTarget[] => repoTargets(deps.repoNames(), deps.defaultHost?.(), deps.hostOf);
  const actions = new PrActions({
    source,
    targets,
    drafter: engineReviewDrafter({
      sidecar: deps.sidecar,
      storagePath: deps.storagePath,
      tickets: deps.tickets,
      diffs: new GhPrDiff(deps.gh, deps.cwd),
      poster: new GhReviewPoster(deps.gh, deps.cwd),
      ...(deps.budget ? { budget: deps.budget } : {}),
      ...(deps.maxContextChars ? { maxContextChars: deps.maxContextChars } : {}),
      ...(deps.checkout ? { checkout: deps.checkout } : {}),
      ...(deps.research ? { research: deps.research } : {}),
      ...(deps.integration ? { integration: deps.integration } : {}),
    }),
    ...(deps.recheck ? { recheck: deps.recheck(source) } : {}),
    approvals,
    seen: deps.seen,
    ...(deps.ignores ? { ignores: deps.ignores } : {}),
    ...(deps.feed ? { feed: deps.feed } : {}),
    trace: deps.trace,
    breakage: sidecarBreakage(deps.sidecar, deps.storagePath),
    ...(deps.onMilestones ? { onMilestones: deps.onMilestones } : {}),
    ...(deps.openUnifiedReview ? { unified: { search: (key) => ghw.searchAllHosts(key), open: deps.openUnifiedReview, ...(deps.backgroundReview ? { background: deps.backgroundReview } : {}) } } : {}),
    ...(deps.onPosted ? { onPosted: deps.onPosted } : {}),
  });
  const reset = (): void => {
    apis.clear();
    source.resetIdentity();
    deps.onReset?.();
  };
  return { actions, source, approvals, targets, reset };
}

export interface TicketServicesDeps {
  /** J.O.B.S's own Jira client: the transitions read and the approved writes. */
  jiraPort: JiraPort;
  /** `jobs.jira.acceptanceCriteriaField`, where a created ticket's acceptance criteria go. */
  acceptanceField?: () => string | undefined;
  board: BoardPort;
  /** `jobs.jira.projectKey`; empty falls back to the ticket's own project prefix. */
  projectKey: () => string | undefined;
  approvals: ViewerApprovals;
  /** `jobs.jira.transitions`. */
  transitions: () => Record<string, readonly string[]>;
  memory: TransitionMemory;
  chooseTransition: ConstructorParameters<typeof TicketActions>[0]['chooseTransition'];
  linkedPrs?: (key: string) => PrRow[];
  development?: (key: string) => DevelopmentInfo | undefined;
  refinement?: ConstructorParameters<typeof TicketActions>[0]['refinement'];
  sidecar: ViewerSidecar;
  storagePath: string;
  trace: (line: string) => void;
  onMilestones?: (key: string, action: ViewerAction, milestones: readonly Milestone[]) => void;
}

export interface TicketServices {
  actions: TicketActions;
  jira: PortViewerJira;
}

/** The Ticket Viewer's services: the board and card reads through the Jira client, the writes behind the approval port. */
export function buildTicketServices(deps: TicketServicesDeps): TicketServices {
  const jira = new PortViewerJira(deps.jiraPort, deps.acceptanceField);
  const actions = new TicketActions({
    board: {
      load: async (project) => {
        const key = deps.projectKey() || project;
        if (!key) throw new Error('Set jobs.jira.projectKey so the board knows which project to read.');
        const { tickets, me } = await deps.board.load(key, Date.now());
        return { tickets, ...(me ? { me } : {}) };
      },
      issue: (key) => deps.board.issue(key),
    },
    jira,
    approvals: deps.approvals,
    transitions: deps.transitions,
    memory: deps.memory,
    chooseTransition: deps.chooseTransition,
    ...(deps.linkedPrs ? { linkedPrs: deps.linkedPrs } : {}),
    ...(deps.development ? { development: deps.development } : {}),
    ...(deps.refinement ? { refinement: deps.refinement } : {}),
    trace: deps.trace,
    breakage: sidecarBreakage(deps.sidecar, deps.storagePath),
    ...(deps.onMilestones ? { onMilestones: deps.onMilestones } : {}),
  });
  return { actions, jira };
}

export interface PromotionServicesDeps {
  gh: CommandRunner;
  cwd: string | undefined;
  sidecar: ViewerSidecar;
  storagePath: string;
  /** The Jira reads the ticket match needs. */
  jiraReads: JiraReadPort;
  repos: RepoResolver;
  /** `jobs.jira.projectKey`. */
  projectKey: () => string | undefined;
  approvals: ViewerApprovals;
  jira: ViewerJira;
  branchPattern?: () => string | undefined;
  budget?: () => BudgetLimits;
  maxContextChars?: () => number | undefined;
  trace: (line: string) => void;
  onMilestones?: (key: string, action: ViewerAction, milestones: readonly Milestone[]) => void;
  /** D3: ad-hoc work was linked with a ticket (tells the master chat). */
  onLinked?: (key: string) => void;
  /** The PO hand-off is waiting for a pending decision ("waiting for: ..., answer it and this continues."). */
  onQueued?: (message: string) => void;
  /** Test seams for that wait. */
  handoffWait?: { sleep?: (ms: number) => Promise<void>; pollMs?: number; maxWaitMs?: number };
}

export interface PromotionServices {
  promotion: AdhocPromotion;
  handoff: PoHandoff;
}

/** The ad-hoc promotion over the host's ports: git and gh reads, the Jira search, the existing re-key, and the PO hand-off. */
export function buildPromotionServices(deps: PromotionServicesDeps): PromotionServices {
  const breakage = sidecarBreakage(deps.sidecar, deps.storagePath);
  const prs = new GhPullRequests(deps.gh, deps.cwd);
  const handoff = new PoHandoff({ sidecar: deps.sidecar, storagePath: deps.storagePath, approvals: deps.approvals, jira: deps.jira, trace: deps.trace, breakage, ...(deps.onQueued ? { onQueued: deps.onQueued } : {}), ...(deps.handoffWait ?? {}) });
  const promotion = new AdhocPromotion({
    work: new GitWork(deps.gh, deps.cwd, new GitWorkspace(deps.gh, deps.cwd), deps.repos),
    finder: new JiraTicketFinder(deps.jiraReads),
    projectKey: deps.projectKey,
    approvals: deps.approvals,
    ask: sidecarModelAsk(deps.sidecar, { storagePath: deps.storagePath, ...(deps.budget ? { budget: deps.budget } : {}), ...(deps.maxContextChars ? { maxContextChars: deps.maxContextChars } : {}) }),
    handoff,
    rekey: new SidecarRekey({ sidecar: deps.sidecar, storagePath: deps.storagePath, runner: deps.gh, cwd: deps.cwd, prs, ...(deps.branchPattern ? { branchPattern: deps.branchPattern } : {}) }),
    trace: deps.trace,
    breakage,
    ...(deps.onMilestones ? { onMilestones: deps.onMilestones } : {}),
    ...(deps.onLinked ? { onLinked: deps.onLinked } : {}),
  });
  return { promotion, handoff };
}
