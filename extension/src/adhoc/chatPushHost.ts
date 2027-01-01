// B7a M2: the production ports of the chat-job push (chatPush.ts), over what a window has: the sidecar's secret scan, the Self mode reviewer, the repository's
// documentation structure and the window's gate registry. `vscode`-free: every editor setting arrives as a function.

import { existsSync, promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { quarantine, writeAtomic } from '../resilience/storage.js';
import { createHash } from 'node:crypto';
import { docsGap, layoutOf } from '../devagent/pipeline/docsLayout.js';
import { checkTimeoutMs, failureOf, type CheckRunner } from '../devagent/pipeline/checks.js';
import { checkCommandRefusal, type SuiteConfig } from '../devagent/pipeline/checkTools.js';
import { commandRefusal, fsInspectEnv } from '../devagent/pipeline/scriptInspect.js';
import { runTestSuites } from '../devagent/pipeline/testRun.js';
import { tunable } from '../resilience/tunables.js';
import type { GateRegistry } from '../devagent/pipeline/gates.js';
import { acceptanceFor } from '../devagent/pipeline/session.js';
import type { SelfReviewPort } from '../devagent/pipeline/selfReview.js';
import type { StructuredPlan } from '../devagent/pipeline/planContract.js';
import { buildReviewInput, type ReviewRoot } from '../review/input.js';
import { CheckoutReader } from '../review/checkout.js';
import type { CommandRunner } from '../wizard/ports.js';
import { guardWorktreePush, realPushTarget } from './chatWorktree.js';
import { newChatPushState, pushChatJob, type ChatPushOutcome, type ChatStep, type ChatPushPorts, type ConsentCard } from './chatPush.js';
import { refreshPrDescription } from '../devagent/pipeline/publish.js';
import { keepRefusal, readPersonDecisions, type PersonDecision } from '../devagent/pipeline/personDecisions.js';

export interface ChatPushHostDeps {
  runner: CommandRunner;
  registry: () => GateRegistry;
  /** The sidecar's `review/scanSecrets`. */
  scan: (text: string) => Promise<boolean>;
  /** Self mode (host.ts `buildSelfReviewer`). Undefined: no model services in this window. */
  selfReview: () => SelfReviewPort | undefined;
  /** B8a: the ticket's approved plan from run storage (planStore.ts), when it has one. Absent or none: Self mode is given no plan, as before. */
  plan?: (key: string) => Promise<string | undefined>;
  /** The plan the person approved for THIS chat job (Address comments, its edits kept), newer than the pipeline plan; it wins where they differ. */
  jobPlan?: (key: string) => Promise<string | undefined>;
  /** B8b M6: the same plan as data, for the workflow / destructive-migration consent wording. */
  structuredPlan?: (key: string) => Promise<StructuredPlan | undefined>;
  /** S2: the criteria service the cockpit's Criteria tab and Self-Review use (`criteriaForReview` / `service.criteriaFor`). Fed through the ONE assembly (`acceptanceFor`), so producer and judge share a list. Absent: no criteria, as before. */
  criteria?: (key: string) => Promise<{ lines: string[] }>;
  /** S2: the ticket's own text, for the assembly's deterministic rungs when the service has no list. Absent: the title and description are empty. */
  ticket?: (key: string) => Promise<{ title: string; description: string; type?: string } | undefined>;
  protectedBranches: () => string[];
  /** Keeps what was decided on each comment of a review, for the Self-Review of its push. */
  decided?: (key: string, text: string) => Promise<void>;
  /** `jobs.autonomous.skip.commitPush`, confirmed. */
  autoPush: () => boolean;
  rounds: () => number | undefined;
  /** B7b: where the Self-Review round counts are kept (run storage), per worktree and branch, so a window restart cannot reset the cap. Absent: this window's memory only. */
  roundsFile?: string;
  /** Where the person's decisions per ticket are kept (run storage), once they approved each one. Absent: no decision can be recorded. */
  decisionsFile?: string;
  /** The cockpit's bell: the person is told once that a push waits. */
  needsYou?: (key: string, text: string) => void;
  trace: (line: string) => void;
  /** The work ledger (the window's hub), where each stage the push reaches is one row of the chat job's Progress tab. Absent or none: not recorded. */
  ledger?: () => ChatJobLedger | undefined;
  /** The lint and the test suites Setup saved for the worktree's repository (by its remote address); undefined: none known. */
  repoChecks?: (worktree: string, remote: string | undefined) => Promise<{ lint: string[]; tests: SuiteConfig[] } | undefined>;
  /** The runner of the checks (the pipeline's own: policy-checked commands, a time limit). Absent: J.O.B.S cannot run them here. */
  checkRunner?: CheckRunner;
}

/** The one ledger call the chat-job tools make (cockpit/ledger.ts `WorkLedger.noteChatJobStep`). */
export interface ChatJobLedger {
  noteChatJobStep(match: ChatMatch, step: ChatStep, status: 'running' | 'done' | 'failed', line: string, detail?: string, sameRun?: boolean): boolean;
  /** The plan of the job, and each item addressed (cockpit/ledger.ts). */
  chatJobPlan?(match: ChatMatch, items: readonly ChatPlanItem[]): boolean;
  chatJobPlanned?(match: ChatMatch): number | undefined;
  /** What the matching job does ("address": the comments of a review), and how many of its items change the code; undefined: no job, or no plan yet. */
  chatJobKind?(match: ChatMatch): string | undefined;
  chatJobChanges?(match: ChatMatch): number | undefined;
  chatJobAddressed?(match: ChatMatch, n: number, files: readonly { path: string; added: number; removed: number }[], summary: string): boolean;
}

type ChatMatch = { key?: string; repo?: string; number?: number; remote?: string; branch?: string };

/** One item of a chat job's plan (what the approved plan asks, how, where, how it is verified). */
export interface ChatPlanItem {
  item: string;
  how: string;
  files?: string[];
  verify?: string;
  /** The person's decision (its number in the ticket's record) this item keeps and answers with their reason, instead of changing it. */
  keeps?: number;
  /** A review comment that needs no change: it is answered, with why. */
  reply?: true;
  /** What was found in the code that decides it, and the files read to decide ("src/a.ts:12"). */
  because?: string;
  looked?: string[];
}

/**
 * The plan's items as the tool received them: each needs what and how; at most 30. A string: why they are refused. An item with intent "keep" (a
 * review comment against something the person decided) must name that decision in the ticket's record; one the record does not cover is fixed, not kept.
 */
export function planItemsOf(raw: unknown, intent: { key?: string; decisions: readonly PersonDecision[] } = { decisions: [] }, weighs = false): ChatPlanItem[] | string {
  if (!Array.isArray(raw) || raw.length === 0) return 'Needs items: one per approved item of the plan, each {item, how, files?, verify?}.';
  if (raw.length > 30) return 'At most 30 items: group small ones.';
  const out: ChatPlanItem[] = [];
  for (const [n, x] of raw.entries()) {
    const o = (x ?? {}) as Record<string, unknown>;
    const s = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 1000) : undefined);
    const item = s(o.item);
    const how = s(o.how);
    if (!item || !how) return `Item ${n + 1} needs both "item" (what the approved plan asks) and "how" (how you address it, after reading the code).`;
    const files = Array.isArray(o.files) ? o.files.map(s).filter((f): f is string => !!f).slice(0, 20) : [];
    const keep = o.intent === 'keep';
    if (o.intent !== undefined && o.intent !== 'keep' && o.intent !== 'fix' && o.intent !== 'reply') return `Item ${n + 1}: "intent" is "fix" (the comment stands), "reply" (no change is needed: answer why) or "keep" (the person decided it: reply with their reason).`;
    // A comment is weighed against the code before it is carried out, and the plan says with what
    const because = s(o.because);
    const looked = Array.isArray(o.looked) ? o.looked.map(s).filter((f): f is string => !!f).slice(0, 20) : [];
    if (weighs && o.intent === undefined) return `Item ${n + 1} says no "intent". Decide it first: "fix" (the change is needed), "reply" (it is not: answer why) or "keep" (the person decided it).`;
    if (weighs && (!because || !looked.length)) return `Item ${n + 1} needs ${[...(because ? [] : ['"because" (what you found in the code that decides it)']), ...(looked.length ? [] : ['"looked" (the files you read to decide, with the line)'])].join(' and ')}. A comment is a claim to check: read the code it points at, then decide.`;
    if (keep) {
      const why = keepRefusal(intent.key, intent.decisions, o.decision);
      if (why) return `Item ${n + 1} cannot be kept: ${why}.`;
    }
    const d = keep ? intent.decisions[Number(o.decision) - 1]! : undefined;
    out.push({ item, how: d ? `Keep it, the person decided it (decision ${Number(o.decision)}: ${d.text}); reply with their reason: ${how}` : how, ...(files.length ? { files } : {}), ...(s(o.verify) ? { verify: s(o.verify)! } : {}), ...(d ? { keeps: Number(o.decision) } : {}), ...(o.intent === 'reply' ? { reply: true as const } : {}), ...(because ? { because } : {}), ...(looked.length ? { looked } : {}) });
  }
  return out;
}

/** What was decided on each comment, as Self-Review reads it: a change that follows it is in scope, and one it left out is no finding. */
export const weighedText = (items: readonly ChatPlanItem[]): string => items.map((x, n) => `${n + 1}. ${x.reply ? 'Answered without a change' : x.keeps !== undefined ? 'Kept' : 'Changed'}: ${x.item}\n   ${x.how}${x.because ? `\n   Because: ${x.because}` : ''}`).join('\n');
const isFileIn = (root: string, named: string): boolean => {
  const at = resolve(root, named.replace(/:\d+(?:[-:]\d+)*$/, ''));
  const rel = relative(root, at);
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel) && existsSync(at);
};

/** `git diff --numstat` lines as files with their added and removed lines (a binary file counts 0). */
export function numstatOf(out: string): { path: string; added: number; removed: number }[] {
  return out.split(/\r?\n/).flatMap((l) => {
    const m = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(l.trim());
    return m ? [{ path: m[3]!, added: m[1] === '-' ? 0 : Number(m[1]), removed: m[2] === '-' ? 0 : Number(m[2]) }] : [];
  });
}

/** One row on a chat job's chip. Never throws: a ledger error is traced, and the tool goes on. */
export function noteChatJob(d: Pick<ChatPushHostDeps, 'ledger' | 'trace'>, match: Parameters<ChatJobLedger['noteChatJobStep']>[0], step: ChatStep, status: 'running' | 'done' | 'failed', line: string, detail?: string, sameRun?: boolean): void {
  try {
    d.ledger?.()?.noteChatJobStep(match, step, status, line, detail, sameRun);
  } catch (e) {
    d.trace(`[jobs-chat-push] progress row not written: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** `jobs_resolveThreads` ran: one Reply row per call, from its result lines ("resolved 3 of 4 threads"). A "Not resolved" result is a failed row. */
export function noteReply(d: Pick<ChatPushHostDeps, 'ledger' | 'trace'>, input: { repo: string; number: number; replies: readonly unknown[] }, result: string): void {
  const total = input.replies.length;
  const resolved = result.split(/\r?\n/).filter((l) => /: resolved\.$/.test(l.trim())).length;
  const failed = /^Not resolved:/.test(result.trim());
  noteChatJob(d, { repo: input.repo, number: input.number }, 'reply', failed ? 'failed' : 'done', failed ? result.split(/\r?\n/)[0]! : `resolved ${resolved} of ${total} thread${total === 1 ? '' : 's'}`);
}

/** The documents the change leaves untouched, read from the repository's own structure; none when the repository has no documentation structure. */
export async function docsGapAt(root: string, changes: { path: string; deleted: boolean }[]): Promise<string[]> {
  const layout = await layoutOf(root);
  return layout ? docsGap(layout, changes) : [];
}

const gateRunId = (worktree: string, branch: string): string => `chatpush-${createHash('sha256').update(`${worktree}|${branch}`).digest('hex').slice(0, 12)}`;

export function createChatPushPorts(d: ChatPushHostDeps): ChatPushPorts {
  const state = newChatPushState(d.roundsFile);
  return {
    runner: d.runner,
    state,
    // Read per call: the model services may come up after this window's tools were registered.
    review: async (i) => {
          const port = d.selfReview();
          if (!port) return { ok: false, reason: 'no reviewer model is wired in this window' };
          const roots: ReviewRoot[] = [{ reader: new CheckoutReader([i.worktree]) }];
          const pipelinePlan = (await d.plan?.(i.key).catch(() => undefined)) ?? '';
          const job = (await d.jobPlan?.(i.key).catch(() => undefined))?.trim();
          const plan = withJobPlan(pipelinePlan, job);
          // S2: the cockpit's Criteria source, through the same assembly the Self-Review in the pipeline and the in-depth review use (a ticket that wrote none gets none invented).
          const ticket = (await d.ticket?.(i.key).catch(() => undefined)) ?? { title: '', description: '' };
          const criteria = i.key && d.criteria ? await acceptanceFor({ criteria: d.criteria, trace: d.trace }, i.key, ticket, { titleFallback: false }).catch(() => [] as string[]) : [];
          const told = withDecisions(plan, i.decisions ?? []);
          const req = { key: i.key, diff: i.diff, files: i.files, roots, criteria, ...(told ? { plan: told } : {}), ...(i.earlier ? { earlier: i.earlier } : {}) };
          const built = await buildReviewInput(req);
          const locate = async (file: string, line?: number): Promise<boolean> => {
            const v = await roots[0]!.reader.view(file, 400_000);
            return v.ok && (line === undefined || line <= v.content.split(/\r?\n/).length);
          };
          return port.review({ key: i.key, plan: told, criteria, diff: i.diff, files: i.files, ...(built.sources.length ? { sources: built.sources } : {}), ...(built.notShown.length ? { notShown: built.notShown } : {}), built, rebuild: (widen) => buildReviewInput({ ...req, widen }), locate });
      },
    ...(d.structuredPlan ? { structuredPlan: d.structuredPlan } : {}),
    ...(d.decisionsFile ? { decisions: decisionsPort(d, d.decisionsFile) } : {}),
    docsGap: docsGapAt,
    ...(d.jobPlan ? { jobPlan: d.jobPlan } : {}),
    scan: d.scan,
    protectedBranches: d.protectedBranches,
    autoPush: d.autoPush,
    ...(d.rounds() !== undefined ? { rounds: () => d.rounds() } : {}),
    consent: async (card: ConsentCard) => {
      const opened = d.registry().register({
        runId: gateRunId(card.worktree, card.branch),
        step: 'push',
        repos: [{ repo: basename(card.worktree), files: card.commits }],
        key: card.key,
        title: card.title,
        message: card.message,
      });
      d.trace(`[jobs-chat-push] ${card.key}: the push of ${card.branch} needs the person (gate ${opened.gate.gateId})`);
      d.needsYou?.(card.key, `${card.key}: J.O.B.S has checked the work on ${card.branch} and asks before it pushes it`);
      return opened.answer;
    },
    trace: d.trace,
  };
}

/**
 * The plan as Self-Review reads it on a chat push: the person's decisions FIRST (they win, and a long plan can never push them out of
 * the reviewer's view), then the approved plan. what the branch already carries is no longer folded in here: it has its own section (review/input.ts).
 */
export function withDecisions(plan: string, decisions: readonly string[]): string {
  const parts: string[] = [];
  if (decisions.length) parts.push(`## Decisions the person made after the plan below was approved (they win)
These are the person's own decisions, each confirmed by them; where one differs from the plan below, the decision is what the change must follow, and following it is neither "outside the plan" nor a finding.
${decisions.map((t) => `- ${t}`).join('\n')}`);
  parts.push(plan);
  return parts.filter((p) => p.trim()).join('\n\n');
}

/** The plan the person approved for this chat job comes first and wins over the ticket's earlier pipeline plan, which stays as background. */
export function withJobPlan(pipelinePlan: string, job: string | undefined): string {
  if (!job) return pipelinePlan;
  return [
    `## The plan the person approved for this job (it supersedes the earlier plan below where they differ; work it asks for is in scope)\n${job}`,
    ...(pipelinePlan.trim() ? [`## The ticket's earlier pipeline plan (background: already delivered or superseded)\n${pipelinePlan}`] : []),
  ].join('\n\n');
}

let decisionWrites: Promise<void> = Promise.resolve();

/** The decisions store (one JSON file, by ticket) and the gate the person confirms each one on. */
function decisionsPort(d: ChatPushHostDeps, file: string): NonNullable<ChatPushPorts['decisions']> {
  const readAll = async (): Promise<Record<string, { text: string; at: number }[]>> => {
    const text = await fsp.readFile(file, 'utf8').catch(() => undefined);
    if (text === undefined) return {};
    try {
      const v = JSON.parse(text) as unknown;
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, { text: string; at: number }[]>;
    } catch {
      // put aside below, never written over
    }
    quarantine('the decisions on a ticket', file, 'it is not the JSON J.O.B.S wrote');
    return {};
  };
  return {
    read: async (key) => ((await readAll())[key.toUpperCase()] ?? []).filter((x) => typeof x?.text === 'string').map((x) => x.text),
    // one at a time, and whole or not at all: two pushes at once lose no decision, and a closed window leaves no half file
    add: (key, text) =>
      (decisionWrites = decisionWrites.catch(() => undefined).then(async () => {
        const all = await readAll();
        const k = key.toUpperCase();
        if (!(all[k] ?? []).some((x) => x.text === text)) all[k] = [...(all[k] ?? []), { text, at: Date.now() }];
        await fsp.mkdir(dirname(file), { recursive: true });
        await writeAtomic('the decisions on a ticket', file, `${JSON.stringify(all, null, 2)}\n`);
      })),
    confirm: async (c) => {
      const opened = d.registry().register({
        runId: `${gateRunId(c.worktree, c.branch)}-decision`,
        step: 'push',
        repos: [{ repo: basename(c.worktree), files: [] }],
        key: c.key,
        title: `J.O.B.S: record your decision on ${c.key}?`,
        message: `The chat says you decided:\n\n"${c.text}"\n\nApprove to record it on ${c.key}: Self-Review of this and later pushes follows it where it differs from the approved plan. Decline: nothing is recorded and nothing is pushed.`,
      });
      d.needsYou?.(c.key, `${c.key}: confirm the decision the chat recorded before J.O.B.S pushes`);
      return opened.answer;
    },
  };
}

/** What the tool returns to the chat for each outcome. Plain sentences; the next step is named. */
export function describeChatPush(o: ChatPushOutcome): string {
  switch (o.status) {
    case 'pushed':
      return `Pushed ${o.branch} (${o.sha})${o.auto ? ' without a card, because Commit & Push is set to go without asking' : ' after the person said yes'}. J.O.B.S made the push itself; nothing was forced.`;
    case 'refused':
      return `Not pushed (${o.gate}): ${o.message}`;
    case 'needs-you':
      return `Not pushed (${o.gate}): ${o.message}`;
    case 'declined':
      return o.message;
  }
}

/** The tool's two actions: `guard` right after the worktree is made or reused, `push` when the work is committed. One set of ports per window, so the Self mode rounds are remembered between a refused call and the next. */
export function createChatPushTool(d: ChatPushHostDeps): (input: { worktree: string; action: 'guard' | 'send' | 'plan' | 'addressed' | 'check'; key?: string; decision?: string; items?: unknown; item?: number; summary?: string }) => Promise<string> {
  const ports = createChatPushPorts(d);
  // Per worktree, the content J.O.B.S last
  // checked and whether its lint and suites passed; a push needs them passed on the change as it is now
  const checked = new Map<string, { key: string; ok: boolean }>();
  // per worktree, the files and their lines at the last item addressed: the next item's files are what changed since
  const seen = new Map<string, Map<string, string>>();
  return async (input) => {
    // The record is found from what the call carries: the ticket key, and where the worktree's remote really points (read once, up front, so each row is written synchronously).
    const remote = d.ledger ? await realPushTarget(d.runner, input.worktree).catch(() => undefined) : undefined;
    // And the branch checked out there, which tells two chat jobs on one repo apart (each job records its pull request's head branch).
    const branch = d.ledger ? await d.runner.run('git', ['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: input.worktree }).then((r) => (r.code === 0 ? r.stdout.trim() : undefined), () => undefined) : undefined;
    const note = (step: ChatStep, status: 'running' | 'done' | 'failed', line: string, detail?: string, sameRun?: boolean): void => noteChatJob(d, { ...(input.key ? { key: input.key } : {}), ...(remote ? { remote } : {}), ...(branch ? { branch } : {}) }, step, status, line, detail, sameRun);
    // The change's content, whether committed or not: the tree of every file in the worktree (new ones too, ignored ones not), written
    // through a temporary index so the worktree's own index is never touched. Committing what was checked keeps the key.
    const contentKey = async (): Promise<string> => {
      const index = join(tmpdir(), `jobs-check-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.idx`);
      try {
        const env = { GIT_INDEX_FILE: index };
        await d.runner.run('git', ['read-tree', 'HEAD'], { cwd: input.worktree, env }).catch(() => undefined);
        const added = await d.runner.run('git', ['add', '-A'], { cwd: input.worktree, env }).catch(() => ({ code: 1, stdout: '' }));
        const tree = added.code === 0 ? await d.runner.run('git', ['write-tree'], { cwd: input.worktree, env }).catch(() => ({ code: 1, stdout: '' })) : { code: 1, stdout: '' };
        // a key that could not be made matches nothing: the push asks for the check again
        return tree.code === 0 && tree.stdout.trim() ? tree.stdout.trim() : `unknown-${Date.now()}-${Math.random()}`;
      } finally {
        await fsp.rm(index, { force: true }).catch(() => undefined);
      }
    };
    const repoChecks = await d.repoChecks?.(input.worktree, remote).catch(() => undefined);
    const hasChecks = !!repoChecks && (repoChecks.lint.length > 0 || repoChecks.tests.length > 0);
    if (input.action === 'check') {
      if (!hasChecks) {
        note('checks', 'done', "no lint or test suite is saved for this repository (J.O.B.S Setup): nothing for J.O.B.S to run");
        checked.set(input.worktree, { key: await contentKey(), ok: true });
        return 'No lint or test suite is saved for this repository in J.O.B.S Setup, so J.O.B.S ran nothing. Say so to the person; you may send.';
      }
      if (!d.checkRunner) return 'J.O.B.S cannot run the checks in this window. Tell the person.';
      const timeout = checkTimeoutMs();
      note('checks', 'running', `J.O.B.S runs ${[...repoChecks!.lint, ...repoChecks!.tests.map((t) => t.command)].map((c) => `\`${c}\``).join(', ')}`);
      const inspect = fsInspectEnv(input.worktree);
      // what is checked is the change as it is when the checks start: an edit while they run is a change since
      const startKey = await contentKey();
      const lines: string[] = [];
      let ok = true;
      for (const c of repoChecks!.lint) {
        const why = checkCommandRefusal(c) ?? commandRefusal(c, inspect);
        if (why) {
          ok = false;
          note('checks', 'failed', `lint \`${c}\`: refused (${why})`, undefined, true);
          lines.push(`lint \`${c}\`: refused (${why})`);
          continue;
        }
        const r = await d.checkRunner.run(c, input.worktree, timeout).catch((e: unknown) => ({ code: 1, output: String(e), timedOut: false, ms: 0 }));
        const passed = r.code === 0 && !r.timedOut;
        if (!passed) ok = false;
        note('checks', passed ? 'done' : 'failed', `lint \`${c}\`: ${passed ? 'passed' : r.timedOut ? 'timed out' : `failed (exit ${r.code})`}`, passed ? undefined : failureOf(r.output).slice(0, 2000), true);
        lines.push(`lint \`${c}\`: ${passed ? 'passed' : `FAILED\n${failureOf(r.output).slice(0, 1500)}`}`);
      }
      const outcomes = await runTestSuites(repoChecks!.tests, input.worktree, d.checkRunner, timeout, { parallel: tunable('tests.parallelSuites') === 1, baseline: tunable('tests.baseline') === 1, trace: d.trace });
      for (const o of outcomes) {
        if (o.status === 'failed' || o.status === 'refused') ok = false;
        note('checks', o.status === 'passed' || o.status === 'unavailable' ? 'done' : 'failed', o.status === 'unavailable' ? `${o.detail} (not run here)` : o.detail, o.status === 'failed' ? o.excerpt?.slice(0, 2000) : undefined, true);
        lines.push(`${o.detail}${o.status === 'failed' && o.excerpt ? `\n${o.excerpt.slice(0, 1500)}` : ''}`);
      }
      checked.set(input.worktree, { key: startKey, ok });
      return ok
        ? `J.O.B.S ran the repository's checks on the change as it is now, and they passed:\n${lines.join('\n')}\nCommit (with the documents) and send.`
        : `J.O.B.S ran the repository's checks, and they did not all pass:\n${lines.join('\n')}\nFix the cause (never by weakening a test or a lint rule), then call action "check" again. Nothing can be sent until they pass.`;
    }
    const match = { ...(input.key ? { key: input.key } : {}), ...(remote ? { remote } : {}), ...(branch ? { branch } : {}) };
    const ledger = d.ledger?.();
    // The plan comes first, then each item
    if (input.action === 'plan') {
      const decisions = input.key ? readPersonDecisions(input.key) : [];
      const items = planItemsOf(input.items, { ...(input.key ? { key: input.key } : {}), decisions }, ledger?.chatJobKind?.(match) === 'address');
      if (typeof items === 'string') return `Not recorded: ${items}`;
      const unread = items.flatMap((x, n) => (x.looked ?? []).filter((f) => !isFileIn(input.worktree, f)).map((f) => `item ${n + 1}: ${f}`));
      if (unread.length) return `Not recorded: these files of "looked" are not in the worktree (${unread.slice(0, 5).join('; ')}). Name the files you read, from the worktree's root.`;
      if (!ledger?.chatJobPlan?.(match, items)) return 'Not recorded: no running chat job of J.O.B.S matches this worktree (its branch or remote). Tell the person.';
      if (input.key && items.some((x) => x.because)) await d.decided?.(input.key, weighedText(items)).catch((e: unknown) => d.trace(`[jobs-chat-push] what was decided on ${input.key} was not kept: ${e instanceof Error ? e.message : String(e)}`));
      if (items.every((x) => x.reply || x.keeps !== undefined)) return `Recorded: ${items.length} item(s), and none needs a change. Commit and send nothing. Post each reply on its own thread, and after each one call jobsPushChatJob with action "addressed", the item number and one sentence of what you answered.`;
      const kept = items.filter((x) => x.keeps !== undefined);
      // the reason to answer with, for the replies (the record itself is never posted)
      const reasons = kept.length ? ` Kept on the person's decision, so reply with their reason and change nothing for: ${kept.map((x) => `item ${items.indexOf(x) + 1} (decision ${x.keeps}: ${decisions[x.keeps! - 1]!.text})`).join('; ')}.` : '';
      return `Recorded your plan: ${items.length} item(s), shown under Plan in the cockpit and queued under Address.${reasons} Address them one at a time; after each one, call jobsPushChatJob with action "addressed", the item number and one sentence of what you did: J.O.B.S records the files it changed.`;
    }
    const planned = ledger?.chatJobPlanned?.(match);
    if (input.action === 'addressed') {
      if (!planned) return 'Not recorded: record your plan first (jobsPushChatJob action "plan": one item per approved item, each with how you address it after reading the code, where, and how you verify it). Then address each item.';
      const n = Number(input.item);
      if (!Number.isInteger(n) || n < 1 || n > planned) return `Not recorded: "item" is the number of the plan item you addressed (1 to ${planned}).`;
      // what the job changed: against the pull request's pushed head (the upstream, else origin's branch), else what is not committed
      const has = async (ref: string): Promise<boolean> => (await d.runner.run('git', ['rev-parse', '--verify', '-q', ref], { cwd: input.worktree }).catch(() => ({ code: 1, stdout: '' }))).code === 0;
      const base = (await has('@{upstream}')) ? '@{upstream}' : branch && (await has(`origin/${branch}`)) ? `origin/${branch}` : 'HEAD';
      const now = numstatOf((await d.runner.run('git', ['diff', '--numstat', base], { cwd: input.worktree }).catch(() => ({ code: 1, stdout: '' }))).stdout);
      const before = seen.get(input.worktree) ?? new Map<string, string>();
      const files = now.filter((f) => before.get(f.path) !== `${f.added}/${f.removed}`);
      seen.set(input.worktree, new Map(now.map((f) => [f.path, `${f.added}/${f.removed}`])));
      if (!ledger?.chatJobAddressed?.(match, n, files, input.summary ?? '')) return 'Not recorded: no running chat job of J.O.B.S matches this worktree. Tell the person.';
      return `Recorded item ${n} as addressed (${files.length ? files.map((f) => `${f.path} +${f.added} -${f.removed}`).join(', ') : 'no file changed since the last item'}).`;
    }
    if (input.action === 'send' && planned && ledger?.chatJobChanges?.(match) === 0) return 'Not pushed: by your plan no comment needs a change, so there is nothing to send. Post the replies. If you found since that a change is needed, record the plan again with that item as "fix".';
    if (input.action === 'send' && planned === 0) return 'Not pushed: this job has no plan recorded. Record it (jobsPushChatJob action "plan"), mark each item "addressed" as you do it, then send.';
    if (input.action === 'send' && hasChecks) {
      const last = checked.get(input.worktree);
      if (!last) return 'Not pushed: J.O.B.S has not run the repository\'s checks on this change. Call jobsPushChatJob action "check" (J.O.B.S runs the lint and the test suites in this worktree), then send.';
      if (!last.ok) return 'Not pushed: the repository\'s checks did not pass when J.O.B.S last ran them. Fix the cause, call action "check" again, then send.';
      if (last.key !== (await contentKey())) return 'Not pushed: the change moved on since J.O.B.S last ran the checks. Call action "check" again on the change as it is, then send.';
    }
    if (input.action === 'guard') {
      // No matching chat job, no guard
      if (ledger?.chatJobPlanned && planned === undefined) {
        return `Not guarded: no running chat job of J.O.B.S matches this worktree (its ticket${input.key ? ` ${input.key}` : ''}, branch${branch ? ` ${branch}` : ''} or remote), so its push was left as it is. A chat job is launched from the pull request's card in the cockpit (Address the review, Resolve conflicts); for ticket work, hand the commits to the pipeline with jobsSyncPipeline, which pushes them itself. Tell the person.`;
      }
      const g = await guardWorktreePush(d.runner, input.worktree);
      // the worktree made ready is the start of the job, not a check
      note('plan', g.ok ? 'done' : 'failed', g.ok ? 'Worktree ready: the plain git push is disabled there' : `not guarded: ${g.reason}`);
      return g.ok
        ? g.already
          ? `The plain git push is already disabled in ${input.worktree}. Work leaves it only through jobsPushChatJob (action "send").`
          : `The plain git push is now disabled in ${input.worktree} (only there: your own checkout is unchanged). Next, before editing anything: read each comment and the code it points at, then record your plan with jobsPushChatJob action "plan". When the work is committed, call it with action "send": J.O.B.S checks it, asks the person, and pushes it itself.`
        : `Not guarded: ${g.reason}`;
    }
    const pushed = await pushChatJob({ ...ports, note }, {
      worktree: input.worktree,
      // "no job matches" is not "no plan is needed": the person is told, and answers
      ...(ledger?.chatJobPlanned && planned === undefined ? { caution: 'No running chat job of J.O.B.S matches this worktree, so no plan was recorded for this work.' } : {}),
      ...(input.key ? { key: input.key } : {}), ...(input.decision ? { decision: input.decision } : {}) });
    // A push after the pull request was opened is said in its description (only one J.O.B.S wrote)
    if (pushed.status !== 'pushed') return describeChatPush(pushed);
    const updated = await refreshPrDescription(
      {
        gh: (args) => d.runner.run('gh', args, { cwd: input.worktree }),
        git: (args) => d.runner.run('git', args, { cwd: input.worktree }),
        now: () => new Date(),
      },
      pushed.branch,
      input.key,
    );
    d.trace(`[jobs-chat-push] ${pushed.branch}: ${updated}`);
    return `${describeChatPush(pushed)}\nPull request description: ${updated}.`;
  };
}
