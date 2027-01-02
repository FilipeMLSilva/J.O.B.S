// J5/J8, reshaped by Stage M: the Dev pipeline's local writer, as nine milestones. The standalone developer agent (../engine.ts) edits the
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
import type { DevAgentResult } from '../engine.js';
import { resolvedSubPlans } from './developer.js';
import { isTestPath } from '../../knowledge/languages.js';
import { entryCap, newLoop, SELF_REVIEW_MAX_ROUNDS, type SelfLoopState } from './selfLoop.js';
import { embedOrder, embedRank } from '../../review/input.js';
import { criteriaMarks, proofNote, type CriterionProof } from '../../acceptance/marks.js';
import { testWeakenings, weakeningLines } from './testWeakening.js';
import { verifyRebuttal, type Citation } from './selfReviewEvidence.js';
import { hookKind } from './messages.js';
import { NO_REVIEWER_NOTE, writeNotReached, type PushApproval } from './publish.js';
import { closedUnanswered } from '../../autonomy/approvals.js';
import { type ChecklistItem, type GateAnswer } from './gates.js';
import { validationBrief } from './validationBrief.js';
import type { RunStep } from '../../cockpit/ledger.js';
import { NONE_SKIPPED } from '../../autonomy/perGate.js';
import { STEP_DEFS } from './steps.js';
import { retainDelivered } from './runMemory.js';
import { bindRun, emitPhase, filesLine, openBehind } from './progress.js';
import { pushConsent } from './pushConsent.js';
import { crossRepoLinks, deriveThresholds, detectTrigger, escalation } from '../conductor/lane.js';
import { findingLine, type SelfReviewFinding } from './selfReview.js';
import { detectE2e, e2eLine, type E2eSetup } from './e2e.js';
import { isE2ePath } from './checkTools.js';
import { PROCEED_UNVERIFIED, TEST_MANUALLY } from './gateOptions.js';
import { weighUnverified } from './testingAgent.js';
import { findBeyond } from './beyond.js';
import { MANUAL_HEADING } from '../../cockpit/gateApprove.js';
import { recordPersonDecision } from './personDecisions.js';
import { type RunCtx, type PipelineRunInput, RunReplaced, REPLACED_PREFIX, type RunState, type Applied, type VerifiedResult, heldSummary, type Phase, FLOW_EDGES, type TestsLoop, newTestsLoop, AFTER_REVIEW, RESUMABLE, type WriteExtra, type CommitPrep, MAX_REVISE_ROUNDS, MAX_ACTION_RETURNS, MAX_FIX_RETRIES, type VerificationState, verificationState, weakerState, DOCS_NOT_UPDATED, WAITING, type Verdict, type RepoOutcome, type PipelineLocalResult, MAX_DIFF_SHOWN, ALREADY_DONE, testsTask } from './sessionParts.js';
import { SessionDelivery } from './sessionDelivery.js';
import { cutWords, MILESTONES, partDef, type Milestone } from '../../flows/lines.js';

export { SELF_REVIEW_MAX_ROUNDS };
export { embedRank, embedOrder };
export { NO_REVIEWER_NOTE };
export { REPLACED_PREFIX, applyHandovers, heldSummary, FLOW_EDGES, AFTER_REVIEW, flowShortcuts, MAX_REVISE_ROUNDS, MAX_ACTION_RETURNS, MAX_FIX_RETRIES, MAX_TEST_ROUNDS, prNotes, acceptanceFor, loopSuggestion, failureGist, NO_CHANGE_ON_RED, ALREADY_DONE, testsTask, stopNeedsYou, pipelineResultText, changeTime, isE2eCriterion } from './sessionParts.js';
export type { PipelineSidecar, PipelineSettings, CheckoutAccess, PostCommitChecks, WorktreeSupport, PipelineRunInput, Phase, FlowEdge, WriteExtra, WriterStep, WriterRequest, WriterFn, MultiRepo, Verdict, PipelineSessionDeps, RepoOutcome, PipelineLocalResult } from './sessionParts.js';

let runSeq = 0;

/** Where each phase of the loop stands in the run, and the milestone that is behind once it is left. */
const PLACE: Readonly<Record<Phase, { at: number; is: Milestone }>> = {
  development: { at: 0, is: 'development' }, tests: { at: 1, is: 'tests' }, 'self-review': { at: 2, is: 'self-review' }, checks: { at: 3, is: 'checks' }, validation: { at: 3, is: 'checks' }, docs: { at: 4, is: 'docs' }, ship: { at: 5, is: 'commit-push' },
};

export class PipelineSession extends SessionDelivery {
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
    // Stage M (M-4 seam): `emitPhase(runId, ...)` writes through this run's recorder until the run ends.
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

  private async runInCtx(ctx: RunCtx, input: { ticketKey: string }): Promise<PipelineLocalResult> {
    const key = input.ticketKey.trim();
    try {
      ctx.recipe = await this.deps.recipe?.(key);
    } catch (err) {
      this.deps.trace(`[jobs-devagent] its flow could not be read, so this run goes the original way: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (ctx.recipe?.without.length) this.deps.trace(`[jobs-devagent] left out in your flow "${ctx.recipe.name}": ${ctx.recipe.without.join(', ')}`);
    if (ctx.recipe?.until) this.deps.trace(`[jobs-devagent] your flow "${ctx.recipe.name}" ends after ${partDef(`dev.${ctx.recipe.until}`)!.name}`);
    const prep = await this.prepare(ctx, input);
    let result: PipelineLocalResult;
    if ('result' in prep) result = prep.result;
    else {
      const early = (await this.between(ctx, key, 'research')) ?? this.endOf(ctx, 'planning');
      const planned = early ? { stop: early } : await this.planStep(ctx, prep.st, prep.first);
      const late = 'stop' in planned ? undefined : (await this.between(ctx, key, 'planning')) ?? this.endOf(ctx, 'development');
      result = 'stop' in planned ? planned.stop : (late ?? (await this.workflow(ctx, prep.st, prep.first)));
    }
    if (result.kind === 'delivered') await this.between(ctx, key, 'pr');
    // Every run leaves a `submission.md`: one that never reached the push says why.
    const publish = this.deps.publish;
    if (publish && !ctx.reachedPublish) await writeNotReached(publish, this.deps.storagePath, key, result.kind);
    return result;
  }

  /** The flow of this run has no step from `next` on: it ends, as it should, with its work kept. */
  private endOf(ctx: RunCtx, next: Milestone, files: string[] = []): PipelineLocalResult | undefined {
    const until = ctx.recipe?.until;
    if (!until || MILESTONES.indexOf(next) <= MILESTONES.indexOf(until)) return undefined;
    const name = partDef(`dev.${until}`)!.name;
    return { kind: 'uncommitted', ended: true, reason: `Your flow "${ctx.recipe!.name}" ends after ${name}. ${files.length ? 'The change stays in the run\'s worktree, not committed.' : 'Nothing was written.'}`, files };
  }

  /**
   * What the person put after a milestone, once a run. A notice never holds the run. A question is theirs alone (no autonomy switch answers it): yes goes
   * on, words go to Development with the next round, anything else ends the run with its work kept.
   */
  private async between(ctx: RunCtx, key: string, done: Milestone, files: string[] = []): Promise<PipelineLocalResult | undefined> {
    const extras = ctx.recipe?.after[done] ?? [];
    const was = (ctx.passed ??= new Set());
    if (was.has(done)) return undefined;
    was.add(done);
    for (const x of extras) {
      if (x.use !== 'ask.go-on') {
        await this.deps.tell?.(x, key, ctx.runId).catch((err: unknown) => this.deps.trace(`[jobs-devagent] your notice after ${done} could not be shown: ${err instanceof Error ? err.message : String(err)}`));
        continue;
      }
      const a = await this.askStep(ctx, key, 'own-question', {
        title: `${x.text} (${key})`,
        detail: `You put this question after ${done} in your flow "${ctx.recipe!.name}".\n\n- **Go on**: the run goes on.\n- **Send back with instructions**: your words go to Development.\n- **Stop**: the run ends here, and its work stays on this PC.`,
        label: 'Go on',
        action: 'own-question',
        repos: [],
      });
      if (a.action === 'approve' || a.action === 'approve-subset') continue;
      if (a.action === 'revise') {
        // before Development began, they join what the run was started for (review comments, say); later that is written already
        ctx.task = ctx.task && (done === 'research' || done === 'planning') ? `${ctx.task}\n\n${a.instructions}` : a.instructions;
        return undefined;
      }
      return { kind: 'uncommitted', reason: `The run ended at your question after ${done} ("${x.text}"). Its work stays in the run's worktree, uncommitted.`, files };
    }
    return undefined;
  }

  /** Development to the pull request. Nothing is committed before the Commit & Push question; every fix round edits the worktree. */
  private async workflow(ctx: RunCtx, st: RunState, first: WriteExtra): Promise<PipelineLocalResult> {
    const { key, ticket, research } = st;
    const publish = this.deps.publish;
    let extra: WriteExtra = first;
    let written: Applied | undefined;
    let verification: { commands: string[]; verdicts: Verdict[]; unverified?: string } | undefined;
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
    /** A held change Development never finished: it is written over, and stays part of the change. */
    let unfinished: Applied | undefined;
    if (ctx.task) extra = { ...extra, task: ctx.task };
    /** Words already given to the writer. */
    let taskTaken = ctx.task;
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
      // Complete only when Development said it finished. A memory from before that field: one sub-plan is taken as complete, as then. A change committed on the branch is complete.
      const plan = st.planStructured ?? st.memo?.planStructured;
      const complete = held?.committed === true || (st.memo?.developed ?? !(plan && resolvedSubPlans(plan).length > 1));
      if (held && !testsOnly && !complete) {
        unfinished = held.applied;
        this.deps.trace(`[jobs-devagent] resume: Development did not finish on the ${held.applied.files.length} changed file(s) in the worktree; it runs again over them`);
      }
      if (held && !testsOnly && complete) {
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
          suggested: `Fix each open finding below with a targeted change. Every file a finding names is part of this change: edit it (restore it from the base branch where the finding says it was removed or deleted). Change nothing else.\n${open.slice(0, 2500)}`,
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
    // The "already implemented" question is asked once a run
    let alreadyAsks = 0;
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
      greenAsks++;
      // In Flow, a Testing agent that could not run leaves criteria not proved, never a step to repair: the run goes on and the merge card says it.
      // Anything else still open is sent back by J.O.B.S itself (LOOP_AUTO_MAX times a run); past that it is the person's question, as outside Flow.
      const inFlow = this.deps.autonomy?.flow?.() === true;
      if (inFlow && !ctx.agentTested && open.every((o) => o.step === 'tests' && o.open.every((x) => x.id === 'agent'))) {
        this.deps.trace(`[jobs-devagent] steps: the Testing agent could not run; Flow goes on to ${stepName} with the criteria it would have tested not proved`);
        emitPhase(ctx.runId, 'tests', { id: `flow:${greenAsks}`, label: 'Goes on, not proved', status: 'done', detail: 'the Testing agent could not run' });
        return undefined;
      }
      this.deps.trace(`[jobs-devagent] steps: ${names} still open before ${stepName}; ${inFlow ? 'sending it back, or asking you' : 'asking you'}`);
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
          ...(inFlow ? { suggested: `Close what is still open before ${stepName}, with the smallest change that does it.` } : {}),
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
        this.deps.trace(`[jobs-devagent] steps: sent back to Development with ${'auto' in a ? 'the open points' : 'your words'} (${names} open)`);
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
      // A milestone is behind: what the person put after it in their flow
      const behind = PLACE[enteredFrom];
      if (ctx.recipe && behind.at < PLACE[phase].at) {
        const end = await this.between(ctx, key, behind.is, (written?.files ?? []).map((f) => f.path));
        if (end) return end;
        if (ctx.task && ctx.task !== taskTaken) {
          if (revisions++ >= MAX_REVISE_ROUNDS) return { kind: 'uncommitted', reason: `The change was sent back ${MAX_REVISE_ROUNDS} times, so J.O.B.S stopped. The edits stay in the run's worktree, uncommitted.`, files: (written?.files ?? []).map((f) => f.path) };
          taskTaken = ctx.task;
          extra = { task: ctx.task, ...(written ? await this.retryFilesFor(ctx, written, ctx.task) : {}), ...planAndResearch() };
          selfFixing = false;
          returnTo = 'checks';
          phase = 'development';
          flowAt = 'development';
        }
      }
      const over = this.endOf(ctx, PLACE[phase].is, (written?.files ?? []).map((f) => f.path));
      if (over) return over;
      if (phase === 'development') {
        this.stepStart('development', ctx.runId);
        emitPhase(ctx.runId, 'development', { id: 'write', label: 'Write the change', status: 'running' });
        extra = await this.withReferences(ctx, st, extra, written);
        // before the writer starts, so a reload in the middle is seen; a fix round on a finished change does not unfinish it
        if (!written && st.memo?.developed !== true) await this.markDeveloped(st, false);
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
          written = this.mergeWritten(written ?? unfinished, res);
          unfinished = undefined;
          await this.markDeveloped(st, true);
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
          // The writer disputes the findings ("already imported at line 15"). The answer counts only with evidence the code checks: it must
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
            // the writer had nothing to add to the held change: that is finished too (a writer that failed is not)
            if (res.kind === 'nothing') await this.markDeveloped(st, true);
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
          // The writer saying the
          // work is already there is a question for the person, with its own end, never a failed write
          if (pendingPaths.length === 0 && ALREADY_DONE.test(res.message) && alreadyAsks++ < 1) {
            const said = writerSaid(res.message).slice(0, 1200);
            let a: GateAnswer | undefined;
            try {
              a = await this.askStep(ctx, key, 'steps-open', {
                title: `J.O.B.S: the writer says ${key} is already implemented`,
                detail: `The writer made no change and said:\n\n> ${said.replace(/\n/g, '\n> ')}\n\n## Your call\n\n- **Confirm them done** (already implemented): the run ends here with nothing to commit, and your decision is recorded on ${key} (close the ticket, or link it to the work that did it).\n- **Send back with instructions**: what is still missing goes to the writer (Development, then Self-Review).\n- **Stop**: the run ends here; nothing was changed.`,
                label: 'Confirm them done',
                action: 'steps-open',
                repos: [],
              });
            } catch (err) {
              if (err instanceof RunReplaced) throw err;
              a = undefined;
            }
            if (a?.action === 'approve' || a?.action === 'approve-subset') {
              recordPersonDecision(key, `Already implemented, nothing to change: ${said.replace(/\s+/g, ' ').slice(0, 300)}`, 'answer');
              emitPhase(ctx.runId, 'development', { id: 'write', label: 'Write the change', status: 'done', detail: 'already implemented: confirmed by you, nothing to change' });
              return { kind: 'uncommitted', reason: `Already implemented, confirmed by you: ${said.replace(/\s+/g, ' ').slice(0, 400)} Nothing was changed or committed; close ${key} or link it to the work that did it.`, files: [] };
            }
            if (a?.action === 'revise') {
              extra = { task: a.instructions, ...planAndResearch() };
              phase = 'development';
              continue;
            }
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

      if (phase === 'self-review' && ctx.recipe?.without.includes('self-review')) {
        // refused actions go back to the writer with a review; without one they go back by themselves
        if (actionNote) {
          if (++actionReturns > MAX_ACTION_RETURNS) return { kind: 'uncommitted', reason: `The Developer's actions were refused ${MAX_ACTION_RETURNS} times, so J.O.B.S stopped (Needs you). The edits stay in the run's worktree, uncommitted.\n${actionNote}`, files: w.files.map((f) => f.path) };
          extra = { task: actionNote, ...(await this.retryFilesFor(ctx, w, actionNote)), ...planAndResearch() };
          actionNote = undefined;
          phase = 'development';
          continue;
        }
        selfNote = cutWords('self-review');
        reviewAccepted = [selfNote];
        unreviewed = false;
        phase = returnTo;
        continue;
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
        // What the Tests step's validation and the Testing agent proved counts here too, while no code was written since
        const fresh = (at: number | undefined): boolean => at === undefined || !ctx.lastCodeWrite || ctx.lastCodeWrite.at <= at;
        const testsMet = (n: number): string | undefined => {
          const c = fresh(ctx.testsProof?.at) ? ctx.testsProof?.criteria.find((x) => x.n === n + 1 && x.met) : undefined;
          return c ? (c.note ?? ctx.testsProof?.summary ?? 'the tests that ran prove it') : undefined;
        };
        const agentMet = async (): Promise<Map<string, string>> => {
          const t = ctx.agentTested;
          if (!t || (await this.changeKey(ctx).catch(() => undefined))?.key !== t.diffKey) return new Map();
          return new Map(t.outcome.verdicts.filter((v) => v.status === 'proven').map((v) => [v.acc.toUpperCase(), v.how] as const));
        };
        const byAgent = await agentMet();
        const runProof = (n: number): string | undefined => testsMet(n) ?? byAgent.get(`ACC-${n + 1}`);
        const checklist: ChecklistItem[] = acceptance.map((text, n) => ({ id: `ACC-${n + 1}`, label: `ACC-${n + 1}: ${text.replace(/^ACC-\d+:\s*/, '')}`, checked: verdictOf(n)?.met === true || proofs.has(n) || (verdictOf(n)?.met !== false && runProof(n) !== undefined) }));
        const e2e = [...new Set([...(ctx.testsDone?.values() ?? [])].flatMap((d) => d.e2ePassed ?? []).concat([...(ctx.checksE2e?.values() ?? [])].flat()))];
        const proven = checklist.filter((c) => c.checked).length;
        // What the run proved and what was verified outside it
        const outside = checklist.filter((c, n) => c.checked && (proofs.has(n) || verdictOf(n)?.proof !== undefined)).length;
        // no test ran (a missing tool, the time limit, no suite): the checker only read the code, and the person is told that before ticking
        const testRan = ctx.checksTested === true || e2e.length > 0 || byAgent.size > 0 || checklist.some((_c, n) => testsMet(n) !== undefined);
        const byWhat = testRan ? 'proven by the tests' : 'met as read in the code, no test ran';
        const provenLine = outside ? `${proven - outside} of ${checklist.length} ${proven === outside ? 'proven by the tests' : byWhat}, ${outside} verified outside the run` : `${proven} of ${checklist.length} ${proven ? byWhat : 'proven by the tests'}`;
        const proofLines = checklist.map((c, n) => {
          const v = verdictOf(n);
          const pr = proofs.get(n);
          const inRun = runProof(n);
          const how = pr ? `verified outside the run: ${proofNote(pr).slice(0, 300)}` : v ? `${v.met ? (testRan ? 'proven' : 'met as read in the code, not tested') : 'NOT proven'}: ${v.reason.replace(/\s+/g, ' ').slice(0, 400)}` : inRun ? `proven in the Tests step: ${inRun.replace(/\s+/g, ' ').slice(0, 400)}` : 'not checked by the run';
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
        // In Flow a criterion nothing proved does not stop the ticket: it goes on named, and the person meets it on the merge card. One the checks found NOT
        // met is still weighed, so it can still reach the person.
        const flowOn = autoOn && this.deps.autonomy?.flow?.() === true;
        const byFlow = flowOn && unproven.length > 0 && !checklist.some((c, n) => !c.checked && verdictOf(n)?.met === false);
        if (byFlow && !wordsLost) {
          weighed = { go: true, why: 'Flow goes on and the person sees it before the merge' };
          this.deps.trace(`[jobs-devagent] validation: Flow goes on with ${unproven.map((c) => c.id).join(', ')} not proven: the pull request and the merge card say so`);
        } else if (autoOn && unproven.length && !wordsLost) {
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
          return { kind: 'uncommitted', reason: `${closedUnanswered(a) ? `${WAITING} the Validation question was closed.` : 'You stopped at Validation.'} The edits stay in the run's worktree, uncommitted.`, files: files.map((f) => f.path) };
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
        const ticked = new Set(a.action === 'approve-subset' ? (a.criteria?.length ? a.criteria : a.repos) : auto === undefined && !proceeded ? checklist.map((c) => c.id) : checklist.filter((c) => c.checked).map((c) => c.id));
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
          const who = proceeded ? 'the developer chose "Proceed anyway, unverified"' : auto ? `automatic validation, switched on by the developer, let ${notTicked.length === 1 ? 'it' : 'them'} through${byFlow ? ' (Flow)' : weighed ? ` (the agent weighed: ${weighed.why})` : ''}` : 'the developer left them unticked';
          ctx.accountable = [`${notTicked.join(', ')} not verified: ${who}. The developer is accountable for ${notTicked.length === 1 ? 'it' : 'them'}.`];
          this.deps.trace(`[jobs-devagent] validation: accountable: ${ctx.accountable[0]}`);
        }
        if (verification || left.length) verification = { commands: verification?.commands ?? [], verdicts, ...(verification?.unverified || left.length ? { unverified: [verification?.unverified, ...left].filter(Boolean).join('; ') } : {}) };
        // What the change does beyond its criteria,
        // grounded in the files it touched, for the pull request and the proof
        if (this.deps.testingAgent && diff) {
          const changed = files.map((f) => (f.repo ? `${f.repo}: ${f.path}` : f.path));
          ctx.beyond = await findBeyond(this.deps.testingAgent.ask, { key, title: st.ticket.title, criteria: acceptance, diff, changed, ran: (ctx.proof?.suites ?? []).map((x) => x.command), ...((st.planStructured ?? st.memo?.planStructured)?.risks?.length ? { risks: (st.planStructured ?? st.memo?.planStructured)!.risks } : {}) }).catch(() => []);
          if (ctx.beyond.length) this.deps.trace(`[jobs-devagent] checks: beyond the criteria: ${ctx.beyond.map((b) => b.what).join('; ').slice(0, 600)}`);
        }
        emitPhase(ctx.runId, 'checks', { id: 'checklist', label: 'Validate the criteria', status: 'done', detail: `${ticked.size} of ${checklist.length} validated${byYou ? ' by you' : proceeded ? ' (you proceeded without the rest)' : ` (${byWhat})`}${left.length ? `; not verified: ${left.map((x) => x.split(' ')[0]).join(', ')}` : ''}` });
        phase = 'docs';
        continue;
      }

      if (phase === 'tests' && ctx.recipe?.without.includes('tests')) {
        ctx.testsUnverified = [cutWords('tests')];
        phase = 'self-review';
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
          // One row for every re-run (its round in the detail), not a new row each time
          emitPhase(ctx.runId, 'tests', { id: 'rerun', label: 'Run the tests again on the changed code', status: 'done', detail: `round ${++testsReruns + 1}: the tests were written earlier in this run; the suites run again below` });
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
          verification = { commands: out.commands, verdicts: out.verdicts, ...(notProven ? { unverified: notProven } : {}) };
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
        // At the round limit and on a writer error the person is asked too (below). Going on past any of them is the person's own answer (never an automatic one): the pull request says which check fails.
        const spent = !repeat && fixes >= MAX_FIX_RETRIES;
        const check = out.soft ?? out.stage;
        let fix: DevAgentResult;
        if (spent) {
          fix = { kind: 'nothing', message: `the writer had its ${MAX_FIX_RETRIES} rounds` };
        } else if (repeat) {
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
        if ((fix.kind === 'nothing' || fix.kind === 'error' || fix.kind === 'refused') && noChangeAsks < MAX_REVISE_ROUNDS) {
          noChangeAsks++;
          const why = spent ? `The writer had its ${MAX_FIX_RETRIES} rounds and the check still fails.` : fix.kind === 'error' ? `The writer failed: ${fix.message.slice(0, 200)}` : fix.kind === 'refused' ? `The writer was refused: ${fix.reason.slice(0, 200)}` : repeat ? 'Tests already gave this failure to the writer on this same change, so it was not sent again.' : '';
          const a = await this.noFurtherChange(ctx, key, check, why ? `${why}\n${out.detail}` : out.detail, this.gateReposOf(await this.changeFilesOf(t, w)));
          if (a?.action === 'approve' || a?.action === 'approve-subset') {
            // "Go on, not verified": past the failing check, marked not verified, and pushing stays the person's call.
            this.deps.trace(`[jobs-devagent] checks: going on, not verified, past the failing ${check} check (your answer)`);
            verification = { commands: [], verdicts: [], unverified: `the ${check} check still fails (you chose to go on${out.stage === 'tests' ? '; the checks after it did not run' : ''})` };
            // The person's answer closes the step, marked not verified
            emitPhase(ctx.runId, 'checks', { id: `gone-on:${out.stage}:${noChangeAsks}`, label: 'Gone on, not verified (your call)', status: 'done', detail: `the ${check} check still fails; the change is marked not verified and pushing stays your call` });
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
          return failed(spent ? out.detail : `${out.detail}\n\nNo fix was applied: ${why}.`, await this.checksReport(out.stage), fixes);
        }
        written = this.mergeWritten(w, fix);
        reenterReview('checks'); // B8d D2: Self-Review reads the fix before the checks run again
        continue;
      }

      if (phase === 'docs') {
        const cut = ctx.recipe?.without.includes('docs') === true;
        if (cut && verification) verification = { ...verification, unverified: [verification.unverified, cutWords('docs')].filter(Boolean).join('; ') };
        if (!this.deps.docs || cut) {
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
        if (d.notUpdated && verification && !verification.unverified?.includes(DOCS_NOT_UPDATED)) verification = { ...verification, unverified: [verification.unverified, DOCS_NOT_UPDATED].filter(Boolean).join('; ') };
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
      // Nothing failed but something could not be proven (the checker, a missing test command, ...): the person is offered the push,
      // with why it is not verified. Their yes pushes it; an automatic yes (autonomy, a setting) does not.
      const offerPush = Boolean(verification?.unverified);
      // a host with no reviewer at all is said in the question and the pull request; it is not a doubt about this change, so it takes no automatic yes back
      // In Flow the pull request is opened all the same, saying what is not proved: the person decides at the merge, which is always theirs
      const doubt = offerPush && verification?.unverified !== NO_REVIEWER_NOTE && this.deps.autonomy?.flow?.() !== true;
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
          answer = await this.askCommitPush(ctx, key, preps, t.single, { push: Boolean(verification && publish), ...(verification?.unverified ? { note: verification.unverified } : {}), changed: files, tests: await e2eText(w), ...(weak.length ? { weakened: weakeningLines(weak) } : {}), ...(consent ? { consent } : {}), ...(doubt && publish ? { personal: 'not verified: pushing it is your call' } : {}) });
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
        return { kind: 'uncommitted', reason: `${closedUnanswered(answer) ? `${WAITING} the commit question was closed.` : `You declined the commit${t.single ? preps[0]?.at ?? '' : ' in every repo'}.`} The edits stay in the run's worktree, uncommitted.`, files: preps.flatMap((p) => p.files) };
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
        const about = hookFailed.timedOut ? 'timeout' : hookKind(hookFailed.hook);
        if (about === 'timeout') {
          // A hook that ran out of time says nothing about the code: the person decides, no writer round. Bounded like the hook fixes.
          const out = { ...hookFailed, hook: `The commit hook did not finish, so nothing was committed. Run it by hand in the run's worktree to see where it hangs, then resume: the change is kept.\n${hookFailed.hook}` };
          if (hookFixes < MAX_FIX_RETRIES) {
            hookFixes++;
            const a = await this.askStep(ctx, key, 'git-commit', { title: `J.O.B.S: the commit hook of ${key} did not finish. Try the commit again?`, detail: out.hook, label: 'Try the commit again', action: 'git-commit', repos: this.gateReposOf(await this.changeFilesOf(t, w)), guard: 'the commit hook did not finish' });
            if (a.action === 'approve' || a.action === 'approve-subset') {
              approved = answer;
              approvedWeak = weakSig;
              approvedFor = verificationState(verification);
              continue;
            }
            if (a.action === 'revise') {
              extra = { task: a.instructions, ...(await this.retryFilesFor(ctx, w, a.instructions)), ...planAndResearch() };
              returnTo = 'checks';
              phase = 'development';
              continue;
            }
          }
          return t.single ? out : this.withEarlier(out, outcomes);
        }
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
      if (doubt && autoYes) this.deps.trace('[jobs-devagent] commit & push: not verified and answered automatically, so nothing is pushed');
      if (committed.secrets || !verification || (doubt && autoYes)) {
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
        commands: verification.commands,
        verdicts: verification.verdicts,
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
}
