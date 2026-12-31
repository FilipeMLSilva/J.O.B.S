// Tests: the suites, the validation of what they prove, and the Testing agent. One layer of PipelineSession (session.ts); each layer uses only the ones below it.
import { writerSaid } from './team.js';
import { readFile } from 'node:fs/promises';
import { isTestPath } from '../../knowledge/languages.js';
import { join } from 'node:path';
import { proofNote } from '../../acceptance/marks.js';
import { passedSince } from './criterionProof.js';
import { checkTimeoutMs, type RepoCommands } from './checks.js';
import { isWorktreeGit, type WtGit } from './gitOps.js';
import { type GateAnswer } from './gates.js';
import { tunable } from '../../resilience/tunables.js';
import { emitPhase } from './progress.js';
import { findingLine } from './selfReview.js';
import { changeFingerprint, noSuiteCovers, runTestSuites, testsFixTask, type SuiteOutcome } from './testRun.js';
import type { TestMapView } from './testValidate.js';
import { e2eSuitesFor, type SuiteConfig } from './checkTools.js';
import { runTestingAgent, type TestingOutcome } from './testingAgent.js';
import { probeRefusal, serveRefusal, teardownsFor } from '../../testing/recipe.js';
import { fsInspectEnv } from './scriptInspect.js';
import { type RunCtx, RunReplaced, type RunState, type Applied, type TestsLoop, MAX_REVISE_ROUNDS, MAX_TEST_ROUNDS, type PipelineLocalResult, NO_CHANGE_ON_RED, ticketWords, changeTime } from './sessionParts.js';
import { SessionWriting } from './sessionWriting.js';

export abstract class SessionTests extends SessionWriting {
  /** Each touched repo's test map, as setup mapped it (`jobs.checks.repos`): where its tests live, how they are named, its examples. */
  protected async testMapsOf(ctx: RunCtx, st: RunState, w: Applied): Promise<TestMapView[]> {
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
  protected withExamples(base: { files: string[]; repoFiles?: { repo: string; path: string }[] }, maps: readonly TestMapView[]): { files: string[]; repoFiles?: { repo: string; path: string }[] } {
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
   * Every suite setup mapped for each touched repo runs in full. Failing suites go back to the writer (MAX_TEST_ROUNDS); suites that
   * could not run here (no simulator, device or tool) are the person's question (run again, go on not verified, or answer in chat); then the test
   * validator reads what ran and the tests written, against the criteria and the repo's test map, and its blocking findings go back to the writer.
   * Past the rounds the Checks step takes over. Nothing configured: the checks run what they find, as before; except that a change
   * with tests runs the repo's own test command here, and with no test command at all those tests are marked not run (not verified), never silently passed.
   */
  protected async runAndValidateTests(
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
    const timeoutMs = checks.timeoutMs ?? checkTimeoutMs();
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
    const fixWith = async (task: string, red = false): Promise<boolean> => {
      const w = current();
      let fix = await this.writeStep('tests', ctx, st, { task, ...(await this.retryFilesFor(ctx, w, task)), ...planAndResearch(), fix: true });
      // "no change" is no answer while a test
      // fails; it is asked once more with that said, before the failure goes on to the checks and the person
      if (red && fix.kind === 'nothing') {
        this.deps.trace('[jobs-devagent] tests: the writer answered "no change" while a suite fails; asked once more with the failure');
        const again = `${NO_CHANGE_ON_RED}\nYou answered: ${writerSaid(fix.message).slice(0, 400)}\n\n${task}`;
        fix = await this.writeStep('tests', ctx, st, { task: again, ...(await this.retryFilesFor(ctx, w, again)), ...planAndResearch(), fix: true });
      }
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
          return runTestSuites(suites, tg.root, checks.runner, timeoutMs, { ...(tg.label ? { at: tg.label } : {}), trace: this.deps.trace, ...(checks.probe ? { probe: checks.probe } : {}), parallel: tunable('tests.parallelSuites') === 1, baseline: tunable('tests.baseline') === 1, ticketText: ticketWords(ctx), changed, ticketKey: key });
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
       * A failing suite runs a second time on the same change before its failure stands. Its second pass is a pass (said: flaky).
       */
      const runAgain = async (why: string): Promise<boolean> => {
        if (loop.flakeRetried) return false;
        loop.flakeRetried = true;
        this.deps.trace(`[jobs-devagent] tests: ${why}, so ${failed.map((f) => `\`${f.command}\``).join(', ')} run${failed.length === 1 ? 's' : ''} a second time on the same change`);
        for (const f of failed) {
          const at = ranSuites.get(`${f.repo ?? ''}\0${f.command}`);
          if (!at) return false;
          // The second run has the recipe's environment too (the suite the first run needed it for)
          const [again] = await this.inTestEnv(at.root, at.label, () => runTestSuites([at.suite], at.root, checks.runner, timeoutMs, { ...(at.label ? { at: at.label } : {}), trace: this.deps.trace, ...(checks.probe ? { probe: checks.probe } : {}), baseline: tunable('tests.baseline') === 1, ticketText: ticketWords(ctx) }));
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
        if (!(await fixWith(testsFixTask(failed, !t.single), true))) {
          // The writer found nothing to fix in the change: the failure may not be the change's
          if (!(await runAgain('the writer found nothing to fix'))) return gaveUp();
          failed.length = 0;
        } else return 'review'; // Self-Review reads what the writer changed, then the suites run again
      }
      if (unavailable.length) {
        loop.asks++;
        const list = unavailable.map((u) => `- ${u.repo ? `${u.repo}: ` : ''}${u.detail}`).join('\n');
        // What cannot run here is "not verified", never a pass and never a reason to stop the work: the run goes on, the change says so in the commit question and
        // the pull request, and only the person's own answer commits and pushes it (a guard no mode answers). With `jobs.tests.askWhenTheyCannotRun` on, the person is
        // asked first; that question fails closed. A run that was stopped ends here.
        const stopHere = (why: string): PipelineLocalResult => {
          this.deps.trace(`[jobs-devagent] tests: ${why}; the run stops here (Needs you)`);
          return { kind: 'uncommitted', reason: `Stopped at the test question: ${unavailable.length} suite(s) could not run here (${unavailable.map((u) => `\`${u.command}\``).join(', ')}) and ${why}. Nothing was committed or pushed; the edits stay in the run's worktree. Start what is missing and run it again, or answer the question with "Go on, not verified".`, files: pending.filesChanged };
        };
        if (unavailable.some((u) => u.stopped)) return stopHere('the run was stopped');
        const ask = this.deps.autonomy?.askWhenTestsCannotRun?.() === true;
        let a: GateAnswer | undefined;
        if (ask) try {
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
        if (ask && (a?.action !== 'decline' || a.byPerson !== true)) return stopHere('the question was closed without your answer (no window, no answer, the kill switch or a host with no question UI)');
        this.deps.trace(`[jobs-devagent] tests: going on without ${unavailable.length} suite(s) that could not run here (not verified${ask ? ': your "Go on, not verified"' : '; the change says so, and committing it is your call'})`);
        for (const u of unavailable) {
          const k = `${u.repo ?? ''}\0${u.command}`;
          declined.set(k, done.get(u.repo ?? '')?.fingerprint ?? '');
          done.get(u.repo ?? '')?.unavailable.push(u.command);
          mark(`gone-on:${k}`, `${u.repo ? `${u.repo}: ` : ''}${u.detail}`);
        }
        // Going on closes the suites that could not run (the step goes on, marked not verified)
        emitPhase(ctx.runId, 'tests', { id: `gone-on:${loop.asks}`, label: ask ? 'Gone on, not verified (your call)' : 'Gone on, not verified', status: 'done', detail: `${unavailable.length} suite${unavailable.length === 1 ? '' : 's'} could not run here: ${unavailable.map((u) => u.command).join(', ')}` });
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
      ctx.testsProof = { criteria: r.criteria.map((c) => ({ n: c.n, met: c.met === true, ...(c.note ? { note: c.note } : {}) })), ...(r.summary ? { summary: r.summary } : {}), at: Date.now() };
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

  /** A finished Self-Review is remembered with the ticket's run memory, keyed by the plan, the ticket and the exact diff it read. */
  /**
   * What the Tests
   * step proved on this change, for Self-Review: the suites that passed, failed or could not run, the test validation per criterion, the criteria proven
   * outside the run, and what is not verified. Undefined: the Tests step has not run on this change.
   */
  /** `agentFresh`: the Testing agent's findings are about the change as it stands (a Checks fix round changes it without running Tests again). */
  protected testsEvidence(ctx: RunCtx, st: RunState, criteria: readonly string[], agentFresh = true): string | undefined {
    const done = ctx.testsDone;
    if (!ctx.testsRan && !done && !ctx.testsProof && !ctx.testsUnverified?.length) return undefined;
    const where = (label: string): string => (label ? `${label}: ` : '');
    const lines: string[] = [];
    for (const [label, d] of done ?? []) {
      if (d.passed.length) lines.push(`- Passed: ${d.passed.map((c) => `${where(label)}\`${c}\``).join(', ')}`);
      for (const [c, why] of d.failed ?? []) lines.push(`- FAILED: ${where(label)}\`${c}\`: ${why.replace(/\s+/g, ' ').slice(0, 300)}`);
      if (d.unavailable.length) lines.push(`- Could not run here (not verified): ${d.unavailable.map((c) => `${where(label)}\`${c}\``).join(', ')}`);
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

  /**
   * The Testing agent, once per change (by its diff). The criteria the suites already proved are not asked again. Its probes run in the run's worktree
   * through the probe policy (testing/recipe.ts `probeRefusal`), inside the recipe's environment, and what they start is torn down after.
   */
  protected async testWithAgent(ctx: RunCtx, st: RunState, key: string, criteria: readonly string[], w: Applied, research: string | undefined): Promise<void> {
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
    const timeoutMs = checks.timeoutMs ?? checkTimeoutMs();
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
}
