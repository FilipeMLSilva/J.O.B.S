// Setup: the ticket, the branch, the worktrees, and the base branch brought in. One layer of PipelineSession (session.ts); each layer uses only the ones below it.
import { TICKET_KEY_RE } from '../../live/ticketSource.js';
import { checkTicketBranch } from './branchGuard.js';
import { runResearch } from '../../research/step.js';
import type { ResearchBlock } from '../../research/sources.js';
import { isWorktreeGit, type PipelineGitPort, type WtGit } from './gitOps.js';
import { ensureWorktree } from './worktree.js';
import { clearTransferred, transferChanges, type Transferred } from './promotion.js';
import { SetupState, setupBranch } from './setup.js';
import { fitBranchName, huskyBranchRules } from './messages.js';
import type { RepoEntry } from './repos.js';
import { type GateAnswer } from './gates.js';
import { findCandidateFiles } from './candidateFiles.js';
import { tunable } from '../../resilience/tunables.js';
import { pickTakeoverBranch } from './takeover.js';
import { ticketHash, type RunMemo } from './runMemory.js';
import { noSuiteCovers } from './testRun.js';
import { type PipelineSettings, type WorktreeSupport, type RunCtx, RunReplaced, type RunState, type Applied, type WriteExtra, type MultiRepo, type PipelineLocalResult, message, changeTime } from './sessionParts.js';
import { SessionBase } from './sessionBase.js';

export abstract class SessionSetup extends SessionBase {
  /** The ticket branch for a repo: the pattern's name, or, in a takeover, the previous owner's branch of the ticket on origin. */
  /**
   */
  protected async ticketBranchName(git: PipelineGitPort, key: string, title: string, settings: PipelineSettings, label?: string): Promise<string | undefined> {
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

  protected recordWorktrees(ctx: RunCtx): void {
    const list: { repo: string; path: string }[] = [];
    if (ctx.worktree) list.push({ repo: this.primaryName(), path: ctx.worktree.path });
    for (const [repo, o] of ctx.others) list.push({ repo, path: o.root });
    if (list.length > 0) this.deps.record?.worktrees(list);
  }

  // ---- 1. Research: the ticket, the worktree, the research text and the writer's candidate files

  protected async prepare(ctx: RunCtx, input: { ticketKey: string }): Promise<{ result: PipelineLocalResult } | { st: RunState; first: WriteExtra }> {
    const { tickets, sidecar } = this.deps;
    const key = input.ticketKey.trim();
    if (!TICKET_KEY_RE.test(key) || key === 'TASK-0000') {
      return { result: { kind: 'refused', reason: `${key} is not a real ticket key, so there is no ticket branch to work on.` } };
    }
    const takeover = (await Promise.resolve(this.deps.takeover?.applies(key)).catch(() => false)) === true;
    if (takeover) this.takingOver.add(key.toUpperCase());
    this.begin(takeover, ctx.recipe?.without);
    const gate = await this.deps.startGate?.(key);
    if (gate && !gate.go) return { result: { kind: 'refused', reason: gate.reason } };
    const settings = this.deps.settings();
    let ticket: { title: string; description: string; type?: string };
    try {
      const t = await tickets.getTicket(key);
      ticket = { title: t.title, description: t.description ?? '', ...(t.type ? { type: t.type } : {}) };
    } catch (err) {
      // Jira unreachable or signed out: a ticket an earlier run read is still known.
      const kept = (await this.deps.memory?.read(key).catch(() => undefined))?.text;
      if (!kept) return { result: { kind: 'refused', reason: `Could not read ${key}: ${message(err)}` } };
      this.deps.trace(`[jobs-devagent] setup: ${key.toUpperCase()} could not be read (${message(err).slice(0, 200)}); using the title and description an earlier run kept`);
      ticket = kept;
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
    // An earlier run of the same ticket text already researched it: that research is reused (continuity), not run again.
    const hash = ticketHash(ticket);
    const stored = await this.deps.memory?.read(key).catch(() => undefined);
    const memo = stored && stored.ticket === hash ? stored : undefined;
    // The work delivered earlier stays as background even when the ticket's text changed since.
    const delivered: Pick<RunMemo, 'deliveredPlan' | 'deliveredAt'> = stored?.deliveredPlan ? { deliveredPlan: stored.deliveredPlan, ...(stored.deliveredAt !== undefined ? { deliveredAt: stored.deliveredAt } : {}) } : {};
    let research: string;
    if (memo && !memo.text && this.deps.memory) await this.deps.memory.write(key, { ...memo, text: ticket }).catch(() => undefined);
    if (memo?.research !== undefined && this.deps.research?.precomputed === undefined) {
      research = memo.research;
      this.deps.trace(`[jobs-research] Research: reused from the earlier run of ${key.toUpperCase()} (the ticket has not changed)`);
    } else {
      research = this.deps.research?.precomputed !== undefined
        ? this.deps.research.precomputed
        : this.deps.research
        ? (await runResearch({ profile: 'dev', sources: this.deps.research.sources, trace: this.deps.trace }, { key, title: ticket.title, description: ticket.description })).text
        : '';
      if (this.deps.memory) await this.deps.memory.write(key, { ...(memo ?? {}), ...delivered, ticket: hash, text: ticket, research }).catch(() => undefined);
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

  /** The uncommitted change the run's worktrees already hold (every repo of a multi-repo run, each under its repo), or undefined when there is none. */
  protected async heldChange(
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
    let codeAt = 0;
    const codeOf = (paths: readonly string[]): string[] => paths.filter((x) => !noSuiteCovers([x]));
    codeAt = Math.max(codeAt, await changeTime(ctx.root, codeOf(pendingPaths)));
    for (const o of otherPaths) codeAt = Math.max(codeAt, await changeTime(ctx.others.get(o.repo)?.root ?? '', codeOf(o.paths)));
    this.noteCodeWrite(ctx, files, codeAt);
    return { applied: { kind: 'applied', summary: text, files, uncommitted }, pendingPaths, otherPaths, ...(primary ? { primary } : {}), ...(committed ? { committed } : {}) };
  }

  /** Setup for the primary repo of the run: its own worktree (Stage W) when the host wires them, else the checkout it is given. */
  protected async setupPrimary(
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
  protected async makeWorktree(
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
      ...(wts.copyIgnored?.().length ? { copyIgnored: wts.copyIgnored() } : {}),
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
  protected async setupRepo(git: PipelineGitPort, label: string | undefined, key: string, title: string, settings: PipelineSettings) {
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

  /**
   */
  protected async syncWithBase(ctx: RunCtx, key: string): Promise<void> {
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
    }).catch((err: unknown) => {
      if (err instanceof RunReplaced) throw err;
      return { action: 'decline' } as GateAnswer;
    });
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

  // ---- a ticket across several repos

  /** Each other checkout the edits touch must be on a ticket branch (not detached, not the default or a protected one). */
  protected async guardRepos(ctx: RunCtx, multi: MultiRepo, touched: RepoEntry[], key: string, title: string, settings: PipelineSettings, branches: Map<string, string>): Promise<string | { roots: Record<string, string> } | undefined> {
    const roots: Record<string, string> = {};
    const wts = this.deps.worktrees;
    for (const entry of touched) {
      const port = multi.others.find((o) => o.entry.name === entry.name);
      if (!port) return `Nothing was written: ${entry.name} has no checkout this run can use.`;
      // Stage W: this repo's own worktree, made the first time an edit touches it.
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
}
