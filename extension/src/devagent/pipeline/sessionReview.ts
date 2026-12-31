// Self-Review: the change read against the plan and the criteria before anything is committed. One layer of PipelineSession (session.ts); each layer uses only the ones below it.
import { resolvedSubPlans } from './developer.js';
import { decideLoop, isCreditStop, lateFindings, removedByFix, SELF_REVIEW_MAX_ROUNDS, type SelfLoopState } from './selfLoop.js';
import { createDisputeChain, type DisputeCase } from './disputes.js';
import { settleWithPerson, type PersonOutcome } from './disputePerson.js';
import { VERDICT_LABEL } from './disputeProposer.js';
import { buildReviewInput, type ReviewRoot } from '../../review/input.js';
import { CheckoutReader } from '../../review/checkout.js';
import { testWeakenings } from './testWeakening.js';
import { keepUnlessCovered, rebuttalText, sameFinding, type Citation } from './selfReviewEvidence.js';
import { type PipelineGitPort } from './gitOps.js';
import { NO_REVIEWER_NOTE } from './publish.js';
import { reviewBasis, reviewKey, ticketHash, type RunMemo } from './runMemory.js';
import { emitPhase } from './progress.js';
import { findingLine, selfReviewTask, type SelfReviewFinding, type SelfReviewResult } from './selfReview.js';
import { planWithDecisions, readPersonDecisions } from './personDecisions.js';
import { type RunCtx, RunReplaced, type RunState, type Applied, message, SAW_NO_CODE, WEAKENING_PREFIX } from './sessionParts.js';
import { SessionTests } from './sessionTests.js';
import type { SessionBase } from './sessionBase.js';

export abstract class SessionReview extends SessionTests {
  /** The per-entry Self-Review rounds (`jobs.review.rounds`, else SELF_REVIEW_MAX_ROUNDS). */
  protected reviewCap(): number {
    return Math.max(1, Math.floor(this.deps.selfReviewRounds?.() ?? SELF_REVIEW_MAX_ROUNDS));
  }

  /**
   * The files the change touched that the approved plan does not name (tests, specs and documents aside: the plan's test plan covers them).
   * Undefined: there is no structured plan to compare with, so the scope cannot be told (a re-plan stays the safe answer).
   */
  protected beyondPlan(st: RunState, w: Applied): string[] | undefined {
    const plan = st.planStructured ?? st.memo?.planStructured;
    if (!plan) return undefined;
    const named = new Set<string>();
    for (const sub of resolvedSubPlans(plan)) for (const it of sub.items) for (const f of it.files) named.add(f.path.replace(/^\.\//, ''));
    const aside = (p: string): boolean => /(^|\/)(__tests__|tests?|spec|cypress|e2e)\/|\.(test|spec|cy|e2e)\.[a-z]+$|\.(md|mdx)$|(^|\/)docs?\//i.test(p);
    return w.files.map((f) => f.path.replace(/^\.\//, '')).filter((p) => !named.has(p) && !aside(p));
  }

  protected async rememberReview(st: RunState, r: { open?: string; accepted?: boolean }, loop: SelfLoopState): Promise<void> {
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
  protected async reviewedEarlier(ctx: RunCtx, st: RunState, t: Parameters<SessionBase['changeDiffOf']>[0], loop: SelfLoopState): Promise<{ open?: string; accepted?: boolean } | undefined> {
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
  protected async selfReviewStep(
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
        // The per-run credit cap refused the review. The change is not reviewed, so the run stops here: Needs you.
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
    let shownNothing = false;
    let r: SelfReviewResult;
    let diff = '';
    try {
      criteria = await this.acceptanceFor(st.key, st.ticket);
      const files = (await this.changeFilesOf(t, w)).map((f) => (f.repo ? `${f.repo}: ${f.path}` : f.path));
      diff = await this.changeDiffOf(t, ctx.committedHeld === true);
      // The ONE review input builder (review/input.ts), the same one the PR engine uses: the diff, the changed files whole, callers and callees
      // through the call graph, the tests, the criteria and the plan. `rebuild(true)` is the widened re-call's input.
      const roots: ReviewRoot[] = [{ reader: new CheckoutReader([ctx.root]) }, ...[...ctx.others].map(([label, o]) => ({ label, reader: new CheckoutReader([o.root]) }))];
      // No context cap (the default): Self-Review reads every changed file whole
      const uncapped = this.deps.checks?.maxContextChars?.() === 0;
      // The files the plan targets go in whole even when this change did not touch them (the fix already on the branch)
      const planFiles = this.planTargets(st);
      const req = { key: st.key, title: st.ticket.title, description: st.ticket.description, diff, files, roots, criteria, ...(st.plan ? { plan: st.plan } : {}), ...(st.references?.length ? { references: st.references } : {}), ...(planFiles.length ? { planFiles } : {}), ...(uncapped ? { uncapped: true } : {}) };
      const built = await buildReviewInput(req);
      sources = built.sources;
      shownNothing = !diff.trim() && !built.sources.some((x) => files.includes(x.path));
      const locate = async (file: string, line?: number): Promise<boolean> => {
        const at = /^(.+?): (.+)$/.exec(file);
        const root = (at ? roots.find((x) => x.label === at[1]) : undefined) ?? roots[0]!;
        const v = await root.reader.view(at ? at[2]! : file, 400_000);
        return v.ok && (line === undefined || line <= v.content.split(/\r?\n/).length);
      };
      r = await reviewer.review({ key: st.key, title: st.ticket.title, description: st.ticket.description, plan: planWithDecisions(st.plan ?? '', readPersonDecisions(st.key)), criteria, diff, files, ...(built.sources.length ? { sources: built.sources } : {}), ...(built.notShown.length ? { notShown: built.notShown } : {}), built, rebuild: (widen, named) => buildReviewInput({ ...req, widen, ...(named?.length ? { planFiles: [...planFiles, ...named] } : {}) }), locate, ...(rebuttal ? { answered: rebuttalText(rebuttal.answer, rebuttal.cited) } : {}) });
    } catch (err) {
      r = { ok: false, reason: message(err) };
    }
    // A pass on nothing
    // is no pass: it is "could not run", said on the next question and in the pull request
    // The fact first: what the reviewer was given. Its own words are only the second sign.
    if (r.ok && r.verdict === 'pass' && shownNothing) r = { ok: false, reason: 'the reviewer was given no code of the change (an empty diff and no changed file), so its pass proves nothing' };
    if (r.ok && r.verdict === 'pass' && SAW_NO_CODE.test([r.summary ?? '', ...r.findings.map((f) => f.problem)].join(' '))) r = { ok: false, reason: 'the reviewer says it was shown no code, so its pass proves nothing' };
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
    // The code's own test-weakening check runs in every Self-Review round, and what it finds blocks like any other finding
    const had = r.findings;
    const weak = testWeakenings(diff).filter((w) => !had.some((f) => f.severity === 'blocking' && f.file === w.file && f.problem.startsWith(WEAKENING_PREFIX)));
    if (weak.length) {
      const found: SelfReviewFinding[] = weak.map((w) => ({ severity: 'blocking', file: w.file, problem: `${WEAKENING_PREFIX} the change ${w.what}`, fix: `put back what was removed from ${w.file} (as it is on the base branch), unless the approved plan removes it on purpose; then say so` }));
      r = { ...r, verdict: 'fix', findings: [...found, ...had].slice(0, 20) };
      this.deps.trace(`[jobs-devagent] self-review: the test-weakening check found ${weak.length} weakening(s): ${weak.map((w) => `${w.file}: ${w.what}`).join('; ')}`);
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
    // The loop runs until there is no blocking finding. A finding the writer DISPUTED (it answered with evidence and the reviewer still holds it) goes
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
          // The person breaks the tie on the needs-you card (Fix now / Follow-up story / Disregard / Other); the pick teaches RLCD.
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
}
