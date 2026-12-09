// The conductor. Deterministic code, no model: it runs the approved plan's sub-plans as a DAG by `dependsOn`, at most MAX_AT_ONCE at a time (the rest wait in
// a queue, in DAG then plan order; a plan has no limit on how many it has), one writer per worktree (two sub-plans on the same repo run in order), each with its own agent, model
// and toolset. A failing sub-plan stops its dependents and goes to Needs you; independent sub-plans continue. It runs no creates and no actions (B8c); a sub-plan's work
// is the `run` port, which runs the normal pipeline steps in the sub-plan's worktree.

import { INSTANCE_CAP, type SubPlan } from '../pipeline/planContract.js';
import { territoryOf, type Territory } from './territory.js';

/** How many sub-plans run at once. A constant for now; the 2.5.1 Agents screen exposes it. */
export const MAX_AT_ONCE = INSTANCE_CAP;

export type SubStatus = 'done' | 'failed' | 'skipped';

export interface SubOutcome {
  id: string;
  status: SubStatus;
  /** Why it failed, or which dependency stopped it. */
  reason?: string;
}

/** What a sub-plan runs with: its own agent and model, its worktree key (one writer each), and its territory (only its toolset). */
export interface SubRunContext {
  sub: SubPlan;
  agent: string;
  model: string;
  worktree: string;
  territory: Territory;
}

export interface ConductorPorts {
  /** Runs one sub-plan's pipeline steps in its worktree. A rejection or `{ ok: false }` is a failure of that sub-plan only. */
  run(ctx: SubRunContext): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Activity lines. */
  record?(line: string): void;
  /** Overrides MAX_AT_ONCE (tests; the 2.5.1 screen). */
  maxAtOnce?: number;
  /** The worktree a sub-plan writes in, when the run knows better than the sub-plan's own spelling (the run's primary repo named or left out is ONE worktree). Default: `worktreeOf`. */
  worktreeKey?: (s: SubPlan) => string;
}

export interface ConductorResult {
  outcomes: SubOutcome[];
  /** One line per sub-plan that failed or was stopped: the Needs you text. Empty when everything is done. */
  needsYou: string[];
  /** The most sub-plans that ran at the same time. */
  peak: number;
}

/** The worktree a sub-plan writes in: its repo, or the run's primary one. */
export const worktreeOf = (s: SubPlan): string => (s.repo ?? '').toLowerCase();

export async function conduct(subs: readonly SubPlan[], ports: ConductorPorts): Promise<ConductorResult> {
  const cap = Math.max(1, Math.floor(ports.maxAtOnce ?? MAX_AT_ONCE));
  const say = (l: string): void => ports.record?.(`[jobs-devagent] conductor: ${l}`);
  const treeOf = (s: SubPlan): string => ports.worktreeKey?.(s) ?? worktreeOf(s);
  const status = new Map<string, SubOutcome>();
  const pending = new Set(subs.map((s) => s.id));
  const running = new Map<string, Promise<void>>();
  const busyTrees = new Set<string>();
  let peak = 0;
  const byId = new Map(subs.map((s) => [s.id, s] as const));

  const stop = (id: string, reason: string): void => {
    pending.delete(id);
    status.set(id, { id, status: 'skipped', reason });
    say(`${id} did not run: ${reason}`);
  };
  /** Everything that depends (transitively) on a failed or stopped sub-plan is stopped with it. */
  const cascade = (): void => {
    for (let changed = true; changed; ) {
      changed = false;
      for (const id of [...pending]) {
        const bad = byId.get(id)!.dependsOn.find((d) => status.get(d) && status.get(d)!.status !== 'done');
        if (bad !== undefined) {
          stop(id, `it depends on ${bad}, which ${status.get(bad)!.status === 'failed' ? 'failed' : 'was stopped'}`);
          changed = true;
        }
      }
    }
  };

  const start = (s: SubPlan): void => {
    pending.delete(s.id);
    busyTrees.add(treeOf(s));
    peak = Math.max(peak, running.size + 1);
    say(`${s.id} starts (${running.size + 1} of at most ${cap} at once; agent ${s.agent}, model ${s.model})`);
    const ctx: SubRunContext = { sub: s, agent: s.agent, model: s.model, worktree: treeOf(s), territory: territoryOf(s, ports.record) };
    const p = (async () => {
      let out: SubOutcome;
      try {
        const r = await ports.run(ctx);
        out = r.ok ? { id: s.id, status: 'done' } : { id: s.id, status: 'failed', reason: r.reason };
      } catch (err) {
        out = { id: s.id, status: 'failed', reason: err instanceof Error ? err.message : String(err) };
      }
      status.set(s.id, out);
      busyTrees.delete(treeOf(s));
      running.delete(s.id);
      say(out.status === 'done' ? `${s.id} is done` : `${s.id} failed (Needs you): ${out.reason}`);
    })();
    running.set(s.id, p);
  };

  for (;;) {
    cascade();
    for (const id of subs.map((s) => s.id)) {
      if (running.size >= cap) break;
      if (!pending.has(id)) continue;
      const s = byId.get(id)!;
      if (!s.dependsOn.every((d) => status.get(d)?.status === 'done')) continue;
      if (busyTrees.has(treeOf(s))) continue; // one writer per worktree: it waits for the one running there
      start(s);
    }
    if (running.size === 0) break;
    await Promise.race(running.values());
  }
  // whatever is still pending can never run (an unknown dependency or a cycle that got past the plan checks): said, never dropped
  for (const id of [...pending]) stop(id, 'its dependencies can never finish (an unknown sub-plan or a cycle)');

  const outcomes = subs.map((s) => status.get(s.id)!);
  const needsYou = outcomes.filter((o) => o.status !== 'done').map((o) => `${o.id}: ${o.status === 'failed' ? 'failed' : 'did not run'} (${o.reason ?? 'no reason given'})`);
  return { outcomes, needsYou, peak };
}
