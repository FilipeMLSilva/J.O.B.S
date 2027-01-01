// Checks: the repository's own commands and the criteria checker, on the change that would be published. One layer of PipelineSession (session.ts); each layer uses only the ones below it.
import { poHandover } from '../../po/handover.js';
import { budgetParams } from '../../live/budgetParams.js';
import { contextParams } from '../../live/contextParams.js';
import { access as fsAccess } from 'node:fs/promises';
import { hardlines } from '../../hardlines/index.js';
import { missingImports, missingImportsText, type MissingImport } from './imports.js';
import { isTestPath } from '../../knowledge/languages.js';
import { embedOrder, embedRank } from '../../review/input.js';
import { resolve as resolvePath } from 'node:path';
import { criteriaMarks, proofNote, type CriterionProof } from '../../acceptance/marks.js';
import { autoProofs, passedSince } from './criterionProof.js';
import { readJournal, runJournal } from './runJournal.js';
import { checkKey } from './runMemory.js';
import { checkTimeoutMs, runConfiguredChecks, type RepoCommands } from './checks.js';
import { NO_FURTHER_CHANGE, type GateAnswer, type GateRepo } from './gates.js';
import { tunable } from '../../resilience/tunables.js';
import { emitPhase } from './progress.js';
import { changeFingerprint } from './testRun.js';
import { isE2ePath } from './checkTools.js';
import { changedExcerpt } from './checkerContext.js';
import { type PostCommitChecks, type RunCtx, RunReplaced, applyHandovers, MAX_EMBEDDED_FILES, MAX_EMBEDDED_CHARS, MAX_UNCAPPED_FILES, type Verdict, type PipelineLocalResult, type ValidateAnswer, message, loopSuggestion, ticketWords, changeTime, isE2eCriterion } from './sessionParts.js';
import { SessionReview } from './sessionReview.js';

export abstract class SessionChecks extends SessionReview {
  /** The writer has no further change for a failing check: the person decides (never an automatic mode: `tests-env` is always asked). Closed or failed: undefined. */
  protected async noFurtherChange(ctx: RunCtx, key: string, stage: string, detail: string, repos: GateRepo[]): Promise<GateAnswer | undefined> {
    try {
      return await this.askStep(ctx, key, 'tests', {
        title: `${NO_FURTHER_CHANGE} for the failing ${stage} check of ${key}`,
        detail: `${detail.slice(0, 1200)}

The writer says there is nothing more to change. "Send back with instructions" tells the writer what to do (Development, then Self-Review again); ${stage === 'validation' ? '"Verified externally" records the proof of a failing criterion (a CI run, a run record entry, a file, a link or what you tested; recorded as yours, or as an AI\'s when J.O.B.S could check its evidence) and checks again; ' : ''}"Check again" runs the check again on the same change; "Go on, not verified" goes on with this check still failing: the change is marked not verified and pushing stays your call; "Stop" ends the run with the edits kept in the worktree.`,
        label: 'Go on, not verified',
        action: 'tests-env',
        repos,
        suggested: loopSuggestion(stage, detail),
      });
    } catch (err) {
      if (err instanceof RunReplaced) throw err;
      return undefined;
    }
  }

  /** The worktree state of every repo Tests gave up on is unchanged (nothing was written since). */
  protected async sameAsTestsGaveUp(ctx: RunCtx, checks: PostCommitChecks, pending: Extract<PipelineLocalResult, { kind: 'committed' }>): Promise<boolean> {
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

  /** The repo's commands, then the checker. `ok` with `unverified` means nothing failed but something could not be proven. */
  protected async postCommit(
    ctx: RunCtx,
    checks: PostCommitChecks,
    key: string,
    ticket: { title: string; description: string; type?: string },
    committed: Extract<PipelineLocalResult, { kind: 'committed' }>,
  ): Promise<
    | { ok: true; commands: string[]; verdicts: Verdict[]; unverified?: string }
    /** `soft`: a failing lint or typecheck, which the person may go on past (a failing test or a missing import they may not). */
    | { ok: false; stage: 'tests' | 'validation'; detail: string; feedback: string; soft?: 'lint' | 'typecheck' }
  > {
    const { sidecar } = this.deps;
    const timeoutMs = checks.timeoutMs ?? checkTimeoutMs();
    ctx.checksE2e = new Map();
    ctx.checksTested = false;
    ctx.alreadyFailing = [];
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
      const change = t.git ? (await Promise.all([t.git.branchDiff().catch(() => ''), t.git.pendingDiff().catch(() => '')])).join('\n') : '';
      const missing = await missingImports(t.root, changed, { diff: change }).catch(() => [] as MissingImport[]);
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
      const runChecks = (): ReturnType<typeof runConfiguredChecks> => runConfiguredChecks(cmds, t.root, checks.runner, timeoutMs, { ...(t.label ? { at: t.label } : {}), trace: this.deps.trace, changed, baseCache: this.baseCacheOf(ctx), ...(skipSuites.size ? { skipSuites } : {}), ...(failedSuites ? { failedSuites } : {}), baseline: tunable('tests.baseline') === 1, ticketText: ticketWords(ctx), ticketKey: key });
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
        return { ok: false, stage: 'tests', ...(f.label === 'lint' || f.label === 'typecheck' ? { soft: f.label } : {}), detail: f.detail, feedback: `Your last change is in the worktree (not committed yet), but the ${t.label ? `repository ${t.label}'s` : "repository's"} ${f.label} command failed. Fix the code so it passes${t.label ? ' (give each edit its "repo" field)' : ''}. Do not edit the tests to hide a real failure.
${f.detail}` };
      }
      ran.push(...res.ran.map((cmd) => (t.label ? `${cmd} (${t.label})` : cmd)));
      ctx.alreadyFailing.push(...(res.alreadyFailing ?? []).map((x) => (t.label ? { ...x, command: `${x.command} (${t.label})` } : x)));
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
    ctx.checksTested = summary.some((l) => !/^(?:lint|typecheck) /.test(l) && /passed/.test(l));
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
    const task = `${key}: ${ticket.title}\n\n${ticket.description}${refs.length ? `\n\nReference files (unchanged; the pattern the work says to follow, e.g. "the same way as the other lists"): ${refs.join(', ')}` : ''}${targetsUnchanged.length ? `\n\nFiles the approved plan targets that this change did not touch (read them: what the plan asks may already be there): ${targetsUnchanged.join(', ')}` : ''}`;
    // The criteria are proven here, with what the Tests step ran on this change (the suites, the test validation per criterion, proofs)
    const testSummary = [summary.length > 0 ? summary.join('; ') : 'not run', ctx.state ? this.testsEvidence(ctx, ctx.state, acceptance, agentFresh) : undefined].filter(Boolean).join('\n\nWhat the Tests step proved on this change:\n');
    // The most expensive read of a run. A resume (after a declined commit, a failed push, a closed window) that would ask the very same question about the very
    // same change uses the answer it has, and only when that answer was "every criterion is met": anything else is asked again.
    const diffs = await Promise.all(targets.map(async (t) => (t.git ? (await Promise.all([t.git.branchDiff().catch(() => undefined), t.git.pendingDiff().catch(() => undefined)])) : [undefined])));
    const asked = diffs.flat().some((d) => d === undefined) || !diffs.flat().some((d) => d?.trim()) ? undefined : checkKey({ task, acceptance, diffs: diffs.map((d) => d.map((x) => x!.trim()).filter(Boolean).join('\n')), tests: testSummary, ...(files ? { files } : {}) });
    const kept = asked !== undefined && ctx.state?.memo?.checked?.key === asked ? ctx.state.memo.checked : undefined;
    try {
      if (kept) this.deps.trace(`[jobs-devagent] checks: the criteria checker already read this very change (${new Date(kept.at).toISOString().slice(0, 16).replace('T', ' ')} UTC) and every criterion was met; it is not asked again`);
      answer = kept ? { status: 'validated', verdicts: kept.verdicts } : await sidecar.request<ValidateAnswer>('devagent/validate', {
        storagePath: this.deps.storagePath,
        task,
        acceptance,
        changedFiles: committed.filesChanged,
        testSummary,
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
    if (!kept && asked !== undefined && this.deps.memory && ctx.state?.memo && answer.verdicts.length > 0 && answer.verdicts.every((v) => v.met === true)) {
      ctx.state.memo = { ...ctx.state.memo, checked: { key: asked, at: Date.now(), verdicts: answer.verdicts.map((v) => ({ acc: v.acc, met: true, reason: v.reason ?? '' })) } };
      await this.deps.memory.write(key, ctx.state.memo).catch(() => undefined);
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
      return { ok: true, commands: ran, verdicts, unverified: [why, ...notProven].join('; ') };
    }
    if (unmet.length > 0) {
      const detail = unmet.map((v) => `${v.acc} is not met: ${v.reason || 'no reason given'}`).join('\n');
      return { ok: false, stage: 'validation', detail, feedback: `Your last change is in the worktree (not committed yet) and its tests passed, but a checker that read the files found acceptance criteria unmet. Change the code so each one is met.\n${detail}` };
    }
    const stillUnverified = [unverifiedTests, ...unproven.map((v) => `${v.acc} names an end-to-end test, but no E2E suite ran and passed on this change`)].filter(Boolean).join('; ');
    return { ok: true, commands: ran, verdicts, ...(stillUnverified ? { unverified: stillUnverified } : {}) };
  }

  /**
   * A criterion the checker
   * found unmet is met when it was verified outside the checker: a proof recorded for it (the person's, an AI's with evidence J.O.B.S checked), or J.O.B.S's own
   * proof from this run's record when the checker's only reason is that it could not see the result (criterionProof.ts). Each is said, with who verified it.
   */
  protected async withProofs(ctx: RunCtx, key: string, acceptance: readonly string[], targets: readonly { label?: string; root?: string; readFile?: (rel: string) => Promise<string | undefined> }[], committed: { filesChanged: string[]; repos?: { repo: string; filesChanged: string[] }[] }, verdicts: Verdict[]): Promise<Verdict[]> {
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
  protected withHandovers(ctx: RunCtx, key: string, acceptance: readonly string[], verdicts: Verdict[]): Verdict[] {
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
}
