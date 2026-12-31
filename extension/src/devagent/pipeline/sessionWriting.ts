// Development: what the writers are given, how several are conducted, and what they wrote put together. One layer of PipelineSession (session.ts); each layer uses only the ones below it.
import type { DevAgentResult, DevSlot } from '../engine.js';
import { resolvedSubPlans } from './developer.js';
import { readFile } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';
import type { RepoEntry } from './repos.js';
import { namedFiles, REFERS_TO_SIBLINGS, siblingFiles, symbolFiles } from './candidateFiles.js';
import { tunable } from '../../resilience/tunables.js';
import { ticketHash } from './runMemory.js';
import { conduct } from '../conductor/conductor.js';
import { type PipelineSettings, type RunCtx, type RunState, type Applied, type WriteExtra, type WriterStep } from './sessionParts.js';
import { SessionPlanning } from './sessionPlanning.js';

export abstract class SessionWriting extends SessionPlanning {
  /** The run memory's "Development finished": a change held by a run that stopped in the middle of Development is half written. */
  protected async markDeveloped(st: RunState, developed: boolean): Promise<void> {
    if (!this.deps.memory || st.memo?.developed === developed) return;
    st.memo = { ...(st.memo ?? { ticket: ticketHash(st.ticket), text: st.ticket, research: st.ticketResearch ?? st.research }), developed };
    await this.deps.memory.write(st.key, st.memo).catch(() => undefined);
  }

  // ---- 3 to 9: development, validation, tests, checks, documentation, commit and push, pull request

  /** What a fix round (a revise, a failed check, a rejected commit) is given as context: the files the run changed so far, per repo. */
  /**
   */
  protected async retryFilesFor(ctx: RunCtx, written: Applied, task: string): Promise<{ files: string[]; repoFiles?: { repo: string; path: string }[] }> {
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
  protected async withReferences(ctx: RunCtx, st: RunState, extra: WriteExtra, written?: Applied): Promise<WriteExtra> {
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
  protected async rankBySimilarity(root: string, targets: readonly string[], candidates: readonly string[]): Promise<string[]> {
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

  protected retryFilesOf(written: Applied): { files: string[]; repoFiles?: { repo: string; path: string }[] } {
    const primary = this.primaryName();
    const multi = this.deps.repos?.map.multi;
    if (!multi) return { files: [...new Set(written.files.map((f) => f.path))] };
    const inPrimary = written.files.filter((f) => f.repo === undefined || f.repo === primary).map((f) => f.path);
    const others = written.files.filter((f) => f.repo !== undefined && f.repo !== primary).map((f) => ({ repo: f.repo!, path: f.path }));
    return { files: [...new Set(inPrimary)], ...(others.length > 0 ? { repoFiles: others } : {}) };
  }

  /** The writer's answers so far as one: every file it touched (a later answer for a file replaces the earlier), its first summary, any probable secret. */
  protected mergeWritten(prev: Applied | undefined, next: Applied): Applied {
    if (!prev) return next;
    const byFile = new Map<string, Applied['files'][number]>();
    for (const f of [...prev.files, ...next.files]) byFile.set(`${f.repo ?? ''}\u0000${f.path}`, f);
    const secrets = prev.secrets || next.secrets ? { count: (prev.secrets?.count ?? 0) + (next.secrets?.count ?? 0), labels: [...new Set([...(prev.secrets?.labels ?? []), ...(next.secrets?.labels ?? [])])] } : undefined;
    return { kind: 'applied', summary: prev.summary || next.summary, files: [...byFile.values()], uncommitted: [...new Set([...prev.uncommitted, ...next.uncommitted])], ...(secrets ? { secrets } : {}) };
  }

  /** The development and tests writers go through here: one function, so the wave-2 team orchestrator replaces it with `deps.writer`. */
  protected async writeStep(step: WriterStep, ctx: RunCtx, st: RunState, extra: WriteExtra): Promise<DevAgentResult> {
    const res = await this.writeStepRaw(step, ctx, st, extra);
    if (res.kind === 'applied') {
      ctx.lastWriteAt = Date.now();
      this.noteCodeWrite(ctx, res.files, ctx.lastWriteAt);
    }
    return res;
  }

  protected writeStepRaw(step: WriterStep, ctx: RunCtx, st: RunState, extra: WriteExtra): Promise<DevAgentResult> {
    const kept = (st.planStructured ?? st.memo?.planStructured)?.protected;
    const withPlan = (e: WriteExtra): WriteExtra => ({ ...e, ...(st.plan ? { plan: st.plan } : {}), ...(kept?.length ? { protectedFiles: kept } : {}) });
    const scoped = async (e: WriteExtra): Promise<DevAgentResult> => {
      const slot = await this.mergedSlotOf(st);
      return this.runWriter(ctx, st.key, st.ticket.title, st.settings, withPlan({ ...e, ...(slot && !e.slot ? { slot } : {}) }), st.branches);
    };
    // Development is driven by the conductor (each sub-plan its own worktree, agent, model, territory and slot); the Tests step stays ONE writer over the whole change.
    const single = (): Promise<DevAgentResult> => (step === 'development' ? this.conductDevelopment(ctx, st, extra, scoped) : scoped(extra));
    // The Tests step is per sub-plan too (each writes the tests of its own repository, in its own worktree); the merge stays only for `scoped` calls of a team writer.
    const stepRun = (): Promise<DevAgentResult> => (step === 'tests' ? this.conductDevelopment(ctx, st, extra, scoped, 'tests') : single());
    const repoCwds = (): { repo: string; path: string }[] => [{ repo: this.primaryName(), path: ctx.root }, ...[...ctx.others].map(([repo, o]) => ({ repo, path: o.root }))];
    if (!this.deps.writer) return stepRun();
    return this.deps.writer({ step, runId: ctx.runId, key: st.key, title: st.ticket.title, cwd: ctx.root, extra: withPlan(extra), single: stepRun, scoped, repoCwds });
  }

  /**
   * Development through the conductor. Each sub-plan of the approved plan is one `conduct()` node: its own worktree (its repository's, made before the writer runs), agent and model (the person's
   * picks are already in the stored plan), territory (its own toolset only) and slot (its items, creates and criteria). At most MAX_AT_ONCE run at once, two on one worktree run in order, and a failing
   * sub-plan stops only its dependents: that is `st.conductStop` (Needs you), while the others' edits stay in their worktrees. ONE sub-plan is the same path with no fan-out and returns the writer's own answer.
   * A fix round (a task from Self-Review or the person) goes to the sub-plans whose files it names, else to all. No structured plan: the plain writer, no slot.
   */
  protected async conductDevelopment(ctx: RunCtx, st: RunState, extra: WriteExtra, plain: (e: WriteExtra) => Promise<DevAgentResult>, step: WriterStep = 'development'): Promise<DevAgentResult> {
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
    // The Tests step: only the sub-plans whose repository the change touched, each handed only its own repository's files.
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
   * What a writer outside the conductor is handed (the Tests step's writer, and the team writer's `scoped` calls): the approved structured plan's sub-plan(s) MERGED into one (items, tools, creates; the
   * first one's agent and model, the person's picks already applied). Development does not use this since B8d: the conductor gives each sub-plan its own slot.
   * No structured plan (a mechanical or reused text plan): no slot, so the writer has no items, tools or creates.
   */
  protected async mergedSlotOf(st: RunState): Promise<DevSlot | undefined> {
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

  /** The writer: one engine run. A multi-repo ticket guards every other checkout it touches (each on its own ticket branch) before the approval is even asked. */
  protected runWriter(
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
      // Stage M: the person reviews the diff at Validation (and approves the commit), so the writer does not ask its own "Apply?" first; a proposal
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
}
