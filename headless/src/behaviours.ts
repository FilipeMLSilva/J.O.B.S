// The pluckable behaviours (E1's set, run-ticket and the two pipeline forms: docs-drift and
// story-check --ticket KEY), callable one at a time
// from the CLI. The seven E1 behaviours reuse the vscode-free tool core
// (lmtools/core.ts): the same guard in front (kill switch, then the mode
// lock) and the same sidecar calls behind it, the same budget and cap params.
// None of them posts, writes to Jira, pushes or merges.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { invokeGuarded, LM_TOOLS, refusalFor, sanitize, type LmToolDef, type LmToolDeps } from '../../extension/src/lmtools/core.js';
import { NoPoster, quietReviewUi } from '../../extension/src/lmtools/review.js';
import { ReviewEngine } from '../../extension/src/review/engine.js';
import type { RunResult } from '../../extension/src/live/runEngine.js';
import { localDeveloperTicket } from '../../extension/src/decide/localDeveloper.js';
import type { PendingItem } from '../../extension/src/decide/types.js';
import { pipelineResultText, type PipelineLocalResult } from '../../extension/src/devagent/pipeline/session.js';
import type { HeadlessHost } from './host.js';
import { appendTrace } from './trace.js';

export const BEHAVIOURS = ['review-draft', 'plan-ticket', 'secret-scan', 'docs-search', 'story-check', 'inbox', 'archive-search', 'run-ticket', 'docs-drift'] as const;
/** For a person at a terminal only: they answer a waiting decision. Not exportable into a workflow (a workflow never answers one). */
export const HUMAN_BEHAVIOURS = ['decisions', 'answer'] as const;
export type HumanBehaviourName = (typeof HUMAN_BEHAVIOURS)[number];
export type BehaviourName = (typeof BEHAVIOURS)[number];

const TOOL_OF: Record<Exclude<BehaviourName, 'run-ticket' | 'docs-drift'>, string> = {
  'review-draft': 'jobs_reviewDraft',
  'plan-ticket': 'jobs_planTicket',
  'secret-scan': 'jobs_secretScan',
  'docs-search': 'jobs_docsSearch',
  'story-check': 'jobs_storyCheck',
  inbox: 'jobs_inbox',
  'archive-search': 'jobs_archiveSearch',
};

/** 0 done, 1 refused or failed, 2 a decision is waiting for a human, 3 stopped by the kill switch, 4 secret-scan found a probable secret. */
export interface BehaviourResult {
  exitCode: 0 | 1 | 2 | 3 | 4;
  text: string;
  /** run-ticket only: the engine's outcome (`verified`, `failed`, `awaiting_decision`, ...). */
  outcome?: string;
}

export interface ParsedArgs {
  flags: Record<string, string>;
  positionals: string[];
}

export function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string> = {};
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[a.slice(2)] = argv[++i];
      else flags[a.slice(2)] = 'true';
    } else positionals.push(a);
  }
  return { flags, positionals };
}

const readTrace = appendTrace;

function toolInput(name: Exclude<BehaviourName, 'run-ticket' | 'review-draft' | 'docs-drift'>, args: ParsedArgs, stdin: () => string): Record<string, unknown> {
  const { flags, positionals } = args;
  const rest = positionals.join(' ');
  switch (name) {
    case 'plan-ticket':
      return { ticketKey: normalizeKey(flags.ticket ?? positionals[0]) };
    case 'secret-scan': {
      const file = flags['diff-file'];
      const diff = file ? fs.readFileSync(file, 'utf8') : flags['diff-stdin'] ? stdin() : flags.diff;
      return { diff };
    }
    case 'docs-search':
    case 'archive-search':
      return { query: flags.query ?? (rest || undefined) };
    case 'story-check': {
      const file = flags['story-file'];
      return { storyText: file ? fs.readFileSync(file, 'utf8') : (flags.story ?? (rest || undefined)) };
    }
    case 'inbox':
      return {};
  }
}

export function isBehaviour(name: string): name is BehaviourName {
  return (BEHAVIOURS as readonly string[]).includes(name);
}

export function isHumanBehaviour(name: string): name is HumanBehaviourName {
  return (HUMAN_BEHAVIOURS as readonly string[]).includes(name);
}

export async function runBehaviour(
  host: HeadlessHost,
  name: BehaviourName | HumanBehaviourName,
  argv: string[],
  stdin: () => string = () => fs.readFileSync(0, 'utf8'),
): Promise<BehaviourResult> {
  const args = parseArgs(argv);
  if (name === 'run-ticket') return runTicket(host, normalizeKey(args.flags.ticket ?? args.positionals[0]));
  if (name === 'docs-drift') return docsDrift(host);
  if (name === 'decisions') return listDecisions(host);
  if (name === 'answer') return answerDecision(host, args.positionals[0], args.positionals[1]);

  const { config } = host;
  if (name === 'story-check' && args.flags.ticket !== undefined) {
    // Reads the ticket (read-only) and checks it as a story.
    const key = normalizeKey(args.flags.ticket);
    if (!TICKET_KEY.test(key)) return { exitCode: 1, text: 'The ticket key must look like ABC-123.' };
    const ticket = await host.tickets.getTicket(key);
    args.flags['story'] = `${ticket.title}

${ticket.description}`;
    delete args.flags['story-file'];
  }
  const outcomes: string[] = [];
  // Watches the scan's own structured answer, so secret-scan's exit code never depends on its wording.
  let secretFound = false;
  const sidecar: LmToolDeps['sidecar'] = {
    request: async (method, params) => {
      const answer = await host.sidecar.request(method, params);
      if (method === 'review/scanSecrets') secretFound = (answer as { found?: boolean } | undefined)?.found === true;
      return answer as never;
    },
  };
  const deps: LmToolDeps = {
    sidecar,
    degraded: () => undefined,
    storagePath: config.storagePath,
    workspaceRoot: () => config.workspaceRoot,
    budget: () => config.budget,
    maxContextChars: () => config.contextMaxChars,
    // Unused: review-draft is handled below so its text can be returned (the tool core would call it with a poster-less engine).
    reviewDraft: async () => ({ kind: 'error', message: 'not used by the headless host' }),
    inboxRefresh: () => host.inboxSnapshot(),
    trace: (line) => {
      outcomes.push(line);
      readTrace(config.storagePath, line);
      host.note(line);
    },
  };
  const def = LM_TOOLS.find((t) => t.name === TOOL_OF[name]) as LmToolDef;

  if (name === 'review-draft') return reviewDraft(host, def, deps, args);

  const text = await invokeGuarded(def, toolInput(name, args, stdin), deps);
  const last = outcomes[outcomes.length - 1] ?? '';
  if (name === 'secret-scan' && secretFound) return { exitCode: 4, text };
  return { exitCode: last.endsWith(' ok') ? 0 : 1, text };
}

const NL = '\n';

/** The decisions waiting on a person (what the editor's "Waiting on me" panel lists). Read-only. */
async function listDecisions(host: HeadlessHost): Promise<BehaviourResult> {
  const { pending } = await host.sidecar.request<{ pending: PendingItem[] }>('decision/list', {});
  if (pending.length === 0) return { exitCode: 0, text: 'No decision is waiting.' };
  const lines = pending.map((p) => [`${p.id}  ${p.ticketId}  ${p.payload.question}`, ...(p.payload.context ? [`  Why: ${p.payload.context}`] : []), ...p.payload.options.map((o, i) => `  ${i + 1}. ${o.label}${o.recommended ? ' (recommended)' : ''}`)].join(NL));
  return { exitCode: 0, text: `${lines.join(NL)}${NL}Answer with: jobs run answer <id> <1-3>` };
}

/** Answers one waiting decision with option 1-3, as a person does in the panel. Choosing "Use the local developer
 * agent" then starts the local developer pipeline for that ticket, exactly as the panel does. */
async function answerDecision(host: HeadlessHost, id: string | undefined, option: string | undefined): Promise<BehaviourResult> {
  if (!id || !option || !/^[1-3]$/.test(option)) return { exitCode: 1, text: 'Needs a decision id and an option: jobs run answer <id> <1-3> (see: jobs run decisions)' };
  const { pending } = await host.sidecar.request<{ pending: PendingItem[] }>('decision/list', {});
  const item = pending.find((p) => p.id === id);
  if (!item) return { exitCode: 1, text: `No waiting decision has the id '${id}'.` };
  const answer = { kind: 'chosen', option: Number(option) as 1 | 2 | 3, why: null } as const;
  const ticket = localDeveloperTicket(item, answer);
  await host.sidecar.request('decision/answer', { id, answer });
  if (!ticket) return { exitCode: 0, text: `Answered ${id} with option ${option}.` };
  host.note(`Answered ${id}: using the local developer agent for ${ticket}.`);
  const local = await host.runLocalDeveloper(ticket);
  return localResult(ticket, local);
}

const TICKET_KEY = /^[A-Z][A-Z0-9]+-\d+$/;

/** A key typed in lower case or with spaces round it is the same ticket (the editor's commands do this too): `abc-101` becomes `ABC-101`. */
export function normalizeKey(key: string): string;
export function normalizeKey(key: string | undefined): string | undefined;
export function normalizeKey(key: string | undefined): string | undefined {
  return key === undefined ? undefined : key.trim().toUpperCase();
}

interface DocsStatus {
  lastIndexed: string | null;
  fileCount: number;
  chunkCount: number;
  staleCount: number;
}

/** How many doc files changed since the last run's index; the first run records the baseline. Read-only. */
async function docsDrift(host: HeadlessHost): Promise<BehaviourResult> {
  const params = { storagePath: host.config.storagePath, workspaceRoot: host.config.workspaceRoot };
  const before = await host.sidecar.request<DocsStatus>('docs/status', params);
  if (before.lastIndexed === null || before.lastIndexed === undefined) {
    const baseline = await host.sidecar.request<DocsStatus>('docs/reindexFull', params);
    return { exitCode: 0, text: `docs-drift: first run. Baseline recorded for ${baseline.fileCount} doc file(s). Drift is measured from the next run.` };
  }
  await host.sidecar.request<DocsStatus>('docs/reindexIncremental', params);
  if (before.staleCount === 0) return { exitCode: 0, text: `docs-drift: no drift. ${before.fileCount} doc file(s), none changed since ${before.lastIndexed}.` };
  return {
    exitCode: 0,
    text: `docs-drift: ${before.staleCount} of ${before.fileCount} doc file(s) changed since ${before.lastIndexed}. Read them against the code that changed with them.`,
  };
}

async function reviewDraft(host: HeadlessHost, def: LmToolDef, deps: LmToolDeps, args: ParsedArgs): Promise<BehaviourResult> {
  const { config } = host;
  const refusal = await refusalFor(def, deps);
  if (refusal) {
    deps.trace(`[jobs-headless] ${def.name} refused`);
    return { exitCode: 1, text: sanitize(refusal) };
  }
  const repo = args.flags.repo ?? config.repo;
  const number = Number(args.flags.pr);
  const key = args.flags.ticket;
  if (!repo || !key || !Number.isInteger(number) || number <= 0) {
    return { exitCode: 1, text: 'Needs --repo owner/name (or jobs.repo), --pr <number> and --ticket <KEY-123>.' };
  }
  // The poster cannot post, the UI is silent, and `draftOnly` stores no draft and raises no popup:
  // the text comes back here and goes to stdout, nothing else.
  const r = await new ReviewEngine({
    sidecar: host.sidecar,
    degraded: () => undefined,
    ui: quietReviewUi,
    storagePath: config.storagePath,
    tickets: host.tickets,
    diffs: host.diffs,
    poster: new NoPoster(),
    budget: () => config.budget,
    maxContextChars: () => config.contextMaxChars,
  }).review({ repo, number, key }, { draftOnly: true });
  switch (r.kind) {
    case 'draft':
      deps.trace(`[jobs-headless] ${def.name} ok`);
      return { exitCode: 0, text: r.body };
    case 'refused':
      deps.trace(`[jobs-headless] ${def.name} refused`);
      return { exitCode: 1, text: `Refused: ${r.reason}` };
    case 'nothing_drafted':
      deps.trace(`[jobs-headless] ${def.name} ok`);
      return { exitCode: 1, text: `No draft: ${r.message}` };
    case 'awaiting_approval':
      return { exitCode: 2, text: `A draft was created (decision ${r.decisionId}); answer it in the editor.` };
    default:
      deps.trace(`[jobs-headless] ${def.name} failed`);
      return { exitCode: 1, text: `The review failed: ${r.message}` };
  }
}

async function runTicket(host: HeadlessHost, key: string | undefined): Promise<BehaviourResult> {
  if (!key) return { exitCode: 1, text: 'Needs a ticket key, for example: jobs run run-ticket ABC-123' };
  host.runUi.setKey(key);
  readTrace(host.config.storagePath, `[jobs-headless] run-ticket ${key} start`);
  const r = await host.engine.runTicket();
  readTrace(host.config.storagePath, `[jobs-headless] run-ticket ${key} ${r.kind}${r.kind === 'resolved' ? ` ${r.status}` : ''}`);
  const outcome = r.kind === 'resolved' ? r.status : r.kind;
  if (r.kind === 'local_developer' && host.lastLocal) return { ...localResult(key, host.lastLocal), outcome: `local_${host.lastLocal.kind}` };
  const res = await Promise.resolve(summarise(key, r));
  return { ...res, outcome };
}

/** 0 when the work was committed on the ticket branch (verified and delivered included); 1 when anything stopped short (refused, declined, a hook said no, the push or the pull request failed). */
function localResult(key: string, r: PipelineLocalResult): BehaviourResult {
  return { exitCode: r.kind === 'committed' || r.kind === 'verified' || r.kind === 'delivered' || r.kind === 'already_committed' ? 0 : 1, text: `${key}: ${pipelineResultText(r)}`, outcome: `local_${r.kind}` };
}

function summarise(key: string, r: RunResult): BehaviourResult {
  switch (r.kind) {
    case 'resolved':
      if (r.status === 'verified') return { exitCode: 0, text: `${key}: verified${r.prUrl ? ` ${r.prUrl}` : ''}. Not merged.` };
      if (r.status === 'flagged') return { exitCode: 1, text: `${key}: flagged${r.prUrl ? ` ${r.prUrl}` : ''}. Review before trusting it.` };
      if (r.status === 'stopped') return { exitCode: 3, text: `${key}: stopped.` };
      return { exitCode: 1, text: `${key}: ${r.status}.` };
    case 'awaiting_decision':
      return { exitCode: 2, text: `${key}: a decision is waiting for a human.${r.cause ? ` ${r.cause}` : ''} See: jobs run decisions` };
    case 'auto_decided':
      return { exitCode: 2, text: `${key}: decided by the local model (${r.option ?? 'recommended option'}); a human can undo it.` };
    case 'refused':
      return { exitCode: 1, text: `${key}: refused. ${r.reason}` };
    case 'cancelled':
      return { exitCode: 1, text: `${key}: cancelled.` };
    case 'local_developer':
      return { exitCode: 1, text: `${key}: handed to the local developer agent for ${r.repo}, which did not run.` };
    default:
      return { exitCode: 1, text: r.message };
  }
}
