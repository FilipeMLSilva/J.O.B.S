//

import { writeFileSyncResilient } from '../resilience/storage.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pickBoard } from '../inbox/board.js';
import { chooseTransition, projectOf, type TransitionMemory, type TransitionStep } from '../viewers/transitions.js';
import { readIssue } from '../live/issueShape.js';
import type { JiraPort, JiraTransition } from './types.js';
import { tickChecklist } from './checklist.js';
import { jiraWrites } from './writeFunnel.js';

export type LifecycleStep = TransitionStep;

/** Where a status stands in the usual flow: 0 not started, 1 in progress, 2 in review, 3 done. */
export type StatusLevel = 0 | 1 | 2 | 3;
const LEVEL_OF: Readonly<Record<LifecycleStep, StatusLevel>> = { start: 1, review: 2, done: 3 };

export interface IssueStatus {
  name: string;
  /** Jira's status category key: `new`, `indeterminate` or `done`. */
  category?: string;
  /** Where the project's board puts it (`boardLevel`). */
  boardLevel?: StatusLevel;
}

/** A status as a level. The category decides when it is there; a name decides between "in progress" and "in review". */
export function statusLevel(status: IssueStatus): StatusLevel {
  const name = status.name.toLowerCase();
  const cat = (status.category ?? '').toLowerCase();
  if (cat === 'done' || /^(done|closed|resolved|complete|completed|released)$/.test(name)) return 3;
  if (cat === 'new') return 0; // Jira says it has not started, whatever the name suggests ("Selected for Development")
  // A test stage comes after the review, so the ticket is already there (was: "testing" only, so "In Test"
  // read as in progress and J.O.B.S asked to move it back to review, from a status whose workflow offers no review).
  if (/review|\btest|\bqa\b|\buat\b|verif|accept/.test(name)) return 2;
  if (cat === 'indeterminate' || /progress|doing|develop|implement|started/.test(name)) return 1;
  return 0;
}

/**
 * Where the board puts a status. A status in the first column named like a review,
 * or in any column after it, is at review; one in or after the first done-like column is done. Undefined when the board does not say (no board,
 * the status in no column, or no review or done column): the status's own name and category decide, as before.
 */
export function boardLevel(statusId: string | undefined, columns: readonly { name: string; statusIds: readonly string[] }[] | undefined): StatusLevel | undefined {
  if (!statusId || !columns?.length) return undefined;
  const at = columns.findIndex((c) => c.statusIds.includes(statusId));
  if (at < 0) return undefined;
  const first = (re: RegExp): number => columns.findIndex((c) => re.test(c.name.toLowerCase()));
  const done = first(/^(done|closed|resolved|complete|completed|released)\b/);
  const review = first(/review|\btest|\bqa\b|\buat\b|verif|accept/);
  if (done >= 0 && at >= done) return 3;
  if (review >= 0 && at >= review) return 2;
  return undefined;
}

/** True when moving to `step` would be a step back or a repeat: the ticket is already there or beyond. The board's columns, when known, win. */
export function atOrPast(step: LifecycleStep, status: IssueStatus): boolean {
  return Math.max(statusLevel(status), status.boardLevel ?? 0) >= LEVEL_OF[step];
}

/**
 */
export function boardTransition(step: LifecycleStep, available: readonly JiraTransition[], columns: readonly { name: string; statusIds: readonly string[] }[] | undefined): JiraTransition | undefined {
  const want = LEVEL_OF[step];
  if (columns?.length && want >= 2) {
    const col = (t: JiraTransition): number => (t.toId ? columns.findIndex((c) => c.statusIds.includes(t.toId!)) : -1);
    const hits = available.filter((t) => boardLevel(t.toId, columns) === want).sort((a, b) => col(a) - col(b));
    if (hits.length && (hits.length === 1 || col(hits[0]!) < col(hits[1]!))) return hits[0];
  }
  const named = available.filter((t) => statusLevel({ name: t.to ?? t.name }) === want);
  return named.length === 1 ? named[0] : undefined;
}

export type StepPlan = { kind: 'skip'; reason: string } | { kind: 'move'; transition: JiraTransition; via: 'setting' | 'remembered' } | { kind: 'ask'; available: JiraTransition[] };

/** What to do for a step: nothing (already there), a transition by the configured/remembered name, or ask once. */
export function planStep(step: LifecycleStep, status: IssueStatus, available: readonly JiraTransition[], configured: Readonly<Record<string, readonly string[]>>, remembered: string | undefined): StepPlan {
  if (atOrPast(step, status)) return { kind: 'skip', reason: `already ${status.name}` };
  const picked = chooseTransition(step, available, configured, remembered);
  return picked.kind === 'matched' ? { kind: 'move', transition: picked.transition, via: picked.via } : { kind: 'ask', available: picked.available };
}

// ---------------------------------------------------------------------------------------------------------------- the comment

const STACK_TERMS =
  /\b(api|apis|sdk|json|yaml|xml|html|css|sql|regex|http|https|npm|node|typescript|javascript|python|react|kubernetes|docker|endpoint|endpoints|middleware|refactor|refactored|refactoring|commit|commits|branch|branches|pull request|pull requests|repo|repository|repositories|dependency|dependencies|function|functions|class|classes|method|methods|variable|variables|framework|backend|frontend|database|schema|config|configuration file|stack trace|exception|null|boolean|string|array|lint|linter|compile|compiled|build pipeline|ci|cd)\b/i;

/** What makes a comment unfit for a reader who is not a developer. Empty means it is plain. */
export function plainLanguageProblems(text: string): string[] {
  const out: string[] = [];
  if (/[`]/.test(text)) out.push('code quotes');
  if (/(?:^|[\s(])[\w.-]*[/\\][\w.-]+/.test(text.replace(/https?:\/\/\S+/g, ''))) out.push('a path');
  if (/\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|py|rs|go|java|kt|json|ya?ml|md|css|html|sql|sh|xml|toml|lock)\b/i.test(text)) out.push('a file name');
  if (/\b[a-z]+[A-Z][A-Za-z0-9]*\b/.test(text) || /\b[a-z0-9]+_[a-z0-9_]+\b/.test(text) || /\b(?:[A-Z][a-z0-9]+){2,}\b/.test(text) || /\b\w+\(\)/.test(text)) out.push('a code name');
  if (/\b[A-Z][A-Z0-9]+-\d+\b/.test(text)) out.push('a ticket key');
  if (/\bv?\d+\.\d+\.\d+\b/.test(text)) out.push('a version number');
  if (STACK_TERMS.test(text)) out.push(`a technical term (${STACK_TERMS.exec(text)![1]!.toLowerCase()})`);
  return out;
}

export const COMMENT_MAX_SENTENCES = 3;
export const COMMENT_MAX_CHARS = 400;

/** The model's reply as at most three sentences and 400 characters: quotes, bullets and headings removed. '' when nothing usable is left. */
export function capComment(raw: string): string {
  const flat = raw
    .replace(/^\s*["'“”]+|["'“”]+\s*$/g, '')
    .replace(/^\s*(?:#+|[-*•]|\d+[.)])\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return '';
  const sentences = flat.match(/[^.!?]+(?:[.!?]+|$)/g)?.map((s) => s.trim()).filter(Boolean) ?? [];
  let kept = sentences.slice(0, COMMENT_MAX_SENTENCES);
  while (kept.length > 1 && kept.join(' ').length > COMMENT_MAX_CHARS) kept = kept.slice(0, -1);
  const text = kept.join(' ');
  return text.length > COMMENT_MAX_CHARS ? '' : text;
}

/** The fixed plain note used when the model cannot, or its draft is not plain. The title is used only if it is plain itself. */
export function templateComment(title: string): string {
  const quoted = title.trim() && plainLanguageProblems(title).length === 0 && title.length <= 120 ? `The work "${title.trim()}" is finished.` : 'The work for this ticket is finished.';
  return `${quoted} It has been reviewed and merged, so it is now part of the main product. If something looks different from what was agreed, please say so on this ticket.`;
}

export interface MergeFacts {
  /** The pull request's title. */
  title: string;
  /** The ticket's summary. */
  summary: string;
  /** The ticket's acceptance criteria lines (from the field, the description or deduction), possibly empty. */
  acceptance: readonly string[];
}

export interface MergeCommentAsk {
  ask(vars: { PR_BLOCK: string; ACC_BLOCK: string }): Promise<{ ok: true; text: string } | { ok: false; message?: string }>;
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The 2-3 sentence comment. `source` says whether the model's words or the fixed note are used. Never throws. */
export async function draftMergeComment(ask: MergeCommentAsk | undefined, facts: MergeFacts): Promise<{ text: string; source: 'model' | 'template'; why?: string }> {
  const fallback = (why: string) => ({ text: templateComment(facts.summary || facts.title), source: 'template' as const, why });
  if (!ask) return fallback('no model available');
  try {
    const pr = `Ticket: ${clip(facts.summary, 200)}\nPull request: ${clip(facts.title, 200)}`;
    const acc = facts.acceptance.length > 0 ? facts.acceptance.slice(0, 12).map((a) => `- ${clip(a, 200)}`).join('\n') : '(none written down)';
    const r = await ask.ask({ PR_BLOCK: pr, ACC_BLOCK: acc });
    if (!r.ok) return fallback(r.message ?? 'the model did not answer');
    const text = capComment(r.text);
    if (!text) return fallback('the draft was empty or too long');
    const problems = plainLanguageProblems(text);
    if (problems.length > 0) return fallback(`the draft was not plain: ${problems.join(', ')}`);
    return { text, source: 'model' };
  } catch (err) {
    return fallback(err instanceof Error ? err.message : String(err));
  }
}

/** The acceptance criteria written under an "Acceptance Criteria" heading of a (Markdown) description. */
export function acceptanceLines(description: string): string[] {
  const lines = description.split(/\r?\n/);
  const at = lines.findIndex((l) => /acceptance\s+criteri/i.test(l));
  if (at < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (/^\s*#{1,6}\s/.test(l) && out.length > 0) break;
    const m = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(.+)$/.exec(l);
    if (m) out.push(m[1]!.trim());
  }
  return out;
}

// ----------------------------------------------------------------------------------------------------------------- memory

/**
 */
export interface LifecycleItem {
  id: string;
  kind: 'order-start' | 'offer-review' | 'decide-done';
  key: string;
  /** `owner/name#number`, as shown ('' for `order-start`, which is about a branch). */
  pr: string;
  prUrl?: string;
  /** `order-start`: the branch whose commits show the work started. */
  branch?: string;
  /** The order, in words. */
  text: string;
  /** The drafted comment (decide-done). */
  comment?: string;
  commentSource?: 'model' | 'template';
  /** The merge this decision is about (`pr@sha`). */
  mergeKey?: string;
  /** the pull request's head commit when it was offered, so "Not now" holds until the next change. */
  head?: string;
  at: number;
}

export interface LifecycleMemory {
  /** True when a comment was already left for this merge (`pr@sha`). */
  commented(mergeKey: string): boolean;
  markCommented(mergeKey: string): void;
  /** True when J.O.B.S itself opened this pull request (`owner/name#number`), so it is never offered again as an outside one. */
  openedByJobs(pr: string): boolean;
  markOpenedByJobs(pr: string): void;
  items(): LifecycleItem[];
  put(item: LifecycleItem): boolean;
  remove(id: string): void;
  /** "Not now" to moving the ticket to In Review for this PR, at this head commit ('' when the head was not known). */
  declinedAt?(pr: string): string | undefined;
  markDeclined?(pr: string, head: string): void;
}

interface Stored {
  version: 1;
  commented: Record<string, number>;
  openedByJobs: Record<string, number>;
  items: LifecycleItem[];
  /** PR (`owner/name#number`) -> the head commit at its "Not now". Absent in an older file. */
  declined?: Record<string, string>;
}

export class MemoryLifecycleMemory implements LifecycleMemory {
  protected state: Stored = { version: 1, commented: {}, openedByJobs: {}, items: [] };
  commented(k: string): boolean {
    return k in this.state.commented;
  }
  markCommented(k: string): void {
    this.state.commented[k] = Date.now();
    this.save();
  }
  openedByJobs(pr: string): boolean {
    return pr in this.state.openedByJobs;
  }
  markOpenedByJobs(pr: string): void {
    this.state.openedByJobs[pr] = Date.now();
    this.save();
  }
  items(): LifecycleItem[] {
    return [...this.state.items];
  }
  put(item: LifecycleItem): boolean {
    if (this.state.items.some((i) => i.id === item.id)) return false;
    this.state.items.push(item);
    this.save();
    return true;
  }
  remove(id: string): void {
    this.state.items = this.state.items.filter((i) => i.id !== id);
    this.save();
  }
  declinedAt(pr: string): string | undefined {
    return this.state.declined?.[pr];
  }
  markDeclined(pr: string, head: string): void {
    this.state.declined = { ...(this.state.declined ?? {}), [pr]: head };
    this.save();
  }
  protected save(): void {}
}

export const LIFECYCLE_FILE = 'jira-lifecycle.json';

/** The same, kept in J.O.B.S storage (versioned; an unreadable file is "nothing remembered"). */
export class FileLifecycleMemory extends MemoryLifecycleMemory {
  constructor(private readonly dir: string) {
    super();
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, LIFECYCLE_FILE), 'utf8')) as Partial<Stored>;
      if (raw && raw.version === 1 && raw.commented && raw.openedByJobs && Array.isArray(raw.items)) this.state = raw as Stored;
    } catch {
      // nothing remembered
    }
  }
  protected override save(): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      writeFileSyncResilient('jira lifecycle', path.join(this.dir, LIFECYCLE_FILE), JSON.stringify(this.state));
    } catch {
      // Remembering is a convenience; losing it can only repeat an offer, and every write re-checks the ticket's own status first.
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------- the service

export interface LifecycleConfig {
  /** `jobs.jira.transitions`. */
  transitions: Readonly<Record<string, readonly string[]>>;
  /** `jobs.jira.autoTransitions`. */
  autoTransitions: boolean;
}

export interface PrRef {
  /** `owner/name`, as shown. */
  repo: string;
  number: number;
  url?: string;
  title: string;
}

export interface LifecycleDeps {
  jira: JiraPort;
  config: () => LifecycleConfig;
  memory: LifecycleMemory;
  transitionMemory: TransitionMemory;
  /** The h13 path: which of these transitions means this step? Asked once; the answer is remembered. */
  /** `from`: the ticket's status now (Jira offers only the transitions out of it). */
  chooseTransition: (key: string, step: LifecycleStep, available: readonly JiraTransition[], from?: string) => Promise<string | undefined>;
  /** The summarize model; absent means the fixed note. */
  commentAsk?: MergeCommentAsk;
  /** A short line for a toast (never blocks). `needs_you` for an offer or a decision. */
  notify: (text: string, tone: 'info' | 'good_news' | 'needs_you', item?: LifecycleItem) => void;
  trace: (line: string) => void;
  now?: () => number;
  /** `jobs.jira.boardId` when set (else the project's first board), for the board's columns. */
  boardId?: () => number | undefined;
  /** The ticket moved to In Review ('pr') or Done ('closed') through J.O.B.S: its spend is summed into the local record. Never written to Jira. */
  delivered?: (key: string, step: 'pr' | 'closed') => void;
  /** The criteria of the ticket that were met. Their items in its checklist are ticked when it goes to Done. Absent: none is. */
  met?: (key: string) => readonly string[];
}

export type StepOutcome =
  | { status: 'moved'; transition: JiraTransition }
  | { status: 'already'; message: string }
  | { status: 'unknown'; message: string }
  | { status: 'error'; message: string };

export type PrOpenedOutcome = StepOutcome | { status: 'offered'; item: LifecycleItem } | { status: 'skipped'; message: string };
export type MergedOutcome = { status: 'done'; transition?: JiraTransition; comment: string; source: 'model' | 'template' } | { status: 'decision'; item: LifecycleItem } | { status: 'already'; message: string } | { status: 'error'; message: string };

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const NAME: Record<LifecycleStep, string> = { start: 'In Progress', review: 'In Review', done: 'Done' };

/** The step each order carries out. */
export const ORDER_STEP: Readonly<Record<LifecycleItem['kind'], LifecycleStep>> = { 'order-start': 'start', 'offer-review': 'review', 'decide-done': 'done' };

/** The order's name on its pill, its button and its toast: "Move to In Progress", "Move to In Review", "Move to Done". */
export function orderLabel(kind: LifecycleItem['kind']): string {
  return `Move to ${NAME[ORDER_STEP[kind]]}`;
}

export class TicketLifecycle {
  constructor(private readonly d: LifecycleDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private async statusOf(key: string): Promise<IssueStatus> {
    const issue = await this.d.jira.issue(key, ['status']);
    const f = (issue.fields && typeof issue.fields === 'object' ? issue.fields : {}) as Record<string, unknown>;
    const s = (f.status && typeof f.status === 'object' ? f.status : {}) as Record<string, unknown>;
    const cat = (s.statusCategory && typeof s.statusCategory === 'object' ? (s.statusCategory as Record<string, unknown>).key : undefined) as string | undefined;
    const level = boardLevel(typeof s.id === 'string' || typeof s.id === 'number' ? String(s.id) : undefined, await this.columnsOf(projectOf(key)));
    return { name: readIssue(issue).status, ...(typeof cat === 'string' ? { category: cat } : {}), ...(level !== undefined ? { boardLevel: level } : {}) };
  }

  private boardColumns = new Map<string, { at: number; columns?: { name: string; statusIds: string[] }[] }>();

  /** The project's board columns, read once an hour. Undefined when there is no board or it cannot be read (never fails a move). */
  private async columnsOf(project: string): Promise<{ name: string; statusIds: string[] }[] | undefined> {
    const jira = this.d.jira;
    if (!jira.boards || !jira.boardConfig) return undefined;
    const now = this.d.now?.() ?? Date.now();
    const had = this.boardColumns.get(project);
    if (had && now - had.at < 60 * 60_000) return had.columns;
    let columns: { name: string; statusIds: string[] }[] | undefined;
    try {
      const board = pickBoard(await jira.boards(project), this.d.boardId?.());
      columns = board ? (await jira.boardConfig(board.id)).columns : undefined;
    } catch (err) {
      this.d.trace(`[jobs-jira] ${project}: the board's columns could not be read (${msg(err)}); the status names decide`);
    }
    this.boardColumns.set(project, { at: now, ...(columns ? { columns } : {}) });
    return columns;
  }

  /** Never holds the move back: a checklist that could not be ticked is a line in the log. */
  private async tick(key: string, runId: string): Promise<void> {
    try {
      const items = await tickChecklist(this.d.jira, key, this.d.met?.(key) ?? [], { runId });
      if (items.length) this.d.trace(`[jobs-jira] ${key}: ticked ${items.length} item(s) of its checklist`);
    } catch (err) {
      this.d.trace(`[jobs-jira] ${key}: its checklist was not ticked (${msg(err)})`);
    }
  }

  /** Moves a ticket to the step, unless it is already there or past it. `comment` rides on the transition (and the marker with it). */
  /** `alone`: nobody is looking at this move, so a project where no transition fits gives `unknown` without the question. */
  async moveTo(key: string, step: LifecycleStep, runId: string, comment?: string, alone = false): Promise<StepOutcome> {
    let status: IssueStatus;
    let available: JiraTransition[];
    try {
      status = await this.statusOf(key);
      if (step === 'done') await this.tick(key, runId);
      if (atOrPast(step, status)) return { status: 'already', message: `${key} is already ${status.name}; nothing to move.` };
      available = await this.d.jira.transitions(key);
    } catch (err) {
      return { status: 'error', message: `Could not read ${key}: ${msg(err)}` };
    }
    const project = projectOf(key);
    const plan = planStep(step, status, available, this.d.config().transitions, this.d.transitionMemory.recall(project, step));
    let transition: JiraTransition;
    if (plan.kind === 'skip') return { status: 'already', message: `${key} is ${plan.reason}; nothing to move.` };
    if (plan.kind === 'move') transition = plan.transition;
    else {
      // read from the board each time: only a transition the person chose is remembered
      const inferred = boardTransition(step, plan.available, await this.columnsOf(project));
      if (inferred) {
        this.d.trace(`[jobs-jira] ${key} (${status.name}): '${step}' is ${inferred.name} (it leads to ${inferred.to ?? 'its status'}, the board's ${NAME[step]})`);
        transition = inferred;
      } else {
        this.d.trace(`[jobs-jira] ${key} (${status.name}): no '${step}' transition matches (Jira offers: ${plan.available.map((t) => t.name).join(', ') || 'none'}); ${alone ? 'left as it is' : 'asking once'}`);
        const name = !alone && plan.available.length > 0 ? await this.d.chooseTransition(key, step, plan.available, status.name) : undefined;
        const hit = name ? plan.available.find((t) => t.name === name) : undefined;
        if (!hit) return { status: 'unknown', message: `No transition was chosen for '${step}' on ${key}, so nothing was written. Set jobs.jira.transitions.${step}, or choose one when asked.` };
        this.d.transitionMemory.remember(project, step, hit.name);
        transition = hit;
      }
    }
    try {
      await jiraWrites(this.d.jira).transition(key, { id: transition.id }, { runId, ...(comment ? { comment } : {}) });
    } catch (err) {
      return { status: 'error', message: `Moving ${key} to ${transition.name} failed: ${msg(err)}` };
    }
    this.d.trace(`[jobs-jira] ${key} -> ${transition.name} (${step})`);
    if (step === 'review' || step === 'done') {
      try {
        this.d.delivered?.(key, step === 'review' ? 'pr' : 'closed');
      } catch {
        // the local spend record never fails a move
      }
    }
    return { status: 'moved', transition };
  }

  // ---- Start: the click is the consent ------------------------------------------------------------------------------

  start(key: string, runId: string): Promise<StepOutcome> {
    return this.moveTo(key, 'start', runId);
  }

  // ---- a pull request opened by J.O.B.S ----------------------------------------------------------------------------

  /** The sentence the PR approval carries: what happens to the pull request and the ticket after the one "yes". */
  reviewApprovalLine(key: string): string {
    return `The pull request opens as a draft (opening never merges). Once its pipelines pass it is marked ready for review (your click, or J.O.B.S with the Pull request autonomy switch), and then ${key} moves to ${this.d.config().transitions.review?.[0] ?? NAME.review} in Jira.`;
  }

  /**
   */
  async pullRequestOpenedByJobs(key: string, pr: PrRef, _runId: string): Promise<{ status: 'skipped'; message: string }> {
    this.d.memory.markOpenedByJobs(`${pr.repo}#${pr.number}`);
    return { status: 'skipped', message: `${key} moves to In Review once ${pr.repo}#${pr.number} is green and ready for review.` };
  }

  /** The Pull request autonomy switch marked J.O.B.S's green draft ready for review: the ticket moves now, no order. */
  async readyForReview(key: string, runId: string): Promise<StepOutcome> {
    return this.moveTo(key, 'review', runId);
  }

  /** True when J.O.B.S opened this pull request (`owner/name#number`): only those are marked ready by the autonomy switch. */
  openedByJobs(pr: string): boolean {
    return this.d.memory.openedByJobs(pr);
  }

  // ---- a pull request opened elsewhere, linked by key --------------------------------------------------------------

  async pullRequestSeen(key: string, pr: PrRef, runId: string, head?: string): Promise<PrOpenedOutcome> {
    const prKey = `${pr.repo}#${pr.number}`;
    const declined = this.d.memory.declinedAt?.(prKey);
    if (declined !== undefined && (head === undefined || declined === '' || declined === head)) return { status: 'skipped', message: `Not now was the answer for ${prKey}; asked again after its next change.` };
    const id = `offer-review:${key}:${prKey}`;
    if (this.d.memory.items().some((i) => i.id === id)) return { status: 'skipped', message: `${key} already has this offer.` };
    const held = this.d.memory.items().find((i) => i.kind === 'offer-review' && i.key.toUpperCase() === key.toUpperCase());
    if (held) return { status: 'skipped', message: `${key} already has its In Review order (raised by ${held.pr}); its pull requests move together.` };
    let status: IssueStatus;
    try {
      status = await this.statusOf(key);
    } catch (err) {
      return { status: 'error', message: `Could not read ${key}: ${msg(err)}` };
    }
    if (atOrPast('review', status)) return { status: 'already', message: `${key} is already ${status.name}; nothing to offer.` };
    if (this.d.config().autoTransitions) {
      const out = await this.moveTo(key, 'review', runId);
      if (out.status === 'moved') this.d.notify(`${key} moved to ${out.transition.name} because ${prKey} was opened (jobs.jira.autoTransitions is on).`, 'info');
      return out;
    }
    const item: LifecycleItem = { id, kind: 'offer-review', key, pr: prKey, ...(pr.url ? { prUrl: pr.url } : {}), ...(head ? { head } : {}), text: `Pull request #${pr.number} is open for ${key}, but Jira still says ${status.name}. Move ${key} to In Review.`, at: this.now() };
    this.d.memory.put(item);
    this.d.notify(item.text, 'needs_you', item);
    return { status: 'offered', item };
  }

  // ---- work started on a branch while Jira says not started (2026-10-27) ------------------------------------------

  /**
   * The person's branch for `key` has commits, and the ticket is theirs: if Jira still says it has not started, order "Move to In Progress"
   * (or move it, with `jobs.jira.autoTransitions`). One order per ticket; it clears itself once Jira says In Progress or beyond (`settle`).
   */
  async workStarted(key: string, branch: string, runId: string): Promise<PrOpenedOutcome> {
    const id = `order-start:${key}`;
    if (this.d.memory.items().some((i) => i.id === id)) return { status: 'skipped', message: `${key} already has this order.` };
    let status: IssueStatus;
    try {
      status = await this.statusOf(key);
    } catch (err) {
      return { status: 'error', message: `Could not read ${key}: ${msg(err)}` };
    }
    if (atOrPast('start', status)) return { status: 'already', message: `${key} is already ${status.name}; nothing to order.` };
    if (this.d.config().autoTransitions) {
      const out = await this.moveTo(key, 'start', runId);
      if (out.status === 'moved') this.d.notify(`${key} moved to ${out.transition.name} because ${branch} has commits (jobs.jira.autoTransitions is on).`, 'info');
      return out;
    }
    const item: LifecycleItem = { id, kind: 'order-start', key, pr: '', branch, text: `${branch} has commits for ${key}, but Jira still says ${status.name}. Move ${key} to In Progress.`, at: this.now() };
    this.d.memory.put(item);
    this.d.notify(item.text, 'needs_you', item);
    return { status: 'offered', item };
  }

  /**
   * An order is done when its ticket got there, whichever way (the cockpit's button, or a move in Jira itself): the In Progress and In Review
   * orders whose ticket is at or past their step are removed. A Done order stays until its note is posted (accepting it posts the note on a
   * ticket already Done). A ticket that cannot be read keeps its order. Returns how many were removed.
   */
  async settle(): Promise<number> {
    let removed = 0;
    for (const item of this.d.memory.items()) {
      if (item.kind === 'decide-done') continue;
      try {
        if (atOrPast(ORDER_STEP[item.kind], await this.statusOf(item.key))) {
          this.d.memory.remove(item.id);
          removed++;
        }
      } catch {
        // unreadable now: the order stays, and is weighed again at the next poll
      }
    }
    return removed;
  }

  // ---- a pull request merged ---------------------------------------------------------------------------------------

  async pullRequestMerged(key: string, pr: PrRef, mergeSha: string | undefined, facts: Omit<MergeFacts, 'title'>, runId: string): Promise<MergedOutcome> {
    const prKey = `${pr.repo}#${pr.number}`;
    // merged: an open "Move to In Review" for this PR is moot; "Move to Done" replaces it.
    for (const i of this.d.memory.items()) if (i.kind === 'offer-review' && i.pr === prKey) this.d.memory.remove(i.id);
    const mergeKey = `${prKey}@${mergeSha || 'merged'}`;
    if (this.d.memory.commented(mergeKey)) return { status: 'already', message: `${prKey} (${mergeSha || 'merged'}) already has its comment on ${key}.` };
    const id = `decide-done:${key}:${mergeKey}`;
    if (this.d.memory.items().some((i) => i.id === id)) return { status: 'already', message: `${key} already has this decision waiting.` };
    const draft = await draftMergeComment(this.d.commentAsk, { ...facts, title: pr.title });
    if (draft.source === 'template') this.d.trace(`[jobs-jira] merge comment for ${key}: fixed note used (${draft.why})`);
    if (this.d.config().autoTransitions) {
      const out = await this.performDone(key, draft.text, mergeKey, runId, draft.source);
      if (out.status === 'done') this.d.notify(`${key} marked Done and commented, because ${prKey} was merged (jobs.jira.autoTransitions is on).`, 'good_news');
      return out;
    }
    const item: LifecycleItem = { id, kind: 'decide-done', key, pr: prKey, ...(pr.url ? { prUrl: pr.url } : {}), text: `${prKey} was merged. Move ${key} to Done, with this note.`, comment: draft.text, commentSource: draft.source, mergeKey, at: this.now() };
    this.d.memory.put(item);
    this.d.notify(item.text, 'needs_you', item);
    return { status: 'decision', item };
  }

  /** Done + the note, once. A ticket already Done still gets the note (once); one with no usable Done transition is left alone and says so. */
  private async performDone(key: string, comment: string, mergeKey: string, runId: string, source: 'model' | 'template' = 'model'): Promise<MergedOutcome> {
    if (this.d.memory.commented(mergeKey)) return { status: 'already', message: `${key} already has the comment for ${mergeKey}.` };
    const moved = await this.moveTo(key, 'done', runId, comment);
    if (moved.status === 'moved') {
      this.d.memory.markCommented(mergeKey);
      return { status: 'done', transition: moved.transition, comment, source };
    }
    if (moved.status === 'already') {
      try {
        await jiraWrites(this.d.jira).comment(key, comment, { runId });
      } catch (err) {
        return { status: 'error', message: `The note on ${key} failed: ${msg(err)}` };
      }
      this.d.memory.markCommented(mergeKey);
      return { status: 'done', comment, source };
    }
    return { status: 'error', message: moved.message };
  }

  // ---- Move to Done from the cockpit (C2, 2026-10-20) ------------------------------------------------------------

  /** The drafted note the cockpit SHOWS before anything is posted: 3 sentences, 400 characters, plain language (a non-plain draft becomes the fixed note). Writes nothing. */
  draftDone(pr: PrRef, facts: Omit<MergeFacts, 'title'>): Promise<{ text: string; source: 'model' | 'template'; why?: string }> {
    return draftMergeComment(this.d.commentAsk, { ...facts, title: pr.title });
  }

  /**
   * The person approved this text (the draft, or their own edit, kept exactly): Done + the note, with the marker, through the same path a
   * waiting question uses. Once per merge: it is remembered under the merge commit's key and under `@merged`, so the Inbox feed will not
   * ask again, and a question the feed already raised for this PR is withdrawn.
   */
  async publishDone(key: string, pr: PrRef, mergeSha: string | undefined, comment: string, runId: string, source: 'model' | 'template' = 'model'): Promise<MergedOutcome> {
    const text = comment.trim();
    if (!text) return { status: 'error', message: 'The note is empty, so nothing was posted.' };
    const prKey = `${pr.repo}#${pr.number}`;
    const out = await this.performDone(key, text, `${prKey}@${mergeSha || 'merged'}`, runId, source);
    if (out.status === 'done' || out.status === 'already') {
      this.d.memory.markCommented(`${prKey}@merged`);
      for (const i of this.d.memory.items()) if (i.kind === 'decide-done' && i.pr === prKey) this.d.memory.remove(i.id);
    }
    return out;
  }

  // ---- what a person answers -------------------------------------------------------------------------------------

  items(): LifecycleItem[] {
    return this.d.memory.items();
  }

  /** The person carried out an order (the cockpit's "Move to ..." button). */
  async accept(id: string, runId: string, alone = false): Promise<StepOutcome | MergedOutcome> {
    const item = this.d.memory.items().find((i) => i.id === id);
    if (!item) return { status: 'error', message: 'That order is no longer waiting.' };
    if (item.kind === 'offer-review' || item.kind === 'order-start') {
      const out = await this.moveTo(item.key, ORDER_STEP[item.kind], runId, undefined, alone);
      if (out.status !== 'unknown' && out.status !== 'error') {
        this.d.memory.remove(id);
        // The ticket moved as a whole: every pull request's order for it is carried out too (an older store may hold one per PR).
        if (item.kind === 'offer-review') for (const o of this.d.memory.items()) if (o.kind === 'offer-review' && o.key.toUpperCase() === item.key.toUpperCase()) this.d.memory.remove(o.id);
      }
      return out;
    }
    const out = await this.performDone(item.key, item.comment ?? templateComment(item.key), item.mergeKey ?? item.pr, runId, item.commentSource ?? 'model');
    if (out.status === 'done' || out.status === 'already') this.d.memory.remove(id);
    return out;
  }

  /**
   * Flow carries an order out, and asks nothing. The status only: the note that goes with a Done is a text for the team, and nobody approved it, so it is not
   * posted. A project without a status for reviews: the ticket stays where it is until the pull request changes, as after "Not now".
   */
  async carry(id: string, runId: string): Promise<StepOutcome | MergedOutcome> {
    const item = this.d.memory.items().find((i) => i.id === id);
    if (!item || item.kind !== 'decide-done') {
      const out = await this.accept(id, runId, true);
      if (out.status !== 'unknown' || item?.kind !== 'offer-review') return out;
      this.decline(id);
      return { status: 'already', message: `Jira has no status for a review on ${item.key}: it stays where it is.` };
    }
    const out = await this.moveTo(item.key, 'done', runId, undefined, true);
    if (out.status !== 'unknown' && out.status !== 'error') {
      if (item.mergeKey) this.d.memory.markCommented(item.mergeKey); // the question does not come back
      this.d.memory.remove(id);
    }
    return out;
  }

  /** Revert & Let Go: every order of the ticket goes, nothing is written. Returns how many. */
  forget(key: string): number {
    const k = key.toUpperCase();
    const gone = this.d.memory.items().filter((i) => i.key.toUpperCase() === k);
    for (const i of gone) this.d.memory.remove(i.id);
    return gone.length;
  }

  /** Withdraws an item without writing (kept for a "Not now" from an older window; 2026-10-27: the cockpit, the toasts and the follow-ups list no longer offer it, an order stays until it is carried out). */
  decline(id: string): void {
    const item = this.d.memory.items().find((i) => i.id === id);
    if (item?.kind === 'decide-done' && item.mergeKey) this.d.memory.markCommented(item.mergeKey); // "no" is an answer: it must not come back
    if (item?.kind === 'offer-review') this.d.memory.markDeclined?.(item.pr, item.head ?? '');
    this.d.memory.remove(id);
  }

  /** Replaces the drafted comment with the person's own words before accepting. The plain-language rule still applies to what J.O.B.S drafts, not to what a person writes. */
  edit(id: string, comment: string): boolean {
    const item = this.d.memory.items().find((i) => i.id === id);
    if (!item || item.kind !== 'decide-done') return false;
    this.d.memory.remove(id);
    return this.d.memory.put({ ...item, comment: comment.trim() || item.comment });
  }
}

/** The first Jira-style key (upper case, like ABC-123) in a pull request's branch, else its title. A lower-case `release-2026` is not a key. */
export function ticketKeyOfPr(branch: string | undefined, title: string | undefined): string | undefined {
  const re = /\b([A-Z][A-Z0-9]+-\d+)\b/;
  const hit = re.exec(branch ?? '') ?? re.exec(title ?? '');
  return hit ? hit[1] : undefined;
}
