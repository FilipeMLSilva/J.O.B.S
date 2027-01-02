// What every step of a run uses: the questions, the checkouts, the change as it stands, the criteria and their proofs. One layer of PipelineSession (session.ts); each layer uses only the ones below it.
import { resolvedSubPlans } from './developer.js';
import { rm } from 'node:fs/promises';
import { basename, join, resolve as resolvePath } from 'node:path';
import { criteriaMarks, proofNote, type CriterionProof } from '../../acceptance/marks.js';
import { readJournal, runJournal, type JournalRead } from './runJournal.js';
import type { BaseTypecheck } from './typecheckBase.js';
import { type RepoCommands } from './checks.js';
import { isWorktreeGit, type GitStep, type PipelineGitPort, type WtGit } from './gitOps.js';
import { commitShapeOf, DEFAULT_COMMIT_MESSAGE, huskyCommitPattern, renderCommitMessage } from './messages.js';
import type { ApprovalAction, ApprovalMeta } from '../../autonomy/approvals.js';
import { type ChecklistItem, type DisputeAsk, type GateAnswer, type GateRepo, type GateStep } from './gates.js';
import type { ChangeFile, RunStep } from '../../cockpit/ledger.js';
import { NONE_SKIPPED, skippedLine, type SkipGate } from '../../autonomy/perGate.js';
import { buildSteps } from './steps.js';
import { emitPhase, startStep } from './progress.js';
import { noSuiteCovers } from './testRun.js';
import { nodeE2eFs } from './e2e.js';
import { type SuiteConfig, type ToolFiles } from './checkTools.js';
import { createHash } from 'node:crypto';
import { type PostCommitChecks, type RunCtx, RunReplaced, type RunState, type Applied, type CommittedResult, type PipelineSessionDeps, type RepoOutcome, type PipelineLocalResult, acceptanceFor, LOOP_AUTO_MAX, GENERATED_BY_TESTS } from './sessionParts.js';

export abstract class SessionBase {
  /** Per ticket, criteria proposed for a ticket with none (in checker form, "ACC-1: ..."), and the person's approval of them with the plan. */
  protected readonly proposed = new Map<string, string[]>();
  protected readonly adopted = new Map<string, string[]>();
  /** The tickets whose run is a takeover right now (their branches are the previous owner's, in every repo the run touches). */
  protected readonly takingOver = new Set<string>();
  /** The tickets whose run continues a branch started outside J.O.B.S (found by `ticketBranchName`): an existing local one is pulled. */
  protected readonly continuing = new Set<string>();
  /** The base typecheck of one run, shared by every Checks pass of it (a retry after a hook or a fix does not typecheck the base again). */
  protected readonly baseCaches = new WeakMap<RunCtx, Map<string, Promise<BaseTypecheck>>>();
  constructor(protected readonly deps: PipelineSessionDeps) {}

  /** The sanitized breakage report for a secret that held the commit back (best effort, like the hook one). */
  protected async secretReport(): Promise<{ incidentReport?: string }> {
    try {
      const r = await this.deps.sidecar.request<{ incidentReport?: string | null }>('devagent/secretBlocked', { storagePath: this.deps.storagePath });
      return r.incidentReport ? { incidentReport: r.incidentReport } : {};
    } catch {
      return {};
    }
  }

  /** The primary checkout's path as the host gave it. */
  protected baseRoot(): string {
    return this.deps.root ?? this.deps.checks?.root ?? this.deps.publish?.cwd ?? '';
  }

  // ---- Stage M: the milestones, as the run records and announces them

  /** The run's milestones and its autonomy as they are NOW: the list is fixed here, so a toggle in the middle of the run never reshapes it. */
  protected begin(takeover = false, without: readonly string[] = []): void {
    const skips = this.deps.autonomy?.skips() ?? NONE_SKIPPED;
    this.deps.record?.steps(buildSteps(skips, { takeover, without }));
    this.deps.trace(takeover ? '[jobs-devagent] step checkout-pull' : '[jobs-devagent] step research');
  }

  /** One line per milestone as it starts: the cockpit's pill and bar follow it (the bar only goes forward; only an explicit revise sends it back). */
  protected stepStart(id: RunStep['id'], runId: string): void {
    this.deps.trace(`[jobs-devagent] step ${id}`);
    startStep(runId, id);
  }

  /** A question that was nobody's click (autonomous mode answered it) is one Activity line: "Planning auto-approved (autonomous)". */
  protected noteAuto(gate: SkipGate, answer: GateAnswer): void {
    if (answer.action === 'approve' && answer.auto === 'autonomous') this.deps.trace(`[jobs-devagent] autonomous: ${skippedLine(gate)}`);
    if (answer.action === 'approve' && answer.notes && gate !== 'planning') this.deps.trace(`[jobs-devagent] ${gate}: approved with a note from you: ${answer.notes.slice(0, 300)}`);
  }

  protected repoNames(): string[] {
    const multi = this.deps.repos;
    return multi?.map.multi ? multi.map.entries.map((e) => e.name) : [this.primaryName()];
  }

  /**
   * A multi-repo run's worktrees can hold changes the writer did not make in THIS run (by hand, an earlier run, an adopted or
   * re-pinned repo). Those repos are part of the change: Self-Review, the fix-round writer, Validation, Checks, Docs and the commit see them too,
   * not only the repos the writer touched. Only the run's own worktrees are read (never the person's checkout).
   */
  protected async withRunRepos(ctx: RunCtx, written: Applied): Promise<Applied> {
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
  protected commitTargets(ctx: RunCtx, st: RunState, written: Applied): { single: boolean; targets: { git: PipelineGitPort; branch: string; label?: string; own: string[] }[] } | { stop: PipelineLocalResult } {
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
  protected async pendingOf(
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
  protected async changeFilesOf(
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
  protected gateReposOf(files: ChangeFile[]): GateRepo[] {
    const by = new Map<string, string[]>();
    for (const f of files) {
      const repo = f.repo ?? this.primaryName();
      by.set(repo, [...(by.get(repo) ?? []), `${f.path} (+${f.added} -${f.removed})`]);
    }
    return [...by].map(([repo, lines]) => ({ repo, files: lines }));
  }

  /** Records a write that touched code (a file some suite runs), with the checkouts it was in. */
  protected noteCodeWrite(ctx: RunCtx, files: readonly { path: string; repo?: string }[], at: number): void {
    const code = files.filter((f) => !noSuiteCovers([f.path]));
    if (!code.length || !(at > 0) || at >= Number.MAX_SAFE_INTEGER) return;
    const roots = [...new Set(code.map((f) => (f.repo && ctx.others.get(f.repo)?.root) || ctx.root).filter(Boolean))];
    ctx.lastCodeWrite = { at: Math.max(at, ctx.lastCodeWrite?.at ?? 0), roots: at >= (ctx.lastCodeWrite?.at ?? 0) ? roots : ctx.lastCodeWrite!.roots };
  }

  /**
   * The criteria verified outside the checker that stand for the change as it is now: the proofs recorded for the ticket (by the person, by an AI with
   * evidence J.O.B.S checked, by J.O.B.S), by criterion index, except those given before this run's last write (said in Activity).
   */
  protected proofsNow(ctx: RunCtx, key: string, acceptance: readonly string[]): Map<number, CriterionProof> {
    const rows = acceptance.map((line) => ({ text: line.replace(/^ACC-\d+:\s*/, '') }));
    const out = new Map<number, CriterionProof>();
    (criteriaMarks()?.proofsFor(key, rows) ?? []).forEach((p, i) => {
      if (!p) return;
      // A proof is as old as its EVIDENCE (the command's run time), not the moment it was given; an AI's run proof also counts only for a run in this run's own roots
      const evidence = p.evidenceAt ?? p.at;
      // Only a later write to code counts, and an AI's run proof made in a checkout that write did not touch still stands
      const norm0 = (x: string): string => x.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      const last = ctx.lastCodeWrite;
      const otherRepo = last && p.kind === 'run' && p.cwd !== undefined && !last.roots.some((r) => norm0(p.cwd!) === norm0(r) || norm0(p.cwd!).startsWith(`${norm0(r)}/`));
      if (last && evidence < last.at && !otherRepo) {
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

  /** The uncommitted change as one diff (git's own, untracked files included), a section per repo for a multi-repo run. */
  protected async changeDiffOf(t: { single: boolean; targets: { git: PipelineGitPort; label?: string }[] }, committed = false): Promise<string> {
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

  /** The change as it stands (the branch's commits and what is not committed), and its hash. */
  protected async changeKey(ctx: RunCtx): Promise<{ diff: string; key: string }> {
    const git = ctx.worktree?.git ?? (isWorktreeGit(ctx.git) ? ctx.git : undefined);
    const of = async (g: WtGit | undefined): Promise<string> => (g ? (await Promise.all([g.branchDiff().catch(() => ''), g.pendingDiff().catch(() => '')])).join('\n') : '');
    const diff = [await of(git), ...(await Promise.all([...ctx.others].sort(([a], [b]) => a.localeCompare(b)).map(async ([name, o]) => `# ${name}\n${await of(o.git)}`)))].join('\n');
    return { diff, key: createHash('sha1').update(diff).digest('hex') };
  }

  protected planTargets(st: RunState): string[] {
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

  /**
   * A repository whose environment J.O.B.S has proven (its recipe passed a dry run here)
   * runs its E2E suites in Tests and Checks even when Setup saved none: they join the configured suites.
   */
  protected async withEnvSuites(cmds: Promise<RepoCommands>, label: string | undefined): Promise<RepoCommands> {
    const c = await cmds;
    const extra = (await this.deps.testing?.suites?.(label).catch(() => [] as SuiteConfig[])) ?? [];
    if (!c.configured || !extra.length) return c;
    const add = extra.filter((x) => !(c.suites ?? []).some((s) => s.command === x.command));
    if (!add.length) return c;
    this.deps.trace(`[jobs-devagent] tests: ${label ? `${label}: ` : ''}${add.map((x) => `\`${x.command}\``).join(', ')} from its proven validation environment join${add.length === 1 ? 's' : ''} the suites`);
    return { ...c, suites: [...(c.suites ?? []), ...add] };
  }

  /** `fn` with the recipe's environment up for a repo's suites (a mock server, a booted simulator), stopped after, whatever happens. */
  protected async inTestEnv<T>(root: string, label: string | undefined, fn: (notes: string[]) => Promise<T>): Promise<T> {
    const env = await this.deps.testing?.prepare(root, label).catch(() => undefined);
    for (const n of env?.notes ?? []) this.deps.trace(`[jobs-devagent] tests: ${label ? `${label}: ` : ''}${n}`);
    try {
      return await fn(env?.notes ?? []);
    } finally {
      await Promise.resolve(env?.stop()).catch(() => undefined);
    }
  }

  protected async checksReport(stage: 'tests' | 'validation'): Promise<string | undefined> {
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
  protected async undoCheckEdits(ctx: RunCtx, git: WtGit, root: string, before: readonly string[], changed: readonly string[], label?: string, by: 'checks' | 'testing' = 'checks'): Promise<string[]> {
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
    const at = label ? ` in ${label}` : '';
    const out: string[] = [];
    // Only what a test run generates (snapshots, coverage) is put back or removed; anything else is set aside in a named stash, so nothing is ever lost
    const generated = (p: string): boolean => GENERATED_BY_TESTS.test(p.replace(/\\/g, '/'));
    const aside = stray.filter((p) => !generated(p) && !/[*?[\]:]/.test(p) && !p.startsWith('-'));
    if (aside.length && git.stashPaths) {
      const listOf = (xs: string[]): string => xs.slice(0, 8).join(', ') + (xs.length > 8 ? ` and ${xs.length - 8} more` : '');
      const r = await git.stashPaths(aside, `${ctx.runId}${label ? ` ${label}` : ''}`).catch((e: unknown) => ({ ok: false, message: String(e) }) as GitStep);
      this.deps.trace(`[jobs-devagent] ${step}: ${listOf(aside)} changed${at} outside the change while ${who} ran; ${r.ok ? 'set aside in a stash' : `could not be stashed (${r.ok ? '' : r.message.slice(0, 200)}), left as they are`}`);
      out.push(r.ok ? `${listOf(aside)} changed${at} outside the change while ${who} ran: set aside in a stash ("J.O.B.S put back ${ctx.runId}", see \`git stash list\`; \`git stash apply\` brings it back), nothing was deleted` : `${listOf(aside)} changed${at} outside the change while ${who} ran, and could not be stashed: left as they are, look before committing`);
      emitPhase(ctx.runId, step, { id: `aside:${label ?? ''}`, label: r.ok ? 'Set aside (stash)' : 'Changed outside the change', ...(label ? { repo: label } : {}), status: 'done', detail: listOf(aside) });
    }
    const rest = git.stashPaths ? stray.filter((p) => generated(p)) : stray;
    const tracked = rest.filter((p) => !untracked.has(p) && !/[*?[\]:]/.test(p) && !p.startsWith('-'));
    const added = rest.filter((p) => untracked.has(p));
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

  protected baseCacheOf(ctx: RunCtx): Map<string, Promise<BaseTypecheck>> {
    let m = this.baseCaches.get(ctx);
    if (!m) this.baseCaches.set(ctx, (m = new Map()));
    return m;
  }

  /** The ticket's run records (newest first), read and verified. */
  protected ticketRecords(key: string): { path: string; read: JournalRead }[] {
    return (runJournal()?.list(key) ?? []).flatMap((path) => {
      try {
        return [{ path, read: readJournal(path) }];
      } catch {
        return [];
      }
    });
  }

  /** R1: one list for producer and judge: the module-level `acceptanceFor` (top of this file's helpers), shared with the in-depth review. */
  protected acceptanceFor(key: string, ticket: { title: string; description: string; type?: string }): Promise<string[]> {
    // The criteria the person approved with the plan are the ones the change is judged against, whatever Jira returns before its next read
    const own = this.adopted.get(key.toUpperCase());
    if (own) return Promise.resolve(own);
    return acceptanceFor({ criteria: this.deps.criteria, trace: this.deps.trace }, key, ticket);
  }

  /** One pipeline question (a gate). A UI that knows gates gets the structured version; any other gets a plain Yes / No. */
  protected async askStep(
    ctx: RunCtx,
    key: string,
    step: GateStep,
    q: { title: string; detail: string; label: string; action: ApprovalAction; repos: GateRepo[]; guard?: string; dispute?: DisputeAsk; checklist?: ChecklistItem[]; suggested?: string },
  ): Promise<GateAnswer> {
    const ui = this.deps.ui;
    // With jobs.autonomous.loopSendBack on, a loop question that carries a
    // proposed send-back takes it by itself, a few times a run; past that, and for every other question, the person is asked as before
    if (q.suggested && this.deps.autonomy?.loopSendBack?.() === true && (ctx.loopAuto ?? 0) < LOOP_AUTO_MAX) {
      ctx.loopAuto = (ctx.loopAuto ?? 0) + 1;
      this.deps.trace(`[jobs-devagent] ${step}: sent back with J.O.B.S's proposed instructions without asking (jobs.autonomous.loopSendBack, ${ctx.loopAuto} of ${LOOP_AUTO_MAX} this run)`);
      return { action: 'revise', instructions: q.suggested, auto: 'autonomous' } as GateAnswer;
    }
    const meta: ApprovalMeta = { action: q.action, subject: key, ...(q.guard ? { guard: q.guard } : {}), gate: { runId: ctx.runId, step, repos: q.repos, ...(q.dispute ? { dispute: q.dispute } : {}), ...(q.checklist?.length ? { checklist: q.checklist } : {}), ...(q.suggested ? { suggested: q.suggested } : {}) } };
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
  protected async commitTemplate(git: PipelineGitPort, key: string, configured: string): Promise<string> {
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

  protected primaryName(): string {
    return this.deps.repos?.map.primary.name ?? 'this repo';
  }

  /** Each repository of the run with its E2E setup (none: an empty list), named as a person knows it (a single repo by its folder). */
  /** Every repository of the run and its checkout: the primary first. */
  /** A checkout's files for check detection (checkTools.ts), through the same reader the E2E look-up uses. */
  protected toolFilesOf(root: string): ToolFiles {
    const fs = this.deps.e2eFs ?? nodeE2eFs;
    return {
      has: async (rel) => (await fs.isDir(join(root, rel))) || (await fs.read(join(root, rel))) !== undefined,
      read: (rel) => fs.read(join(root, rel)),
      list: (rel) => fs.list(rel ? join(root, rel) : root),
    };
  }

  protected e2eRoots(ctx: RunCtx): { repo: string; root: string }[] {
    const multi = this.deps.repos?.map.multi ? this.deps.repos : undefined;
    const roots: { repo: string; root: string }[] = [{ repo: multi ? this.primaryName() : basename(this.baseRoot() || ctx.root) || this.primaryName(), root: ctx.root }];
    for (const o of multi?.others ?? []) roots.push({ repo: o.entry.name, root: ctx.others.get(o.entry.name)?.root ?? o.entry.root });
    return roots;
  }

  /** One entry per repo of a committed result; a single-repo result is the primary alone. */
  protected outcomesOf(c: { repos?: RepoOutcome[]; branch: string; sha: string; message: string; filesChanged: string[] }): RepoOutcome[] {
    return c.repos ?? [{ repo: this.primaryName(), branch: c.branch, sha: c.sha, message: c.message, filesChanged: c.filesChanged }];
  }

  /** The `committed` result for several repos: the first repo's fields, every repo's files labelled, and the per-repo list. */
  protected committedFrom(outcomes: RepoOutcome[], title: string, summary: string, secrets?: { count: number; labels: string[] }): Extract<PipelineLocalResult, { kind: 'committed' }> {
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

  /** The checkouts the post-commit stage runs in: the one repo (labelled by nothing), or every touched repo of a multi-repo ticket. */
  protected targetsOf(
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
}
