// E2 (the design notes Stage E): the local developer agent. It edits the working
// tree and nothing else:
//   plan (ticket key, or free text) -> the sidecar asks the model once for
//   structured file edits (`devagent/propose`, under the budget guard, context
//   cap and trace) -> paths checked -> one modal summary -> applied with
//   `workspace.applyEdit` (undoable) -> secret scan over the diff -> diff shown.
// Staging, committing and pushing are the human's. This file has no git port
// beyond a read-only status, and devagent/guard.test.ts fails if a commit, a
// push, a PR or a Jira/Confluence write appears anywhere in this folder.
// No `vscode` import: the host is behind the ports below.

import type { ApprovalMeta } from '../autonomy/approvals.js';
import type { BudgetLimits } from '../budget/ports.js';
import { budgetParams } from '../live/budgetParams.js';
import { contextParams } from '../live/contextParams.js';
import type { TicketSourcePort } from '../live/ports.js';
import { TICKET_KEY_RE } from '../live/ticketSource.js';
import { diffText, lineCounts } from './diff.js';
import { join, resolve, sep } from 'node:path';
import { checkEditPath, normPlanPath } from './paths.js';
import type { RepoEntry, RepoMap } from './pipeline/repos.js';
import type { GateAnswer } from './pipeline/gates.js';
import { tunable } from '../resilience/tunables.js';
import { createsOf, enrichToolset, type DevAction, type DeveloperPort, type ToolSchemaLookup, type WidenedContext } from './pipeline/developer.js';
import { actionFeedback, executeActions, type ActionPorts, type ActionReport } from './pipeline/devActions.js';
import type { FormatReport, FormatterPort } from './pipeline/formatter.js';
import type { StructuredPlan, SubPlan } from './pipeline/planContract.js';
import { territoryOf } from './conductor/territory.js';
import { testWeakenings, weakeningLines } from './pipeline/testWeakening.js';
import { contextHintFiles } from './pipeline/candidateFiles.js';
import { GitRepoFiles } from '../acceptance/wiring.js';
import { buildReviewInput } from '../review/input.js';
import { CheckoutReader } from '../review/checkout.js';

export interface DevAgentSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export interface FileChange {
  /** Workspace-relative, forward slashes. */
  path: string;
  /** Absolute path. */
  abs: string;
  /** Set only for a file of a multi-repo ticket: the repo's configured name. */
  repo?: string;
  /** `undefined` when the file is new. */
  before: string | undefined;
  after: string;
  added: number;
  removed: number;
  /** B8c (13.1): the writer deleted this file. `after` is empty. */
  deleted?: true;
}

export interface DevAgentWorkspace {
  root(): string | undefined;
  /** The workspace-relative path of the active editor's file, if any. */
  activeFile(): string | undefined;
  /** Current text of a workspace-relative file, or `undefined` when it does not exist. */
  read(rel: string): Promise<string | undefined>;
  /** Current text of a file in ANOTHER checkout (a multi-repo ticket), by that checkout's absolute root. Absent: such edits are refused. */
  readIn?(root: string, rel: string): Promise<string | undefined>;
  /** One undoable `workspace.applyEdit`, then the files are saved so the working tree has them. */
  applyAndSave(changes: FileChange[]): Promise<boolean>;
  /** Open the native diff view for each changed file. */
  showDiffs(changes: FileChange[]): Promise<void>;
}

/** Read-only: the paths `git status` lists as changed or untracked. `undefined` when it could not be read. */
export interface GitStatusPort {
  /** `cwd` (Stage W): the run's worktree instead of the window's folder. */
  changedPaths(cwd?: string): Promise<string[] | undefined>;
}

export interface DevAgentUi {
  /** The one modal question. True only for an explicit "Apply". */
  /** `meta` names which step this is, so the approval port can decide whether to ask (autonomous mode). Absent: always asks. */
  confirm(title: string, detail: string, applyLabel: string, meta?: ApprovalMeta): Promise<boolean>;
  /** A pipeline gate (one question per step across all repos). The answer can be Yes, No, a subset of repos or a revision. Absent: `confirm` is used. */
  confirmGate?(title: string, detail: string, applyLabel: string, meta: ApprovalMeta): Promise<GateAnswer>;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface DevAgentDeps {
  sidecar: DevAgentSidecar;
  storagePath: string;
  workspace: DevAgentWorkspace;
  git: GitStatusPort;
  ui: DevAgentUi;
  tickets: TicketSourcePort;
  /** Kill switch, degraded mode and the Dev-only mode lock. Returns the refusal text, or undefined. */
  gate: (needs: ('sidecar' | 'mcp')[]) => Promise<string | undefined>;
  budget?: () => BudgetLimits;
  maxContextChars?: () => number | undefined;
  trace: (line: string) => void;
  /** A ticket across several repos: the configured checkouts. With more than one, each edit's `repo` field routes it and an unconfigured one is refused. */
  repos?: () => RepoMap | undefined;
  /** B8c M1: the Developer slot (ONE runner.call). When set, it replaces the sidecar's `devagent/propose` as the writer. Absent: the sidecar path, as before. */
  proposer?: DeveloperPort;
  /** B8c M2: what executes a validated action (the tool's EXISTING live path). Absent: every action is refused, never run. */
  actionPorts?: ActionPorts;
  /** B8c M5: the formatter, run on the changed files after the edits are applied. Absent: none. */
  formatter?: FormatterPort;
  /** B8c M1: the input schemas of the toolset's tools (the catalogue holds none for contributed tools). */
  toolSchema?: ToolSchemaLookup;
  /** B8c M3: builds the widened context for the one input-completeness re-call. Absent: the shared review input builder over the run's checkouts. */
  widen?: (want: { files: string[]; diff: string }, ctx: { key: string; criteria: string[]; roots: { label?: string; root: string }[] }) => Promise<WidenedContext | undefined>;
}

/** What the Developer slot is handed for one sub-plan: the plan (for its creates), the sub-plan (items, toolset, agent, model) and the criteria. */
export interface DevSlot {
  plan: StructuredPlan;
  sub: SubPlan;
  criteria: string[];
  /** The creates the actions may carry out, when not the sub-plan's own (a merged single-writer run): by index in `plan.creates`. */
  creates?: { ref: number; create: import('./pipeline/planContract.js').PlanCreate }[];
  /** The creates already carried out in this run (by index): a create is never run twice, across writer rounds. */
  done?: Set<number>;
}

/** A plan's file path and an edit's path name the same file (separators and a leading ./ aside). */
export const samePlanPath = (a: string, b: string): boolean => normPlanPath(a) === normPlanPath(b);
/** A plan's repo and a configured repo's name are the same one, with or without the host (`acme/api` is `ghe.example.test/acme/api`). */
export function sameRepoName(a: string, b: string): boolean {
  const x = a.trim().toLowerCase().replace(/\/+$/, '');
  const y = b.trim().toLowerCase().replace(/\/+$/, '');
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

export interface DevAgentInput {
  ticketKey?: string;
  task?: string;
  /** Fenced research text (untrusted data, already capped and safety-passed) put after the ticket text in the prompt. */
  research?: string;
  /** The plan the person approved (or trusted) at Planning. The writer follows it; it goes in the prompt after the research. */
  plan?: string;
  /** A pipeline run reviews the diff at its Validation step, so the engine does not ask its own "Apply?" first. A proposal with probable secrets is
   * still asked (a guard no setting answers). Absent: the question is asked, as it is for the standalone developer agent. */
  applyApproved?: boolean;
  /** Workspace-relative files to give the model as context. */
  files?: string[];
  /** Context files in the other checkouts of a multi-repo ticket (a writer retry). */
  repoFiles?: { repo: string; path: string }[];
  /** The run's own worktree of each OTHER repo, by name. Its files are read there (the ticket's branch), not in the
   * person's checkout of it (which may be on another branch, as in a takeover). */
  repoRoots?: Record<string, string>;
  /** Multi-repo only: called once the edits are routed and checked, before anything is asked or written, with the OTHER
   * checkouts they touch. A returned text refuses the whole proposal (for example: a repo is not on its ticket branch). */
  beforeApply?: (touched: RepoEntry[]) => Promise<string | { roots: Record<string, string> } | undefined>;
  /**
   * The repo map of THIS run (the pipeline's own), or `null` for a run with one repo: its edits all go to `cwd` and an edit's `repo` field is
   * ignored. Absent (the standalone developer agent): the window's map (`deps.repos`). Before 2.4.3 a pipeline run used the window's map, built from
   * every repo in jobs.routing.repos, so an edit labelled with the run's own repo was routed to the person's checkout of it instead of the worktree.
   */
  repoMap?: RepoMap | null;
  /** C1: the pipeline gave the writer candidate files. With none readable, stop BEFORE any model request: a request with no file in front of it only ends in "proposed no edits". */
  requireFiles?: boolean;
  /** B8c: the sub-plan this writer call carries out. Absent (the standalone developer agent): no items, no tools, no creates. */
  slot?: DevSlot;
  /** Files the approved plan keeps as they are (review only). An edit to one is the person's call; refused, nothing is applied. */
  protectedFiles?: { path: string; repo?: string; why?: string }[];
  /** The folder this run works in (its worktree). Edits, context files and the status read all use it instead of the window's
   * folder, which is never touched. Needs a workspace that can `readIn`. Absent: the window's folder, as before. */
  cwd?: string;
  /** the team's parallel writers share ONE worktree on disjoint files; each work item runs in its own lane
   * (its id), so they no longer turn each other away as "already running". A run without a lane keeps the one-per-folder rule. */
  lane?: string;
}

export type DevAgentResult =
  | { kind: 'refused'; reason: string }
  | { kind: 'declined'; summary: string }
  | { kind: 'nothing'; message: string }
  | {
      kind: 'applied';
      summary: string;
      files: { path: string; added: number; removed: number; repo?: string; deleted?: true }[];
      /** Applied files `git status` shows as uncommitted. */
      uncommitted: string[];
      secrets?: { count: number; labels: string[] };
      /** B8c M2: what became of each action the Developer asked for (validated, double-checked, run by J.O.B.S). */
      actions?: ActionReport[];
      /** Refused, failed or declined actions, as one text that goes back to Development (through Self-Review). */
      actionNote?: string;
      /** B8c M5: what the formatter did on the changed files. */
      formatted?: FormatReport;
    }
  | { kind: 'error'; message: string };

interface ProposeAnswer {
  status: string;
  message?: string;
  summary?: string;
  plan?: string[];
  edits?: { path: string; content?: string; delete?: true; repo?: string }[];
  /** B8c: the Developer slot's actions, and its own words for a refusal (kept instead of the generic one). */
  actions?: DevAction[];
  own?: boolean;
  budget?: { reason?: string; incidentReport?: string | null };
  /** B7: written by the sidecar when the model failed or its answer was unreadable. */
  incidentReport?: string | null;
  incidentReportError?: string;
}

interface ScanAnswer {
  found: boolean;
  count: number;
  labels: string[];
}

export const MAX_CONTEXT_FILES = 8;
/** The most files a work item's plan names that are added whole to its writer request. */
const PLAN_FILES_MAX = 12;
export const MAX_FILE_CHARS = 40_000;

/** the model-input cap of a code writer request. `jobs.context.maxChars` (48 000 by default) cut a 112 000-character writer
 * prompt to its frame: the ticket went to 200 characters and the middle of every file was gone, so the model rightly "proposed no edits". A writer
 * gets at least `writer.promptChars`; a larger setting, or 0 (no cap), is kept. */
export function writerContextParams(read?: () => number | undefined): { maxContextChars?: number } {
  const set = contextParams(read).maxContextChars;
  if (set === 0) return { maxContextChars: 0 };
  return { maxContextChars: Math.max(set ?? 0, tunable('writer.promptChars')) };
}
export const NO_CANDIDATES_MESSAGE = 'No file to change was found for this ticket, so nothing was sent to the model. Name a file in the ticket (for example src/app.ts) or open it in the editor, then run it again.';

const NOT_PROPOSED: Record<string, string> = {
  blocked: 'A probable secret is in the task or a context file, so nothing was sent to the model.',
  model_unavailable: 'The model is not available right now. Nothing was changed.',
  unreadable: 'The model answered in a way that could not be used. Nothing was changed.',
  no_edits: 'The model proposed no edits. Nothing was changed.',
};

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function summaryText(changes: FileChange[]): string {
  return changes.map((c) => `${c.deleted ? 'delete ' : c.before === undefined ? 'new  ' : 'edit '}${c.path}  (+${c.added} -${c.removed})${c.repo ? `  in ${c.repo}` : ''}`).join('\n');
}

export class DevAgentEngine {
  /** Folders (or `''` for the window's own) with a run in flight: runs in different worktrees go side by side, one per folder. */
  private readonly running = new Set<string>();

  constructor(private readonly deps: DevAgentDeps) {}

  async run(input: DevAgentInput): Promise<DevAgentResult> {
    const slot = `${input.cwd ?? ''}${input.lane ? `#${input.lane}` : ''}`;
    if (this.running.has(slot)) return { kind: 'refused', reason: 'The developer agent is already running.' };
    this.running.add(slot);
    try {
      return await this.go(input);
    } catch (err) {
      this.deps.trace('[jobs-devagent] failed');
      const text = message(err);
      // The sidecar answered "unknown method": it is older than this extension (or, before 2.2.3, it was busy with another writer's call).
      if (/unknown method '[a-z]+\//.test(text)) return { kind: 'error', message: `${text}: the J.O.B.S sidecar did not know this call. Reload the window so the sidecar of this version starts, then resume the run.` };
      return { kind: 'error', message: text };
    } finally {
      this.running.delete(slot);
    }
  }

  private async go(input: DevAgentInput): Promise<DevAgentResult> {
    const { sidecar, storagePath, workspace, ui } = this.deps;
    const key = input.ticketKey?.trim();
    const refusal = await this.deps.gate(key ? ['sidecar', 'mcp'] : ['sidecar']);
    if (refusal) {
      this.deps.trace('[jobs-devagent] refused');
      return { kind: 'refused', reason: refusal };
    }
    const root = input.cwd ?? workspace.root();
    if (!root) return { kind: 'refused', reason: 'No workspace folder is open, so there is no working tree to edit.' };
    if (input.cwd && !workspace.readIn) return { kind: 'refused', reason: 'This host cannot read the worktree of this run, so nothing was written.' };
    // The primary checkout's files: the window's folder, or (a run in its own worktree) the worktree.
    const readPrimary = (rel: string): Promise<string | undefined> => (input.cwd ? workspace.readIn!(input.cwd, rel) : workspace.read(rel));

    // 1. The task: a ticket, or free text.
    let task = input.task?.trim() ?? '';
    if (key) {
      if (!TICKET_KEY_RE.test(key) || key === 'TASK-0000') return { kind: 'refused', reason: `${key} is not a real ticket key. Give a free-text task instead.` };
      const t = await this.deps.tickets.getTicket(key);
      task = `${key}: ${t.title}\n\n${t.description}${input.research ? `\n\n${input.research}` : ''}${input.plan ? `\n\nApproved plan (follow it; it is the person's decision):\n${input.plan}` : ''}${task ? `\n\nExtra instruction: ${task}` : ''}`;
    }
    if (!task) return { kind: 'refused', reason: 'Needs a ticket key or a task description.' };

    // 2. Context files: those named, else the active editor file.
    const wanted = [...(input.files ?? [])];
    const active = input.cwd ? undefined : workspace.activeFile();
    if (wanted.length === 0 && active) wanted.push(active);
    const files: { path: string; content: string }[] = [];
    const maxFiles = input.requireFiles ? tunable('writer.contextFiles') : MAX_CONTEXT_FILES;
    const maxChars = input.requireFiles ? tunable('writer.contextFileChars') : MAX_FILE_CHARS;
    let budget = input.requireFiles ? tunable('writer.contextTotalChars') : Number.POSITIVE_INFINITY;
    for (const raw of wanted.slice(0, maxFiles)) {
      const c = checkEditPath(root, raw);
      if (!c.ok) return { kind: 'refused', reason: c.reason };
      const content = await readPrimary(c.rel);
      if (content === undefined || budget <= 0) continue;
      const kept = content.slice(0, Math.min(maxChars, budget));
      budget -= kept.length;
      files.push({ path: c.rel, content: kept });
    }
    // A multi-repo retry: the files of the other checkouts, shown under the repo they belong to.
    const found = input.repoMap !== undefined ? (input.repoMap ?? undefined) : this.deps.repos?.();
    const map = found?.multi ? found : undefined;
    for (const rf of input.repoFiles ?? []) {
      if (!map || !workspace.readIn || files.length >= maxFiles || budget <= 0) continue;
      const entry = map.resolve(rf.repo);
      if (!entry.ok) continue;
      const at = input.repoRoots?.[entry.entry.name] ?? entry.entry.root;
      const c = checkEditPath(at, rf.path);
      if (!c.ok) continue;
      const content = await workspace.readIn(at, c.rel);
      if (content !== undefined) {
        const kept = content.slice(0, Math.min(maxChars, budget));
        budget -= kept.length;
        files.push({ path: `${entry.entry.name}: ${c.rel}`, content: kept });
      }
    }
    if (input.requireFiles && files.length === 0) {
      this.deps.trace('[jobs-devagent] no candidate files, no model request');
      return { kind: 'nothing', message: NO_CANDIDATES_MESSAGE };
    }

    // 3. The proposal. Rust checks mode, kill switch, secrets, budget and cap, and traces. with a Developer slot (`deps.proposer`) the writer is ONE runner.call instead.
    const answer: ProposeAnswer = this.deps.proposer
      ? await this.developerAnswer(input, { task, files, root, map, readPrimary })
      : await sidecar.request<ProposeAnswer>('devagent/propose', {
          storagePath,
          task,
          files,
          ...(map ? { repos: map.entries.map((e) => e.name) } : {}),
          ...budgetParams(this.deps.budget),
          ...writerContextParams(this.deps.maxContextChars),
        });
    const asked = answer.actions ?? [];
    if (answer.status === 'refused') return { kind: 'refused', reason: answer.message ?? 'The sidecar refused.' };
    if (answer.status === 'budget_stopped') {
      const report = answer.budget?.incidentReport ? ` An incident report was written to ${answer.budget.incidentReport}.` : '';
      return { kind: 'refused', reason: `The model-request budget stopped the developer agent. Raise jobs.budget.* to go on.${report}` };
    }
    if (answer.status !== 'proposed' || (!answer.edits?.length && asked.length === 0)) {
      // The writer's own words (its summary and plan) say WHY it changed nothing: a finding already fixed, a file it was not given.
      const why = answer.status === 'no_edits' && answer.summary?.trim() ? ` The writer said: ${answer.summary.trim().slice(0, 600)}${answer.plan?.length ? ` (${answer.plan.slice(0, 4).map((p) => p.trim().slice(0, 240)).join(' · ')})` : ''}` : '';
      const base = `${(answer.own ? answer.message : undefined) ?? NOT_PROPOSED[answer.status] ?? answer.message ?? 'No edits were proposed.'}${why}`;
      const report = answer.incidentReport ? ` An incident report was written to ${answer.incidentReport}.` : answer.incidentReportError ? ` The incident report could not be written: ${answer.incidentReportError}.` : '';
      return { kind: 'nothing', message: `${base}${report}` };
    }

    // 4. Every path is checked before any file is touched; one bad path refuses the whole proposal.
    const changes: FileChange[] = [];
    const touched = new Map<string, RepoEntry>();
    const rerouted: string[] = [];
    for (const e of answer.edits ?? []) {
      // A multi-repo ticket: the edit's `repo` picks the checkout. An unconfigured repo refuses the whole proposal.
      let entry: RepoEntry | undefined;
      if (map) {
        const r = map.resolve(e.repo);
        if (!r.ok) {
          this.deps.trace('[jobs-devagent] refused repo');
          const reason = `Refused, nothing was changed: ${r.reason}.`;
          ui.error(`J.O.B.S: ${reason}`);
          return { kind: 'refused', reason };
        }
        entry = r.entry;
        if (!entry.primary) touched.set(entry.name, entry);
      }
      const other = entry && !entry.primary ? entry : undefined;
      const c = checkEditPath(other ? other.root : root, e.path);
      if (!c.ok) {
        this.deps.trace('[jobs-devagent] refused path');
        return { kind: 'refused', reason: `Refused, nothing was changed: ${c.reason}.` };
      }
      if (typeof e.content !== 'string' && e.delete !== true) return { kind: 'refused', reason: `Refused, nothing was changed: the edit for ${c.rel} has no content.` };
      if (other && !workspace.readIn) {
        const reason = `Refused, nothing was changed: this host cannot read ${other.name}, so an edit there cannot be applied.`;
        ui.error(`J.O.B.S: ${reason}`);
        return { kind: 'refused', reason };
      }
      const before = other ? await workspace.readIn!(input.repoRoots?.[other.name] ?? other.root, c.rel) : await readPrimary(c.rel);
      if (e.delete === true) {
        // B8c (13.1): a delete edit. A file that is not there is already gone: not a change.
        if (before === undefined) continue;
        changes.push({ path: c.rel, abs: c.abs, ...(entry && map ? { repo: entry.name } : {}), before, after: '', deleted: true, ...lineCounts(before, '') });
        continue;
      }
      if (before === e.content) continue;
      const n = lineCounts(before ?? '', e.content as string);
      changes.push({ path: c.rel, abs: c.abs, ...(entry && map ? { repo: entry.name } : {}), before, after: e.content as string, ...n });
    }
    if (changes.length === 0 && asked.length === 0) return { kind: 'nothing', message: 'The proposed edits match what is already in the files. Nothing was changed.' };
    if (touched.size > 0 && input.beforeApply) {
      const refusal = await input.beforeApply([...touched.values()]);
      if (typeof refusal === 'string') {
        this.deps.trace('[jobs-devagent] refused repo state');
        ui.error(`J.O.B.S: ${refusal}`);
        return { kind: 'refused', reason: refusal };
      }
      // Each other repo works in its own worktree. The edits were routed against its configured folder; they land in the worktree.
      if (refusal?.roots) {
        rerouted.push(...Object.values(refusal.roots));
        for (const c of changes) {
          const wt = c.repo ? refusal.roots[c.repo] : undefined;
          if (!wt) continue;
          const checked = checkEditPath(wt, c.path);
          if (!checked.ok) return { kind: 'refused', reason: `Refused, nothing was changed: ${checked.reason}.` };
          c.abs = checked.abs;
          c.before = await workspace.readIn!(wt, c.path);
          Object.assign(c, lineCounts(c.before ?? '', c.after));
        }
        for (let i = changes.length - 1; i >= 0; i--) if (changes[i]!.before === changes[i]!.after && !changes[i]!.deleted) changes.splice(i, 1);
        if (changes.length === 0 && asked.length === 0) return { kind: 'nothing', message: 'The proposed edits match what is already in the files. Nothing was changed.' };
      }
    }

    // A run in its own worktree never writes outside it, or outside the worktrees its other repos were given just above.
    if (input.cwd) {
      const allowed = [resolve(input.cwd), ...Object.values(input.repoRoots ?? {}).map((r) => resolve(r)), ...rerouted.map((r) => resolve(r))];
      const outside = changes.filter((c) => !allowed.some((a) => resolve(c.abs) === a || resolve(c.abs).startsWith(`${a}${sep}`)));
      if (outside.length > 0) {
        this.deps.trace('[jobs-devagent] refused: an edit outside the run\'s worktrees');
        const reason = `Refused, nothing was changed: ${outside.map((c) => (c.repo ? `${c.repo}: ${c.path}` : c.path)).join(', ')} would be written outside this run's worktree (in ${outside[0]!.abs.slice(0, outside[0]!.abs.length - outside[0]!.path.length - 1)}). A run only writes in its own worktrees.`;
        ui.error(`J.O.B.S: ${reason}`);
        return { kind: 'refused', reason };
      }
    }

    // A file the plan keeps as it is (a change made by hand, to review only) is changed only on the person's word, with a guard no mode answers
    const keptBy = (c: { path: string; repo?: string }) => (input.protectedFiles ?? []).find((f) => samePlanPath(f.path, c.path) && (!f.repo || !c.repo || sameRepoName(f.repo, c.repo)));
    const kept = changes.filter((c) => keptBy(c));
    if (kept.length > 0) {
      const lines = kept.map((c) => `- ${c.repo ? `${c.repo}: ` : ''}${c.path}${keptBy(c)?.why ? ` (${keptBy(c)!.why})` : ''}`).join('\n');
      const okKept = await ui.confirm('J.O.B.S: change a file the plan keeps as it is?', `The approved plan keeps these files as they are (review only), and the writer changes them:\n${lines}\n\nApprove only if this change is meant. Refused, nothing of this proposal is applied and the writer is told why.`, 'Change it', { action: 'edit', guard: 'changes a file the plan keeps as it is' });
      if (!okKept) {
        this.deps.trace('[jobs-devagent] refused: an edit to a file the plan keeps as it is');
        const names = kept.map((c) => (c.repo ? `${c.repo}: ${c.path}` : c.path)).join(', ');
        return { kind: 'refused', reason: `Refused, nothing was changed: ${names} ${kept.length === 1 ? 'is' : 'are'} kept as ${kept.length === 1 ? 'it is' : 'they are'} by the approved plan (review only). Do not edit ${kept.length === 1 ? 'it' : 'them'}; say any defect you find in your summary, and the person decides.` };
      }
    }

    // B8c M4 (13.1): every delete passes `tests-not-weakened` (testWeakening.ts). Deleting a TEST file is held for the person with a guard no mode answers (autonomy never passes it):
    // refused unless they approve it here. (The Commit and Push question lists it again, as before.)
    const testDeletes = testWeakenings(changes.filter((c) => c.deleted).map((c) => `diff --git a/${c.path} b/${c.path}\ndeleted file mode 100644\n`).join(''));
    if (testDeletes.length > 0) {
      const okDelete = await ui.confirm('J.O.B.S: delete test file(s)?', `The writer deletes test files. J.O.B.S never does that on its own: approve only if you mean it.\n${weakeningLines(testDeletes)}`, 'Delete', { action: 'edit', guard: 'weakens or removes a test' });
      if (!okDelete) {
        this.deps.trace('[jobs-devagent] declined: the change deletes a test file');
        return { kind: 'declined', summary: answer.summary?.trim() || 'Proposed edits' };
      }
    }

    // 5. The secret scan over the resulting diff, before anything is applied, so the question can say so.
    const diff = changes.map((c) => diffText(c.path, c.before, c.after)).join('\n');
    const scan = changes.length > 0 ? await sidecar.request<ScanAnswer>('review/scanSecrets', { diff }) : { found: false, count: 0, labels: [] };
    const secrets = scan.found ? { count: scan.count, labels: scan.labels } : undefined;

    // 6. One modal question, then apply.
    const summary = answer.summary?.trim() || 'Proposed edits';
    const plan = (answer.plan ?? []).slice(0, 8).map((s, i) => `${i + 1}. ${s}`).join('\n');
    const warning = secrets
      ? `\n\nWARNING: ${secrets.count} probable secret(s) (${secrets.labels.join(', ')}) in the proposed diff. The matched text is not shown. Applying leaves them in the working tree, unstaged.`
      : '';
    const detail = `${summary}\n\n${summaryText(changes)}${plan ? `\n\nPlan:\n${plan}` : ''}\n\nThe edits go into the working tree only and can be undone in the editor. Nothing is staged, committed or pushed.${warning}`;
    const ok =
      (changes.length === 0 || (input.applyApproved && !secrets))
        ? true
        : await ui.confirm('J.O.B.S: apply developer agent edits?', detail, secrets ? 'Apply anyway' : 'Apply', {
            action: 'edit',
            ...(secrets ? { guard: 'probable secrets in the proposed diff' } : {}),
          });
    if (!ok) {
      this.deps.trace('[jobs-devagent] declined');
      return { kind: 'declined', summary };
    }
    if (changes.length > 0 && !(await workspace.applyAndSave(changes))) {
      ui.error('J.O.B.S: the editor refused the edits. Nothing was changed.');
      return { kind: 'error', message: 'The editor did not apply the edits.' };
    }

    // B8c M5 (11b): the formatter, on the CHANGED files only, after the edits are applied and before Self-Review. Its changes are part of the change.
    const formatted = await this.formatChanged(changes, root, readPrimary);
    // B8c M2: the Developer's actions, validated against the plan, double-checked through the live paths, then run BY J.O.B.S, only now that the edits stand.
    const actions = asked.length > 0 ? await this.runActions(asked, input) : undefined;
    const actionNote = actions ? actionFeedback(actions) : '';

    // 7. What the working tree shows now, and the diff.
    const status = await this.deps.git.changedPaths(input.cwd).catch(() => undefined);
    const uncommitted = status ? changes.filter((c) => !c.repo || c.repo === map?.primary.name).map((c) => c.path).filter((p) => status.some((s) => s === p || s.endsWith(`/${p}`))) : [];
    // No diff tabs, no Source Control view. The
    // changes are in the cockpit's Diff tab and in Source Control when the person looks; a run in its worktree also says nothing (its Activity does).
    if (secrets) {
      ui.warn(
        `J.O.B.S: ${secrets.count} probable secret(s) (${secrets.labels.join(', ')}) in the applied edits. They are kept in your working tree, unstaged and uncommitted, and were not reverted. Review the diff and remove them before you stage anything (Undo works in each file).`,
      );
    } else if (!input.cwd) {
      ui.info(`J.O.B.S: ${changes.length} file(s) changed in your working tree. Nothing is staged or committed; review the diff in Source Control, then continue when you are ready.`);
    }
    this.deps.trace(`[jobs-devagent] applied ${changes.length}`);
    return {
      kind: 'applied',
      summary,
      files: changes.map((c) => ({ path: c.path, added: c.added, removed: c.removed, ...(c.repo ? { repo: c.repo } : {}), ...(c.deleted ? { deleted: true as const } : {}) })),
      uncommitted,
      ...(secrets ? { secrets } : {}),
      ...(actions ? { actions } : {}),
      ...(actionNote ? { actionNote } : {}),
      ...(formatted ? { formatted } : {}),
    };
  }

  /** B8c M1: the writer as ONE runner.call. Its answer is mapped to what the engine already handles (`ProposeAnswer`); a malformed one is refused whole by the call itself. */
  private async developerAnswer(
    input: DevAgentInput,
    ctx: { task: string; files: { path: string; content: string }[]; root: string; map: RepoMap | undefined; readPrimary: (rel: string) => Promise<string | undefined> },
  ): Promise<ProposeAnswer> {
    const { workspace } = this.deps;
    const key = input.ticketKey?.trim() || 'TASK-0000';
    const slot = input.slot;
    const repoRoot = (repo: string | undefined): string | undefined => {
      const r = ctx.map && repo ? ctx.map.resolve(repo) : undefined;
      const other = r && r.ok && !r.entry.primary ? r.entry : undefined;
      return other ? (input.repoRoots?.[other.name] ?? other.root) : ctx.root;
    };
    const readAt = async (path: string, repo?: string): Promise<string | undefined> => {
      const at = repoRoot(repo);
      if (!at) return undefined;
      const c = checkEditPath(at, path);
      if (!c.ok) return undefined;
      return at === ctx.root ? ctx.readPrimary(c.rel) : workspace.readIn?.(at, c.rel);
    };
    const roots: { label?: string; root: string }[] = [{ root: ctx.root }, ...Object.entries(input.repoRoots ?? {}).map(([label, root]) => ({ label, root }))];
    const criteria = slot?.criteria ?? [];
    const widen =
      this.deps.widen !== undefined
        ? (want: { files: string[]; diff: string }) => this.deps.widen!(want, { key, criteria, roots })
        : async (want: { files: string[]; diff: string }): Promise<WidenedContext | undefined> => {
            const built = await buildReviewInput({ key, diff: want.diff, files: want.files, roots: roots.map((r) => ({ ...(r.label ? { label: r.label } : {}), reader: new CheckoutReader([r.root]) })), criteria, widen: true });
            return { files: built.sources, graph: built.graph };
          };
    // Every existing file this work item's plan names goes in whole, in its own repository, besides the ranked candidates
    const files = [...ctx.files];
    const have = new Set(files.map((f) => f.path.replace(/\\/g, '/')));
    const perFile = tunable('writer.contextFileChars');
    for (const f of (slot?.sub.items ?? []).flatMap((i) => i.files).filter((x) => !x.new).slice(0, PLAN_FILES_MAX)) {
      const r = ctx.map && f.repo ? ctx.map.resolve(f.repo) : undefined;
      const label = r && r.ok && !r.entry.primary ? `${r.entry.name}: ${f.path}` : f.path;
      if (have.has(label.replace(/\\/g, '/'))) continue;
      const content = await readAt(f.path, f.repo).catch(() => undefined);
      if (content === undefined) continue;
      have.add(label);
      files.push({ path: label, content: content.slice(0, perFile) });
    }
    if (files.length > ctx.files.length) this.deps.trace(`[jobs-devagent] writer context: +${files.length - ctx.files.length} file(s) the plan step names`);
    const out = await this.deps.proposer!.propose({
      key,
      input: {
        task: ctx.task,
        files,
        criteria,
        items: slot?.sub.items ?? [],
        ...(slot?.sub.toolset ? { toolset: enrichToolset(slot.sub.toolset, this.deps.toolSchema)! } : {}),
        ...(slot ? { creates: slot.creates ?? createsOf(slot.plan, slot.sub) } : {}),
        ...(ctx.map ? { repos: ctx.map.entries.map((e) => e.name) } : {}),
      },
      ...(slot?.sub.agent ? { agent: slot.sub.agent } : {}),
      ...(slot?.sub.model ? { model: slot.sub.model } : {}),
      exists: async (p, repo) => (await readAt(p, repo)) !== undefined,
      read: readAt,
      widen,
      // A context request in words is resolved against the primary checkout's files
      find: async (hint) => contextHintFiles(hint, await new GitRepoFiles(() => ctx.root).files().catch(() => [] as string[])),
    });
    if (out.status === 'proposed' || out.status === 'no_edits') {
      const a = out.answer;
      return { status: out.status, summary: a.summary, plan: a.plan, edits: a.edits, actions: a.actions };
    }
    const status = out.code === 'credit-cap' ? 'refused' : out.status;
    return { status, message: out.message, own: true };
  }

  /** The formatter over the changed (not deleted) files of each checkout. Never throws; the change stays as written when it fails. Re-reads what it changed. */
  private async formatChanged(changes: FileChange[], root: string, readPrimary: (rel: string) => Promise<string | undefined>): Promise<FormatReport | undefined> {
    const { formatter, workspace } = this.deps;
    if (!formatter) return undefined;
    const live = changes.filter((c) => !c.deleted);
    if (live.length === 0) return undefined;
    const groups = new Map<string, { repo?: string; list: FileChange[] }>();
    for (const c of live) {
      const at = c.abs.slice(0, c.abs.length - c.path.length - 1) || root;
      const g = groups.get(at) ?? { ...(c.repo ? { repo: c.repo } : {}), list: [] };
      g.list.push(c);
      groups.set(at, g);
    }
    const reports: FormatReport[] = [];
    for (const [at, g] of groups) {
      try {
        const rep = await formatter.format({ cwd: at, files: g.list.map((c) => c.path), ...(g.repo ? { repo: g.repo } : {}) });
        reports.push(rep);
        if (rep.status !== 'formatted') continue;
        for (const c of g.list) {
          const now = resolve(at) === resolve(root) ? await readPrimary(c.path) : await workspace.readIn?.(at, c.path);
          if (now !== undefined && now !== c.after) {
            c.after = now;
            Object.assign(c, lineCounts(c.before ?? '', now));
          }
        }
      } catch (err) {
        reports.push({ status: 'failed', files: [], note: `The formatter could not run (${message(err)}); the change stays as written.` });
      }
    }
    this.deps.trace(`[jobs-devagent] format: ${reports.map((r) => `${r.status}`).join(', ')}`);
    const done = reports.filter((r) => r.status === 'formatted');
    if (done.length > 0) return { status: 'formatted', files: done.flatMap((r) => r.files), note: done.map((r) => r.note).join(' ') };
    return reports[0];
  }

  /** The Developer's actions: validated against the sub-plan, double-checked, executed by J.O.B.S (devActions.ts). Refused without action ports. */
  private async runActions(asked: DevAction[], input: DevAgentInput): Promise<ActionReport[]> {
    const slot = input.slot;
    const key = input.ticketKey?.trim() || 'TASK-0000';
    const sub: SubPlan = slot?.sub ?? { id: 'main', dependsOn: [], agent: 'Default', model: 'Default', items: [], capabilities: [], criteria: [] };
    const ports: ActionPorts =
      this.deps.actionPorts ?? { gate: async () => ({ kind: 'refuse', reason: 'actions cannot run here: no way to run them is wired in this host' }), run: async () => ({ ok: false, text: 'no action ports' }) };
    const reports = await executeActions(asked, { territory: territoryOf(sub, this.deps.trace), creates: slot ? (slot.creates ?? createsOf(slot.plan, sub)) : [], key, ...(slot?.done ? { done: slot.done } : {}) }, ports);
    this.deps.trace(`[jobs-devagent] actions: ${reports.map((r) => r.status).join(', ')}`);
    return reports;
  }
}

/** Plain text for the command log and the LM tool answer. */
export function resultText(r: DevAgentResult): string {
  switch (r.kind) {
    case 'refused':
      return r.reason;
    case 'declined':
      return `The person declined the edits. Nothing was changed. (${r.summary})`;
    case 'nothing':
      return r.message;
    case 'error':
      return `The developer agent failed: ${r.message}`;
    case 'applied': {
      const files = r.files.map((f) => `- ${f.path} (+${f.added} -${f.removed})`).join('\n');
      const tail = r.secrets
        ? `WARNING: ${r.secrets.count} probable secret(s) (${r.secrets.labels.join(', ')}) were in the diff. The edits stay in the working tree, unstaged. Tell the person to review them.`
        : 'No probable secrets in the diff.';
      return `Applied to the working tree only (undoable in the editor), uncommitted: ${r.uncommitted.length} of ${r.files.length} file(s) show in git status.\n${files}\n${tail}\nNothing was staged or saved to history. The rest is the person's to do.`;
    }
  }
}
