// The work ledger: what J.O.B.S is doing that no Jira or GitHub list shows. It feeds `buildQueue` as `RunInput[]`:
//   - ad-hoc work (a chat with no ticket yet): Running, named after its chat, one stage "Development";
//   - a ticket run (the Dev pipeline): Running "Ongoing" at the stage its progress lines parse to; at an approval gate it bumps to
//     Needs you (Needs decision / Needs HITL validation) and returns to Running when the gate clears;
//   - an agent the user dispatched (a review, a refine ...): Running with ONE word, then Needs you "<Kind> ready" until the person's
//     response clears it.
// Pure of the editor (`vscode`-free). Persistence is a port: `MemoryLedgerStore` for tests, `FileLedgerStore` for the extension.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeFileSyncResilient } from '../resilience/storage.js';
import { openSteps } from './stepDone.js';
import { ADHOC_STAGE, milestoneOf, PIPELINE_STAGES, promoteAndAssign, TAKEOVER_STAGE, type AgentKind, type PipelineStage, type RunInput } from '../queue/states.js';
import { REFINE_STAGE_LABEL, REFINE_STAGES, type RefineProfile, type RefineStage, type RefineState } from '../backlog/refineRun.js';

export type WorkKind = 'adhoc' | 'run' | 'agent';

/** A file of the change a gate asks about (Validation, Commit & Push): the decision card's +/- rows. */
export interface ChangeFile {
  repo?: string;
  path: string;
  added: number;
  removed: number;
}

/** One phase of a milestone, taken from that step's own output (plan phases, work items, checks, repos). */
/** `redone`: a failed or sent-back phase the step's next round superseded (it ran again), so it no longer holds the step open. */
export type PhaseStatus = 'queued' | 'running' | 'done' | 'failed' | 'sent-back' | 'redone';

export interface StepPhase {
  id: string;
  label: string;
  status: PhaseStatus;
  detail?: string;
  repo?: string;
  /** The writer of a work item (Development, Tests). */
  writer?: string;
  /** The fix round of an item Opus sent back (1, 2 ...). */
  round?: number;
  /** What fixes this phase, in words the writer can act on (Self-Review's findings): the Send back text when it is still open. */
  fix?: string;
}

/** One move of a run between two milestones (their labels); `back`: the run returned to an earlier one (a failure, a send-back, a rewind). */
export interface TrailMove {
  from: string;
  to: string;
  back: boolean;
  at: number;
  /** The run started again here (a resume, a rewind): what is before it is the earlier run's path. */
  restart?: boolean;
}

export interface StepProgress {
  /** A `RunStep.id`. */
  step: string;
  phases: StepPhase[];
  /** Kept from an earlier run of the ticket (this run did not redo the step): shown as such, never "open". */
  earlier?: boolean;
}

/** How much of a record's Activity is kept. */
export const LOG_MAX = 60_000;

/** A milestone of a run, fixed when the run starts. `auto`: autonomy skips its question, the step still works. */
export interface RunStep {
  id: 'checkout-pull' | 'research' | 'planning' | 'development' | 'self-review' | 'validation' | 'tests' | 'checks' | 'docs' | 'commit-push' | 'pr';
  label: string;
  auto?: boolean;
}

export interface WorkRecord {
  id: string;
  kind: WorkKind;
  title: string;
  key?: string;
  repo?: string;
  number?: number;
  /** The title of the item's own chat. */
  chat?: string;
  stage?: string;
  status: 'running' | 'waiting' | 'done' | 'failed';
  gate?: string;
  /** The question the gate asks, for the large decision in Focus. */
  gateText?: string;
  approvals?: number;
  assignee?: string;
  agent?: AgentKind;
  finished?: boolean;
  responded?: boolean;
  /** One line of what the agent produced ("3 comments drafted"), shown in Focus. */
  result?: string;
  /** The person took the job over in the chat: they drive it there (the agent assists). */
  withYou?: boolean;
  startedAt: number;
  updatedAt: number;
  log?: string;
  branch?: string;
  decisions?: string[];
  promotedFrom?: string;
  /** A promoted ticket's first worktree has taken the regular checkout's uncommitted work (done once). */
  transferred?: boolean;
  /** The +/- files of the pending gate's change (Validation, Commit & Push). */
  gateFiles?: ChangeFile[];
  /** Each repo's worktree folder for this run. */
  worktrees?: { repo: string; path: string }[];
  /** The run's milestones, fixed at start (a skipped Validation is absent). The bar is drawn from this when present. */
  steps?: RunStep[];
  /** A live action (AWS, ITSM) of this run is being checked by the Planner. The bar shows Planning working, the run's step waiting. */
  liveCheck?: { by: 'planner'; action: string; since: number };
  /** Each milestone's phases, for the Progress tab. */
  progress?: StepProgress[];
  /** The steps (`RunStep.id`) whose open phases the person confirmed as done (cockpit/stepDone.ts). A run's new milestones clear it. */
  confirmedSteps?: string[];
  /** B8d D4 (13.6): the person's own open PR names this ticket while its run is live (waiting at a gate, or working: it asks at the next gate). Adopt or Keep the run answers it. */
  outsidePr?: { repo: string; number: number };
  /** The PRs (`repo#n`) the person chose to Keep the run for: not asked again. */
  outsideKept?: string[];
  /** The run's path through its milestones: one move per stage change, in order (the Progress tab draws them as chips; Activity has one line each). */
  trail?: TrailMove[];
  /** The step (`RunStep.id`) the run just went back from: it shows red for ONE render, then grey. The next ledger write clears it. */
  backFrom?: string;
  /** The run announces its milestones (`[jobs-devagent] step <id>`): from then on only those lines (and the step-owned prefixes) move the bar, never a keyword. */
  stepped?: boolean;
  /** a review's step (REVIEW_STEPS index), moved forward by the review agent's J.O.B.S calls. */
  reviewStep?: number;
  /** A chat job's chip (CHAT_JOB_STEPS) J.O.B.S's last tool call wrote a row on. */
  chatStep?: ChatJobStep;
  /** How many items the chat job's recorded plan has (none: no plan yet). */
  chatPlanItems?: number;
  /** How many of them change the code. 0: every comment is answered without one. */
  chatPlanChanges?: number;
  /** The pull request's head branch, recorded when a chat job is dispatched: a push is matched to its job by the worktree's branch (two jobs on one repo). */
  chatBranch?: string;
  /**
   */
  head?: string;
  /** ad-hoc work promoted to this ticket and held for the person (Resume, or Don't start): what Resume carries on with. */
  promotion?: { repo: string; branch: string; base: string; title: string; dir?: string };
  /**
   * The agents' own questions (jobsAsk) open on this item, oldest first.
   * While one is open the row is Needs input, whatever else it says (a finished review, a refinement ready). Stored, so a reload still shows it.
   */
  asks?: { gateId: string; text: string; since: number; /** The window that asked it (its gate lives there). */ owner?: string }[];
  /** A ticket's refinement run (its own pipeline, never Development): the profile and the stage it is at, and how it ended. */
  refine?: RefineState;
}

/** the gate of a promotion held for the person: Resume, or Don't start. */
export const PROMOTED_GATE = 'promoted';

/** the steps of a review, as the focus bar of a reviewable item draws them. */
export const REVIEW_STEPS = ['Description & criteria', 'Check out the repos', 'Code, quality, intent, edge cases', 'Verdict', 'Validate & post'] as const;

/** The id of a review step's chip on the Progress tab, and the `StepProgress.step` its rows are stored under. */
export const reviewStepId = (n: number): string => `review-${n}`;

/**
 */
export const CHAT_JOB_STEPS: readonly { id: 'plan' | 'address' | 'checks' | 'commit' | 'push' | 'reply'; label: string }[] = [
  { id: 'plan', label: 'Plan' },
  { id: 'address', label: 'Address' },
  { id: 'checks', label: 'Checks' },
  { id: 'commit', label: 'Commit' },
  { id: 'push', label: 'Push' },
  { id: 'reply', label: 'Reply' },
];
/** Its plan has no change in it, and every item was done: nothing will be pushed. */
export const answeredOnly = (r: Pick<WorkRecord, 'chatPlanItems' | 'chatPlanChanges' | 'progress'>): boolean => !!r.chatPlanItems && r.chatPlanChanges === 0 && (r.progress?.find((p) => p.step === 'chat-address')?.phases ?? []).every((p) => p.status === 'done');
/** Where the answer to a review is: its first reading, its comments weighed against the code, and then what was decided. */
export function answerStep(r: Pick<WorkRecord, 'head' | 'chatStep' | 'chatPlanItems' | 'chatPlanChanges'>): 'research' | 'weigh' | 'change' | 'checks' | 'push' | 'reply' {
  if (!r.head) return 'research';
  if (!r.chatPlanItems) return 'weigh';
  if (r.chatPlanChanges === 0 || r.chatStep === 'reply') return 'reply';
  return r.chatStep === 'checks' ? 'checks' : r.chatStep === 'commit' || r.chatStep === 'push' ? 'push' : 'change';
}
export type ChatJobStep = (typeof CHAT_JOB_STEPS)[number]['id'];
export const chatStepId = (s: ChatJobStep): string => `chat-${s}`;

/** One item of a chat job's plan: what the approved plan asks, how it is addressed, where, and how it is verified. */
export interface ChatPlanItem {
  item: string;
  how: string;
  files?: string[];
  verify?: string;
  keeps?: number;
  /** No change is needed: it is answered. */
  reply?: true;
  because?: string;
  looked?: string[];
}

/** What a chat-job tool call carries to find its record: the ticket key, or the pull request (repo and number), or the remote address of its worktree. */
export interface ChatJobMatch {
  key?: string;
  repo?: string;
  number?: number;
  remote?: string;
  /** The branch checked out in the worktree the call is about (a push): matched against the job's recorded head branch. */
  branch?: string;
}

/** How long after a chat job ended (its push put a new head on the PR) a Reply row still lands on its record. */
export const CHAT_REPLY_AFTER_END_MS = 2 * 3_600_000;

const remoteTail = (u: string): string => u.trim().replace(/\/+$/, '').replace(/\.git$/i, '').split(/[/:]/).filter(Boolean).slice(-2).join('/').toLowerCase();

/** a ticket's review is working in its chat now (running, and heard from in the last `staleMs`): a second dispatch only switches to it. */
export function reviewInProgress(r: Pick<WorkRecord, 'status' | 'updatedAt'>, now: number, staleMs = 2 * 3_600_000): boolean {
  return r.status === 'running' && now - r.updatedAt < staleMs;
}

/** A one-line text cut at a word, with an ellipsis, never mid-word ("Post each pull re"). */
export function clipLine(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const at = cut.lastIndexOf(' ');
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:.-]+$/, '')}…`;
}

export interface LedgerStore {
  load(): WorkRecord[];
  save(records: readonly WorkRecord[]): void;
}

export class MemoryLedgerStore implements LedgerStore {
  private records: WorkRecord[] = [];
  load(): WorkRecord[] {
    return this.records.map((r) => ({ ...r }));
  }
  save(records: readonly WorkRecord[]): void {
    this.records = records.map((r) => ({ ...r }));
  }
}

export const LEDGER_FILE = 'cockpit-work.json';

export class FileLedgerStore implements LedgerStore {
  constructor(private readonly dir: string) {}
  load(): WorkRecord[] {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.dir, LEDGER_FILE), 'utf8')) as { version?: number; records?: unknown };
      return raw.version === 1 && Array.isArray(raw.records) ? (raw.records as WorkRecord[]) : [];
    } catch {
      return [];
    }
  }
  save(records: readonly WorkRecord[]): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      writeFileSyncResilient('cockpit work ledger', path.join(this.dir, LEDGER_FILE), JSON.stringify({ version: 1, records }));
    } catch {
      // The ledger is a convenience: losing it loses a row in the queue, never data.
    }
  }
}

/** The milestone each run step belongs to (Stage M). */
export const STEP_STAGE: Readonly<Record<RunStep['id'], PipelineStage>> = {
  'checkout-pull': TAKEOVER_STAGE,
  research: 'Research',
  planning: 'Planning',
  development: 'Development',
  'self-review': 'Self-Review',
  // Validation is the end of Checks
  validation: 'Checks',
  tests: 'Tests',
  checks: 'Checks',
  docs: 'Documentation',
  'commit-push': 'Commit & Push',
  pr: 'PR',
};

/** Finished and answered records stay this long, then are dropped. */
export const KEEP_FINISHED_MS = 24 * 3_600_000;
/** A finished run with steps still open waits for the person this long, then is pruned (with an Activity line, never silently). */
export const KEEP_OPEN_STEPS_MS = 30 * 24 * 3_600_000;

const iso = (ms: number): string => new Date(ms).toISOString();

/** `owner/name`, lowercased: `host/owner/name` and `owner/name` are the same repo for the ledger. */
export const repoTail = (repo: string): string => repo.trim().replace(/\/+$/, '').split('/').slice(-2).join('/').toLowerCase();
export const sameRepo = (a: string, b: string): boolean => repoTail(a) === repoTail(b);

/** Maps one line of the Dev pipeline's trace to the stage it announces. A line that announces none returns undefined.
 * The session announces every milestone itself (`[jobs-devagent] step <id>`); the older wording is still read, mapped to the nine. */
export function parseStage(line: string, explicitOnly = false): PipelineStage | undefined {
  const step = /^\[jobs-devagent\] step (checkout-pull|research|planning|development|self-review|validation|tests|checks|docs|commit-push|pr)\b/.exec(line);
  if (step) return STEP_STAGE[step[1] as RunStep['id']];
  // The Self-Review lines quote findings (they may say "test" or "commit"): they hold the bar at Self-Review.
  if (/^\[jobs-devagent\] self-review\b/.test(line)) return 'Self-Review';
  // The fetch, worktree, install and docs steps announce themselves by their own prefix (their output lines may mention "test" or "commit").
  if (/^\[jobs-devagent\] (?:install|worktree|promotion|setup)\b/.test(line)) return 'Research';
  if (/^\[jobs-devagent\] docs\b/.test(line)) return 'Documentation';
  if (explicitOnly) return undefined;
  const l = line.toLowerCase();
  if (/pipeline (?:refused branch|setup)|\bsetup\b|ticket branch|checked out/.test(l)) return 'Research';
  if (/pull request|\bpr\b opened|opening the pr|pr approval|delivered|\bpr:/.test(l)) return 'PR';
  if (/\bpush(?:ed|ing)?\b/.test(l)) return 'Commit & Push';
  if (/checker|acceptance criteri|verdict|\bverified\b/.test(l)) return 'Checks';
  if (/pipeline (?:typecheck|test|build|checks)|\btests?\b|\btypecheck\b|pipeline (?:tsc|npm|cargo)/.test(l)) return 'Checks';
  if (/\bhooks?\b|rejected by (?:a )?hook|pre-commit/.test(l)) return 'Commit & Push';
  if (/pipeline commit|committed|\bcommit(?:ting)?\b/.test(l)) return 'Commit & Push';
  if (/writ(?:e|ing|er)|proposed|edits?\b|applied/.test(l)) return 'Development';
  return undefined;
}

/** A stage is never moved back by a later, vaguer line: the bar only goes forward (a retry of Development after Checks stays at Checks). */
export function advance(current: string | undefined, next: PipelineStage, reset = false): PipelineStage {
  if (reset) return next; // an explicit revise event (below) is the one thing that sends the bar back
  const here = milestoneOf(current);
  // Checkout & Pull (a takeover run) comes before Research: an order of its own, ahead of the nine.
  const pos = (s: PipelineStage): number => (s === TAKEOVER_STAGE ? -1 : PIPELINE_STAGES.indexOf(s));
  const i = here ? pos(here) : -2;
  return i >= -1 && pos(next) < i ? here! : next;
}

/** C1 M4 (Q decision 5), Stage M: the person sent the work back (a "revise" answer to a gate, from `jobs_answerGate` or the popup). The session traces
 * exactly "[jobs-devagent] pipeline sent back for a revision" (a code revise, also "... commit sent back ...") or "[jobs-devagent] pipeline plan sent back
 * for a revision"; only those events send the bar back: to Development, or to Planning. Any other earlier-stage line still cannot move the bar back. */
export function reviseResetStage(line: string): PipelineStage | undefined {
  const t = line.trim();
  if (/^\[jobs-devagent\] pipeline plan sent back for a revision$/.test(t)) return 'Planning';
  if (/^\[jobs-devagent\] pipeline (?:commit )?sent back for a revision$/.test(t)) return 'Development';
  // Self-Review found blocking problems in J.O.B.S's own change: back to Development for them (bounded by the session).
  if (/^\[jobs-devagent\] self-review sent the change back to Development$/.test(t)) return 'Development';
  // The run was sent back to a step (the stage bar, a re-plan from the chat, work adopted from outside the pipeline).
  const back = /^\[jobs-devagent\] rewind: back to (research|planning|development|self-review|validation|tests|checks|docs)\b/.exec(t);
  if (back) return STEP_STAGE[back[1] as RunStep['id']];
  return undefined;
}

export function isReviseReset(line: string): boolean {
  return reviseResetStage(line) !== undefined;
}

export class WorkLedger {
  private records: WorkRecord[];
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly store: LedgerStore,
    private readonly now: () => number = Date.now,
    private readonly opts: { onPruned?: (line: string, record: WorkRecord) => void } = {},
  ) {
    this.records = store.load();
    this.prune();
  }

  onChange(l: () => void): { dispose(): void } {
    this.listeners.add(l);
    return { dispose: () => void this.listeners.delete(l) };
  }

  private commit(): void {
    this.store.save(this.records);
    for (const l of this.listeners) {
      try {
        l();
      } catch {
        // A listener never breaks the ledger.
      }
    }
  }

  private prune(): void {
    const t = this.now();
    const cutoff = t - KEEP_FINISHED_MS;
    const waiting = (r: WorkRecord): boolean => r.kind === 'run' && r.status === 'done' && openSteps(r).length > 0;
    const keep: WorkRecord[] = [];
    for (const r of this.records) {
      const finished = (r.status === 'done' || r.status === 'failed' || r.responded) && r.updatedAt < cutoff;
      // A finished run with steps still open waits for the person's confirmation. 2.5.0 (N3): not for ever: after 30 days it is pruned,
      // and the prune says so (an unconfirmed run never vanishes silently).
      if (finished && waiting(r)) {
        if (t - r.updatedAt < KEEP_OPEN_STEPS_MS) {
          keep.push(r);
          continue;
        }
        const names = openSteps(r).map((x) => x.label).join(', ');
        try {
          this.opts.onPruned?.(`${this.stamp(`[jobs-cockpit] ${r.key ?? r.title} was finished with steps still open (${names}) and nobody confirmed them in 30 days: it left the cockpit's list. Its pull request and branch are untouched.`)}`, { ...r });
        } catch {
          // A listener never breaks the ledger.
        }
        continue;
      }
      if (!finished) keep.push(r);
    }
    this.records = keep;
  }

  list(): WorkRecord[] {
    return this.records.map((r) => ({ ...r }));
  }

  get(id: string): WorkRecord | undefined {
    const r = this.records.find((x) => x.id === id);
    return r ? { ...r } : undefined;
  }

  /** Every appended log line carries its local time ("14:05 ..."), so Activity shows when it happened. A line that already starts with a time keeps it. */
  private stamp(line: string): string {
    if (/^\d{2}:\d{2} /.test(line)) return line;
    const d = new Date(this.now());
    const p2 = (n: number): string => String(n).padStart(2, '0');
    return `${p2(d.getHours())}:${p2(d.getMinutes())} ${line}`;
  }

  private find(id: string): WorkRecord | undefined {
    return this.records.find((r) => r.id === id);
  }

  private upsert(r: WorkRecord): WorkRecord {
    const at = this.records.findIndex((x) => x.id === r.id);
    if (at >= 0) this.records[at] = r;
    else this.records.push(r);
    return r;
  }

  // ---- ad-hoc work ---------------------------------------------------------------------------------------------------

  /** An ad-hoc chat begins: Running, named after its chat. */
  startAdhoc(id: string, chat: string, extra: { repo?: string; branch?: string; assignee?: string } = {}): WorkRecord {
    const t = this.now();
    const r = this.upsert({ ...(this.find(id) ?? {}), id, kind: 'adhoc', title: chat, chat, stage: ADHOC_STAGE, status: 'running', startedAt: this.find(id)?.startedAt ?? t, updatedAt: t, ...extra });
    this.commit();
    return { ...r };
  }

  /** the person renamed ad-hoc work (not promoted yet): its row and its chat go by the new name. False when it is not open ad-hoc work. */
  renameAdhoc(id: string, name: string): boolean {
    const r = this.find(id);
    if (!r || r.kind !== 'adhoc' || r.key || !name.trim()) return false;
    this.upsert({ ...r, title: name, chat: name, updatedAt: this.now() });
    this.commit();
    return true;
  }

  /**
   * Caveat 9: ad-hoc work waits on the person (a decision, or a validation of what it produced): its row moves to Needs you with the question.
   * `adhocResume` (the chat's next J.O.B.S call, or the agent saying it is working again) puts it back to Running.
   */
  adhocWait(id: string, kind: 'decision' | 'validation', text: string): boolean {
    const r = this.find(id);
    if (!r || r.kind !== 'adhoc' || r.status === 'done' || r.status === 'failed') return false;
    r.status = 'waiting';
    r.gate = kind === 'validation' ? 'hitl' : 'decision';
    r.gateText = text.slice(0, 400);
    r.updatedAt = this.now();
    this.commit();
    return true;
  }

  /**
   * Ad-hoc work is put away: the person closed it, or archived its chat without promoting it. It leaves Running (a done record has no queue
   * state) and is pruned like any finished record; its chat calling J.O.B.S again brings it back (`startAdhoc`). Promoted work is a ticket run
   * and is never closed here.
   */
  closeAdhoc(id: string, why: string): boolean {
    const r = this.find(id);
    if (!r || r.kind !== 'adhoc' || r.key || r.status === 'done' || r.status === 'failed') return false;
    r.status = 'done';
    delete r.gate;
    delete r.gateText;
    r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(`closed: ${why}`)}`.slice(-LOG_MAX);
    r.updatedAt = this.now();
    this.commit();
    return true;
  }

  adhocResume(id: string): boolean {
    const r = this.find(id);
    if (!r || r.kind !== 'adhoc' || r.status !== 'waiting') return false;
    r.status = 'running';
    delete r.gate;
    delete r.gateText;
    r.updatedAt = this.now();
    this.commit();
    return true;
  }

  /** The person's decision in that chat, for the log carried through a promotion. */
  noteDecision(id: string, text: string): void {
    const r = this.find(id);
    if (!r) return;
    r.decisions = [...(r.decisions ?? []), text.slice(0, 300)].slice(-40);
    r.updatedAt = this.now();
    this.commit();
  }

  noteLog(id: string, line: string): void {
    const r = this.find(id);
    if (!r) return;
    r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(line)}`.slice(-LOG_MAX);
    r.updatedAt = this.now();
    this.commit();
  }

  /** The most recently active ad-hoc record that has no ticket yet (the one a promotion applies to). */
  activeAdhoc(): WorkRecord | undefined {
    const open = this.records.filter((r) => r.kind === 'adhoc' && !r.key && r.status !== 'done' && r.status !== 'failed');
    open.sort((a, b) => b.updatedAt - a.updatedAt);
    return open[0] ? { ...open[0] } : undefined;
  }

  /** Ad-hoc work promoted to a ticket AND assigned: the record keeps everything and gains the key (see `promoteAndAssign`). */
  promote(id: string, to: { key: string; assignee: string; stage?: string }): WorkRecord | undefined {
    const r = this.find(id);
    if (!r) return undefined;
    const run = promoteAndAssign(this.toRun(r), to);
    const next: WorkRecord = { ...r, kind: 'run', key: run.key!, ...(run.assignee ? { assignee: run.assignee } : {}), ...(run.promotedFrom ? { promotedFrom: run.promotedFrom } : {}), updatedAt: this.now() };
    if (run.stage) next.stage = run.stage;
    else delete next.stage;
    this.upsert(next);
    this.commit();
    return { ...next };
  }

  /**
   */
  holdPromotion(key: string, promotion: NonNullable<WorkRecord['promotion']>): boolean {
    const r = this.runOf(key);
    if (!r) return false;
    r.status = 'waiting';
    r.gate = PROMOTED_GATE;
    r.gateText = `Promoted to ${key}. The work was done in its chat, on ${promotion.branch}. Resume runs its checks and documentation, then pushes it and opens its draft pull request; Don't start leaves ${key} as it is.`;
    r.stage = 'Commit & Push';
    r.promotion = { ...promotion };
    if (!r.branch) r.branch = promotion.branch;
    r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(`promoted to ${key}: the work was done in its chat (branch ${promotion.branch}); waiting for Resume or Don't start`)}`.slice(-LOG_MAX);
    r.updatedAt = this.now();
    this.commit();
    return true;
  }

  /** The held promotion of `key` (Resume reads it). */
  promotionOf(key: string): NonNullable<WorkRecord['promotion']> | undefined {
    const r = this.runOf(key);
    return r?.promotion ? { ...r.promotion } : undefined;
  }

  /** Resume: the run is Running again at Commit & Push. */
  startPromotion(key: string): void {
    const r = this.runOf(key);
    if (!r) return;
    r.status = 'running';
    delete r.gate;
    delete r.gateText;
    r.stage = 'Commit & Push';
    r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp('resumed: pushing the work and opening its draft pull request')}`.slice(-LOG_MAX);
    r.updatedAt = this.now();
    this.commit();
  }

  /** One line in the run's Activity that never moves the bar (a Jira move, a note). */
  logRun(key: string, line: string): void {
    const r = this.runOf(key);
    if (!r) return;
    r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(line)}`.slice(-LOG_MAX);
    r.updatedAt = this.now();
    this.commit();
  }

  /** Don't start: the ticket stays as it was created; the work leaves Needs you and Running. */
  leavePromotion(key: string): boolean {
    const r = this.runOf(key);
    if (!r || r.gate !== PROMOTED_GATE) return false;
    r.status = 'done';
    delete r.gate;
    delete r.gateText;
    delete r.promotion;
    // The person's "Don't start" is the decision that it stops here: the steps it never reached are not left open.
    if (r.steps?.length) r.confirmedSteps = [...new Set([...(r.confirmedSteps ?? []), ...r.steps.map((s) => s.id)])];
    r.result = `${key} was left as created: not started`;
    r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(`not started: ${key} stays as it was created`)}`.slice(-LOG_MAX);
    r.updatedAt = this.now();
    this.commit();
    return true;
  }

  // ---- ticket runs (the Dev pipeline) -----------------------------------------------------------------------------------

  startRun(key: string, title: string, extra: { repo?: string; assignee?: string } = {}): WorkRecord {
    const t = this.now();
    const id = `run:${key}`;
    // A promoted ad-hoc record already stands for this key: it continues as the run.
    const promoted = this.records.find((r) => r.key === key && r.kind === 'run' && r.promotedFrom);
    const base = promoted ?? this.find(id);
    const r = this.upsert({ ...(base ?? {}), id: base?.id ?? id, kind: 'run', title: base?.title ?? title, key, status: 'running', startedAt: base?.startedAt ?? t, updatedAt: t, ...extra });
    delete r.finished;
    // A run that starts again is not waiting on the gate it stopped at last time.
    delete r.gate;
    delete r.gateText;
    delete r.approvals;
    this.commit();
    return { ...r };
  }

  private runOf(key: string): WorkRecord | undefined {
    return this.records.find((r) => r.key === key && r.kind === 'run');
  }

  /** A live action of the ticket's run is being checked (`by`), or the check ended (undefined). No run: nothing to show. */
  noteLiveCheck(key: string, by: 'planner' | undefined, action = ''): void {
    const r = this.runOf(key) ?? this.records.find((x) => x.kind === 'run' && x.key?.toUpperCase() === key.toUpperCase());
    if (!r) return;
    if (by) {
      r.liveCheck = { by, action: clipLine(action, 200), since: r.liveCheck?.since ?? this.now() };
      r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(`live action checked by the Planner: ${clipLine(action, 160)}`)}`.slice(-LOG_MAX);
    } else if (r.liveCheck) delete r.liveCheck;
    else return;
    r.updatedAt = this.now();
    this.commit();
  }

  /** One trace line of the pipeline for that ticket: the stage moves forward when the line announces one. */
  noteLine(key: string, line: string): void {
    const r = this.runOf(key);
    if (!r) return;
    // The research step's per-block lines (titles, refs, sizes) stay in the console trace; the Activity tab gets only its
    // one-line summary ("Research: 3 comments, 2 links (truncated)"), and neither moves the stage bar (a title may say "test").
    if (line.startsWith('[jobs-research-block]')) return;
    const revisedTo = reviseResetStage(line);
    // Red is shown for one render: any later write clears it (a back move below sets it again).
    delete r.backFrom;
    // A phase line (`emitPhase`) and a skipped-gate line are Activity only; they say what happened, never where the bar is.
    // A re-plan, adopted work and a replaced question quote the person's words and file names: Activity only too.
    const activityOnly = line.startsWith('[jobs-devagent] phase ') || line.startsWith('[jobs-devagent] autonomous') || /^\[jobs-devagent\] (?:replan|adopted|sync|replaced)\b/.test(line);
    if (/^\[jobs-devagent\] step \w/.test(line)) r.stepped = true;
    // A run that announces its steps is moved only by them
    const stage = activityOnly ? undefined : (revisedTo ?? (line.startsWith('[jobs-research]') ? 'Research' : parseStage(line, r.stepped === true)));
    // a takeover run's setup lines (fetch, worktree, pull, install) belong to its Checkout & Pull step: only "step research" leaves it.
    const holdCheckout = milestoneOf(r.stage) === TAKEOVER_STAGE && stage === 'Research' && !/^\[jobs-devagent\] step research\b/.test(line);
    const before = milestoneOf(r.stage);
    if (stage && !holdCheckout) r.stage = advance(r.stage, stage, revisedTo !== undefined);
    const after = milestoneOf(r.stage);
    if (before && after && before !== after) this.noteMove(r, before, after);
    r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(line)}`.slice(-LOG_MAX);
    r.updatedAt = this.now();
    this.commit();
  }

  /** A stage change: one trail move and one Activity line. A move to an earlier milestone is `back`, and the step it left is the one shown red. */
  private noteMove(r: WorkRecord, from: PipelineStage, to: PipelineStage): void {
    const pos = (s: PipelineStage): number => (s === TAKEOVER_STAGE ? -1 : PIPELINE_STAGES.indexOf(s));
    const back = pos(to) < pos(from);
    r.trail = [...(r.trail ?? []), { from, to, back, at: this.now() }].slice(-60);
    if (back) {
      // `validation` shares Checks' milestone; the step on the bar is `checks`
      const id = (Object.keys(STEP_STAGE) as RunStep['id'][]).find((k) => STEP_STAGE[k] === from && k !== 'validation');
      if (id) r.backFrom = id;
    }
    r.log = `${r.log ? `${r.log}
` : ''}${this.stamp(`[jobs-cockpit] moved: ${from} to ${to}${back ? ' (back)' : ''}`)}`.slice(-LOG_MAX);
  }

  /**
   * An agent's own question is open on an item: by its record id (the chat's ad-hoc work, a dispatched agent), else the ticket's live run or agent.
   * Returns the record it was put on, or undefined when the item has no record (the question still waits in the registry and its card).
   */
  askOpen(ref: { id?: string; key?: string }, gateId: string, text: string, owner?: string): string | undefined {
    const live = (r: WorkRecord): boolean => !r.responded && r.status !== 'failed';
    const k = ref.key?.toUpperCase();
    const r =
      (ref.id ? this.find(ref.id) : undefined) ??
      (k ? [...this.records].filter((x) => x.key?.toUpperCase() === k && x.kind !== 'adhoc' && live(x)).sort((a, b) => b.updatedAt - a.updatedAt)[0] : undefined);
    if (!r) return undefined;
    r.asks = [...(r.asks ?? []).filter((a) => a.gateId !== gateId), { gateId, text: text.slice(0, 400), since: this.now(), ...(owner ? { owner } : {}) }].slice(-10);
    r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(`[jobs-ask] waiting for your answer: ${clipLine(text, 300)}`)}`.slice(-LOG_MAX);
    r.updatedAt = this.now();
    this.commit();
    return r.id;
  }

  /** The question was answered (or put aside): it leaves whichever record carried it. */
  askClose(gateId: string, how?: string): void {
    let changed = false;
    for (const r of this.records) {
      if (!r.asks?.some((a) => a.gateId === gateId)) continue;
      r.asks = r.asks.filter((a) => a.gateId !== gateId);
      if (!r.asks.length) delete r.asks;
      if (how) r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(`[jobs-ask] answered: ${clipLine(how, 300)}`)}`.slice(-LOG_MAX);
      r.updatedAt = this.now();
      changed = true;
    }
    if (changed) this.commit();
  }

  /**
   * The questions on the ledger nobody can answer any more: asked in this window and no longer pending here, or asked in a window that is gone
   * (`alive` false: it no longer refreshes its lease). They leave their rows with one Activity line. Returns how many were dropped.
   */
  dropStaleAsks(me: string, pendingHere: (gateId: string) => boolean, alive: (owner: string) => boolean): number {
    let n = 0;
    for (const r of this.records) {
      if (!r.asks?.length) continue;
      const keep = r.asks.filter((a) => (a.owner === me ? pendingHere(a.gateId) : a.owner ? alive(a.owner) : pendingHere(a.gateId)));
      if (keep.length === r.asks.length) continue;
      n += r.asks.length - keep.length;
      r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(`[jobs-ask] ${r.asks.length - keep.length === 1 ? 'a question was' : 'questions were'} closed: the window that asked ${r.asks.length - keep.length === 1 ? 'it' : 'them'} was reloaded or closed (the agent asks again if it still needs to)`)}`.slice(-LOG_MAX);
      if (keep.length) r.asks = keep;
      else delete r.asks;
      r.updatedAt = this.now();
    }
    if (n) this.commit();
    return n;
  }

  /** The run reached a human gate (an approval, or a validation): it bumps to Needs you. */
  gate(key: string, gate: 'decision' | 'hitl' | string, text: string): void {
    const r = this.runOf(key);
    if (!r) return;
    r.status = 'waiting';
    r.gate = gate;
    r.gateText = text.slice(0, 400);
    r.approvals = (r.approvals ?? 0) + 1;
    r.updatedAt = this.now();
    this.commit();
  }

  /** What a run records for the cockpit (its milestones, its worktrees, the files of the pending gate, each step's phases). Only these fields move. */
  patchRun(key: string, patch: Partial<Pick<WorkRecord, 'steps' | 'worktrees' | 'gateFiles' | 'progress'>>): void {
    const r = this.runOf(key);
    if (!r) return;
    // A run's progress replaces the steps it reports; the steps an earlier run of the
    // ticket did and this one did not redo are kept, marked as earlier
    if (patch.progress && r.progress?.length) {
      const now = new Set(patch.progress.map((p) => p.step));
      patch = { ...patch, progress: [...r.progress.filter((p) => !now.has(p.step)).map((p) => ({ ...p, earlier: true })), ...patch.progress] };
    }
    for (const k of ['steps', 'worktrees', 'gateFiles', 'progress'] as const) {
      if (!(k in patch)) continue;
      const v = patch[k];
      if (v === undefined) delete r[k];
      else (r as unknown as Record<string, unknown>)[k] = v;
    }
    // A run's milestones are set when it starts: what the person confirmed belonged to the run before. its path (the trail) is kept, a new
    // run is one more move on it
    if ('steps' in patch) {
      delete r.confirmedSteps;
      if (r.trail?.length) r.trail = [...r.trail, { from: r.trail[r.trail.length - 1]!.to, to: r.trail[r.trail.length - 1]!.to, back: false, at: this.now(), restart: true }].slice(-60);
    }
    delete r.backFrom;
    r.updatedAt = this.now();
    this.commit();
  }

  /** The person confirmed these steps of the ticket's run as done, open phases and all. Returns false when there is no run. */
  confirmSteps(key: string, steps: readonly string[], why: string): boolean {
    const r = this.runOf(key) ?? this.records.find((x) => x.kind === 'run' && x.key?.toUpperCase() === key.toUpperCase());
    if (!r || !steps.length) return false;
    r.confirmedSteps = [...new Set([...(r.confirmedSteps ?? []), ...steps])];
    r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(`[jobs-cockpit] confirmed done by you: ${why}`)}`.slice(-LOG_MAX);
    r.updatedAt = this.now();
    this.commit();
    return true;
  }

  /** Has an item with this id been recorded (a chat's first turn is the one that is not)? */
  has(id: string): boolean {
    return this.find(id) !== undefined;
  }

  /** ad-hoc work was promoted to this ticket and its first worktree has not taken the folder's uncommitted work yet. */
  promotionPending(key: string): boolean {
    const r = this.runOf(key);
    return Boolean(r?.promotedFrom) && r?.transferred !== true;
  }

  markTransferred(key: string): void {
    const r = this.runOf(key);
    if (!r) return;
    r.transferred = true;
    r.updatedAt = this.now();
    this.commit();
  }

  /** The run stopped on something only the person can settle (a diverged branch, a patch that does not apply): that ticket's row bumps to Needs you. */
  needsYou(key: string, text: string): void {
    const r = this.runOf(key);
    if (!r) return;
    r.status = 'waiting';
    r.gate = 'hitl';
    r.gateText = text.slice(0, 400);
    delete r.approvals;
    r.updatedAt = this.now();
    this.commit();
  }

  /** the run STOPPED on something only the person can decide (`stopNeedsYou`): Needs you, at the stage it stopped in, with why.
   * It is Running again only when the run goes on (`startRun`: Resume, Start, or the chat running it again). */
  stopped(key: string, text: string): void {
    const r = this.runOf(key);
    if (!r) return;
    r.status = 'waiting';
    r.gate = 'stopped';
    r.gateText = text.slice(0, 400);
    delete r.approvals;
    r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(`[jobs-devagent] stopped${r.stage ? ` at ${r.stage}` : ''}, waiting for you: ${clipLine(text, 300)}`)}`.slice(-LOG_MAX);
    r.updatedAt = this.now();
    this.commit();
  }

  /** One gate cleared. The run is back to Running only when NONE is pending (the user's 2026-10-19 answer, F4): with two approvals
   * waiting it stays Needs you, with the count left on the badge, until the last one is answered. */
  clearGate(key: string): void {
    const r = this.runOf(key);
    if (!r || r.status !== 'waiting') return;
    const left = Math.max(0, (r.approvals ?? 1) - 1);
    if (left > 0) r.approvals = left;
    else {
      r.status = 'running';
      delete r.gate;
      delete r.gateText;
      delete r.approvals;
    }
    r.updatedAt = this.now();
    this.commit();
  }

  finishRun(key: string, ok: boolean): void {
    const r = this.runOf(key);
    if (!r) return;
    r.status = ok ? 'done' : 'failed';
    delete r.gate;
    delete r.gateText;
    delete r.approvals;
    r.updatedAt = this.now();
    this.commit();
  }

  /** an open pull request of mine names this ticket, so the work is delivered, wherever it was finished (the pipeline, or by hand
   * in its Dev chat after a run stopped). A run record that is not live any more (failed, or quiet for over `staleMs`) is synced to it: done, at the PR
   * milestone, with one Activity line. A live run is left alone. Returns whether anything changed. */
  deliveredOutside(key: string, pr: { repo: string; number: number; headRef?: string }, staleMs = 2 * 3_600_000): boolean {
    const r = this.runOf(key);
    const tag = `${pr.repo}#${pr.number}`;
    const why = (reason: string): boolean => (this.onTrace?.(`[jobs-cockpit] deliveredOutside: ${key} ${tag}: left alone (${reason})`), false);
    if (!r) return why('no run record');
    if (r.status === 'done') return why('the run is already done');
    // A pull
    // request from the branch of the run's own worktree is the run's delivery; the run goes on (or stays stopped) and asks its own questions
    const slug = pr.headRef?.replace(/[\\/]+/g, '-');
    if (slug && (r.worktrees ?? []).some((w) => w.path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() === slug)) return why('it is the run\'s own pull request (its worktree\'s branch)');
    const stale = this.now() - r.updatedAt > staleMs;
    // B8d D4 (13.6, use case 2): a live run is never adopted or skipped silently. Waiting at a gate (not stopped): Needs you asks Adopt / Keep the run; working: it asks at its next gate.
    const orphan = r.promotedFrom !== undefined && !r.stage && r.gate !== PROMOTED_GATE;
    const live = !orphan && ((r.status === 'waiting' && r.gate !== undefined && r.gate !== 'stopped' && r.gate !== PROMOTED_GATE) || (r.status === 'running' && !stale));
    if (live && !(r.outsideKept ?? []).includes(tag)) {
      const first = r.outsidePr?.repo !== pr.repo || r.outsidePr?.number !== pr.number;
      r.outsidePr = { repo: pr.repo, number: pr.number };
      if (first) {
        r.updatedAt = r.status === 'running' ? r.updatedAt : this.now();
        this.commit();
      }
      this.onTrace?.(`[jobs-cockpit] deliveredOutside: ${key} ${tag}: the run is ${r.status === 'waiting' ? 'waiting at a gate' : 'working'}; ${r.status === 'waiting' ? 'asks you now (Adopt / Keep the run)' : 'asks at its next gate'}`);
      return false;
    }
    if (live) return why('you chose to keep the run for this PR');
    const orphanPromotion = r.promotedFrom !== undefined && !r.stage && r.gate !== PROMOTED_GATE;
    // A stopped run whose work was then finished by hand (its PR is open) is settled by that PR too.
    if (r.status !== 'failed' && r.gate !== 'stopped' && !stale && !orphanPromotion) return false;
    r.status = 'done';
    r.stage = 'PR';
    delete r.gate;
    delete r.gateText;
    delete r.approvals;
    const line = `[jobs-devagent] synced: ${pr.repo}#${pr.number} is open for ${key}, so the work is delivered (finished outside the pipeline run)`;
    r.result = `PR ${pr.repo}#${pr.number} is open`;
    r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(line)}`.slice(-LOG_MAX);
    r.updatedAt = this.now();
    this.commit();
    return true;
  }

  /**
   */
  closedOutside(key: string, status: string, staleMs = 2 * 3_600_000): string[] {
    const k = key.toUpperCase();
    const now = this.now();
    const out: string[] = [];
    for (const r of this.records) {
      if (r.key?.toUpperCase() !== k || (r.kind !== 'run' && r.kind !== 'agent')) continue;
      if (r.status === 'running' && now - r.updatedAt <= staleMs) continue;
      const open = r.kind === 'run' && r.status === 'done' ? openSteps(r) : [];
      const settled = r.kind === 'agent' ? r.responded === true || r.status === 'failed' : (r.status === 'done' && open.length === 0) || r.status === 'failed';
      if (settled) continue;
      if (r.kind === 'run') {
        const left = openSteps({ ...r, status: 'done' });
        if (left.length) r.confirmedSteps = [...new Set([...(r.confirmedSteps ?? []), ...left.map((x) => x.id)])];
      } else {
        r.finished = true;
        r.responded = true;
      }
      r.status = 'done';
      delete r.gate;
      delete r.gateText;
      delete r.approvals;
      delete r.outsidePr;
      r.result = `The ticket is ${status}`;
      r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(`[jobs-cockpit] synced: ${key} is ${status} on the board, so its work is over; this record is settled (nothing was undone)`)}`.slice(-LOG_MAX);
      r.updatedAt = now;
      out.push(r.id);
    }
    if (out.length) this.commit();
    return out;
  }

  /** Called for the trace lines of the delivered-outside decisions (Activity). */
  onTrace?: (line: string) => void;

  /** B8d D4 (13.6): Adopt. The person's click: the ticket is delivered by that PR, the pending gate is closed, the worktree is kept. Returns false when there is nothing to adopt. */
  adoptOutside(key: string): boolean {
    const r = this.runOf(key);
    if (!r?.outsidePr || r.status === 'done') return false;
    const tag = `${r.outsidePr.repo}#${r.outsidePr.number}`;
    r.status = 'done';
    r.stage = 'PR';
    delete r.gate;
    delete r.gateText;
    delete r.approvals;
    delete r.outsidePr;
    r.result = `PR ${tag} is open`;
    r.log = `${r.log ? `${r.log}
` : ''}${this.stamp(`[jobs-devagent] ${tag} was adopted by you as the delivery of ${key} (finished outside the pipeline run); the run's worktree is kept`)}`.slice(-LOG_MAX);
    r.updatedAt = this.now();
    this.commit();
    return true;
  }

  /** B8d D4 (13.6): Keep the run. The question goes away and is not asked again for that PR. */
  keepOutside(key: string): boolean {
    const r = this.runOf(key);
    if (!r?.outsidePr) return false;
    r.outsideKept = [...new Set([...(r.outsideKept ?? []), `${r.outsidePr.repo}#${r.outsidePr.number}`])];
    delete r.outsidePr;
    r.log = `${r.log ? `${r.log}
` : ''}${this.stamp(`[jobs-cockpit] you kept the run for ${key}; the pull request is not adopted`)}`.slice(-LOG_MAX);
    r.updatedAt = this.now();
    this.commit();
    return true;
  }

  /**
   * B7b (13.6): "Attach PR", the person's explicit act: an open (or merged) pull request of theirs is attached to a ticket so it shows as delivered, also
   * when there is no run record at all (work done wholly by hand) or the run is waiting at a gate. A run that is working right now (running, quiet for less than
   * `staleMs`) is refused: the pipeline would overwrite it. Idempotent for the same pull request.
   */
  attachPr(key: string, pr: { repo: string; number: number }, staleMs = 2 * 3_600_000): { ok: true; already: boolean } | { ok: false; reason: 'running' } {
    const t = this.now();
    const r = this.runOf(key);
    const tag = `${pr.repo}#${pr.number}`;
    if (r && r.status === 'running' && t - r.updatedAt <= staleMs) return { ok: false, reason: 'running' };
    if (r && r.status === 'done' && r.stage === 'PR' && r.result === `PR ${tag} is open`) return { ok: true, already: true };
    const line = this.stamp(`[jobs-devagent] ${tag} was attached to ${key} by hand, so the work is delivered (finished outside the pipeline run)`);
    const rec = r ?? this.upsert({ id: `run:${key}`, kind: 'run', title: key, key, status: 'done', startedAt: t, updatedAt: t });
    rec.status = 'done';
    rec.stage = 'PR';
    delete rec.gate;
    delete rec.gateText;
    delete rec.approvals;
    rec.result = `PR ${tag} is open`;
    rec.log = `${rec.log ? `${rec.log}\n` : ''}${line}`.slice(-LOG_MAX);
    rec.updatedAt = t;
    this.commit();
    return { ok: true, already: false };
  }

  // ---- dispatched agents --------------------------------------------------------------------------------------------------

  agentId(agent: AgentKind, ref: { key?: string; repo?: string; number?: number }): string {
    return `agent:${agent}:${ref.key ?? `${ref.repo}#${ref.number}`}`;
  }

  // ---- the refinement pipeline (backlog/refineRun.ts) ------------------------------------------------------------------------

  /** A refinement run starts on a ticket (or starts again): its row is Running at Context, in the ticket's chat. Returns its record id. */
  startRefine(key: string, profile: RefineProfile, title: string, chat?: string): string {
    const id = this.agentId('refine', { key });
    const t = this.now();
    const was = this.find(id);
    const live = was && was.status === 'running' && !was.responded;
    const line = this.stamp(`[jobs-refine] the ${profile === 'dev' ? 'technical' : 'business'} refinement of ${key} ${live ? 'goes on' : 'starts'}: Context`);
    const { finished: _f, responded: _r, result: _res, gate: _g, gateText: _gt, ...rest } = was ?? ({} as Partial<WorkRecord>);
    this.upsert({ ...rest, id, kind: 'agent', agent: 'refine', key, title: was?.title ?? title, ...(chat ? { chat } : was?.chat ? { chat: was.chat } : {}), status: 'running', startedAt: live ? was!.startedAt : t, updatedAt: t, refine: { profile, stage: live && was?.refine ? was.refine.stage : 'context' }, log: `${was?.log ? `${was.log}\n` : ''}${line}`.slice(-LOG_MAX), ...(live ? {} : { progress: [], trail: [] }) });
    if (!live) this.refineRow(this.find(id)!, 'context', `Gather ${key}, its comments and links, and the handoff's research`);
    this.commit();
    return id;
  }

  /**
   * Each stage line is a row of its stage on the Progress
   * tab. What came before is done; the new row is at work. A long line is its first sentence, the rest its detail.
   */
  private refineRow(r: WorkRecord, stage: RefineStage, line: string, status: PhaseStatus = 'running', detail?: string): void {
    const at = REFINE_STAGES.indexOf(stage);
    // every row still at work is done once the refinement moves, wherever it moves (a stage gone back to leaves no later row running)
    const prog = (r.progress ?? []).map((e) => ({ ...e, phases: e.phases.map((p): StepPhase => (p.status === 'running' ? { ...p, status: 'done' } : p)) }));
    let entry = prog.find((e) => e.step === stage);
    if (!entry) {
      entry = { step: stage, phases: [] };
      prog.push(entry);
    }
    const text = line.replace(/^\[jobs-[a-z-]+\]\s*/, '').trim();
    const cut = text.length > 120 ? (/^.{30,118}?[.!?](?=\s)/.exec(text)?.[0] ?? `${text.slice(0, 110).replace(/\s+\S*$/, '')}…`) : text;
    const rest = text.length > 120 ? text.slice(cut.replace(/…$/, '').length).trim() : '';
    const more = [rest, detail].filter(Boolean).join('\n\n');
    entry.phases = [...entry.phases, { id: `${stage}:${entry.phases.length + 1}`, label: cut, status, ...(more ? { detail: more } : {}) }].slice(-40);
    const prev = r.refine?.stage;
    if (prev && prev !== stage) r.trail = [...(r.trail ?? []), { from: REFINE_STAGE_LABEL[prev], to: REFINE_STAGE_LABEL[stage], back: REFINE_STAGES.indexOf(prev) > at, at: this.now() }].slice(-60);
    r.progress = prog;
  }

  /** The ticket's refinement moves to `stage` (with one Activity line). No refinement running: nothing changes. */
  refineStage(key: string, stage: RefineStage, line?: string): boolean {
    const r = this.find(this.agentId('refine', { key }));
    if (!r?.refine || r.status !== 'running') return false;
    if (r.refine.stage === stage && !line) return true;
    this.refineRow(r, stage, line ?? REFINE_STAGE_LABEL[stage]);
    r.refine = { ...r.refine, stage };
    r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(`[jobs-refine] ${REFINE_STAGE_LABEL[stage]}${line ? `: ${clipLine(line, 300)}` : ''}`)}`.slice(-LOG_MAX);
    r.updatedAt = this.now();
    this.commit();
    return true;
  }

  /** The ticket's refinement at its stage, when one runs. */
  refineOf(key: string): RefineState | undefined {
    const r = this.find(this.agentId('refine', { key }));
    return r?.refine && r.status === 'running' ? { ...r.refine } : undefined;
  }

  /**
   * The refinement ended. Posted, or ended on purpose without a post: the person has nothing left to do there, so the row leaves the queue (the
   * ticket shows what Jira says). Failed: Needs you, Stopped, with why.
   */
  finishRefine(key: string, outcome: NonNullable<RefineState['outcome']>, result: string): void {
    const r = this.find(this.agentId('refine', { key }));
    if (!r) return;
    const ended = outcome === 'posted' ? 'Posted on the ticket' : outcome === 'failed' ? 'The refinement failed' : 'Ended without a post';
    this.refineRow(r, outcome === 'posted' ? 'post' : (r.refine?.stage ?? 'post'), ended, outcome === 'failed' ? 'failed' : 'done', result);
    // nothing of a finished refinement is still at work
    r.progress = r.progress?.map((e) => ({ ...e, phases: e.phases.map((p): StepPhase => (p.status === 'running' ? { ...p, status: 'done' } : p)) }));
    r.refine = { ...(r.refine ?? { profile: 'dev', stage: 'post' }), outcome };
    r.result = result.slice(0, 200);
    r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(`[jobs-refine] ${outcome === 'posted' ? 'posted' : outcome === 'failed' ? 'failed' : 'ended without a post'}: ${clipLine(result, 300)}`)}`.slice(-LOG_MAX);
    if (outcome === 'failed') {
      r.status = 'waiting';
      r.gate = 'stopped';
      r.gateText = result.slice(0, 400);
    } else {
      r.status = 'done';
      r.finished = true;
      r.responded = true;
      delete r.gate;
      delete r.gateText;
    }
    r.updatedAt = this.now();
    this.commit();
  }

  /** The user dispatched an agent on a ticket or a pull request: Running, one word. */
  dispatch(agent: AgentKind, ref: { key?: string; repo?: string; number?: number }, title: string, extra: { head?: string; withYou?: boolean; branch?: string } = {}): string {
    const id = this.agentId(agent, ref);
    const t = this.now();
    this.upsert({ id, kind: 'agent', title, agent, status: 'running', startedAt: t, updatedAt: t, ...(ref.key ? { key: ref.key } : {}), ...(ref.repo ? { repo: ref.repo } : {}), ...(ref.number !== undefined ? { number: ref.number } : {}), ...(extra.head ? { head: extra.head } : {}), ...(extra.withYou ? { withYou: true } : {}), ...(extra.branch ? { chatBranch: extra.branch } : {}) });
    this.commit();
    return id;
  }

  /**
   */
  chatRunsOver(rows: readonly { repo: string; number: number; headSha: string; ci?: string; authorRepliedAt?: string }[]): { id: string; repo: string; number: number; agent: AgentKind; why: string }[] {
    const out: { id: string; repo: string; number: number; agent: AgentKind; why: string }[] = [];
    for (const r of this.records) {
      if (r.kind !== 'agent' || r.status !== 'running' || (r.agent !== 'fix' && r.agent !== 'address' && r.agent !== 'merge' && r.agent !== 'touchup') || !r.repo || r.number === undefined) continue;
      // An `address` record without a head is a plan being drafted (it ends by itself); only its chat run carries the head.
      if (r.agent === 'address' && !r.head) continue;
      const row = rows.find((x) => x.number === r.number && sameRepo(x.repo, r.repo!));
      const why = !row
        ? 'The pull request is no longer listed.'
        : r.head && row.headSha !== r.head
          ? 'New commits reached the pull request.'
          : r.agent === 'fix' && row.ci !== undefined && row.ci !== 'failing'
            ? row.ci === 'pending' ? 'Its pipelines are running again.' : 'Its pipelines no longer fail.'
            : r.agent === 'address' && answeredOnly(r) && Date.parse(row.authorRepliedAt ?? '') > r.startedAt
              ? 'Every comment was answered, and none needed a change.' // No commit will come
            : r.agent === 'touchup' && this.now() - r.updatedAt >= CHAT_REPLY_AFTER_END_MS
              ? 'Ended: no new commit within 2 h.' // A touch-up that needs no commit would stay "Touching up" for good
              : undefined;
      if (why) out.push({ id: r.id, repo: r.repo, number: r.number, agent: r.agent, why });
    }
    return out;
  }

  /** The agent finished: the item bumps to Needs you ("Review ready") until the person responds. */
  finishDispatch(id: string, result?: string, ok = true): void {
    const r = this.find(id);
    if (!r) return;
    if (!ok) {
      r.status = 'failed';
    } else {
      r.finished = true;
      r.status = 'done';
    }
    if (result) r.result = clipLine(result, 300);
    r.updatedAt = this.now();
    this.commit();
  }

  /**
   * Run `work` as a dispatched agent: Running while it runs, finished (or failed) when it ends, whatever started it. When the same agent is
   * already Running on the same item (the cockpit button recorded it first and a command underneath records it again) the existing record
   * stands and this call neither restarts nor finishes it. `judge` turns the result into ok/not and a one-line result; a throw is a failure
   * and is rethrown. Never throws on its own account.
   */
  async track<T>(agent: AgentKind, ref: { key?: string; repo?: string; number?: number }, title: string, work: () => Promise<T>, judge: (out: T) => { ok: boolean; result?: string } = () => ({ ok: true })): Promise<T> {
    const id = this.agentId(agent, ref);
    if (this.find(id)?.status === 'running') return work();
    this.dispatch(agent, ref, title);
    try {
      const out = await work();
      const j = judge(out);
      this.finishDispatch(id, j.result, j.ok);
      return out;
    } catch (err) {
      this.finishDispatch(id, err instanceof Error ? err.message : String(err), false);
      throw err;
    }
  }

  /** the ticket's review (`agent:review:KEY`) that is running or ready and not answered yet, if any. */
  openReview(key: string): WorkRecord | undefined {
    const r = this.find(this.agentId('review', { key: key.toUpperCase() })) ?? this.records.find((x) => x.kind === 'agent' && x.agent === 'review' && x.key?.toUpperCase() === key.toUpperCase() && x.number === undefined);
    return r && !r.responded && r.status !== 'failed' ? { ...r } : undefined;
  }

  /**
   * the review of `key` reached a step (REVIEW_STEPS index); it only moves forward. A review that runs in its chat stays Running
   * until it reaches Validate & post (its verdict is out: the criteria are marked, or one PR's review was posted): then it is ready, and the
   * ticket needs you to validate and post. Posting every PR's review clears it (Watching).
   */
  noteReviewStep(key: string, step: number, line?: string, result?: string): void {
    const open = this.openReview(key);
    const r = open ? this.find(open.id) : undefined;
    if (!r) return;
    // A stopped review moves again only through a new dispatch.
    if (r.gate === 'stopped') return;
    const last = REVIEW_STEPS.length - 1;
    const prev = r.reviewStep ?? 0;
    const next = Math.max(prev, Math.min(step, last));
    if (next === r.reviewStep && !line) return;
    r.reviewStep = next;
    // Each call is a row of its step on the Progress tab (its state follows the review: focus.ts `reviewSource`); a move to a later step is one trail move.
    const callAt = Math.max(0, Math.min(step, last));
    const key2 = reviewStepId(callAt);
    const prog = r.progress ?? [];
    let entry = prog.find((p) => p.step === key2);
    if (!entry) {
      entry = { step: key2, phases: [] };
      prog.push(entry);
    }
    const label = clipLine((line ?? REVIEW_STEPS[callAt]!).replace(/^\[jobs-review\]\s*/, ''), 120);
    entry.phases = [...entry.phases, { id: `${key2}:${entry.phases.length + 1}`, label, status: 'running' as const }].slice(-40);
    r.progress = prog;
    if (next !== prev) r.trail = [...(r.trail ?? []), { from: REVIEW_STEPS[prev]!, to: REVIEW_STEPS[next]!, back: false, at: this.now() }].slice(-60);
    if (line) r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(line)}`.slice(-LOG_MAX);
    if (next === last && r.status === 'running') {
      r.status = 'done';
      r.finished = true;
      r.result = clipLine(result ?? `The verdict is ready in the chat Review - ${r.key ?? key}. Validate it there, then post each pull request's review.`, 300);
    }
    r.updatedAt = this.now();
    this.commit();
  }

  /**
   * The running chat job (`address` once its plan runs, `fix`, or `touchup`) a J.O.B.S tool call belongs to: by pull request, else by
   * ticket key, else by the worktree's branch (the job's recorded head branch; two jobs on one repo), else by the remote address of its worktree.
   * Each way must name exactly one record; none or several: the next way, then no match.
   * M4b-fix: with `ended` (a Reply row) a job whose push put a new head on the PR is found too, by pull request: that ends the record before
   * `jobs_resolveThreads` runs, which follows the push. Such a record keeps its "done"; only the row is added.
   */
  chatJobOf(m: ChatJobMatch, opts: { ended?: boolean } = {}): WorkRecord | undefined {
    const isJob = (r: WorkRecord): boolean => r.kind === 'agent' && (r.agent === 'fix' || r.agent === 'touchup' || (r.agent === 'address' && !!r.head));
    const live = this.records.filter((r) => isJob(r) && r.status === 'running');
    const one = (rs: WorkRecord[]): WorkRecord | undefined => (rs.length === 1 ? rs[0] : undefined);
    const ofPr = (rs: WorkRecord[]): WorkRecord[] => rs.filter((r) => r.number === m.number && !!r.repo && remoteTail(r.repo) === remoteTail(m.repo!));
    if (m.repo && m.number !== undefined) {
      const hit = one(ofPr(live));
      if (hit) return hit;
    }
    if (m.key) {
      const hit = one(live.filter((r) => r.key?.toUpperCase() === m.key!.toUpperCase()));
      if (hit) return hit;
    }
    if (m.branch) {
      const sameBranch = live.filter((r) => r.chatBranch === m.branch);
      const hit = one(m.remote ? sameBranch.filter((r) => !!r.repo && remoteTail(r.repo) === remoteTail(m.remote!)) : sameBranch);
      if (hit) return hit;
    }
    if (m.remote) {
      const hit = one(live.filter((r) => !!r.repo && remoteTail(r.repo) === remoteTail(m.remote!)));
      if (hit) return hit;
    }
    if (opts.ended && m.repo && m.number !== undefined) {
      const t = this.now();
      const over = ofPr(this.records.filter((r) => isJob(r) && r.status === 'done' && t - r.updatedAt < CHAT_REPLY_AFTER_END_MS));
      return one(over) ?? one(over.filter((r) => r.chatStep === 'push'));
    }
    return undefined;
  }

  /**
   * A chat job's tool call reached a chip (Checks, Commit, Push, Reply): one row on it, with the call's line (also an Activity line).
   * `running`: the stage is being worked and replaced by the next row of that chip; a pass after a failure makes the failed rows `redone`; a move
   * to another chip is one trail move (back when it is an earlier chip). No matching record: nothing is written. Never throws.
   */
  /**
   * The chat job's plan, before any edit: one Plan row per item (how, where, how it is verified), and the same items queued under Address.
   * Recorded again, it replaces the plan (the items done so far stay done when their text is the same). False: no running chat job matches.
   */
  chatJobPlan(m: ChatJobMatch, items: readonly ChatPlanItem[]): boolean {
    const r = this.chatJobOf(m);
    const target = r ? this.find(r.id) : undefined;
    if (!target || !items.length) return false;
    const prog = target.progress ?? [];
    const was = prog.find((p) => p.step === chatStepId('address'))?.phases ?? [];
    const plan: StepPhase[] = items.map((it, n) => ({ id: `plan-item:${n + 1}`, label: clipLine(it.item, 300), status: 'done', detail: [it.because ? `- **${it.reply ? 'No change, a reply' : it.keeps !== undefined ? 'Kept, a reply' : 'Change'}:** ${it.because}` : '', `- **How:** ${it.how}`, it.looked?.length ? `- **Read:** ${it.looked.map((f) => `\`${f}\``).join(', ')}` : '', it.files?.length ? `- **Where:** ${it.files.map((f) => `\`${f}\``).join(', ')}` : '', it.verify ? `- **Verified by:** ${it.verify}` : ''].filter(Boolean).join('\n') }));
    const parts: StepPhase[] = items.map((it, n) => {
      const same = was.find((p) => p.writer && p.label === clipLine(it.item, 300));
      return same ? { ...same, id: `address:${n + 1}` } : { id: `address:${n + 1}`, label: clipLine(it.item, 300), status: 'queued', writer: 'agent' };
    });
    const allDone = parts.every((p) => p.status === 'done');
    const set = (step: ChatJobStep, phases: StepPhase[]): void => {
      const e = prog.find((p) => p.step === chatStepId(step));
      if (e) e.phases = phases;
      else prog.push({ step: chatStepId(step), phases });
    };
    // the worktree made ready (and any other Plan row) stays; the plan's own items are replaced
    set('plan', [...(prog.find((p) => p.step === chatStepId('plan'))?.phases ?? []).filter((p) => !p.id.startsWith('plan-item:')), ...plan]);
    target.chatPlanItems = items.length;
    target.chatPlanChanges = items.filter((x) => !x.reply && x.keeps === undefined).length;
    set('address', [{ id: 'address', label: 'Address the approved items', status: allDone ? 'done' : 'running' }, ...parts]);
    target.progress = prog;
    this.moveChatJob(target, 'plan');
    target.log = `${target.log ? `${target.log}\n` : ''}${this.stamp(`[jobs-chat-job] Plan: ${items.length} item(s): ${items.map((it, n) => `${n + 1}. ${clipLine(it.item, 80)}`).join('; ')}`)}`.slice(-LOG_MAX);
    target.updatedAt = this.now();
    this.commit();
    return true;
  }

  /** How many items the matching chat job's plan has; undefined: no running chat job matches. */
  chatJobPlanned(m: ChatJobMatch): number | undefined {
    const r = this.chatJobOf(m);
    if (!r) return undefined;
    return r.chatPlanItems ?? 0;
  }

  chatJobKind(m: ChatJobMatch): string | undefined {
    return this.chatJobOf(m)?.agent;
  }

  chatJobChanges(m: ChatJobMatch): number | undefined {
    return this.chatJobOf(m)?.chatPlanChanges;
  }

  /** Item `n` (1-based) of the plan is addressed: its row is done, with the files it changed (and their lines) and what was done. */
  chatJobAddressed(m: ChatJobMatch, n: number, files: readonly { path: string; added: number; removed: number }[], summary: string): boolean {
    const r = this.chatJobOf(m);
    const target = r ? this.find(r.id) : undefined;
    const entry = target?.progress?.find((p) => p.step === chatStepId('address'));
    const part = entry?.phases.find((p) => p.id === `address:${n}`);
    if (!target || !entry || !part) return false;
    const changed = files.length ? `${files.length} file${files.length === 1 ? '' : 's'}: ${files.map((f) => `${f.path} +${f.added} −${f.removed}`).join(', ')}` : 'no file changed';
    entry.phases = entry.phases.map((p) => (p === part ? { ...p, status: 'done', detail: [changed, summary.trim()].filter(Boolean).join('\n') } : p));
    const open = entry.phases.filter((p) => p.writer && p.status !== 'done');
    entry.phases = entry.phases.map((p) => (p.id === 'address' ? { ...p, status: open.length ? 'running' : 'done' } : p));
    this.moveChatJob(target, 'address');
    target.log = `${target.log ? `${target.log}\n` : ''}${this.stamp(`[jobs-chat-job] Address: item ${n} done (${changed})`)}`.slice(-LOG_MAX);
    target.updatedAt = this.now();
    this.commit();
    return true;
  }

  /** The chat job moves to `step` (a trail move when it changes). */
  private moveChatJob(target: WorkRecord, step: ChatJobStep): void {
    const at = CHAT_JOB_STEPS.findIndex((s) => s.id === step);
    const prev = target.chatStep ? CHAT_JOB_STEPS.findIndex((s) => s.id === target.chatStep) : -1;
    if (prev >= 0 && prev !== at) target.trail = [...(target.trail ?? []), { from: CHAT_JOB_STEPS[prev]!.label, to: CHAT_JOB_STEPS[at]!.label, back: at < prev, at: this.now() }].slice(-60);
    target.chatStep = step;
  }

  noteChatJobStep(m: ChatJobMatch, step: ChatJobStep, status: 'running' | 'done' | 'failed', line: string, detail?: string, sameRun?: boolean): boolean {
    try {
      const r = this.chatJobOf(m, { ended: step === 'reply' });
      const target = r ? this.find(r.id) : undefined;
      if (!target) return false;
      const at = CHAT_JOB_STEPS.findIndex((s) => s.id === step);
      const sid = chatStepId(step);
      const prog = target.progress ?? [];
      let entry = prog.find((p) => p.step === sid);
      if (!entry) {
        entry = { step: sid, phases: [] };
        prog.push(entry);
      }
      // A row of the same run (a check's lint, then its suites) never turns that run's failure into "redone"; a new run does
      const kept = entry.phases.filter((p) => p.status !== 'running').map((p): StepPhase => (!sameRun && status !== 'failed' && p.status === 'failed' ? { ...p, status: 'redone' } : p));
      const label = clipLine(line.replace(/^\[jobs-[a-z-]+\]\s*/, ''), 120);
      entry.phases = [...kept, { id: `${sid}:${kept.length + 1}`, label, status, ...(detail?.trim() ? { detail: detail.trim() } : {}) }].slice(-40);
      target.progress = prog;
      const prev = target.chatStep ? CHAT_JOB_STEPS.findIndex((s) => s.id === target.chatStep) : -1;
      if (prev >= 0 && prev !== at) target.trail = [...(target.trail ?? []), { from: CHAT_JOB_STEPS[prev]!.label, to: CHAT_JOB_STEPS[at]!.label, back: at < prev, at: this.now() }].slice(-60);
      target.chatStep = step;
      target.log = `${target.log ? `${target.log}\n` : ''}${this.stamp(`[jobs-chat-job] ${CHAT_JOB_STEPS[at]!.label}: ${label}`)}`.slice(-LOG_MAX);
      target.updatedAt = this.now();
      this.commit();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The in-depth review of `id` (`agent:review:KEY`, or a keyless PR's row) could
   * not go on at its step: it waits for the person (Needs you, "Stopped") with why, instead of asking mid-way. A new Review dispatches it again.
   */
  reviewStopped(id: string, reason: string): void {
    const r = this.find(id);
    if (!r) return;
    r.status = 'waiting';
    r.gate = 'stopped';
    r.gateText = reason.slice(0, 400);
    r.finished = true;
    r.result = clipLine(`The review stopped at ${REVIEW_STEPS[Math.min(r.reviewStep ?? 0, REVIEW_STEPS.length - 1)]}: ${reason}`, 300);
    r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(`[jobs-review] stopped: ${clipLine(reason, 300)}`)}`.slice(-LOG_MAX);
    r.updatedAt = this.now();
    this.commit();
  }

  /** The person's response (a decision, feedback, a confirmation, an acknowledgement) clears the item. */
  /** a ticket's review (`agent:review:KEY`) is settled when every listed pull request of the ticket carries MY review from after the
   * review started and none needs a review again: its verdicts are out, so it leaves Running (fix 28 holds: it stayed Running only until then).
   * `prs`: each PR's time of my latest review (ms) and whether it needs my review. Returns whether it was settled now. */
  reviewSettled(key: string, prs: readonly { reviewedAt?: number; needsReview: boolean }[]): boolean {
    const r = this.find(this.agentId('review', { key: key.toUpperCase() }));
    if (!r || r.responded || r.status !== 'running' || prs.length === 0) return false;
    if (!prs.every((p) => !p.needsReview && p.reviewedAt !== undefined && p.reviewedAt >= r.startedAt)) return false;
    r.status = 'done';
    r.finished = true;
    r.responded = true;
    r.result = `all ${prs.length} pull request${prs.length === 1 ? '' : 's'} reviewed`;
    r.log = `${r.log ? `${r.log}\n` : ''}${this.stamp(`[jobs-review] settled: all ${prs.length} pull requests of ${key} carry your review`)}`.slice(-LOG_MAX);
    r.updatedAt = this.now();
    this.commit();
    return true;
  }

  respond(id: string): void {
    const r = this.find(id);
    if (!r) return;
    r.responded = true;
    r.updatedAt = this.now();
    this.commit();
  }

  /**
   * The person's response to a queue ROW, which does not carry the ledger id: a row of an agent on a PR is `repo#n` and a ticket's row is its key,
   * while the record is `agent:<kind>:...`. Clears every agent record that row stands for: same PR (with or without the host in the repo, both
   * forms are recorded) or same ticket key. `agent` narrows it to one kind. Returns how many were cleared.
   */
  respondMatching(ref: { repo?: string; number?: number; key?: string }, agent?: AgentKind): number {
    const key = ref.key?.toUpperCase();
    const hits = this.records.filter(
      (r) =>
        r.kind === 'agent' &&
        !r.responded &&
        (agent === undefined || r.agent === agent) &&
        ((ref.number !== undefined && ref.repo !== undefined && r.number === ref.number && r.repo !== undefined && sameRepo(r.repo, ref.repo)) || (key !== undefined && r.key?.toUpperCase() === key)),
    );
    if (!hits.length) return 0;
    const t = this.now();
    for (const r of hits) {
      r.responded = true;
      r.updatedAt = t;
    }
    this.commit();
    return hits.length;
  }

  /**
   * Discard on a pull request's Verdict card. The drafts's own review records clear (repo + number), AND the ticket's in-depth review
   * (`agent:review:KEY`, no number: the review runs over every PR of the ticket) clears too, so the row goes back to Needs review with Review offered. The ticket's
   * record stays when another pull request of the same ticket still holds a draft: discarding one PR's verdict never hides another PR's undecided one.
   */
  respondOnDiscard(pr: { repo: string; number: number }, key: string | undefined, otherDraftHeld: boolean): number {
    const own = this.respondMatching(pr, 'review');
    return own + (key && !otherDraftHeld ? this.respondMatching({ key }, 'review') : 0);
  }

  /** Forget a record altogether (a cleared Needs you item the person dismissed). */
  remove(id: string): void {
    this.records = this.records.filter((r) => r.id !== id);
    this.commit();
  }

  // ---- notices: a question J.O.B.S itself has for the person (no ticket, no chat) ---------------------------------------------------

  /**
   * A standing question that belongs to no ticket (the old `undefined_publisher.jobs` install is still there: offer to uninstall it). It
   * is a waiting record with its own gate name, so it sits in Needs you until the person answers; raising it again changes nothing.
   */
  raiseNotice(id: string, gate: string, title: string, text: string): WorkRecord {
    const existing = this.find(id);
    if (existing && existing.status === 'waiting' && existing.gate === gate) return { ...existing };
    const t = this.now();
    const r = this.upsert({ id, kind: 'run', title, status: 'waiting', gate, gateText: text.slice(0, 400), startedAt: existing?.startedAt ?? t, updatedAt: t });
    this.commit();
    return { ...r };
  }

  /** The person answered a notice (or the reason for it went away): it leaves Needs you. */
  clearNotice(id: string): boolean {
    const r = this.find(id);
    if (!r || r.status !== 'waiting') return false;
    r.status = 'done';
    delete r.gate;
    delete r.gateText;
    r.updatedAt = this.now();
    this.commit();
    return true;
  }

  // ---- the queue's view -----------------------------------------------------------------------------------------------------

  private toRun(r: WorkRecord): RunInput {
    return {
      ...(r.key ? { key: r.key } : { id: r.id }),
      ...(r.key && r.promotedFrom ? { id: r.id } : {}),
      title: r.title,
      status: r.status,
      ...(r.gate ? { gate: r.gate } : {}),
      ...(r.assignee ? { assignee: r.assignee } : {}),
      ...(r.repo ? { repo: r.repo } : {}),
      startedAt: iso(r.startedAt),
      ...(r.kind === 'adhoc' ? { adhoc: true } : {}),
      ...(r.chat ? { chat: r.chat } : {}),
      ...(r.stage ? { stage: r.stage } : {}),
      ...(r.approvals ? { approvals: r.approvals } : {}),
      ...(r.log ? { log: r.log } : {}),
      ...(r.branch ? { branch: r.branch } : {}),
      ...(r.decisions ? { decisions: r.decisions } : {}),
      ...(r.promotedFrom ? { promotedFrom: r.promotedFrom } : {}),
      ...(r.kind === 'run' && r.outsidePr ? { outsidePr: `PR #${r.outsidePr.number}` } : {}),
      ...(r.asks?.length ? { asking: r.asks[0]!.text } : {}),
      ...(r.refine && r.status === 'running' ? { refineStage: r.refine.stage } : {}),
      ...(r.kind === 'run' && r.status === 'done' && openSteps(r).length ? { unconfirmed: openSteps(r).map((x) => x.label) } : {}),
      ...(r.kind === 'agent' && r.agent ? { dispatch: { agent: r.agent, ...(r.finished ? { finished: true } : {}), ...(r.responded ? { responded: true } : {}), ...(r.number !== undefined ? { number: r.number } : {}), ...(r.withYou ? { withYou: true } : {}), ...(r.gate === 'stopped' ? { stopped: true } : {}) } } : {}),
    };
  }

  /** The records as the queue's runs. */
  toRuns(): RunInput[] {
    this.prune();
    return this.records.map((r) => this.toRun(r));
  }
}
