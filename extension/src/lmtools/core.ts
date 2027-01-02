// E1 (the design notes Stage E): J.O.B.S stages as language-model tools for
// Copilot agent mode. This file is free of `vscode`; register.ts is the only
// file that touches it. Every tool is read-only or draft-only and is a thin
// call to an existing sidecar method or engine. Every call goes through
// `invokeGuarded`: kill switch, degraded mode, then the mode lock, then the
// tool. The sidecar stays the authority (it re-checks mode and kill switch,
// and enforces the budget guard, context cap and trace on every model call).
//
// There is no write path in this file: no poster, no Jira/Confluence caller,
// no git or gh command. guard.test.ts fails if one appears. a tool with
// LIVE consequences (an AWS change, an ITSM write) declares `live`, and
// `invokeGuarded` puts the live check (liveGate.ts: the Planner in
// development) in front of it.

import { forTicket } from '../projects/projects.js';
import type { BudgetLimits } from '../budget/ports.js';
import { budgetParams } from '../live/budgetParams.js';
import { contextParams } from '../live/contextParams.js';
import { listItemDetail, planMarkdown } from '../plan/format.js';
import type { PlanListItem, PlanPayload } from '../plan/ports.js';
import type { InboxSnapshot } from '../inbox/types.js';
import type { ArchiveAnswer } from '../research/ports.js';
import type { ReviewResult } from '../review/engine.js';
import type { PoState } from '../po/types.js';
import { renderExchanges, type SessionLog } from './session.js';
import type { ItsmToolPorts } from './itsmTools.js';
import type { ConfluenceToolPort, JiraToolPort } from './atlassianTools.js';
import type { AwsToolPort } from './awsTools.js';
import { bodyHash, personSaidYes, personYes } from './personYes.js';
import { liveGateRun, type LiveAction, type LiveApprovals } from './liveGate.js';
import type { LiveCheckInput, LiveCheckResult } from '../devagent/liveCheck.js';
import { describeModelsStatus, modelsStatus } from '../models/status.js';
import { describeNotifyStatus, notifyStatus } from '../notify/status.js';
import { gateRegistry } from '../devagent/pipeline/gateHub.js';
import type { ThreadReply } from '../github/resolveThreads.js';
import { describeAnswer, LIVE_APPROVAL_MINUTES, parseAnswerInput, recentAnswersSection, STEP_LABEL, type GateAnswer, type GateRegistry, type PendingGate } from '../devagent/pipeline/gates.js';
import { GATE_PRIMARY, gateOptions, optionByLabel, PROCEED_UNVERIFIED, SEND_BACK } from '../devagent/pipeline/gateOptions.js';
import { ASK_OTHER, ASK_STOP, askAnswerText, optionOf, questionOf } from '../devagent/pipeline/question.js';
import { committedOnly } from '../research/uncommitted.js';
import { REWIND_STEPS, rewindStepOf, type RewindStep } from '../cockpit/rewind.js';
import { planInstructionsRefusal } from '../devagent/pipeline/plan.js';
import { gitUncommitted } from '../live/gitUncommitted.js';
import { getScaffoldPort, type ScaffoldToolPort } from '../roster/scaffold.js';
import { cleanAgentName } from '../roster/agentName.js';
import { CHECK_AGENT_DEF, checkAgentRun, type CheckDeps } from '../agentChecks/tool.js';
import { techRefinementOf, type TechRefinement } from '../backlog/techRefine.js';
import { recentRunEnd, runJournal } from '../devagent/pipeline/runJournal.js';
import { recordPersonDecision } from '../devagent/pipeline/personDecisions.js';
import { stopRun } from '../devagent/pipeline/runStop.js';

export type ToolMode = 'dev' | 'po' | 'any';

export interface LmSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export interface LmDegradedGate {
  refusalFor(needs: ('sidecar' | 'mcp')[]): string | undefined;
}

export interface LmToolDeps {
  sidecar: LmSidecar;
  degraded: () => LmDegradedGate | undefined;
  storagePath: string;
  workspaceRoot: () => string | undefined;
  /** `jobs.budget.*` (D5), read per call and sent so the sidecar's budget guard enforces it. */
  budget?: () => BudgetLimits;
  /** `jobs.context.maxChars` (D7), read per call and sent as `maxContextChars`. */
  maxContextChars?: () => number | undefined;
  /** The existing C2 engine, built without a poster. */
  reviewDraft: (target: { repo: string; number: number; key: string }) => Promise<ReviewResult>;
  /**
   * The ticket's ONE in-depth review (review/deepReview.ts), the same one the cockpit's Review runs in the background: run,
   * followed or (`rerun`) run again; its state as text. Undefined: not wired in this window (the draft above answers).
   */
  deepReview?: (target: { repo: string; number: number; key: string; rerun?: boolean }) => Promise<string | undefined>;
  // (wired draft-only: the sidecar raises no decision for it)
  /** The existing C1 engine's fetch. */
  inboxRefresh: () => Promise<InboxSnapshot>;
  /** E2: the developer agent (working-tree edits only). Absent in hosts that do not wire it. */
  devAgent?: (input: { ticketKey?: string; task?: string; files?: string[] }) => Promise<string>;
  /** F3: the @jobs exchanges of this window, for `jobs_sessionContext`. Absent: the tool says there are none. */
  session?: SessionLog;
  /** The master session's survival template, filled (summary, tickets, pending, handoffs, mode, budget, preferences, decisions, links). */
  masterState?: () => Promise<string | undefined>;
  /** The handoff of a dedicated chat, for `jobs_handoffContext`: its brief, report, transcript tail, the ticket's acceptance criteria and a diff summary, as text. Absent: the tool says so. */
  handoffContext?: (id: string | undefined) => Promise<string>;
  /** `jobs_handoffNote`: record a decision of a dedicated chat as ONE short entry in the master. */
  handoffNote?: (id: string | undefined, note: string) => Promise<string>;
  /** The pending gates, for `jobs_answerGate`. Absent: the window's own registry (gateHub.ts). */
  gates?: GateRegistry;
  /** The agent of a dispatched chat claims its job. `first` is true for the call that starts it; `dispatched` is false when nobody dispatched it. Absent: every call is the first. */
  claim?: (kind: 'review' | 'refine' | 'start', key: string) => { first: boolean; dispatched: boolean };
  /** Starts the dev pipeline for a ticket in the background and returns AT ONCE (a tool that waited would hold the chat, and the person's answer to a gate would queue behind it). */
  startPipeline?: (ticketKey: string, workFolder?: string) => Promise<string>;
  /** the run of this ticket is live in this window. */
  pipelineLive?: (ticketKey: string) => boolean;
  /** A re-plan or a step back asked in the chat, through the pipeline (devagent/pipeline/redirect.ts `rewindRun`); follows the run like `startPipeline`. */
  rewindPipeline?: (input: { ticketKey: string; to: RewindStep; instructions?: string; repos?: string[]; discard?: boolean; workFolder?: string }) => Promise<string>;
  /** Work done outside the pipeline, adopted (redirect.ts `syncRun`); follows the resumed run like `startPipeline`. */
  syncPipeline?: (input: { ticketKey: string; repo?: string; repos?: string[]; worktree?: string; workFolder?: string }) => Promise<string>;
  /** waits until the run of this ticket asks the person, ends, or a cap passes; returns the step report for the chat. */
  followPipeline?: (ticketKey: string) => Promise<string>;
  /** Runs the PO refinement of a ticket. */
  refineTicket?: (ticketKey: string) => Promise<string>;
  /** Offers a review text the person settled on in the chat for posting on one pull request; the usual approval decides. */
  postReview?: (repo: string, number: number, body: string, verdict: 'approve' | 'request-changes', opts?: { present: boolean; recorded: boolean }) => Promise<string>;
  /** A review post would go out with no question (autonomous mode): the chat's card is skipped too. */
  postReviewAutomatic?: () => boolean;
  /** Caveat 9: an ad-hoc chat waits on the person (Needs you) or works again (Running). `chatId` is the calling chat's ledger id, set by the host. */
  adhocStatus?: (chatId: string | undefined, state: 'needs-you' | 'working', kind: 'decision' | 'validation', question: string, hint?: string) => Promise<string>;
  /** ONE ticket made from a Dev chat's ad-hoc work (the tool's card is the approval); the ad-hoc row then becomes that ticket. */
  adhocCreateTicket?: (chatId: string | undefined, hint: string | undefined, ticket: AdhocTicketInput) => Promise<string>;
  /** Caveat 4: the review agent's verdict on each acceptance criterion, for the cockpit's checklist. Writes only J.O.B.S's own store. */
  markCriteria?: (ticketKey: string, verdicts: { acc: string; state: 'met' | 'not' | 'partial'; note?: string }[]) => Promise<string>;
  /** Records a criterion verified outside the checker, with its evidence (devagent/pipeline/proofRecord.ts). */
  proveCriterion?: (input: { ticketKey: string; criterion: string; by: 'ai' | 'person'; kind: 'run' | 'ci' | 'file' | 'link' | 'note'; ref: string; what: string }) => Promise<string>;
  /** The documents of the files about to be committed in a checkout, written where the repository keeps them (`jobs_updateDocs`). */
  updateDocs?: (path: string) => Promise<string>;
  /** The full documentation's status and settings of a repository (`jobs_docsConfig`); it never starts the run. */
  docsConfig?: (input: Record<string, unknown>) => Promise<string>;
  /** Dev mode's Refine records the developers' technical refinement (`jobs_techRefinement`): one Jira comment after the person's yes. */
  /** Records the technical refinement as the run's Draft and asks the person whether to post it (Approve); `present`: the person has the chat open. */
  techRefinement?: (t: TechRefinement, where?: { present: boolean; chatTitle?: string }) => Promise<string>;
  /** B7a: a chat job's worktree guarded (the plain git push disabled there), or its work checked and pushed by J.O.B.S after the person's yes (`jobs_pushChatJob`). Absent: not available in this window. */
  pushChatJob?: (input: { worktree: string; action: 'guard' | 'send' | 'plan' | 'addressed' | 'check'; key?: string; decision?: string; items?: unknown; item?: number; summary?: string }) => Promise<string>;
  /** B7b (18.3): resolves the review threads whose marked, agreeing reply is their last comment (`jobs_resolveThreads`). Absent: not available in this window. */
  resolveThreads?: (input: { repo: string; number: number; replies: ThreadReply[] }) => Promise<string>;
  /** M5a: the Scaffold Agent chat's three pieces (roster/scaffold.ts). Absent: the window's own (set by roster/register.ts). */
  scaffold?: () => ScaffoldToolPort | undefined;
  /** M5b: the agent checks' ports (agentChecks/runnerVscode.ts `buildCheckDeps`), for `jobs_checkAgent`. Absent or undefined: the tool says the checks are not available in this window. */
  agentChecks?: () => CheckDeps | undefined;
  /** B2b: the cockpit's ITSM host, for the ITSM tools (itsmTools.ts). Absent or undefined: ServiceNow is not connected in this window. */
  itsm?: () => ItsmToolPorts | undefined;
  /** The read side of J.O.B.S's own Confluence client, for jobs_confluenceSearch / jobs_confluenceRead (atlassianTools.ts). Absent: not set up here. */
  confluence?: () => ConfluenceToolPort | undefined;
  /** The read side of J.O.B.S's own Jira client, for jobs_jiraRead. Absent: not set up here. */
  jira?: () => JiraToolPort | undefined;
  /** The person's AWS CLI, for jobs_awsWhoAmI / jobs_awsRun / jobs_awsLogs (awsTools.ts). Absent or undefined: AWS is off in this window. */
  aws?: () => AwsToolPort | undefined;
  /** B2: `jobs.aws.allowedWrites` (an environment name mapped to the AWS operations that may run there), read per call. Absent: empty, so every AWS change goes to the person. */
  awsAllowedWrites?: () => unknown;
  /** The live check of an action with live consequences (devagent/liveCheck.ts: the Planner in development). Absent: every live action asks the person. */
  liveCheck?: (input: LiveCheckInput) => Promise<LiveCheckResult>;
  /** The person's answers to live-action gates (liveGate.ts). Absent: the ones of `gates` (or the window's registry). */
  liveApprovals?: LiveApprovals;
  /** A live-action gate was raised: notify the person once (Needs you). */
  liveNeedsYou?: (key: string, text: string) => void;
  /** A handoff's role and ticket, by id (the ticket of a live action). */
  handoffInfo?: (id: string) => { role: string; ticket: string } | undefined;
  /** Notes one line on the ticket's Dev handoff (the named one, or the ticket's own). Best effort. */
  devNote?: (key: string, handoff: string | undefined, line: string) => Promise<void>;
  /** The Jira ticket linked to an ITSM record (itsm/links.ts), the contract of an ITSM write. */
  itsmJiraOf?: (number: string) => string | undefined;
  /** The folders a live action may read or write local files in: the open workspace folders and the ticket's worktrees. */
  liveRoots?: (key: string | undefined) => string[];
  /** One line per invocation, for the trace. */
  trace: (line: string) => void;
  /** An agent's own question to the person (jobsAsk): raised, or followed again by its gateId. */
  ask?: (req: AskRequest) => Promise<string>;
  /** Dev mode's Refine: the technical refinement pipeline of the ticket starts (or goes on); returns what the agent does at each stage. */
  techRefineStart?: (key: string, where: { present: boolean; chatTitle?: string }) => Promise<string>;
}

/** What jobsAsk hands the host. `present`: the person has the calling chat open (the call came from their window). */
export interface AskRequest {
  spec?: { context: string; question: string; options: { id: string; label: string; does: string; recommended?: boolean }[]; select: 'one' | 'many'; kind: 'decision' | 'validation' };
  gateId?: string;
  present: boolean;
  /** The calling chat: its J.O.B.S id (ad-hoc work) and its title, when the host could tell. */
  chatId?: string;
  chatTitle?: string;
  ticketKey?: string;
}

export interface LmToolDef {
  /** Matches `contributes.languageModelTools[].name`. */
  name: string;
  mode: ToolMode;
  /** True when the tool costs a model call: `prepareInvocation` then asks first. */
  costsModelCall: boolean;
  /** The longest answer, in characters (default `MAX_RESULT_CHARS`). */
  maxChars?: number;
  confirmation?: (input: Record<string, unknown>) => { title: string; message: string };
  /** S0: with a `confirmation`, false means this call needs no card (a PO action that only asks for a yes for some parameters). Absent: always shown. */
  needsConfirmation?: (input: Record<string, unknown>) => boolean;
  /** what the chat shows while the tool runs (default `J.O.B.S: <name>`). */
  invocation?: (input: Record<string, unknown>) => string;
  /** True when this call needs no card in this window's state (deps-aware; autonomous mode answers the question for the person). */
  skipConfirmation?: (deps: LmToolDeps) => boolean;
  /** True when the person's own click already dispatched this very call (the dispatch is the consent), so no confirmation card is shown. */
  /** A write that leaves the machine or changes what the person owns, whose only consent is the chat's confirmation card. A call with no
   * invocation token (a background chat) has no chat to show that card in: the host asks on the cockpit card instead (lmtools/outwardConsent.ts), never assuming one was shown.
   * `own-card`: the write asks on its own card (the PR approval) when the call is not from a chat the person has open. */
  outward?: 'ask' | 'own-card';
  preApproved?: (input: Record<string, unknown>, isPending: (kind: 'review' | 'refine' | 'start', key: string) => boolean) => boolean;
  /** An action with LIVE consequences (an AWS change, an ITSM write; never a code edit): the live check (the Planner, in
   * development) runs before `run` acts, and the person decides on a Needs you gate when it asks (liveGate.ts). Enforced by `invokeGuarded`. */
  live?: LiveAction;
  run(input: Record<string, unknown>, deps: LmToolDeps): Promise<string>;
}

export const MAX_RESULT_CHARS = 3000;

/** Short, plain text: control characters out, length capped. Never a raw payload. */
export function sanitize(text: string, max = MAX_RESULT_CHARS): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max)}\n[shortened to ${max} characters]`;
}

function str(input: Record<string, unknown>, key: string): string | undefined {
  const v = input[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function currentMode(sidecar: LmSidecar, storagePath: string): Promise<string> {
  try {
    return (await sidecar.request<{ mode: string }>('mode/get', {})).mode;
  } catch {
    await sidecar.request('mode/init', { storagePath });
    return (await sidecar.request<{ mode: string }>('mode/get', {})).mode;
  }
}

/**
 * The tools that only read, ask the person or write J.O.B.S's own record. They run while the kill switch is on; everything
 * that runs, writes outward or pushes stays refused.
 */
export const KILL_SWITCH_EXEMPT: ReadonlySet<string> = new Set([
  'jobs_ask',
  'jobs_handoffNote',
  'jobs_adhocStatus',
  'jobs_stopPipeline',
  'jobs_sessionContext',
  'jobs_handoffContext',
  'jobs_jiraRead',
  'jobs_confluenceRead',
  'jobs_confluenceSearch',
  'jobs_itsmRead',
  'jobs_docsSearch',
  'jobs_archiveSearch',
  'jobs_inbox',
  'jobs_awsWhoAmI',
  'jobs_configCatalog',
  'jobs_flowRead',
  'jobs_setupRead',
  'jobs_agentFacts',
]);

/** The guard in front of every tool. Returns the refusal text, or undefined when the tool may run. */
export async function refusalFor(def: Pick<LmToolDef, 'mode'> & { name?: string }, deps: Pick<LmToolDeps, 'sidecar' | 'degraded' | 'storagePath'>): Promise<string | undefined> {
  try {
    if (!(def.name && KILL_SWITCH_EXEMPT.has(def.name)) && (await deps.sidecar.request<{ stopped: boolean }>('control/status', {})).stopped) {
      return 'J.O.B.S is stopped (kill switch). Nothing was run. The person must resume it. (Questions with jobsAsk, handoff notes and reads still work while it is stopped.)';
    }
  } catch (err) {
    return `The J.O.B.S sidecar did not answer, so nothing was run: ${message(err)}`;
  }
  const degraded = deps.degraded()?.refusalFor(['sidecar']);
  if (degraded) return degraded;
  if (def.mode !== 'any') {
    let mode: string;
    try {
      mode = await currentMode(deps.sidecar, deps.storagePath);
    } catch (err) {
      return `Could not read the J.O.B.S mode, so nothing was run: ${message(err)}`;
    }
    if (mode !== def.mode) {
      const want = def.mode === 'po' ? 'PO' : 'Dev';
      const have = mode === 'po' ? 'PO' : 'Dev';
      return `J.O.B.S is in ${have} mode and this tool is ${want} only. Nothing was run. The person can switch mode with "J.O.B.S: Switch Mode".`;
    }
  }
  return undefined;
}

/** The ticket (or project) a tool's input names, for the instance its calls go to. */
export function ticketOfInput(input: Record<string, unknown>): string | undefined {
  for (const k of ['key', 'ticketKey', 'ticket', 'issueKey', 'project', 'projectKey']) {
    const v = input[k];
    if (typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_]{1,19}(-\d{1,9})?$/.test(v.trim())) return v.trim().toUpperCase();
  }
  return undefined;
}

/** Run one tool through the guard. Never throws; the answer is always short text. */
export async function invokeGuarded(def: LmToolDef, input: Record<string, unknown>, deps: LmToolDeps): Promise<string> {
  const refusal = await refusalFor(def, deps);
  if (refusal) {
    deps.trace(`[jobs-lmtools] ${def.name} refused`);
    return sanitize(refusal);
  }
  try {
    if (def.live) {
      const stop = await liveGateRun(def, input, deps);
      if (stop !== undefined) {
        deps.trace(`[jobs-lmtools] ${def.name} not done (live gate)`);
        return sanitize(stop);
      }
    }
    // A tool working on a ticket (or a project) reaches that ticket's Jira and Confluence instance for everything it does.
    const out = sanitize(await forTicket(ticketOfInput(input), () => def.run(input, deps)), def.maxChars ?? MAX_RESULT_CHARS);
    deps.trace(`[jobs-lmtools] ${def.name} ok`);
    return out;
  } catch (err) {
    deps.trace(`[jobs-lmtools] ${def.name} failed`);
    return sanitize(`${def.name} failed: ${message(err)}`);
  }
}

// --- the tools ---------------------------------------------------------------

const reviewDraft: LmToolDef = {
  name: 'jobs_reviewDraft',
  mode: 'dev',
  costsModelCall: true,
  maxChars: 12_000,
  async run(input, deps) {
    const repo = str(input, 'repo');
    const key = str(input, 'ticketKey');
    const number = Number(input.number);
    if (!repo || !key || !Number.isInteger(number) || number <= 0) return 'Needs repo ("owner/name"), number (the PR number) and ticketKey (e.g. PROJ-123).';
    deps.claim?.('review', key);
    const deep = await deps.deepReview?.({ repo, number, key, ...(input.rerun === true ? { rerun: true } : {}) });
    if (deep !== undefined) return deep;
    const r = await deps.reviewDraft({ repo, number, key });
    switch (r.kind) {
      case 'draft':
        return r.body;
      case 'awaiting_approval':
        // Not reachable through the draft-only wiring; kept so a differently wired engine still answers.
        return `A draft review of ${repo}#${number} was created. Nothing was posted.`;
      case 'refused':
        return `Refused: ${r.reason}`;
      case 'nothing_drafted':
        return `No draft: ${r.message}`;
      default:
        return `The review failed: ${r.message}`;
    }
  },
};

const planTicket: LmToolDef = {
  name: 'jobs_planTicket',
  mode: 'dev',
  costsModelCall: false,
  async run(input, deps) {
    const ticketId = str(input, 'ticketKey');
    const { sidecar, storagePath } = deps;
    if (!ticketId) {
      const { plans } = await sidecar.request<{ plans: PlanListItem[] }>('plan/list', { storagePath });
      if (plans.length === 0) return 'No plans yet. A plan is created when a ticket is run.';
      return ['Stored plans:', ...plans.map((p) => `- ${p.ticketId}: ${listItemDetail(p)}`)].join('\n');
    }
    const { plan } = await sidecar.request<{ plan: PlanPayload }>('plan/get', { storagePath, ticketId });
    return planMarkdown(ticketId, plan);
  },
};

const secretScan: LmToolDef = {
  name: 'jobs_secretScan',
  mode: 'dev',
  costsModelCall: false,
  async run(input, deps) {
    const diff = typeof input.diff === 'string' ? input.diff : undefined;
    if (!diff) return 'Needs a diff (text) to scan.';
    const a = await deps.sidecar.request<{ found: boolean; count: number; labels: string[] }>('review/scanSecrets', { diff });
    return a.found
      ? `${a.count} probable secret(s) found (${a.labels.join(', ')}). The matched text is not shown. Do not send this diff to a model or post it.`
      : 'No probable secrets found in the diff.';
  },
};

const docsSearch: LmToolDef = {
  name: 'jobs_docsSearch',
  mode: 'any',
  costsModelCall: false,
  async run(input, deps) {
    const query = str(input, 'query');
    const workspaceRoot = deps.workspaceRoot();
    if (!query) return 'Needs a query.';
    if (!workspaceRoot) return 'No workspace folder is open, so there are no docs to search.';
    const { hits } = await deps.sidecar.request<{ hits: { file: string; heading: string; anchor: string; snippet: string }[] }>('docs/search', {
      storagePath: deps.storagePath,
      workspaceRoot,
      query,
      limit: 5,
    });
    // A doc with uncommitted changes is not a fact (a run's own edit could be quoted back to it).
    const { kept, dropped } = await committedOnly(hits, workspaceRoot, gitUncommitted);
    if (kept.length === 0) return dropped.length ? `No committed docs match "${query}" (${dropped.length} with uncommitted changes left out).` : `No docs match "${query}".`;
    return kept.map((h) => `- ${h.file}#${h.anchor} (${h.heading}): ${h.snippet.replace(/\s+/g, ' ').slice(0, 240)}`).join('\n');
  },
};

const storyCheck: LmToolDef = {
  name: 'jobs_storyCheck',
  mode: 'po',
  costsModelCall: true,
  async run(input, deps) {
    const storyText = str(input, 'storyText');
    if (!storyText) return 'Needs storyText.';
    const state = await deps.sidecar.request<PoState>('po/refineStart', {
      storagePath: deps.storagePath,
      storyText,
      workspaceRoot: deps.workspaceRoot(),
      ...budgetParams(deps.budget),
      ...contextParams(deps.maxContextChars),
    });
    if (state.status === 'refused') return `Refused: ${state.reason}`;
    // The check is a look, not a session: drop the open refinement so nothing is left waiting.
    await deps.sidecar.request('po/refineDiscard', { storagePath: deps.storagePath, sessionId: state.sessionId }).catch(() => undefined);
    if (state.status === 'complete') return `The story has no open questions (${state.progress.total} checked).`;
    const q = state.question;
    const opts = q.options.map((o) => `  - ${o.label}${o.recommended ? ' (recommended)' : ''}`).join('\n');
    return `${state.progress.total} open question(s) on the story. First: ${q.prompt}\n${q.context}\n${opts}\nRefine it with "J.O.B.S: Refine story" to answer them.`;
  },
};

const inbox: LmToolDef = {
  name: 'jobs_inbox',
  mode: 'any',
  costsModelCall: false,
  async run(_input, deps) {
    const s = await deps.inboxRefresh();
    if (s.refused) return `Inbox not fetched: ${s.refused}`;
    const errors = Object.entries(s.errors).map(([k, v]) => `${k}: ${v}`);
    const r = s.result;
    if (!r) return `Inbox unavailable. ${errors.join('; ')}`.trim();
    // words a person reads too: the list a flow shows every morning is this text
    const many = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
    const lines = [`${many(r.counts.tickets, 'ticket')} and ${many(r.counts.prs_in, 'pull request')}.`];
    if (r.prsHidden) lines.push(r.prsHidden);
    for (const g of r.groups.slice(0, 15)) {
      const t = g.tickets[0];
      const what = [
        t ? `${t.summary}${t.status ? ` (${t.status})` : ''}` : '',
        ...g.prs.map((p) => `${p.repo}#${p.number} ${p.title}`),
      ].filter(Boolean).join('; ');
      lines.push(`- ${g.key ?? 'No ticket'}${g.flag ? ` [${g.flag}]` : ''}: ${what}`);
    }
    if (r.groups.length > 15) lines.push(`And ${r.groups.length - 15} more.`);
    if (errors.length) lines.push(`Could not fetch: ${errors.join('; ')}`);
    return lines.join('\n');
  },
};

const archiveSearch: LmToolDef = {
  name: 'jobs_archiveSearch',
  mode: 'any',
  costsModelCall: false,
  async run(input, deps) {
    const query = str(input, 'query');
    if (!query) return 'Needs a query.';
    const a = await deps.sidecar.request<ArchiveAnswer>('research/archive', { storagePath: deps.storagePath, query });
    if (a.totalHits === 0) return `Nothing in the archive matches "${query}".`;
    const lines = [`${a.totalHits} match(es) in ${a.searched} archived item(s).`];
    for (const h of a.hits.slice(0, 5)) lines.push(`- ${h.ticketId ?? h.source}: ${h.title} ${h.snippet.replace(/\s+/g, ' ').slice(0, 160)}`);
    return lines.join('\n');
  },
};

// E2: the local developer agent. It edits the working tree only (applied through the editor, so it
// is undoable) and never stages, commits or pushes. The engine asks the person once, in a modal,
// before it applies anything; this tool's own confirmation comes first.
export const devAgent: LmToolDef = {
  name: 'jobs_devAgent',
  mode: 'dev',
  costsModelCall: true,
  async run(input, deps) {
    if (!deps.devAgent) return 'The developer agent is not available in this host.';
    const files = Array.isArray(input.files) ? input.files.filter((f): f is string => typeof f === 'string') : undefined;
    return deps.devAgent({ ticketKey: str(input, 'ticketKey'), task: str(input, 'task'), files });
  },
};

// F3: the bridge between @jobs and plain Copilot chat / the J.O.B.S custom agents. Read-only: it
// reads the mode, the stored plan and the in-memory log of recent @jobs exchanges, and nothing else.
const SESSION_PLAN_CHARS = 1200;

export const sessionContext: LmToolDef = {
  name: 'jobs_sessionContext',
  mode: 'any',
  costsModelCall: false,
  async run(_input, deps) {
    const lines: string[] = ['J.O.B.S session context (read only).'];
    let mode: string | undefined;
    try {
      mode = (await deps.sidecar.request<{ mode: string }>('mode/get', {})).mode;
    } catch {
      // reported below
    }
    lines.push(mode ? `Mode: ${mode === 'po' ? 'PO' : 'Dev'}.` : 'Mode: unavailable.');
    lines.push(`Notifications: ${describeNotifyStatus(notifyStatus())}`); // Stage H1: the bell's unread count and the autonomous state
    lines.push(`Models by role (resolved against Copilot):\n${describeModelsStatus(modelsStatus()).map((l) => `- ${l}`).join('\n')}`); // Stage I
    const exchanges = deps.session?.recent() ?? [];
    let plans: PlanListItem[] = [];
    try {
      plans = (await deps.sidecar.request<{ plans: PlanListItem[] }>('plan/list', { storagePath: deps.storagePath })).plans;
    } catch {
      // no plans is a fine answer
    }
    const ticket = deps.session?.activeTicket() ?? plans[0]?.ticketId;
    lines.push(ticket ? `Active ticket: ${ticket}.` : 'Active ticket: none named yet.');
    if (ticket && plans.some((p) => p.ticketId === ticket)) {
      try {
        const { plan } = await deps.sidecar.request<{ plan: PlanPayload }>('plan/get', { storagePath: deps.storagePath, ticketId: ticket });
        const text = planMarkdown(ticket, plan);
        lines.push(`Plan:\n${text.length <= SESSION_PLAN_CHARS ? text : `${text.slice(0, SESSION_PLAN_CHARS)}\n[plan shortened]`}`);
      } catch {
        lines.push('Plan: could not be read.');
      }
    } else if (ticket) {
      lines.push('Plan: none stored yet; one is created when the ticket is run.');
    }
    const master = await deps.masterState?.().catch(() => undefined);
    if (master) lines.push(`@jobs chat state:\n${master}`);
    lines.push(`Recent @jobs exchanges (oldest first):\n${renderExchanges(exchanges)}`);
    return lines.join('\n');
  },
};

// The handoff of a dedicated chat reaches the J.O.B.S Review / Dev / PO agent through these two tools. A tool cannot tell which
// chat calls it, so the opener names the handoff id and the agent passes it back. Both touch only J.O.B.S's own store (never Jira, GitHub or git).
/** 24,000 (it was 9,000, which cut a 5-PR review partway through PR 3 and dropped the criteria); the extras fit what is left. */
export const HANDOFF_CONTEXT_CHARS = 24_000;

export const handoffContext: LmToolDef = {
  name: 'jobs_handoffContext',
  mode: 'any',
  costsModelCall: false,
  maxChars: HANDOFF_CONTEXT_CHARS,
  async run(input, deps) {
    if (!deps.handoffContext) return 'Handoffs are not available in this window.';
    return deps.handoffContext(str(input, 'handoff'));
  },
};

export const handoffNote: LmToolDef = {
  name: 'jobs_handoffNote',
  mode: 'any',
  costsModelCall: false,
  async run(input, deps) {
    const note = str(input, 'note');
    if (!note) return 'Needs a note: the decision, in one short sentence.';
    if (!deps.handoffNote) return 'Handoffs are not available in this window.';
    return deps.handoffNote(str(input, 'handoff'), note);
  },
};

// The person's answer to a pipeline question, given in the item's Dev chat ("push only the api repo"). The agent maps the words onto this
// tool; the tool ALWAYS asks first with the exact action in words, so the model interprets and the person decides. There is no auto-approve path:
// `prepareInvocation` returns a confirmation for every call. It resolves a gate in the registry (a push, a commit, a pull request, a docs commit
// that is waiting); it runs no git, no gh and no write itself. A stale or already answered gate is refused.
/** the pipeline tools return the run's next question IN FULL (the whole plan, up to the 30 000 the plan question
 * carries); the 3 000 default cut the plan and the chat agent had to look for it on disk. */
export const PIPELINE_RESULT_CHARS = 36_000;

export const answerGate: LmToolDef = {
  name: 'jobs_answerGate',
  // Any mode: a PO chat answers its own questions (jobsAsk) with it too
  mode: 'any',
  costsModelCall: false,
  maxChars: PIPELINE_RESULT_CHARS,
  confirmation: (i) => describeAnswer(gateRegistry(), i),
  needsConfirmation: (i) => {
    const g = gateRegistry().pending().find((x) => x.gateId === i.gateId && x.runId === i.runId);
    if (g?.step !== 'live') return false;
    const action = typeof i.choice === 'string' ? optionByLabel(g, i.choice)?.action : i.action;
    return action === 'approve' || action === undefined;
  },
  invocation: (i) => `J.O.B.S: answering (${typeof i.choice === 'string' ? i.choice : typeof i.action === 'string' ? i.action : 'answer'}) and carrying the run on to its next step`,
  async run(input, deps) {
    const registry = deps.gates ?? gateRegistry();
    const runId = str(input, 'runId');
    const gateId = str(input, 'gateId');
    if (!runId || !gateId) return 'Needs runId and gateId: copy them from the pendingGate section of jobsHandoffContext.';
    // The option the person picked, by its label, decides the action (it beats an `action` that says otherwise)
    const choice = str(input, 'choice');
    const gate = registry.pending().find((g) => g.gateId === gateId && g.runId === runId);
    const present = input[PRESENT_INPUT] === true;
    // In PO mode this tool answers only PO-mode questions: the agent's own question (jobsAsk) of THIS chat. A Dev pipeline gate (plan, push,
    // pull request...) needs Dev mode or its card in the cockpit; the model of another chat never answers it.
    if (gate && (await currentMode(deps.sidecar, deps.storagePath).catch(() => 'dev')) === 'po') {
      const chatId = input[CHAT_ID_INPUT];
      const chatTitle = input[CHAT_TITLE_INPUT];
      const own = gate.step === 'ask' && ((typeof chatTitle === 'string' && !!chatTitle && gate.ask?.chat === chatTitle) || (typeof chatId === 'string' && !!chatId && gate.ask?.recordId === chatId));
      if (!own) return `Not answered: in PO mode this tool answers only the questions this chat asked itself (jobsAsk). ${gate.step === 'ask' ? 'This question was asked by another chat' : 'This is a Dev pipeline question'}: the person answers it on its card in the cockpit${gate.step === 'ask' ? '' : ', or in the Dev chat'}. Nothing was changed.`;
    }
    // An agent's own question (jobsAsk): the option(s) the person picked, by label or id; their own words are a revise
    if (gate?.step === 'ask') {
      const q = questionOf(gate);
      const picks = [...(Array.isArray(input.options) ? input.options.filter((x): x is string => typeof x === 'string') : []), ...(choice ? [choice] : [])];
      const ids = picks.map((p) => optionOf(q, p)?.id);
      if (ids.some((x) => !x)) return `Not answered: ${picks.filter((_, n) => !ids[n]).map((p) => `"${p}"`).join(', ')} is not an option of this question. Its options: ${q.options.map((o) => `"${o.label}" (${o.id})`).join(', ')}.`;
      // Stop, and the person's own words, end every agent question
      if (ids.includes(ASK_STOP)) input = { ...input, action: 'decline' };
      else if (ids.includes(ASK_OTHER)) {
        if (!str(input, 'instructions')) return 'Not answered: that option needs the person\'s own words (instructions): pass what they wrote.';
        input = { ...input, action: 'revise' };
      } else if (ids.length) input = { ...input, action: 'choose', options: ids };
      else if (str(input, 'instructions') && str(input, 'action') !== 'decline') input = { ...input, action: 'revise' };
    } else if (choice && !gate && !str(input, 'action')) {
      return `Not answered: no pending question has runId ${runId} and gateId ${gateId} (it was answered, closed or replaced). Read jobsHandoffContext again and answer its pendingGate with the ids it lists; \`choice\` alone is enough.`;
    } else if (choice && gate) {
      const o = optionByLabel(gate, choice) ?? cardOption(gate, choice);
      if (!o) return `Not answered: "${choice}" is not an option of this question. Its options: ${[...new Set([...gateOptions(gate.step, gate.repos.length, gate.title).map((x) => x.label), ...questionOf(gate).options.map((x) => x.label)])].map((x) => `"${x}"`).join(', ')}.`;
      if ('answer' in o) input = { ...input, ...o.answer };
      if (o.action === 'rewind') return 'Not answered: "Back to Planning" is jobsRewindPipeline to planning with the person\'s words, not an answer to this question.';
      // Test manually is no answer: the person tests in a terminal on the worktree, then answers with what they found
      if (o.action === 'manual') return `Not answered: the person tests it by hand. Open a terminal in the run's worktree${gate.repos.length ? ` (${gate.repos.map((r) => r.repo).join(', ')})` : ''}, tell them what to check (the criteria not proven, and the steps on the question), and wait: they answer with "${GATE_PRIMARY.validation}", the criteria they validated, "${PROCEED_UNVERIFIED}" or "${SEND_BACK}" with what failed.`;
      if (o.words && !str(input, 'instructions')) return `Not answered: "${o.label}" needs the person's words (instructions): ask them what to change.`;
      if (o.action === 'approve-subset' && !Array.isArray(input.repos) && !Array.isArray(input.criteria)) return gate.checklist?.length ? `Not answered: "${o.label}" needs criteria: the ids of the criteria the person validated (for example ["ACC-1"]).` : `Not answered: "${o.label}" needs repos: the ones the person names.`;
      if (o.label === 'Verified externally') return 'Not answered: "Verified externally" is recorded with jobsProveCriterion for each failing criterion first (with its evidence); the check then runs again by itself.';
      if (!('answer' in o)) input = { ...input, action: o.action };
    }
    const parsed = parseAnswerInput(input);
    if (!parsed.ok) return `Not answered: ${parsed.message}`;
    // A question whose yes writes outward (the refinement's "Post it") is answered yes only by the person: on the cockpit card, a popup, or in a chat
    // they have open (the call carries its invocation token). A background chat may decline or send it back; its yes is refused in words and the question stays open.
    if (gate?.step === 'ask' && gate.ask?.purpose && !present && isOutwardYes(gate, parsed.answer)) {
      return `Not answered: only the person can say yes to this (it writes on the ticket). Nobody has this chat open, so J.O.B.S does not take a yes from it. The question stays open on ${gate.key}'s card in the cockpit: the person answers it there. You may decline it or send it back with the person's words.`;
    }
    // a background agent's via is NOT a person surface (gates.ts PERSON_SURFACES); a chat the person has open is
    const out = !present && gate?.ask?.purpose ? registry.answer(runId, gateId, parsed.answer, 'the agent (background chat)') : registry.answer(runId, gateId, parsed.answer, 'the chat');
    if (!out.ok) return `Not answered: ${out.message}`;
    const said = answeredText(out.gate, out.answer);
    // A live action is no pipeline step: nothing to follow; the agent calls its tool again. nor is an agent's own question.
    if (out.gate.step === 'live' || out.gate.step === 'ask') return said;
    // the answer carries the run on IN the chat: wait for its next question (or its end) and return it.
    if (deps.followPipeline) return `${said}\n\n${await deps.followPipeline(out.gate.key)}`;
    return said;
  },
};

/**
 * A pipeline question's option as its cockpit card labels it, when the step's own option list has no such label: the card's answer, ready to
 * pass on. Only options answered at once (`gate` / `pick`) qualify; the others keep their own flow.
 */
function cardOption(gate: PendingGate, label: string): { label: string; action: string; words?: boolean; answer: Record<string, unknown> } | undefined {
  const o = optionOf(questionOf(gate), label);
  if (!o) return undefined;
  if (o.answer.kind === 'gate') return { label: o.label, action: o.answer.answer.action, answer: { ...o.answer.answer } };
  if (o.answer.kind === 'pick') return { label: o.label, action: 'pick', answer: { action: 'pick', verdict: o.answer.verdict } };
  return undefined;
}

/** The answer is a yes to what J.O.B.S then writes outward (the refinement's "Post it"). */
function isOutwardYes(gate: PendingGate, a: GateAnswer): boolean {
  if (gate.ask?.purpose !== 'refine-post') return a.action !== 'decline' && a.action !== 'revise'; // a purpose J.O.B.S does not know: any pick is a yes
  return a.action === 'approve' || (a.action === 'choose' && a.options.includes('post'));
}

/** What the chat is told about its answer to a gate. */
function answeredText(gate: PendingGate, a: GateAnswer): string {
  const step = STEP_LABEL[gate.step];
  if (gate.step === 'ask') return askAnswerText(gate, a, 'the chat');
  if (gate.step === 'live') {
    if (a.action === 'approve') return `Approved: ${gate.title}. Call the same tool again with the SAME input now: it runs that exact action once, within ${LIVE_APPROVAL_MINUTES} minutes. A changed input is checked again.`;
    if (a.action === 'revise') return `Not approved: the person wants it changed: ${a.instructions}. Nothing runs. Change the action as they asked and call the tool again (it is checked again).`;
    return `Refused: ${gate.title}. Nothing runs; do not retry it as it is, and do not reach the same result another way.`;
  }
  switch (a.action) {
    case 'approve':
      return `Approved the ${step} for ${gate.repos.map((r) => r.repo).join(', ')}. J.O.B.S goes on.`;
    case 'decline':
      return `Declined the ${step}. Nothing more happens for it.`;
    case 'approve-subset':
      if (a.criteria?.length) return `Recorded ${a.criteria.join(', ')} as validated by the person. A criterion not named goes on marked not verified.`;
      return `Approved the ${step} for ${a.repos.join(', ')} only. The other repos are left as they are and reported as not taken further.`;
    case 'pick':
      return `Picked ${a.verdict} for the ${step}.`;
    case 'choose':
      return askAnswerText(gate, a, 'the chat');
    case 'recheck':
      return 'J.O.B.S runs the failing check again on the same change; criteria verified externally (jobsProveCriterion) count as met. Follow the run.';
    case 'revise':
      return gate.step === 'planning'
        ? `Sent back before the plan is approved: the planner writes a revised plan and J.O.B.S asks the plan question again (it will have a new gateId; read it with jobsHandoffContext).`
        : `Sent back before the ${step}: the work goes back to Development, the writer makes a fix round, the later steps (checks, docs) run again, and J.O.B.S asks the ${step} question again (it will have a new gateId; read it with jobsHandoffContext).`;
  }
}

// The job tools of a dispatched chat. The agent opens in `Dev - KEY` / `PO - KEY` / `Review - KEY` with the job as its first
// message and claims it by calling one of these. The pipeline tool FOLLOWS the run in the chat (devagent/pipeline/chatFollow.ts): it returns
// when the run needs the person (a gate), ends, or a cap passes. Text typed in a chat while a request runs is QUEUED until that request ends, so it
// never waits past a question: the person's answer goes in as soon as the question is shown.
const TICKET_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

/** An absolute folder (POSIX or Windows), else undefined. */
const absFolder = (f: string | undefined): string | undefined => (f && (f.startsWith('/') || /^[A-Za-z]:[\\/]/.test(f)) ? f : undefined);

/**
 * The pipeline tools take the calling chat's own folder from the
 * call itself (VS Code gives a tool the chat's working directory, a worktree the chat moved to); `workFolder` given by the chat wins. Pure.
 */
export const PIPELINE_TOOLS_WITH_FOLDER: ReadonlySet<string> = new Set(['jobs_startPipeline', 'jobs_rewindPipeline', 'jobs_syncPipeline']);
export function withChatFolder(tool: string, input: Record<string, unknown>, token: unknown): Record<string, unknown> {
  if (!PIPELINE_TOOLS_WITH_FOLDER.has(tool) || (typeof input.workFolder === 'string' && input.workFolder.trim())) return input;
  const wd = (token as { workingDirectory?: { scheme?: unknown; fsPath?: unknown } } | null | undefined)?.workingDirectory;
  const folder = wd && wd.scheme === 'file' && typeof wd.fsPath === 'string' ? absFolder(wd.fsPath) : undefined;
  return folder ? { ...input, workFolder: folder } : input;
}

/** B7b (13.5): the next call after an interrupted answer leads with the answers lately given for that ticket, each said to have taken effect. */
function withRecentAnswers(text: string, registry: GateRegistry, key: string): string {
  const section = recentAnswersSection(registry.recentAnswers(key), Date.now());
  return section ? `${section}\n\n${text}` : text;
}

/** A run that ended this recently is followed up, not started again, unless the call says `fresh`. */
const RECENT_END_MS = 2 * 60 * 60_000;

export const startPipeline: LmToolDef = {
  name: 'jobs_startPipeline',
  mode: 'dev',
  costsModelCall: true,
  maxChars: PIPELINE_RESULT_CHARS,
  preApproved: (i, pending) => typeof i.ticketKey === 'string' && pending('start', i.ticketKey.trim().toUpperCase()),
  invocation: (i) => `J.O.B.S: running the dev pipeline of ${typeof i.ticketKey === 'string' ? i.ticketKey : 'the ticket'} in this chat until it needs you (research, plan, development, checks...)`,
  async run(input, deps) {
    const key = str(input, 'ticketKey')?.toUpperCase();
    if (!key || !TICKET_KEY.test(key)) return 'Needs ticketKey (for example ABC-123).';
    if (!deps.startPipeline) return 'The dev pipeline cannot be started from this host.';
    const claim = deps.claim?.('start', key) ?? { first: true, dispatched: false };
    // a run that is live is FOLLOWED, never started again (a second click, a reopened chat, a repeated call): continuity.
    if (deps.pipelineLive?.(key) && deps.followPipeline) return withRecentAnswers(await deps.followPipeline(key), deps.gates ?? gateRegistry(), key);
    if (!claim.first && !deps.followPipeline) return `The dev pipeline for ${key} was already started: it is running in the background. Read its progress with jobsHandoffContext; do not start it again.`;
    // A run that
    // ended lately is reported, not restarted; a new run takes `fresh: true`, on the person's word
    const ended = input.fresh === true || (claim.first && claim.dispatched) ? undefined : recentRunEnd(runJournal(), key, Date.now(), RECENT_END_MS);
    if (ended) {
      return `The last dev pipeline run of ${key} ended at ${ended.at.slice(11, 16)} UTC (${ended.kind}${ended.text ? `: ${ended.text}` : ''}). Nothing was started. Its record: ${ended.path}. To carry that work on, use jobsSyncPipeline (adopt what is committed) or jobsRewindPipeline (redo a step). Start a new run (every step again) only when the person asks for one: call this tool again with fresh: true.`;
    }
    // The chat's own folder (a checkout or worktree of the ticket's repository); the run looks there when the window has no folder open
    return deps.startPipeline(key, absFolder(str(input, 'workFolder')));
  },
};

const STEP_NAMES: Record<RewindStep, string> = { research: 'Research', planning: 'Planning', development: 'Development', 'self-review': 'Self-Review', validation: 'Validation', tests: 'Tests', checks: 'Checks', docs: 'Documentation' };

/** Stops ONE ticket's pipeline run, its running commands included. */
export const stopPipeline: LmToolDef = {
  name: 'jobs_stopPipeline',
  mode: 'dev',
  costsModelCall: false,
  invocation: (i) => `J.O.B.S: stopping the dev pipeline run of ${typeof i.ticketKey === 'string' ? i.ticketKey : 'the ticket'} (only that run)`,
  async run(input, deps) {
    const key = str(input, 'ticketKey')?.toUpperCase();
    if (!key || !TICKET_KEY.test(key)) return 'Needs ticketKey (for example ABC-123).';
    if (deps.pipelineLive && !deps.pipelineLive(key)) return `No dev pipeline run of ${key} is working in this window, so nothing was stopped. To redo a step, call jobsRewindPipeline; to carry on work done by hand, jobsSyncPipeline.`;
    const why = str(input, 'reason') ? `Stopped from the chat: ${str(input, 'reason')!.slice(0, 200)}` : 'Stopped from the chat';
    const r = stopRun(key, why, deps.gates ?? gateRegistry());
    return `Stopping the run of ${key}: ${r.killed ? `${r.killed} running command(s) ended, ` : ''}${r.closed ? `${r.closed} open question(s) closed, ` : ''}and it asks and applies nothing more; it ends at its current step (a model call still running finishes first). The other runs and the kill switch are untouched. The edits stay in the run's worktree. Next: jobsRewindPipeline to redo a step, or jobsSyncPipeline after working by hand.`;
  },
};

export const rewindPipeline: LmToolDef = {
  name: 'jobs_rewindPipeline',
  mode: 'dev',
  costsModelCall: true,
  maxChars: PIPELINE_RESULT_CHARS,
  confirmation: (i) => {
    const key = typeof i.ticketKey === 'string' && i.ticketKey ? i.ticketKey.toUpperCase() : 'the ticket';
    const to = rewindStepOf(i.to) ?? 'planning';
    const repos = Array.isArray(i.repos) ? i.repos.filter((r): r is string => typeof r === 'string' && r.trim().length > 0) : [];
    const words = typeof i.instructions === 'string' ? i.instructions.trim() : '';
    const redo = to === 'research' || to === 'planning' ? 'the planner writes a new plan' : to === 'development' ? 'Development writes the change again' : words ? `your words are written into the kept change, Self-Review reads it, then the run goes on from ${STEP_NAMES[to]}` : `the run resumes at ${STEP_NAMES[to]} with the code kept`;
    return {
      title: `Send ${key} back to ${STEP_NAMES[to]}?`,
      message: [
        `J.O.B.S closes every question of ${key} still pending (as replaced), ends the run that asked it, and starts it again at ${STEP_NAMES[to]}: ${redo}${words ? ` with your words: "${words.slice(0, 400)}"` : ''}.`,
        repos.length ? `The run works in ${repos.join(', ')} from now on: its worktree and branch are made there; the old ones are removed only when they hold no work, otherwise kept.` : '',
        i.discard === true && (to === 'research' || to === 'planning' || to === 'development') ? "The uncommitted code and local commits in the run's worktrees are DISCARDED." : 'No code is discarded.',
      ].filter(Boolean).join('\n\n'),
    };
  },
  // The person asked for it in the chat; only discarding code asks again
  needsConfirmation: (i) => i.discard === true,
  invocation: (i) => `J.O.B.S: sending ${typeof i.ticketKey === 'string' ? i.ticketKey : 'the ticket'} back to ${rewindStepOf(i.to) ? STEP_NAMES[rewindStepOf(i.to)!] : 'a step'} through the pipeline`,
  async run(input, deps) {
    const key = str(input, 'ticketKey')?.toUpperCase();
    if (!key || !TICKET_KEY.test(key)) return 'Needs ticketKey (for example ABC-123).';
    const to = rewindStepOf(str(input, 'to') ?? 'planning');
    if (!to) return `Needs to: one of ${REWIND_STEPS.join(', ')}.`;
    if (!deps.rewindPipeline) return 'The dev pipeline cannot be sent back from this host.';
    const repos = Array.isArray(input.repos) ? input.repos.filter((r): r is string => typeof r === 'string' && r.trim().length > 0).map((r) => r.trim()) : [];
    const instructions = str(input, 'instructions');
    // Refused whole, so the planner never works from words cut short without anyone knowing
    const tooLong = planInstructionsRefusal(instructions);
    if (tooLong) return tooLong;
    const folder = absFolder(str(input, 'workFolder'));
    // The person's words that send the work back are a decision on the ticket
    if (instructions) recordPersonDecision(key, `Sent back to ${to}: ${instructions}`, 'rewind');
    return deps.rewindPipeline({ ticketKey: key, to, ...(instructions ? { instructions } : {}), ...(repos.length ? { repos } : {}), ...(input.discard === true ? { discard: true } : {}), ...(folder ? { workFolder: folder } : {}) });
  },
};

export const syncPipeline: LmToolDef = {
  name: 'jobs_syncPipeline',
  mode: 'dev',
  costsModelCall: true,
  maxChars: PIPELINE_RESULT_CHARS,
  confirmation: (i) => {
    const key = typeof i.ticketKey === 'string' && i.ticketKey ? i.ticketKey.toUpperCase() : 'the ticket';
    const named = [...(typeof i.repo === 'string' && i.repo.trim() ? [i.repo.trim()] : []), ...(Array.isArray(i.repos) ? i.repos.filter((r): r is string => typeof r === 'string' && r.trim().length > 0).map((r) => r.trim()) : [])];
    const where = [named.length ? `in ${named.join(', ')}` : '', typeof i.worktree === 'string' && i.worktree.trim() ? `at ${i.worktree.trim()}` : ''].filter(Boolean).join(' ');
    return {
      title: `Bring ${key}'s work back into the J.O.B.S pipeline?`,
      message: `J.O.B.S reads from git where ${key}'s work is${where ? ` (${where})` : ''}: the repository, worktree and branch, the uncommitted files, the local commits and whether they are pushed. With a change it shows it in the cockpit, closes every stale question of ${key} (as replaced), works in every repository and worktree that holds it from now on (one worktree per repository; the run's repositories that still hold a change stay), and resumes the run from the change: Self-Review, then Validation, Tests, Checks, Docs, Commit & Push and the pull request (Planning first when no plan was approved for it). The local commits are kept and pushed by Commit & Push. Nothing is discarded.`,
    };
  },
  // The person asked for it; nothing is discarded, so nothing is asked again
  needsConfirmation: () => false,
  invocation: (i) => `J.O.B.S: syncing ${typeof i.ticketKey === 'string' ? i.ticketKey : 'the ticket'} with the pipeline (where the work is, from git)`,
  async run(input, deps) {
    const key = str(input, 'ticketKey')?.toUpperCase();
    if (!key || !TICKET_KEY.test(key)) return 'Needs ticketKey (for example ABC-123).';
    if (!deps.syncPipeline) return 'The dev pipeline cannot be synced from this host.';
    const repo = str(input, 'repo');
    const worktree = str(input, 'worktree');
    const repos = Array.isArray(input.repos) ? input.repos.filter((r): r is string => typeof r === 'string' && r.trim().length > 0).map((r) => r.trim()) : [];
    const folder = absFolder(str(input, 'workFolder'));
    return deps.syncPipeline({ ticketKey: key, ...(repo ? { repo } : {}), ...(repos.length ? { repos } : {}), ...(worktree ? { worktree } : {}), ...(folder ? { workFolder: folder } : {}) });
  },
};

export const refineTicket: LmToolDef = {
  name: 'jobs_refineTicket',
  // One Refine, the mode decides the profile: the technical refinement in Dev mode, the business one in PO mode
  mode: 'any',
  costsModelCall: true,
  preApproved: (i, pending) => typeof i.ticketKey === 'string' && pending('refine', i.ticketKey.trim().toUpperCase()),
  async run(input, deps) {
    const key = str(input, 'ticketKey')?.toUpperCase();
    if (!key || !TICKET_KEY.test(key)) return 'Needs ticketKey (for example ABC-123).';
    const mode = await currentMode(deps.sidecar, deps.storagePath).catch(() => 'po');
    if (mode !== 'po') {
      if (!deps.techRefineStart) return 'The technical refinement cannot be started from this host.';
      const title = input[CHAT_TITLE_INPUT];
      return deps.techRefineStart(key, { present: input[PRESENT_INPUT] === true, ...(typeof title === 'string' && title ? { chatTitle: title } : {}) });
    }
    if (!deps.refineTicket) return 'The refinement cannot be started from this host.';
    const claim = deps.claim?.('refine', key) ?? { first: true, dispatched: false };
    if (!claim.first) return `The refinement of ${key} was already started. Read where it stands with jobsHandoffContext.`;
    return deps.refineTicket(key);
  },
};

// The person reads the one verdict in the review chat and decides, per pull request, what to post.
export { personSaidYes };

/** B-03: the person said yes, themselves, on a J.O.B.S question that showed this post. */
function recordedYes(i: Record<string, unknown>): boolean {
  const body = typeof i.body === 'string' ? i.body : '';
  const verdict = reviewVerdictOf(i.verdict);
  return !!verdict && personYes().has(body, verdict, Date.now());
}

export const postReview: LmToolDef = {
  name: 'jobs_postReview',
  mode: 'dev',
  costsModelCall: false,
  confirmation: (i) => {
    const verdict = reviewVerdictOf(i.verdict);
    const body = typeof i.body === 'string' ? i.body.trim() : '';
    return {
      title: `Post the review on ${String(i.repo ?? '')}#${String(i.number ?? '')}${verdict ? `: ${verdict === 'approve' ? 'Approve' : 'Request changes'}` : ''}`,
      message: `${verdict ? `Verdict: **${verdict === 'approve' ? 'Approve' : 'Request changes'}** (never a merge).` : 'No verdict given: nothing will be posted.'}\n\n${body.length > 4000 ? `${body.slice(0, 4000)}\n\n[...]` : body}`,
    };
  },
  skipConfirmation: (deps) => deps.postReviewAutomatic?.() === true,
  needsConfirmation: (i) => !recordedYes(i),
  // B-02: not asked here for a background call: the PR approval card (approveAndPost) asks, bound to the exact text and verdict
  outward: 'own-card',
  invocation: (i) => `J.O.B.S: posting the review on ${String(i.repo ?? '')}#${String(i.number ?? '')}`,
  async run(input, deps) {
    const repo = str(input, 'repo');
    const body = str(input, 'body');
    const number = Number(input.number);
    const verdict = reviewVerdictOf(input.verdict);
    if (!repo || !body || !Number.isInteger(number) || number <= 0) return 'Needs repo ("owner/name"), number (the PR number) and body (the review text the person settled on).';
    // Caveat 1: a review always concludes with a verdict: the chat's own, which the person may override in the approval.
    if (!verdict) return 'Needs verdict: "approve" or "request changes", your conclusion from the review.';
    if (!deps.postReview) return 'Posting a review is not available in this host.';
    // B-02: `present` = the call came from a chat the person has open, where the confirmation card was shown (or their recorded yes stood in for it).
    // A call with no token never assumes a card was shown: the pull request approval asks, on the Verdict card.
    return deps.postReview(repo, number, body, verdict, { present: input[PRESENT_INPUT] === true, recorded: recordedYes(input) });
  },
};

/** Caveat 1: `approve`, `request changes` (and close spellings); anything else is no verdict. */
export function reviewVerdictOf(v: unknown): 'approve' | 'request-changes' | undefined {
  const t = typeof v === 'string' ? v.trim().toLowerCase().replace(/[\s_-]+/g, ' ') : '';
  if (t === 'approve' || t === 'approved' || t === 'approval') return 'approve';
  if (t === 'request changes' || t === 'changes requested' || t === 'request change' || t === 'changes') return 'request-changes';
  return undefined;
}

/** Tools only the agent of a dispatched item chat may use (Stage M): the free-text `@jobs` chat is never offered them, nor allowed to call them. `jobs_writeAgent` is here too: the free-text chat is read-only; the Scaffold Agent chat (a plain Copilot chat) calls it through the LM tools. */
export const DISPATCH_ONLY_TOOLS: ReadonlySet<string> = new Set(['jobs_startPipeline', 'jobs_refineTicket', 'jobs_postReview', 'jobs_pushChatJob', 'jobs_resolveThreads', 'jobs_writeAgent']);

/** Caveat 4: `met`, `not met`, `partly`; `unclear` (and anything else) leaves the criterion unmarked. */
export function verdictState(v: unknown): 'met' | 'not' | 'partial' | undefined {
  const t = typeof v === 'string' ? v.trim().toLowerCase().replace(/[\s_-]+/g, ' ') : '';
  if (t === 'met' || t === 'yes' || t === 'pass' || t === 'passed') return 'met';
  if (t === 'not met' || t === 'no' || t === 'fail' || t === 'failed' || t === 'not') return 'not';
  if (t === 'partly' || t === 'partial' || t === 'partly met' || t === 'partially met') return 'partial';
  return undefined;
}

export const markCriteria: LmToolDef = {
  name: 'jobs_markCriteria',
  mode: 'any',
  costsModelCall: false,
  async run(input, deps) {
    const key = str(input, 'ticketKey');
    if (!key || !/^[A-Z][A-Z0-9_]*-\d+$/i.test(key)) return 'Needs ticketKey, the Jira key of the ticket the criteria belong to (for example ABC-123).';
    const list = Array.isArray(input.criteria) ? (input.criteria as unknown[]) : [];
    const verdicts = list.flatMap((c) => {
      const o = c && typeof c === 'object' ? (c as Record<string, unknown>) : {};
      const acc = typeof o.criterion === 'string' ? o.criterion : typeof o.criterion === 'number' ? String(o.criterion) : '';
      const state = verdictState(o.verdict);
      const note = typeof o.note === 'string' ? o.note.trim().slice(0, 300) : '';
      return acc.trim() && state ? [{ acc: acc.trim(), state, ...(note ? { note } : {}) }] : [];
    });
    if (!verdicts.length) return 'Needs criteria: a list of {criterion, verdict} with verdict met, not met or partly (unclear ones are left unmarked).';
    if (!deps.markCriteria) return 'The criteria checklist is not available in this window.';
    return deps.markCriteria(key.toUpperCase(), verdicts);
  },
};

/**
 * A criterion verified
 * outside the checker. `by: ai` takes only evidence J.O.B.S checks itself (a run record entry, a CI run); `by: person` is recorded only after the person
 * confirms it in J.O.B.S's own question. No model call; nothing is sent to Jira or GitHub.
 */
export const proveCriterion: LmToolDef = {
  name: 'jobs_proveCriterion',
  mode: 'dev',
  costsModelCall: false,
  invocation: (input) => `J.O.B.S: recording the proof of ${str(input, 'criterion') ?? 'a criterion'}`,
  async run(input, deps) {
    const key = str(input, 'ticketKey');
    if (!key || !/^[A-Z][A-Z0-9_]*-\d+$/i.test(key)) return 'Needs ticketKey, the Jira key (for example ABC-123).';
    const criterion = str(input, 'criterion');
    if (!criterion) return 'Needs criterion: ACC-n, its number or its text.';
    const by = str(input, 'by') === 'person' ? 'person' : 'ai';
    const kind = str(input, 'kind') ?? '';
    if (!['run', 'ci', 'file', 'link', 'note'].includes(kind)) return 'Needs kind: run (a run record entry), ci (a CI run address), and, for the person only, file, link or note.';
    if (!deps.proveCriterion) return 'Criteria proofs are not available in this window (the cockpit is not open yet).';
    return deps.proveCriterion({ ticketKey: key.toUpperCase(), criterion, by, kind: kind as 'run', ref: str(input, 'ref') ?? '', what: str(input, 'what') ?? '' });
  },
};

/** What `jobs_adhocCreateTicket` writes: the same parts as the cockpit's "Create new one" draft. */
export interface AdhocTicketInput {
  project?: string;
  title: string;
  story: string;
  why?: string;
  what: string[];
  criteria: string[];
  edgeCases: string[];
  /** Assign the ticket to the person (default yes). */
  assignToMe?: boolean;
  /** Put it in the board's active sprint and move it to In Progress (default yes): the work is already under way in this chat. */
  startNow?: boolean;
}

const strList = (input: Record<string, unknown>, k: string): string[] => (Array.isArray(input[k]) ? (input[k] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()).slice(0, 30) : []);

/** The ticket a call asks for, or why it cannot be one. */
export function adhocTicketOf(input: Record<string, unknown>): AdhocTicketInput | { error: string } {
  const title = str(input, 'title');
  const story = str(input, 'story');
  const criteria = strList(input, 'criteria');
  if (!title || title.length > 250) return { error: 'Needs title: the ticket summary, one line (at most 250 characters).' };
  if (!story) return { error: 'Needs story: what the work is and for whom, in the words of the person and the work done in this chat.' };
  if (!criteria.length) return { error: 'Needs criteria: at least one acceptance criterion the work can be checked against.' };
  const project = str(input, 'project')?.toUpperCase();
  if (project && !/^[A-Z][A-Z0-9_]{1,19}$/.test(project)) return { error: `'${project}' is not a Jira project key like ABC.` };
  const why = str(input, 'why');
  return { title, story, criteria, what: strList(input, 'what'), edgeCases: strList(input, 'edgeCases'), ...(project ? { project } : {}), ...(why ? { why } : {}), assignToMe: input.assignToMe !== false, startNow: input.startNow !== false };
}

/**
 * A Dev chat doing ad-hoc work creates its ONE ticket in Jira, the
 * cockpit's Promote > "Create new one" from the chat. The card shows exactly what is written; Allow is the approval (like choosing "Create new one").
 * The write goes through the same PO hand-off (PO mode for this one write, the one create path with the checklist and the team, then back to Dev), and
 * the chat's ad-hoc row becomes that ticket, so jobsStartPipeline can run it. One ticket per call; batches stay PO mode's.
 */
export const adhocCreateTicket: LmToolDef = {
  name: 'jobs_adhocCreateTicket',
  mode: 'dev',
  costsModelCall: false,
  confirmation: (input) => {
    const t = adhocTicketOf(input);
    if ('error' in t) return { title: 'J.O.B.S: no ticket', message: `${t.error} Nothing will be written.` };
    const list = (h: string, xs: string[]): string[] => (xs.length ? ['', `${h}:`, ...xs.map((x) => `- ${x}`)] : []);
    return {
      title: `Create the ticket "${t.title}" in Jira?`,
      message: [
        `J.O.B.S creates ONE ticket${t.project ? ` in ${t.project}` : ' in your Jira project'} from this ad-hoc work, through PO mode for this one write and back to Dev. This chat's work then becomes that ticket.`,
        '',
        t.story,
        ...(t.why ? ['', `Why: ${t.why}`] : []),
        ...list('What changes', t.what),
        ...list('Acceptance criteria (the checklist)', t.criteria),
        ...list('Edge cases', t.edgeCases),
        '',
        'The team is set from the project (Plans). Marked "Written by J.O.B.S".',
        [t.assignToMe !== false ? 'It is assigned to you' : 'It stays unassigned', t.startNow !== false ? 'put in the active sprint and moved to In Progress (the work is under way here).' : 'left in its first status.'].join(', '),
      ].join('\n'),
    };
  },
  outward: 'ask',
  invocation: (i) => `J.O.B.S: creating the ticket "${String(i.title ?? '')}" in Jira`,
  async run(input, deps) {
    const t = adhocTicketOf(input);
    if ('error' in t) return t.error;
    if (!deps.adhocCreateTicket) return 'Creating a ticket from ad-hoc work is not available in this window.';
    const chat = input[CHAT_ID_INPUT];
    const hint = str(input, 'chat');
    return deps.adhocCreateTicket(typeof chat === 'string' ? chat : undefined, hint?.slice(0, 120), t);
  },
};

/** The input key the host fills with the calling chat's ledger id (a tool cannot tell which chat calls it; the invocation token can). */
export const CHAT_ID_INPUT = '_jobsChat';
/** The input keys the host fills for jobsAsk (always overwritten, never the model's): the calling chat's title, and whether the person has it open. */
export const CHAT_TITLE_INPUT = '_jobsChatTitle';
export const PRESENT_INPUT = '_jobsPresent';

/** The options jobsAsk was given, as ids and labels: strings or { label, does?, recommended? }. Undefined: fewer than 2 or more than 8 usable. */
export function askOptionsOf(raw: unknown): { id: string; label: string; does: string; recommended?: boolean }[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: { id: string; label: string; does: string; recommended?: boolean }[] = [];
  const used = new Set<string>();
  for (const x of raw) {
    const label = (typeof x === 'string' ? x : x && typeof x === 'object' && typeof (x as { label?: unknown }).label === 'string' ? (x as { label: string }).label : '').trim().slice(0, 160);
    if (!label) continue;
    const does = x && typeof x === 'object' && typeof (x as { does?: unknown }).does === 'string' ? (x as { does: string }).does.trim().slice(0, 400) : '';
    const want = x && typeof x === 'object' && typeof (x as { id?: unknown }).id === 'string' ? (x as { id: string }).id : label;
    let id = want.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || `o${out.length + 1}`;
    while (used.has(id)) id = `${id}-${out.length + 1}`;
    used.add(id);
    out.push({ id, label, does, ...(x && typeof x === 'object' && (x as { recommended?: unknown }).recommended === true ? { recommended: true } : {}) });
  }
  // at most one recommended: the first one marked
  let seen = false;
  for (const o of out) {
    if (!o.recommended) continue;
    if (seen) delete o.recommended;
    seen = true;
  }
  return out.length >= 2 && out.length <= 8 ? out : undefined;
}

/**
 * An agent's question to the person, the same
 * way wherever the agent runs. J.O.B.S puts it on the item's card in the cockpit (context, question, options: Needs input) and records the answer for
 * RLCD. Dispatched in the background, the call waits for the answer; in a chat the person has open, it returns at once and the agent also offers the same
 * options there with ask_user. Either way the first answer wins.
 */
export const ask: LmToolDef = {
  name: 'jobs_ask',
  mode: 'any',
  costsModelCall: false,
  maxChars: 6_000,
  invocation: (i) => `J.O.B.S: asking you${typeof i.question === 'string' ? `: ${i.question.slice(0, 120)}` : ''} (answer on its card in the cockpit, or here)`,
  async run(input, deps) {
    if (!deps.ask) return 'Asking through J.O.B.S is not available in this window: ask the person in the chat.';
    const present = input[PRESENT_INPUT] === true;
    const chat = input[CHAT_ID_INPUT];
    const title = input[CHAT_TITLE_INPUT];
    const where = { present, ...(typeof chat === 'string' && chat ? { chatId: chat } : {}), ...(typeof title === 'string' && title ? { chatTitle: title } : {}), ...(str(input, 'ticketKey') ? { ticketKey: str(input, 'ticketKey')!.toUpperCase() } : {}) };
    const gateId = str(input, 'gateId');
    if (gateId) return deps.ask({ ...where, gateId });
    const question = str(input, 'question');
    if (!question) return 'Needs question: the one decision, in one sentence. And context (what the person needs to know) and options (2 to 8).';
    const options = askOptionsOf(input.options);
    if (!options) return 'Needs options: 2 to 8 short labels (each a string, or { label, does, recommended }). Free text is the person\'s own choice in the chat; do not offer "Other".';
    const context = (str(input, 'context') ?? '').slice(0, 8_000);
    if (!context) return 'Needs context: what the person needs to know to decide (the evidence, what each option leads to).';
    return deps.ask({ ...where, spec: { context, question: question.slice(0, 400), options, select: str(input, 'select') === 'many' ? 'many' : 'one', kind: str(input, 'kind') === 'validation' ? 'validation' : 'decision' } });
  },
};

export const adhocStatus: LmToolDef = {
  name: 'jobs_adhocStatus',
  mode: 'any',
  costsModelCall: false,
  async run(input, deps) {
    const state = str(input, 'state');
    if (state !== 'needs-you' && state !== 'working') return 'Needs state: "needs-you" (you wait on the person) or "working" (you go on).';
    const kind = str(input, 'kind') === 'validation' ? 'validation' : 'decision';
    const question = str(input, 'question') ?? '';
    if (state === 'needs-you' && !question) return 'Needs question: the one decision or validation you wait for, in one short sentence.';
    if (!deps.adhocStatus) return 'The cockpit is not available in this window.';
    const chat = input[CHAT_ID_INPUT];
    // The chat's own J.O.B.S id (or its name), for a call that carries no chat session.
    const hint = str(input, 'chat');
    return deps.adhocStatus(typeof chat === 'string' ? chat : undefined, state, kind, question.slice(0, 400), hint?.slice(0, 120));
  },
};

/**
 */
export const updateDocs: LmToolDef = {
  name: 'jobs_updateDocs',
  mode: 'dev',
  costsModelCall: false,
  async run(input, deps) {
    const path = str(input, 'path');
    if (!path) return 'Needs path: the absolute folder of the checkout or worktree you are about to commit in.';
    if (!deps.updateDocs) return 'Updating the docs is not available in this window.';
    return deps.updateDocs(path);
  },
};

/**
 * B7a: a chat job keeps its terminal, so the push is guarded at the git level. `guard` (right after the worktree is made or reused) disables the plain
 * git push in that worktree only; `send` (when the work is committed) runs the gates (secret scan, docs, test weakening, Self mode, the floor), asks the person
 * on a gate of its own (never VS Code's confirmation card, whose "Always allow" could skip it) and pushes from the real address, never forced.
 */
/** The Full documentation settings chat's tool: read what the full documentation would do, and save its scope and pace after the person's yes. */
export const docsConfig: LmToolDef = {
  name: 'jobs_docsConfig',
  mode: 'dev',
  costsModelCall: false,
  invocation: (i) => `J.O.B.S: ${i.action === 'set' ? 'saving' : 'reading'} the full documentation settings`,
  async run(input, deps) {
    if (!deps.docsConfig) return 'The full documentation settings are not available in this window.';
    return deps.docsConfig(input);
  },
};

/** Dev mode's Refine: the Dev chat's agent records its technical refinement; J.O.B.S asks before the one comment on the ticket. */
export const techRefinement: LmToolDef = {
  name: 'jobs_techRefinement',
  mode: 'dev',
  costsModelCall: false,
  invocation: (i) => `J.O.B.S: recording the technical refinement of ${typeof i.ticketKey === 'string' ? i.ticketKey.toUpperCase() : 'the ticket'}`,
  async run(input, deps) {
    const t = techRefinementOf(input);
    if ('error' in t) return t.error;
    if (!deps.techRefinement) return 'The technical refinement cannot be recorded in this window yet, so nothing was posted. Give the person the refinement in the chat.';
    const title = input[CHAT_TITLE_INPUT];
    return deps.techRefinement(t, { present: input[PRESENT_INPUT] === true, ...(typeof title === 'string' && title ? { chatTitle: title } : {}) });
  },
};

export const pushChatJob: LmToolDef = {
  name: 'jobs_pushChatJob',
  mode: 'dev',
  costsModelCall: false,
  invocation: (i) => `J.O.B.S: ${({ guard: 'guarding', check: 'running the lint and the tests of', plan: 'recording the plan of', addressed: `recording item ${String(i.item ?? '')} as addressed in` } as Record<string, string>)[str(i, 'action') ?? ''] ?? 'checking and pushing'} the work in ${String(i.worktree ?? 'the worktree')}`,
  async run(input, deps) {
    const worktree = str(input, 'worktree');
    if (!worktree) return 'Needs worktree: the absolute folder of the linked worktree the job works in (made with git worktree add next to the repository).';
    const a = str(input, 'action');
    const action = a === 'guard' || a === 'plan' || a === 'addressed' || a === 'check' ? a : 'send';
    if (!deps.pushChatJob) return 'Pushing a chat job is not available in this window.';
    const key = str(input, 'ticketKey');
    const decision = action === 'send' ? str(input, 'decision') : undefined;
    const summary = str(input, 'summary');
    return deps.pushChatJob({ worktree, action, ...(key ? { key: key.toUpperCase() } : {}), ...(decision ? { decision } : {}), ...(action === 'plan' ? { items: input.items } : {}), ...(action === 'addressed' ? { item: Number(input.item), ...(summary ? { summary } : {}) } : {}) });
  },
};

/**
 * B7b (18.3): after the chat job posted its marked reply on a review thread and pushed the fix, J.O.B.S resolves that thread. It reads the pull
 * request's threads itself, and resolves one only when its LAST comment is that marked reply, the reply does not ask or disagree, and the flag says resolve.
 * A thread of another pull request is refused by the live allow-list.
 */
export const resolveThreads: LmToolDef = {
  name: 'jobs_resolveThreads',
  mode: 'dev',
  costsModelCall: false,
  invocation: (i) => `J.O.B.S: resolving the review threads it replied to on ${String(i.repo ?? 'the pull request')}#${String(i.number ?? '')}`,
  async run(input, deps) {
    const repo = str(input, 'repo');
    const number = typeof input.number === 'number' ? input.number : Number(str(input, 'number'));
    if (!repo || !Number.isInteger(number) || number <= 0) return 'Needs repo (owner/name) and number: the pull request the review comments are on.';
    const raw = Array.isArray(input.replies) ? input.replies : [];
    const replies: ThreadReply[] = raw.flatMap((r) => {
      const o = r && typeof r === 'object' ? (r as Record<string, unknown>) : {};
      return typeof o.threadId === 'string' && typeof o.text === 'string' ? [{ threadId: o.threadId, text: o.text, resolve: o.resolve === true }] : [];
    });
    if (!replies.length) return 'Needs replies: one entry per thread, with its threadId (the thread node id), the exact reply text you posted and resolve (true only when the reply agrees and the fix is pushed).';
    if (!deps.resolveThreads) return 'Resolving review threads is not available in this window.';
    return deps.resolveThreads({ repo, number, replies });
  },
};

// --- the Scaffold Agent chat's tools -------------------------------------------------------------------------------
// `jobs_scaffoldAgent` opens the chat; inside it, `jobs_agentFacts` is the deterministic floor of repo facts and `jobs_writeAgent` writes the
// drafted file (after the person's confirmation; a file is never overwritten). None is dispatch-only: the Setup agent offers the first in M6.

const scaffoldPort = (deps: LmToolDeps): ScaffoldToolPort | undefined => (deps.scaffold ?? getScaffoldPort)();

const scaffoldAgent: LmToolDef = {
  name: 'jobs_scaffoldAgent',
  mode: 'any',
  costsModelCall: false,
  invocation: (i) => `J.O.B.S: opening the Scaffold Agent chat for ${String(i.repo ?? 'a repo')}`,
  async run(input, deps) {
    const repo = str(input, 'repo');
    if (!repo) return 'Needs a repo (for example owner/name).';
    const p = scaffoldPort(deps);
    if (!p) return 'The Scaffold Agent chat is not available in this window.';
    return p.open(repo, str(input, 'action'));
  },
};

const agentFacts: LmToolDef = {
  name: 'jobs_agentFacts',
  mode: 'any',
  costsModelCall: false,
  maxChars: 6000,
  async run(input, deps) {
    const repo = str(input, 'repo');
    if (!repo) return 'Needs a repo (for example owner/name).';
    const p = scaffoldPort(deps);
    if (!p) return 'Repo facts are not available in this window.';
    return p.facts(repo);
  },
};

const writeAgent: LmToolDef = {
  name: 'jobs_writeAgent',
  mode: 'any',
  costsModelCall: false,
  maxChars: 1500,
  confirmation: (i) => {
    const name = (typeof i.name === 'string' ? cleanAgentName(i.name) : '') || 'the agent';
    const lines = (typeof i.markdown === 'string' ? i.markdown : '').split('\n');
    const preview = lines.slice(0, 14).join('\n');
    return {
      title: `Write the agent ${name}?`,
      message: `J.O.B.S will write ${lines.length} lines to ~/.copilot/agents/${name}.agent.md (a free name is used when that one is taken; nothing is overwritten) and open it in the editor.\n\n${preview}${lines.length > 14 ? '\n...' : ''}`,
    };
  },
  outward: 'ask',
  invocation: (i) => `J.O.B.S: writing the agent ${String(i.name ?? '')}`,
  async run(input, deps) {
    const name = str(input, 'name');
    const markdown = typeof input.markdown === 'string' ? input.markdown : undefined;
    if (!name || !markdown?.trim()) return 'Needs a name and the agent file text (markdown, with its front matter).';
    const p = scaffoldPort(deps);
    if (!p) return 'Writing an agent is not available in this window.';
    return p.write(name, markdown);
  },
};

// M5b: the Scaffold Agent chat calls this after it writes the agent file and after every edit. It costs one model call per fixture (it confirms first) and relays what the tool says.
const checkAgent: LmToolDef = {
  ...CHECK_AGENT_DEF,
  run: (input, deps) => checkAgentRun(input, deps.agentChecks?.()),
};

export const LM_TOOLS: readonly LmToolDef[] = [ask, reviewDraft, planTicket, secretScan, docsSearch, storyCheck, inbox, archiveSearch, devAgent, sessionContext, handoffContext, handoffNote, answerGate, startPipeline, stopPipeline, rewindPipeline, syncPipeline, refineTicket, postReview, markCriteria, proveCriterion, adhocStatus, adhocCreateTicket, updateDocs, docsConfig, techRefinement, pushChatJob, resolveThreads, scaffoldAgent, agentFacts, writeAgent, checkAgent];
