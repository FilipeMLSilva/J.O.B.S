// Planning: the plan, its approval and its lane. One layer of PipelineSession (session.ts); each layer uses only the ones below it.
import { resolvedSubPlans } from './developer.js';
import { closedUnanswered } from '../../autonomy/approvals.js';
import { contextHintFiles } from './candidateFiles.js';
import { ticketHash, type RunMemo } from './runMemory.js';
import { emitPhase } from './progress.js';
import { getBudgetHub, scopeOf } from '../../budget/hub.js';
import { mechanicalPlan, type PlanInput, type PlanResult } from './plan.js';
import { existsInRoots, type StructuredPlan } from './planContract.js';
import { applyPersonPicks } from '../conductor/picks.js';
import { planStopText } from '../conductor/stops.js';
import { directEligible } from '../conductor/lane.js';
import { type RunCtx, RunReplaced, type RunState, type MadePlan, type WriteExtra, MAX_REVISE_ROUNDS, WAITING, type PipelineLocalResult, message, clipText } from './sessionParts.js';
import { SessionSetup } from './sessionSetup.js';

export abstract class SessionPlanning extends SessionSetup {
  // ---- 2. Planning: the plan, then the person's decision on it

  protected async planStep(ctx: RunCtx, st: RunState, first: WriteExtra): Promise<{ plan: string } | { stop: PipelineLocalResult }> {
    const key = st.key;
    this.stepStart('planning', ctx.runId);
    let previous: string | undefined = ctx.replan?.previous;
    let instructions: string | undefined = ctx.replan?.instructions;
    // Continuity. The plan an earlier run wrote for the same ticket text is reused: approved, it is not asked again; otherwise it
    // is asked again as it was (not rewritten). A revise writes a new one. So does a re-plan (the chat, the stage bar, adopted work).
    const saved = ctx.replan ? undefined : st.memo?.plan;
    if (ctx.replan) this.deps.trace(`[jobs-devagent] replan: a new plan is written with your instructions${previous ? ' (the plan it replaces is shown to the planner)' : ''}: ${ctx.replan.instructions.replace(/\s+/g, ' ').slice(0, 300)}`);
    if (saved && st.memo?.planApproved) {
      st.plan = saved;
      // A plan approved before the store existed is kept in it now, so every reader finds it.
      if (this.deps.planStore && !(await this.deps.planStore.read(key).catch(() => undefined))) await this.deps.planStore.save({ key, text: saved, ...(st.memo.planStructured ? { structured: st.memo.planStructured } : {}), approvedAt: st.memo.planAt ?? Date.now() }).catch(() => undefined);
      this.deps.trace(`[jobs-devagent] planning: the plan you approved earlier is used (plan-${key.toUpperCase()}.md); nothing new was written`);
      // An already-approved plan with one sub-plan in one repository is a Direct run too (it did not go through the approval below).
      this.enterLane(st, st.memo.planStructured, saved);
      emitPhase(ctx.runId, 'planning', { id: 'plan', label: 'Use the approved plan', status: 'done' });
      return { plan: saved };
    }
    // A ticket with no criteria of its own gets some proposed before the plan; the Planner plans against them and the plan question shows them
    // proposed by an earlier run of this ticket text and not answered yet: the saved plan was written against these very words
    if (saved && st.memo?.proposed?.length && !this.proposed.has(key.toUpperCase())) this.proposed.set(key.toUpperCase(), st.memo.proposed);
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
        // The Planner says the ticket needs something no available tool can do. Never dropped and never planned around: the person decides.
        const list = made.notAchievable.map((x) => `${x.need} (missing capability: ${x.missingCapability})`).join('; ');
        this.deps.trace(`[jobs-devagent] plan: the Planner says the ticket needs what no available tool can do (Needs you): ${list}`);
        emitPhase(ctx.runId, 'planning', { id: 'plan', label, status: 'failed', detail: 'something the ticket needs cannot be done with the available tools: Needs you' });
        const said = await this.planAgain(ctx, key, round, {
          title: `J.O.B.S: the Planner says ${key} needs what no available tool can do`,
          detail: `${made.notAchievable.map((x) => `- ${x.need} (missing capability: ${x.missingCapability})`).join('\n')}\n\n## Your call\n\n- **Plan the rest without it**: the plan covers everything else and names this as left for you; its criteria stay not verified.\n- **Send back with instructions**: say how it can be done, or that it is already there.\n- **Stop**: nothing was written.`,
          label: 'Plan the rest without it',
          otherwise: `Plan everything the available tools can do. Leave out what follows, name it under Risks as left for the person, and do not list it as notAchievable again:\n${made.notAchievable.map((x) => `- ${x.need}`).join('\n')}`,
        });
        if (said) {
          instructions = [instructions, said].filter(Boolean).join('\n');
          continue;
        }
        return { stop: { kind: 'uncommitted', reason: planStopText('The Planner says the ticket needs what no available tool can do (Needs you):', made.notAchievable.map((x) => ({ head: x.need, tail: `(missing capability: ${x.missingCapability})` }))), files: [] } };
      }
      if (made.refused) {
        // The plan checks refused the Planner's plan twice (a file that is not there, an uncited item, an unmapped criterion, a capability off the list): nothing is shown as a plan, nothing is written.
        const why = made.refused.join(' ');
        this.deps.trace(`[jobs-devagent] plan: the plan checks refused the plan twice (Needs you): ${why}`);
        emitPhase(ctx.runId, 'planning', { id: 'plan', label, status: 'failed', detail: 'the plan checks refused the plan twice: Needs you' });
        const said = await this.planAgain(ctx, key, round, {
          title: `J.O.B.S: the plan for ${key} was refused twice by its checks`,
          detail: `${made.refused.map((x) => `- ${x}`).join('\n')}\n\n## Your call\n\n- **Plan it again**: the Planner gets these reasons and tries once more.\n- **Send back with instructions**: your words go with them (the right file, what to leave out).\n- **Stop**: nothing was written.`,
          label: 'Plan it again',
          otherwise: `The plan checks refused the plan for these reasons; the new plan must not repeat them:\n${made.refused.map((x) => `- ${x}`).join('\n')}`,
        });
        if (said) {
          instructions = [instructions, said].filter(Boolean).join('\n');
          continue;
        }
        return { stop: { kind: 'uncommitted', reason: planStopText("The plan checks refused the Planner's plan twice (Needs you):", made.refused.map((head) => ({ head }))), files: [] } };
      }
      if (reuse) this.deps.trace(`[jobs-devagent] planning: the plan written earlier for ${key.toUpperCase()} is asked again (not rewritten)`);
      st.plan = made.text;
      if (!reuse) await this.rememberPlan(st, made.text, false, made.structured);
      emitPhase(ctx.runId, 'planning', { id: 'plan', label, status: 'done', ...('model' in made && made.model ? { detail: made.model } : {}) });
      // A
      // structured plan none of whose existing-file targets is in this run's checkout is never passed by autonomy: the person sees it
      const targetGuard = made.structured ? await this.planTargetGuard(ctx, made.structured) : undefined;
      if (targetGuard) this.deps.trace(`[jobs-devagent] plan: ${targetGuard}; the plan question is asked even in autonomous mode`);
      const a = await this.askStep(ctx, key, 'planning', {
        ...(targetGuard ? { guard: targetGuard } : {}),
        title: `J.O.B.S: approve the plan for ${key}?`,
        // The WHOLE plan: the chat shows it in full (a popup shows its start only, autonomy/approvals.ts clipForPopup).
        detail: `${made.note ? `${made.note}\n\n` : ''}${clipText(made.text, 30_000)}${proposed ? `\n\n## Acceptance criteria proposed by J.O.B.S (${key.toUpperCase()} has none)\n${proposed.join('\n')}\n\nApproving the plan also makes these the ticket's acceptance criteria: they are written into ${key.toUpperCase()}'s description in Jira, and the change is checked against them. To change them, answer in chat with the criteria you want.` : ''}\n\nNothing is written until you approve. The plan is kept in plan-${key.toUpperCase()}.md; the developer agent follows it. Answer in chat to change it.`,
        label: 'Approve plan',
        action: 'plan-approve',
        repos: [{ repo: this.primaryName(), files: ['the plan'] }],
      });
      this.noteAuto('planning', a);
      if (a.action === 'decline') {
        this.deps.trace('[jobs-devagent] pipeline plan declined');
        return { stop: { kind: 'uncommitted', reason: closedUnanswered(a) ? `${WAITING} the plan question was closed, so nothing was written.` : 'You declined the plan. Nothing was written.', files: [] } };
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
      // A simple single-repo ticket is a Direct run (one sub-plan, no fan-out) until a trigger escalates it.
      this.enterLane(st, made.structured, approved);
      await this.rememberPlan(st, approved, true, made.structured);
      await this.deps.planStore?.save({ key: st.key, text: approved, ...(made.structured ? { structured: made.structured } : {}), approvedAt: Date.now() }).catch((err) => this.deps.trace(`[jobs-devagent] plan: the approved plan could not be kept in run storage (${message(err)})`));
      return { plan: approved };
    }
  }

  /**
   * A plan that could not be made is a question, not the end of the run: what the person answers goes to the Planner. Undefined: they stopped it, nobody answered,
   * or it was asked too often. No mode answers it (it carries a guard).
   */
  protected async planAgain(ctx: RunCtx, key: string, round: number, q: { title: string; detail: string; label: string; otherwise: string }): Promise<string | undefined> {
    if (round >= MAX_REVISE_ROUNDS) return undefined;
    try {
      const a = await this.askStep(ctx, key, 'planning', { title: q.title, detail: q.detail, label: q.label, action: 'plan-approve', repos: [{ repo: this.primaryName(), files: ['the plan'] }], guard: 'there is no usable plan yet' });
      if (a.action === 'revise') return `${q.otherwise}\nWhat the person says about it (it takes precedence):\n${a.instructions}`;
      if (a.action === 'approve') return a.notes?.trim() ? `${q.otherwise}\n${a.notes.trim()}` : q.otherwise;
    } catch (err) {
      if (err instanceof RunReplaced) throw err;
    }
    return undefined;
  }

  /** An approved plan is a Direct run when it is simple (one sub-plan, one repository, no cross-repo link) and the lane is on; a run already escalated stays Planned. */
  protected enterLane(st: RunState, structured: StructuredPlan | undefined, text: string): void {
    if (!this.deps.lane || st.lane === 'planned') return;
    const direct = directEligible({ plan: structured ?? { plan: text, items: [], criteriaMapping: [], capabilities: [], risks: [] }, ticketText: `${st.ticket.title}
${st.ticket.description ?? ''}`, repo: this.primaryName(), enabled: this.deps.lane.enabled() });
    st.lane = direct ? 'direct' : 'planned';
    if (direct) this.deps.trace('[jobs-devagent] Lane: Direct (one sub-plan in one repository, no fan-out)');
  }

  /** The plan of this ticket text, and whether it was approved, for the next run (runMemory.ts). */
  protected async rememberPlan(st: RunState, plan: string, approved: boolean, structured?: StructuredPlan): Promise<void> {
    if (!this.deps.memory) return;
    const memo: RunMemo = { ...(st.memo ?? { ticket: ticketHash(st.ticket), research: st.ticketResearch ?? st.research }), text: st.ticket, plan, planAt: Date.now(), planApproved: approved, ...(st.memo?.deliveredPlan ? { followUp: true } : {}) };
    // another plan: what Development finished was the earlier one
    if (st.memo?.plan !== undefined && st.memo.plan !== plan) delete memo.developed;
    const proposed = approved ? undefined : this.proposed.get(st.key.toUpperCase());
    if (proposed?.length) memo.proposed = proposed;
    else delete memo.proposed;
    if (structured) memo.planStructured = structured;
    else delete memo.planStructured;
    st.memo = memo;
    await this.deps.memory.write(st.key, memo).catch(() => undefined);
  }

  /** The plan: the planner port when wired, else (or when it fails, with a note in the trace) the mechanical one. Never throws. */
  protected async makePlan(ctx: RunCtx, st: RunState, first: WriteExtra, previous?: string, instructions?: string): Promise<MadePlan> {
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
      // What the deterministic plan checks read: how many criteria there are, and the repo search over this run's checkouts.
      const agents = await Promise.resolve(this.deps.roster?.agents()).catch(() => undefined);
      const models = await Promise.resolve(this.deps.roster?.models()).catch(() => undefined);
      const env = { criteriaCount: criteria.length, fileExists: (repo: string | undefined, path: string) => existsInRoots(this.e2eRoots(ctx), repo, path), ...(agents ? { agents } : {}), ...(models ? { models } : {}) };
      const r = await planner.generate(input, env).catch((err): PlanResult => ({ ok: false, reason: message(err) }));
      if (!r.ok && r.refused && r.refused.length > 0) return { text: '', refused: r.refused };
      if (!r.ok && r.notAchievable && r.notAchievable.length > 0) return { text: '', notAchievable: r.notAchievable };
      if (r.ok) {
        this.deps.trace(`[jobs-devagent] plan written${r.model ? ` by ${r.model}` : ''}${r.note ? ` (${r.note})` : ''}`);
        await planner.save?.(st.key, r.text).catch(() => undefined);
        // The person's own pick replaces the Planner's agent or model for a sub-plan; each replacement is one Activity line.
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

  /** The existing files the approved plan targets (`repo: path` in a multi-repo run), at most 12. */
  /** Why autonomy may not approve this plan: it names no existing file to change, or none of the ones it names is in this run's checkouts. */
  protected async planTargetGuard(ctx: RunCtx, plan: NonNullable<RunState['planStructured']>): Promise<string | undefined> {
    const named = resolvedSubPlans(plan).flatMap((sub) => sub.items.flatMap((it) => it.files.filter((f) => !f.new).map((f) => ({ path: f.path.replace(/\\/g, '/'), repo: f.repo ?? sub.repo }))));
    const creates = resolvedSubPlans(plan).some((sub) => sub.items.some((it) => it.files.some((f) => f.new)));
    if (!named.length) return creates ? undefined : 'the plan names no file of the repository to change';
    const listing = await this.deps.candidates?.repoFiles(ctx.root).files().catch(() => undefined);
    if (!listing) return undefined;
    const have = new Set(listing.map((f) => f.replace(/\\/g, '/')));
    const here = named.filter((f) => !f.repo || f.repo === this.primaryName());
    if (here.length && here.every((f) => !have.has(f.path))) return `none of the ${here.length} file(s) the plan changes is in ${this.primaryName()} (${here.slice(0, 3).map((f) => f.path).join(', ')}): the plan may target the wrong repository or feature`;
    return undefined;
  }
}
