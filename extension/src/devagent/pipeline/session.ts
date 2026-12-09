// J5/J8, reshaped by Stage M (2026-10-21): the Dev pipeline's local writer, as nine milestones. The standalone developer agent (../engine.ts) edits the
// working tree and nothing else; in a pipeline run the same engine writes, and this session adds what a run needs around it, in this order:
//   1 Research     setup (a worktree on the ticket branch, setup.ts / worktree.ts), the branch guard, the Stage R research, the writer's candidate files
//   2 Planning     the plan (plan.ts: the `plan` role, Opus, assembled from the ticket when no planner answers); the person approves it (Yes / revise = the
//                  planner writes it again / No)
//   3 Development  the writer edits the worktree following the plan. NOTHING IS COMMITTED until step 8: every fix round edits the worktree
//   3b Self-Review the `plan` role reads the change against the plan and the criteria before the person sees it (selfReview.ts); blocking
//                  findings go back to Development (MAX_SELF_REVIEW_ROUNDS reviews per change), the rest is shown on the Validation question
//   4 Validation   the person reviews the diff (`gateFiles`: the +/- of every file); a revise goes back to Development
//   5 Tests        the writer writes or updates tests per acceptance criterion
//   6 Checks       lint and the test suites (checks.ts), then the criteria checker; a failure goes back to Development, bounded (MAX_FIX_RETRIES)
//   7 Documentation docs for the touched files (docsStep.ts), written into the worktree, committed with the rest
//   8 Commit & Push  ONE question for all repos; the commit (hooks run; a rejection goes back to Development), then the push (publish.ts)
//   9 PR           open or reuse the pull request, then Jira to In Review (publish.ts)
// Every question is a gate (gates.ts): Yes, No, or "Answer in chat" (`jobs_answerGate`: approve, approve-subset, decline, revise). Autonomy per gate is decided by
// the approval port, never here; the session only logs a skipped gate to Activity. The run records its milestones when it starts (`deps.record`), so a
// toggle in the middle never reshapes the bar; a step reports its phases with `emitPhase` (progress.ts); Development and Tests write through ONE function
// (`writeStep`, replaceable by `deps.writer`: the wave-2 team orchestrator).
// A failure of the commands or an unmet criterion goes back to the writer with the output, up to MAX_FIX_RETRIES times; after that the step ends in
// `checks_failed` with a breakage report and the work stays uncommitted in the worktree. A hook rejection goes back to Development the same way. With `publish`
// wired, a `verified` outcome goes on to push and a pull request; merge is never allowed.
// A ticket across several repos (`repos`, see repos.ts): the writer routes each edit to the checkout its `repo` field names; every touched repo is guarded on
// its own ticket branch before anything is written, has its own checks, commit (hooks respected) and push; the checker reads all the checkouts; the push and the
// pull request run per repo behind ONE question each, only once EVERY repo verified. A failure in one repo stops the run before any push.
// No `vscode` import.

import { writerSaid } from './team.js';
import { forTicket } from '../../projects/projects.js';
import { poHandover, type PoHandover } from '../../po/handover.js';
import type { BudgetLimits } from '../../budget/ports.js';
import { budgetParams } from '../../live/budgetParams.js';
import { contextParams } from '../../live/contextParams.js';
import type { TicketSourcePort } from '../../live/ports.js';
import { TICKET_KEY_RE } from '../../live/ticketSource.js';
import type { DevAgentInput, DevAgentResult, DevAgentUi, DevSlot } from '../engine.js';
import { resolvedSubPlans } from './developer.js';
import { access as fsAccess, readFile, rm, stat as fsStat } from 'node:fs/promises';
import { hardlines } from '../../hardlines/index.js';
import { missingImports, missingImportsText, type MissingImport } from './imports.js';
import { isTestPath } from '../../knowledge/languages.js';
import { decideLoop, entryCap, isCreditStop, lateFindings, newLoop, removedByFix, SELF_REVIEW_MAX_ROUNDS, type SelfLoopState } from './selfLoop.js';
import { createDisputeChain, type DisputeCase, type DisputeChain } from './disputes.js';
import { settleWithPerson, type DisputePersonDeps, type PersonOutcome } from './disputePerson.js';
import { VERDICT_LABEL } from './disputeProposer.js';
import { buildReviewInput, embedOrder, embedRank, type ReviewRoot } from '../../review/input.js';
import { CheckoutReader } from '../../review/checkout.js';
import { basename, join, resolve as resolvePath } from 'node:path';
import { checkTicketBranch } from './branchGuard.js';
import { runResearch } from '../../research/step.js';
import type { ResearchBlock, ResearchSource } from '../../research/sources.js';
import { assembleCriteria, checkerLines } from '../../acceptance/assemble.js';
import { criteriaMarks, proofNote, type CriterionProof } from '../../acceptance/marks.js';
import { autoProofs, passedSince } from './criterionProof.js';
import { readJournal, runJournal, type JournalRead } from './runJournal.js';
import { extractDeterministic } from '../../acceptance/extract.js';
import type { BaseTypecheck } from './typecheckBase.js';
import { testWeakenings, weakeningLines } from './testWeakening.js';
import { keepUnlessCovered, rebuttalText, sameFinding, verifyRebuttal, type Citation } from './selfReviewEvidence.js';
import { fallbackAcceptance, runConfiguredChecks, DEFAULT_CHECK_TIMEOUT_MS, type CheckRunner, type RepoCommands } from './checks.js';
import { blockedFilesMessage, isWorktreeGit, type CommitResult, type GitStep, type PipelineGitPort, type WtGit } from './gitOps.js';
import { ensureWorktree, type InstallResult, type WorktreeLocale } from './worktree.js';
import { clearTransferred, transferChanges, type TransferFs, type Transferred } from './promotion.js';
import { SetupState, setupBranch } from './setup.js';
import { commitHeadline, commitShapeOf, DEFAULT_COMMIT_MESSAGE, fitBranchName, fitCommitMessage, hookKind, huskyBranchRules, huskyCommitPattern, renderCommitMessage } from './messages.js';
import { deliver, deliverMany, writeNotReached, type PublishDeps, type PushApproval, type RepoDelivery } from './publish.js';
import { fullDocsApprovalTitle, docsApprovalDetail, docsApprovalDetailMany, docsApprovalTitle, docsApprovalTitleMany, docsForRepo, docsForRepos, type DocsClosing, type DocsManyAnswer, type DocsOutcome, type DocsStepInput } from './docsStep.js';
import type { PipelineRepo, RepoEntry, RepoMap } from './repos.js';
import type { ApprovalAction, ApprovalMeta } from '../../autonomy/approvals.js';
import { NO_FURTHER_CHANGE, type ChecklistItem, type DisputeAsk, type GateAnswer, type GateRegistry, type GateRepo, type GateStep } from './gates.js';
import { validationBrief, type BriefCriterion } from './validationBrief.js';
import { contextHintFiles, findCandidateFiles, namedFiles, REFERS_TO_SIBLINGS, siblingFiles, symbolFiles } from './candidateFiles.js';
import type { RepoFiles } from '../../acceptance/doubleCheck.js';
import { tunable } from '../../resilience/tunables.js';
import type { ChangeFile, RunStep } from '../../cockpit/ledger.js';
import { NONE_SKIPPED, skippedLine, type SkipGate, type SkipSettings } from '../../autonomy/perGate.js';
import { buildSteps, STEP_DEFS } from './steps.js';
import { pickTakeoverBranch } from './takeover.js';
import { retainDelivered, reviewBasis, reviewKey, ticketHash, type RunMemo, type RunMemory } from './runMemory.js';
import { bindRun, emitPhase, filesLine, openBehind, startStep, type RunRecorder } from './progress.js';
import { getBudgetHub, scopeOf } from '../../budget/hub.js';
import { mechanicalPlan, type PlanInput, type PlanPort, type PlanResult } from './plan.js';
import { existsInRoots, type NotAchievable, type ProtectedFile, type StructuredPlan } from './planContract.js';
import type { PlanStore } from './planStore.js';
import { applyPersonPicks, type StepPicks } from '../conductor/picks.js';
import { pushConsent, type PushConsent } from './pushConsent.js';
import { planStopText } from '../conductor/stops.js';
import { conduct } from '../conductor/conductor.js';
import { crossRepoLinks, deriveThresholds, detectTrigger, directEligible, escalation, type PastRun, type Thresholds } from '../conductor/lane.js';
import { findingLine, selfReviewTask, type SelfReviewFinding, type SelfReviewPort, type SelfReviewResult } from './selfReview.js';
import { changeFingerprint, noSuiteCovers, runTestSuites, testsFixTask, type SuiteOutcome, type SuiteProbe } from './testRun.js';
import type { TestMapView, TestValidatorPort } from './testValidate.js';
import { detectE2e, e2eLine, nodeE2eFs, type E2eFs, type E2eSetup } from './e2e.js';
import { e2eSuitesFor, isE2ePath, type SuiteConfig, type ToolFiles } from './checkTools.js';
import { changedExcerpt } from './checkerContext.js';
import type { ProofArtifact, ProofAttestation, SuiteResult, TestingPort } from '../../testing/proof.js';
import { createHash } from 'node:crypto';
import { PROCEED_UNVERIFIED, TEST_MANUALLY } from './gateOptions.js';
import { runTestingAgent, weighUnverified, type TestingAsk, type TestingOutcome } from './testingAgent.js';
import { probeRefusal, serveRefusal, teardownsFor } from '../../testing/recipe.js';
import { findBeyond, type BeyondItem } from './beyond.js';
import { fsInspectEnv } from './scriptInspect.js';
import { MANUAL_HEADING } from '../../cockpit/gateApprove.js';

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

/** What a host gives the session so each run gets its own worktree. */
export interface WorktreeSupport {
  /** Makes a git for a worktree path (real: `new PipelineGit(runner, path)`). */
  gitFor: (path: string) => WtGit;
  /** `jobs.pipeline.worktreeRoot`; empty or absent: `<repo parent>/<repo>-worktrees`. Read per run. */
  worktreeRoot?: () => string | undefined;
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
interface RunCtx {
  git: PipelineGitPort;
  root: string;
  /** Set once the run's worktree exists. */
  worktree?: { path: string; branch: string; git: WtGit };
  /** Multi-repo, worktree mode: the other repos' worktrees, filled as edits touch them. */
  others: Map<string, { git: WtGit; root: string; branch: string; originGit: WtGit; originRoot: string }>;
  /** This run's id, as its gates carry it. */
  runId: string;
  /** The run started on a change already in the worktree (kept, not developed again). */
  heldAtStart?: boolean;
  /** What the Tests step ran, per repo label ('' for a single repo): the change's fingerprint then, the suites that passed on it, and the
   * suites that could not run here that the person chose to go on without. The Checks step runs neither again. */
  testsDone?: Map<string, { fingerprint: string; passed: string[]; unavailable: string[]; notCovered?: string[]; /** What each failing suite said. */ failed?: Map<string, string>; /** the end-to-end suites that passed (an automated E2E J.O.B.S can run itself). */ e2ePassed?: string[] }>;
  /** Tests spent its writer rounds on failing suites and handed them to Checks, on this worktree state (by repo label). */
  testsGaveUp?: Map<string, string>;
  /** The last Tests pass's evidence (each suite's result, the environment it needed, the artifacts it left), for the PR and the merge. */
  proof?: { suites: SuiteResult[]; prepared: string[]; artifacts: ProofArtifact[] };
  /** The E2E suites that passed in the last Checks pass, by repo label. */
  checksE2e?: Map<string, string[]>;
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
  /** What the Tests step could not prove (suites that could not run, validation findings left): the change is pushed only on the person's word. */
  testsUnverified?: string[];
  /** What the Tests step's validation said per criterion (read against the tests that ran), for Self-Review, which now comes after it. */
  testsProof?: { criteria: { n: number; met: boolean; note?: string }[]; summary?: string };
  /** The Tests step ran on the change Self-Review is about to read. */
  testsRan?: boolean;
  /** The run got as far as the push and the pull request (otherwise `submission.md` says it never did). */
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
class RunReplaced extends Error {}

/** The reason a `replaced` run ends with (`uncommitted`, so nothing is announced as a failure; the host leaves the row to the run that replaced it). */
export const REPLACED_PREFIX = 'Replaced:';

/** What `runLocal` settled on, kept for a revise round (Stage Q). */
interface RunState {
  key: string;
  ticket: { title: string; description: string; type?: string };
  branch: string;
  settings: PipelineSettings;
  research: string;
  branches: Map<string, string>;
  /** The plan the person approved (or autonomy trusted); the writer follows it. */
  plan?: string;
  /** what an earlier run of this ticket text left (runMemory.ts), when there is something. */
  memo?: RunMemo;
  /** B8b M4: Direct until a trigger escalates it to Planned (then never Direct again in this run). Unset: no lane. */
  lane?: 'direct' | 'planned';
  laneRecorded?: boolean;
  /** B8b M6: the approved plan as data, read at push time for the workflow and destructive-migration consent. */
  planStructured?: StructuredPlan;
  /** The files the work follows as its precedent (the other list pages): the writer, Self-Review and the checker all read them. */
  references?: string[];
  /** The latest Self-Review's verdict on each acceptance criterion, for the Validation question's account of the change. */
  reviewCriteria?: BriefCriterion[];
  /** B8d: set by `conductDevelopment` when a sub-plan failed or was stopped: the Needs-you text the workflow ends the Development step with. */
  conductStop?: string;
  /** B8c: the plan's creates (by index) the Developer's actions already carried out in this run: a create is never run twice. */
  actionsDone?: Set<number>;
  /** How many open pull requests have review comments waiting: the plan addresses them (address-review mode). */
  addressReviews?: number;
  /** The research without the reviews: what the run memory keeps. */
  ticketResearch?: string;
}

/** The plan of a round: its text, and the plan as data, or the refusals of the plan checks when the Planner could not make a checked plan. */
interface MadePlan {
  text: string;
  note?: string;
  model?: string;
  structured?: StructuredPlan;
  refused?: string[];
  notAchievable?: NotAchievable[];
}

type Applied = Extract<DevAgentResult, { kind: 'applied' }>;
type CommittedResult = Extract<PipelineLocalResult, { kind: 'committed' }>;
type VerifiedResult = Extract<PipelineLocalResult, { kind: 'verified' }>;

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
  return i.verdicts.map((v) => (byHandover.has(v.acc) && !v.met ? { acc: v.acc, met: true, reason: `handed over to PO mode as draft(s) ${byHandover.get(v.acc)!.join(', ')}: the PO refines and creates them in Jira` } : v));
}

/** The summary of a change a run resumes from (kept in the worktrees): the approved plan's approach, else the ticket's title. */
export function heldSummary(st: Pick<RunState, 'plan' | 'ticket'>): string {
  const approach = /^##\s*Approach\s*\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/m.exec(st.plan ?? '')?.[1]?.trim();
  const text = approach ? approach.replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ') : '';
  return text ? (text.length > 600 ? `${text.slice(0, 597)}...` : text) : st.ticket.title;
}

/** The criteria line of a result: all met, or pushed on the person's word with what the checker could not judge. */
function criteriaMet(verdicts: readonly Verdict[], unverified?: string, list = true): string {
  const met = verdicts.filter((v) => v.met).length;
  const all = `${met} of ${verdicts.length} acceptance criteria met`;
  if (!unverified) return list ? `${all} (${verdicts.map((v) => v.acc).join(', ')})` : all;
  return `${all}, not verified (${unverified}), pushed on your word`;
}
export type Phase = 'development' | 'self-review' | 'validation' | 'tests' | 'checks' | 'docs' | 'ship';

/**
 * B8d D2: the ONE loop, as data. "Planner is the mastermind, Development is the worker, Self-Review is the gate": the only way back is to Development and the only way forward from a writer is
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
//Development -> Tests -> Self-Review (the code and its tests) -> Checks (the criteria proven) -> Validation (the checklist).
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
/** B8d D2: the Tests step's rounds and decisions, kept while Self-Review reads what its writer changed (the step is entered again after each review). */
interface TestsLoop {
  fixRounds: number;
  checkRounds: number;
  asks: number;
  declined: Map<string, string>;
  earlier: string[];
  lines: Map<string, string>;
  /** A failing suite was run a second time on the same change (once per Tests step). */
  flakeRetried?: boolean;
}
const newTestsLoop = (): TestsLoop => ({ fixRounds: 0, checkRounds: 0, asks: 0, declined: new Map(), earlier: [], lines: new Map() });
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
const RESUMABLE: readonly Phase[] = ['tests', 'self-review', 'checks', 'validation', 'docs'];

/** What a writer call is given: the ticket's own text is added by the engine; this is everything else. */
export interface WriteExtra {
  task?: string;
  files?: string[];
  repoFiles?: { repo: string; path: string }[];
  research?: string;
  /** The approved plan. */
  plan?: string;
  requireFiles?: boolean;
  /** a team work item's id: its writer runs in its own lane of the shared worktree (engine `lane`). */
  lane?: string;
  /** B8c: the sub-plan the Developer slot carries out (items, toolset, creates, agent, model, criteria). */
  slot?: DevSlot;
  /** The files the approved plan keeps as they are (review only). */
  protectedFiles?: ProtectedFile[];
  /** Files to read, not edit: the ones the person's words name and the precedent the work says to follow. Every writer gets them, a team's too. */
  references?: string[];
}

/** The two steps that write code. */
export type WriterStep = 'development' | 'tests';

/** What the one writer function is asked. The default writer is `single()` (one engine run). The wave-2 team orchestrator replaces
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
interface CommitPrep {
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
/** B8c: how many times refused actions go back to Development (each time through Self-Review) before the run stops for the person. */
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
// B5a: Self-Review and Development LOOP until Review has 0 blocking findings (selfLoop.ts); the backstop is SELF_REVIEW_MAX_ROUNDS (3). a loop that cannot settle goes on and leaves its open findings to the person.
export { SELF_REVIEW_MAX_ROUNDS };

/** What a yes to Commit and Push was given on: the "not verified" notes and the number of unmet criteria of the verification at that time. */
interface VerificationState {
  proven: boolean;
  notes: Set<string>;
  unmet: number;
}
const verificationState = (v: { verdicts: Verdict[]; unverified?: string } | undefined): VerificationState => ({
  proven: v !== undefined,
  notes: new Set((v?.unverified ?? '').split('; ').filter(Boolean)),
  unmet: v ? v.verdicts.filter((x) => !x.met).length : 0,
});
/** True when `now` proves less than `then`: no verification any more, a "not verified" note that was not there, or more unmet criteria. */
const weakerState = (now: VerificationState, then: VerificationState): boolean => (then.proven && !now.proven) || now.unmet > then.unmet || [...now.notes].some((n) => !then.notes.has(n));
let runSeq = 0;
const DOCS_FAILED = 'The docs for the touched files could not be updated:';
const MAX_EMBEDDED_FILES = 8;

// B5a: the ranking lives with the ONE review input builder (review/input.ts); re-exported for the criteria checker's embed order.
export { embedRank, embedOrder };
const MAX_EMBEDDED_CHARS = 20_000;
/** With no context cap, the most changed files the checker reads whole (a change larger than that is named, not guessed). */
const MAX_UNCAPPED_FILES = 60;

export interface Verdict {
  acc: string;
  met: boolean;
  reason: string;
  /** Met by a proof from outside the checker (who verified it and with what evidence). */
  proof?: CriterionProof;
}

/**
 * The PR's Notes: a failed docs step, and (ABC-2054: the chat had to rewrite PR #218's description by hand) a change that holds only tests:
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
  /** The pending gates of the window (the approval port holds the same instance). A run that ends closes its own. */
  gates?: GateRegistry;
  /** The planner (the `plan` role, Opus). Absent: the plan is assembled from the ticket and the criteria, and the question is still asked. */
  plan?: PlanPort;
  /** B8a: where the APPROVED plan (structured plus text) is kept for the run, read by the PR review of J.O.B.S work, Self mode and the chat push (planStore.ts). Absent: not kept. */
  planStore?: PlanStore;
  /** B8b M1: the roster's agent ids and the probed Copilot model names the plan checks accept (absent: only the step slots and "Default": fail closed). */
  roster?: { agents(): string[] | Promise<string[]>; models(): string[] | Promise<string[]> };
  /** B8b M1: the person's own per-step agent or model pick: it REPLACES the Planner's choice for a sub-plan (said in Activity). */
  picks?: StepPicks;
  /** The door to PO mode's drafts for the plan's `handovers`. Absent: the window's (po/handover.ts). */
  poHandover?: () => PoHandover | undefined;
  /** B8b M4: the direct lane (conductor/lane.ts). `enabled`: the "Direct lane for simple tickets" switch; `thresholds`: derived from past runs when there are enough, else the labelled starter values. Absent: no lane. */
  /** B8d D4: `jobs.pipeline.agentsAtOnce` (integer, default 3, minimum 1): how many sub-plan agents the conductor runs at once. Unset: the conductor's own default. */
  agentsAtOnce?: () => number | undefined;
  lane?: { enabled(): boolean; thresholds(): Thresholds | Promise<Thresholds>; /** The size of a run that reached Self-Review, kept for later thresholds. */ record?(run: PastRun): void | Promise<void> };
  /** B8b M4: one line for the notification tray (the lane escalation names its trigger there). */
  tray?: (line: string) => void;
  /** Self-Review (the `plan` role, Opus, Sonnet fallback) reads the change before Validation. Absent: the step says it could not run, and the run goes on. */
  selfReview?: SelfReviewPort;
  /** B5a: the backstop of review rounds (`jobs.review.rounds`); absent: SELF_REVIEW_MAX_ROUNDS. */
  selfReviewRounds?: () => number | undefined;
  /** B5a: where a disputed finding goes: RLCD, the Planner, then the person. Absent: the stubs (undecided), so the person. */
  disputes?: DisputeChain;
  /** B6: what a dispute that reaches the person needs beyond the card: the RLCD label writer and the one Jira writer for a follow-up story. Absent: no label, no story write (said in Activity). */
  disputePerson?: Pick<DisputePersonDeps, 'label' | 'createStory'>;
  /** The Tests step's validation (the `plan` role): reads what the suites ran and the tests written against the criteria and the repo's test map. */
  testValidator?: TestValidatorPort;
  /**
   *its model call (the `testing` slot's agent and model), and the Planner's one answer. Absent: no
   * Testing agent (the suites alone prove the criteria), and automatic validation escalates every unproven criterion to the person.
   */
  testingAgent?: { ask: TestingAsk; instructions: () => Promise<string | undefined>; consult?: (question: string, plan: string | undefined) => Promise<string | undefined> };
  /** The repo's recipe around the suites (its environment, its artifacts), its level, and the proof kept for the merge. Absent: the suites run as saved, nothing is kept. */
  testing?: TestingPort;
  /** The autonomy as it is when the run STARTS; the recorded milestones follow it (a skipped Validation is absent). The questions themselves are
   * decided by the approval port, per gate, at the moment they are asked. */
  autonomy?: { skips: () => SkipSettings };
  /** Where the run writes what the cockpit shows: its milestones, worktrees, the files of a pending gate, each step's phases. */
  record?: RunRecorder;
  /** Replaces the one function Development and Tests call to write code. See `WriterRequest`. */
  writer?: WriterFn;
  /** Every run in its OWN worktree. Absent: the run works in the checkout it is given (the pre-W behaviour, kept for hosts and tests that do not wire it). */
  worktrees?: WorktreeSupport;
  /** what earlier runs of a ticket produced (research, plan, whether the plan was approved), reused by the next run of the same ticket text. */
  memory?: RunMemory;
  /** a ticket the person took over from someone else: its run starts with Checkout & Pull of the previous owner's branch. */
  takeover?: { applies: (key: string) => Promise<boolean> | boolean; done: (key: string) => void; /** 2026-10-23: the one branch a branch takeover continues. */ branch?: (key: string) => string | undefined };
  /** Backlog refine-first: asked before anything else; `go: false` ends the run as a refusal with its reason (open ambiguities, "Resolve first"). */
  /** The criteria the checker verifies, from the SAME assembly the cockpit's Criteria tab shows (acceptance/service.ts
   * `criteriaFor`). Absent or failing: the ladder's deterministic rungs over the ticket text, then one criterion (the ticket's own request). */
  criteria?: (ticketKey: string) => Promise<{ lines: string[] }>;
  /**
   * the
   * criteria proposed for a ticket that has none of its own (none written, none confirmed). Undefined: it has its own, or none could be proposed.
   */
  proposeCriteria?: (ticketKey: string) => Promise<string[] | undefined>;
  /** The plan was approved with the proposed criteria: they become the ticket's (confirmed, and written to it in Jira). Answers what was done, in words. */
  adoptCriteria?: (ticketKey: string, criteria: string[]) => Promise<string>;
  /** The research step. `sources` is called once per run (build the source list there, with `defaultSources`); the fenced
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
  | { kind: 'uncommitted'; reason: string; files: string[]; incidentReport?: string }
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
      /** Repos the person left out of a "push only these" answer (committed on their branch, not pushed), and repos pushed without a pull request. */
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
  | { kind: 'commit_failed'; hook: string; files: string[]; incidentReport?: string };

interface ValidateAnswer {
  status: string;
  message?: string;
  verdicts?: { acc: string; met?: boolean; reason?: string }[];
}

interface ScanAnswer {
  found: boolean;
  count: number;
  labels: string[];
}

/**
 * B1 M5: the ONE assembly of the acceptance criteria a change is judged against (R1: producer and judge share one list). The cockpit's service first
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

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const MAX_FILES_SHOWN = 20;
/** The most of a change's diff a Validation question carries (the rest is in the worktree). */
const MAX_DIFF_SHOWN = 24_000;

export class PipelineSession {
  constructor(private readonly deps: PipelineSessionDeps) {}

  /** Per ticket, criteria proposed for a ticket with none (in checker form, "ACC-1: ..."), and the person's approval of them with the plan. */
  private readonly proposed = new Map<string, string[]>();
  private readonly adopted = new Map<string, string[]>();

  /** The sanitized breakage report for a secret that held the commit back (best effort, like the hook one). */
  private async secretReport(): Promise<{ incidentReport?: string }> {
    try {
      const r = await this.deps.sidecar.request<{ incidentReport?: string | null }>('devagent/secretBlocked', { storagePath: this.deps.storagePath });
      return r.incidentReport ? { incidentReport: r.incidentReport } : {};
    } catch {
      return {};
    }
  }

  /** The local pipeline: the milestones (Stage M). Research, Planning (the person approves the plan), Development (nothing is committed), Self-Review (J.O.B.S checks its own change), Validation
   * (the person reviews the diff), Tests, Checks, Documentation, then ONE question to commit and push, then the pull request. */
  async run(input: PipelineRunInput): Promise<PipelineLocalResult> {
    const ctx: RunCtx = { git: this.deps.git, root: this.baseRoot(), others: new Map(), runId: `run-${input.ticketKey.trim().toUpperCase()}-${Date.now().toString(36)}-${++runSeq}`, reachedPublish: false };
    if (input.from && (RESUMABLE as readonly string[]).includes(input.from)) ctx.from = input.from as Phase;
    if (input.instructions?.trim()) ctx.replan = { instructions: input.instructions.trim(), ...(input.previous?.trim() ? { previous: input.previous.trim() } : {}) };
    if (input.task?.trim()) ctx.task = input.task.trim();
    if (input.adopted?.trim()) ctx.adopted = input.adopted.trim();
    // Sent back (the stage bar, the chat's re-plan, adopted work): the bar goes back to that step first, then forward as the run goes.
    if (input.rewind) this.deps.trace(`[jobs-devagent] rewind: back to ${input.rewind}${ctx.replan ? ' with your instructions for the plan' : ''}${ctx.adopted ? ` (adopted: ${ctx.adopted})` : ''}`);
    let result: PipelineLocalResult;
    // `emitPhase(runId, ...)` writes through this run's recorder until the run ends.
    const unbind = this.deps.record ? bindRun(ctx.runId, this.deps.record, this.deps.trace) : () => undefined;
    try {
      // Every Jira and Confluence call of the run goes to the ticket's own instance (Alpha or Beta) unless it names another.
      result = await forTicket(input.ticketKey, () => this.runInCtx(ctx, input));
    } catch (err) {
      if (!(err instanceof RunReplaced)) throw err;
      this.deps.trace(`[jobs-devagent] replaced: ${err.message}`);
      result = { kind: 'uncommitted', reason: `${REPLACED_PREFIX} ${err.message}. This run ended; the work goes on in the run that replaced it.`, files: [] };
    } finally {
      unbind();
      this.takingOver.delete(input.ticketKey.trim().toUpperCase());
      this.continuing.delete(input.ticketKey.trim().toUpperCase());
      // A run that ends (or throws) with a question still pending does not leave it waiting.
      this.deps.gates?.closeRun(ctx.runId);
    }
    if (result.kind === 'delivered' && this.deps.memory) await retainDelivered(this.deps.memory, input.ticketKey.trim()).catch(() => undefined);
    return result;
  }

  /** The primary checkout's path as the host gave it. */
  private baseRoot(): string {
    return this.deps.root ?? this.deps.checks?.root ?? this.deps.publish?.cwd ?? '';
  }

  private async runInCtx(ctx: RunCtx, input: { ticketKey: string }): Promise<PipelineLocalResult> {
    const key = input.ticketKey.trim();
    const prep = await this.prepare(ctx, input);
    let result: PipelineLocalResult;
    if ('result' in prep) result = prep.result;
    else {
      const planned = await this.planStep(ctx, prep.st, prep.first);
      result = 'stop' in planned ? planned.stop : await this.workflow(ctx, prep.st, prep.first);
    }
    // Every run leaves a `submission.md`: one that never reached the push says why.
    const publish = this.deps.publish;
    if (publish && !ctx.reachedPublish) await writeNotReached(publish, this.deps.storagePath, key, result.kind);
    return result;
  }

  // ---- Stage M: the milestones, as the run records and announces them

  /** The run's milestones and its autonomy as they are NOW: the list is fixed here, so a toggle in the middle of the run never reshapes it. */
  private begin(takeover = false): void {
    const skips = this.deps.autonomy?.skips() ?? NONE_SKIPPED;
    this.deps.record?.steps(buildSteps(skips, { takeover }));
    this.deps.trace(takeover ? '[jobs-devagent] step checkout-pull' : '[jobs-devagent] step research');
  }

  /** the tickets whose run is a takeover right now (their branches are the previous owner's, in every repo the run touches). */
  private readonly takingOver = new Set<string>();

  /** The ticket branch for a repo: the pattern's name, or, in a takeover, the previous owner's branch of the ticket on origin. */
  /**
   */
  private async ticketBranchName(git: PipelineGitPort, key: string, title: string, settings: PipelineSettings, label?: string): Promise<string | undefined> {
    let pattern = (await this.deps.sidecar.request<{ branch?: string }>('adhoc/branchName', { key: key.toUpperCase(), title, pattern: settings.branchPattern })).branch;
    const takeover = this.takingOver.has(key.toUpperCase());
    // The repo's pre-commit hook may only accept some branch names; checked here, not when the commit is refused at the end
    const rules = huskyBranchRules(await git.preCommitHook?.().catch(() => undefined));
    const accepted = (name: string): boolean => !rules || rules.some((r) => r.test(name));
    if (pattern && !accepted(pattern)) {
      const fitted = fitBranchName(rules!, key, title);
      this.deps.trace(`[jobs-devagent] setup: the repo's pre-commit hook refuses the branch ${pattern} (${rules!.map((r) => r.source).join(' | ')}); ${fitted ? `using ${fitted}` : 'no name of the ticket fits it, so the commit may be refused: change jobs.git.branchPattern'}`);
      if (fitted) pattern = fitted;
    }
    if (!git.remoteHeads && !git.localHeads) return pattern;
    const at = label ? ` in ${label}` : '';
    const [remote, local] = await Promise.all([git.remoteHeads?.().catch(() => undefined), git.localHeads?.().catch(() => undefined)]);
    if (!remote && !local) {
      this.deps.trace(`[jobs-devagent] setup warning: ${takeover ? 'takeover: ' : ''}the branches${at} could not be read; using ${pattern ?? 'the pattern branch'}`);
      return pattern;
    }
    const pick = pickTakeoverBranch([...(remote ?? []), ...(local ?? [])], key, pattern, takeover ? this.deps.takeover?.branch?.(key) : undefined);
    if (!pick) {
      this.deps.trace(
        takeover
          ? `[jobs-devagent] setup: takeover: no branch on origin names ${key.toUpperCase()}${at}; ${pattern ?? 'the ticket branch'} starts from the default branch`
          : `[jobs-devagent] setup: no branch of ${key.toUpperCase()} exists yet${at}, on origin or locally; ${pattern ?? 'the ticket branch'} starts from the default branch`,
      );
      return pattern;
    }
    const onOrigin = remote?.includes(pick.branch) === true;
    if (!takeover && !onOrigin && pattern && pick.branch !== pattern && !accepted(pick.branch) && git.renameBranch && !local?.includes(pattern)) {
      // A local branch of the ticket the hook would refuse (a chat's isolation worktree, `agents/...`) is renamed to the ticket
      // branch, so its worktree is still used and the commit is not refused at the end
      const renamed = await git.renameBranch(pick.branch, pattern).catch((err: unknown) => ({ ok: false as const, message: message(err) }));
      this.deps.trace(
        renamed.ok
          ? `[jobs-devagent] setup: ${pick.branch} (local, the ticket's) does not pass the repo's pre-commit hook; renamed to ${pattern}${at}, its worktree is kept`
          : `[jobs-devagent] setup warning: ${pick.branch} does not pass the repo's pre-commit hook and could not be renamed to ${pattern}${at} (${renamed.message}); it is used as it is`,
      );
      if (renamed.ok) {
        this.continuing.add(key.toUpperCase());
        return pattern;
      }
    } else if (!accepted(pick.branch)) this.deps.trace(`[jobs-devagent] setup warning: ${pick.branch} does not pass the repo's pre-commit hook${onOrigin ? ' and is on origin, so it is not renamed' : ''}; the commit may be refused`);
    const base = await git.defaultBranch().catch(() => undefined);
    const ahead = base ? await git.commitsAhead?.(`origin/${base}`, onOrigin ? `origin/${pick.branch}` : pick.branch).catch(() => undefined) : undefined;
    const changes = ahead === undefined ? '' : ahead === 0 ? `, no commits beyond ${base} yet` : `, ${ahead} commit${ahead === 1 ? '' : 's'} beyond ${base}`;
    const others = pick.others.length ? ` (also: ${pick.others.join(', ')})` : '';
    this.deps.trace(
      takeover
        ? `[jobs-devagent] setup: takeover: continuing ${pick.branch} from ${onOrigin ? 'origin' : 'your local branches'}${at}${changes}${others}`
        : `[jobs-devagent] setup: research: ${key.toUpperCase()} was already started outside J.O.B.S${at}: ${pick.branch} (${onOrigin ? 'on origin' : 'local only'}${changes}). The run continues it, checked out and pulled, as a takeover would${others}`,
    );
    if (!takeover) this.continuing.add(key.toUpperCase());
    return pick.branch;
  }

  /** the tickets whose run continues a branch started outside J.O.B.S (found by `ticketBranchName`): an existing local one is pulled. */
  private readonly continuing = new Set<string>();

  /** One line per milestone as it starts: the cockpit's pill and bar follow it (the bar only goes forward; only an explicit revise sends it back). */
  private stepStart(id: RunStep['id'], runId: string): void {
    this.deps.trace(`[jobs-devagent] step ${id}`);
    startStep(runId, id);
  }

  /** A question that was nobody's click (autonomous mode answered it) is one Activity line: "Planning auto-approved (autonomous)". */
  private noteAuto(gate: SkipGate, answer: GateAnswer): void {
    if (answer.action === 'approve' && answer.auto === 'autonomous') this.deps.trace(`[jobs-devagent] autonomous: ${skippedLine(gate)}`);
    if (answer.action === 'approve' && answer.notes && gate !== 'planning') this.deps.trace(`[jobs-devagent] ${gate}: approved with a note from you: ${answer.notes.slice(0, 300)}`);
  }

  private recordWorktrees(ctx: RunCtx): void {
    const list: { repo: string; path: string }[] = [];
    if (ctx.worktree) list.push({ repo: this.primaryName(), path: ctx.worktree.path });
    for (const [repo, o] of ctx.others) list.push({ repo, path: o.root });
    if (list.length > 0) this.deps.record?.worktrees(list);
  }

  // ---- 1. Research: the ticket, the worktree, the research text and the writer's candidate files

  private async prepare(ctx: RunCtx, input: { ticketKey: string }): Promise<{ result: PipelineLocalResult } | { st: RunState; first: WriteExtra }> {
    const { tickets, sidecar } = this.deps;
    const key = input.ticketKey.trim();
    if (!TICKET_KEY_RE.test(key) || key === 'TASK-0000') {
      return { result: { kind: 'refused', reason: `${key} is not a real ticket key, so there is no ticket branch to work on.` } };
    }
    const takeover = (await Promise.resolve(this.deps.takeover?.applies(key)).catch(() => false)) === true;
    if (takeover) this.takingOver.add(key.toUpperCase());
    this.begin(takeover);
    const gate = await this.deps.startGate?.(key);
    if (gate && !gate.go) return { result: { kind: 'refused', reason: gate.reason } };
    const settings = this.deps.settings();
    let ticket: { title: string; description: string; type?: string };
    try {
      const t = await tickets.getTicket(key);
      ticket = { title: t.title, description: t.description ?? '', ...(t.type ? { type: t.type } : {}) };
    } catch (err) {
      return { result: { kind: 'refused', reason: `Could not read ${key}: ${message(err)}` } };
    }

    // 0. Setup: a checkout on the default branch gets the ticket branch (or its existing one) before anything else.
    const setup = await this.setupPrimary(ctx, key, ticket.title, settings);
    if (!setup.ok) return { result: { kind: 'refused', reason: setup.reason, ...(setup.needsYou ? { needsYou: setup.needsYou } : {}), ...(setup.incidentReport ? { incidentReport: setup.incidentReport } : {}) } };
    const git = ctx.git;

    // 1. The branch guard runs before anything is written: the final check, whatever Setup did.
    let guard;
    try {
      guard = await checkTicketBranch(git, async () => {
        const r = await sidecar.request<{ branch?: string }>('adhoc/branchName', { key, title: ticket.title, pattern: settings.branchPattern });
        return r.branch;
      }, settings.protectedBranches);
    } catch (err) {
      return { result: { kind: 'refused', reason: `Could not read the checkout's branch: ${message(err)}` } };
    }
    if (!guard.ok) {
      this.deps.trace('[jobs-devagent] pipeline refused branch');
      return { result: { kind: 'refused', reason: guard.reason } };
    }

    const preBranches = new Map<string, string>();
    const multiNow = this.deps.repos?.map.multi ? this.deps.repos : undefined;
    // A resumed or rewound run also gets back the worktree recorded for each other repo (adopted, re-pinned, made by an earlier run): without it the run
    // saw only the primary repo, so Self-Review, the checker, Checks and Commit & Push missed the changes waiting in the others.
    const recordedWts = multiNow && this.deps.worktrees ? (await new SetupState(this.deps.storagePath, key).readAll().catch(() => undefined))?.worktrees ?? {} : {};
    const restoring = !takeover && !this.continuing.has(key.toUpperCase());
    if (multiNow && this.deps.worktrees) {
      for (const o of multiNow.others) {
        if (restoring && !recordedWts[o.entry.name]) continue;
        const made = await this.guardRepos(ctx, multiNow, [o.entry], key, ticket.title, settings, preBranches).catch((err: unknown) => message(err));
        if (typeof made === 'string') this.deps.trace(`[jobs-devagent] setup: ${o.entry.name}: no worktree for this run (${made}); an edit there is refused with this reason`);
        else this.deps.trace(restoring ? `[jobs-devagent] setup: ${o.entry.name}: the run's worktree there is back in the run (${recordedWts[o.entry.name]})` : `[jobs-devagent] setup: ${o.entry.name}: its worktree is on ${preBranches.get(o.entry.name) ?? 'the ticket branch'}, checked out and pulled`);
      }
    }
    if (ctx.worktree && (takeover || this.continuing.has(key.toUpperCase()))) await this.syncWithBase(ctx, key);
    if (takeover) {
      // Checked out and up to date in every repo: the takeover is done; Research starts on the previous owner's work.
      this.deps.takeover?.done(key);
      this.deps.trace('[jobs-devagent] step research');
    }

    // 1b. Stage R (R5): research the ticket (comments, links, sub-tasks, archive, docs). Untrusted data, fenced, capped; never throws.
    // an earlier run of the same ticket text already researched it: that research is reused (continuity), not run again.
    const hash = ticketHash(ticket);
    const stored = await this.deps.memory?.read(key).catch(() => undefined);
    const memo = stored && stored.ticket === hash ? stored : undefined;
    // The work delivered earlier stays as background even when the ticket's text changed since.
    const delivered: Pick<RunMemo, 'deliveredPlan' | 'deliveredAt'> = stored?.deliveredPlan ? { deliveredPlan: stored.deliveredPlan, ...(stored.deliveredAt !== undefined ? { deliveredAt: stored.deliveredAt } : {}) } : {};
    let research: string;
    if (memo?.research !== undefined && this.deps.research?.precomputed === undefined) {
      research = memo.research;
      this.deps.trace(`[jobs-research] Research: reused from the earlier run of ${key.toUpperCase()} (the ticket has not changed)`);
    } else {
      research = this.deps.research?.precomputed !== undefined
        ? this.deps.research.precomputed
        : this.deps.research
        ? (await runResearch({ profile: 'dev', sources: this.deps.research.sources, trace: this.deps.trace }, { key, title: ticket.title, description: ticket.description })).text
        : '';
      if (this.deps.memory) await this.deps.memory.write(key, { ...(memo ?? {}), ...delivered, ticket: hash, research }).catch(() => undefined);
    }

    // The review comments waiting on the ticket's open pull requests, read fresh (never from the memo), fenced like the rest.
    let addressReviews = 0;
    const ticketResearch = research; // what the memo keeps: never the reviews, which are read again next run
    const reviewBlocks = (await this.deps.research?.reviews?.(key).catch(() => [] as ResearchBlock[])) ?? [];
    if (reviewBlocks.length > 0) {
      const fenced = await runResearch({ profile: 'dev', sources: () => [], extraBlocks: () => reviewBlocks, trace: this.deps.trace }, { key, title: ticket.title, description: ticket.description });
      if (fenced.text) {
        research = research ? `${research}\n\n${fenced.text}` : fenced.text;
        addressReviews = reviewBlocks.length;
        this.deps.trace(`[jobs-devagent] plan: ${reviewBlocks.length} open pull request(s) of ${key.toUpperCase()} have review comments waiting; the plan addresses them (the implementation exists)`);
      }
    }

    // The writer's file context (C1 M3), then the plan and the writer both get it.
    const state: RunState = { key, ticket, branch: guard.branch, settings, research, branches: preBranches, ...(addressReviews ? { addressReviews, ticketResearch } : {}), ...(memo ? { memo: { ...memo, research: ticketResearch } } : delivered.deliveredPlan ? { memo: { ticket: hash, research: ticketResearch, ...delivered } } : {}) };
    ctx.state = state;
    const first: WriteExtra = research ? { research } : {};
    const cand = this.deps.candidates;
    if (cand) {
      const multi = this.deps.repos?.map.multi ? this.deps.repos : undefined;
      const criteria = await this.deps.criteria?.(key).then((c) => c.lines).catch(() => [] as string[]);
      const found = await findCandidateFiles({
        ticket,
        ...(criteria ? { criteria } : {}),
        ...(research ? { research } : {}),
        repos: [{ root: ctx.root, repo: cand.repoFiles(ctx.root) }, ...(multi ? multi.others.map((o) => { const at = ctx.others.get(o.entry.name)?.root ?? o.entry.root; return { label: o.entry.name, root: at, repo: cand.repoFiles(at) }; }) : [])],
        ...(cand.activeFile ? { active: cand.activeFile } : {}),
        limit: tunable('writer.contextFiles'),
      });
      this.deps.trace(`[jobs-devagent] writer context: ${found.files.length + found.repoFiles.length} candidate file(s) (${found.named} named by the ticket)`);
      Object.assign(first, { files: found.files, repoFiles: found.repoFiles, requireFiles: true });
    }
    return { st: state, first };
  }

  // ---- 2. Planning: the plan, then the person's decision on it

  private async planStep(ctx: RunCtx, st: RunState, first: WriteExtra): Promise<{ plan: string } | { stop: PipelineLocalResult }> {
    const key = st.key;
    this.stepStart('planning', ctx.runId);
    let previous: string | undefined = ctx.replan?.previous;
    let instructions: string | undefined = ctx.replan?.instructions;
    // continuity. The plan an earlier run wrote for the same ticket text is reused: approved, it is not asked again; otherwise it
    // is asked again as it was (not rewritten). A revise writes a new one. so does a re-plan (the chat, the stage bar, adopted work).
    const saved = ctx.replan ? undefined : st.memo?.plan;
    if (ctx.replan) this.deps.trace(`[jobs-devagent] replan: a new plan is written with your instructions${previous ? ' (the plan it replaces is shown to the planner)' : ''}: ${ctx.replan.instructions.replace(/\s+/g, ' ').slice(0, 300)}`);
    if (saved && st.memo?.planApproved) {
      st.plan = saved;
      // B8a: a plan approved before the store existed is kept in it now, so every reader finds it.
      if (this.deps.planStore && !(await this.deps.planStore.read(key).catch(() => undefined))) await this.deps.planStore.save({ key, text: saved, ...(st.memo.planStructured ? { structured: st.memo.planStructured } : {}), approvedAt: st.memo.planAt ?? Date.now() }).catch(() => undefined);
      this.deps.trace(`[jobs-devagent] planning: the plan you approved earlier is used (plan-${key.toUpperCase()}.md); nothing new was written`);
      // B8d: an already-approved plan with one sub-plan in one repository is a Direct run too (it did not go through the approval below).
      this.enterLane(st, st.memo.planStructured, saved);
      emitPhase(ctx.runId, 'planning', { id: 'plan', label: 'Use the approved plan', status: 'done' });
      return { plan: saved };
    }
    // A ticket with no criteria of its own gets some proposed before the plan; the Planner plans against them and the plan question shows them
    if (this.deps.proposeCriteria && !this.proposed.has(key.toUpperCase())) {
      const texts = await this.deps.proposeCriteria(key).catch(() => undefined);
      if (texts?.length) {
        this.proposed.set(key.toUpperCase(), texts.map((t, n) => `ACC-${n + 1}: ${t}`));
        this.deps.trace(`[jobs-devagent] planning: ${key.toUpperCase()} has no acceptance criteria, so ${texts.length} are proposed with the plan (you confirm them with it)`);
      }
    }
    const proposed = this.proposed.get(key.toUpperCase());
    let lookedUp = false;
    for (let round = 0; ; round++) {
      const reuse = round === 0 && saved !== undefined;
      const label = reuse ? 'The plan written earlier' : round === 0 ? 'Write the plan' : `Revise the plan (round ${round})`;
      emitPhase(ctx.runId, 'planning', { id: 'plan', label, status: 'running' });
      const made: MadePlan = reuse
        ? { text: saved, ...(st.memo?.planStructured ? { structured: st.memo.planStructured } : {}), note: 'This is the plan written for this ticket earlier (the ticket has not changed since). Approve it, or send it back with what to change and a new one is written.' }
        : await this.makePlan(ctx, st, first, previous, instructions);
      // A need
      // that is only finding code is looked up here, and the plan is written again once with those files
      if (made.notAchievable && !lookedUp && this.deps.candidates) {
        lookedUp = true;
        const paths = await this.deps.candidates.repoFiles(ctx.root).files().catch(() => [] as string[]);
        const found = made.notAchievable.map((x) => ({ x, files: /\b(read|find|locat|path|file|search|research|look up|code|repositor)/i.test(`${x.need} ${x.missingCapability}`) ? contextHintFiles(`${x.need} ${x.missingCapability}`, paths, 4) : [] }));
        if (found.every((f) => f.files.length > 0)) {
          const files = [...new Set(found.flatMap((f) => f.files))];
          this.deps.trace(`[jobs-devagent] plan: what the Planner could not find is in the repository (${files.join(', ')}); the plan is written again with ${files.length === 1 ? 'it' : 'them'}`);
          first = { ...first, files: [...new Set([...(first.files ?? []), ...files])] };
          instructions = [instructions, `The files you could not find are in the repository: ${files.join(', ')}. They are in your context now; plan with them.`].filter(Boolean).join('\n');
          round--;
          continue;
        }
      }
      if (made.notAchievable) {
        // B8a: the Planner says the ticket needs something no available tool can do. Never dropped and never planned around: the person decides.
        const list = made.notAchievable.map((x) => `${x.need} (missing capability: ${x.missingCapability})`).join('; ');
        this.deps.trace(`[jobs-devagent] plan: the Planner says the ticket needs what no available tool can do (Needs you): ${list}`);
        emitPhase(ctx.runId, 'planning', { id: 'plan', label, status: 'failed', detail: 'something the ticket needs cannot be done with the available tools: Needs you' });
        return { stop: { kind: 'uncommitted', reason: planStopText('The Planner says the ticket needs what no available tool can do (Needs you):', made.notAchievable.map((x) => ({ head: x.need, tail: `(missing capability: ${x.missingCapability})` }))), files: [] } };
      }
      if (made.refused) {
        // B8a: the plan checks refused the Planner's plan twice (a file that is not there, an uncited item, an unmapped criterion, a capability off the list): nothing is shown as a plan, nothing is written.
        const why = made.refused.join(' ');
        this.deps.trace(`[jobs-devagent] plan: the plan checks refused the plan twice (Needs you): ${why}`);
        emitPhase(ctx.runId, 'planning', { id: 'plan', label, status: 'failed', detail: 'the plan checks refused the plan twice: Needs you' });
        return { stop: { kind: 'uncommitted', reason: planStopText("The plan checks refused the Planner's plan twice (Needs you):", made.refused.map((head) => ({ head }))), files: [] } };
      }
      if (reuse) this.deps.trace(`[jobs-devagent] planning: the plan written earlier for ${key.toUpperCase()} is asked again (not rewritten)`);
      st.plan = made.text;
      if (!reuse) await this.rememberPlan(st, made.text, false, made.structured);
      emitPhase(ctx.runId, 'planning', { id: 'plan', label, status: 'done', ...('model' in made && made.model ? { detail: made.model } : {}) });
      const a = await this.askStep(ctx, key, 'planning', {
        title: `J.O.B.S: approve the plan for ${key}?`,
        // the WHOLE plan: the chat shows it in full (a popup shows its start only, autonomy/approvals.ts clipForPopup).
        detail: `${made.note ? `${made.note}\n\n` : ''}${clipText(made.text, 30_000)}${proposed ? `\n\n## Acceptance criteria proposed by J.O.B.S (${key.toUpperCase()} has none)\n${proposed.join('\n')}\n\nApproving the plan also makes these the ticket's acceptance criteria: they are written into ${key.toUpperCase()}'s description in Jira, and the change is checked against them. To change them, answer in chat with the criteria you want.` : ''}\n\nNothing is written until you approve. The plan is kept in plan-${key.toUpperCase()}.md; the developer agent follows it. Answer in chat to change it.`,
        label: 'Approve plan',
        action: 'plan-approve',
        repos: [{ repo: this.primaryName(), files: ['the plan'] }],
      });
      this.noteAuto('planning', a);
      if (a.action === 'decline') {
        this.deps.trace('[jobs-devagent] pipeline plan declined');
        return { stop: { kind: 'uncommitted', reason: 'You declined the plan. Nothing was written.', files: [] } };
      }
      if (a.action === 'revise') {
        if (round >= MAX_REVISE_ROUNDS) return { stop: { kind: 'uncommitted', reason: `The plan was sent back ${MAX_REVISE_ROUNDS} times, so J.O.B.S stopped. Nothing was written.`, files: [] } };
        this.deps.trace('[jobs-devagent] pipeline plan sent back for a revision');
        previous = made.text;
        instructions = a.instructions;
        continue;
      }
      const notes = a.action === 'approve' ? a.notes?.trim() : undefined;
      const approved = notes ? `${made.text}\n\n## Notes from the person (given with the approval; they take precedence over the plan above)\n${notes}` : made.text;
      if (notes) this.deps.trace(`[jobs-devagent] planning: approved with your notes; the writers follow them with the plan`);
      st.plan = approved;
      st.planStructured = made.structured;
      if (proposed) {
        // The yes to the plan is the yes to its proposed criteria: from now on the change is judged against them, and the ticket carries them
        this.adopted.set(key.toUpperCase(), proposed);
        const texts = proposed.map((l) => l.replace(/^ACC-\d+:\s*/, ''));
        const said = this.deps.adoptCriteria ? await this.deps.adoptCriteria(key, texts).catch((err: unknown) => `the criteria were not written to ${key.toUpperCase()} (${message(err)}); the run uses them all the same`) : 'the run uses them';
        this.deps.trace(`[jobs-devagent] planning: the ${proposed.length} proposed acceptance criteria are confirmed with the plan: ${said}`);
        // Writing the criteria changed the ticket's text; the run's own record follows it, so its research and its approved plan
        // still count on the next resume (otherwise every resume researched and planned again)
        const now = await this.deps.tickets.getTicket(key).then((t) => ({ title: t.title, description: t.description ?? '' }), () => undefined);
        if (now && ticketHash(now) !== ticketHash(st.ticket)) {
          st.ticket = { ...st.ticket, ...now };
          if (st.memo) st.memo = { ...st.memo, ticket: ticketHash(now) };
        }
      }
      // B8b M4: a simple single-repo ticket is a Direct run (one sub-plan, no fan-out) until a trigger escalates it.
      this.enterLane(st, made.structured, approved);
      await this.rememberPlan(st, approved, true, made.structured);
      await this.deps.planStore?.save({ key: st.key, text: approved, ...(made.structured ? { structured: made.structured } : {}), approvedAt: Date.now() }).catch((err) => this.deps.trace(`[jobs-devagent] plan: the approved plan could not be kept in run storage (${message(err)})`));
      return { plan: approved };
    }
  }

  /** B8b M4 / B8d: an approved plan is a Direct run when it is simple (one sub-plan, one repository, no cross-repo link) and the lane is on; a run already escalated stays Planned. */
  private enterLane(st: RunState, structured: StructuredPlan | undefined, text: string): void {
    if (!this.deps.lane || st.lane === 'planned') return;
    const direct = directEligible({ plan: structured ?? { plan: text, items: [], criteriaMapping: [], capabilities: [], risks: [] }, ticketText: `${st.ticket.title}
${st.ticket.description ?? ''}`, repo: this.primaryName(), enabled: this.deps.lane.enabled() });
    st.lane = direct ? 'direct' : 'planned';
    if (direct) this.deps.trace('[jobs-devagent] Lane: Direct (one sub-plan in one repository, no fan-out)');
  }

  /** the plan of this ticket text, and whether it was approved, for the next run (runMemory.ts). */
  private async rememberPlan(st: RunState, plan: string, approved: boolean, structured?: StructuredPlan): Promise<void> {
    if (!this.deps.memory) return;
    const memo: RunMemo = { ...(st.memo ?? { ticket: ticketHash(st.ticket), research: st.ticketResearch ?? st.research }), plan, planAt: Date.now(), planApproved: approved, ...(st.memo?.deliveredPlan ? { followUp: true } : {}) };
    if (structured) memo.planStructured = structured;
    else delete memo.planStructured;
    st.memo = memo;
    await this.deps.memory.write(st.key, memo).catch(() => undefined);
  }

  /** The plan: the planner port when wired, else (or when it fails, with a note in the trace) the mechanical one. Never throws. */
  private async makePlan(ctx: RunCtx, st: RunState, first: WriteExtra, previous?: string, instructions?: string): Promise<MadePlan> {
    const criteria = this.proposed.get(st.key.toUpperCase()) ?? (await this.acceptanceFor(st.key, st.ticket));
    const input: PlanInput = {
      key: st.key,
      title: st.ticket.title,
      description: st.ticket.description,
      research: st.research,
      criteria,
      files: [...(first.files ?? []), ...(first.repoFiles ?? []).map((f) => `${f.repo}: ${f.path}`)],
      repos: this.repoNames(),
      ...(st.addressReviews ? { addressReviews: st.addressReviews } : {}),
      ...(st.memo?.deliveredPlan ? { delivered: st.memo.deliveredPlan } : {}),
      ...(getBudgetHub() ? { budget: getBudgetHub()!.plannerLines({ start: scopeOf('start', st.key) }) } : {}),
      ...(previous ? { previous } : {}),
      ...(instructions ? { instructions } : {}),
    };
    const planner = this.deps.plan;
    if (planner) {
      // B8a: what the deterministic plan checks read: how many criteria there are, and the repo search over this run's checkouts.
      const agents = await Promise.resolve(this.deps.roster?.agents()).catch(() => undefined);
      const models = await Promise.resolve(this.deps.roster?.models()).catch(() => undefined);
      const env = { criteriaCount: criteria.length, fileExists: (repo: string | undefined, path: string) => existsInRoots(this.e2eRoots(ctx), repo, path), ...(agents ? { agents } : {}), ...(models ? { models } : {}) };
      const r = await planner.generate(input, env).catch((err): PlanResult => ({ ok: false, reason: message(err) }));
      if (!r.ok && r.refused && r.refused.length > 0) return { text: '', refused: r.refused };
      if (!r.ok && r.notAchievable && r.notAchievable.length > 0) return { text: '', notAchievable: r.notAchievable };
      if (r.ok) {
        this.deps.trace(`[jobs-devagent] plan written${r.model ? ` by ${r.model}` : ''}${r.note ? ` (${r.note})` : ''}`);
        await planner.save?.(st.key, r.text).catch(() => undefined);
        // B8b M1: the person's own pick replaces the Planner's agent or model for a sub-plan; each replacement is one Activity line.
        const picked = r.structured ? applyPersonPicks(r.structured, this.deps.picks) : undefined;
        for (const line of picked?.lines ?? []) this.deps.trace(`[jobs-devagent] plan: ${line}`);
        return { text: r.text, ...(r.note ? { note: r.note } : {}), ...(r.model ? { model: r.model } : {}), ...(picked ? { structured: picked.plan } : {}) };
      }
      this.deps.trace(`[jobs-devagent] plan: the planner did not answer (${r.reason}); the plan is assembled from the ticket and the criteria`);
    }
    const text = mechanicalPlan(input);
    await planner?.save?.(st.key, text).catch(() => undefined);
    return { text, note: planner ? 'The planner model did not answer, so this plan was assembled from the ticket and the criteria.' : 'No planner model is wired in this host, so this plan was assembled from the ticket and the criteria.' };
  }

  private repoNames(): string[] {
    const multi = this.deps.repos;
    return multi?.map.multi ? multi.map.entries.map((e) => e.name) : [this.primaryName()];
  }

  // ---- 3 to 9: development, validation, tests, checks, documentation, commit and push, pull request

  /** What a fix round (a revise, a failed check, a rejected commit) is given as context: the files the run changed so far, per repo. */
  /**
   */
  private async retryFilesFor(ctx: RunCtx, written: Applied, task: string): Promise<{ files: string[]; repoFiles?: { repo: string; path: string }[] }> {
    const base = this.retryFilesOf(written);
    const cand = this.deps.candidates;
    if (!cand || !task.trim()) return base;
    const paths = await cand.repoFiles(ctx.root).files().catch(() => [] as string[]);
    const named = [...new Set([...namedFiles(task, paths), ...symbolFiles(task, paths)])].filter((f) => !base.files.includes(f));
    if (named.length) this.deps.trace(`[jobs-devagent] writer context: +${named.length} file(s) the task names (${named.slice(0, 6).join(', ')})`);
    return { ...base, files: [...base.files, ...named].slice(0, Math.max(base.files.length, tunable('writer.contextFiles'))) };
  }

  /**
   * Before each Development round, the writer's context gets what its words point at: the files the person's words (a send-back, a rewind
   * note, a new run's words) name, and, when the ticket, the plan or those words say "the same … as the other …", the files beside the ones it changes that play
   * the same part (the precedent to copy). Only what is new is added, and the Activity says which.
   */
  private async withReferences(ctx: RunCtx, st: RunState, extra: WriteExtra, written?: Applied): Promise<WriteExtra> {
    const cand = this.deps.candidates;
    if (!cand) return extra;
    const paths = await cand.repoFiles(ctx.root).files().catch(() => [] as string[]);
    if (!paths.length) return extra;
    const have = new Set([...(extra.files ?? [])]);
    const named = extra.task ? [...new Set([...namedFiles(extra.task, paths), ...symbolFiles(extra.task, paths)])].filter((f) => !have.has(f)) : [];
    named.forEach((f) => have.add(f));
    const text = `${st.ticket.title}\n${st.ticket.description ?? ''}\n${extra.plan ?? st.plan ?? ''}\n${extra.task ?? ''}`;
    const base = [...new Set([...(written?.files.filter((f) => f.repo === undefined || f.repo === this.primaryName()).map((f) => f.path) ?? []), ...(extra.files ?? [])])];
    const planNamed = namedFiles(`${extra.plan ?? st.plan ?? ''}\n${st.ticket.description ?? ''}`, paths).filter((f) => !have.has(f) && !base.includes(f));
    const siblings = REFERS_TO_SIBLINGS.test(text) ? [...planNamed.filter((f) => siblingFiles(base.slice(0, 6), [f], 1).length), ...(await this.rankBySimilarity(ctx.root, base.slice(0, 6), siblingFiles(base.slice(0, 6), paths, 24).filter((f) => !have.has(f) && !planNamed.includes(f))))].slice(0, 3) : [];
    st.references = [...new Set([...(st.references ?? []), ...siblings])].slice(0, 4);
    if (!named.length && !siblings.length) return extra;
    if (named.length) this.deps.trace(`[jobs-devagent] writer context: +${named.length} file(s) your words name (${named.slice(0, 6).join(', ')})`);
    if (siblings.length) this.deps.trace(`[jobs-devagent] reference file(s): ${siblings.join(', ')}, the ones most like the change, because the work says to follow the other ones; the writer, Self-Review and the checker read them`);
    return { ...extra, files: [...(extra.files ?? []), ...named, ...siblings], references: [...new Set([...(extra.references ?? []), ...named, ...siblings])] };
  }

  /**
   * The siblings most like the files the change touches, by
   * the share of their identifiers (deterministic; the words a list page and its error branch use: useState, error, map, fetch...). At most 3.
   */
  private async rankBySimilarity(root: string, targets: readonly string[], candidates: readonly string[]): Promise<string[]> {
    const words = (s: string): Set<string> => new Set(s.match(/[A-Za-z_$][\w$]{2,}/g) ?? []);
    const mine = new Set<string>();
    for (const f of targets) for (const w of words(await readFile(resolvePath(root, f), 'utf8').catch(() => ''))) mine.add(w);
    if (!mine.size) return candidates.slice(0, 3);
    const scored: { f: string; score: number }[] = [];
    for (const f of candidates) {
      const theirs = words(await readFile(resolvePath(root, f), 'utf8').catch(() => ''));
      let shared = 0;
      for (const w of theirs) if (mine.has(w)) shared++;
      scored.push({ f, score: theirs.size ? shared / (mine.size + theirs.size - shared) : 0 });
    }
    return scored.sort((a, b) => b.score - a.score || a.f.localeCompare(b.f)).slice(0, 3).map((x) => x.f);
  }

  private retryFilesOf(written: Applied): { files: string[]; repoFiles?: { repo: string; path: string }[] } {
    const primary = this.primaryName();
    const multi = this.deps.repos?.map.multi;
    if (!multi) return { files: [...new Set(written.files.map((f) => f.path))] };
    const inPrimary = written.files.filter((f) => f.repo === undefined || f.repo === primary).map((f) => f.path);
    const others = written.files.filter((f) => f.repo !== undefined && f.repo !== primary).map((f) => ({ repo: f.repo!, path: f.path }));
    return { files: [...new Set(inPrimary)], ...(others.length > 0 ? { repoFiles: others } : {}) };
  }

  /** Each touched repo's test map, as setup mapped it (`jobs.checks.repos`): where its tests live, how they are named, its examples. */
  private async testMapsOf(ctx: RunCtx, st: RunState, w: Applied): Promise<TestMapView[]> {
    const checks = this.deps.checks;
    if (!checks) return [];
    const t = this.commitTargets(ctx, st, await this.withRunRepos(ctx, w));
    if ('stop' in t) return [];
    const pending = await this.pendingOf(st, t, w);
    const out: TestMapView[] = [];
    for (const tg of this.targetsOf(ctx, pending, checks)) {
      const cmds = await tg.commands().catch(() => undefined);
      for (const s of cmds?.configured ? (cmds.suites ?? []) : []) {
        out.push({ ...(tg.label ? { repo: tg.label } : {}), kind: s.kind, ...(s.framework ? { framework: s.framework } : {}), ...(s.specs ? { specs: s.specs } : {}), ...(s.bdd ? { bdd: s.bdd } : {}), ...(s.examples?.length ? { examples: s.examples } : {}) });
      }
    }
    return out;
  }

  /** The writer of the tests reads the repo's own example tests (from its test map) next to the change. */
  private withExamples(base: { files: string[]; repoFiles?: { repo: string; path: string }[] }, maps: readonly TestMapView[]): { files: string[]; repoFiles?: { repo: string; path: string }[] } {
    const primary = this.primaryName();
    const files = [...base.files];
    const repoFiles = [...(base.repoFiles ?? [])];
    for (const m of maps) {
      for (const ex of m.examples ?? []) {
        if (!m.repo || m.repo === primary) {
          if (!files.includes(ex)) files.push(ex);
        } else if (!repoFiles.some((r) => r.repo === m.repo && r.path === ex)) repoFiles.push({ repo: m.repo, path: ex });
      }
    }
    return { files, ...(repoFiles.length ? { repoFiles } : {}) };
  }

  /**
   *every suite setup mapped for each touched repo runs in full. Failing suites go back to the writer (MAX_TEST_ROUNDS); suites that
   * could not run here (no simulator, device or tool) are the person's question (run again, go on not verified, or answer in chat); then the test
   * validator reads what ran and the tests written, against the criteria and the repo's test map, and its blocking findings go back to the writer.
   * Past the rounds the Checks step takes over. Nothing configured: the checks run what they find, as before; 2.5.2 (ACME-1891): except that a change
   * with tests runs the repo's own test command here, and with no test command at all those tests are marked not run (not verified), never silently passed.
   */
  private async runAndValidateTests(
    ctx: RunCtx,
    st: RunState,
    key: string,
    criteria: string[],
    maps: readonly TestMapView[],
    current: () => Applied,
    merge: (next: Applied) => void,
    planAndResearch: () => { research?: string },
    loop: TestsLoop,
  ): Promise<PipelineLocalResult | 'review' | undefined> {
    const checks = this.deps.checks;
    if (!checks) return undefined;
    const timeoutMs = checks.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
    // A "go on without" decision holds only for the worktree state it was made on (its fingerprint); a change resets it.
    const declined = loop.declined;
    // Every "not verified" line of this step, by key, so one that no longer holds (the suite ran, the validator answered) is withdrawn.
    const earlier = loop.earlier;
    const lines = loop.lines;
    const mark = (key: string, line: string): void => {
      lines.set(key, line);
      ctx.testsUnverified = [...earlier, ...lines.values()];
    };
    const unmark = (key: string): void => {
      if (lines.delete(key)) ctx.testsUnverified = [...earlier, ...lines.values()];
    };
    const fixWith = async (task: string): Promise<boolean> => {
      const w = current();
      const fix = await this.writeStep('tests', ctx, st, { task, ...(await this.retryFilesFor(ctx, w, task)), ...planAndResearch() });
      if (fix.kind !== 'applied') {
        this.deps.trace(`[jobs-devagent] tests: the writer made no fix (${fix.kind}); the checks take over`);
        return false;
      }
      merge(fix);
      return true;
    };
    for (;;) {
      const w = current();
      const t = this.commitTargets(ctx, st, await this.withRunRepos(ctx, w));
      if ('stop' in t) return t.stop;
      const pending = await this.pendingOf(st, t, w);
      emitPhase(ctx.runId, 'tests', { id: 'run-suites', label: 'Run every test suite', status: 'running' });
      const outcomes: (SuiteOutcome & { repo?: string })[] = [];
      const tests: { path: string; content: string }[] = [];
      const done = new Map<string, { fingerprint: string; passed: string[]; unavailable: string[]; notCovered?: string[]; failed?: Map<string, string>; e2ePassed?: string[] }>();
      /** Each suite that ran, by repo and command, with where it runs (for a second run of a failing one). */
      const ranSuites = new Map<string, { root: string; suite: SuiteConfig; changed: string[]; label?: string }>();
      const proof: NonNullable<RunCtx['proof']> = { suites: [], prepared: [], artifacts: [] };
      for (const tg of this.targetsOf(ctx, pending, checks)) {
        const cmds = await tg.commands().catch(() => undefined);
        const changed = pending.repos ? (pending.repos.find((x) => x.repo === tg.label)?.filesChanged ?? []) : pending.filesChanged;
        const touchedTests = changed.filter((f) => isTestPath(f));
        // A repo setup did not configure still runs the tests this change wrote, with its own test command; they used to reach the push unrun
        // E2E specs it wrote run with the repo's own E2E command too
        const e2eRun = cmds?.configured ? [] : await e2eSuitesFor(this.toolFilesOf(tg.root), touchedTests);
        const suites: SuiteConfig[] = cmds?.configured ? (cmds.suites ?? []) : [...(touchedTests.length > 0 && cmds?.test ? [{ kind: 'unit' as const, command: cmds.test }] : []), ...e2eRun];
        if (e2eRun.length) this.deps.trace(`[jobs-devagent] tests: ${tg.label ? `${tg.label}: ` : ''}the change wrote E2E specs, so ${e2eRun.map((x) => `\`${x.command}\``).join(', ')} run${e2eRun.length === 1 ? 's' : ''} too`);
        for (const p of touchedTests) {
          const content = await readFile(join(tg.root, p), 'utf8').catch(() => undefined);
          if (content !== undefined) tests.push({ path: tg.label ? `${tg.label}: ${p}` : p, content });
        }
        const unrun = `unrun:${tg.label ?? ''}`;
        if (suites.length === 0) {
          if (touchedTests.length > 0) {
            this.deps.trace(`[jobs-devagent] tests: ${tg.label ? `${tg.label}: ` : ''}no test command is configured or found, so the tests of this change were not run`);
            mark(unrun, `${tg.label ? `${tg.label}: ` : ''}the tests in this change (${touchedTests.slice(0, 5).join(', ')}${touchedTests.length > 5 ? ', ...' : ''}) were not run: no test command is configured or found for the repository (set one in jobs.checks.repos)`);
          } else unmark(unrun);
          continue;
        }
        unmark(unrun);
        if (noSuiteCovers(changed)) {
          const where = tg.label ? `${tg.label}: ` : '';
          this.deps.trace(`[jobs-devagent] tests: ${where}the change touches only files no test suite runs (${changed.slice(0, 4).join(', ')}${changed.length > 4 ? ', ...' : ''}), so the ${suites.length} suite(s) are not run`);
          emitPhase(ctx.runId, 'tests', { id: `suite:${tg.label ?? ''}:skip`, label: 'Suites', ...(tg.label ? { repo: tg.label } : {}), status: 'done', detail: 'not run: the change touches only CI or docs files' });
          const fingerprint = await changeFingerprint(tg.root, changed, tg.git ? await tg.git.statusPaths().catch(() => []) : []);
          done.set(tg.label ?? '', { fingerprint, passed: [], unavailable: [], notCovered: suites.map((x) => x.command) });
          continue;
        }
        const before = tg.git ? await tg.git.statusPaths().catch(() => undefined) : undefined;
        for (const s of suites) ranSuites.set(`${tg.label ?? ''}\0${s.command}`, { root: tg.root, suite: s, changed, ...(tg.label ? { label: tg.label } : {}) });
        // The recipe's environment first (a simulator booted, a mock server up), stopped after; what the suites leave is kept as proof
        const since = Date.now();
        let prepared: string[] = [];
        const res: SuiteOutcome[] = await this.inTestEnv(tg.root, tg.label, (notes) => {
          prepared = notes;
          return runTestSuites(suites, tg.root, checks.runner, timeoutMs, { ...(tg.label ? { at: tg.label } : {}), trace: this.deps.trace, ...(checks.probe ? { probe: checks.probe } : {}), parallel: tunable('tests.parallelSuites') === 1 });
        });
        proof.prepared.push(...prepared.map((n) => (tg.label ? `${tg.label}: ${n}` : n)));
        proof.suites.push(...res.map((o) => ({ ...(tg.label ? { repo: tg.label } : {}), command: o.command, kind: o.kind, status: o.status, ...(o.detail ? { detail: o.detail } : {}) })));
        proof.artifacts.push(...((await this.deps.testing?.collect(tg.root, tg.label, since, key, ctx.runId).catch(() => undefined)) ?? []));
        if (tg.git && before) await this.undoCheckEdits(ctx, tg.git, tg.root, before, changed, tg.label);
        res.forEach((o, i) => emitPhase(ctx.runId, 'tests', { id: `suite:${tg.label ?? ''}:${i}`, label: o.framework ?? o.kind, ...(tg.label ? { repo: tg.label } : {}), status: o.status === 'passed' ? 'done' : 'failed', detail: o.detail }));
        outcomes.push(...res.map((o) => ({ ...o, ...(tg.label ? { repo: tg.label } : {}) })));
        const fingerprint = await changeFingerprint(tg.root, changed, tg.git ? await tg.git.statusPaths().catch(() => []) : []);
        for (const [k, at] of [...declined]) {
          if (k.startsWith(`${tg.label ?? ''}\0`) && at !== fingerprint) {
            declined.delete(k);
            unmark(`gone-on:${k}`);
            this.deps.trace(`[jobs-devagent] tests: the change moved on since "go on without" was chosen, so the question is open again for ${k.split('\0')[1]}`);
          }
        }
        const failedHere = new Map(res.filter((o) => o.status === 'failed').map((o) => [o.command, [o.detail, o.excerpt].filter(Boolean).join('\n')] as const));
        done.set(tg.label ?? '', { fingerprint, passed: res.filter((o) => o.status === 'passed').map((o) => o.command), unavailable: res.filter((o) => declined.has(`${tg.label ?? ''}\0${o.command}`)).map((o) => o.command), ...(failedHere.size ? { failed: failedHere } : {}), e2ePassed: res.filter((o) => o.status === 'passed' && o.kind === 'e2e').map((o) => o.command) });
      }
      ctx.proof = proof;
      if (outcomes.length === 0) {
        const notCovered = [...done.values()].some((d) => d.notCovered?.length);
        if (notCovered) ctx.testsDone = done;
        emitPhase(ctx.runId, 'tests', { id: 'run-suites', label: 'Run every test suite', status: 'done', detail: notCovered ? 'not run: the change touches only CI or docs files' : 'no suite configured for the touched repos' });
        return undefined;
      }
      ctx.testsDone = done;
      const failed = outcomes.filter((o) => o.status === 'failed');
      const unavailable = outcomes.filter((o) => o.status === 'unavailable' && !declined.has(`${o.repo ?? ''}\0${o.command}`));
      // A refused suite (or a suite whose build was refused) never ran: it is named, and the change is not verified for it.
      for (const r of outcomes.filter((o) => o.status === 'refused')) {
        this.deps.trace(`[jobs-devagent] tests: ${r.detail}`);
        mark(`refused:${r.repo ?? ''}\0${r.command}`, `${r.repo ? `${r.repo}: ` : ''}${r.detail} (the suite did not run)`);
      }
      for (const r of outcomes.filter((o) => o.status === 'passed')) unmark(`gone-on:${r.repo ?? ''}\0${r.command}`);
      const passed = outcomes.filter((o) => o.status === 'passed').length;
      emitPhase(ctx.runId, 'tests', { id: 'run-suites', label: 'Run every test suite', status: failed.length ? 'failed' : 'done', detail: `${passed} of ${outcomes.length} passed${failed.length ? `, ${failed.length} failed` : ''}${unavailable.length ? `, ${unavailable.length} could not run here` : ''}` });
      /**
       *a failing suite runs a second time on the same change before its failure stands. Its second pass is a pass (said: flaky).
       */
      const runAgain = async (why: string): Promise<boolean> => {
        if (loop.flakeRetried) return false;
        loop.flakeRetried = true;
        this.deps.trace(`[jobs-devagent] tests: ${why}, so ${failed.map((f) => `\`${f.command}\``).join(', ')} run${failed.length === 1 ? 's' : ''} a second time on the same change`);
        for (const f of failed) {
          const at = ranSuites.get(`${f.repo ?? ''}\0${f.command}`);
          if (!at) return false;
          // The second run has the recipe's environment too (the suite the first run needed it for)
          const [again] = await this.inTestEnv(at.root, at.label, () => runTestSuites([at.suite], at.root, checks.runner, timeoutMs, { ...(at.label ? { at: at.label } : {}), trace: this.deps.trace, ...(checks.probe ? { probe: checks.probe } : {}) }));
          if (again?.status !== 'passed') {
            this.deps.trace(`[jobs-devagent] tests: \`${f.command}\` failed again: its failure stands`);
            return false;
          }
        }
        for (const f of failed) {
          f.status = 'passed';
          f.detail = `${f.detail}; passed on a second run on the same change (flaky)`;
          const d = done.get(f.repo ?? '');
          if (d) {
            d.passed.push(f.command);
            d.failed?.delete(f.command);
            if (f.kind === 'e2e') d.e2ePassed = [...(d.e2ePassed ?? []), f.command];
          }
          const kept = proof.suites.find((x) => x.command === f.command && (x.repo ?? '') === (f.repo ?? ''));
          if (kept) Object.assign(kept, { status: 'passed', detail: f.detail });
          emitPhase(ctx.runId, 'tests', { id: `flaky:${f.repo ?? ''}:${f.command}`, label: `${f.framework ?? f.kind}: second run`, ...(f.repo ? { repo: f.repo } : {}), status: 'done', detail: 'passed on a second run on the same change (flaky)' });
        }
        this.deps.trace(`[jobs-devagent] tests: ${failed.map((f) => `\`${f.command}\``).join(', ')} passed on the second run: flaky, counted as passed`);
        emitPhase(ctx.runId, 'tests', { id: 'run-suites', label: 'Run every test suite', status: 'done', detail: `${outcomes.length} of ${outcomes.length} passed (${failed.length} on a second run: flaky)` });
        return true;
      };
      let passedBefore = failed.length > 0;
      for (const f of failed) {
        const at = ranSuites.get(`${f.repo ?? ''}\0${f.command}`);
        const since = at ? Math.max(ctx.lastWriteAt ?? 0, await changeTime(at.root, at.changed)) : Number.MAX_SAFE_INTEGER;
        if (!at || !passedSince(this.ticketRecords(key), at.root, since).some((p) => p.command === f.command)) passedBefore = false;
      }
      if (failed.length && passedBefore && (await runAgain('it passed earlier on this same change'))) failed.length = 0;
      if (failed.length) {
        const gaveUp = (): undefined => void (ctx.testsGaveUp = new Map([...done].map(([label, d]) => [label, d.fingerprint])));
        if (loop.fixRounds >= MAX_TEST_ROUNDS) {
          this.deps.trace(`[jobs-devagent] tests: ${failed.length} suite(s) still fail after ${MAX_TEST_ROUNDS} round(s); the checks take over`);
          return gaveUp();
        }
        loop.fixRounds++;
        this.deps.trace(`[jobs-devagent] tests: ${failed.length} suite(s) failed, writer round ${loop.fixRounds} of ${MAX_TEST_ROUNDS}`);
        if (!(await fixWith(testsFixTask(failed, !t.single)))) {
          // The writer found nothing to fix in the change: the failure may not be the change's
          if (!(await runAgain('the writer found nothing to fix'))) return gaveUp();
          failed.length = 0;
        } else return 'review'; // B8d D2: Self-Review reads what the writer changed, then the suites run again
      }
      if (unavailable.length) {
        loop.asks++;
        const list = unavailable.map((u) => `- ${u.repo ? `${u.repo}: ` : ''}${u.detail}`).join('\n');
        // This question FAILS CLOSED. Only the person's explicit "Go on, not verified" goes on; anything else that is not "run again" or
        // a revision (a kill switch, a closed window, a host with no gate UI, a timeout, an error, the round cap) stops the run: Needs you.
        const stopHere = (why: string): PipelineLocalResult => {
          this.deps.trace(`[jobs-devagent] tests: ${why}; the run stops here (Needs you)`);
          return { kind: 'uncommitted', reason: `Stopped at the test question: ${unavailable.length} suite(s) could not run here (${unavailable.map((u) => `\`${u.command}\``).join(', ')}) and ${why}. Nothing was committed or pushed; the edits stay in the run's worktree. Start what is missing and run it again, or answer the question with "Go on, not verified".`, files: pending.filesChanged };
        };
        let a: GateAnswer | undefined;
        try {
          a = await this.askStep(ctx, key, 'tests', {
            title: `J.O.B.S: ${unavailable.length} test suite${unavailable.length === 1 ? '' : 's'} for ${key} could not run here`,
            detail: `${list}\n\n${passed} other suite(s) passed. Start what is missing (the simulator, the device, the tool) and run them again, go on with ${unavailable.length === 1 ? 'it' : 'them'} marked not verified (the pull request says so, and pushing stays your call; use "Go on, not verified" on the cockpit card or answer in chat), or answer in chat to send the writer instructions.`,
            label: 'Run the tests again',
            action: 'tests-env',
            repos: this.gateReposOf(await this.changeFilesOf(t, w)),
          });
        } catch (err) {
          if (err instanceof RunReplaced) throw err;
          return stopHere(`the question could not be asked (${err instanceof Error ? err.message : String(err)})`);
        }
        if (a?.action === 'approve' || a?.action === 'approve-subset') {
          if (loop.asks >= MAX_REVISE_ROUNDS) return stopHere(`"Run the tests again" was chosen ${MAX_REVISE_ROUNDS} times and they still cannot run`);
          this.deps.trace('[jobs-devagent] tests: running the suites again');
          continue;
        }
        if (a?.action === 'revise') {
          if (!(await fixWith(a.instructions))) return undefined;
          return 'review';
        }
        if (a?.action !== 'decline' || a.byPerson !== true) return stopHere('the question was closed without your answer (no window, no answer, the kill switch or a host with no question UI)');
        this.deps.trace(`[jobs-devagent] tests: going on without ${unavailable.length} suite(s) that could not run here (not verified: your "Go on, not verified")`);
        for (const u of unavailable) {
          const k = `${u.repo ?? ''}\0${u.command}`;
          declined.set(k, done.get(u.repo ?? '')?.fingerprint ?? '');
          done.get(u.repo ?? '')?.unavailable.push(u.command);
          mark(`gone-on:${k}`, `${u.repo ? `${u.repo}: ` : ''}${u.detail}`);
        }
        // The person's "Go on, not verified" closes the suites that could not run (the step goes on green, marked not verified)
        emitPhase(ctx.runId, 'tests', { id: `gone-on:${loop.asks}`, label: 'Gone on, not verified (your call)', status: 'done', detail: `${unavailable.length} suite${unavailable.length === 1 ? '' : 's'} could not run here: ${unavailable.map((u) => u.command).join(', ')}` });
      }
      // a repo with no test map has nothing to validate the tests against (as before): its suites ran above
      if (maps.length === 0) return undefined;
      const v = this.deps.testValidator;
      if (!v) {
        // A validation that cannot run is "not verified", never a pass.
        emitPhase(ctx.runId, 'tests', { id: 'validate-tests', label: 'Validate the tests', status: 'done', detail: 'could not run: no model is available' });
        mark('validator', 'the tests were not validated: no model is available to read them against the criteria');
        return undefined;
      }
      emitPhase(ctx.runId, 'tests', { id: 'validate-tests', label: 'Validate the tests', status: 'running' });
      const r = await v.validate({ key, criteria, suites: outcomes, tests, map: [...maps] });
      const proven = this.proofsNow(ctx, key, criteria);
      if (!r.ok) {
        this.deps.trace(`[jobs-devagent] tests: the validation could not run (${r.reason})`);
        emitPhase(ctx.runId, 'tests', { id: 'validate-tests', label: 'Validate the tests', status: 'done', detail: `could not run (${r.reason})` });
        mark('validator', `the tests were not validated: ${r.reason}`);
        return undefined;
      }
      unmark('validator');
      ctx.testsProof = { criteria: r.criteria.map((c) => ({ n: c.n, met: c.met === true, ...(c.note ? { note: c.note } : {}) })), ...(r.summary ? { summary: r.summary } : {}) };
      // A criterion with met:false, and a "fix" verdict, are blocking as much as a finding the model remembered to raise.
      const blocking = [
        ...r.findings.filter((f) => f.severity === 'blocking').map(findingLine),
        ...r.criteria.filter((c) => c.met === false && !proven.has(c.n - 1)).map((c) => `criterion ${c.n} is not proven by a test that ran${c.note ? `: ${c.note}` : ''}`),
      ];
      for (const c of r.criteria.filter((x) => x.met === false && proven.has(x.n - 1))) this.deps.trace(`[jobs-devagent] tests: criterion ${c.n} is verified externally (${proofNote(proven.get(c.n - 1)!).slice(0, 200)}), so the validation's "not proven" does not block it`);
      if (blocking.length === 0 && r.verdict === 'fix') blocking.push(`the validation asked for a fix without naming a problem${r.summary ? `: ${r.summary}` : ''}`);
      if (blocking.length === 0) {
        emitPhase(ctx.runId, 'tests', { id: 'validate-tests', label: 'Validate the tests', status: 'done', detail: r.summary ?? 'the tests prove the criteria' });
        return undefined;
      }
      if (loop.checkRounds >= MAX_TEST_ROUNDS) {
        emitPhase(ctx.runId, 'tests', { id: 'validate-tests', label: 'Validate the tests', status: 'failed', detail: `${blocking.length} problem(s) left` });
        mark('validator', `the test validation still found ${blocking.length} problem(s): ${blocking.slice(0, 3).join('; ')}`);
        return undefined;
      }
      loop.checkRounds++;
      this.deps.trace(`[jobs-devagent] tests: the validation found ${blocking.length} problem(s), writer round ${loop.checkRounds} of ${MAX_TEST_ROUNDS}`);
      emitPhase(ctx.runId, 'tests', { id: 'validate-tests', label: 'Validate the tests', status: 'failed', detail: `${blocking.length} problem(s): sent back` });
      const task = [
        `Your tests are in the worktree (not committed yet). Every suite ran, and J.O.B.S validated the tests against the acceptance criteria and the repository's own test conventions. Fix each problem with a targeted change to the tests${t.single ? '' : ' (give each edit its "repo" field)'}; do not skip or weaken a test.`,
        ...blocking.map((f, i) => `${i + 1}. ${f}`),
      ].join('\n');
      if (!(await fixWith(task))) {
        mark('validator', `the test validation found ${blocking.length} problem(s) the writer could not fix: ${blocking.slice(0, 3).join('; ')}`);
        return undefined;
      }
      return 'review';
    }
  }

  /** The writer's answers so far as one: every file it touched (a later answer for a file replaces the earlier), its first summary, any probable secret. */
  private mergeWritten(prev: Applied | undefined, next: Applied): Applied {
    if (!prev) return next;
    const byFile = new Map<string, Applied['files'][number]>();
    for (const f of [...prev.files, ...next.files]) byFile.set(`${f.repo ?? ''}\u0000${f.path}`, f);
    const secrets = prev.secrets || next.secrets ? { count: (prev.secrets?.count ?? 0) + (next.secrets?.count ?? 0), labels: [...new Set([...(prev.secrets?.labels ?? []), ...(next.secrets?.labels ?? [])])] } : undefined;
    return { kind: 'applied', summary: prev.summary || next.summary, files: [...byFile.values()], uncommitted: [...new Set([...prev.uncommitted, ...next.uncommitted])], ...(secrets ? { secrets } : {}) };
  }

  /**
   * A multi-repo run's worktrees can hold changes the writer did not make in THIS run (by hand, an earlier run, an adopted or
   * re-pinned repo). Those repos are part of the change: Self-Review, the fix-round writer, Validation, Checks, Docs and the commit see them too,
   * not only the repos the writer touched. Only the run's own worktrees are read (never the person's checkout).
   */
  private async withRunRepos(ctx: RunCtx, written: Applied): Promise<Applied> {
    const multi = this.deps.repos?.map.multi ? this.deps.repos : undefined;
    if (!multi || ctx.others.size === 0) return written;
    const primary = multi.map.primary.name;
    const has = new Set(written.files.map((f) => f.repo ?? primary));
    const read = (g: PipelineGitPort): Promise<string[]> => (ctx.committedHeld ? g.filesChanged() : g.statusPaths()).catch(() => [] as string[]);
    const repos: [string, PipelineGitPort][] = [...(ctx.worktree ? [[primary, ctx.git] as [string, PipelineGitPort]] : []), ...[...ctx.others].map(([r, o]): [string, PipelineGitPort] => [r, o.git])];
    const extra: Applied['files'] = [];
    for (const [repo, g] of repos) {
      if (has.has(repo)) continue;
      for (const path of await read(g)) extra.push({ path, added: 0, removed: 0, repo });
    }
    if (extra.length === 0) return written;
    this.deps.trace(`[jobs-devagent] run repos: ${[...new Set(extra.map((f) => f.repo))].join(', ')} hold changes the writer did not make in this run; they are part of the change`);
    return { ...written, files: [...written.files, ...extra] };
  }

  /** The repos the run changed, in landing order, each with its own git, branch and files. A repo that cannot be committed in ends the run. */
  private commitTargets(ctx: RunCtx, st: RunState, written: Applied): { single: boolean; targets: { git: PipelineGitPort; branch: string; label?: string; own: string[] }[] } | { stop: PipelineLocalResult } {
    const git = ctx.git;
    const multi = this.deps.repos?.map.multi ? this.deps.repos : undefined;
    const primaryName = multi?.map.primary.name;
    const everything = written.files;
    const others = multi ? new Set(everything.filter((f) => f.repo !== undefined && f.repo !== primaryName).map((f) => f.repo!)) : new Set<string>();
    const single = !multi || others.size === 0;
    const targets: { git: PipelineGitPort; branch: string; label?: string; own: string[] }[] = [];
    if (single) return { single, targets: [{ git, branch: st.branch, own: everything.map((f) => f.path) }] };
    const touched = new Set(others);
    if (everything.some((f) => f.repo === undefined || f.repo === primaryName)) touched.add(primaryName!);
    for (const entry of multi!.map.order(touched)) {
      const port = entry.primary ? git : (ctx.others.get(entry.name)?.git ?? multi!.others.find((o) => o.entry.name === entry.name)?.git);
      if (!port) return { stop: { kind: 'uncommitted', reason: `${entry.name} has no checkout to commit in.`, files: [] } };
      targets.push({ git: port, branch: entry.primary ? st.branch : (st.branches.get(entry.name) ?? st.branch), label: entry.name, own: everything.filter((f) => (f.repo ?? primaryName) === entry.name).map((f) => f.path) });
    }
    return { single, targets };
  }

  /** The work as the checks and the docs step see it: not committed, so no sha, with every repo's changed files from git. */
  private async pendingOf(
    st: RunState,
    t: { single: boolean; targets: { git: PipelineGitPort; branch: string; label?: string; own: string[] }[] },
    written: Applied,
  ): Promise<CommittedResult> {
    const filesOf = async (g: PipelineGitPort, own: string[]): Promise<string[]> => {
      const got = await g.filesChanged().catch(() => [] as string[]);
      return got.length > 0 ? got : own;
    };
    if (t.single) {
      const only = t.targets[0]!;
      return { kind: 'committed', branch: st.branch, sha: '', message: '', title: st.ticket.title, summary: written.summary, filesChanged: await filesOf(only.git, only.own) };
    }
    const repos: RepoOutcome[] = [];
    for (const x of t.targets) repos.push({ repo: x.label!, branch: x.branch, sha: '', message: '', filesChanged: await filesOf(x.git, x.own) });
    return this.committedFrom(repos, st.ticket.title, written.summary);
  }

  /** The +/- of every changed file per repo, from git (untracked included); a git that cannot say falls back to what the writer reported. */
  private async changeFilesOf(
    t: { single: boolean; targets: { git: PipelineGitPort; branch: string; label?: string; own: string[] }[] },
    written: Applied,
  ): Promise<ChangeFile[]> {
    const out: ChangeFile[] = [];
    for (const target of t.targets) {
      const stat = await target.git.changeStat?.().catch(() => undefined);
      const mine = written.files.filter((f) => t.single || (f.repo ?? this.primaryName()) === target.label);
      const rows = stat && stat.length > 0 ? stat : mine.map((f) => ({ path: f.path, added: f.added, removed: f.removed }));
      for (const r of rows) out.push({ ...(target.label ? { repo: target.label } : {}), path: r.path, added: r.added, removed: r.removed });
    }
    return out;
  }

  /** The files of a change as one gate's repo lines: `path (+a -r)`. */
  private gateReposOf(files: ChangeFile[]): GateRepo[] {
    const by = new Map<string, string[]>();
    for (const f of files) {
      const repo = f.repo ?? this.primaryName();
      by.set(repo, [...(by.get(repo) ?? []), `${f.path} (+${f.added} -${f.removed})`]);
    }
    return [...by].map(([repo, lines]) => ({ repo, files: lines }));
  }

  /** The development and tests writers go through here: one function, so the wave-2 team orchestrator replaces it with `deps.writer`. */
  private async writeStep(step: WriterStep, ctx: RunCtx, st: RunState, extra: WriteExtra): Promise<DevAgentResult> {
    const res = await this.writeStepRaw(step, ctx, st, extra);
    if (res.kind === 'applied') ctx.lastWriteAt = Date.now();
    return res;
  }

  /**
   * The criteria verified outside the checker that stand for the change as it is now: the proofs recorded for the ticket (by the person, by an AI with
   * evidence J.O.B.S checked, by J.O.B.S), by criterion index, except those given before this run's last write (said in Activity).
   */
  private proofsNow(ctx: RunCtx, key: string, acceptance: readonly string[]): Map<number, CriterionProof> {
    const rows = acceptance.map((line) => ({ text: line.replace(/^ACC-\d+:\s*/, '') }));
    const out = new Map<number, CriterionProof>();
    (criteriaMarks()?.proofsFor(key, rows) ?? []).forEach((p, i) => {
      if (!p) return;
      // A proof is as old as its EVIDENCE (the command's run time), not the moment it was given; an AI's run proof also counts only for a run in this run's own roots
      const evidence = p.evidenceAt ?? p.at;
      if (ctx.lastWriteAt !== undefined && evidence < ctx.lastWriteAt) {
        this.deps.trace(`[jobs-devagent] proof: ACC-${i + 1}'s proof (${proofNote(p).slice(0, 120)}) is about code from before the last change, so it is not used; give it again for this change`);
        return;
      }
      if (p.by === 'ai' && p.kind === 'run' && p.cwd !== undefined) {
        const norm = (x: string): string => x.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        const roots = [ctx.root, ...[...ctx.others.values()].map((o) => o.root)].filter(Boolean).map(norm);
        const at = norm(p.cwd);
        if (!roots.some((r) => at === r || at.startsWith(`${r}/`))) {
          this.deps.trace(`[jobs-devagent] proof: ACC-${i + 1}'s proof ran in ${p.cwd}, not in this run's checkout, so it is not used`);
          return;
        }
      }
      out.set(i, p);
    });
    return out;
  }

  private writeStepRaw(step: WriterStep, ctx: RunCtx, st: RunState, extra: WriteExtra): Promise<DevAgentResult> {
    const kept = (st.planStructured ?? st.memo?.planStructured)?.protected;
    const withPlan = (e: WriteExtra): WriteExtra => ({ ...e, ...(st.plan ? { plan: st.plan } : {}), ...(kept?.length ? { protectedFiles: kept } : {}) });
    const scoped = async (e: WriteExtra): Promise<DevAgentResult> => {
      const slot = await this.mergedSlotOf(st);
      return this.runWriter(ctx, st.key, st.ticket.title, st.settings, withPlan({ ...e, ...(slot && !e.slot ? { slot } : {}) }), st.branches);
    };
    // B8d: Development is driven by the conductor (each sub-plan its own worktree, agent, model, territory and slot); the Tests step stays ONE writer over the whole change.
    const single = (): Promise<DevAgentResult> => (step === 'development' ? this.conductDevelopment(ctx, st, extra, scoped) : scoped(extra));
    // B8d D2: the Tests step is per sub-plan too (each writes the tests of its own repository, in its own worktree); the merge stays only for `scoped` calls of a team writer.
    const stepRun = (): Promise<DevAgentResult> => (step === 'tests' ? this.conductDevelopment(ctx, st, extra, scoped, 'tests') : single());
    const repoCwds = (): { repo: string; path: string }[] => [{ repo: this.primaryName(), path: ctx.root }, ...[...ctx.others].map(([repo, o]) => ({ repo, path: o.root }))];
    if (!this.deps.writer) return stepRun();
    return this.deps.writer({ step, runId: ctx.runId, key: st.key, title: st.ticket.title, cwd: ctx.root, extra: withPlan(extra), single: stepRun, scoped, repoCwds });
  }

  /**
   * B8d D1: Development through the conductor. Each sub-plan of the approved plan is one `conduct()` node: its own worktree (its repository's, made before the writer runs), agent and model (the person's
   * picks are already in the stored plan), territory (its own toolset only) and slot (its items, creates and criteria). At most MAX_AT_ONCE run at once, two on one worktree run in order, and a failing
   * sub-plan stops only its dependents: that is `st.conductStop` (Needs you), while the others' edits stay in their worktrees. ONE sub-plan is the same path with no fan-out and returns the writer's own answer.
   * A fix round (a task from Self-Review or the person) goes to the sub-plans whose files it names, else to all. No structured plan: the plain writer, no slot.
   */
  private async conductDevelopment(ctx: RunCtx, st: RunState, extra: WriteExtra, plain: (e: WriteExtra) => Promise<DevAgentResult>, step: WriterStep = 'development'): Promise<DevAgentResult> {
    const plan = st.planStructured ?? st.memo?.planStructured;
    const all = plan ? resolvedSubPlans(plan) : [];
    if (!plan || all.length === 0) return plain(extra);
    let subs = all;
    if (extra.task && all.length > 1) {
      const named = new Set([...(extra.files ?? []).map((f) => `\u0000${f}`), ...(extra.repoFiles ?? []).map((f) => `${f.repo.toLowerCase()}\u0000${f.path}`)]);
      const mine = all.filter((s) => s.items.some((i) => i.files.some((f) => named.has(`${(f.repo ?? s.repo ?? '').toLowerCase()}\u0000${f.path}`) || named.has(`\u0000${f.path}`))));
      if (mine.length > 0) {
        const ids = new Set(mine.map((s) => s.id));
        subs = mine.map((s) => ({ ...s, dependsOn: s.dependsOn.filter((d) => ids.has(d)) }));
      }
    }
    const multi = this.deps.repos?.map.multi ? this.deps.repos : undefined;
    // B8d D2: the Tests step: only the sub-plans whose repository the change touched, each handed only its own repository's files.
    const filesFor = (sub: (typeof all)[number]): WriteExtra => {
      if (step !== 'tests') return extra;
      const r = multi?.map.resolve(sub.repo);
      if (!multi || !r?.ok) return extra;
      const mine = (extra.repoFiles ?? []).filter((f) => f.repo.toLowerCase() === r.entry.name.toLowerCase());
      const rest: WriteExtra = { ...extra };
      delete rest.repoFiles;
      return r.entry.primary ? rest : { ...rest, files: [], ...(mine.length ? { repoFiles: mine } : {}) };
    };
    if (step === 'tests' && multi && all.length > 1) {
      const touched = new Set<string>();
      if ((extra.files ?? []).length > 0) touched.add(multi.map.primary.name.toLowerCase());
      for (const f of extra.repoFiles ?? []) touched.add(f.repo.toLowerCase());
      const mine = all.filter((s) => {
        const r = multi.map.resolve(s.repo);
        return r.ok && touched.has(r.entry.name.toLowerCase());
      });
      if (mine.length > 0) {
        const ids = new Set(mine.map((s) => s.id));
        subs = mine.map((s) => ({ ...s, dependsOn: s.dependsOn.filter((d) => ids.has(d)) }));
      }
    }
    const several = subs.length > 1;
    const criteria = await this.acceptanceFor(st.key, st.ticket).catch(() => [] as string[]);
    st.actionsDone ??= new Set<number>();
    const results = new Map<string, DevAgentResult>();
    const thrown = new Map<string, unknown>();
    const atOnce = this.deps.agentsAtOnce?.();
    const outcome = await conduct(subs, {
      ...(typeof atOnce === 'number' && Number.isFinite(atOnce) && atOnce >= 1 ? { maxAtOnce: Math.floor(atOnce) } : {}),
      record: (l) => this.deps.trace(l),
      // one worktree per repository: the primary named or left out is the same one
      worktreeKey: (s) => {
        const r = multi?.map.resolve(s.repo);
        return r?.ok ? r.entry.name.toLowerCase() : multi ? (s.repo ?? '').toLowerCase() : '';
      },
      run: async ({ sub }) => {
        try {
          if (multi) {
            const r = multi.map.resolve(sub.repo);
            if (!r.ok) return { ok: false, reason: r.reason };
            if (!r.entry.primary) {
              const refusal = await this.guardRepos(ctx, multi, [r.entry], st.key, st.ticket.title, st.settings, st.branches);
              if (typeof refusal === 'string') return { ok: false, reason: refusal };
            }
          }
          const kept = (st.planStructured ?? st.memo?.planStructured)?.protected;
          const res = await this.runWriter(ctx, st.key, st.ticket.title, st.settings, { ...filesFor(sub), ...(st.plan ? { plan: st.plan } : {}), ...(kept?.length ? { protectedFiles: kept } : {}), slot: { plan, sub, criteria, done: st.actionsDone! }, ...(several ? { lane: sub.id } : {}) }, st.branches);
          results.set(sub.id, res);
          if (res.kind === 'applied' || res.kind === 'nothing') return { ok: true };
          return { ok: false, reason: res.kind === 'refused' ? res.reason : res.kind === 'declined' ? res.summary : res.message };
        } catch (err) {
          thrown.set(sub.id, err);
          throw err;
        }
      },
    });
    if (!several) {
      if (thrown.size > 0) throw [...thrown.values()][0];
      return results.get(subs[0]!.id)!;
    }
    const ordered = subs.flatMap((s) => (results.has(s.id) ? [results.get(s.id)!] : []));
    const applied = ordered.filter((r): r is Applied => r.kind === 'applied');
    if (outcome.needsYou.length > 0) st.conductStop = `The sub-plans did not all finish (Needs you): ${outcome.needsYou.join('; ')}. The sub-plans that finished keep their edits in their worktrees, uncommitted; only the ones that depend on a failed sub-plan were stopped.`;
    if (applied.length === 0) return ordered.find((r) => r.kind !== 'nothing') ?? ordered[0] ?? { kind: 'error', message: outcome.needsYou.join('; ') || 'no sub-plan ran' };
    let merged: Applied | undefined;
    for (const a of applied) merged = this.mergeWritten(merged, a);
    const actions = applied.flatMap((a) => a.actions ?? []);
    const notes = applied.flatMap((a) => (a.actionNote ? [a.actionNote] : []));
    const formatted = applied.map((a) => a.formatted).find((f) => f && f.status !== 'nothing') ?? applied.find((a) => a.formatted)?.formatted;
    return { ...merged!, ...(actions.length ? { actions } : {}), ...(notes.length ? { actionNote: notes.join('\n') } : {}), ...(formatted ? { formatted } : {}) };
  }

  /**
   * B8c: what a writer outside the conductor is handed (the Tests step's writer, and the team writer's `scoped` calls): the approved structured plan's sub-plan(s) MERGED into one (items, tools, creates; the
   * first one's agent and model, the person's picks already applied). Development does not use this since B8d: the conductor gives each sub-plan its own slot.
   * No structured plan (a mechanical or reused text plan): no slot, so the writer has no items, tools or creates.
   */
  private async mergedSlotOf(st: RunState): Promise<DevSlot | undefined> {
    const plan = st.planStructured ?? st.memo?.planStructured;
    if (!plan) return undefined;
    const subs = resolvedSubPlans(plan);
    const first = subs[0];
    if (!first) return undefined;
    const criteria = await this.acceptanceFor(st.key, st.ticket).catch(() => [] as string[]);
    st.actionsDone ??= new Set<number>();
    if (subs.length === 1) return { plan, sub: first, criteria, done: st.actionsDone };
    const tools = new Map<string, NonNullable<typeof first.toolset>['tools'][number]>();
    for (const s of subs) for (const t of s.toolset?.tools ?? []) if (!tools.has(t.id)) tools.set(t.id, t);
    const sub = { ...first, id: 'main', dependsOn: [], items: subs.flatMap((s) => s.items), capabilities: [...new Set(subs.flatMap((s) => s.capabilities))], criteria: [...new Set(subs.flatMap((s) => s.criteria))], toolset: { tools: [...tools.values()], playbooks: subs.flatMap((s) => s.toolset?.playbooks ?? []) } };
    return { plan, sub, criteria, done: st.actionsDone, creates: (plan.creates ?? []).map((create, ref) => ({ ref, create })) };
  }

  /** B8c M4: the writer has no further change for a failing check: the person decides (never an automatic mode: `tests-env` is always asked). Closed or failed: undefined. */
  private async noFurtherChange(ctx: RunCtx, key: string, stage: string, detail: string, repos: GateRepo[]): Promise<GateAnswer | undefined> {
    try {
      return await this.askStep(ctx, key, 'tests', {
        title: `${NO_FURTHER_CHANGE} for the failing ${stage} check of ${key}`,
        detail: `${detail.slice(0, 1200)}

The writer says there is nothing more to change. "Send back with instructions" tells the writer what to do (Development, then Self-Review again); "Verified externally" records the proof of a failing criterion (a CI run, a run record entry, a file, a link or what you tested; recorded as yours, or as an AI's when J.O.B.S could check its evidence) and checks again; "Check again" runs the check again on the same change; "Go on, not verified" goes on with this check still failing: the change is marked not verified and pushing stays your call; "Stop" ends the run with the edits kept in the worktree.`,
        label: 'Go on, not verified',
        action: 'tests-env',
        repos,
      });
    } catch (err) {
      if (err instanceof RunReplaced) throw err;
      return undefined;
    }
  }

  /** The uncommitted change the run's worktrees already hold (every repo of a multi-repo run, each under its repo), or undefined when there is none. */
  private async heldChange(
    ctx: RunCtx,
    summary: string | ((several: boolean) => string),
    opts: { committed?: boolean } = {},
  ): Promise<{ applied: Applied; pendingPaths: string[]; otherPaths: { repo: string; paths: string[] }[]; primary?: string; committed?: boolean } | undefined> {
    const read = (g: PipelineGitPort): Promise<string[]> => g.statusPaths().catch(() => [] as string[]);
    let pendingPaths = await read(ctx.git);
    const multi = this.deps.repos?.map.multi ? this.deps.repos : undefined;
    let otherPaths = multi ? await Promise.all([...ctx.others].map(async ([repo, o]) => ({ repo, paths: await read(o.git) }))) : [];
    let total = pendingPaths.length + otherPaths.reduce((n, o) => n + o.paths.length, 0);
    let committed = false;
    if (opts.committed) {
      // Work committed by hand (local commits beyond the base) is part of the change too: what the branch changed, from git.
      const changed = (g: PipelineGitPort): Promise<string[]> => g.filesChanged().catch(() => [] as string[]);
      const branchPaths = await changed(ctx.git);
      const branchOthers = multi ? await Promise.all([...ctx.others].map(async ([repo, o]) => ({ repo, paths: await changed(o.git) }))) : [];
      const branchTotal = branchPaths.length + branchOthers.reduce((n, o) => n + o.paths.length, 0);
      if (branchTotal > total) {
        pendingPaths = branchPaths;
        otherPaths = branchOthers;
        total = branchTotal;
        committed = true;
      }
    }
    if (total === 0) return undefined;
    const primary = multi?.map.primary.name;
    const files = [...pendingPaths.map((p) => ({ path: p, added: 0, removed: 0, ...(primary ? { repo: primary } : {}) })), ...otherPaths.flatMap((o) => o.paths.map((p) => ({ path: p, added: 0, removed: 0, repo: o.repo })))];
    const text = typeof summary === 'string' ? summary : summary(otherPaths.length > 0);
    const uncommitted = committed ? await read(ctx.git) : pendingPaths;
    // A resumed run did not write the change in THIS process: when it was last written is when its files last changed, so a proof given before that (a hand edit, an
    // earlier run's code the branch no longer has) is not taken for this change
    let wrote = ctx.lastWriteAt ?? 0;
    wrote = Math.max(wrote, await changeTime(ctx.root, pendingPaths));
    for (const o of otherPaths) wrote = Math.max(wrote, await changeTime(ctx.others.get(o.repo)?.root ?? '', o.paths));
    if (wrote > 0 && wrote < Number.MAX_SAFE_INTEGER) ctx.lastWriteAt = wrote;
    return { applied: { kind: 'applied', summary: text, files, uncommitted }, pendingPaths, otherPaths, ...(primary ? { primary } : {}), ...(committed ? { committed } : {}) };
  }

  /** The uncommitted change as one diff (git's own, untracked files included), a section per repo for a multi-repo run. */
  private async changeDiffOf(t: { single: boolean; targets: { git: PipelineGitPort; label?: string }[] }, committed = false): Promise<string> {
    const parts: string[] = [];
    for (const target of t.targets) {
      const pending = (await target.git.pendingDiff().catch(() => '')).trim();
      // Work committed by hand is read from the branch (merge-base..HEAD), with whatever is uncommitted on top.
      const branch = committed ? (await target.git.branchDiff().catch(() => '')).trim() : '';
      const d = [branch, pending].filter(Boolean).join('\n');
      parts.push(t.single ? d : `### repo ${target.label ?? this.primaryName()}\n${d || '(no uncommitted change)'}`);
    }
    return parts.join('\n\n');
  }

  /** The worktree state of every repo Tests gave up on is unchanged (nothing was written since). */
  private async sameAsTestsGaveUp(ctx: RunCtx, checks: PostCommitChecks, pending: Extract<PipelineLocalResult, { kind: 'committed' }>): Promise<boolean> {
    const gave = ctx.testsGaveUp;
    if (!gave?.size) return false;
    for (const tg of this.targetsOf(ctx, pending, checks)) {
      const before = gave.get(tg.label ?? '');
      if (before === undefined) continue;
      const changed = pending.repos ? (pending.repos.find((x) => x.repo === tg.label)?.filesChanged ?? []) : pending.filesChanged;
      const now = await changeFingerprint(tg.root, changed, tg.git ? await tg.git.statusPaths().catch(() => []) : []).catch(() => '');
      if (now !== before) return false;
    }
    return true;
  }

  /** The per-entry Self-Review rounds (`jobs.review.rounds`, else SELF_REVIEW_MAX_ROUNDS). */
  private reviewCap(): number {
    return Math.max(1, Math.floor(this.deps.selfReviewRounds?.() ?? SELF_REVIEW_MAX_ROUNDS));
  }

  /** A finished Self-Review is remembered with the ticket's run memory, keyed by the plan, the ticket and the exact diff it read. */
  /**
   * What the Tests
   * step proved on this change, for Self-Review: the suites that passed, failed or could not run, the test validation per criterion, the criteria proven
   * outside the run, and what is not verified. Undefined: the Tests step has not run on this change.
   */
  /** `agentFresh`: the Testing agent's findings are about the change as it stands (a Checks fix round changes it without running Tests again). */
  private testsEvidence(ctx: RunCtx, st: RunState, criteria: readonly string[], agentFresh = true): string | undefined {
    const done = ctx.testsDone;
    if (!ctx.testsRan && !done && !ctx.testsProof && !ctx.testsUnverified?.length) return undefined;
    const where = (label: string): string => (label ? `${label}: ` : '');
    const lines: string[] = [];
    for (const [label, d] of done ?? []) {
      if (d.passed.length) lines.push(`- Passed: ${d.passed.map((c) => `${where(label)}\`${c}\``).join(', ')}`);
      for (const [c, why] of d.failed ?? []) lines.push(`- FAILED: ${where(label)}\`${c}\`: ${why.replace(/\s+/g, ' ').slice(0, 300)}`);
      if (d.unavailable.length) lines.push(`- Could not run here (the person chose to go on): ${d.unavailable.map((c) => `${where(label)}\`${c}\``).join(', ')}`);
      if (d.notCovered?.length) lines.push(`- Not covered by a suite that ran: ${d.notCovered.map((c) => `${where(label)}${c}`).join(', ')}`);
    }
    if (!lines.length) lines.push('- No suite ran on this change.');
    const p = ctx.testsProof;
    const crit = p?.criteria.length ? ['', 'The test validation (the tests that ran, read against each criterion):', ...p.criteria.map((c) => `${c.n}. ${c.met ? 'proven by a test that ran' : 'NOT proven by a test that ran'}${c.note ? `: ${c.note}` : ''}`)] : [];
    const proofs = this.proofsNow(ctx, st.key, [...criteria]);
    const outside = proofs.size ? ['', 'Verified outside the run (recorded proof):', ...[...proofs].map(([n, pr]) => `${n + 1}. ${proofNote(pr).slice(0, 300)}`)] : [];
    const open = ctx.testsUnverified?.length ? ['', 'Not verified:', ...ctx.testsUnverified.map((l) => `- ${l.slice(0, 400)}`)] : [];
    const agent = agentFresh ? ctx.agentTested?.outcome : undefined;
    const tested = agent ? ['', 'The Testing agent (it ran these on this change and read their output):', ...agent.ran.map((r) => `- \`${r.command}\`: ${r.ok ? 'exit 0' : 'failed'}`), ...agent.verdicts.map((v) => `${v.acc}: ${v.status === 'proven' ? 'proven' : v.status === 'not-proven' ? 'NOT proven (it ran and showed otherwise)' : 'cannot be tested here'}: ${v.how.replace(/\s+/g, ' ').slice(0, 400)}`)] : [];
    return [...lines, ...(p?.summary ? [`- The validation's summary: ${p.summary}`] : []), ...crit, ...outside, ...tested, ...open].join('\n');
  }

  /** The change as it stands (the branch's commits and what is not committed), and its hash. */
  private async changeKey(ctx: RunCtx): Promise<{ diff: string; key: string }> {
    const git = ctx.worktree?.git ?? (isWorktreeGit(ctx.git) ? ctx.git : undefined);
    const of = async (g: WtGit | undefined): Promise<string> => (g ? (await Promise.all([g.branchDiff().catch(() => ''), g.pendingDiff().catch(() => '')])).join('\n') : '');
    const diff = [await of(git), ...(await Promise.all([...ctx.others].sort(([a], [b]) => a.localeCompare(b)).map(async ([name, o]) => `# ${name}\n${await of(o.git)}`)))].join('\n');
    return { diff, key: createHash('sha1').update(diff).digest('hex') };
  }

  /**
   * The Testing agent, once per change (by its diff). The criteria the suites already proved are not asked again. Its probes run in the run's worktree
   * through the probe policy (testing/recipe.ts `probeRefusal`), inside the recipe's environment, and what they start is torn down after.
   */
  private async testWithAgent(ctx: RunCtx, st: RunState, key: string, criteria: readonly string[], w: Applied, research: string | undefined): Promise<void> {
    const agent = this.deps.testingAgent;
    const checks = this.deps.checks;
    if (!agent || !checks || !criteria.length) return;
    const proofs = this.proofsNow(ctx, key, [...criteria]);
    const proven = criteria.map((c, n) => ({ id: c.split(':')[0]!.trim(), n })).filter((c) => ctx.testsProof?.criteria.some((x) => x.n === c.n + 1 && x.met) || proofs.has(c.n)).map((c) => c.id);
    if (proven.length === criteria.length) {
      ctx.agentTested = undefined;
      emitPhase(ctx.runId, 'tests', { id: 'agent', label: 'Testing agent: prove the criteria', status: 'done', detail: 'not needed: the tests that ran prove every criterion' });
      return;
    }
    const { diff, key: diffKey } = await this.changeKey(ctx);
    if (ctx.agentTested?.diffKey === diffKey) return;
    // what it found on an earlier change never speaks for this one, even when it fails now
    ctx.agentTested = undefined;
    emitPhase(ctx.runId, 'tests', { id: 'agent', label: 'Testing agent: prove the criteria', status: 'running' });
    // Every repository the change touches, each with its own tooling, strategies, policy and worktree
    const t = this.commitTargets(ctx, st, await this.withRunRepos(ctx, w));
    const own = ctx.worktree?.git ?? (isWorktreeGit(ctx.git) ? ctx.git : undefined);
    const targets: { label?: string; root: string; git?: WtGit; commands: () => Promise<RepoCommands> }[] = 'stop' in t ? [{ root: ctx.root, ...(own ? { git: own } : {}), commands: () => checks.commands(ctx.root) }] : this.targetsOf(ctx, await this.pendingOf(st, t, w), checks);
    const multi = targets.length > 1;
    const repoOf = new Map(targets.map((tg) => [multi ? (tg.label ?? this.primaryName() ?? '') : '', tg]));
    const at = (repo: string | undefined) => repoOf.get(multi ? (repo ?? '') : '');
    const tag = (tg: { label?: string }, line: string): string => (multi ? `[${tg.label ?? this.primaryName()}] ${line}` : line);
    const tooling: string[] = [];
    const strategies = { ready: [] as string[], blocked: [] as string[] };
    for (const tg of targets) {
      const cmds = await tg.commands().catch(() => undefined);
      tooling.push(...(cmds?.suites ?? []).map((x) => tag(tg, `saved ${x.kind} suite: \`${x.command}\`${x.framework ? ` (${x.framework})` : ''}${x.device ? ', needs a simulator or device' : ''}`)));
      tooling.push(...((await this.deps.testing?.tooling?.(tg.root, tg.label).catch(() => [] as string[])) ?? []).map((l) => tag(tg, l)));
      const sv = await this.deps.testing?.strategies?.(tg.root, tg.label).catch(() => undefined);
      strategies.ready.push(...(sv?.ready ?? []).map((l) => (multi && !l.startsWith('[') ? tag(tg, l) : l)));
      strategies.blocked.push(...(sv?.blocked ?? []).map((l) => (multi && !l.startsWith('[') ? tag(tg, l) : l)));
    }
    const testPlan = /## Test plan\n([\s\S]*?)(\n## |$)/.exec(st.plan ?? '')?.[1]?.trim();
    const ran = [...(ctx.proof?.suites ?? [])].map((x) => ({ command: x.command, kind: x.kind, status: x.status, ...(x.detail ? { detail: x.detail } : {}) }));
    const envs = new Map<string, ReturnType<typeof fsInspectEnv>>();
    const envOf = (root: string) => envs.get(root) ?? (envs.set(root, fsInspectEnv(root)), envs.get(root)!);
    const timeoutMs = Math.min(checks.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS, 10 * 60_000);
    // each repository's recipe environment is prepared the first time a command runs there, and stopped at the end
    const prepared = new Map<string, Promise<void>>();
    const stops: (() => void | Promise<void>)[] = [];
    const ready = (root: string, label: string | undefined): Promise<void> => {
      if (!prepared.has(root)) {
        prepared.set(root, (async () => {
          const env = await this.deps.testing?.prepare(root, label).catch(() => undefined);
          for (const n of env?.notes ?? []) this.deps.trace(`[jobs-devagent] testing agent: ${label ? `${label}: ` : ''}${n}`);
          if (env) stops.push(env.stop);
        })());
      }
      return prepared.get(root)!;
    };
    const unknown = (repo: string | undefined): string => `'${repo}' is not a repository of this run`;
    // what the probes write (a build output, a rendered folder) is put back afterwards, as after the checks: the commit takes only the change
    const before = new Map<string, string[]>();
    for (const tg of targets) if (tg.git) before.set(tg.root, await tg.git.statusPaths().catch(() => [] as string[]));
    const runner = checks.runner;
    let out: Awaited<ReturnType<typeof runTestingAgent>>;
    try {
      out = await runTestingAgent(
        {
          ask: agent.ask,
          instructions: agent.instructions,
          policy: (c, repo) => {
            const tg = at(repo);
            return tg ? probeRefusal(c, envOf(tg.root)) : unknown(repo);
          },
          servePolicy: (c, repo) => {
            const tg = at(repo);
            return tg ? serveRefusal(c, envOf(tg.root)) : unknown(repo);
          },
          run: async (c, repo) => {
            const tg = at(repo);
            if (!tg) return { code: 127, output: unknown(repo), timedOut: false };
            await ready(tg.root, tg.label);
            this.deps.trace(`[jobs-devagent] testing agent: runs \`${c}\`${multi ? ` in ${tg.label ?? this.primaryName()}` : ''}`);
            const r = await runner.run(c, tg.root, timeoutMs);
            return { code: r.code, output: r.output, timedOut: r.timedOut };
          },
          ...(runner.serve
            ? {
                serve: async (script: string, port: number, repo?: string) => {
                  const tg = at(repo);
                  if (!tg) return { ready: false, detail: unknown(repo), stop: () => undefined };
                  await ready(tg.root, tg.label);
                  this.deps.trace(`[jobs-devagent] testing agent: serves \`${script}\` on port ${port}${multi ? ` in ${tg.label ?? this.primaryName()}` : ''}`);
                  return runner.serve!(script, tg.root, port, Math.min(timeoutMs, 3 * 60_000));
                },
              }
            : {}),
          ...(agent.consult ? { consult: (q: string) => agent.consult!(q, st.plan) } : {}),
          teardowns: teardownsFor,
        },
        { key, title: st.ticket.title, description: st.ticket.description, criteria: [...criteria], summary: w.summary, files: w.files.map((f) => (f.repo ? `${f.repo}: ${f.path}` : f.path)), diff, ...(research ? { research } : {}), ...(testPlan ? { testPlan } : {}), ran, proven, tooling, strategies, ...(multi ? { repos: [...repoOf.keys()] } : {}) },
      );
    } finally {
      for (const stop of stops) await Promise.resolve(stop()).catch(() => undefined);
      for (const tg of targets) if (tg.git && prepared.has(tg.root)) await this.undoCheckEdits(ctx, tg.git, tg.root, before.get(tg.root) ?? [], [], tg.label, 'testing').catch(() => undefined);
    }
    if ('error' in out) {
      this.deps.trace(`[jobs-devagent] testing agent: ${out.error}`);
      emitPhase(ctx.runId, 'tests', { id: 'agent', label: 'Testing agent: prove the criteria', status: 'failed', detail: `${out.error}; the criteria it would have tested stay for the checklist` });
      return;
    }
    ctx.agentTested = { diffKey, outcome: out };
    if (out.consulted) this.deps.trace(`[jobs-devagent] testing agent: asked the Planner "${out.consulted.question.slice(0, 200)}"`);
    for (const r of out.refused) this.deps.trace(`[jobs-devagent] testing agent: \`${r.command}\` was refused: ${r.why}`);
    for (const a of out.attempts) this.deps.trace(`[jobs-devagent] testing agent: attempt ${a.round}: ${a.approaches.join('; ').slice(0, 400)}${a.commands.length ? ` (ran ${a.commands.length})` : ''}${a.served ? `; served ${a.served}` : ''}`);
    const fresh = out.verdicts.filter((v) => !proven.some((p) => p.toUpperCase() === v.acc.toUpperCase()));
    for (const v of fresh) emitPhase(ctx.runId, 'tests', { id: `agent:${v.acc}`, label: v.acc, status: v.status === 'not-proven' ? 'failed' : 'done', detail: `${v.status === 'proven' ? 'proven' : v.status === 'not-proven' ? 'NOT proven' : 'cannot be tested here'}: ${v.how.replace(/\s+/g, ' ').slice(0, 300)}` });
    const n = (s: TestingOutcome['verdicts'][number]['status']): number => fresh.filter((v) => v.status === s).length;
    emitPhase(ctx.runId, 'tests', { id: 'agent', label: 'Testing agent: prove the criteria', status: n('not-proven') ? 'failed' : 'done', detail: `${n('proven')} proven, ${n('not-proven')} not, ${n('cannot')} cannot be tested here${out.ran.length ? `; ran ${out.ran.length} command(s)` : ''}${out.attempts.length > 1 ? ` in ${out.attempts.length} attempts` : ''}${out.model ? ` · ${out.model}` : ''}` });
  }

  /**
   * The files the change touched that the approved plan does not name (tests, specs and documents aside: the plan's test plan covers them).
   * Undefined: there is no structured plan to compare with, so the scope cannot be told (a re-plan stays the safe answer).
   */
  private beyondPlan(st: RunState, w: Applied): string[] | undefined {
    const plan = st.planStructured ?? st.memo?.planStructured;
    if (!plan) return undefined;
    const named = new Set<string>();
    for (const sub of resolvedSubPlans(plan)) for (const it of sub.items) for (const f of it.files) named.add(f.path.replace(/^\.\//, ''));
    const aside = (p: string): boolean => /(^|\/)(__tests__|tests?|spec|cypress|e2e)\/|\.(test|spec|cy|e2e)\.[a-z]+$|\.(md|mdx)$|(^|\/)docs?\//i.test(p);
    return w.files.map((f) => f.path.replace(/^\.\//, '')).filter((p) => !named.has(p) && !aside(p));
  }

  /** The existing files the approved plan targets (`repo: path` in a multi-repo run), at most 12. */
  private planTargets(st: RunState): string[] {
    const plan = st.planStructured ?? st.memo?.planStructured;
    if (!plan) return [];
    const multi = this.deps.repos?.map.multi === true;
    const out = new Set<string>();
    for (const sub of resolvedSubPlans(plan)) for (const it of sub.items) for (const f of it.files) {
      if (f.new) continue;
      const repo = f.repo ?? sub.repo;
      out.add(multi && repo && repo !== this.primaryName() ? `${repo}: ${f.path}` : f.path);
    }
    return [...out].slice(0, 12);
  }

  private async rememberReview(st: RunState, r: { open?: string; accepted?: boolean }, loop: SelfLoopState): Promise<void> {
    if (!this.deps.memory || loop.prevDiff === undefined) return;
    const basis = reviewBasis(st.plan ?? '', ticketHash(st.ticket));
    const review = { basis, key: reviewKey(basis, loop.prevDiff), at: Date.now(), ...(r.open ? { open: r.open } : {}), ...(r.open && r.accepted ? { accepted: true } : {}), history: loop.history.slice(-5), prevDiff: loop.prevDiff.slice(0, 200_000) };
    const memo: RunMemo = { ...(st.memo ?? { ticket: ticketHash(st.ticket), research: st.ticketResearch ?? st.research }), review };
    st.memo = memo;
    await this.deps.memory.write(st.key, memo).catch(() => undefined);
  }

  /**
   * The change this run is about to
   * review was reviewed in an earlier run, against the same plan and ticket: its outcome stands. A changed diff on the same basis gets the earlier rounds' history.
   */
  private async reviewedEarlier(ctx: RunCtx, st: RunState, t: Parameters<PipelineSession['changeDiffOf']>[0], loop: SelfLoopState): Promise<{ open?: string; accepted?: boolean } | undefined> {
    const earlier = st.memo?.review;
    if (!earlier || loop.history.length > 0) return undefined;
    const basis = reviewBasis(st.plan ?? '', ticketHash(st.ticket));
    if (earlier.basis !== basis) return undefined;
    const diff = await this.changeDiffOf(t, ctx.committedHeld === true).catch(() => undefined);
    if (diff === undefined) return undefined;
    if (earlier.key === reviewKey(basis, diff)) return earlier.open ? { open: earlier.open, ...(earlier.accepted ? { accepted: true } : {}) } : {};
    loop.history.push(...(earlier.history ?? []));
    if (earlier.prevDiff !== undefined) loop.prevDiff = earlier.prevDiff;
    this.deps.trace(`[jobs-devagent] self-review: the change differs from the one reviewed earlier; that review's ${earlier.history?.length ?? 0} round(s) are kept, so only what changed can block`);
    return undefined;
  }

  /**
   */
  private async selfReviewStep(
    ctx: RunCtx,
    st: RunState,
    t: { single: boolean; targets: { git: PipelineGitPort; branch: string; label?: string; own: string[] }[] },
    w: Applied,
    round: number,
    next: string,
    rebuttal: { answer: string; cited: Citation[]; previous: SelfReviewFinding[] } | undefined,
    loop: SelfLoopState,
    capLeft = Number.POSITIVE_INFINITY,
  ): Promise<{ summary: string; task?: string; blocking?: SelfReviewFinding[]; sources?: { path: string; content: string }[]; stop?: string; /** Blocking findings the loop could not settle, for the person. */ open?: string }> {
    const id = `review:${round}`;
    const label = round === 1 ? 'Review the change' : `Review the change again (round ${round})`;
    emitPhase(ctx.runId, 'self-review', { id, label, status: 'running' });
    const couldNot = (reason: string, failure: { code?: string } = {}): { summary: string; stop?: string } => {
      if (isCreditStop(failure)) {
        // B5a (stop c): the per-run credit cap refused the review. The change is not reviewed, so the run stops here: Needs you.
        const stop = `Self-Review stopped (Needs you): the per-run credit cap refused the review call (${reason.replace(/\s+/g, ' ').trim().slice(0, 200)}). The change is not reviewed; the edits stay in the run's worktree.`;
        this.deps.trace(`[jobs-devagent] self-review: ${stop}`);
        emitPhase(ctx.runId, 'self-review', { id, label, status: 'failed', detail: stop });
        return { summary: stop, stop };
      }
      const note = `Self-Review could not run (${reason.replace(/\s+/g, ' ').trim().slice(0, 300)}).`;
      this.deps.trace(`[jobs-devagent] self-review: ${note} Going on to ${next} without it`);
      // A host with no reviewer at all is how it is set up (said on the next question), not a round that failed; a review that failed is open
      // "not run" is said, here, on the Validation text, on the push question and in the pull request (NO_REVIEWER_NOTE below), never silently done
      emitPhase(ctx.runId, 'self-review', { id, label, status: failure.code === 'no-reviewer' ? 'done' : 'failed', detail: failure.code === 'no-reviewer' ? NO_REVIEWER_NOTE : note });
      return { summary: `${note} J.O.B.S did not check this change itself: review it with that in mind.` };
    };
    const reviewer = this.deps.selfReview;
    if (!reviewer) return couldNot('no reviewer model is wired in this host', { code: 'no-reviewer' });
    let criteria: string[] = [];
    let sources: { path: string; content: string }[] = [];
    let r: SelfReviewResult;
    let diff = '';
    try {
      criteria = await this.acceptanceFor(st.key, st.ticket);
      const files = (await this.changeFilesOf(t, w)).map((f) => (f.repo ? `${f.repo}: ${f.path}` : f.path));
      diff = await this.changeDiffOf(t, ctx.committedHeld === true);
      // B5a: the ONE review input builder (review/input.ts), the same one the PR engine uses: the diff, the changed files whole, callers and callees
      // through the call graph, the tests, the criteria and the plan. `rebuild(true)` is the widened re-call's input.
      const roots: ReviewRoot[] = [{ reader: new CheckoutReader([ctx.root]) }, ...[...ctx.others].map(([label, o]) => ({ label, reader: new CheckoutReader([o.root]) }))];
      // No context cap (the default): Self-Review reads every changed file whole
      const uncapped = this.deps.checks?.maxContextChars?.() === 0;
      // The files the plan targets go in whole even when this change did not touch them (the fix already on the branch)
      const planFiles = this.planTargets(st);
      const req = { key: st.key, title: st.ticket.title, description: st.ticket.description, diff, files, roots, criteria, ...(st.plan ? { plan: st.plan } : {}), ...(st.references?.length ? { references: st.references } : {}), ...(planFiles.length ? { planFiles } : {}), ...(uncapped ? { uncapped: true } : {}) };
      const built = await buildReviewInput(req);
      sources = built.sources;
      const locate = async (file: string, line?: number): Promise<boolean> => {
        const at = /^(.+?): (.+)$/.exec(file);
        const root = (at ? roots.find((x) => x.label === at[1]) : undefined) ?? roots[0]!;
        const v = await root.reader.view(at ? at[2]! : file, 400_000);
        return v.ok && (line === undefined || line <= v.content.split(/\r?\n/).length);
      };
      r = await reviewer.review({ key: st.key, title: st.ticket.title, description: st.ticket.description, plan: st.plan ?? '', criteria, diff, files, ...(built.sources.length ? { sources: built.sources } : {}), ...(built.notShown.length ? { notShown: built.notShown } : {}), built, rebuild: (widen, named) => buildReviewInput({ ...req, widen, ...(named?.length ? { planFiles: [...planFiles, ...named] } : {}) }), locate, ...(rebuttal ? { answered: rebuttalText(rebuttal.answer, rebuttal.cited) } : {}) });
    } catch (err) {
      r = { ok: false, reason: message(err) };
    }
    if (!r.ok) return couldNot(r.reason, r);
    if (rebuttal) {
      // The reviewer's agreement is not enough: a finding is dropped only when a citation the code verified covers its file.
      const kept = keepUnlessCovered(r.findings, rebuttal.previous, rebuttal.cited);
      if (kept.kept.length) {
        this.deps.trace(`[jobs-devagent] self-review: the reviewer no longer reported ${kept.kept.length} finding(s), but no verified citation covers their file, so they stay: ${kept.kept.map((f) => f.file ?? 'no file').join(', ')}`);
        r = { ...r, verdict: 'fix', findings: [...kept.findings.filter((f) => f.severity === 'blocking'), ...kept.findings.filter((f) => f.severity === 'minor')].slice(0, 20) };
      }
      if (kept.dropped.length) this.deps.trace(`[jobs-devagent] self-review: ${kept.dropped.length} finding(s) dropped on verified evidence (${rebuttal.cited.map((c) => `${c.path}:${c.start}-${c.end}`).join(', ')}) and the reviewer's agreement`);
    }
    const by = `${r.model ? ` by ${r.model}` : ''}${r.note ? ` (${r.note})` : ''}`;
    this.deps.trace(`[jobs-devagent] self-review: round ${round}${by}: ${r.verdict}, ${r.findings.length} finding(s)`);
    // A verdict on a criterion here is never used; the
    // criteria are proven at Checks, with what the tests ran
    const judged: typeof r.criteria = [];
    const blocking = r.findings.filter((f) => f.severity === 'blocking');
    const minor = r.findings.filter((f) => f.severity === 'minor');
    const unmet = judged.filter((c) => !c.met);
    const critLine =
      judged.length > 0
        ? `Criteria: ${judged.length - unmet.length} of ${judged.length} met${unmet.length ? `; not met: ${unmet.map((c) => `${c.n}${criteria[c.n - 1] ? ` (${criteria[c.n - 1]!.slice(0, 100)})` : ''}${c.note ? `: ${c.note}` : ''}`).join('; ')}` : ''}.`
        : '';
    const head = `Self-Review (round ${round}${by})`;
    const list = (fs: readonly SelfReviewFinding[]): string => fs.map((f) => `- ${findingLine(f)}`).join('\n');
    // B5a (M3, M4): the loop runs until there is no blocking finding. A finding the writer DISPUTED (it answered with evidence and the reviewer still holds it) goes
    // down the dispute chain first (RLCD, the Planner, the person); every other repeat is no progress. Minor findings never stop the loop.
    let blockingNow = blocking;
    const mustFix: SelfReviewFinding[] = [];
    let kept = r.findings;
    let ruled = '';
    if (rebuttal) {
      const disputed = blocking.filter((f) => rebuttal.previous.some((p) => sameFinding(f, p)));
      const chain = this.deps.disputes ?? createDisputeChain();
      for (const f of disputed) {
        const out = await chain({ key: st.key, finding: f, answer: rebuttal.answer, cited: rebuttal.cited.map((c) => `${c.path}:${c.start}-${c.end}`), criteria, ...(st.plan ? { plan: st.plan } : {}) });
        if (out.decision !== 'person') this.deps.trace(`[jobs-devagent] dispute: ${out.by} ruled for the ${out.decision}${out.reason ? ` (${out.reason})` : ''}: ${findingLine(f)}`);
        if (out.decision === 'writer') {
          blockingNow = blockingNow.filter((x) => x !== f);
          kept = kept.filter((x) => x !== f);
          ruled += `\nDispute: ${out.by} ruled for the writer on ${f.file ?? 'a finding'}${f.line ? `:${f.line}` : ''}${out.reason ? ` (${out.reason})` : ''}; the finding is dropped.`;
        } else if (out.decision === 'reviewer') {
          mustFix.push(f);
          ruled += `\nDispute: ${out.by} ruled for the reviewer on ${f.file ?? 'a finding'}${f.line ? `:${f.line}` : ''}${out.reason ? ` (${out.reason})` : ''}; it goes back to Development.`;
        } else {
          // B6: the person breaks the tie on the needs-you card (Fix now / Follow-up story / Disregard / Other); the pick teaches RLCD.
          const dCase: DisputeCase = { key: st.key, finding: f, answer: rebuttal.answer, cited: rebuttal.cited.map((c) => `${c.path}:${c.start}-${c.end}`), criteria, rounds: round, reach: new Set(sources.map((s) => s.path).filter((p) => p !== f.file)).size, ...(st.plan ? { plan: st.plan } : {}) };
          let replaced: unknown;
          const person: PersonOutcome = await settleWithPerson(dCase, {
            ask: (dispute) =>
              this.askStep(ctx, st.key, 'dispute', {
                title: `J.O.B.S: a disputed review finding for ${st.key}`,
                detail: `${dispute.finding}

The writer's answer: ${rebuttal.answer.replace(/\s+/g, ' ').trim().slice(0, 300)}

Suggested: ${VERDICT_LABEL[dispute.proposed]} (${dispute.reason}).`,
                label: `Use the suggestion (${VERDICT_LABEL[dispute.proposed]})`,
                action: 'dispute',
                repos: [],
                dispute,
              }).catch((e: unknown) => {
                if (e instanceof RunReplaced) replaced = e; // the run was replaced, not answered: it ends quietly
                throw e;
              }),
            label: async (l) => void (await this.deps.disputePerson?.label?.(l)),
            confirmStory: async (draft) => (await this.deps.ui.confirm(`J.O.B.S: create a follow-up story for ${st.key}?`, draft.consentText, 'Create the story', { action: 'dispute', subject: st.key })) === true,
            ...(this.deps.disputePerson?.createStory ? { createStory: this.deps.disputePerson.createStory } : {}),
            activity: (line) => this.deps.trace(`[jobs-devagent] dispute: ${line}`),
            trace: this.deps.trace,
          });
          if (replaced) throw replaced;
          if (person.kind === 'fix_now') {
            mustFix.push(f);
            ruled += `
Dispute: you chose Fix now on ${f.file ?? 'a finding'}${f.line ? `:${f.line}` : ''}; it goes back to Development.`;
          } else if (person.kind === 'other') {
            mustFix.push(f);
            kept = kept.map((x) => (x === f ? { ...f, fix: `${f.fix}
You said: ${person.text}` } : x));
            ruled += `
Dispute: you answered Other on ${f.file ?? 'a finding'}${f.line ? `:${f.line}` : ''}; your words go back to Development.`;
          } else if (person.kind === 'disregard' || person.kind === 'follow_up') {
            blockingNow = blockingNow.filter((x) => x !== f);
            kept = kept.filter((x) => x !== f);
            ruled += `
Dispute: you chose ${person.kind === 'disregard' ? 'Disregard' : 'Follow-up story'} on ${f.file ?? 'a finding'}${f.line ? `:${f.line}` : ''}; the finding is dropped${person.kind === 'follow_up' ? ` (${person.note})` : ''}.`;
          } else {
            const stop = `Self-Review stopped (Needs you): the writer disputes a finding and the reviewer holds it; RLCD and the Planner could not decide (${out.tried.join(', ')}), and your tie-break did not come (${person.why}): ${findingLine(f)}. The writer's answer: ${rebuttal.answer.replace(/\s+/g, ' ').trim().slice(0, 300)}`;
            this.deps.trace(`[jobs-devagent] self-review: ${stop}`);
            emitPhase(ctx.runId, 'self-review', { id, label, status: 'failed', detail: 'a disputed finding: Needs you' });
            return { summary: stop, stop, blocking, sources };
          }
        }
      }
    }
    // A later round blocks only on what changed since the round before
    const late = lateFindings(blockingNow.filter((f) => !mustFix.includes(f)), loop.prevDiff, diff, loop.history);
    if (late.length) {
      const demoted = new Map(late.map((f) => [f, { ...f, severity: 'minor' as const, problem: `${f.problem} (raised late: this code did not change since the earlier review)` }]));
      blockingNow = blockingNow.filter((f) => !demoted.has(f));
      kept = kept.map((f) => demoted.get(f) ?? f);
      this.deps.trace(`[jobs-devagent] self-review: ${late.length} blocking finding(s) about code that did not change since the earlier review no longer block (listed as minor): ${late.map((f) => f.file).join(', ')}`);
    }
    r = { ...r, findings: kept, verdict: blockingNow.length || mustFix.length ? 'fix' : 'pass' };
    const minorNow = kept.filter((f) => f.severity === 'minor');
    const removed = loop.prevDiff !== undefined ? removedByFix(loop.prevDiff, diff) : [];
    const cap = Math.max(1, Math.min(this.reviewCap(), capLeft));
    let decision = decideLoop({ cap, round, blocking: blockingNow.filter((f) => !mustFix.includes(f)), state: loop, removed });
    if (decision.action === 'pass' && mustFix.length > 0) decision = round >= cap ? { action: 'stop', kind: 'cap', reason: `${mustFix.length} blocking finding(s) are still open after the backstop of ${cap} review round(s)` } : { action: 'fix' };
    loop.history.push(blockingNow);
    loop.prevDiff = diff;
    const stillBlocking = blockingNow;
    if (decision.action === 'fix') {
      const task = selfReviewTask(r.findings);
      emitPhase(ctx.runId, 'self-review', { id, label, status: 'sent-back', round, detail: `${stillBlocking.length} blocking finding(s): back to Development${r.model ? ` · ${r.model}` : ''}`, fix: task });
      // The findings themselves, so the question that follows a writer that changed nothing still lists them.
      return { summary: [`${head}: ${stillBlocking.length} blocking finding(s) sent back to Development.${ruled}`, list(stillBlocking)].join('\n'), task, blocking: stillBlocking, sources };
    }
    if (decision.action === 'stop') {
      // The loop that cannot settle does not stop the run.
      // What is still open goes on to the person, who judges it with the change in front of them (Validation, or the Commit & Push question).
      const open = `Self-Review left ${stillBlocking.length} finding(s) open after round ${round} (${decision.reason}); you judge them before the run goes on to ${next}.`;
      this.deps.trace(`[jobs-devagent] self-review: ${open}`);
      emitPhase(ctx.runId, 'self-review', { id, label, status: 'done', detail: `${stillBlocking.length} finding(s) left for you (${decision.kind})${r.model ? ` · ${r.model}` : ''}` });
      return { summary: [`${head}: ${open}${ruled}`, critLine, 'Open (for you to judge):', list(stillBlocking), ...(minorNow.length ? ['Minor (not fixed):', list(minorNow)] : [])].filter(Boolean).join('\n'), open: list(stillBlocking), sources };
    }
    // The minor findings are listed on the phase and named in the PR
    ctx.minorFindings = minorNow.map((f) => findingLine(f));
    emitPhase(ctx.runId, 'self-review', { id, label, status: 'done', detail: `passed${minorNow.length ? `, ${minorNow.length} minor finding(s)` : ''}${r.model ? ` · ${r.model}` : ''}${minorNow.length ? `\nNot fixed, worth a look:\n${list(minorNow)}` : ''}` });
    return {
      summary: [`${head}: passed.${r.summary ? ` ${r.summary}` : ''}${ruled}`, critLine, minorNow.length ? `Minor findings (not fixed):\n${list(minorNow)}` : 'No findings.'].filter(Boolean).join('\n'),
    };
  }

  /** Development to the pull request. Nothing is committed before the Commit & Push question; every fix round edits the worktree. */
  private async workflow(ctx: RunCtx, st: RunState, first: WriteExtra): Promise<PipelineLocalResult> {
    const { key, ticket, research } = st;
    const publish = this.deps.publish;
    let extra: WriteExtra = first;
    let written: Applied | undefined;
    let verification: { commands: string[]; verdicts: Verdict[]; unverified?: string; askPush?: boolean } | undefined;
    let docsSummary: string | undefined;
    /** The checkouts whose documents were written, re-indexed once they are committed. */
    let docsRoots: string[] = [];
    let phase: Phase = 'development';
    /** Where Self-Review sends a change it passed: Checks, or the step whose writer round it read (a commit hook's fix goes back to Checks too). */
    let returnTo: Phase = 'checks';
    /** The question whose send-back is in Development now (a writer that changes nothing goes straight back to it). */
    let askedAt: Phase | undefined;
    /** B8d D2: the ONE loop. `unreviewed`: a writer's change nobody reviewed yet (set by every writer round that changed something, cleared by Self-Review); `testsLoop`: the Tests step's rounds and decisions, kept across those reviews. */
    let unreviewed = false;
    /** The tests were written (or kept) in this run: a later Tests step runs the suites again. */
    let testsWritten = false;
    let testsReruns = 0;
    let testsLoop: TestsLoop | undefined;
    let flowAt: Phase = phase;
    const flowGuard = (): void => {
      if (phase !== flowAt && !FLOW_EDGES.some((e) => e.from === flowAt && e.to === phase)) throw new Error(`J.O.B.S flow: ${flowAt} -> ${phase} is not a step of the one loop (Development <-> Self-Review)`);
      if (unreviewed && AFTER_REVIEW.includes(phase)) throw new Error(`J.O.B.S flow: ${phase} was reached with a change Self-Review has not read`);
      flowAt = phase;
    };
    /** A writer round (Tests, Checks, a commit hook) applied a change: it goes to Self-Review as a fresh change, then back to the step that asked for it. */
    const reenterReview = (back: Phase): void => {
      unreviewed = true;
      reviewAccepted = [];
      selfRounds = 0;
      // The diff the last review read is kept, so this review blocks only on what the writer round changed
      selfLoop = { ...newLoop(), ...(selfLoop.prevDiff !== undefined ? { prevDiff: selfLoop.prevDiff } : {}) };
      rebutted = false;
      selfFixing = false;
      returnTo = back;
      phase = 'self-review';
    };
    if (ctx.task) extra = { ...extra, task: ctx.task };
    if (ctx.from) {
      const held = await this.heldChange(ctx, ctx.adopted ? `The change made outside the pipeline (${ctx.adopted}).` : 'The worktrees already hold the change (you went back to this step).', { committed: true });
      if (held) {
        // The held change's summary is what the commit and the pull request say: the change itself (from the approved plan), never the rewind note
        written = { ...held.applied, summary: heldSummary(st) };
        // What Checks proved (its commands and the criteria verdicts) is not kept across runs, so a run resumed past Checks runs Checks again: the pull request
        // and the result never say "no test command was run" or "0 of 0 criteria met" for a change that was checked
        // Validation now follows Checks, so a run resumed at Validation runs Checks first too (its proof is what Validation shows)
        phase = ctx.from === 'docs' || ctx.from === 'validation' ? 'checks' : ctx.from;
        if (ctx.from === 'docs') this.deps.trace('[jobs-devagent] rewind: Checks runs again first, so the pull request carries what it proves (its commands and the criteria), then Documentation');
        if (ctx.task && ctx.from !== 'development') {
          returnTo = 'checks';
          phase = 'development';
          this.deps.trace(`[jobs-devagent] rewind: your words for ${ctx.from} are written into the kept change first; Self-Review reads it, then the run goes on from ${returnTo}`);
        }
        if (held.committed) ctx.committedHeld = true;
        // A run resumed at Tests keeps the tests the change already holds (none are written on top)
        if (phase === 'tests') ctx.heldAtStart = true;
        this.deps.trace(`[jobs-devagent] rewind: back to ${ctx.from}; the change in the worktree is kept (${held.applied.files.length} file(s)${held.committed ? ', committed on the branch' : ''}), Development is not run again`);
        if (ctx.adopted) emitPhase(ctx.runId, 'development', { id: 'adopted', label: 'Adopt the change made outside the pipeline', status: 'done', detail: ctx.adopted });
      } else this.deps.trace(`[jobs-devagent] rewind: back to development: nothing to resume at ${ctx.from}, the worktree holds no change, so Development writes it first`);
    } else if (ctx.worktree && !ctx.task && !ctx.replan && !extra.task) {
      // A new run whose worktree already holds the ticket's
      // change keeps it. Self-Review reads it, then Validation asks; sending it back there is how it is developed again.
      //the branch's own commits are the change too, kept and resumed from
      const held = await this.heldChange(ctx, heldSummary(st), { committed: true });
      // Tests alone are kept,
      // and Development still writes the change
      const testsOnly = held !== undefined && held.applied.files.length > 0 && held.applied.files.every((f) => isTestPath(f.path) || isE2ePath(f.path));
      if (testsOnly) this.deps.trace(`[jobs-devagent] resume: the worktree holds only tests (${held!.applied.files.map((f) => f.path).slice(0, 4).join(', ')}); they are kept and Development writes the change`);
      if (held && !testsOnly) {
        written = held.applied;
        // its tests run first (the ones it holds are kept), then Self-Review reads the change and its tests
        phase = 'tests';
        unreviewed = true;
        ctx.heldAtStart = true;
        if (held.committed) {
          ctx.committedHeld = true;
          this.deps.trace(`[jobs-devagent] resume: the branch already holds the change in its own commit(s) (${held.applied.files.length} file(s)); it is kept and pushed by Commit & Push, Development is not run again`);
        }
        this.deps.trace(`[jobs-devagent] resume: the worktree already holds ${held.applied.files.length} changed file(s): the change is kept and Development is not run again; Tests, Self-Review, Checks, then Validation (send it back there to develop it again)`);
        emitPhase(ctx.runId, 'development', { id: 'kept', label: 'Keep the change already in the worktree', status: 'done', detail: `${held.applied.files.length} file(s): ${held.applied.files.slice(0, 6).map((f) => f.path).join(', ')}${held.applied.files.length > 6 ? ' ...' : ''}` });
      }
    }
    /** The E2E setup of each repository of the run (e2e.ts), read once.only the repositories the change touches, once there is a change. */
    const e2eRead = new Map<string, Promise<E2eSetup[]>>();
    const e2eOf = async (change?: Applied): Promise<{ repo: string; setups: E2eSetup[] }[]> => {
      const touched = change?.files.length ? new Set(change.files.map((f) => f.repo ?? this.primaryName())) : undefined;
      const all = this.e2eRoots(ctx).filter((r, i) => !touched || touched.has(r.repo) || (i === 0 && change!.files.some((f) => f.repo === undefined)));
      return Promise.all(all.map(async (r) => ({ repo: r.repo, setups: await (e2eRead.get(r.root) ?? (e2eRead.set(r.root, detectE2e(r.root, this.deps.e2eFs)), e2eRead.get(r.root)!)) })));
    };
    const e2eText = async (change?: Applied): Promise<string> => (await e2eOf(change)).map((r) => e2eLine(r.repo, r.setups)).join('; ');
    let revisions = 0;
    let fixes = 0;
    let noChangeAsks = 0;
    let hookFixes = 0;
    /** Self-Review: the reviews of the current change (reset when Development is entered for anything but a review's findings), whether the
     * Development round running now fixes a review's findings, and the last review's summary for the Validation question. */
    let selfRounds = 0;
    /** Self-Review rounds of this run, and how many were used before the current entry (the run's budget, `entryCap`). */
    let reviewsThisRun = 0;
    let entryBefore = 0;
    /** B5a: the loop's memory: the blocking findings of every earlier review of this change and the diff it was reviewed at. */
    let selfLoop: SelfLoopState = newLoop();
    let selfFixing = false;
    let selfNote: string | undefined;
    /**words the writer did not apply. Validation says so first and is never answered on its own while they stand. */
    let wordsLost: string | undefined;
    /** B8c M2: refused actions waiting to go back to Development with the next Self-Review (the writer's re-entry always follows a review), and how many times that happened. */
    let actionNote: string | undefined;
    let actionReturns = 0;
    /** The writer's answer to Self-Review's findings when it changed nothing, with the citations the code verified, for the one rebuttal review. */
    let rebuttal: { answer: string; cited: Citation[]; previous: SelfReviewFinding[] } | undefined;
    /** The last review's blocking findings and the whole files it was given (what a rebuttal can cite). */
    let lastReview: { blocking: SelfReviewFinding[]; sources: { path: string; content: string }[] } | undefined;
    /** One rebuttal round per change: set when the writer's answer was reviewed, cleared with the rounds. */
    let rebutted = false;
    /** A Commit & Push answer that stands through a hook-fix round (the person is not asked again for the same change). */
    let approved: GateAnswer | undefined;
    /** The verification state the answer above was given for; it stands only while the state is not weaker. */
    let approvedFor: VerificationState | undefined;
    /** The test-weakening findings the answer above was given for (S5): a different list asks again. */
    let approvedWeak = '';
    const committedHere = new Map<string, RepoOutcome>();
    const planAndResearch = (): { research?: string } => (research ? { research } : {});
    /** The open findings the person accepted, for the step the run goes on to (Validation shows them; past Validation they are "not verified" lines). */
    /** Self-Review findings the person accepted open, for Validation and the pull request (not verified: the push is the person's call). */
    let reviewAccepted: string[] = [];
    const noteAccepted = (open: string, earlierRun = false): void => {
      const head = `Self-Review${earlierRun ? ' (an earlier run, same change)' : ''}: finding(s) left open, accepted by you as they are:`;
      selfNote = [selfNote, head, selfNote?.includes(open) ? '(listed above)' : open].filter(Boolean).join('\n');
      reviewAccepted = [`Self-Review finding(s) accepted open by you: ${open.replace(/\n/g, ' ').slice(0, 600)}`];
    };
    /**
     *findings Self-Review leaves open are asked HERE, before the run moves on, whatever the autonomy (`review-open` is always asked). Accept: the
     * step goes green as done by the person, the findings noted for the next step. Send back: the person's words go to the writer. Anything else stops
     * the run (fails closed: no answer is no acceptance). Returns the run's end, or undefined with `phase` (and `extra`) set for the loop.
     */
    const settleOpen = async (w: Applied, open: string, why: string, earlierRun = false): Promise<PipelineLocalResult | undefined> => {
      const t = this.commitTargets(ctx, st, await this.withRunRepos(ctx, w));
      if ('stop' in t) return t.stop;
      const files = await this.changeFilesOf(t, w);
      const count = open.split('\n').filter((l) => l.startsWith('- ')).length || 1;
      const next = returnTo === 'checks' ? 'the checks' : returnTo;
      const kept = { kind: 'uncommitted' as const, files: w.files.map((f) => f.path) };
      let a: GateAnswer | undefined;
      try {
        a = await this.askStep(ctx, key, 'self-review', {
          title: `J.O.B.S: Self-Review left ${count} finding${count === 1 ? '' : 's'} open on ${key}`,
          detail: `${why}\n\n## Open findings\n\n${open}\n\n## Your call\n\n- **Accept them as they are**: Self-Review counts as done by you and the run goes on to ${next}; the findings stay noted there and in the pull request.\n- **Send back with instructions**: your words go to the writer (Development, then Self-Review again).\n- **Stop**: the run ends here; the edits stay in the run's worktree, uncommitted.`,
          label: 'Accept them as they are',
          action: 'review-open',
          repos: this.gateReposOf(files),
        });
      } catch (err) {
        if (err instanceof RunReplaced) throw err;
        a = undefined;
      }
      if (a?.action === 'approve' || a?.action === 'approve-subset') {
        this.deps.trace(`[jobs-devagent] self-review: ${count} open finding(s) accepted as they are (your answer); going on to ${returnTo}`);
        emitPhase(ctx.runId, 'self-review', { id: `review:accepted:${reviewsThisRun}`, label: 'Open findings accepted by you', status: 'done', detail: `${count} finding${count === 1 ? '' : 's'} noted for ${next}` });
        noteAccepted(open, earlierRun);
        await this.rememberReview(st, { open, accepted: true }, selfLoop);
        unreviewed = false;
        phase = returnTo;
        return undefined;
      }
      if (a?.action === 'revise') {
        if (revisions++ >= MAX_REVISE_ROUNDS) return { ...kept, reason: `The change was sent back ${MAX_REVISE_ROUNDS} times, so J.O.B.S stopped. The edits stay in the run's worktree, uncommitted.` };
        this.deps.trace('[jobs-devagent] self-review: the open findings were sent back to Development with your words');
        const task = `${a.instructions}\n\nSelf-Review's open findings, for reference:\n${open}`;
        extra = { task, ...(await this.retryFilesFor(ctx, w, task)), ...planAndResearch() };
        selfFixing = false;
        phase = 'development';
        return undefined;
      }
      const byYou = a?.action === 'decline' && a.byPerson === true;
      this.deps.trace(`[jobs-devagent] self-review: ${byYou ? 'you stopped the run at its open findings' : 'the open-findings question was closed without your answer'}; the run stops here (Needs you)`);
      return { ...kept, reason: byYou ? "You stopped the run at Self-Review's open findings. The edits stay in the run's worktree, uncommitted." : `Stopped at Self-Review: ${count} finding(s) are open and the question was closed without your answer (no window, no answer, the kill switch or a host with no question UI). The edits stay in the run's worktree, uncommitted; run it again to answer.` };
    };
    /** The pull request question was sent back (or asked again): `undefined` means the work goes back to Development, then the checks, the docs and a new commit on the same branch. */
    let republish: { verified: VerifiedResult; approval: PushApproval } | undefined;
    const publishOrSendBack = async (verified: VerifiedResult, approval: PushApproval): Promise<PipelineLocalResult | undefined> => {
      ctx.reachedPublish = true;
      const out = await this.publishStep(ctx, verified, publish!, key, approval);
      if (!('revise' in out)) return out;
      if (revisions++ >= MAX_REVISE_ROUNDS) return { ...verified, notDelivered: `the work was sent back ${MAX_REVISE_ROUNDS} times, so J.O.B.S stopped asking. Nothing more was pushed.` };
      this.deps.trace('[jobs-devagent] pipeline sent back for a revision');
      extra = { task: out.revise, ...(await this.retryFilesFor(ctx, written!, out.revise)), ...planAndResearch() };
      returnTo = 'checks';
      approved = undefined;
      approvedFor = undefined;
      hookFixes = 0;
      ctx.reachedPublish = false;
      republish = { verified, approval };
      phase = 'development';
      return undefined;
    };

    /** The open-steps question asked so far in this run (each one's confirmations get their own phase id). */
    let greenAsks = 0;
    /**
     */
    const greenBehind = async (): Promise<PipelineLocalResult | undefined> => {
      const at = phase === 'ship' ? 'commit-push' : phase;
      const open = openBehind(ctx.runId, at, STEP_DEFS.map((d) => d.id));
      if (!open.length) return undefined;
      const labelOf = (id: string): string => STEP_DEFS.find((d) => d.id === id)?.label ?? id;
      const stepName = labelOf(at);
      const lines = open.map((o) => `- **${labelOf(o.step)}**: ${o.open.map((x) => `${x.label}${x.detail ? ` (${x.detail.replace(/\s+/g, ' ').trim().slice(0, 400)})` : ''}`).join('; ')}`).join('\n');
      const names = open.map((o) => labelOf(o.step)).join(', ');
      const filesNow = (written?.files ?? []).map((f) => f.path);
      this.deps.trace(`[jobs-devagent] steps: ${names} still open before ${stepName}; asking you`);
      greenAsks++;
      let a: GateAnswer | undefined;
      try {
        const t = written ? this.commitTargets(ctx, st, await this.withRunRepos(ctx, written)) : undefined;
        const repos = t && !('stop' in t) ? this.gateReposOf(await this.changeFilesOf(t, written!)) : [];
        a = await this.askStep(ctx, key, 'steps-open', {
          title: `J.O.B.S: ${open.length === 1 ? `${names} is` : `${open.length} steps are`} still open before ${stepName} on ${key}`,
          detail: `The run does not go on to ${stepName} while a step behind it is not green.\n\n## Still open\n\n${lines}\n\n## Your call\n\n- **Confirm them done**: ${names} count${open.length === 1 ? 's' : ''} as done by you, as ${open.length === 1 ? 'it is' : 'they are'}; the run goes on to ${stepName}.\n- **Send back with instructions**: your words go to the writer (Development, then Self-Review again).\n- **Stop**: the run ends here; the edits stay in the run's worktree, uncommitted.`,
          label: 'Confirm them done',
          action: 'steps-open',
          repos,
        });
      } catch (err) {
        if (err instanceof RunReplaced) throw err;
        a = undefined;
      }
      if (a?.action === 'approve' || a?.action === 'approve-subset') {
        this.deps.trace(`[jobs-devagent] steps: ${names} confirmed done by you; going on to ${stepName}`);
        for (const o of open) emitPhase(ctx.runId, o.step as RunStep['id'], { id: `confirmed:${greenAsks}`, label: 'Confirmed done by you', status: 'done', detail: `as it was: ${o.open.map((x) => x.label).join('; ')}`.slice(0, 300) });
        return undefined;
      }
      if (a?.action === 'revise') {
        if (revisions++ >= MAX_REVISE_ROUNDS) return { kind: 'uncommitted', reason: `The change was sent back ${MAX_REVISE_ROUNDS} times, so J.O.B.S stopped. The edits stay in the run's worktree, uncommitted.`, files: filesNow };
        this.deps.trace(`[jobs-devagent] steps: sent back to Development with your words (${names} open)`);
        const task = `${a.instructions}\n\nStill open before ${stepName}:\n${lines}`;
        extra = { task, ...(written ? await this.retryFilesFor(ctx, written, task) : {}), ...planAndResearch() };
        selfFixing = false;
        returnTo = 'checks';
        askedAt = phase;
        phase = 'development';
        return undefined;
      }
      const byYou = a?.action === 'decline' && a.byPerson === true;
      return { kind: 'uncommitted', reason: byYou ? `You stopped the run before ${stepName} (${names} still open). The edits stay in the run's worktree, uncommitted.` : `Stopped before ${stepName}: ${names} ${open.length === 1 ? 'is' : 'are'} still open and the question was closed without your answer. The edits stay in the run's worktree, uncommitted; run it again to answer.`, files: filesNow };
    };

    for (;;) {
      const enteredFrom = flowAt;
      try {
        flowGuard();
      } catch (err) {
        // B8d D4 (Opus ruling 4 after D2): a gap in the flow ends the run as a clean Needs-you stop with a breakage report, never as an unhandled exception.
        const why = err instanceof Error ? err.message : String(err);
        this.deps.trace(`[jobs-devagent] ${why}`);
        let incidentReport: string | undefined;
        try {
          incidentReport = (await this.deps.sidecar.request<{ incidentReport?: string | null }>('devagent/stepFailed', { storagePath: this.deps.storagePath, step: 'flow' })).incidentReport ?? undefined;
        } catch {
          // best effort
        }
        return { kind: 'uncommitted', reason: `${why}. The run stopped here (Needs you); nothing was pushed, and the work stays in the run's worktree.${incidentReport ? ` A breakage report was written to ${incidentReport}.` : ''}`, files: (written?.files ?? []).map((f) => f.path), ...(incidentReport ? { incidentReport } : {}) };
      }
      if (phase !== enteredFrom && AFTER_REVIEW.includes(phase)) {
        const end = await greenBehind();
        if (end) return end;
        if ((phase as Phase) === 'development') continue;
      }
      if (phase === 'development') {
        this.stepStart('development', ctx.runId);
        emitPhase(ctx.runId, 'development', { id: 'write', label: 'Write the change', status: 'running' });
        extra = await this.withReferences(ctx, st, extra, written);
        const res = await this.writeStep('development', ctx, st, extra);
        if (st.conductStop) {
          // B8d: a sub-plan failed or was stopped: the person decides (Needs you). The finished sub-plans' edits stay in their worktrees.
          const reason = st.conductStop;
          delete st.conductStop;
          emitPhase(ctx.runId, 'development', { id: 'write', label: 'Write the change', status: 'failed', detail: 'a sub-plan did not finish: Needs you' });
          this.deps.trace(`[jobs-devagent] conductor: ${reason}`);
          return { kind: 'uncommitted', reason, files: res.kind === 'applied' ? res.files.map((f) => f.path) : (written?.files ?? []).map((f) => f.path) };
        }
        if (res.kind === 'applied') {
          emitPhase(ctx.runId, 'development', { id: 'write', label: 'Write the change', status: 'done', detail: filesLine(res.files) });
          // B8c M5: the formatter's line, and M2: what became of the Developer's actions, in Development's milestone.
          if (res.formatted && res.formatted.status !== 'nothing') emitPhase(ctx.runId, 'development', { id: 'format', label: 'Format the changed files', status: res.formatted.status === 'refused' ? 'failed' : 'done', detail: res.formatted.note.slice(0, 300) });
          if (res.actions?.length) {
            const n = (s: string): number => res.actions!.filter((a) => a.status === s).length;
            emitPhase(ctx.runId, 'development', { id: 'actions', label: "Run the plan's actions", status: res.actionNote ? 'failed' : 'done', detail: `${n('ran')} ran${n('refused') ? `, ${n('refused')} refused` : ''}${n('declined') ? `, ${n('declined')} declined by you` : ''}${n('failed') ? `, ${n('failed')} failed` : ''}` });
          }
          // A refused, failed or declined action goes back to Development WITH its reason, and that return passes Self-Review again (the one loop): it joins the review's own task below.
          if (res.actionNote) actionNote = res.actionNote;
          written = this.mergeWritten(written, res);
          unreviewed = true;
          askedAt = undefined;
          // findings accepted open were about the change before this one: the review of the new change says what stands
          reviewAccepted = [];
          republish = undefined;
          // Every change Development writes is self-reviewed before it goes on (a review's own fix round counts towards its cap).
          if (!selfFixing) {
            selfRounds = 0;
            selfLoop = newLoop();
            rebutted = false;
          }
          selfFixing = false;
          // Its tests run first (written once per run, run again after), then Self-Review reads the change and its tests
          phase = 'tests';
          continue;
        }
        // A resume whose worktree already holds the change is not a failed write (below: the phase says the change was kept).
        const resumable = !written && (res.kind === 'nothing' || res.kind === 'refused' || res.kind === 'error');
        // The run holds the change and
        // the writer had nothing to add: that is no failure. What it did not fix for Self-Review is Self-Review's own question.
        if (!resumable && written && res.kind === 'nothing') emitPhase(ctx.runId, 'development', { id: 'write', label: 'Write the change', status: 'done', detail: `${filesLine(written.files)}. ${selfFixing ? `No further change: the writer answered the review's findings instead (${writerSaid(res.message).slice(0, 300)})` : `The new plan needed no further change: ${writerSaid(res.message).slice(0, 400)}`}` });
        else if (!resumable) emitPhase(ctx.runId, 'development', { id: 'write', label: 'Write the change', status: 'failed', detail: res.kind });
        if (written && selfFixing) {
          // The writer made no change for Self-Review's findings: they stay listed on the next question.
          selfFixing = false;
          // The writer disputes the findings ("already imported at line 15"). 2.5.0 (S3): the answer counts only with evidence the code checks: it must
          // cite a file and lines that exist in a file Review was given whole. Then the reviewer reads those lines (pulled by code) once; a finding
          // is dropped only if the reviewer agrees AND a verified citation covers its file. Anything else stays listed for the person.
          let notEvidence = '';
          if (res.kind === 'nothing' && !rebutted && lastReview?.blocking.length) {
            const ev = verifyRebuttal(res.message, lastReview.sources);
            if (ev.cited.length > 0) {
              this.deps.trace(`[jobs-devagent] self-review: the writer made no change and answered the findings with ${ev.cited.length} verified citation(s); reviewing once more with that evidence`);
              rebuttal = { answer: res.message, cited: ev.cited, previous: lastReview.blocking };
              rebutted = true;
              phase = 'self-review';
              continue;
            }
            notEvidence = `The writer's answer cited no file and lines that were in what Review was given${ev.rejected.length ? ` (${ev.rejected.join('; ')})` : ''}, so the findings stand. `;
            this.deps.trace(`[jobs-devagent] self-review: ${notEvidence.trim()}`);
          }
          // B5a (stop a): the same blocking findings stand and the writer changed nothing with no evidence the code could verify: no progress.
          // The run goes on and the
          // findings stay open for the person, who judges them with the change in front of them, as the review loop's other stops do.
          const said = res.kind === 'refused' ? res.reason : res.kind === 'declined' ? res.summary : res.message;
          const open = (lastReview?.blocking ?? []).map((f) => `- ${findingLine(f)}`).join('\n');
          const note = `Self-Review left ${lastReview?.blocking.length ?? 0} finding(s) open: the writer made no change for them (${res.kind}) and gave no evidence the code could verify. ${notEvidence}${said ? `Its answer: ${String(said).replace(/\s+/g, ' ').slice(0, 300)}.` : ''}`;
          this.deps.trace(`[jobs-devagent] self-review: ${note.split('\n')[0]}; asking you before ${returnTo}`);
          const end = await settleOpen(written, open || '- (the findings of the last review)', note);
          if (end) return end;
          continue;
        }
        if (written) {
          // A revise or a fix round that changed nothing: say so, and ask the same question again.
          const said = res.kind === 'refused' ? res.reason : res.kind === 'declined' ? res.summary : res.message;
          this.deps.ui.warn(`J.O.B.S: the writer made no change${extra.task ? ` for "${extra.task.slice(0, 80)}"` : ''}. ${said} The question is asked again.`);
          this.deps.trace(`[jobs-devagent] the writer made no change ${extra.task ? 'for your words' : 'for the new plan: the change already covers it'}: ${said}`);
          if (askedAt === 'validation') selfNote = `${selfNote ? `${selfNote}\n` : ''}The writer made no change for your words: ${said}`;
          if (extra.task && !selfFixing) wordsLost = `${extra.task.replace(/\s+/g, ' ').slice(0, 400)}\nThe writer: ${String(said ?? res.kind).replace(/\s+/g, ' ').slice(0, 300)}`;
          // the
          // change the run holds was never reviewed, so Self-Review reads it first, then the question comes back
          if (unreviewed) {
            this.deps.trace('[jobs-devagent] the change the run holds has not been reviewed yet: its tests run, then Self-Review reads it');
            selfRounds = 0;
            phase = 'tests';
            continue;
          }
          // Nothing changed, so nothing is tested again: the question that sent it back is asked again
          phase = republish ? 'ship' : askedAt ?? returnTo;
          askedAt = undefined;
          continue;
        }
        if (res.kind === 'nothing' || res.kind === 'refused' || res.kind === 'error') {
          const by = res.kind === 'nothing' ? '' : ` (the writer ${res.kind === 'refused' ? `was refused: ${res.reason}` : `failed: ${res.message}`})`;
          //the branch's own commits are the change too, as for a new run (ABC-2056), so the run goes on from Tests
          const held = await this.heldChange(ctx, (several) => `The worktree${several ? 's' : ''} already hold${several ? '' : 's'} the change (a resume${by ? ', after the writer did not apply it' : ''}).`, { committed: res.kind === 'nothing' });
          if (held) {
            if (held.committed) ctx.committedHeld = true;
            const { pendingPaths, otherPaths, primary } = held;
            const total = held.applied.files.length;
            if (extra.task) {
              const said = res.kind === 'refused' ? res.reason : res.message;
              wordsLost = `${extra.task.replace(/\s+/g, ' ').slice(0, 400)}\nThe writer: ${String(said ?? res.kind).replace(/\s+/g, ' ').slice(0, 300)}`;
              this.deps.trace(`[jobs-devagent] your words were NOT applied (the writer ${res.kind === 'nothing' ? 'made no change' : res.kind === 'refused' ? 'was refused' : 'failed'}); the change already in the worktree is kept and Validation asks you, it is not passed on its own`);
            }
            this.deps.trace(`[jobs-devagent] resume: ${otherPaths.length ? "the run's worktrees already hold" : 'the worktree already holds'} ${total} changed file(s)${by}; going on from them${otherPaths.some((o) => o.paths.length) ? ` (${[...(pendingPaths.length ? [`${primary}: ${pendingPaths.length}`] : []), ...otherPaths.filter((o) => o.paths.length).map((o) => `${o.repo}: ${o.paths.length}`)].join(', ')})` : ''}`);
            written = held.applied;
            unreviewed = true;
            emitPhase(ctx.runId, 'development', { id: 'write', label: 'Write the change', status: 'done', detail: `kept: ${total} file(s) already in the worktree${by}` });
            selfRounds = 0;
            selfLoop = newLoop();
            selfFixing = false;
            phase = 'tests';
            continue;
          }
          emitPhase(ctx.runId, 'development', { id: 'write', label: 'Write the change', status: 'failed', detail: res.kind });
        }
        if (res.kind === 'nothing') {
          const pendingPaths = await ctx.git.statusPaths().catch(() => [] as string[]);
          // J8: a resume after the commit finds nothing to write. Say what the branch already holds, from git.
          if (pendingPaths.length === 0) {
            const filesChanged = await ctx.git.filesChanged().catch(() => [] as string[]);
            if (filesChanged.length > 0) return { kind: 'already_committed', branch: st.branch, filesChanged, result: res };
          }
        }
        return { kind: 'not_applied', result: res };
      }

      const w = written!;

      // B8b M4: a Direct run escalates on a deterministic trigger (a second repo, files or lines over the threshold, a cross-repo link): the REST is re-planned with the state so far.
      if (st.lane === 'direct' && this.deps.lane && phase === 'tests') {
        const th = await Promise.resolve(this.deps.lane.thresholds()).catch(() => deriveThresholds([]));
        if (!st.laneRecorded) {
          st.laneRecorded = true;
          await Promise.resolve(this.deps.lane.record?.({ files: w.files.length, lines: w.files.reduce((n, f) => n + f.added + f.removed, 0) })).catch(() => undefined);
        }
        const trigger = detectTrigger({ repos: w.files.map((f) => f.repo ?? this.primaryName()), files: w.files.length, lines: w.files.reduce((n, f) => n + f.added + f.removed, 0), links: crossRepoLinks(`${st.ticket.title}
${st.ticket.description ?? ''}`, this.primaryName()) }, th);
        const outside = trigger && (trigger.kind === 'files' || trigger.kind === 'lines') ? this.beyondPlan(st, w) : undefined;
        if (trigger && outside && outside.length === 0) {
          st.lane = 'planned';
          const why = `Lane: Planned in size, was Direct (${trigger.text}); not re-planned: every file the change touched is one the approved plan names, so its scope did not change`;
          this.deps.trace(`[jobs-devagent] ${why}`);
          this.deps.tray?.(why.replace(/^Lane: /, 'Lane: '));
        } else if (trigger) {
          st.lane = 'planned';
          if (outside?.length) this.deps.trace(`[jobs-devagent] Lane: the change went beyond the approved plan: ${outside.slice(0, 8).join(', ')}${outside.length > 8 ? ` and ${outside.length - 8} more` : ''}`);
          const esc = escalation(trigger, w.files.map((f) => (f.repo ? `${f.repo}: ${f.path}` : f.path)), outside);
          this.deps.trace(`[jobs-devagent] ${esc.activity}`);
          this.deps.tray?.(esc.tray);
          ctx.replan = { instructions: esc.instructions, ...(st.plan ? { previous: st.plan } : {}) };
          const again = await this.planStep(ctx, st, extra);
          delete ctx.replan;
          if ('stop' in again) return again.stop;
          // B8d: the re-plan was approved: the writer runs again FOR THE NEW PLAN (Development), and its change is reviewed (Self-Review), as every writer re-entry is.
          this.deps.trace('[jobs-devagent] Lane: the writer runs again for the new plan');
          extra = { ...planAndResearch() };
          selfFixing = false;
          phase = 'development';
          continue;
        }
      }

      if (phase === 'self-review') {
        this.stepStart('self-review', ctx.runId);
        // A run that resumed from a kept change never ran the writer: its references are found here, for Self-Review and the checker
        if (st.references === undefined) {
          st.references = [];
          await this.withReferences(ctx, st, { ...planAndResearch() }, w);
        }
        const t = this.commitTargets(ctx, st, await this.withRunRepos(ctx, w));
        if ('stop' in t) return t.stop;
        if (selfRounds === 0 && !rebuttal) {
          const earlier = await this.reviewedEarlier(ctx, st, t, selfLoop);
          if (earlier) {
            const what = earlier.open ? `left finding(s) open for you` : 'passed';
            this.deps.trace(`[jobs-devagent] self-review: this exact change was reviewed earlier against the same plan and ticket (it ${what}); it is not reviewed again`);
            emitPhase(ctx.runId, 'self-review', { id: 'review:earlier', label: 'Review the change', status: 'done', detail: `reviewed earlier: ${earlier.open ? (earlier.accepted ? 'finding(s) open, accepted by you' : 'finding(s) open for you') : 'passed'}` });
            if (earlier.open && !earlier.accepted) {
              const end = await settleOpen(w, earlier.open, 'An earlier run reviewed this exact change against the same plan and ticket and left these findings open; nobody has judged them yet.', true);
              if (end) return end;
              continue;
            }
            if (earlier.open) noteAccepted(earlier.open, true);
            else selfNote = 'Self-Review (an earlier run, same change): passed.';
            unreviewed = false;
            phase = returnTo;
            continue;
          }
        }
        if (selfRounds === 0) entryBefore = reviewsThisRun;
        selfRounds++;
        reviewsThisRun++;
        const out = await this.selfReviewStep(ctx, st, t, w, selfRounds, 'the checks', rebuttal, selfLoop, entryCap(this.reviewCap(), entryBefore));
        rebuttal = undefined;
        if (out.stop) return { kind: 'uncommitted', reason: out.stop, files: w.files.map((f) => f.path) };
        lastReview = out.blocking ? { blocking: out.blocking, sources: out.sources ?? [] } : undefined;
        selfNote = out.summary;
        if (actionNote) {
          if (++actionReturns > MAX_ACTION_RETURNS) return { kind: 'uncommitted', reason: `The Developer's actions were refused ${MAX_ACTION_RETURNS} times, so J.O.B.S stopped (Needs you). The edits stay in the run's worktree, uncommitted.\n${actionNote}`, files: w.files.map((f) => f.path) };
          out.task = [out.task, actionNote].filter(Boolean).join('\n\n');
          actionNote = undefined;
        }
        if (out.task) {
          this.deps.trace('[jobs-devagent] self-review sent the change back to Development');
          extra = { task: out.task, ...(await this.retryFilesFor(ctx, w, out.task)), ...planAndResearch() };
          selfFixing = true;
          phase = 'development';
          continue;
        }
        if (out.open) {
          const end = await settleOpen(w, out.open, `Self-Review ran ${selfRounds} round(s) on this change and could not settle these findings.\n\n${out.summary}`);
          if (end) return end;
          continue;
        }
        await this.rememberReview(st, {}, selfLoop);
        unreviewed = false;
        phase = returnTo;
        continue;
      }

      if (phase === 'validation') {
        // The criteria checklist is the end of the Checks step, not a step of its own
        if (!this.deps.checks) this.stepStart('checks', ctx.runId);
        const t = this.commitTargets(ctx, st, await this.withRunRepos(ctx, w));
        if ('stop' in t) return t.stop;
        const files = await this.changeFilesOf(t, w);
        this.deps.record?.gateFiles(files);
        const lost = wordsLost ? `\n\nYOUR WORDS WERE NOT APPLIED. The change below is the one from before them.\nYou asked: ${wordsLost}\nSend it back with more detail, or validate it as it is.` : '';
        const reviewed = `${lost}${selfNote ? `\n\n${selfNote}` : ''}`;
        selfNote = undefined;
        // The change itself is in the question (the card and the chat show it)
        const diff = (await this.changeDiffOf(t, ctx.committedHeld === true).catch(() => '')).trim();
        const shownDiff = diff.length > MAX_DIFF_SHOWN ? `${diff.slice(0, MAX_DIFF_SHOWN).replace(/\n[^\n]*$/, '')}\n... (${diff.length - MAX_DIFF_SHOWN} more characters: the whole change is in the run's worktree)` : diff;
        const diffPart = shownDiff ? `\n\n## The change\n\n\`\`\`diff\n${shownDiff.replace(/\`\`\`/g, "'''")}\n\`\`\`` : '';
        //Validation comes after Checks, as
        // the criteria checklist, each ticked when the tests (or a recorded proof) proved it
        const acceptance = await this.acceptanceFor(st.key, st.ticket).catch(() => [] as string[]);
        const proofs = this.proofsNow(ctx, key, acceptance);
        const verdictOf = (n: number): Verdict | undefined => verification?.verdicts.find((v) => v.acc.toUpperCase() === `ACC-${n + 1}`) ?? verification?.verdicts[n];
        const checklist: ChecklistItem[] = acceptance.map((text, n) => ({ id: `ACC-${n + 1}`, label: `ACC-${n + 1}: ${text.replace(/^ACC-\d+:\s*/, '')}`, checked: verdictOf(n)?.met === true || proofs.has(n) }));
        const e2e = [...new Set([...(ctx.testsDone?.values() ?? [])].flatMap((d) => d.e2ePassed ?? []).concat([...(ctx.checksE2e?.values() ?? [])].flat()))];
        const proven = checklist.filter((c) => c.checked).length;
        // What the run proved and what was verified outside it
        const outside = checklist.filter((c, n) => c.checked && (proofs.has(n) || verdictOf(n)?.proof !== undefined)).length;
        const provenLine = outside ? `${proven - outside} of ${checklist.length} proven by the tests, ${outside} verified outside the run` : `${proven} of ${checklist.length} proven by the tests`;
        const proofLines = checklist.map((c, n) => {
          const v = verdictOf(n);
          const pr = proofs.get(n);
          const how = pr ? `verified outside the run: ${proofNote(pr).slice(0, 300)}` : v ? `${v.met ? 'proven' : 'NOT proven'}: ${v.reason.replace(/\s+/g, ' ').slice(0, 400)}` : 'not checked by the run';
          return `- ${c.checked ? '✓' : '☐'} **${c.id}** ${c.label.replace(/^ACC-\d+:\s*/, '')}\n  ${how}`;
        });
        const ran = `\n\nTests: unit tests; ${await e2eText(w)}.${verification?.commands.length ? ` What ran on this change: ${verification.commands.map((x) => `\`${x}\``).join(', ')}${e2e.length ? ` (end-to-end: ${e2e.map((x) => `\`${x}\``).join(', ')})` : ''}.` : ''}`;
        const noE2e = e2e.length === 0;
        const runRepos: (string | undefined)[] = t.single ? [undefined] : [...new Set(files.map((f) => f.repo))];
        const lv = await this.deps.testing?.level(runRepos).catch(() => undefined);
        // The Testing agent's word on each criterion, and the steps a person follows where it could not test
        const tested = ctx.agentTested?.outcome;
        const agentOf = (id: string) => tested?.verdicts.find((v) => v.acc.toUpperCase() === id.toUpperCase());
        const unproven = checklist.filter((c) => !c.checked);
        const effort = tested && (tested.effort || unproven.length) && noE2e ? `\n\n_Testing took more effort than usual: no end-to-end suite J.O.B.S could run proves these criteria${tested.ran.length ? ', so the Testing agent improvised on this machine' : ''}. An E2E suite (saved in J.O.B.S Setup) would let J.O.B.S validate them in depth on its own.${lv?.cost ? ` ${lv.cost}` : ''}_` : '';
        // What was tried on each one, so the person starts from there
        const tried = unproven.flatMap((c) => {
          const v = agentOf(c.id);
          return v && v.status !== 'proven' && v.attempts ? [`- ${c.id}: ${v.how.replace(/\s+/g, ' ').slice(0, 400)}`] : [];
        });
        const manualLines = unproven.map((c) => {
          const v = agentOf(c.id);
          return `- **${c.id}**: ${v?.manual ?? (v ? v.how : 'check it in the running app')}`;
        });
        const manual = unproven.length
          ? `\n\n${MANUAL_HEADING}\nThe change: ${w.summary.replace(/\s+/g, ' ').slice(0, 300)}\nThe goal: ${st.ticket.title}\n${tried.length ? `What J.O.B.S tried before asking you:\n${tried.join('\n')}\n` : ''}${manualLines.join('\n')}${lv?.manual ? `\nHow the team checks it: ${lv.manual}` : ''}${lv?.confluence ? `\nThe testing page: ${lv.confluence}` : ''}\n"${TEST_MANUALLY}" opens a terminal on the run's worktree.`
          : '';
        const validationAt = Date.now();
        const brief = validationBrief({ ticket: st.ticket, summary: w.summary, files, diff, criteria: checklist.map((c, n) => ({ text: acceptance[n]!, met: c.checked, ...(verdictOf(n) ? { note: verdictOf(n)!.reason.slice(0, 200) } : {}) })) });
        //with the switch on, every criterion proven goes on by itself; an unproven one is weighed, and anything but a clear "continue" asks the person
        const autoOn = (this.deps.autonomy?.skips() ?? NONE_SKIPPED).validation === true;
        let weighed: { go: boolean; why: string } | undefined;
        if (autoOn && unproven.length && !wordsLost) {
          weighed = this.deps.testingAgent
            ? await weighUnverified(this.deps.testingAgent.ask, { key, title: st.ticket.title, unproven: unproven.map((c) => ({ acc: c.id, text: c.label.replace(/^ACC-\d+:\s*/, ''), why: agentOf(c.id)?.how ?? 'no test proved it' })), proven: checklist.filter((c) => c.checked).map((c) => c.id), ran: (ctx.proof?.suites ?? []).map((x) => ({ command: x.command, kind: x.kind, status: x.status })) })
            : { go: false, why: 'no agent is available to weigh it' };
          this.deps.trace(`[jobs-devagent] validation: automatic validation is on and ${unproven.map((c) => c.id).join(', ')} ${unproven.length === 1 ? 'is' : 'are'} not proven: the agent ${weighed.go ? 'judged the tests that ran suffice' : 'escalates to you'} (${weighed.why})`);
        }
        const guard = wordsLost ? 'your words were not applied to the change' : weighed && !weighed.go ? `the criteria the tests did not prove need a person: ${weighed.why}` : undefined;
        let a: GateAnswer;
        try {
          a = await this.askStep(ctx, key, 'validation', {
            title: `J.O.B.S: validate the acceptance criteria of ${key} (${provenLine})`,
            detail: `## The criteria\n\n${proofLines.join('\n') || '(no acceptance criteria were found)'}${ran}${effort}${manual}${weighed && !weighed.go ? `\n\n**Why you are asked:** automatic validation is on, and the agent weighing it escalated: ${weighed.why}` : ''}\n\n${brief}${reviewed}${diffPart}\n\nNothing is committed yet. Tick each criterion you checked; "${PROCEED_UNVERIFIED}" lets the unticked ones through on your account (the pull request names them and you). After you answer, J.O.B.S updates the docs, then asks once to commit and push.`,
            label: 'Validated',
            action: 'validate',
            repos: this.gateReposOf(files),
            ...(checklist.length ? { checklist } : {}),
            ...(guard ? { guard } : {}),
          });
        } finally {
          this.deps.record?.gateFiles(undefined);
        }
        this.noteAuto('validation', a);
        // A validation the person did by hand, with no agentic E2E behind it, is counted for the repo (the nudge to add one)
        if (noE2e && a.action === 'approve' && a.auto === undefined && checklist.length) await this.deps.testing?.handValidated(runRepos, key, Math.round((Date.now() - validationAt) / 60_000)).catch(() => undefined);
        wordsLost = undefined;
        if (a.action === 'decline') {
          this.deps.trace('[jobs-devagent] pipeline validation declined');
          return { kind: 'uncommitted', reason: "You stopped at Validation. The edits stay in the run's worktree, uncommitted.", files: files.map((f) => f.path) };
        }
        if (a.action === 'revise') {
          if (revisions++ >= MAX_REVISE_ROUNDS) return { kind: 'uncommitted', reason: `The code change was sent back ${MAX_REVISE_ROUNDS} times, so J.O.B.S stopped. The edits stay in the run's worktree, uncommitted.`, files: files.map((f) => f.path) };
          this.deps.trace('[jobs-devagent] pipeline sent back for a revision');
          extra = { task: a.instructions, ...(await this.retryFilesFor(ctx, w, a.instructions)), ...planAndResearch() };
          returnTo = 'checks';
          askedAt = 'validation';
          phase = 'development';
          continue;
        }
        // the criteria the person validated are recorded as theirs (the Criteria tab, the pull request); one left unticked is not verified
        // the card's ticks are the person's word on each criterion; the person's plain yes (a popup, the chat) validates them all; autonomy keeps what the tests proved
        const auto = a.action === 'approve' ? a.auto : undefined;
        const proceeded = a.action === 'approve' && a.accountable === true;
        const ticked = new Set(a.action === 'approve-subset' ? a.repos : auto === undefined && !proceeded ? checklist.map((c) => c.id) : checklist.filter((c) => c.checked).map((c) => c.id));
        const rows = acceptance.map((text) => ({ text: text.replace(/^ACC-\d+:\s*/, '') }));
        const byYou = auto === undefined && !proceeded;
        const left: string[] = [];
        const verdicts = [...(verification?.verdicts ?? [])];
        checklist.forEach((c, n) => {
          const at = verdicts.findIndex((v) => v.acc.toUpperCase() === c.id);
          if (ticked.has(c.id)) {
            if (!c.checked && byYou) {
              const proof: CriterionProof = { by: 'person', who: 'you (the Validation checklist)', kind: 'note', ref: '', what: `Validated by hand on the J.O.B.S Validation question of ${key}`, checked: 'confirmed by the person on the card', at: Date.now() };
              criteriaMarks()?.prove(key, rows, c.id, proof);
              const v: Verdict = { acc: c.id, met: true, reason: 'validated by you on the Validation checklist', proof };
              if (at >= 0) verdicts[at] = v;
              else verdicts.push(v);
            }
          } else left.push(`${c.id} was not validated${c.checked ? ' (you unticked it, though the tests proved it)' : ''}`);
          void n;
        });
        if (left.length) this.deps.trace(`[jobs-devagent] validation: ${left.join('; ')}: the change goes on marked not verified, and pushing stays your call`);
        // Who let each unverified criterion through is named
        // each Validation answers for the change as it stands: a later pass replaces an earlier one's record
        const notTicked = checklist.filter((c) => !ticked.has(c.id)).map((c) => c.id);
        ctx.accountable = undefined;
        if (notTicked.length) {
          const who = proceeded ? 'the developer chose "Proceed anyway, unverified"' : auto ? `automatic validation, switched on by the developer, let ${notTicked.length === 1 ? 'it' : 'them'} through${weighed ? ` (the agent weighed: ${weighed.why})` : ''}` : 'the developer left them unticked';
          ctx.accountable = [`${notTicked.join(', ')} not verified: ${who}. The developer is accountable for ${notTicked.length === 1 ? 'it' : 'them'}.`];
          this.deps.trace(`[jobs-devagent] validation: accountable: ${ctx.accountable[0]}`);
        }
        if (verification || left.length) verification = { commands: verification?.commands ?? [], verdicts, ...(verification?.unverified || left.length ? { unverified: [verification?.unverified, ...left].filter(Boolean).join('; ') } : {}), ...(verification?.askPush || left.length ? { askPush: true } : {}) };
        // What the change does beyond its criteria,
        // grounded in the files it touched, for the pull request and the proof
        if (this.deps.testingAgent && diff) {
          const changed = files.map((f) => (f.repo ? `${f.repo}: ${f.path}` : f.path));
          ctx.beyond = await findBeyond(this.deps.testingAgent.ask, { key, title: st.ticket.title, criteria: acceptance, diff, changed, ran: (ctx.proof?.suites ?? []).map((x) => x.command), ...((st.planStructured ?? st.memo?.planStructured)?.risks?.length ? { risks: (st.planStructured ?? st.memo?.planStructured)!.risks } : {}) }).catch(() => []);
          if (ctx.beyond.length) this.deps.trace(`[jobs-devagent] checks: beyond the criteria: ${ctx.beyond.map((b) => b.what).join('; ').slice(0, 600)}`);
        }
        emitPhase(ctx.runId, 'checks', { id: 'checklist', label: 'Validate the criteria', status: 'done', detail: `${ticked.size} of ${checklist.length} validated${byYou ? ' by you' : proceeded ? ' (you proceeded without the rest)' : ' (proven by the tests)'}${left.length ? `; not verified: ${left.map((x) => x.split(' ')[0]).join(', ')}` : ''}` });
        phase = 'docs';
        continue;
      }

      if (phase === 'tests') {
        this.stepStart('tests', ctx.runId);
        // /4: the tests are written once per run; a later entry (a Self-Review fix, a send-back) runs the suites again on the changed code, its
        // writer having changed the tests where the change needed it. Self-Review reads the change and its tests once this step settles.
        const rerun = testsWritten;
        ctx.testsDone = undefined;
        ctx.testsGaveUp = undefined;
        ctx.testsUnverified = undefined;
        ctx.testsProof = undefined;
        // a suite the person went on without stays declined (and marked not verified) while its repo's change is the same; a change reopens it (by fingerprint)
        const goneOn = new Map([...(testsLoop?.lines ?? [])].filter(([k]) => k.startsWith('gone-on:')));
        testsLoop = { ...newTestsLoop(), ...(testsLoop ? { declined: testsLoop.declined, lines: goneOn } : {}) };
        if (goneOn.size) ctx.testsUnverified = [...goneOn.values()];
        const setups = await e2eOf(w);
        const criteria = await this.acceptanceFor(key, ticket);
        const maps = await this.testMapsOf(ctx, st, w);
        // A change kept from the worktree that already has its tests
        // gets none written on top; its suites still run below.
        if (rerun) {
          emitPhase(ctx.runId, 'tests', { id: `rerun:${++testsReruns}`, label: 'Run the tests again on the changed code', status: 'done', detail: 'the tests were written earlier in this run; the suites run again below' });
        } else if (ctx.heldAtStart && w.files.some((f) => isTestPath(f.path))) {
          const tests = w.files.filter((f) => isTestPath(f.path)).map((f) => f.path);
          this.deps.trace(`[jobs-devagent] tests: the kept change already has its tests (${tests.slice(0, 4).join(', ')}${tests.length > 4 ? ' ...' : ''}); none are written on top`);
          emitPhase(ctx.runId, 'tests', { id: 'kept', label: 'Keep the tests already in the change', status: 'done', detail: filesLine(w.files.filter((f) => isTestPath(f.path))) });
        } else {
          // Unit tests always; E2E specs too where a repository has an E2E setup, and "no E2E setup in <repo>" where it has none.
          emitPhase(ctx.runId, 'tests', { id: 'e2e', label: 'Look for an E2E setup', status: 'done', detail: await e2eText(w) });
          const label = setups.some((r) => r.setups.length) ? 'Write the unit and E2E tests' : 'Write the unit tests';
          emitPhase(ctx.runId, 'tests', { id: 'write-tests', label, status: 'running' });
          const task = testsTask(criteria, setups, maps);
          const res = await this.writeStep('tests', ctx, st, { task, ...this.withExamples(await this.retryFilesFor(ctx, w, task), maps), ...planAndResearch() });
          if (st.conductStop) {
            // B8d D4 (Opus ruling 3 after D2): a failed sub-plan in the Tests step stops at Needs you, as in Development. It fails closed; the finished sub-plans keep their tests.
            const reason = st.conductStop;
            delete st.conductStop;
            emitPhase(ctx.runId, 'tests', { id: 'write-tests', label, status: 'failed', detail: 'a sub-plan did not finish: Needs you' });
            this.deps.trace(`[jobs-devagent] conductor: ${reason}`);
            return { kind: 'uncommitted', reason, files: res.kind === 'applied' ? res.files.map((f) => f.path) : (written?.files ?? []).map((f) => f.path) };
          }
          if (res.kind === 'applied') {
            written = this.mergeWritten(w, res);
            unreviewed = true;
            reviewAccepted = [];
            emitPhase(ctx.runId, 'tests', { id: 'write-tests', label, status: 'done', detail: filesLine(res.files) });
          } else {
            this.deps.trace(`[jobs-devagent] tests: no tests were written (${res.kind})`);
            emitPhase(ctx.runId, 'tests', { id: 'write-tests', label, status: 'done', detail: `no change (${res.kind})` });
          }
        }
        testsWritten = true;
        // a writer round of this step (a failing suite, a validator finding, the person's words) changed something: the suites run again here (bounded by the
        // step's own caps); Self-Review reads all of it next
        let stop: Awaited<ReturnType<PipelineSession['runAndValidateTests']>>;
        do {
          stop = await this.runAndValidateTests(ctx, st, key, criteria, maps, () => written ?? w, (next) => (written = this.mergeWritten(written ?? w, next)), planAndResearch, testsLoop);
          if (stop === 'review') unreviewed = true;
        } while (stop === 'review');
        if (stop) return stop;
        ctx.testsRan = true;
        // The Testing agent proves what the suites did not (a sandbox, safe probes), or says why it cannot
        await this.testWithAgent(ctx, st, key, criteria, written ?? w, planAndResearch().research).catch((err: unknown) => {
          this.deps.trace(`[jobs-devagent] testing agent: it could not run: ${err instanceof Error ? err.message : String(err)}`);
          emitPhase(ctx.runId, 'tests', { id: 'agent', label: 'Testing agent: prove the criteria', status: 'failed', detail: 'it could not run; the criteria it would have tested stay for the checklist' });
        });
        // Self-Review reads the change AND its tests (the reviewer may improve them too)
        phase = 'self-review';
        continue;
      }

      if (phase === 'checks') {
        const checks = this.deps.checks;
        if (!checks) {
          verification = undefined;
          phase = 'validation';
          continue;
        }
        this.stepStart('checks', ctx.runId);
        const t = this.commitTargets(ctx, st, await this.withRunRepos(ctx, w));
        if ('stop' in t) return t.stop;
        const pending = await this.pendingOf(st, t, w);
        const out = await this.postCommit(ctx, checks, key, ticket, pending);
        if (out.ok) {
          // What the Tests step could not prove is not verified either; the person chose to go on, so pushing stays theirs to answer.
          const noReviewer = this.deps.selfReview ? [] : [NO_REVIEWER_NOTE];
          const notProven = [out.unverified, ...(ctx.testsUnverified ?? []), ...reviewAccepted, ...noReviewer].filter(Boolean).join('; ');
          const askPush = out.unverified ? out.askPush === true || noReviewer.length > 0 : Boolean(ctx.testsUnverified?.length || reviewAccepted.length || noReviewer.length);
          verification = { commands: out.commands, verdicts: out.verdicts, ...(notProven ? { unverified: notProven } : {}), ...(askPush ? { askPush: true } : {}) };
          // The person validates the criteria now, with what proved each one
          phase = 'validation';
          continue;
        }
        const failed = (detail: string, report?: string, asked = fixes): PipelineLocalResult => ({
          kind: 'checks_failed',
          stage: out.stage,
          branch: pending.branch,
          sha: '',
          filesChanged: pending.filesChanged,
          detail,
          retries: asked,
          ...(testsLoop?.fixRounds ? { testRounds: testsLoop.fixRounds } : {}),
          ...(report ? { incidentReport: report } : {}),
          ...(pending.repos ? { repos: pending.repos } : {}),
        });
        // A test failure on the very
        // worktree state Tests gave up on is not the writer's again: the person is asked straight away.
        const repeat = out.stage === 'tests' && (await this.sameAsTestsGaveUp(ctx, checks, pending));
        if (!repeat && fixes >= MAX_FIX_RETRIES) return failed(out.detail, await this.checksReport(out.stage));
        let fix: DevAgentResult;
        if (repeat) {
          this.deps.trace(`[jobs-devagent] checks: the ${out.stage} check fails on the same change Tests already gave its writer rounds to; asking you instead of the writer`);
          fix = { kind: 'nothing', message: 'Tests already gave this failure to the writer on this same change' };
        } else {
          fixes++;
          this.deps.trace(`[jobs-devagent] pipeline ${out.stage} failed, writer retry ${fixes} of ${MAX_FIX_RETRIES}`);
          // A failing check is fixed in the change's own files: the files a check's output names outside the change are not the writer's.
          fix = await this.writeStep('development', ctx, st, { task: out.feedback, ...this.retryFilesOf(w), ...planAndResearch() });
        }
        // B8c M4: the writer answered "no further change" for a failing check. That is a question for the PERSON, not a retry spent: a yes runs the checks again, their words go
        // to the writer, anything else ends the run as before.
        if (fix.kind === 'nothing' && noChangeAsks < MAX_REVISE_ROUNDS) {
          noChangeAsks++;
          const a = await this.noFurtherChange(ctx, key, out.stage, repeat ? `Tests already gave this failure to the writer on this same change, so it was not sent again.\n${out.detail}` : out.detail, this.gateReposOf(await this.changeFilesOf(t, w)));
          if (a?.action === 'approve' || a?.action === 'approve-subset') {
            // B8d D4: "Go on, not verified": past the failing check, marked not verified, and pushing stays the person's call.
            this.deps.trace(`[jobs-devagent] checks: the writer had no further change for the failing ${out.stage} check; going on, not verified (your answer)`);
            verification = { commands: [], verdicts: [], unverified: `the ${out.stage} check still fails (you chose to go on)`, askPush: true };
            // The person's answer closes the step, marked not verified
            emitPhase(ctx.runId, 'checks', { id: `gone-on:${out.stage}:${noChangeAsks}`, label: 'Gone on, not verified (your call)', status: 'done', detail: `the ${out.stage} check still fails; the change is marked not verified and pushing stays your call` });
            phase = 'validation';
            continue;
          }
          if (a?.action === 'recheck') {
            // The same change, checked again: criteria verified externally meanwhile count as met
            this.deps.trace(`[jobs-devagent] checks: the ${out.stage} check runs again on the same change (your answer)`);
            phase = 'checks';
            continue;
          }
          if (a?.action === 'revise') fix = await this.writeStep('development', ctx, st, { task: a.instructions, ...this.retryFilesOf(w), ...planAndResearch() });
        }
        if (fix.kind !== 'applied') {
          const why = fix.kind === 'declined' ? 'you declined the edits' : fix.kind === 'nothing' ? 'the writer had no further change to make' : `the writer did not apply a fix (${fix.kind})`;
          return failed(`${out.detail}\n\nNo fix was applied: ${why}.`, await this.checksReport(out.stage), fixes);
        }
        written = this.mergeWritten(w, fix);
        reenterReview('checks'); // B8d D2: Self-Review reads the fix before the checks run again
        continue;
      }

      if (phase === 'docs') {
        if (!this.deps.docs) {
          phase = 'ship';
          continue;
        }
        this.stepStart('docs', ctx.runId);
        const t = this.commitTargets(ctx, st, await this.withRunRepos(ctx, w));
        if ('stop' in t) return t.stop;
        const pending = await this.pendingOf(st, t, w);
        const d = await this.docsStep(ctx, pending, key);
        if ('stop' in d) return { kind: 'uncommitted', reason: d.stop, files: pending.filesChanged, ...(d.incidentReport ? { incidentReport: d.incidentReport } : {}) };
        if ('revise' in d) {
          if (revisions++ >= MAX_REVISE_ROUNDS) return { kind: 'uncommitted', reason: `The work was sent back ${MAX_REVISE_ROUNDS} times, so J.O.B.S stopped. The edits stay in the run's worktree, uncommitted.`, files: pending.filesChanged };
          this.deps.trace('[jobs-devagent] pipeline sent back for a revision');
          extra = { task: d.revise, ...(await this.retryFilesFor(ctx, w, d.revise)), ...planAndResearch() };
          returnTo = 'checks';
          phase = 'development';
          continue;
        }
        docsSummary = d.docs;
        docsRoots = d.roots;
        phase = 'ship';
        continue;
      }

      // A pull request question that was sent back and the writer had nothing to change: the push is already out, so the SAME question is asked again.
      if (republish) {
        const again = republish;
        republish = undefined;
        const done = await publishOrSendBack(again.verified, again.approval);
        if (done) return done;
        continue;
      }

      // ---- 8. Commit & Push
      this.stepStart('commit-push', ctx.runId);
      const t = this.commitTargets(ctx, st, await this.withRunRepos(ctx, w));
      if ('stop' in t) return t.stop;
      // 3 and 3b for EVERY repo first: a repo that cannot be committed (a probable secret, a secret-named file) stops the run before anything is committed anywhere.
      const preps: CommitPrep[] = [];
      for (const target of t.targets) {
        if (target.label && committedHere.has(target.label) && (await target.git.statusPaths().catch(() => ['?'])).length === 0) continue; // committed before a hook fix elsewhere
        const p = await this.prepareCommit(target, key, ticket.title, st.settings, w, target.own, ctx.committedHeld === true, ticket.type);
        if ('stop' in p) return p.stop;
        preps.push(p.prep);
      }
      // Every check passed and only the checker could not read the whole change: the person is offered the push, with
      // why it is not verified. Their yes pushes it; an automatic yes (autonomy, a setting) does not.
      const offerPush = Boolean(verification?.unverified && verification.askPush);
      const unproven = !verification || (Boolean(verification.unverified) && !offerPush);
      // A change that deletes a test file, removes a test case or an assertion, loosens one, or adds a skip/only marker is listed on this question, which
      // carries a guard no mode answers: autonomy can never pass it. The person can (approve) or send it back (revise).
      const weak = testWeakenings(await this.changeDiffOf(t, ctx.committedHeld === true).catch(() => ''));
      // B8b M6: a workflow or a destructive migration in the change is asked with its own words and a guard (Enforce rules: autonomy never answers).
      const consent = pushConsent(st.planStructured ?? st.memo?.planStructured, (await this.changeFilesOf(t, w)).map((f) => f.path));
      if (consent?.refusal) {
        // B8d D4 (B8b ruling 5): a workflow change no plan covers is refused here, never asked. The way out is Back to Planning.
        this.deps.trace(`[jobs-devagent] commit & push: ${consent.rules.join(', ')}: refused (a workflow no plan covers)`);
        return { kind: 'uncommitted', reason: consent.refusal, files: preps.flatMap((p) => p.files) };
      }
      const weakSig = `${weak.map((x) => `${x.file}: ${x.what}`).join('|')}${consent ? `#${consent.rules.join(',')}` : ''}`;
      if (approved && weakSig !== approvedWeak) {
        approved = undefined;
        approvedFor = undefined;
      }
      let answer: GateAnswer;
      if (approved && approvedFor && weakerState(verificationState(verification), approvedFor)) {
        this.deps.trace('[jobs-devagent] commit & push: the earlier yes was given for a stronger verification than this one has now (more "not verified" or unmet criteria), so it is asked again');
        approved = undefined;
        approvedFor = undefined;
      }
      if (approved) answer = approved;
      else {
        const files = await this.changeFilesOf(t, w);
        this.deps.record?.gateFiles(files);
        try {
          answer = await this.askCommitPush(ctx, key, preps, t.single, { push: !unproven && Boolean(publish), ...(verification?.unverified ? { note: verification.unverified } : {}), changed: files, tests: await e2eText(w), ...(weak.length ? { weakened: weakeningLines(weak) } : {}), ...(consent ? { consent } : {}), ...(offerPush && publish ? { personal: 'not verified: pushing it is your call' } : {}) });
        } finally {
          this.deps.record?.gateFiles(undefined);
        }
        this.noteAuto('commitPush', answer);
      }
      if (weak.length > 0 && answer.action === 'approve' && answer.auto !== undefined) {
        this.deps.trace(`[jobs-devagent] commit & push: the change weakens tests and was answered automatically: refused (${weak.length})`);
        return { kind: 'uncommitted', reason: `Nothing was committed: the change weakens or removes tests, and only your own answer passes that (autonomy never does):\n${weakeningLines(weak)}\nAnswer the Commit and Push question yourself to keep it, or send it back to Development.`, files: preps.flatMap((p) => p.files) };
      }
      if (consent?.enforced && answer.action === 'approve' && answer.auto !== undefined) {
        this.deps.trace(`[jobs-devagent] commit & push: ${consent.rules.join(', ')} asks and was answered automatically: refused`);
        return { kind: 'uncommitted', reason: `Nothing was committed: this change needs your own answer (${consent.guard}), and autonomy never gives it.
${consent.text}
Answer the Commit and Push question yourself to go on, or send it back to Development.`, files: preps.flatMap((p) => p.files) };
      }
      if (answer.action === 'decline') {
        this.deps.trace('[jobs-devagent] pipeline commit declined');
        return { kind: 'uncommitted', reason: `You declined the commit${t.single ? preps[0]?.at ?? '' : ' in every repo'}. The edits stay in the run's worktree, uncommitted.`, files: preps.flatMap((p) => p.files) };
      }
      if (answer.action === 'revise') {
        if (revisions++ >= MAX_REVISE_ROUNDS) return { kind: 'uncommitted', reason: `The commit was sent back ${MAX_REVISE_ROUNDS} times, so J.O.B.S stopped. The edits stay in the run's worktree, uncommitted.`, files: preps.flatMap((p) => p.files) };
        this.deps.trace('[jobs-devagent] pipeline commit sent back for a revision');
        extra = { task: answer.instructions, ...(await this.retryFilesFor(ctx, w, answer.instructions)), ...planAndResearch() };
        returnTo = 'checks';
        phase = 'development';
        continue;
      }
      const chosen = answer.action === 'approve-subset' ? preps.filter((p) => answer.repos.includes(p.label ?? this.primaryName())) : preps;
      const left = preps.filter((p) => !chosen.includes(p));
      if (left.length > 0) {
        this.deps.trace(`[jobs-devagent] pipeline commit approved for ${chosen.map((p) => p.label).join(', ')} only; left uncommitted: ${left.map((p) => p.label).join(', ')}`);
        this.deps.ui.warn(`J.O.B.S: committed only ${chosen.map((p) => p.label).join(', ')}. The edits in ${left.map((p) => p.label).join(', ')} stay in the working tree, uncommitted.`);
      }
      // The commit, repo by repo (hooks run). A hook that rejects it sends the work back to Development, up to MAX_FIX_RETRIES times; the answer stands.
      // Repos committed before (a hook fix elsewhere, a revised pull request) keep their outcome unless they are committed again now.
      const outcomes: RepoOutcome[] = [...committedHere.values()].filter((o) => !chosen.some((p) => p.label === o.repo));
      let secrets: { count: number; labels: string[] } | undefined;
      let single: Extract<PipelineLocalResult, { kind: 'committed' }> | undefined;
      let hookFailed: Extract<PipelineLocalResult, { kind: 'commit_failed' }> | undefined;
      for (const p of chosen) {
        emitPhase(ctx.runId, 'commit-push', { id: `commit:${p.label ?? 'this repo'}`, label: 'Commit', ...(p.label ? { repo: p.label } : {}), status: 'running' });
        const r = await this.runCommit(p, w);
        if (r.kind === 'commit_failed') {
          emitPhase(ctx.runId, 'commit-push', { id: `commit:${p.label ?? 'this repo'}`, label: 'Commit', ...(p.label ? { repo: p.label } : {}), status: 'failed', detail: r.hook.split(/\r?\n/)[0] ?? '' });
          hookFailed = r;
          break;
        }
        if (r.kind !== 'committed') return t.single ? r : this.withEarlier(r, outcomes);
        emitPhase(ctx.runId, 'commit-push', { id: `commit:${p.label ?? 'this repo'}`, label: 'Commit', ...(p.label ? { repo: p.label } : {}), status: 'done', detail: r.sha });
        if (p.label) {
          const o: RepoOutcome = { repo: p.label, branch: r.branch, sha: r.sha, message: r.message, filesChanged: r.filesChanged };
          outcomes.push(o);
          committedHere.set(p.label, o);
        } else single = r;
        if (r.secrets) secrets = { count: (secrets?.count ?? 0) + r.secrets.count, labels: [...(secrets?.labels ?? []), ...r.secrets.labels] };
      }
      if (hookFailed) {
        const about = hookKind(hookFailed.hook);
        if (about !== 'code') {
          // The writer cannot change the branch's name or the commit message: no writer round, no re-run of every check. One stop that says what to change.
          const fix = about === 'branch' ? 'Change jobs.git.branchPattern to a name the hook accepts (or rename the branch), then resume: the change is kept.' : 'Change jobs.git.commitMessage to a shape the hook accepts, then resume: the change is kept.';
          this.deps.trace(`[jobs-devagent] pipeline commit rejected by a hook about the ${about === 'branch' ? "branch's name" : 'commit message'}; not sent to the writer (it cannot change that)`);
          const out = { ...hookFailed, hook: `The repository's hook refused the ${about === 'branch' ? "branch's name" : 'commit message'}, which the writer cannot change. ${fix}\n${hookFailed.hook}` };
          return t.single ? out : this.withEarlier(out, outcomes);
        }
        if (hookFixes >= MAX_FIX_RETRIES) return t.single ? hookFailed : this.withEarlier(hookFailed, outcomes);
        hookFixes++;
        this.deps.trace(`[jobs-devagent] pipeline commit rejected by a hook, back to Development (fix ${hookFixes} of ${MAX_FIX_RETRIES})`);
        const fix = await this.writeStep('development', ctx, st, { task: `The repository's commit hook rejected the commit. Fix the code so the hook passes. Do not weaken the hook.\n${hookFailed.hook}`, ...(await this.retryFilesFor(ctx, w, `The repository's commit hook rejected the commit. Fix the code so the hook passes. Do not weaken the hook.\n${hookFailed.hook}`)), ...planAndResearch() });
        if (fix.kind !== 'applied') return t.single ? hookFailed : this.withEarlier(hookFailed, outcomes);
        written = this.mergeWritten(w, fix);
        approved = answer;
        approvedWeak = weakSig;
        approvedFor = verificationState(verification);
        reenterReview('checks'); // B8d D2: the hook's fix is reviewed like any change, then the checks run again
        continue;
      }
      const order = t.targets.map((x) => x.label);
      outcomes.sort((a, b) => order.indexOf(a.repo) - order.indexOf(b.repo));
      for (const root of docsRoots) await this.deps.docs?.reindex?.(root).catch(() => undefined);
      docsRoots = [];
      const committed = t.single && single ? single : this.committedFrom(outcomes, ticket.title, w.summary, secrets);
      // Nothing is pushed when the work could not be proven, when a probable secret is in the branch diff, or when no publish step is wired.
      const autoYes = answer.action === 'approve' && answer.auto !== undefined;
      if (offerPush && autoYes) this.deps.trace('[jobs-devagent] commit & push: not verified and answered automatically, so nothing is pushed');
      if (committed.secrets || unproven || (offerPush && autoYes)) {
        return { ...committed, ...(verification?.unverified ? { unverified: verification.unverified } : {}) };
      }
      const verified: VerifiedResult = {
        kind: 'verified',
        branch: committed.branch,
        sha: committed.sha,
        message: committed.message,
        title: committed.title,
        summary: committed.summary,
        filesChanged: committed.filesChanged,
        commands: verification!.commands,
        verdicts: verification!.verdicts,
        retries: fixes,
        ...(offerPush && verification?.unverified ? { unverified: verification.unverified } : {}),
        ...(committed.repos ? { repos: committed.repos } : {}),
        ...(docsSummary ? { docs: docsSummary } : {}),
      };
      if (!publish) return verified;
      const done = await publishOrSendBack(verified, answer.action === 'approve' && answer.auto ? answer.auto : 'approved');
      if (done) return done;
    }
  }

  private notesOf(ctx: RunCtx, docs: string | undefined, files: readonly string[]): { notes?: string[] } {
    const notes = [...prNotes(docs, files, ctx.state ? this.planTargets(ctx.state) : []), ...(ctx.minorFindings?.length ? [`Self-Review's minor findings, not fixed (worth a look in review): ${ctx.minorFindings.map((f) => f.replace(/\s+/g, ' ').slice(0, 300)).join('; ')}`] : [])];
    return notes.length ? { notes } : {};
  }

  /**
   * A repository whose environment J.O.B.S has proven (its recipe passed a dry run here)
   * runs its E2E suites in Tests and Checks even when Setup saved none: they join the configured suites.
   */
  private async withEnvSuites(cmds: Promise<RepoCommands>, label: string | undefined): Promise<RepoCommands> {
    const c = await cmds;
    const extra = (await this.deps.testing?.suites?.(label).catch(() => [] as SuiteConfig[])) ?? [];
    if (!c.configured || !extra.length) return c;
    const add = extra.filter((x) => !(c.suites ?? []).some((s) => s.command === x.command));
    if (!add.length) return c;
    this.deps.trace(`[jobs-devagent] tests: ${label ? `${label}: ` : ''}${add.map((x) => `\`${x.command}\``).join(', ')} from its proven validation environment join${add.length === 1 ? 's' : ''} the suites`);
    return { ...c, suites: [...(c.suites ?? []), ...add] };
  }

  /** `fn` with the recipe's environment up for a repo's suites (a mock server, a booted simulator), stopped after, whatever happens. */
  private async inTestEnv<T>(root: string, label: string | undefined, fn: (notes: string[]) => Promise<T>): Promise<T> {
    const env = await this.deps.testing?.prepare(root, label).catch(() => undefined);
    for (const n of env?.notes ?? []) this.deps.trace(`[jobs-devagent] tests: ${label ? `${label}: ` : ''}${n}`);
    try {
      return await fn(env?.notes ?? []);
    } finally {
      await Promise.resolve(env?.stop()).catch(() => undefined);
    }
  }

  /** The run's proof, kept for the merge (the person may attach it to the Jira ticket then). */
  private async keepProof(ctx: RunCtx, key: string, local: Pick<VerifiedResult, 'verdicts'>, pr: string | undefined): Promise<void> {
    if (!this.deps.testing || !ctx.proof) return;
    // Each criterion in its own words, with how it was shown beyond the suites (a hand check, outside evidence, the Testing agent's real run)
    const texts = ctx.state ? await this.acceptanceFor(ctx.state.key, ctx.state.ticket).catch(() => [] as string[]) : [];
    const agent = ctx.agentTested?.outcome;
    // the Testing agent's word counts as a real check only when it ran something beyond the suites (a call to a served app, a container, a device)
    const real = !!agent && (agent.attempts.some((a) => a.served) || agent.ran.some((r) => r.ok && /^(curl|grpcurl|docker|xcrun|adb)\b/.test(r.command)));
    const criteria = local.verdicts.map((v) => {
      const text = texts.find((t) => t.split(':')[0]!.trim().toUpperCase() === v.acc.toUpperCase()) ?? texts[Number(/\d+/.exec(v.acc)?.[0] ?? 0) - 1];
      const attested: ProofAttestation[] = [];
      if (v.proof) attested.push(v.proof.by === 'person' ? { how: 'hand', what: /^you\b/.test(v.proof.who) ? 'by the developer, on the J.O.B.S Validation question' : `by ${v.proof.who}` } : { how: 'outside', what: v.proof.what, ...(v.proof.ref ? { ref: v.proof.ref } : {}) });
      const probe = real ? agent!.verdicts.find((a) => a.acc.toUpperCase() === v.acc.toUpperCase() && a.status === 'proven') : undefined;
      if (probe) attested.push({ how: 'probe', what: probe.how });
      return { acc: v.acc, met: v.met, reason: v.reason, ...(v.proof ? { by: v.proof.who } : {}), ...(text ? { text } : {}), ...(attested.length ? { attested } : {}) };
    });
    const beyond = ctx.beyond?.map((b) => ({ what: b.what, ...(b.test ? { tested: true } : {}) }));
    await this.deps.testing.keep({ key, runId: ctx.runId, at: Date.now(), ...ctx.proof, criteria, ...(beyond?.length ? { beyond } : {}), ...(pr ? { pr } : {}) }).catch((err: unknown) => this.deps.trace(`[jobs-devagent] the proof of ${key} was not kept: ${err instanceof Error ? err.message : String(err)}`));
  }

  /** Push and the pull request for a verified result. The push was answered with the commit, so it is not asked again; a "revise" answer to the pull request question comes back as `{ revise }`. */
  private async publishStep(ctx: RunCtx, local: VerifiedResult, publish: PublishDeps, key: string, pushApproval: PushApproval): Promise<PipelineLocalResult | { revise: string }> {
    this.stepStart('pr', ctx.runId);
    const { git, ui, sidecar, storagePath, trace } = { ...this.deps, git: ctx.git };
    if (local.repos && local.repos.length > 0) return this.publishMany(ctx, local, publish, key, pushApproval);
    const done = await deliver(
      { git, ui, sidecar, storagePath, trace, runId: ctx.runId, pushApproval, protectedBranches: this.deps.settings().protectedBranches, publish: ctx.worktree ? { ...publish, cwd: ctx.root } : publish },
      { key, title: local.title, summary: local.summary, branch: local.branch, sha: local.sha, message: local.message, filesChanged: local.filesChanged, commands: local.commands, verdicts: local.verdicts, ...(local.unverified ? { unverified: local.unverified } : {}), ...this.notesOf(ctx, local.docs, local.filesChanged), ...(ctx.accountable?.length ? { accountable: ctx.accountable } : {}), ...(ctx.beyond?.length ? { beyond: ctx.beyond } : {}), ...(ctx.proof ? { evidence: ctx.proof } : {}) },
    );
    if (done.kind === 'revise') return { revise: done.instructions };
    if (done.kind === 'delivered') {
      await this.keepProof(ctx, key, local, done.prUrl);
      return { kind: 'delivered', branch: local.branch, sha: local.sha, message: local.message, filesChanged: local.filesChanged, commands: local.commands, verdicts: local.verdicts, retries: local.retries, prUrl: done.prUrl, reused: done.reused, ...(local.docs ? { docs: local.docs } : {}), ...(local.unverified ? { unverified: local.unverified } : {}) };
    }
    if (done.kind === 'not_delivered') return { ...local, notDelivered: done.reason };
    return { kind: 'delivery_failed', step: done.step, branch: local.branch, sha: local.sha, filesChanged: local.filesChanged, detail: done.detail, pushed: done.pushed, ...(done.incidentReport ? { incidentReport: done.incidentReport } : {}) };
  }

  /** R9: the docs step for every touched repo, as the closing step before the commit. The documents are WRITTEN into the worktree (they go out in the one commit).
   * Declined or failed where the repository has a documentation structure, the run stops before the push (`{ stop }`). Stage Q: ONE docs question for all the repos; a "revise" answer comes back as `{ revise }`. */
  private async docsStep(ctx: RunCtx, local: CommittedResult, key: string): Promise<{ docs: string; roots: string[] } | { revise: string } | { stop: string; incidentReport?: string }> {
    const docs = this.deps.docs!;
    const { ui, sidecar, storagePath, trace } = this.deps;
    const git = ctx.git;
    const settings = this.deps.settings();
    const multi = this.deps.repos;
    const outcomes = this.outcomesOf(local);
    const inputs: { o: RepoOutcome; input: DocsStepInput }[] = [];
    for (const o of outcomes) {
      const isPrimary = o.repo === this.primaryName();
      const port = isPrimary ? undefined : multi?.others.find((x) => x.entry.name === o.repo);
      const wt = isPrimary ? undefined : ctx.others.get(o.repo);
      const repoGit = isPrimary ? git : (wt?.git ?? port?.git);
      const root = isPrimary ? ctx.root : (wt?.root ?? port?.entry.root);
      if (!repoGit || !root) continue;
      const establish = (await this.deps.docsEstablish?.(key, root).catch(() => false)) === true;
      const establishScope = establish ? await this.deps.docsScope?.(root).catch(() => undefined) : undefined;
      if (establish) trace(`[jobs-devagent] docs${local.repos ? ` in ${o.repo}` : ''}: ${key} is the documentation ticket, so every source of the repository is documented`);
      inputs.push({
        o,
        input: { key, git: repoGit, root, ...(local.repos ? { label: o.repo } : {}), docs, ui, sidecar, storagePath, commitMessage: fitCommitMessage(renderCommitMessage(await this.commitTemplate(repoGit, key, settings.commitMessage), key, 'Update docs for the touched files'), key, 'Update docs for the touched files', huskyCommitPattern(await repoGit.commitMsgHook?.().catch(() => undefined))), commit: false, trace, ...(establish ? { establish } : {}), ...(establishScope ? { establishScope } : {}) },
      });
    }
    const asDocs = (a: GateAnswer): DocsManyAnswer => (a.action === 'pick' || a.action === 'recheck' || a.action === 'choose' ? { action: 'decline' } : a);
    // The docs of the touched files are part
    // of the change and are written without a question. Only the documentation ticket's run (every source of the repository: long and costly) asks.
    const touchedOnly = inputs.every((x) => !x.input.establish);
    const noQuestion = (files: number, requests: number): void =>
      trace(`[jobs-devagent] docs: the documentation of the ${files} touched file(s) is updated as part of the change (~${requests} model request${requests === 1 ? '' : 's'}), no question`);
    let outs: DocsOutcome[];
    let revise: string | undefined;
    emitPhase(ctx.runId, 'docs', { id: 'docs', label: 'Update the docs', status: 'running' });
    if (inputs.length > 1) {
      const many = await docsForRepos(
        inputs.map((x) => x.input),
        async (costs) => {
          if (touchedOnly) {
            noQuestion(costs.reduce((n, c) => n + c.cost.files.length, 0), costs.reduce((n, c) => n + c.cost.modelRequests, 0));
            return { action: 'approve' };
          }
          const a = await this.askStep(ctx, key, 'docs', {
            title: docsApprovalTitleMany(costs),
            detail: docsApprovalDetailMany(costs),
            label: 'Update docs',
            action: 'docs-commit',
            repos: costs.map((c) => ({ repo: c.repo, files: c.cost.files })),
          });
          this.noteAuto('docs', a);
          return asDocs(a);
        },
      );
      outs = many.results;
      revise = many.revise;
    } else {
      let again: string | undefined;
      outs = await Promise.all(
        inputs.map((x) =>
          docsForRepo({
            ...x.input,
            confirm: async (cost) => {
              if (!x.input.establish) {
                noQuestion(cost.files.length, cost.modelRequests);
                return true;
              }
              const a = await this.askStep(ctx, key, 'docs', {
                title: fullDocsApprovalTitle(cost, local.repos ? x.o.repo : undefined),
                detail: docsApprovalDetail(cost),
                label: 'Update docs',
                action: 'docs-commit',
                repos: [{ repo: x.o.repo, files: cost.files }],
              });
              this.noteAuto('docs', a);
              if (a.action === 'revise') again = a.instructions;
              return a.action === 'approve' || a.action === 'approve-subset';
            },
            takeRevise: () => again,
          }),
        ),
      );
      revise = again;
    }
    if (revise) {
      emitPhase(ctx.runId, 'docs', { id: 'docs', label: 'Update the docs', status: 'sent-back' });
      return { revise };
    }
    const results: { repo: string; out: DocsOutcome }[] = [];
    inputs.forEach((x, i) => results.push({ repo: x.o.repo, out: outs[i]! }));
    // A repository with no recognised structure gets no document piecemeal; a documentation ticket is suggested instead.
    const bare = results.filter((r) => r.out.kind === 'no-structure');
    if (bare.length > 0) {
      trace(`[jobs-devagent] docs: no documentation structure in ${bare.map((r) => r.repo).join(', ')}; a documentation ticket is suggested`);
      try {
        this.deps.suggestDocsTicket?.(bare.map((r) => ({ repo: r.repo, root: inputs.find((x) => x.o.repo === r.repo)!.input.root })), key);
      } catch {
        // a suggestion never stops the run
      }
    }
    const written = results.filter((r) => r.out.kind === 'written');
    const failed = results.filter((r) => r.out.kind === 'failed');
    const declined = results.filter((r) => r.out.kind === 'declined');
    // The documentation is part of the change where the repository has it: declined or not written, nothing is pushed and no pull
    // request opens. The work stays in the run's worktree; Resume asks the docs question again.
    if (declined.length > 0 || failed.length > 0) {
      emitPhase(ctx.runId, 'docs', { id: 'docs', label: 'Update the docs', status: 'failed', detail: declined.length > 0 ? 'declined' : 'not written' });
      const why = [
        declined.length > 0 ? `The documentation of ${declined.map((r) => r.repo).join(', ')} is part of the change and was declined.` : '',
        failed.length > 0 ? `${DOCS_FAILED} ${failed.map((r) => (r.out.kind === 'failed' ? r.out.message : '')).join(' ')}` : '',
      ].filter(Boolean).join(' ');
      const report = failed.map((r) => (r.out.kind === 'failed' ? r.out.incidentReport : undefined)).find((x) => x);
      trace(`[jobs-devagent] docs: the run stops before the push (${declined.length > 0 ? 'declined' : 'not written'})`);
      return { stop: `${why} Nothing was pushed and no pull request was opened: a pull request opens only with its documentation up to date. The work stays in the run's worktree; Resume asks the docs question again.${report ? ' A breakage report was written.' : ''}`, ...(report ? { incidentReport: report } : {}) };
    }
    const partial = written.flatMap((r) => (r.out.kind === 'written' ? (r.out.partial ?? []) : []));
    const parts = [
      written.length > 0 ? `Docs for the touched files were updated (${written.map((r) => (r.out.kind === 'written' ? r.out.files.join(', ') : '')).join(', ')}) and are committed with the rest.` : '',
      results.some((r) => r.out.kind === 'skipped') ? `Docs needed no change (${results.filter((r) => r.out.kind === 'skipped').map((r) => `${inputs.length > 1 ? `${r.repo}: ` : ''}${r.out.kind === 'skipped' ? r.out.reason : ''}`).join('; ')}).` : '',
      bare.length > 0 ? `No documentation structure in ${bare.map((r) => r.repo).join(', ')}, so no document was written; a documentation ticket was suggested.` : '',
      partial.length > 0 ? `Partial source: the docs writer was shown only part of ${partial.join(', ')} (the rest as an outline); their documents say so.` : '',
    ].filter(Boolean);
    const summary = parts.join(' ') || 'Docs were not updated (nothing to do).';
    emitPhase(ctx.runId, 'docs', { id: 'docs', label: 'Update the docs', status: 'done', detail: written.length > 0 ? `${written.length} repo(s)` : bare.length === results.length ? 'no documentation structure' : 'nothing to update' });
    return { docs: summary, roots: results.filter((r) => r.out.kind === 'written').map((r) => inputs.find((x) => x.o.repo === r.repo)!.input.root) };
  }

  /** Setup for the primary repo of the run: its own worktree (Stage W) when the host wires them, else the checkout it is given. */
  private async setupPrimary(
    ctx: RunCtx,
    key: string,
    title: string,
    settings: PipelineSettings,
  ): Promise<{ ok: true } | { ok: false; reason: string; needsYou?: { files: string[] }; incidentReport?: string }> {
    const wts = this.deps.worktrees;
    if (!wts) {
      const legacy = await this.setupRepo(this.deps.git, undefined, key, title, settings);
      return legacy.ok ? { ok: true } : { ok: false, reason: legacy.reason };
    }
    if (!isWorktreeGit(this.deps.git)) return { ok: false, reason: 'Worktrees are on, but this host gave the pipeline a git that cannot make them, so nothing was written.' };
    const slot = this.primaryName();
    const made = await this.makeWorktree(this.deps.git, wts, this.baseRoot(), undefined, slot, key, title, settings, true);
    if (!made.ok) return made;
    ctx.git = made.git;
    ctx.root = made.path;
    ctx.worktree = { path: made.path, branch: made.branch, git: made.git };
    this.recordWorktrees(ctx);
    return { ok: true };
  }

  /** One repo's worktree: ensure it, record the branch and path in the run state, and turn a stop into a refusal with a breakage report. */
  private async makeWorktree(
    originGit: WtGit,
    wts: WorktreeSupport,
    repoRoot: string,
    label: string | undefined,
    slot: string,
    key: string,
    title: string,
    settings: PipelineSettings,
    primary = false,
  ): Promise<{ ok: true; path: string; branch: string; git: WtGit } | { ok: false; reason: string; needsYou?: { files: string[] }; incidentReport?: string }> {
    const state = new SetupState(this.deps.storagePath, key);
    const recorded = await state.readAll();
    // W1: ad-hoc work promoted to this ticket moves into its first worktree (only the primary repo's: that is where the ad-hoc work was).
    const promote = primary && wts.promotion && (await wts.promotion.applies(key).catch(() => false));
    let moved: { moved: Transferred; nothing: boolean } | undefined;
    const made = await ensureWorktree({
      originGit,
      gitFor: wts.gitFor,
      repoRoot,
      ...(label ? { label } : {}),
      branchName: () => this.ticketBranchName(originGit, key, title, settings, label),
      protectedBranches: settings.protectedBranches,
      recorded: { ...(recorded.branches[slot] ? { branch: recorded.branches[slot] } : {}), ...(recorded.worktrees[slot] ? { path: recorded.worktrees[slot] } : {}) },
      ...(wts.worktreeRoot?.() ? { worktreeRoot: wts.worktreeRoot() } : {}),
      ...(wts.install ? { install: wts.install } : {}),
      ...(promote && isWorktreeGit(originGit)
        ? {
            afterCreate: async (path: string, wtGit: WtGit) => {
              const r = await transferChanges({ from: originGit, fromRoot: repoRoot, to: wtGit, toRoot: path, trace: this.deps.trace, ...(wts.promotion?.fs ? { fs: wts.promotion.fs } : {}) });
              if (!r.ok) return { ok: false as const, reason: r.reason, needsYou: { files: r.files } };
              moved = { moved: r.moved, nothing: r.nothing };
              return { ok: true as const };
            },
          }
        : {}),
      trace: this.deps.trace,
      ...(wts.locale ? { locale: wts.locale } : {}),
    });
    if (!made.ok) {
      this.deps.trace(`[jobs-devagent] setup refused: ${made.kind}${made.needsYou ? ' (needs you)' : ''}`);
      let incidentReport: string | undefined;
      try {
        incidentReport = (await this.deps.sidecar.request<{ incidentReport?: string | null }>('devagent/stepFailed', { storagePath: this.deps.storagePath, step: made.kind })).incidentReport ?? undefined;
      } catch {
        // best effort
      }
      return { ok: false, reason: incidentReport ? `${made.reason} A breakage report was written to ${incidentReport}.` : made.reason, ...(made.needsYou ? { needsYou: made.needsYou } : {}), ...(incidentReport ? { incidentReport } : {}) };
    }
    await state.record(slot, made.branch, made.path);
    if (promote) {
      wts.promotion?.done(key);
      // Afterwards the person is asked whether to clear those changes in their folder. Nothing is discarded without a yes, and no mode answers for them.
      if (moved && !moved.nothing) {
        const cleared = await clearTransferred({
          from: originGit,
          fromRoot: repoRoot,
          moved: moved.moved,
          ask: (t, d) => this.deps.ui.confirm(t, d, 'Clear', { action: 'clear-checkout', guard: 'discards your uncommitted changes', subject: key }),
          trace: this.deps.trace,
        });
        if (cleared.kind === 'failed') this.deps.ui.warn(`J.O.B.S: your changes are in the worktree, but they could not be cleared from your folder: ${cleared.message}`);
      }
    }
    return { ok: true, path: made.path, branch: made.branch, git: made.git };
  }

  /** The Setup stage for one checkout; the branch it settles on is recorded in the run state so a resume reuses it. */
  private async setupRepo(git: PipelineGitPort, label: string | undefined, key: string, title: string, settings: PipelineSettings) {
    const state = new SetupState(this.deps.storagePath, key);
    const slot = label ?? this.primaryName();
    const result = await setupBranch({
      git,
      ...(label ? { label } : {}),
      recorded: (await state.read())[slot],
      branchName: () => this.ticketBranchName(git, key, title, settings, label),
      pullExisting: () => this.takingOver.has(key.toUpperCase()) || this.continuing.has(key.toUpperCase()),
      protectedBranches: settings.protectedBranches,
      trace: this.deps.trace,
    });
    if (result.ok && result.how !== 'already-on-branch') await state.record(slot, result.branch);
    return result;
  }

  private async checksReport(stage: 'tests' | 'validation'): Promise<string | undefined> {
    try {
      const r = await this.deps.sidecar.request<{ incidentReport?: string | null }>('devagent/checksFailed', { storagePath: this.deps.storagePath, stage });
      return r.incidentReport ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * A check command may write to the checkout (`jest -u` rewrites snapshots, a formatter, a generated file), and the commit
   * takes everything. The tracked files it changed that the change itself did not touch go back to HEAD; the new files it left (a coverage
   * report, a new snapshot) are removed. Both were not there before the checks ran, so only what they wrote is undone.
   */
  private async undoCheckEdits(ctx: RunCtx, git: WtGit, root: string, before: readonly string[], changed: readonly string[], label?: string, by: 'checks' | 'testing' = 'checks'): Promise<string[]> {
    const who = by === 'testing' ? 'the Testing agent\'s probes' : 'the checks';
    const step = by === 'testing' ? 'tests' : 'checks';
    // This puts files back and removes files, so it acts ONLY in the run's own worktree. A run with no worktree of its own works in the
    // person's checkout, which this never touches: it says so instead.
    const own = ctx.worktree?.git === git || [...ctx.others.values()].some((o) => o.git === git);
    if (!own) {
      const note = `${who}${label ? ` in ${label}` : ''} may have changed files, but this run has no worktree of its own, so nothing was put back (your checkout is never touched): look before committing`;
      this.deps.trace(`[jobs-devagent] ${step}: ${note}`);
      return [note];
    }
    const after = await git.statusPaths().catch(() => undefined);
    if (!after) return [];
    const known = new Set([...before, ...changed]);
    const stray = after.filter((p) => !known.has(p));
    if (stray.length === 0) return [];
    const untracked = new Set(await git.untrackedPaths().catch(() => [] as string[]));
    const tracked = stray.filter((p) => !untracked.has(p) && !/[*?[\]:]/.test(p) && !p.startsWith('-'));
    const added = stray.filter((p) => untracked.has(p));
    const at = label ? ` in ${label}` : '';
    const out: string[] = [];
    if (tracked.length) {
      const r = await git.restorePaths(tracked).catch((e: unknown) => ({ ok: false, message: String(e) }) as GitStep);
      const list = tracked.slice(0, 8).join(', ') + (tracked.length > 8 ? ` and ${tracked.length - 8} more` : '');
      this.deps.trace(`[jobs-devagent] ${step}: ${who}${at} changed files the change did not touch: ${list}; ${r.ok ? 'put back' : 'could not put them back'}`);
      out.push(r.ok ? `${who}${at} changed ${list}, which the change did not touch: put back as they were` : `${who}${at} changed ${list}, which the change did not touch, and they could not be put back: look before committing`);
      emitPhase(ctx.runId, step, { id: `stray:${label ?? ''}`, label: r.ok ? 'Put back' : by === 'testing' ? 'Changed by the probes' : 'Changed by the checks', ...(label ? { repo: label } : {}), status: 'done', detail: list });
    }
    if (added.length) {
      const top = resolvePath(root);
      const gone: string[] = [];
      for (const p of added) {
        const abs = resolvePath(top, p);
        if (!abs.startsWith(`${top}/`) && !abs.startsWith(`${top}\\`)) continue;
        if (await rm(abs, { force: true }).then(() => true, () => false)) gone.push(p);
      }
      const kept = added.filter((p) => !gone.includes(p));
      const listOf = (xs: string[]): string => xs.slice(0, 8).join(', ') + (xs.length > 8 ? ` and ${xs.length - 8} more` : '');
      this.deps.trace(`[jobs-devagent] ${step}: ${who}${at} left new files: ${listOf(added)}; removed ${gone.length}`);
      if (gone.length) out.push(`${who}${at} left new files that are not part of the change: ${listOf(gone)}, removed (add them to .gitignore if the repo makes them)`);
      if (kept.length) out.push(`${who}${at} left new files that could not be removed: ${listOf(kept)}. Look before committing`);
    }
    return out;
  }

  /** The base typecheck of one run, shared by every Checks pass of it (a retry after a hook or a fix does not typecheck the base again). */
  private readonly baseCaches = new WeakMap<RunCtx, Map<string, Promise<BaseTypecheck>>>();
  private baseCacheOf(ctx: RunCtx): Map<string, Promise<BaseTypecheck>> {
    let m = this.baseCaches.get(ctx);
    if (!m) this.baseCaches.set(ctx, (m = new Map()));
    return m;
  }

  /** The repo's commands, then the checker. `ok` with `unverified` means nothing failed but something could not be proven. */
  private async postCommit(
    ctx: RunCtx,
    checks: PostCommitChecks,
    key: string,
    ticket: { title: string; description: string; type?: string },
    committed: Extract<PipelineLocalResult, { kind: 'committed' }>,
  ): Promise<
    | { ok: true; commands: string[]; verdicts: Verdict[]; unverified?: string; /** The person may still push it (only the checker's reading fell short). */ askPush?: boolean }
    | { ok: false; stage: 'tests' | 'validation'; detail: string; feedback: string }
  > {
    const { sidecar } = this.deps;
    const timeoutMs = checks.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
    ctx.checksE2e = new Map();
    // Every touched repo runs its own commands in its own checkout, in landing order; the first failure ends the stage.
    const targets = this.targetsOf(ctx, committed, checks);
    const labelled = committed.repos !== undefined;
    const ran: string[] = [];
    const summary: string[] = [];
    const untested: string[] = [];
    const notProven: string[] = [];
    for (const t of targets) {
      const cmds = await t.commands().catch(() => ({ source: 'nothing' }) as RepoCommands);
      const at = t.label ? ` in ${t.label}` : '';
      // The files this change touched in this checkout, so the typecheck counts only their errors.
      const changed = committed.repos ? (committed.repos.find((x) => x.repo === t.label)?.filesChanged ?? []) : committed.filesChanged;
      // An import of a file that does not exist fails here, named, before the repository's own checks run.
      const missing = await missingImports(t.root, changed).catch(() => [] as MissingImport[]);
      // `missing-imports` is a hardline RULE: Enforce by default; set to Warn (jobs.rules.warn) the checks go on with an amber line.
      if (missing.length && hardlines.check('missing-imports', missingImportsText(missing)) === 'refuse') {
        const list = missingImportsText(missing);
        this.deps.trace(`[jobs-devagent] checks${at}: ${missing.length} import(s) of files that do not exist, before the repository's checks`);
        emitPhase(ctx.runId, 'checks', { id: `imports:${t.label ?? ''}`, label: 'Imports resolve', ...(t.label ? { repo: t.label } : {}), status: 'failed', detail: `${missing.length} missing` });
        return { ok: false, stage: 'tests', detail: `Imports of files that do not exist${at}:\n${list}`, feedback: `Your last change is in the worktree (not committed yet), but it imports files that do not exist${at}. Point each import at the real file (the likely ones are named), or, if the file that imports it should not exist, delete it with a delete edit ({"path": "<file>", "delete": true}; deleting a test file asks the person first). Do not create a file only to satisfy the import.\n${list}` };
      }
      const before = t.git ? await t.git.statusPaths().catch(() => undefined) : undefined;
      // A suite that passed in the Tests step on this very change is not run again; one the person chose to go on without is not either.
      const done = ctx.testsDone?.get(t.label ?? '');
      const same = done ? (await changeFingerprint(t.root, changed, t.git ? await t.git.statusPaths().catch(() => []) : [])) === done.fingerprint : false;
      // A "go on without" decision holds only for the state it was made on, like a pass.
      const skipSuites = new Map<string, 'passed' | 'unavailable' | 'not-covered'>(same ? [...done!.passed.map((c) => [c, 'passed'] as const), ...done!.unavailable.map((c) => [c, 'unavailable'] as const), ...(done!.notCovered ?? []).map((c) => [c, 'not-covered'] as const)] : []);
      // A suite Tests gave up on (its writer rounds spent) on this very change fails here as it did there, without minutes of running it again
      const failedSuites = same && done?.failed?.size && ctx.testsGaveUp?.get(t.label ?? '') === done.fingerprint ? done.failed : undefined;
      const runChecks = (): ReturnType<typeof runConfiguredChecks> => runConfiguredChecks(cmds, t.root, checks.runner, timeoutMs, { ...(t.label ? { at: t.label } : {}), trace: this.deps.trace, changed, baseCache: this.baseCacheOf(ctx), ...(skipSuites.size ? { skipSuites } : {}), ...(failedSuites ? { failedSuites } : {}) });
      // Suites that run again here (the change moved since Tests) get the recipe's environment as they did there
      const suitesRunHere = (cmds.suites ?? []).some((x) => !skipSuites.has(x.command) && !failedSuites?.has(x.command));
      const res = suitesRunHere ? await this.inTestEnv(t.root, t.label, runChecks) : await runChecks();
      const repoPart = t.label ? { repo: t.label } : {};
      if (t.git && before) summary.push(...(await this.undoCheckEdits(ctx, t.git, t.root, before, changed, t.label)));
      res.ran.forEach((command, i) => emitPhase(ctx.runId, 'checks', { id: `check:${t.label ?? ''}:${i}`, label: command.split(' ')[0] ?? 'check', ...repoPart, status: 'done', detail: command }));
      for (const sk of res.skipped) {
        this.deps.trace(`[jobs-devagent] checks skipped${at}: ${sk}`);
        emitPhase(ctx.runId, 'checks', { id: `skip:${t.label ?? ''}:${sk.slice(0, 24)}`, label: 'Skipped', ...repoPart, status: 'done', detail: sk });
      }
      if (!res.ok) {
        const f = res.failure!;
        emitPhase(ctx.runId, 'checks', { id: `check:${t.label ?? ''}:failed`, label: f.label, ...repoPart, status: 'failed', detail: f.command });
        return { ok: false, stage: 'tests', detail: f.detail, feedback: `Your last change is in the worktree (not committed yet), but the ${t.label ? `repository ${t.label}'s` : "repository's"} ${f.label} command failed. Fix the code so it passes${t.label ? ' (give each edit its "repo" field)' : ''}. Do not edit the tests to hide a real failure.
${f.detail}` };
      }
      ran.push(...res.ran.map((cmd) => (t.label ? `${cmd} (${t.label})` : cmd)));
      summary.push(...res.summary);
      // A suite that passed here, on the change being published, is the proof's result (not the Tests step's earlier failure)
      // A suite that ran only here is added to the proof, and an E2E suite that passed here counts for Validation
      for (const sc of (cmds.suites ?? []).filter((x) => res.ran.includes(x.command))) {
        ctx.proof ??= { suites: [], prepared: [], artifacts: [] };
        const sr = ctx.proof.suites.find((x) => (x.repo ?? '') === (t.label ?? '') && x.command === sc.command);
        if (!sr) ctx.proof.suites.push({ ...(t.label ? { repo: t.label } : {}), command: sc.command, kind: sc.kind, status: 'passed', detail: 'passed at Checks on the final change' });
        else if (sr.status !== 'passed') Object.assign(sr, { status: 'passed', detail: 'passed at Checks on the final change' });
        if (sc.kind === 'e2e') ctx.checksE2e.set(t.label ?? '', [...(ctx.checksE2e.get(t.label ?? '') ?? []), sc.command]);
      }
      // The suites that passed on this same change outside this step (the Tests step, an earlier run), from the run records, so the checker
      // is told about them (it failed "the Cypress test passes" twice, told only that `yarn test` passed)
      for (const p of passedSince(this.ticketRecords(key), t.root, Math.max(ctx.lastWriteAt ?? 0, await changeTime(t.root, changed)))) {
        if (res.ran.includes(p.command) || summary.some((l) => l.includes(`\`${p.command}\``))) continue;
        summary.push(`\`${p.command}\`${at}: passed at ${p.at.slice(11, 16)} on this same change (no file of the change was written since; run record ${p.ref})`);
        this.deps.trace(`[jobs-devagent] checks${at}: \`${p.command}\` passed at ${p.at.slice(11, 16)} on this same change (run record ${p.ref}); the checker is told`);
      }
      if (res.unverified) notProven.push(res.unverified);
      if (!(cmds.configured ? (cmds.suites?.length ?? 0) > 0 : Boolean(cmds.test))) untested.push(t.label ?? 'this repo');
    }
    const unverifiedTests = [
      untested.length === 0
        ? undefined
        : labelled
          ? `no test command was found in the repo profile or the checkout of ${untested.join(', ')}, so the tests were not run there`
          : 'no test command was found in the repo profile or the checkout, so the tests were not run',
      ...notProven,
    ]
      .filter((x): x is string => Boolean(x))
      .join('; ') || undefined;

    // The checker: the real files, read-only. Where it cannot be started in the checkout the files are in the prompt.
    const checkout = checks.checkout?.(ctx.root);
    // Several checkouts: the checker's working directory is the primary; every other touched repo is an added directory.
    const access =
      checkout && labelled
        ? { cwd: checkout.cwd, addDirs: [...new Set([...checkout.addDirs, ...targets.map((t) => t.root)].map((d) => resolvePath(checkout.cwd, d)))].filter((d) => d !== resolvePath(checkout.cwd)) }
        : checkout;
    const acceptance = await this.acceptanceFor(key, ticket);
    let files: { path: string; content: string }[] | undefined;
    /** The changed source files the checker could not read whole; a verdict of "unmet" is then "unverified". */
    const unseen: string[] = [];
    if (!access) {
      files = [];
      // The code first (source, then tests, then mocks, docs, e2e and snapshots), within the context the checker gets: the 8 slots had filled
      // with docs and e2e files in alphabetical order, and the checker failed the criterion because "the implementation files were not provided".
      // With no cap (`jobs.context.maxChars`
      // 0, the default now) every changed file goes to the checker whole; a cap set by the person still applies as before
      const cap = checks.maxContextChars?.();
      const uncapped = cap === 0;
      let budget = uncapped ? Number.MAX_SAFE_INTEGER : Math.floor((cap ?? 48_000) * 0.75);
      const fileCap = uncapped ? MAX_UNCAPPED_FILES : MAX_EMBEDDED_FILES;
      const perFile = uncapped ? Number.MAX_SAFE_INTEGER : MAX_EMBEDDED_CHARS;
      for (const t of targets) {
        // The change's diff of this repo, read once, for the excerpts of files too long to show whole
        let diffOf: Promise<string> | undefined;
        const diff = (): Promise<string> => (diffOf ??= t.git ? Promise.all([t.git.branchDiff().catch(() => ''), t.git.pendingDiff().catch(() => '')]).then((d) => d.join('\n')) : Promise.resolve(''));
        const own = embedOrder(t.label ? (committed.repos?.find((r) => r.repo === t.label)?.filesChanged ?? []) : committed.filesChanged);
        for (const rel of own) {
          const shown = t.label ? `${t.label}: ${rel}` : rel;
          const source = embedRank(rel) === 0;
          if (files.length >= fileCap || budget <= 0) {
            if (source) unseen.push(shown);
            continue;
          }
          const content = await t.readFile?.(rel).catch(() => undefined);
          if (content === undefined) {
            // A read error on a source file that EXISTS is "not shown" (not verified), not "not met"; a file the change deleted is not unseen.
            if (source && (await fsAccess(resolvePath(t.root, rel)).then(() => true, () => false))) unseen.push(`${shown} (could not be read)`);
            continue;
          }
          const room = Math.min(perFile, budget);
          // A file too long to show whole is shown as the parts the change touched, not its first characters
          const excerpt = source && content.length > room ? changedExcerpt(content, await diff(), rel, room) : undefined;
          const cut = excerpt ? excerpt.text : content.slice(0, room);
          if (source && (excerpt ? !excerpt.whole : cut.length < content.length)) unseen.push(`${shown} (cut)`);
          budget -= cut.length;
          files.push({ path: shown, content: cut });
        }
      }
    }
    // The references go to the checker too
    const refs = ctx.state?.references ?? [];
    if (files) {
      let room = MAX_EMBEDDED_CHARS * 2;
      for (const ref of refs) {
        const content = await targets[0]?.readFile?.(ref).catch(() => undefined);
        if (content === undefined || room <= 0) continue;
        const cut = content.slice(0, Math.min(MAX_EMBEDDED_CHARS, room));
        room -= cut.length;
        files.push({ path: `${ref} (reference, unchanged: the pattern the work follows)`, content: cut });
      }
    }
    // The files the plan targets go to the checker
    // too, whole, changed or not: a criterion the branch already met is met
    // each target is read in its own repo's checkout ("web: src/app/page.tsx" in web's), and counts as unchanged against that repo's own files
    const repoOf = (p: string): { label: string | undefined; rel: string } => {
      const m = /^(.+?): (.+)$/.exec(p);
      return m && targets.some((t) => t.label === m[1]) ? { label: m[1], rel: m[2]! } : { label: targets[0]?.label, rel: p };
    };
    const changedIn = (label: string | undefined): readonly string[] => (label && label !== targets[0]?.label ? committed.repos?.find((r) => r.repo === label)?.filesChanged ?? [] : committed.filesChanged);
    const targetsUnchanged = ctx.state ? this.planTargets(ctx.state).filter((p) => !changedIn(repoOf(p).label).includes(repoOf(p).rel)) : [];
    if (files) {
      for (const rel of targetsUnchanged) {
        const at = repoOf(rel);
        const content = await (targets.find((t) => t.label === at.label) ?? targets[0])?.readFile?.(at.rel).catch(() => undefined);
        if (content === undefined) continue;
        files.push({ path: `${rel} (unchanged by this change: a file the plan targets, as it is now)`, content: content.slice(0, checks.maxContextChars?.() === 0 ? content.length : MAX_EMBEDDED_CHARS) });
      }
    }
    let answer: ValidateAnswer;
    const agentFresh = ctx.agentTested ? (await this.changeKey(ctx)).key === ctx.agentTested.diffKey : false;
    if (ctx.agentTested && !agentFresh) this.deps.trace('[jobs-devagent] checks: the Testing agent\'s findings were about an earlier change, so the checker does not read them');
    emitPhase(ctx.runId, 'checks', { id: 'checker', label: 'Criteria checker', status: 'running' });
    try {
      answer = await sidecar.request<ValidateAnswer>('devagent/validate', {
        storagePath: this.deps.storagePath,
        task: `${key}: ${ticket.title}\n\n${ticket.description}${refs.length ? `\n\nReference files (unchanged; the pattern the work says to follow, e.g. "the same way as the other lists"): ${refs.join(', ')}` : ''}${targetsUnchanged.length ? `\n\nFiles the approved plan targets that this change did not touch (read them: what the plan asks may already be there): ${targetsUnchanged.join(', ')}` : ''}`,
        acceptance,
        changedFiles: committed.filesChanged,
        // The criteria are proven here, with what the Tests step ran on this change (the suites, the test validation per criterion, proofs)
        testSummary: [summary.length > 0 ? summary.join('; ') : 'not run', ctx.state ? this.testsEvidence(ctx, ctx.state, acceptance, agentFresh) : undefined].filter(Boolean).join('\n\nWhat the Tests step proved on this change:\n'),
        ...(access ? { checkout: { cwd: access.cwd, addDirs: access.addDirs } } : { files }),
        ...budgetParams(checks.budget),
        ...contextParams(checks.maxContextChars),
      });
    } catch (err) {
      emitPhase(ctx.runId, 'checks', { id: 'checker', label: 'Criteria checker', status: 'failed', detail: 'could not run' });
      return { ok: true, commands: ran, verdicts: [], unverified: [`the checker could not run: ${message(err)}`, ...notProven].join('; ') };
    }
    if (answer.status !== 'validated' || !answer.verdicts) {
      return { ok: true, commands: ran, verdicts: [], unverified: [`the checker could not run (${answer.status}${answer.message ? `: ${answer.message}` : ''})`, ...notProven].join('; ') };
    }
    const verdicts = await this.withProofs(ctx, key, acceptance, targets, committed, this.withHandovers(ctx, key, acceptance, answer.verdicts.map((v) => ({ acc: v.acc, met: v.met === true, reason: v.reason ?? '' }))));
    // Caveat 4: the cockpit's criteria checklist shows the checker's verdict on each criterion (the person can override it there).
    // A criterion that names an end-to-end spec is proven only by
    // an E2E suite that passed on this change; otherwise it is "partial" on the card and the change is not verified for it
    const e2ePassed = summary.some((l) => /\b(e2e|cypress|playwright|detox|wdio|maestro)\b/i.test(l) && /passed/.test(l));
    const unproven = e2ePassed ? [] : verdicts.filter((v) => v.met && !v.proof && isE2eCriterion(acceptance.find((a) => a.startsWith(`${v.acc}:`)) ?? ''));
    for (const v of unproven) notProven.push(`${v.acc} names an end-to-end test, but no E2E suite ran and passed on this change`);
    const unmet = verdicts.filter((v) => !v.met);
    // A "not met" on files it could not read whole is not recorded
    const trusted = unseen.length === 0 ? verdicts : verdicts.filter((v) => v.met);
    criteriaMarks()?.fromAgent(key, acceptance.map((line) => ({ text: line.replace(/^ACC-\d+:\s*/, '') })), trusted.map((v) => (unproven.includes(v) ? { acc: v.acc, state: 'partial' as const, note: `${v.reason ? `${v.reason} ` : ''}Not proven: no E2E suite ran and passed on this change.` } : { acc: v.acc, state: v.met ? ('met' as const) : ('not' as const), ...(v.reason ? { note: v.reason } : {}) })), 'checker');
    emitPhase(ctx.runId, 'checks', { id: 'checker', label: 'Criteria checker', status: unmet.length > 0 ? 'failed' : 'done', detail: `${verdicts.length - unmet.length} of ${verdicts.length} met` });
    if (unmet.length > 0 && unseen.length > 0) {
      // "could not read the code" is not "not met": the work is not sent back for a verdict on files the checker never saw.
      const why = `the checker could not read every changed source file (${unseen.slice(0, 6).join(', ')}), so its verdict (${unmet.map((v) => v.acc).join(', ')} not met) is not trusted`;
      this.deps.trace(`[jobs-devagent] checker: ${why}`);
      return { ok: true, commands: ran, verdicts, unverified: [why, ...notProven].join('; '), askPush: true };
    }
    if (unmet.length > 0) {
      const detail = unmet.map((v) => `${v.acc} is not met: ${v.reason || 'no reason given'}`).join('\n');
      return { ok: false, stage: 'validation', detail, feedback: `Your last change is in the worktree (not committed yet) and its tests passed, but a checker that read the files found acceptance criteria unmet. Change the code so each one is met.\n${detail}` };
    }
    const stillUnverified = [unverifiedTests, ...unproven.map((v) => `${v.acc} names an end-to-end test, but no E2E suite ran and passed on this change`)].filter(Boolean).join('; ');
    return { ok: true, commands: ran, verdicts, ...(stillUnverified ? { unverified: stillUnverified } : {}) };
  }

  /** The ticket's run records (newest first), read and verified. */
  private ticketRecords(key: string): { path: string; read: JournalRead }[] {
    return (runJournal()?.list(key) ?? []).flatMap((path) => {
      try {
        return [{ path, read: readJournal(path) }];
      } catch {
        return [];
      }
    });
  }

  /**
   * A criterion the checker
   * found unmet is met when it was verified outside the checker: a proof recorded for it (the person's, an AI's with evidence J.O.B.S checked), or J.O.B.S's own
   * proof from this run's record when the checker's only reason is that it could not see the result (criterionProof.ts). Each is said, with who verified it.
   */
  private async withProofs(ctx: RunCtx, key: string, acceptance: readonly string[], targets: readonly { label?: string; root?: string; readFile?: (rel: string) => Promise<string | undefined> }[], committed: { filesChanged: string[]; repos?: { repo: string; filesChanged: string[] }[] }, verdicts: Verdict[]): Promise<Verdict[]> {
    const unmet = verdicts.filter((v) => !v.met);
    if (!unmet.length) return verdicts;
    const indexOf = (acc: string): number => {
      const n = /(\d+)/.exec(acc);
      return n ? Number(n[1]) - 1 : -1;
    };
    const stored = this.proofsNow(ctx, key, acceptance);
    const byAcc = new Map<string, CriterionProof>();
    for (const v of unmet) {
      const p = stored.get(indexOf(v.acc));
      if (p) byAcc.set(v.acc, p);
    }
    const open = unmet.filter((v) => !byAcc.has(v.acc));
    if (open.length) {
      const journal = runJournal();
      const path = journal?.pathOf(key);
      const record = path ? { path, read: readJournal(path) } : undefined;
      const tests: { path: string; content: string }[] = [];
      for (const t of targets) {
        const own = t.label ? (committed.repos?.find((r) => r.repo === t.label)?.filesChanged ?? []) : committed.filesChanged;
        for (const rel of own.filter((f) => isTestPath(f) || isE2ePath(f)).slice(0, 20)) {
          const content = await t.readFile?.(rel).catch(() => undefined);
          if (content !== undefined) tests.push({ path: rel, content });
        }
      }
      let since = ctx.lastWriteAt ?? 0;
      for (const t of targets) since = Math.max(since, await changeTime(t.root ?? '', t.label ? (committed.repos?.find((r) => r.repo === t.label)?.filesChanged ?? []) : committed.filesChanged));
      const auto = autoProofs({ unmet: open.map((v) => ({ acc: v.acc, text: acceptance[indexOf(v.acc)] ?? '', reason: v.reason })), tests, ...(record ? { record } : {}), records: this.ticketRecords(key), since, now: Date.now() });
      const rows = acceptance.map((line) => ({ text: line.replace(/^ACC-\d+:\s*/, '') }));
      for (const a of auto) {
        byAcc.set(a.acc, a.proof);
        criteriaMarks()?.prove(key, rows, a.acc, a.proof);
        journal?.append(key, 'proof', { acc: a.acc, ...a.proof });
      }
    }
    if (!byAcc.size) return verdicts;
    for (const [acc, p] of byAcc) {
      this.deps.trace(`[jobs-devagent] checker: ${acc} counted met: ${proofNote(p)}`);
      emitPhase(ctx.runId, 'checks', { id: `proof:${acc}`, label: `${acc} verified outside the checker`, status: 'done', detail: proofNote(p).slice(0, 300) });
    }
    return verdicts.map((v) => {
      const p = !v.met ? byAcc.get(v.acc) : undefined;
      return p ? { acc: v.acc, met: true, reason: proofNote(p), proof: p } : v;
    });
  }

  /**
   * The plan's follow-ups go to PO mode as local drafts (po/handover.ts; nothing is written to Jira), once per ticket, and a criterion the plan
   * covers ONLY by handovers is met by that hand-off. Without PO drafts in this window (or a project to put them in) the checker's own verdict stands, said why.
   */
  private withHandovers(ctx: RunCtx, key: string, acceptance: readonly string[], verdicts: Verdict[]): Verdict[] {
    return applyHandovers({
      plan: ctx.state?.planStructured ?? ctx.state?.memo?.planStructured,
      key,
      acceptance,
      verdicts,
      port: (this.deps.poHandover ?? poHandover)(),
      trace: this.deps.trace,
      phase: (status, detail) => emitPhase(ctx.runId, 'checks', { id: 'handover', label: 'Hand follow-ups to PO', status, detail }),
    });
  }

  /** R1: one list for producer and judge: the module-level `acceptanceFor` (top of this file's helpers), shared with the in-depth review. */
  private acceptanceFor(key: string, ticket: { title: string; description: string; type?: string }): Promise<string[]> {
    // The criteria the person approved with the plan are the ones the change is judged against, whatever Jira returns before its next read
    const own = this.adopted.get(key.toUpperCase());
    if (own) return Promise.resolve(own);
    return acceptanceFor({ criteria: this.deps.criteria, trace: this.deps.trace }, key, ticket);
  }

  /**
   */
  private async syncWithBase(ctx: RunCtx, key: string): Promise<void> {
    const repos = [{ name: this.primaryName(), git: ctx.git }, ...[...ctx.others].map(([name, o]) => ({ name, git: o.git }))];
    const behind: { name: string; git: PipelineGitPort; base: string; by: number; conflicts: string[] | undefined }[] = [];
    for (const r of repos) {
      const base = await r.git.defaultBranch().catch(() => undefined);
      if (!base || !r.git.commitsAhead) continue;
      const by = await r.git.commitsAhead('HEAD', `origin/${base}`).catch(() => undefined);
      if (!by) continue;
      const conflicts = await r.git.mergeConflicts?.(`origin/${base}`).catch(() => undefined);
      behind.push({ name: r.name, git: r.git, base, by, conflicts });
      this.deps.trace(`[jobs-devagent] setup: ${r.name}: the branch is ${by} commit${by === 1 ? '' : 's'} behind ${base}${conflicts === undefined ? '' : conflicts.length ? `; merging it would conflict in ${conflicts.length} file(s): ${conflicts.slice(0, 8).join(', ')}` : '; it merges cleanly'}`);
    }
    const clean = behind.filter((b) => b.conflicts !== undefined && b.conflicts.length === 0 && b.git.mergeIn);
    if (!clean.length) {
      for (const b of behind.filter((x) => x.conflicts?.length)) this.deps.trace(`[jobs-devagent] setup: ${b.name}: not merged: the conflicts with ${b.base} are for you to settle (in the Dev chat), then run it again`);
      return;
    }
    const lines = behind.map((b) => `${b.name}: ${b.by} commit(s) behind ${b.base}${b.conflicts?.length ? `, conflicts in ${b.conflicts.join(', ')} (not merged: settle them in the Dev chat)` : ''}`);
    const a = await this.askStep(ctx, key, 'git-commit', {
      title: `Merge the base into ${clean.length === 1 ? `the branch in ${clean[0]!.name}` : `${clean.length} repos' branches`} before the work goes on?`,
      detail: `${lines.join('\n')}\n\nA branch behind its base may not merge. This merges the base in, in the run's worktree (your folder is untouched); nothing is pushed now, and the checks run later on the result.`,
      label: 'Merge the base in',
      action: 'git-commit',
      repos: clean.map((b) => ({ repo: b.name, files: [`merge origin/${b.base}`] })),
    }).catch(() => ({ action: 'decline' }) as GateAnswer);
    const chosen = a.action === 'approve' ? clean : a.action === 'approve-subset' ? clean.filter((b) => a.repos.includes(b.name)) : [];
    for (const b of clean) {
      if (!chosen.includes(b)) {
        this.deps.trace(`[jobs-devagent] setup: ${b.name}: left ${b.by} commit(s) behind ${b.base} (not merged)`);
        continue;
      }
      const out = await b.git.mergeIn!(`origin/${b.base}`).catch((err: unknown) => ({ ok: false as const, message: message(err) }));
      this.deps.trace(out.ok ? `[jobs-devagent] setup: ${b.name}: merged ${b.base} into the branch` : `[jobs-devagent] setup: ${b.name}: the merge of ${b.base} did not go through and was undone: ${out.message}`);
    }
  }

  /** The writer: one engine run. A multi-repo ticket guards every other checkout it touches (each on its own ticket branch) before the approval is even asked. */
  private runWriter(
    ctx: RunCtx,
    key: string,
    title: string,
    settings: PipelineSettings,
    extra: WriteExtra,
    branches: Map<string, string>,
  ): Promise<DevAgentResult> {
    const multi = this.deps.repos?.map.multi ? this.deps.repos : undefined;
    return this.deps.engine.run({
      ticketKey: key,
      // The person reviews the diff at Validation (and approves the commit), so the writer does not ask its own "Apply?" first; a proposal
      // with probable secrets is still asked.
      applyApproved: true,
      ...(extra.task ? { task: extra.task } : {}),
      ...(extra.research ? { research: extra.research } : {}),
      ...(extra.plan ? { plan: extra.plan } : {}),
      ...(ctx.worktree ? { cwd: ctx.root } : {}),
      // This run's own repo map (none with one repo), never the window's: an edit of this run's repo lands in its worktree.
      repoMap: multi?.map ?? null,
      ...(extra.files ? { files: extra.files } : {}),
      ...(extra.requireFiles ? { requireFiles: true } : {}),
      ...(extra.lane ? { lane: extra.lane } : {}),
      ...(extra.slot ? { slot: extra.slot } : {}),
      ...(extra.protectedFiles?.length ? { protectedFiles: extra.protectedFiles } : {}),
      ...(extra.repoFiles && extra.repoFiles.length > 0 ? { repoFiles: extra.repoFiles } : {}),
      ...(ctx.others.size > 0 ? { repoRoots: Object.fromEntries([...ctx.others].map(([repo, o]) => [repo, o.root])) } : {}),
      ...(multi ? { beforeApply: (touched: RepoEntry[]) => this.guardRepos(ctx, multi, touched, key, title, settings, branches) } : {}),
    });
  }

  /** The Commit & Push question: ONE question for the commit and the push, across every repo ("Commit and push N files in R repos?"). Without a publish step, or for work
   * the checks could not prove, it is only the commit. */
  private askCommitPush(ctx: RunCtx, key: string, preps: CommitPrep[], single: boolean, opts: { push: boolean; note?: string; changed: ChangeFile[]; tests?: string; weakened?: string; consent?: PushConsent; personal?: string }): Promise<GateAnswer> {
    const stat = new Map(opts.changed.map((f) => [`${f.repo ?? ''}\u0000${f.path}`, f]));
    const line = (label: string | undefined, file: string): string => {
      const s = stat.get(`${label ?? ''}\u0000${file}`);
      return s ? `${file} (+${s.added} -${s.removed})` : file;
    };
    const repos = preps.map((p) => ({ repo: p.label ?? this.primaryName(), files: p.files.map((f) => line(p.label, f)) }));
    const message = preps[0]!.commitMessage;
    const total = preps.reduce((n, p) => n + p.files.length, 0);
    const verb = opts.push ? `commit and push` : `commit`;
    const caveat = opts.push && opts.note ? `Not verified: ${opts.note}. Every check passed; Commit and push pushes it as it is, on your word, and the pull request lists each criterion as the checker saw it. ` : '';
    const after = opts.push
      ? caveat + 'After the commit J.O.B.S pushes each branch (the repositories\' pre-push hooks run, nothing is forced), then asks once to open the pull request. It never merges.'
      : `Nothing is pushed${opts.note ? ` (not verified: ${opts.note})` : ''}.`;
    const hooks = single ? "Your repository's commit hooks run, and if one rejects the commit it goes back to Development; nothing is bypassed." : "Each repository's own commit hooks run, and if one rejects the commit it goes back to Development; nothing is bypassed.";
    const sections = preps
      .map((p) => {
        const shown = p.files.slice(0, MAX_FILES_SHOWN).map((f) => line(p.label, f)).join('\n');
        const more = p.files.length > MAX_FILES_SHOWN ? `\n... and ${p.files.length - MAX_FILES_SHOWN} more` : '';
        return `${p.label ? `${p.label} (${p.branch}), ` : `${p.branch}, `}${p.files.length} file(s):\n${shown}${more}`;
      })
      .join('\n\n');
    const weakened = opts.weakened ? `This change weakens or removes tests (J.O.B.S never does that on its own; approve only if you mean it):\n${opts.weakened}\n\n` : '';
    const consent = opts.consent ? opts.consent.text + String.fromCharCode(10, 10) : '';
    return this.askStep(ctx, key, 'commit-push', {
      title: `J.O.B.S: ${verb} ${total} file${total === 1 ? '' : 's'} in ${preps.length} repo${preps.length === 1 ? '' : 's'}${single ? ` (${preps[0]!.branch})` : ` (${preps.map((p) => p.label).join(', ')})`}?`,
      detail: `${weakened}${consent}Message:\n${message}\n\n${sections}\n\n${opts.tests ? `Tests: unit tests; ${opts.tests}.\n\n` : ''}${hooks} ${after} Answer in chat to send the work back to Development, or to ${opts.push ? 'push only some repos' : 'commit only some repos'}.`,
      label: opts.push ? 'Commit and push' : 'Commit',
      action: 'git-commit',
      repos,
      ...(opts.weakened ? { guard: 'weakens or removes a test' } : {}),
      // B8b M6: a workflow or a destructive migration adds its own guard (joined with the weakening one when both apply).
      ...(opts.consent?.guard ? { guard: [opts.weakened ? 'weakens or removes a test' : '', opts.consent.guard].filter(Boolean).join('; ') } : {}),
      // A push of
      // work that is not verified is the person's to answer, so autonomy never takes it
      ...(opts.personal && !opts.weakened && !opts.consent?.guard ? { guard: opts.personal } : {}),
    });
  }

  /** One pipeline question (a gate). A UI that knows gates gets the structured version; any other gets a plain Yes / No. */
  private async askStep(
    ctx: RunCtx,
    key: string,
    step: GateStep,
    q: { title: string; detail: string; label: string; action: ApprovalAction; repos: GateRepo[]; guard?: string; dispute?: DisputeAsk; checklist?: ChecklistItem[] },
  ): Promise<GateAnswer> {
    const ui = this.deps.ui;
    const meta: ApprovalMeta = { action: q.action, subject: key, ...(q.guard ? { guard: q.guard } : {}), gate: { runId: ctx.runId, step, repos: q.repos, ...(q.dispute ? { dispute: q.dispute } : {}), ...(q.checklist?.length ? { checklist: q.checklist } : {}) } };
    const answer: GateAnswer = ui.confirmGate
      ? await ui.confirmGate(q.title, q.detail, q.label, meta)
      : (await ui.confirm(q.title, q.detail, q.label, { action: q.action, subject: key, ...(q.guard ? { guard: q.guard } : {}) })) ? { action: 'approve' } : { action: 'decline' };
    // The question was replaced (a re-plan, another repository, adopted work), not declined by the person: the run ends quietly.
    const replaced = answer.action === 'decline' ? this.deps.gates?.replacedReason(ctx.runId) : undefined;
    if (replaced) throw new RunReplaced(replaced);
    return answer;
  }

  /**
   * `jobs.git.commitMessage` when the person set one; with the default, the shape the repo's own ticket commits use
   * (`[ABC-1] - ...`), read from `git log`; else the default.
   */
  private async commitTemplate(git: PipelineGitPort, key: string, configured: string): Promise<string> {
    const set = configured.trim();
    if (set && set !== DEFAULT_COMMIT_MESSAGE) return set;
    const learned = commitShapeOf((await git.recentSubjects?.().catch(() => undefined)) ?? [], key);
    // The history's subjects may be pull request merges, which never ran the repository's commit-msg hook
    // (`[ABC-1] - ...`): a learned shape the hook would refuse gives way to the default, which the hook rule then fits.
    const rule = huskyCommitPattern(await git.commitMsgHook?.().catch(() => undefined));
    if (learned && rule && !rule.test(renderCommitMessage(learned, key, 'Change the thing'))) {
      this.deps.trace(`[jobs-devagent] commit message: the history's shape ${learned} does not pass the repo's commit-msg hook (${rule.source}), so it is not used`);
      return DEFAULT_COMMIT_MESSAGE;
    }
    if (learned && learned !== DEFAULT_COMMIT_MESSAGE) this.deps.trace(`[jobs-devagent] commit message: the repo's own shape, from its history: ${learned}`);
    return learned ?? DEFAULT_COMMIT_MESSAGE;
  }

  /** Steps 3 and 3b for ONE checkout: the secret checks. Nothing is staged or committed here. */
  private async prepareCommit(
    target: { git: PipelineGitPort; branch: string; label?: string },
    key: string,
    title: string,
    settings: PipelineSettings,
    written: Extract<DevAgentResult, { kind: 'applied' }>,
    ownFiles: string[],
    committedOk = false,
    type?: string,
  ): Promise<{ stop: PipelineLocalResult } | { prep: CommitPrep }> {
    const { sidecar } = this.deps;
    const git = target.git;
    const at = target.label ? ` in ${target.label}` : '';

    // 3. A failed result stays uncommitted: a probable secret is never committed.
    const status = await git.statusPaths().catch(() => [] as string[]);
    const files = status.length > 0 ? status : ownFiles;
    if (written.secrets) {
      return {
        stop: {
          ...(await this.secretReport()),
          kind: 'uncommitted',
          reason: `${written.secrets.count} probable secret(s) (${written.secrets.labels.join(', ')}) are in the edits, so nothing was committed. Remove them in the working tree, then run it again.`,
          files,
        },
      };
    }
    if (status.length === 0) {
      // Work committed outside the pipeline (adopted, or resumed with its commits): nothing new to commit, its local commits are pushed as they are.
      const onBranch = committedOk ? await git.filesChanged().catch(() => [] as string[]) : [];
      if (onBranch.length > 0 && (await git.branchDiff().catch(() => '')).trim()) {
        return { prep: { target, files: onBranch, at, ...(target.label ? { label: target.label } : {}), branch: target.branch, title, commitMessage: `(nothing new to commit: the local commit(s) already on ${target.branch} are pushed as they are)`, committed: true } };
      }
      return { stop: { kind: 'uncommitted', reason: `git shows nothing changed in the working tree${at}, so there is nothing to commit.`, files: [] } };
    }

    // 3b. Before anything is staged: no new secret-named file, and no probable secret in what `git add -A` would stage.
    const blocked = await git.blockedFiles().catch(() => [] as string[]);
    if (blocked.length > 0) return { stop: { kind: 'uncommitted', reason: `${target.label ? `${target.label}: ` : ''}${blockedFilesMessage(blocked)}`, files, ...(await this.secretReport()) } };
    const pending = await git.pendingDiff().catch(() => '');
    const pendingScan = pending ? await sidecar.request<ScanAnswer>('review/scanSecrets', { diff: pending }).catch(() => undefined) : undefined;
    if (pendingScan?.found) {
      return {
        stop: {
          ...(await this.secretReport()),
          kind: 'uncommitted',
          reason: `${pendingScan.count} probable secret(s) (${pendingScan.labels.join(', ')}) are in what would be staged${at}, so nothing was committed. Remove them in the working tree, then run it again.`,
          files,
        },
      };
    }
    const template = await this.commitTemplate(git, key, settings.commitMessage);
    const headline = commitHeadline(title, type, template);
    const rendered = renderCommitMessage(template, key, headline);
    const commitMessage = fitCommitMessage(rendered, key, headline, huskyCommitPattern(await git.commitMsgHook?.().catch(() => undefined)));
    if (commitMessage !== rendered) this.deps.trace(`[jobs-devagent] commit message fitted to the repo's commit-msg hook${at}: ${commitMessage}`);
    return { prep: { target, files, at, ...(target.label ? { label: target.label } : {}), branch: target.branch, title, commitMessage } };
  }

  /** Steps 5 and 6 for ONE checkout, after the commit was approved: the commit (hooks run) and what the branch changed. */
  private async runCommit(p: CommitPrep, written: Extract<DevAgentResult, { kind: 'applied' }>): Promise<PipelineLocalResult> {
    const { sidecar } = this.deps;
    const git = p.target.git;
    const { files, at, commitMessage } = p;

    // 5. Commit. Hooks run; a rejection fails the step with the hook's message. the local commits of adopted work are kept as they are.
    const done: CommitResult = p.committed ? { ok: true, sha: (await git.shortHead?.().catch(() => undefined)) ?? 'HEAD' } : await git.commit(commitMessage);
    if (!done.ok) {
      this.deps.trace('[jobs-devagent] pipeline commit rejected');
      let incidentReport: string | undefined;
      try {
        incidentReport = (await sidecar.request<{ incidentReport?: string | null }>('devagent/commitFailed', { storagePath: this.deps.storagePath })).incidentReport ?? undefined;
      } catch {
        // The report is best effort; the failure itself is already shown with the hook's words.
      }
      return { kind: 'commit_failed', hook: p.target.label ? `${p.target.label}:\n${done.message}` : done.message, files, ...(incidentReport ? { incidentReport } : {}) };
    }

    // 6. What the branch changed comes from git, never from this run's memory (J8), and its diff is scanned.
    const filesChanged = await git.filesChanged().catch(() => files);
    const diff = await git.branchDiff().catch(() => '');
    const scan = diff ? await sidecar.request<ScanAnswer>('review/scanSecrets', { diff }).catch(() => undefined) : undefined;
    this.deps.trace(p.committed ? `[jobs-devagent] pipeline kept the local commit(s) made outside the pipeline (HEAD ${done.sha}), ${filesChanged.length} file(s) changed on the branch${at}` : `[jobs-devagent] pipeline committed ${done.sha}, ${filesChanged.length} file(s) changed on the branch${at}`);
    return {
      kind: 'committed',
      branch: p.branch,
      sha: done.sha,
      message: commitMessage,
      title: p.title,
      summary: written.summary,
      filesChanged,
      ...(scan?.found ? { secrets: { count: scan.count, labels: scan.labels } } : {}),
    };
  }

  // ---- a ticket across several repos

  /** Each other checkout the edits touch must be on a ticket branch (not detached, not the default or a protected one). */
  private async guardRepos(ctx: RunCtx, multi: MultiRepo, touched: RepoEntry[], key: string, title: string, settings: PipelineSettings, branches: Map<string, string>): Promise<string | { roots: Record<string, string> } | undefined> {
    const roots: Record<string, string> = {};
    const wts = this.deps.worktrees;
    for (const entry of touched) {
      const port = multi.others.find((o) => o.entry.name === entry.name);
      if (!port) return `Nothing was written: ${entry.name} has no checkout this run can use.`;
      // This repo's own worktree, made the first time an edit touches it.
      let git: PipelineGitPort = port.git;
      if (wts) {
        if (!ctx.others.has(entry.name)) {
          if (!isWorktreeGit(port.git)) return `Nothing was written: ${entry.name} has a git that cannot make worktrees.`;
          const made = await this.makeWorktree(port.git, wts, entry.root, entry.name, entry.name, key, title, settings);
          if (!made.ok) return made.reason;
          ctx.others.set(entry.name, { git: made.git, root: made.path, branch: made.branch, originGit: port.git, originRoot: entry.root });
          this.recordWorktrees(ctx);
        }
        const o = ctx.others.get(entry.name)!;
        git = o.git;
        roots[entry.name] = o.root;
      } else {
        const setup = await this.setupRepo(port.git, entry.name, key, title, settings);
        if (!setup.ok) return setup.reason;
      }
      let guard;
      try {
        guard = await checkTicketBranch(git, async () => (await this.deps.sidecar.request<{ branch?: string }>('adhoc/branchName', { key, title, pattern: settings.branchPattern })).branch, settings.protectedBranches);
      } catch (err) {
        return `Nothing was written: could not read the branch of ${entry.name}: ${message(err)}`;
      }
      if (!guard.ok) {
        this.deps.trace('[jobs-devagent] pipeline refused branch');
        return `${entry.name}: ${guard.reason}`;
      }
      branches.set(entry.name, guard.branch);
    }
    return Object.keys(roots).length > 0 ? { roots } : undefined;
  }

  private primaryName(): string {
    return this.deps.repos?.map.primary.name ?? 'this repo';
  }

  /** Each repository of the run with its E2E setup (none: an empty list), named as a person knows it (a single repo by its folder). */
  /** Every repository of the run and its checkout: the primary first. */
  /** A checkout's files for check detection (checkTools.ts), through the same reader the E2E look-up uses. */
  private toolFilesOf(root: string): ToolFiles {
    const fs = this.deps.e2eFs ?? nodeE2eFs;
    return {
      has: async (rel) => (await fs.isDir(join(root, rel))) || (await fs.read(join(root, rel))) !== undefined,
      read: (rel) => fs.read(join(root, rel)),
      list: (rel) => fs.list(rel ? join(root, rel) : root),
    };
  }

  private e2eRoots(ctx: RunCtx): { repo: string; root: string }[] {
    const multi = this.deps.repos?.map.multi ? this.deps.repos : undefined;
    const roots: { repo: string; root: string }[] = [{ repo: multi ? this.primaryName() : basename(this.baseRoot() || ctx.root) || this.primaryName(), root: ctx.root }];
    for (const o of multi?.others ?? []) roots.push({ repo: o.entry.name, root: ctx.others.get(o.entry.name)?.root ?? o.entry.root });
    return roots;
  }

  /** One entry per repo of a committed result; a single-repo result is the primary alone. */
  private outcomesOf(c: { repos?: RepoOutcome[]; branch: string; sha: string; message: string; filesChanged: string[] }): RepoOutcome[] {
    return c.repos ?? [{ repo: this.primaryName(), branch: c.branch, sha: c.sha, message: c.message, filesChanged: c.filesChanged }];
  }

  /** The `committed` result for several repos: the first repo's fields, every repo's files labelled, and the per-repo list. */
  private committedFrom(outcomes: RepoOutcome[], title: string, summary: string, secrets?: { count: number; labels: string[] }): Extract<PipelineLocalResult, { kind: 'committed' }> {
    const first = outcomes[0]!;
    return {
      kind: 'committed',
      branch: first.branch,
      sha: first.sha,
      message: first.message,
      title,
      summary,
      filesChanged: outcomes.flatMap((o) => o.filesChanged.map((f) => `${o.repo}: ${f}`)),
      repos: outcomes,
      ...(secrets ? { secrets } : {}),
    };
  }

  /** A later repo that did not commit: say which repos already did, so nothing is a surprise on the branches. */
  private withEarlier(r: PipelineLocalResult, outcomes: RepoOutcome[]): PipelineLocalResult {
    if (outcomes.length === 0) return r;
    const note = `Already committed (not pushed): ${outcomes.map((o) => `${o.repo} ${o.sha} on ${o.branch}`).join('; ')}.`;
    if (r.kind === 'uncommitted') return { ...r, reason: `${r.reason} ${note}` };
    if (r.kind === 'commit_failed') return { ...r, hook: `${r.hook}\n${note}` };
    return r;
  }

  /** The checkouts the post-commit stage runs in: the one repo (labelled by nothing), or every touched repo of a multi-repo ticket. */
  private targetsOf(
    ctx: RunCtx,
    committed: Extract<PipelineLocalResult, { kind: 'committed' }>,
    checks: PostCommitChecks,
  ): { label?: string; root: string; git?: WtGit; commands: () => Promise<RepoCommands>; readFile?: (rel: string) => Promise<string | undefined> }[] {
    // The primary: the run's own folder (its worktree, or the checkout it was given).
    const primary = (label?: string) => ({
      ...(label ? { label } : {}),
      root: ctx.root,
      // A file put back was clean before the checks ran: only what they just wrote is undone.
      ...(ctx.worktree ? { git: ctx.worktree.git } : isWorktreeGit(ctx.git) ? { git: ctx.git } : {}),
      commands: () => this.withEnvSuites(checks.commands(ctx.root), label),
      ...(checks.readFile ? { readFile: (rel: string) => checks.readFile!(rel, ctx.root) } : {}),
    });
    if (!committed.repos) return [primary()];
    const multi = this.deps.repos;
    const out: { label?: string; root: string; git?: WtGit; commands: () => Promise<RepoCommands>; readFile?: (rel: string) => Promise<string | undefined> }[] = [];
    for (const o of committed.repos) {
      if (o.repo === this.primaryName()) {
        out.push(primary(o.repo));
        continue;
      }
      const port = multi?.others.find((x) => x.entry.name === o.repo);
      if (!port) continue;
      const root = ctx.others.get(o.repo)?.root ?? port.entry.root;
      const git = ctx.others.get(o.repo)?.git;
      out.push({ label: o.repo, root, ...(git ? { git } : {}), commands: () => this.withEnvSuites(port.commands(root), o.repo), ...(port.readFile ? { readFile: (rel: string) => port.readFile!(rel, root) } : {}) });
    }
    return out;
  }

  /** Push and a pull request per repo, each behind its own approval, only now that EVERY repo verified (see publish.ts). */
  private async publishMany(ctx: RunCtx, local: VerifiedResult, publish: PublishDeps, key: string, pushApproval: PushApproval): Promise<PipelineLocalResult | { revise: string }> {
    const { ui, sidecar, storagePath, trace } = this.deps;
    const git = ctx.git;
    const repos = local.repos ?? [];
    const multi = this.deps.repos;
    const deliveries: RepoDelivery[] = [];
    for (const o of repos) {
      const isPrimary = o.repo === this.primaryName();
      const port = isPrimary ? undefined : multi?.others.find((x) => x.entry.name === o.repo);
      const wt = isPrimary ? undefined : ctx.others.get(o.repo);
      deliveries.push({
        repo: o.repo,
        git: isPrimary ? git : (wt?.git ?? port?.git ?? git),
        ghRepo: isPrimary ? publish.repo : (port?.ghRepo ?? publish.repo),
        cwd: isPrimary ? (ctx.worktree ? ctx.root : publish.cwd) : (wt?.root ?? port?.entry.root),
        facts: { key, title: local.title, summary: local.summary, branch: o.branch, sha: o.sha, message: o.message, filesChanged: o.filesChanged, commands: local.commands, verdicts: local.verdicts, ...(local.unverified ? { unverified: local.unverified } : {}), ...this.notesOf(ctx, local.docs, o.filesChanged), ...(ctx.accountable?.length ? { accountable: ctx.accountable } : {}), ...(ctx.beyond?.length ? { beyond: ctx.beyond.filter((b) => b.files.some((f) => (/^([^:]+):/.exec(f)?.[1] ?? this.primaryName()) === o.repo)) } : {}), ...(ctx.proof ? { evidence: { suites: ctx.proof.suites.filter((x) => (x.repo ?? this.primaryName()) === o.repo), prepared: ctx.proof.prepared, artifacts: ctx.proof.artifacts.filter((x) => (x.repo ?? this.primaryName()) === o.repo) } } : {}) },
      });
    }
    const done = await deliverMany({ ui, sidecar, storagePath, trace, runId: ctx.runId, pushApproval, protectedBranches: this.deps.settings().protectedBranches, publish }, deliveries);
    if (done.kind === 'revise') return { revise: done.instructions };
    if (done.kind === 'delivered') {
      const withUrls = repos.map((o) => {
        const d = done.results.find((x) => x.repo === o.repo);
        return d ? { ...o, prUrl: d.prUrl, reused: d.reused } : o;
      });
      const first = withUrls.find((o) => o.prUrl) ?? withUrls[0]!;
      await this.keepProof(ctx, key, local, withUrls.map((o) => o.prUrl).filter(Boolean).join(', ') || undefined);
      return { kind: 'delivered', branch: local.branch, sha: local.sha, message: local.message, filesChanged: local.filesChanged, commands: local.commands, verdicts: local.verdicts, retries: local.retries, prUrl: first.prUrl ?? '', reused: first.reused ?? false, repos: withUrls, ...(done.notPushed ? { notPushed: done.notPushed } : {}), ...(done.noPr ? { noPr: done.noPr } : {}), ...(local.docs ? { docs: local.docs } : {}), ...(local.unverified ? { unverified: local.unverified } : {}) };
    }
    if (done.kind === 'not_delivered') return { ...local, notDelivered: done.reason };
    return { kind: 'delivery_failed', step: done.step, branch: local.branch, sha: local.sha, filesChanged: local.filesChanged, detail: done.detail, pushed: done.pushed, repos, ...(done.incidentReport ? { incidentReport: done.incidentReport } : {}) };
  }
}

const clipText = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max)}\n... (the rest is in the plan file)`);

/** The Tests step's instruction to the writer: tests for every acceptance criterion of the change, in the repo's own setup. the unit tests always;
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
function reposText(repos: RepoOutcome[]): string {
  return repos.map((o) => `${o.repo} ${o.sha} on ${o.branch} ("${o.message}")`).join(', ');
}

/** a run that stopped short of its goal for a reason J.O.B.S cannot settle (a setup stop, a writer with no edits, a hook, checks,
 * the push or the PR) is the person's to decide: its row is Needs you until they answer and the run goes on. The text says why. `undefined` for a run
 * that finished (committed, verified, delivered) and for a stop that WAS the person's decision ("You declined ..."). */
export function stopNeedsYou(r: PipelineLocalResult): string | undefined {
  if (r.kind === 'committed' || r.kind === 'verified' || r.kind === 'delivered') return undefined;
  if (r.kind === 'uncommitted' && /^You declined\b/.test(r.reason)) return undefined;
  if (r.kind === 'uncommitted' && r.reason.startsWith(REPLACED_PREFIX)) return undefined; // The run that replaced it carries the row on
  return pipelineResultText(r);
}

/** Plain text for the command log and the notification. */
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
      return `verified. ${committed} Passed: ${r.commands.join(', ')}. ${criteriaMet(r.verdicts, r.unverified)}.${fixes} No probable secrets in the branch diff.${docs}${where}`;
    }
    case 'delivered': {
      const fixes = r.retries > 0 ? ` It took ${r.retries} writer retr${r.retries === 1 ? 'y' : 'ies'}.` : '';
      if (r.repos) {
        const prs = r.repos.map((o) => `${o.repo}: ${o.prUrl ?? 'no pull request'}${o.reused ? ' (an open one was reused)' : ''}`).join('; ');
        return `delivered. Verified ${reposText(r.repos)}: ${criteriaMet(r.verdicts, r.unverified, false)}, passed: ${r.commands.join(', ')}.${fixes} ${r.notPushed || r.noPr ? 'Pushed with a pull request' : 'Pushed in every repo, with a pull request each'}: ${prs}${r.notPushed ? ` Not pushed (committed on ${r.notPushed.length === 1 ? 'its' : 'their'} branch): ${r.notPushed.join(', ')}.` : ''}${r.noPr ? ` Pushed without a pull request: ${r.noPr.join(', ')}.` : ''}${r.docs ? ` ${r.docs}` : ''} Not merged: J.O.B.S never merges.`;
      }
      return `delivered. Verified ${r.sha} on ${r.branch} ("${r.message}"): ${criteriaMet(r.verdicts, r.unverified, false)}, passed: ${r.commands.join(', ')}.${fixes} Pushed, and ${r.reused ? 'the open pull request was reused' : 'a pull request was opened'}: ${r.prUrl}${r.docs ? ` ${r.docs}` : ''} Not merged: J.O.B.S never merges.`;
    }
    case 'delivery_failed': {
      const what = r.step === 'pr' ? 'the pull request' : r.step === 'push' ? 'the push' : 'the push (a guard refused it)';
      const kept = r.step === 'pr' ? `${r.branch} is pushed` : `The verified work stays committed on ${r.branch}, not pushed`;
      if (r.repos) return `Verified ${reposText(r.repos)}, but ${what} failed. ${r.pushed ? 'Some branches may already be pushed (the detail says which)' : 'Nothing was pushed'}; the verified work stays committed.\n${r.detail}${r.incidentReport ? `\nA breakage report was written to ${r.incidentReport}.` : ''}`;
      return `Verified ${r.sha} on ${r.branch}, but ${what} failed. ${kept}.\n${r.detail}${r.incidentReport ? `\nA breakage report was written to ${r.incidentReport}.` : ''}`;
    }
    case 'checks_failed': {
      const what = r.stage === 'tests' ? "the repository's typecheck or test command" : 'the acceptance check';
      const rounds = r.retries + (r.testRounds ?? 0);
      const after = rounds === 0 ? 'with no writer round (the writer said it had nothing more to change)' : `after ${rounds} writer round${rounds === 1 ? '' : 's'}${r.testRounds ? ` (${r.testRounds} in Tests, ${r.retries} in Checks)` : ''}`;
      return `The change is not verified: ${what} still failed ${after}. The work stays in the run's worktree on ${r.branch}, uncommitted, for you to look at. Nothing is committed or pushed.\n${r.detail}${r.incidentReport ? `\nA breakage report was written to ${r.incidentReport}.` : ''}`;
    }
  }
}

/** A criterion that names an end-to-end spec (a `cypress/`, `e2e/` path, a `.cy.` / `.e2e.` file) or an E2E run. */
/** When the change's files in `root` were last written (0 when none can be read): a suite that passed after it ran on this same change. */
/** What the push question and the pull request say when the host has no reviewer, so Self-Review did not run. */
export const NO_REVIEWER_NOTE = 'Self-Review not run (no reviewer in this host)';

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
