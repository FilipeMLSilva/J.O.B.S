// The types a run is made of and its small pure helpers (no step of the run lives here). Part of session.ts.
import { type PoHandover } from '../../po/handover.js';
import type { BudgetLimits } from '../../budget/ports.js';
import type { TicketSourcePort } from '../../live/ports.js';
import type { DevAgentInput, DevAgentResult, DevAgentUi, DevSlot } from '../engine.js';
import { stat as fsStat } from 'node:fs/promises';
import { isTestPath } from '../../knowledge/languages.js';
import { type DisputeChain } from './disputes.js';
import { type DisputePersonDeps } from './disputePerson.js';
import { resolve as resolvePath } from 'node:path';
import type { ResearchBlock, ResearchSource } from '../../research/sources.js';
import { assembleCriteria, checkerLines } from '../../acceptance/assemble.js';
import { HANDED_OVER, type CriterionProof } from '../../acceptance/marks.js';
import { extractDeterministic } from '../../acceptance/extract.js';
import { fallbackAcceptance, type CheckRunner, type RepoCommands } from './checks.js';
import { type PipelineGitPort, type WtGit } from './gitOps.js';
import { type InstallResult, type WorktreeLocale } from './worktree.js';
import { type TransferFs } from './promotion.js';
import { type PublishDeps } from './publish.js';
import { type DocsClosing } from './docsStep.js';
import type { PipelineRepo, RepoMap } from './repos.js';
import { type GateRegistry } from './gates.js';
import { type BriefCriterion } from './validationBrief.js';
import type { RepoFiles } from '../../acceptance/doubleCheck.js';
import { type SkipSettings } from '../../autonomy/perGate.js';
import { type RunMemo, type RunMemory } from './runMemory.js';
import { type RunRecorder } from './progress.js';
import { type PlanPort } from './plan.js';
import { type NotAchievable, type ProtectedFile, type StructuredPlan } from './planContract.js';
import type { PlanStore } from './planStore.js';
import { type StepPicks } from '../conductor/picks.js';
import { type PastRun, type Thresholds } from '../conductor/lane.js';
import { type SelfReviewPort } from './selfReview.js';
import { type SuiteProbe } from './testRun.js';
import type { TestMapView, TestValidatorPort } from './testValidate.js';
import { type E2eFs, type E2eSetup } from './e2e.js';
import { isE2ePath } from './checkTools.js';
import type { ProofArtifact, SuiteResult, TestingPort } from '../../testing/proof.js';
import { type TestingAsk, type TestingOutcome } from './testingAgent.js';
import { type BeyondItem } from './beyond.js';
import type { DevExtra, Milestone, Recipe } from '../../flows/lines.js';

export interface PipelineSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export interface PipelineSettings {
  commitMessage: string;
  branchPattern: string;
  /** `jobs.git.protectedBranches`: names (or `release/*`-style patterns) refused on top of the built-in list. */
  protectedBranches?: string[];
}

/** J6: what a checker is given to read. Present only where a CLI can be started in the checkout. */
export interface CheckoutAccess {
  cwd: string;
  addDirs: string[];
}

/** The post-commit stages. Without it the session stops at the commit, as it did before. */
export interface PostCommitChecks {
  runner: CheckRunner;
  /** The repo's own commands: profile first, then the checkout. */
  commands: (root?: string) => Promise<RepoCommands>;
  /** The checkout, readable by the checker. `undefined` (VS Code, no CLI): the changed files are put in the prompt. */
  checkout?: (root?: string) => CheckoutAccess | undefined;
  /** Reads a checkout-relative file for the prompt-embedding path. */
  readFile?: (rel: string, root?: string) => Promise<string | undefined>;
  /** Where the commands run (a run in a worktree passes its own folder instead). */
  root: string;
  timeoutMs?: number;
  /** The probes that prove a tool, a simulator or a device is missing. Default: this machine's (`which` / `where`, `xcrun simctl`, `adb`). */
  probe?: SuiteProbe;
  budget?: () => BudgetLimits;
  maxContextChars?: () => number | undefined;
}

/** Stage W: what a host gives the session so each run gets its own worktree. */
export interface WorktreeSupport {
  /** Makes a git for a worktree path (real: `new PipelineGit(runner, path)`). */
  gitFor: (path: string) => WtGit;
  /** `jobs.pipeline.worktreeRoot`; empty or absent: `<repo parent>/<repo>-worktrees`. Read per run. */
  worktreeRoot?: () => string | undefined;
  /** `jobs.worktree.copyIgnored`: the git-ignored local files every worktree gets from the regular checkout. Read per run. */
  copyIgnored?: () => readonly string[];
  /** W3: the repo's install command, run in every NEW worktree (install.ts `makeInstaller`). */
  install?: (path: string) => Promise<InstallResult>;
  /** Cleanup once the branch is pushed and the run ended. Absent or `enabled() === false`: worktrees are kept. */
  cleanup?: { enabled: () => boolean; isOpen?: (path: string) => boolean };
  locale?: WorktreeLocale;
  /** Promotion of ad-hoc work to this ticket (W1): `applies(key)` is true once, for the first worktree of a promoted ticket. The regular
   * checkout's uncommitted work is moved in (promotion.ts), then the person is asked whether to clear it from their folder. */
  promotion?: { applies: (key: string) => Promise<boolean>; done: (key: string) => void; fs?: TransferFs };
}

/** What one run works in. Made per `run()` call, so several runs of one host never share it. */
export interface RunCtx {
  /** What this run does otherwise than the original (the flow "Develop a ticket"), read once as it starts. */
  recipe?: Recipe;
  /** The milestones whose questions and notices were seen to. */
  passed?: Set<Milestone>;
  git: PipelineGitPort;
  root: string;
  /** Set once the run's worktree exists. */
  worktree?: { path: string; branch: string; git: WtGit };
  /** Multi-repo, worktree mode: the other repos' worktrees, filled as edits touch them. */
  others: Map<string, { git: WtGit; root: string; branch: string; originGit: WtGit; originRoot: string }>;
  /** Stage Q: this run's id, as its gates carry it. */
  runId: string;
  /** The run started on a change already in the worktree (kept, not developed again). */
  heldAtStart?: boolean;
  /** What the Tests step ran, per repo label ('' for a single repo): the change's fingerprint then, the suites that passed on it, and the
   * suites that could not run here that the person chose to go on without. The Checks step runs neither again. */
  testsDone?: Map<string, { fingerprint: string; passed: string[]; unavailable: string[]; notCovered?: string[]; /** What each failing suite said. */ failed?: Map<string, string>; /** The end-to-end suites that passed (an automated E2E J.O.B.S can run itself). */ e2ePassed?: string[] }>;
  /** Tests spent its writer rounds on failing suites and handed them to Checks, on this worktree state (by repo label). */
  testsGaveUp?: Map<string, string>;
  /** The last Tests pass's evidence (each suite's result, the environment it needed, the artifacts it left), for the PR and the merge. */
  proof?: { suites: SuiteResult[]; prepared: string[]; artifacts: ProofArtifact[] };
  /** The E2E suites that passed in the last Checks pass, by repo label. */
  checksE2e?: Map<string, string[]>;
  /** The last Checks pass had a test suite's pass to go by (its own, or the Tests step's on this same change). False: the criteria were only read in the code. */
  checksTested?: boolean;
  /** The suites of the last Checks pass that failed only on what the base branch already fails, for the pull request. */
  alreadyFailing?: { command: string; how: string }[];
  /** The Testing agent's last verdicts, on the change it read (by its diff). */
  agentTested?: { diffKey: string; outcome: TestingOutcome };
  /** Self-Review's minor findings on the change as it passed, named on its phase and in the pull request. */
  minorFindings?: string[];
  /** What the change does beyond its criteria (devagent/pipeline/beyond.ts), for the pull request and the proof. */
  beyond?: BeyondItem[];
  /** Who let which criterion through unverified (the person's Proceed anyway, or automatic validation the developer switched on), for the PR. */
  accountable?: string[];
  /** When a writer last changed the code in this run: a criterion's proof given before it is for an older change. */
  lastWriteAt?: number;
  /** The last write that touched a file a suite runs (not docs or CI only), and the checkouts it touched: what a criterion's proof is checked against. */
  lastCodeWrite?: { at: number; roots: string[] };
  /** Loop questions answered with the proposed send-back without asking (jobs.autonomous.loopSendBack), this run. */
  loopAuto?: number;
  /** What the Tests step could not prove (suites that could not run, validation findings left): the change is pushed only on the person's word. */
  testsUnverified?: string[];
  /** What the Tests step's validation said per criterion (read against the tests that ran), for Self-Review, which now comes after it. */
  testsProof?: { criteria: { n: number; met: boolean; note?: string }[]; summary?: string; /** When it was made (a later write to code makes it stale). */ at?: number };
  /** The Tests step ran on the change Self-Review is about to read. */
  testsRan?: boolean;
  /** Stage M: the run got as far as the push and the pull request (otherwise `submission.md` says it never did). */
  reachedPublish: boolean;
  /** The person went back to this step (the cockpit's stage bar): the run resumes there with the worktree's change kept. */
  from?: Phase;
  /** What a fix round needs again; set by `runLocal` once the ticket is read. */
  state?: RunState;
  /** A re-plan from the chat or the stage bar: what the planner is given (the person's words, and the plan it replaces). */
  replan?: { instructions: string; previous?: string };
  /** Development's first task (going back to Development with the person's words). */
  task?: string;
  /** The change made outside the pipeline that this run adopted, in words ("2 files changed, 1 local commit in acme/app"). */
  adopted?: string;
  /** The change the run holds is (also) local commits beyond the base: Self-Review reads the branch's diff too, and Commit & Push pushes them. */
  committedHeld?: boolean;
}

/** What starts a run. `from`: resume there with the worktree's change kept (cockpit/rewind.ts). `instructions` (with `previous`, the plan it
 * replaces): a re-plan, the planner writes a new plan with them. `task`: Development's first task. `adopted`: the change made outside the pipeline the run takes
 * over (said in Activity and Progress). `rewind`: the step the run was sent back to: the stage bar goes back there first. */
export interface PipelineRunInput {
  ticketKey: string;
  from?: string;
  instructions?: string;
  previous?: string;
  task?: string;
  adopted?: string;
  rewind?: string;
  /** The folder the chat that started the run works in (a checkout or worktree of the ticket's repository), used where the window has none open. */
  workFolder?: string;
}

/** The run's question was closed because the work went another way (`GateRegistry.replace`): the run ends quietly with why. */
export class RunReplaced extends Error {}

/** The reason a `replaced` run ends with (`uncommitted`, so nothing is announced as a failure; the host leaves the row to the run that replaced it). */
export const REPLACED_PREFIX = 'Replaced:';

/** What `runLocal` settled on, kept for a revise round (Stage Q). */
export interface RunState {
  key: string;
  ticket: { title: string; description: string; type?: string };
  branch: string;
  settings: PipelineSettings;
  research: string;
  branches: Map<string, string>;
  /** Stage M: the plan the person approved (or autonomy trusted); the writer follows it. */
  plan?: string;
  /** What an earlier run of this ticket text left (runMemory.ts), when there is something. */
  memo?: RunMemo;
  /** Direct until a trigger escalates it to Planned (then never Direct again in this run). Unset: no lane. */
  lane?: 'direct' | 'planned';
  laneRecorded?: boolean;
  /** The approved plan as data, read at push time for the workflow and destructive-migration consent. */
  planStructured?: StructuredPlan;
  /** The files the work follows as its precedent (the other list pages): the writer, Self-Review and the checker all read them. */
  references?: string[];
  /** The latest Self-Review's verdict on each acceptance criterion, for the Validation question's account of the change. */
  reviewCriteria?: BriefCriterion[];
  /** Set by `conductDevelopment` when a sub-plan failed or was stopped: the Needs-you text the workflow ends the Development step with. */
  conductStop?: string;
  /** The plan's creates (by index) the Developer's actions already carried out in this run: a create is never run twice. */
  actionsDone?: Set<number>;
  /** How many open pull requests have review comments waiting: the plan addresses them (address-review mode). */
  addressReviews?: number;
  /** The research without the reviews: what the run memory keeps. */
  ticketResearch?: string;
}

/** The plan of a round: its text, and the plan as data, or the refusals of the plan checks when the Planner could not make a checked plan. */
export interface MadePlan {
  text: string;
  note?: string;
  model?: string;
  structured?: StructuredPlan;
  refused?: string[];
  notAchievable?: NotAchievable[];
}

export type Applied = Extract<DevAgentResult, { kind: 'applied' }>;

export type CommittedResult = Extract<PipelineLocalResult, { kind: 'committed' }>;

export type VerifiedResult = Extract<PipelineLocalResult, { kind: 'verified' }>;

/**
 * The plan's follow-ups go to PO mode as local drafts (po/handover.ts; nothing is written to Jira), once per ticket, and a criterion the plan
 * covers ONLY by handovers is met by that hand-off. Without PO drafts in this window (or a project to put them in) the checker's own verdict stands, said why.
 */
export function applyHandovers(i: {
  plan: StructuredPlan | undefined;
  key: string;
  acceptance: readonly string[];
  verdicts: Verdict[];
  port: PoHandover | undefined;
  trace: (line: string) => void;
  phase?: (status: 'done' | 'failed', detail: string) => void;
}): Verdict[] {
  const list = i.plan?.handovers ?? [];
  if (!i.plan || list.length === 0) return i.verdicts;
  const covered = new Set<number>([...i.plan.criteriaMapping.filter((m) => m.items.length > 0).map((m) => m.criterion), ...(i.plan.creates ?? []).map((c) => c.criterion)]);
  let made: { id: string; title: string; reused: boolean }[];
  try {
    if (!i.port) throw new Error("PO mode's drafts are not available in this window");
    made = i.port(i.key, list.map(({ title, what, why }) => ({ title, what, why })));
    const before = made.filter((m) => m.reused).length;
    i.trace(`[jobs-devagent] handover: ${made.length} follow-up(s) of ${i.key} are PO drafts (${made.map((m) => `${m.id} ${m.title}`).join('; ')})${before ? `; ${before} were handed over before` : ''}`);
    i.phase?.('done', `${made.length} draft(s): ${made.map((m) => m.id).join(', ')}`);
  } catch (err) {
    i.trace(`[jobs-devagent] handover: the follow-ups of ${i.key} were not handed over (${message(err)}); the checker's verdict stands`);
    i.phase?.('failed', message(err));
    return i.verdicts;
  }
  const accOf = (n: number): string => /^(ACC-\d+)/.exec(i.acceptance[n - 1] ?? '')?.[1] ?? `ACC-${n}`;
  const byHandover = new Map<string, string[]>();
  list.forEach((h, n) => {
    if (covered.has(h.criterion)) return;
    const acc = accOf(h.criterion);
    byHandover.set(acc, [...(byHandover.get(acc) ?? []), `${made[n]?.id ?? '?'} "${h.title}"`]);
  });
  return i.verdicts.map((v) => (byHandover.has(v.acc) && !v.met ? { acc: v.acc, met: true, reason: `${HANDED_OVER}${byHandover.get(v.acc)!.join(', ')}: the PO refines and creates them in Jira` } : v));
}

/** The summary of a change a run resumes from (kept in the worktrees): the approved plan's approach, else the ticket's title. */
export function heldSummary(st: Pick<RunState, 'plan' | 'ticket'>): string {
  const approach = /^##\s*Approach\s*\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/m.exec(st.plan ?? '')?.[1]?.trim();
  const text = approach ? approach.replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ') : '';
  return text ? (text.length > 600 ? `${text.slice(0, 597)}...` : text) : st.ticket.title;
}

/** The criteria line of a result: all met, or pushed on the person's word with what the checker could not judge. */
export function criteriaMet(verdicts: readonly Verdict[], unverified?: string, list = true): string {
  const met = verdicts.filter((v) => v.met).length;
  const all = `${met} of ${verdicts.length} acceptance criteria met`;
  if (!unverified) return list ? `${all} (${verdicts.map((v) => v.acc).join(', ')})` : all;
  return `${all}, not verified (${unverified}), pushed as it is`;
}

export type Phase = 'development' | 'self-review' | 'validation' | 'tests' | 'checks' | 'docs' | 'ship';

/**
 * The ONE loop, as data. "Planner is the mastermind, Development is the worker, Self-Review is the gate": the only way back is to Development and the only way forward from a writer is
 * Self-Review. Every change of `phase` in `workflow` is checked against this table at the top of the loop (an edge missing here throws), and `workflow` also refuses to enter a later step while a
 * writer's change is unreviewed. `via` says why the edge exists: `writer` (a writer round applied a change: it is reviewed next), `review` (the gate sent it back or let it through), `ask` (a
 * person's answer), `pass` (a step went on) and `no-change` (a writer round made NO change, so there is nothing new to review: the question is asked again). The structural test
 * (oneLoop.test.ts) walks this table: no path from a writer (Development, Tests, a Checks or hook fix) to Validation, Checks, Docs or Commit may avoid Self-Review.
 */
export interface FlowEdge {
  from: Phase;
  to: Phase;
  via: 'writer' | 'review' | 'ask' | 'pass' | 'no-change';
}

// Development -> Tests -> Self-Review (the code and its tests) -> Checks (the criteria proven) -> Validation (the checklist).
// Development and Tests are the writing side; no writer's change reaches Checks, Validation, the docs or the commit unreviewed.
export const FLOW_EDGES: readonly FlowEdge[] = [
  { from: 'development', to: 'tests', via: 'writer' },
  // a review's own rebuttal round (the writer answered without an edit)
  { from: 'development', to: 'self-review', via: 'writer' },
  { from: 'development', to: 'checks', via: 'no-change' },
  { from: 'development', to: 'validation', via: 'no-change' },
  { from: 'development', to: 'ship', via: 'no-change' },
  { from: 'tests', to: 'self-review', via: 'writer' },
  // a Direct run escalates to Planned right after Development (its size is known then): the re-plan is approved, and Development writes again
  { from: 'tests', to: 'development', via: 'ask' },
  { from: 'self-review', to: 'development', via: 'review' },
  { from: 'self-review', to: 'checks', via: 'review' },
  { from: 'checks', to: 'development', via: 'ask' },
  { from: 'checks', to: 'self-review', via: 'writer' },
  { from: 'checks', to: 'validation', via: 'pass' },
  { from: 'validation', to: 'development', via: 'ask' },
  { from: 'validation', to: 'docs', via: 'pass' },
  { from: 'docs', to: 'development', via: 'ask' },
  { from: 'docs', to: 'ship', via: 'pass' },
  { from: 'ship', to: 'development', via: 'ask' },
  { from: 'ship', to: 'self-review', via: 'writer' },
];

/** The Tests step's rounds and decisions, kept while Self-Review reads what its writer changed (the step is entered again after each review). */
export interface TestsLoop {
  fixRounds: number;
  checkRounds: number;
  asks: number;
  declined: Map<string, string>;
  earlier: string[];
  lines: Map<string, string>;
  /** A failing suite was run a second time on the same change (once per Tests step). */
  flakeRetried?: boolean;
}

export const newTestsLoop = (): TestsLoop => ({ fixRounds: 0, checkRounds: 0, asks: 0, declined: new Map(), earlier: [], lines: new Map() });

/** The steps a writer's change must not reach without passing Self-Review. */
export const AFTER_REVIEW: readonly Phase[] = ['checks', 'validation', 'docs', 'ship'];

/**
 * The shortcuts in a flow: for every writer (Development itself, and the target of every `writer` edge) the later steps it can reach WITHOUT passing through Self-Review, following no `no-change`
 * edge (a round that changed nothing leaves nothing unreviewed). Empty when the one loop holds.
 */
export function flowShortcuts(edges: readonly FlowEdge[]): string[] {
  const found: string[] = [];
  const starts = new Set<Phase>(['development']);
  for (const e of edges) if (e.via === 'writer' && e.to !== 'self-review') starts.add(e.to);
  for (const start of starts) {
    const seen = new Set<Phase>();
    const walk = (at: Phase, trail: Phase[]): void => {
      if (at === 'self-review') return;
      if (AFTER_REVIEW.includes(at)) {
        found.push([...trail, at].join(' -> '));
        return;
      }
      if (seen.has(at)) return;
      seen.add(at);
      for (const e of edges) if (e.from === at && e.via !== 'no-change') walk(e.to, [...trail, at]);
    };
    walk(start, []);
  }
  return [...new Set(found)];
}

/** The steps a run can be sent back to with its code kept (cockpit/rewind.ts); earlier steps are reached through the run memory. */
export const RESUMABLE: readonly Phase[] = ['tests', 'self-review', 'checks', 'validation', 'docs'];

/** What a writer call is given: the ticket's own text is added by the engine; this is everything else. */
export interface WriteExtra {
  task?: string;
  files?: string[];
  repoFiles?: { repo: string; path: string }[];
  research?: string;
  /** Stage M: the approved plan. */
  plan?: string;
  requireFiles?: boolean;
  /** A team work item's id: its writer runs in its own lane of the shared worktree (engine `lane`). */
  lane?: string;
  /** The sub-plan the Developer slot carries out (items, toolset, creates, agent, model, criteria). */
  slot?: DevSlot;
  /** The files the approved plan keeps as they are (review only). */
  protectedFiles?: ProtectedFile[];
  /** Files to read, not edit: the ones the person's words name and the precedent the work says to follow. Every writer gets them, a team's too. */
  references?: string[];
  /** A fix round for a failing suite: one writer with the failure output in its task, never split into work items again (team.ts). */
  fix?: boolean;
}

/** Stage M (M-4 seam): the two steps that write code. */
export type WriterStep = 'development' | 'tests';

/** Stage M (M-4 seam): what the one writer function is asked. The default writer is `single()` (one engine run). The wave-2 team orchestrator replaces
 * the function (`deps.writer`): it turns the plan into work items on disjoint files, runs `single`-like writers for them (parallel when they do not
 * overlap), reports each as a phase with `emitPhase(runId, step, ...)`, integrates, and answers with the merged `applied` result (or any other kind). */
export interface WriterRequest {
  step: WriterStep;
  runId: string;
  key: string;
  title: string;
  /** The folder the run works in (its worktree). */
  cwd: string;
  extra: WriteExtra;
  /** One engine run over the whole change, the pre-team behaviour. */
  single: () => Promise<DevAgentResult>;
  /** One engine run with the given extra (an item's task and files) instead of the whole change: what the team's Sonnet writers call. */
  scoped: (extra: WriteExtra) => Promise<DevAgentResult>;
  /** Every checkout this run works in, by repo (the primary worktree and the other repos' worktrees as edits touch them). Read when needed: it grows during a run. */
  repoCwds: () => { repo: string; path: string }[];
}

export type WriterFn = (req: WriterRequest) => Promise<DevAgentResult>;

/** One checkout that is ready to commit: nothing is staged or committed until the commit question is answered. */
export interface CommitPrep {
  target: { git: PipelineGitPort; branch: string; label?: string };
  files: string[];
  at: string;
  label?: string;
  branch: string;
  title: string;
  commitMessage: string;
  /** Nothing new to commit, but the branch holds local commits beyond the base (made outside the pipeline): they are pushed as they are. */
  committed?: true;
}

/** How many times a person can send one step back before J.O.B.S stops asking. */
export const MAX_REVISE_ROUNDS = 10;

/** How many times refused actions go back to Development (each time through Self-Review) before the run stops for the person. */
export const MAX_ACTION_RETURNS = 3;

/** A ticket across several repos: the configured checkouts, and the pipeline's ports for every one but the primary. */
export interface MultiRepo {
  map: RepoMap;
  /** One per non-primary checkout (the primary's git, commands and `gh` repo are the session's own). */
  others: PipelineRepo[];
}

export const MAX_FIX_RETRIES = 3;

/** The writer's rounds on failing suites, and on the test validation's findings, in the Tests step. Past them the Checks step takes over. */
export const MAX_TEST_ROUNDS = 2;

/** What a yes to Commit and Push was given on: the "not verified" notes and the number of unmet criteria of the verification at that time. */
export interface VerificationState {
  proven: boolean;
  notes: Set<string>;
  unmet: number;
}

export const verificationState = (v: { verdicts: Verdict[]; unverified?: string } | undefined): VerificationState => ({
  proven: v !== undefined,
  notes: new Set((v?.unverified ?? '').split('; ').filter(Boolean)),
  unmet: v ? v.verdicts.filter((x) => !x.met).length : 0,
});

/** True when `now` proves less than `then`: no verification any more, a "not verified" note that was not there, or more unmet criteria. */
export const weakerState = (now: VerificationState, then: VerificationState): boolean => (then.proven && !now.proven) || now.unmet > then.unmet || [...now.notes].some((n) => !then.notes.has(n));

export const DOCS_FAILED = 'The docs for the touched files could not be updated:';

export const DOCS_NOT_UPDATED = 'documentation not updated';

export { WAITING } from '../../autonomy/approvals.js';

/** The docs step's words for a secret hit (docsStep.ts, blockedFilesMessage): those still stop the run. */
export const SECRET_HIT = /probable secret\(s\)|look like secret files/;

export const MAX_EMBEDDED_FILES = 8;

export const MAX_EMBEDDED_CHARS = 20_000;

/** With no context cap, the most changed files the checker reads whole (a change larger than that is named, not guessed). */
export const MAX_UNCAPPED_FILES = 60;

export interface Verdict {
  acc: string;
  met: boolean;
  reason: string;
  /** Met by a proof from outside the checker (who verified it and with what evidence). */
  proof?: CriterionProof;
}

/**
 * The PR's Notes: a failed docs step, and a change that holds only tests:
 * the code the criteria need is already on the branch's base, named from the plan's files.
 */
export function prNotes(docs: string | undefined, files: readonly string[], planTargets: readonly string[]): string[] {
  const notes = docs?.startsWith(DOCS_FAILED) ? [docs] : [];
  if (files.length && files.every((f) => isTestPath(f) || isE2ePath(f))) {
    const code = planTargets.filter((f) => !isTestPath(f) && !isE2ePath(f));
    notes.push(`Test-only change: no production code changes here. The code the criteria need is already on the base branch${code.length ? ` (${code.map((f) => `\`${f}\``).join(', ')}, read as it is)` : ''}; these tests prove it and guard it against regressions.`);
  }
  return notes;
}

export interface PipelineSessionDeps {
  /** The E2 engine: it writes, asks its own approval, and never touches git. */
  engine: { run(input: DevAgentInput): Promise<DevAgentResult> };
  git: PipelineGitPort;
  tickets: TicketSourcePort;
  sidecar: PipelineSidecar;
  storagePath: string;
  ui: DevAgentUi;
  settings: () => PipelineSettings;
  trace: (line: string) => void;
  checks?: PostCommitChecks;
  /** After `verified`: push and a pull request, each behind its own approval (or the opt-in setting). Without it the session stops at `verified`. */
  publish?: PublishDeps;
  /** A ticket across several repos. Absent, or with one checkout: the single-repo pipeline, unchanged. */
  repos?: MultiRepo;
  /** R9: the docs step. After `verified` and right before the push: generate docs for the touched files, behind its own cost quote and
   * approval, as a commit of its own. Absent: no docs step. `root` is the primary checkout's path. */
  docs?: DocsClosing;
  /**
   */
  suggestDocsTicket?: (repos: { repo: string; root: string }[], key: string) => void;
  /** This run is the repository's documentation ticket: its docs step documents every source of the repository, J.O.B.S's way. */
  docsEstablish?: (key: string, root: string) => Promise<boolean>;
  /** The full documentation's settings for the checkout at `root` (docsConfig.ts), read when the run documents every source. */
  docsScope?: (root: string) => Promise<{ filter?: (file: string) => boolean; maxFiles?: number } | undefined>;
  /** The primary checkout's path (the docs are written and committed there). Defaults to the checks' root, then the publisher's `cwd`. */
  root?: string;
  /** Stage Q: the pending gates of the window (the approval port holds the same instance). A run that ends closes its own. */
  gates?: GateRegistry;
  /** Stage M (M-1, step 2): the planner (the `plan` role, Opus). Absent: the plan is assembled from the ticket and the criteria, and the question is still asked. */
  plan?: PlanPort;
  /** Where the APPROVED plan (structured plus text) is kept for the run, read by the PR review of J.O.B.S work, Self mode and the chat push (planStore.ts). Absent: not kept. */
  planStore?: PlanStore;
  /** The roster's agent ids and the probed Copilot model names the plan checks accept (absent: only the step slots and "Default": fail closed). */
  roster?: { agents(): string[] | Promise<string[]>; models(): string[] | Promise<string[]> };
  /** The person's own per-step agent or model pick: it REPLACES the Planner's choice for a sub-plan (said in Activity). */
  picks?: StepPicks;
  /** The door to PO mode's drafts for the plan's `handovers`. Absent: the window's (po/handover.ts). */
  poHandover?: () => PoHandover | undefined;
  /** The direct lane (conductor/lane.ts). `enabled`: the "Direct lane for simple tickets" switch; `thresholds`: derived from past runs when there are enough, else the labelled starter values. Absent: no lane. */
  /** `jobs.pipeline.agentsAtOnce` (integer, default 3, minimum 1): how many sub-plan agents the conductor runs at once. Unset: the conductor's own default. */
  agentsAtOnce?: () => number | undefined;
  lane?: { enabled(): boolean; thresholds(): Thresholds | Promise<Thresholds>; /** The size of a run that reached Self-Review, kept for later thresholds. */ record?(run: PastRun): void | Promise<void> };
  /** One line for the notification tray (the lane escalation names its trigger there). */
  tray?: (line: string) => void;
  /** Self-Review (the `plan` role, Opus, Sonnet fallback) reads the change before Validation. Absent: the step says it could not run, and the run goes on. */
  selfReview?: SelfReviewPort;
  /** The backstop of review rounds (`jobs.review.rounds`); absent: SELF_REVIEW_MAX_ROUNDS. */
  selfReviewRounds?: () => number | undefined;
  /** Where a disputed finding goes: RLCD, the Planner, then the person. Absent: the stubs (undecided), so the person. */
  disputes?: DisputeChain;
  /** What a dispute that reaches the person needs beyond the card: the RLCD label writer and the one Jira writer for a follow-up story. Absent: no label, no story write (said in Activity). */
  disputePerson?: Pick<DisputePersonDeps, 'label' | 'createStory'>;
  /** The Tests step's validation (the `plan` role): reads what the suites ran and the tests written against the criteria and the repo's test map. */
  testValidator?: TestValidatorPort;
  /**
   * Its model call (the `testing` slot's agent and model), and the Planner's one answer. Absent: no
   * Testing agent (the suites alone prove the criteria), and automatic validation escalates every unproven criterion to the person.
   */
  testingAgent?: { ask: TestingAsk; instructions: () => Promise<string | undefined>; consult?: (question: string, plan: string | undefined) => Promise<string | undefined> };
  /** The repo's recipe around the suites (its environment, its artifacts), its level, and the proof kept for the merge. Absent: the suites run as saved, nothing is kept. */
  testing?: TestingPort;
  /** Stage M (M-2): the autonomy as it is when the run STARTS; the recorded milestones follow it (a skipped Validation is absent). The questions themselves are
   * decided by the approval port, per gate, at the moment they are asked. */
  autonomy?: { skips: () => SkipSettings; /** A loop question that carries J.O.B.S's proposed send-back is answered with it, up to LOOP_AUTO_MAX times a run, without asking. */ loopSendBack?: () => boolean; /** `jobs.tests.askWhenTheyCannotRun`: a suite that cannot run here is a question before the run goes on. Off or absent: the run goes on, marked not verified. */ askWhenTestsCannotRun?: () => boolean; /** Flow is at work: criteria nothing proved go on, named in the pull request, and the pull request opens; the person decides at the merge. */ flow?: () => boolean };
  /** How the person wants a ticket developed (the flow "Develop a ticket"). Absent or unreadable: the original, and that is said. */
  recipe?: (ticketKey: string) => Promise<Recipe>;
  /** A notice the person put between two steps of it. */
  tell?: (x: DevExtra, key: string, runId: string) => Promise<void>;
  /** Stage M: where the run writes what the cockpit shows: its milestones, worktrees, the files of a pending gate, each step's phases. */
  record?: RunRecorder;
  /** Stage M (M-4 seam): replaces the one function Development and Tests call to write code. See `WriterRequest`. */
  writer?: WriterFn;
  /** Stage W: every run in its OWN worktree. Absent: the run works in the checkout it is given (the pre-W behaviour, kept for hosts and tests that do not wire it). */
  worktrees?: WorktreeSupport;
  /** What earlier runs of a ticket produced (research, plan, whether the plan was approved), reused by the next run of the same ticket text. */
  memory?: RunMemory;
  /** A ticket the person took over from someone else: its run starts with Checkout & Pull of the previous owner's branch. */
  takeover?: { applies: (key: string) => Promise<boolean> | boolean; done: (key: string) => void; /** The one branch a branch takeover continues. */ branch?: (key: string) => string | undefined };
  /** Backlog refine-first: asked before anything else; `go: false` ends the run as a refusal with its reason (open ambiguities, "Resolve first"). */
  /** Stage R (R1): the criteria the checker verifies, from the SAME assembly the cockpit's Criteria tab shows (acceptance/service.ts
   * `criteriaFor`). Absent or failing: the ladder's deterministic rungs over the ticket text, then one criterion (the ticket's own request). */
  criteria?: (ticketKey: string) => Promise<{ lines: string[] }>;
  /**
   * The
   * criteria proposed for a ticket that has none of its own (none written, none confirmed). Undefined: it has its own, or none could be proposed.
   */
  proposeCriteria?: (ticketKey: string) => Promise<string[] | undefined>;
  /** The plan was approved with the proposed criteria: they become the ticket's (confirmed, and written to it in Jira). Answers what was done, in words. */
  adoptCriteria?: (ticketKey: string, criteria: string[]) => Promise<string>;
  /** Stage R (R5): the research step. `sources` is called once per run (build the source list there, with `defaultSources`); the fenced
   * blocks go to the writer prompt, the trace has titles, refs, flags and sizes but never the text. Absent or empty: the old behaviour. */
  research?: {
    sources: () => readonly ResearchSource[];
    /** C1: the host already ran the research to choose the repo; this is its fenced text, so it is not gathered twice. */
    precomputed?: string;
    /** The ticket's open pull requests with review comments waiting (prReviews.ts). Read FRESH every run (reviews change, the ticket
     * does not), added to the research; with any, the plan addresses them instead of planning the implementation again. */
    reviews?: (ticketKey: string) => Promise<ResearchBlock[]>;
  };
  startGate?: (ticketKey: string) => Promise<{ go: true } | { go: false; reason: string }>;
  /** C1 M3: the writer's file context. Before its first request the writer gets the files the ticket names, the open editor file and the files
   * the ticket's words rank (acceptance/doubleCheck.ts), over the run's checkout(s). With none, the run stops before any model request. Absent: the old behaviour. */
  /** How the Tests step looks for an E2E setup in a repository (e2e.ts). Absent: the real file system. */
  e2eFs?: E2eFs;
  candidates?: {
    /** `git ls-files` / `git grep` over a checkout (acceptance/wiring.ts `GitRepoFiles`). */
    repoFiles: (root: string) => RepoFiles;
    /** The editor's open file as a path relative to `root`, when it is inside that checkout. */
    activeFile?: (root: string) => string | undefined;
  };
}

/** What one repo of a multi-repo ticket holds: its own branch, commit and changed files. */
export interface RepoOutcome {
  repo: string;
  branch: string;
  sha: string;
  message: string;
  filesChanged: string[];
  /** Set once its pull request exists. */
  prUrl?: string;
  reused?: boolean;
}

export type PipelineLocalResult =
  /** `needsYou` (Stage W): the run stopped on something only the person can settle (a diverged branch, a patch that does not apply); the files are named in `reason`. */
  | { kind: 'refused'; reason: string; needsYou?: { files: string[] }; incidentReport?: string }
  /** The engine did not apply anything (declined, nothing proposed, error): its own result. Nothing was committed. */
  | { kind: 'not_applied'; result: DevAgentResult }
  /** A resume: the writer had nothing left to change, the tree is clean and the branch already carries the work. `filesChanged` is
   * read from git (J8: `merge-base..HEAD` plus the tree), never from this run's memory. Nothing was committed by this run. */
  | { kind: 'already_committed'; branch: string; filesChanged: string[]; result: DevAgentResult }
  /** Written but deliberately not committed: a probable secret, a declined popup, or nothing changed. */
  /** `ended`: nothing stopped it, its flow has no step after this one. */
  | { kind: 'uncommitted'; reason: string; files: string[]; incidentReport?: string; ended?: true }
  | {
      kind: 'committed';
      branch: string;
      sha: string;
      message: string;
      /** The ticket title and the writer's own summary of the change (the pull request body uses them). */
      title: string;
      summary: string;
      /** J8: `merge-base(default)..HEAD` plus the working tree, read from git. */
      filesChanged: string[];
      secrets?: { count: number; labels: string[] };
      /** Set when the post-commit checks could not prove the work (no test command, the checker could not run). */
      unverified?: string;
      /** A multi-repo ticket that touched another checkout: one entry per touched repo, in landing order. The fields above are
       * the first repo's, except `filesChanged`, which lists every repo's files labelled `repo: path`. */
      repos?: RepoOutcome[];
    }
  /** Committed, the repo's commands passed and the checker found every acceptance criterion met. Not delivered:
   * `notDelivered` says why (a declined push or pull request) and is absent when no publish step is wired. */
  | {
      kind: 'verified';
      branch: string;
      sha: string;
      message: string;
      title: string;
      summary: string;
      filesChanged: string[];
      /** The commands that ran and passed, as written. */
      commands: string[];
      verdicts: Verdict[];
      /** Writer retries it took (0 = the first commit passed). */
      retries: number;
      /** Pushed on the person's word although the checker could not judge every criterion (it could not read every changed source file). */
      unverified?: string;
      notDelivered?: string;
      repos?: RepoOutcome[];
      /** R9: what the docs step did, in a sentence (also in the pull request body when it failed). Absent: no docs step ran. */
      docs?: string;
    }
  /** Verified, pushed, and a pull request exists (opened now, or an open one for the branch was reused). Never merged. */
  | {
      kind: 'delivered';
      branch: string;
      sha: string;
      message: string;
      filesChanged: string[];
      commands: string[];
      verdicts: Verdict[];
      retries: number;
      prUrl: string;
      reused: boolean;
      unverified?: string;
      repos?: RepoOutcome[];
      docs?: string;
      /** Stage Q: repos the person left out of a "push only these" answer (committed on their branch, not pushed), and repos pushed without a pull request. */
      notPushed?: string[];
      noPr?: string[];
    }
  /** Verified, but the push or the pull request failed (a pre-push hook said no, gh failed, a guard refused). The work stays committed. */
  | { kind: 'delivery_failed'; step: 'setup' | 'push' | 'pr'; branch: string; sha: string; filesChanged: string[]; detail: string; pushed: boolean; incidentReport?: string; repos?: RepoOutcome[] }
  /** The checks still failed after MAX_FIX_RETRIES retries. The work stays committed on the branch. */
  | {
      kind: 'checks_failed';
      stage: 'tests' | 'validation';
      branch: string;
      sha: string;
      filesChanged: string[];
      detail: string;
      retries: number;
      /** The writer rounds the Tests step already gave the same failure. */
      testRounds?: number;
      incidentReport?: string;
      repos?: RepoOutcome[];
    }
  /** A hook (or git) rejected the commit. `hook` is its own message; the work stays uncommitted. */
  | { kind: 'commit_failed'; hook: string; files: string[]; incidentReport?: string; /** the hook ran past the time limit: nothing is known about the code. */ timedOut?: true };

export interface ValidateAnswer {
  status: string;
  message?: string;
  verdicts?: { acc: string; met?: boolean; reason?: string }[];
}

export interface ScanAnswer {
  found: boolean;
  count: number;
  labels: string[];
}

/**
 * The ONE assembly of the acceptance criteria a change is judged against (R1: producer and judge share one list). The cockpit's service first
 * (`criteriaFor`, the same list the Criteria tab shows); else the deterministic rungs over the ticket text (acceptance/assemble.ts); else, only when
 * `titleFallback` is on (the default, the pipeline's checker), one criterion: the ticket's own request. The in-depth review (viewers/panel.ts) calls it with
 * `titleFallback: false`, so a ticket that wrote no criteria still gets no invented one there, exactly as before. `vscode`-free.
 */
export async function acceptanceFor(
  deps: { criteria?: (key: string) => Promise<{ lines: string[] }>; trace?: (line: string) => void },
  key: string,
  ticket: { title: string; description: string; type?: string },
  opts: { titleFallback?: boolean } = {},
): Promise<string[]> {
  if (deps.criteria) {
    try {
      const got = await deps.criteria(key);
      if (got.lines.length > 0) return got.lines;
    } catch (err) {
      deps.trace?.(`[jobs-devagent] pipeline criteria service failed, using the ticket text: ${message(err)}`);
    }
  }
  try {
    const a = assembleCriteria(extractDeterministic({ summary: ticket.title, description: ticket.description }), ticket.title, ticket.type);
    if (a.source === 'fallback' && opts.titleFallback === false) return [];
    return checkerLines(a.items);
  } catch {
    return opts.titleFallback === false ? [] : fallbackAcceptance(ticket.title);
  }
}

export function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const MAX_FILES_SHOWN = 20;

/** The most of a change's diff a Validation question carries (the rest is in the worktree). */
export const MAX_DIFF_SHOWN = 24_000;

/** How a Self-Review finding of the code's own test-weakening check starts. */
/**
 * The send-back J.O.B.S proposes when the
 * writer says there is nothing more to change: read the failure against the code under test, and fix the TEST when the test is what is wrong.
 */
export function loopSuggestion(stage: string, detail: string): string {
  const failure = detail.replace(/\s+$/, '').slice(0, 1800);
  if (stage === 'validation') {
    return `Some acceptance criteria are still not proven. For each one below, add or fix the test that proves it against the code as it is (do not add behaviour the plan does not have; a criterion that says "can" means nothing may block it, not that it happens by itself).\n${failure}`;
  }
  // The instruction says
  // WHICH test fails and HOW (expected, received, where), and a failure that is not a test (an import, a typecheck, a lint) gets its own instruction
  if (/^Imports of files that do not exist/i.test(detail)) {
    return `Point each import below at the file it means (the likely ones are named) or remove it; do not create a file only to satisfy an import.\n${failure}`;
  }
  const g = failureGist(detail);
  if (g.tests.length || g.lines.length) {
    const what = [
      g.tests.length ? `Failing: ${g.tests.slice(0, 3).join('; ')}${g.tests.length > 3 ? ` (and ${g.tests.length - 3} more)` : ''}.` : '',
      g.lines.length ? `It fails with:\n${g.lines.map((l) => `  ${l}`).join('\n')}` : '',
      g.at ? `At ${g.at}.` : '',
    ].filter(Boolean).join('\n');
    return `${what}\nDecide which side is wrong for THIS assertion: the test's expectation and setup (mocks and their reset, what else calls the mocked function, setup order, the data it builds) or the code under test. Fix that side only; do not weaken or skip the test.\n\nThe full output:\n${failure}`;
  }
  return `The ${stage} check still fails. Read the failing assertion next to the code under test (enum values and their casing, mocks and their reset, setup order, the data the test builds). If the test is what is wrong, fix the test; if the code is, fix the code. Change only what this failure needs.\n${failure}`;
}

/**
 * The core of a test runner's failure output: the failing tests' names (Jest/Vitest `● a › b`, mocha `1) a b`, pytest `FAILED a::b`), the
 * expected/received lines, and the first source location that is not in node_modules or the runner itself.
 */
export function failureGist(output: string): { tests: string[]; lines: string[]; at?: string } {
  const strip = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, '');
  const rows = output.split(/\r?\n/).map(strip);
  const tests: string[] = [];
  const lines: string[] = [];
  let at: string | undefined;
  for (const r of rows) {
    const t = r.trim();
    const name = /^●\s+(?!Console\b)(.+)$/.exec(t)?.[1] ?? /^FAILED\s+(\S+::\S+)/.exec(t)?.[1] ?? /^\d+\)\s+(.+)$/.exec(t)?.[1];
    if (name && !tests.includes(name.trim())) tests.push(name.trim());
    if (/^(Expected|Received)\b.*:|^(?:-\s*Expected|\+\s*Received)\b|^expect\(.+\)\.|^AssertionError\b|^E\s{2,}assert/.test(t) && lines.length < 8 && !lines.includes(t)) lines.push(t.slice(0, 240));
    if (!at) {
      const loc = /\(?((?:[A-Za-z]:)?[^\s()]+\.(?:[cm]?[jt]sx?|py)):(\d+)(?::\d+)?\)?\s*$/.exec(t);
      if (loc && /^at\b|^>?\s*\d+\s*\||^\S+\.(?:[cm]?[jt]sx?|py):\d+/.test(t) && !/node_modules|node:internal|jest-circus|\/jest\//.test(loc[1]!)) at = `${loc[1]!.replace(/^.*?\b(src|test|tests|lib|app)\//, '$1/')}:${loc[2]}`;
    }
  }
  return { tests, lines, ...(at ? { at } : {}) };
}

/** Said to a writer that answered "no change" while a test still fails. */
export const NO_CHANGE_ON_RED =
  '"No change" is not an answer while this test fails: the suite ran on your change and failed with the output below. Either the test is wrong (its expectation, its mocks and their reset, its setup) or the code is. Read the expected and received values and the line it fails at, then fix the one that is wrong.';

/** The ticket's own words, for a check that asks whether the ticket names something (a failing test it is about). */
export const ticketWords = (ctx: RunCtx): string => (ctx.state ? `${ctx.state.ticket.title}\n${ctx.state.ticket.description ?? ''}` : '');

/** A review that says it could not see the change (its pass is on nothing). */
export const SAW_NO_CODE = /\bno code was (?:shown|provided|visible)\b|\b(?:the )?diff (?:was|is) (?:not available|unavailable|empty)\b|\b(?:could|can) ?not see (?:the|any) (?:code|change|diff)\b|\ball (?:\w+ )?changed files were cut\b/i;

/** A writer saying the ticket's work is already there (in the code, on the base branch, done by another ticket). */
export const ALREADY_DONE = /\balready (?:implemented|done|in place|present|exists?|handled|covered|on (?:the )?(?:main|base|default) branch)\b|\bwas implemented (?:in|by)\b|\bnothing (?:left )?to (?:change|do|implement)\b|\bno (?:code )?changes? (?:is |are )?(?:needed|required)\b/i;

/** The most loop questions a run answers with the proposed send-back by itself (jobs.autonomous.loopSendBack). */
export const LOOP_AUTO_MAX = 2;

/** What a test run writes by itself (snapshots, coverage, test reports): put back or removed after a check, never stashed. */
export const GENERATED_BY_TESTS = /(^|\/)(__snapshots__\/|coverage\/|\.nyc_output\/|junit[^/]*\.xml$|test-results?\/|reports?\/junit)|\.snap$/;

export const WEAKENING_PREFIX = "J.O.B.S's test check:";

export const clipText = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max)}\n... (the rest is in the plan file)`);

/** The Tests step's instruction to the writer: tests for every acceptance criterion of the change, in the repo's own setup. The unit tests always;
 * where a repository has an E2E setup (`e2e`, per repo), the E2E specs for the criteria too, in that framework's conventions; where none has one, it says so. */
export function testsTask(criteria: string[], e2e?: readonly { repo: string; setups: readonly E2eSetup[] }[], maps: readonly TestMapView[] = []): string {
  const list = criteria.length > 0 ? criteria.map((c, i) => `${i + 1}. ${c}`).join('\n') : '(no criteria are written: cover what the ticket asks for)';
  const base = `The code change is written and approved. Now write or update the automated tests so that EVERY acceptance criterion below is covered by at least one test, using the repository's own test framework and conventions. Always write or update the unit tests of the change. Change test files only, unless a test cannot be written without a small testability change. If the change is already fully covered, change nothing.\nAcceptance criteria:\n${list}`;
  // The repository's own test map (setup mapped it): the new tests are written the same way, after the examples given as context.
  const mapped = maps.length
    ? `\n\nThis repository's tests, as setup mapped them (write the new ones the same way: same folder, file naming, framework and helpers as the example files you are given):\n${maps
        .map((m) => `- ${m.repo ? `${m.repo} ` : ''}${m.kind}${m.framework ? ` (${m.framework})` : ''}${m.specs ? `: ${m.specs}` : ''}${m.bdd ? `; ${m.bdd}` : ''}${m.examples?.length ? `; e.g. ${m.examples.join(', ')}` : ''}`)
        .join('\n')}\nEvery suite runs in full after you write the tests, and J.O.B.S validates them.`
    : '';
  if (!e2e) return base + mapped;
  const withSetup = e2e.filter((r) => r.setups.length > 0);
  const without = e2e.filter((r) => r.setups.length === 0).map((r) => r.repo);
  const parts = withSetup.map(
    (r) =>
      `${r.repo} has an end-to-end setup (${r.setups.map((s) => `${s.framework}: ${s.evidence}${s.hint ? `; ${s.hint}` : ''}`).join('; ')}). In addition to the unit tests, add or update the E2E specs that cover the acceptance criteria above in ${r.setups.length === 1 ? 'that framework' : 'those frameworks'}, following the conventions of the existing specs there (their folder, naming, selectors, fixtures and helpers). Do not add a new E2E framework.`,
  );
  if (without.length) parts.push(`No E2E setup in ${without.join(', ')}: unit tests only there; do not add an E2E framework.`);
  return `${base}\n\n${parts.join('\n')}${mapped}`;
}

/** `repo sha on branch ("message")` per repo, for a result that spans several. */
export function reposText(repos: RepoOutcome[]): string {
  return repos.map((o) => `${o.repo} ${o.sha} on ${o.branch} ("${o.message}")`).join(', ');
}

/** A run that stopped short of its goal for a reason J.O.B.S cannot settle (a setup stop, a writer with no edits, a hook, checks,
 * the push or the PR) is the person's to decide: its row is Needs you until they answer and the run goes on. The text says why. `undefined` for a run
 * that finished (committed, verified, delivered) and for a stop that WAS the person's decision ("You declined ..."). */
export function stopNeedsYou(r: PipelineLocalResult): string | undefined {
  if (r.kind === 'committed' || r.kind === 'verified' || r.kind === 'delivered') return undefined;
  if (r.kind === 'uncommitted' && (r.ended || /^You declined\b/.test(r.reason))) return undefined;
  if (r.kind === 'uncommitted' && r.reason.startsWith(REPLACED_PREFIX)) return undefined; // The run that replaced it carries the row on
  return pipelineResultText(r);
}

/** Plain text for the command log and the notification. */
/** The checks that passed, or that none ran on the final change. */
export function passedText(commands: readonly string[], lead = false): string {
  if (commands.length === 0) return `${lead ? 'No' : 'no'} check passed on the final change (none ran, or you went on past a failing one).`;
  return `${lead ? 'Passed' : 'passed'}: ${commands.join(', ')}.`;
}

export function pipelineResultText(r: PipelineLocalResult): string {
  switch (r.kind) {
    case 'refused':
      return r.reason;
    case 'not_applied':
      return `Nothing was committed. ${r.result.kind === 'applied' ? '' : 'The developer agent did not apply edits.'}`.trim();
    case 'already_committed':
      return `Nothing new to write: the work is already committed on ${r.branch}. The branch changes ${r.filesChanged.length} file(s) in all (${r.filesChanged.slice(0, MAX_FILES_SHOWN).join(', ')}). Nothing is pushed.`;
    case 'uncommitted':
      return r.incidentReport ? `${r.reason} A breakage report was written to ${r.incidentReport}.` : r.reason;
    case 'commit_failed':
      return `Your repository's commit hook rejected the commit (and the writer could not fix it), so the edits stay uncommitted (staged) for a retry. The hook said:\n${r.hook}${r.incidentReport ? `\nA breakage report was written to ${r.incidentReport}.` : ''}`;
    case 'committed': {
      const tail = r.secrets ? ` WARNING: ${r.secrets.count} probable secret(s) (${r.secrets.labels.join(', ')}) are in the branch diff; do not push it.` : ' No probable secrets in the branch diff.';
      const open = r.unverified ? ` Not verified: ${r.unverified}.` : '';
      if (r.repos) return `Committed ${reposText(r.repos)}. The branches change ${r.filesChanged.length} file(s) in all (${r.filesChanged.slice(0, MAX_FILES_SHOWN).join('; ')}).${tail}${open} Nothing is pushed.`;
      return `Committed ${r.sha} on ${r.branch} ("${r.message}"). The branch changes ${r.filesChanged.length} file(s) in all.${tail}${open} Nothing is pushed.`;
    }
    case 'verified': {
      const fixes = r.retries > 0 ? ` It took ${r.retries} writer retr${r.retries === 1 ? 'y' : 'ies'}.` : '';
      const where = r.notDelivered ? ` Not delivered: ${r.notDelivered}` : ' Nothing is pushed.';
      const docs = r.docs ? ` ${r.docs}` : '';
      const committed = r.repos ? `Committed ${reposText(r.repos)}. The branches change ${r.filesChanged.length} file(s) in all (${r.filesChanged.slice(0, MAX_FILES_SHOWN).join('; ')}).` : `Committed ${r.sha} on ${r.branch} ("${r.message}"). The branch changes ${r.filesChanged.length} file(s) in all.`;
      return `verified. ${committed} ${passedText(r.commands, true)} ${criteriaMet(r.verdicts, r.unverified)}.${fixes} No probable secrets in the branch diff.${docs}${where}`;
    }
    case 'delivered': {
      const fixes = r.retries > 0 ? ` It took ${r.retries} writer retr${r.retries === 1 ? 'y' : 'ies'}.` : '';
      if (r.repos) {
        const prs = r.repos.map((o) => `${o.repo}: ${o.prUrl ?? 'no pull request'}${o.reused ? ' (an open one was reused)' : ''}`).join('; ');
        return `delivered. Verified ${reposText(r.repos)}: ${criteriaMet(r.verdicts, r.unverified, false)}, ${passedText(r.commands)}${fixes} ${r.notPushed || r.noPr ? 'Pushed with a pull request' : 'Pushed in every repo, with a pull request each'}: ${prs}${r.notPushed ? ` Not pushed (committed on ${r.notPushed.length === 1 ? 'its' : 'their'} branch): ${r.notPushed.join(', ')}.` : ''}${r.noPr ? ` Pushed without a pull request: ${r.noPr.join(', ')}.` : ''}${r.docs ? ` ${r.docs}` : ''} Not merged: J.O.B.S never merges.`;
      }
      return `delivered. Verified ${r.sha} on ${r.branch} ("${r.message}"): ${criteriaMet(r.verdicts, r.unverified, false)}, ${passedText(r.commands)}${fixes} Pushed, and ${r.reused ? 'the open pull request was reused' : 'a pull request was opened'}: ${r.prUrl}${r.docs ? ` ${r.docs}` : ''} Not merged: J.O.B.S never merges.`;
    }
    case 'delivery_failed': {
      const what = r.step === 'pr' ? 'the pull request' : r.step === 'push' ? 'the push' : 'the push (a guard refused it)';
      const kept = r.step === 'pr' ? `${r.branch} is pushed` : `The verified work stays committed on ${r.branch}, not pushed`;
      if (r.repos) return `Verified ${reposText(r.repos)}, but ${what} failed. ${r.pushed ? 'Some branches may already be pushed (the detail says which)' : 'Nothing was pushed'}; the verified work stays committed.\n${r.detail}${r.incidentReport ? `\nA breakage report was written to ${r.incidentReport}.` : ''}`;
      return `Verified ${r.sha} on ${r.branch}, but ${what} failed. ${kept}.\n${r.detail}${r.incidentReport ? `\nA breakage report was written to ${r.incidentReport}.` : ''}`;
    }
    case 'checks_failed': {
      const what = r.stage === 'tests' ? "the repository's typecheck or test command" : 'the acceptance check';
      // Counts the rounds the Tests step already gave the writer on the same failure
      const rounds = r.retries + (r.testRounds ?? 0);
      const after = rounds === 0 ? 'with no writer round (the writer said it had nothing more to change)' : `after ${rounds} writer round${rounds === 1 ? '' : 's'}${r.testRounds ? ` (${r.testRounds} in Tests, ${r.retries} in Checks)` : ''}`;
      return `The change is not verified: ${what} still failed ${after}. The work stays in the run's worktree on ${r.branch}, uncommitted, for you to look at. Nothing is committed or pushed.\n${r.detail}${r.incidentReport ? `\nA breakage report was written to ${r.incidentReport}.` : ''}`;
    }
  }
}

export async function changeTime(root: string, files: readonly string[]): Promise<number> {
  if (!root) return Number.MAX_SAFE_INTEGER;
  let at = 0;
  // documentation the run writes after the tests (docs/…md) changes nothing a suite runs
  for (const f of files.filter((x) => !/\.(md|mdx|rst|txt)$/i.test(x) && !/^docs\//.test(x.replace(/\\/g, '/')))) {
    const s = await fsStat(resolvePath(root, f)).catch(() => undefined);
    if (s) at = Math.max(at, s.mtimeMs);
  }
  return at;
}

export function isE2eCriterion(text: string): boolean {
  return /\b(cypress|playwright|detox|e2e|end-to-end)\b|\.cy\.[jt]sx?\b|\.e2e\.[jt]sx?\b|\.feature\b/i.test(text);
}
