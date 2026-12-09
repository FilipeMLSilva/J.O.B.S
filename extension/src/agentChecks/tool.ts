// The entry points over the pure core: the `jobs_checkAgent` LM tool (the Scaffold Agent chat calls it after every edit and relays what it says), the
// "refresh the baselines" command (ruling 4: before a release, never automatic) and the lookup the Agents screen's amber line reads. Everything the window supplies
// comes in through `CheckDeps`, so tests drive `run(input, deps)` with a fake `ask`. `vscode`-free. Registration (`lmtools/register.ts`, `package.json`) is a pending edit.

import { compare } from './compare.js';
import { loadFixtureSet, type FixtureSource } from './fixtures.js';
import { estimateRun, runSlot, type CheckAsk } from './runner.js';
import { agentHash, baselineKey, candidateKey, type CheckStore } from './store.js';
import { isCheckableSlot, noChecksSentence, REVIEW_FLOOR_NOTE, type CheckableSlot, type Comparison, type FixtureOutcome, type SlotRun } from './types.js';

export interface AgentText {
  /** The agent file's whole text: what the key's hash is taken from, so an edit is a new key. */
  text: string;
  /** What production renders as the call's instructions (a section of the file, or its body). Undefined: the input alone. */
  instructions?: string;
}

export interface CheckDeps {
  fixtures: FixtureSource;
  store: CheckStore;
  ask: CheckAsk;
  /** Where this agent is assigned or declares a slot, with the model each resolves to. With `slot`: that slot even when the agent is not assigned to it (its resolved model). */
  targets(agent: string, slot?: string): Promise<{ slot: string; model: string }[]>;
  /** The agent's file, or undefined when it has none (removed). */
  agentText(agent: string, slot: CheckableSlot): Promise<AgentText | undefined>;
  /** The J.O.B.S default agent of the slot (the baseline's agent). */
  defaultText(slot: CheckableSlot): Promise<AgentText>;
  /** Every (slot, model) a baseline is needed for: the slots' resolved models and their defaults. */
  baselineTargets(): Promise<{ slot: string; model: string }[]>;
  /** A model's own token count for the estimate; absent or failing: chars/4. */
  count?(text: string): Promise<number>;
  /** Shows a line to the person before the run (the estimate). */
  notify?(line: string): void;
  /** Called after results were stored (a run, a baseline refresh): an open Agents screen reads them again. A throw is swallowed. */
  changed?(): void;
  now?: () => number;
}

export const CHECK_AGENT_TOOL_NAME = 'jobs_checkAgent';

/**
 * The store key of ONE candidate result. The runner (`checkAgentRun`) writes with it and the Agents screen (`comparisonFor`) reads with it: a single assembly, so the two
 * can never disagree on what the agent file hash, the slot, the model and the fixture version are. The model and the agent come from pick.ts on both sides.
 */
export const keyOfRun = (at: AgentText, slot: CheckableSlot, model: string, fixtureVersion: string): string => candidateKey(agentHash(at.text), slot, model, fixtureVersion);

const notifyChanged = (deps: Pick<CheckDeps, 'changed'>): void => {
  try {
    deps.changed?.();
  } catch {
    // a redraw failing must not fail the check
  }
};

const MAX_FAILS_SHOWN = 6;

const failLine = (o: FixtureOutcome, plants: Map<string, string>): string | undefined => {
  if (o.outcome === 'pass') return undefined;
  const what = plants.get(o.id) ?? o.id;
  if (o.outcome === 'fail') return `- ${what} (${o.id}): failed on ${o.on === 'parse' ? 'the answer shape' : o.on === 'verify' ? "the step's own checks" : 'the planted expectation'}: ${o.reasons.slice(0, 3).join('; ') || 'no reason given'}`;
  return `- ${what} (${o.id}): not run: ${o.reason === 'credit-cap' ? 'credit cap' : o.reason}${o.detail ? ` (${o.detail.slice(0, 160)})` : ''}`;
};

const summary = (slot: CheckableSlot, model: string, run: SlotRun): string => {
  if (run.notRun) return `${slot} on ${model}: NOT RUN (${run.notRun === 'credit-cap' ? 'credit cap' : run.notRun}). ${run.passed} of ${run.total} ran and passed; this is not a pass.`;
  return `${slot} on ${model}: ${run.passed} of ${run.total} checks passed.`;
};

const comparisonLine = (c: Comparison): string => {
  switch (c.kind) {
    case 'parity':
      return 'The same as the J.O.B.S default on this model: nothing to show on the Agents screen.';
    case 'better':
      return `Better than the J.O.B.S default on this model (it passed ${c.baseline} of ${c.total}).`;
    case 'worse':
      return `WORSE than the J.O.B.S default on this model (it passed ${c.baseline} of ${c.total}; this one fell behind on ${c.regressions.join(', ') || 'some checks'}). The Agents screen shows the amber line; assigning is still allowed.`;
    case 'not-run':
      return c.reason === 'no-baseline' ? `There is no baseline for the J.O.B.S default on this model yet${c.detail ? ` (${c.detail})` : ''}, so there is nothing to compare with. "J.O.B.S: Refresh agent check baselines" measures it.` : '';
  }
};

/** The `jobs_checkAgent` tool. Never throws: the answer is the text the chat relays. */
export async function checkAgentRun(input: Record<string, unknown>, deps: CheckDeps | undefined): Promise<string> {
  const agent = typeof input.agent === 'string' ? input.agent.trim() : '';
  const slotArg = typeof input.slot === 'string' && input.slot.trim() ? input.slot.trim() : undefined;
  if (!agent) return 'Needs the agent (its file name without .agent.md).';
  if (!deps) return 'The agent checks are not available in this window, so nothing was checked. Say so; do not report a result.';
  const out: string[] = [];
  try {
    const targets = await deps.targets(agent, slotArg);
    if (targets.length === 0) return `${agent} is not assigned to any step and declares none, so there is nothing to check. Give the step with "slot", or assign the agent on the Agents screen.`;
    const seen = new Set<string>();
    for (const t of targets) {
      const key = `${t.slot}|${t.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!isCheckableSlot(t.slot)) {
        out.push(noChecksSentence(t.slot));
        continue;
      }
      const slot: CheckableSlot = t.slot;
      if (slot === 'review') out.push(REVIEW_FLOOR_NOTE);
      const set = await loadFixtureSet(deps.fixtures, slot);
      if (!set || set.fixtures.length === 0) {
        out.push(`${slot}: the check did not start: ${set?.errors.join('; ') || 'there are no fixtures for this step'}. Say so; do not report a result.`);
        continue;
      }
      const at = await deps.agentText(agent, slot);
      if (!at) {
        out.push(`${slot}: the check did not start: the agent ${agent} has no file. Say so; do not report a result.`);
        continue;
      }
      const k = keyOfRun(at, slot, t.model, set.version);
      let run = await deps.store.getComplete(k);
      let fresh = false;
      if (!run) {
        const est = await estimateRun(set, at.instructions, deps.count);
        const estLine = `Checking ${agent} on ${slot} (${t.model}): ${est.calls} model calls, about ${est.inputTokens} input tokens${est.estimated ? ' (estimated)' : ''}, plus the answers.`;
        deps.notify?.(estLine);
        out.push(estLine);
        run = await runSlot({ set, agent, model: t.model, ...(at.instructions ? { instructions: at.instructions } : {}), ask: deps.ask, ...(deps.now ? { now: deps.now } : {}) });
        fresh = true;
        await deps.store.put(k, run).catch(() => undefined);
        notifyChanged(deps);
      }
      const baseline = await deps.store.get(baselineKey(slot, t.model, set.version));
      const cmp = compare(run, baseline);
      const plants = new Map(set.fixtures.map((f) => [f.id, f.plants]));
      const fails = run.fixtures.map((o) => failLine(o, plants)).filter((l): l is string => l !== undefined);
      out.push(
        [
          summary(slot, t.model, run) + (fresh ? '' : ' (unchanged since the last check: the agent file, the model and the fixtures are the same)'),
          ...fails.slice(0, MAX_FAILS_SHOWN),
          ...(fails.length > MAX_FAILS_SHOWN ? [`- and ${fails.length - MAX_FAILS_SHOWN} more`] : []),
          comparisonLine(cmp),
          ...(set.errors.length ? [`Fixture files that did not load: ${set.errors.join('; ')}`] : []),
        ]
          .filter(Boolean)
          .join('\n'),
      );
    }
  } catch (err) {
    out.push(`The check did not complete: ${err instanceof Error ? err.message : String(err)}. Say so; do not report a result.`);
  }
  return out.join('\n\n');
}

/** "J.O.B.S: Refresh agent check baselines": the J.O.B.S default agent of every checkable step, on every model a step resolves to, over the current fixtures. Before a release. */
export async function refreshBaselines(deps: CheckDeps, only?: string): Promise<string> {
  const lines: string[] = [];
  try {
    const seen = new Set<string>();
    for (const t of await deps.baselineTargets()) {
      if (!isCheckableSlot(t.slot) || (only && only !== t.slot) || seen.has(`${t.slot}|${t.model}`)) continue;
      seen.add(`${t.slot}|${t.model}`);
      const set = await loadFixtureSet(deps.fixtures, t.slot);
      if (!set || set.fixtures.length === 0) {
        lines.push(`${t.slot}: no fixtures${set?.errors.length ? ` (${set.errors.join('; ')})` : ''}, so no baseline.`);
        continue;
      }
      const at = await deps.defaultText(t.slot);
      const est = await estimateRun(set, at.instructions, deps.count);
      deps.notify?.(`Baseline for ${t.slot} on ${t.model}: ${est.calls} model calls, about ${est.inputTokens} input tokens${est.estimated ? ' (estimated)' : ''}, plus the answers.`);
      const run = await runSlot({ set, agent: 'baseline', model: t.model, ...(at.instructions ? { instructions: at.instructions } : {}), ask: deps.ask, ...(deps.now ? { now: deps.now } : {}) });
      await deps.store.put(baselineKey(t.slot, t.model, set.version), run);
      notifyChanged(deps);
      lines.push(`Baseline: ${summary(t.slot, t.model, run)}`);
    }
  } catch (err) {
    lines.push(`The baseline refresh did not complete: ${err instanceof Error ? err.message : String(err)}`);
  }
  return lines.length > 0 ? lines.join('\n') : 'There is no checkable step to measure a baseline for.';
}

/** What a baseline refresh would send, before anything is: the (step, model) pairs, the model calls and the input tokens (estimated unless the model counts). */
export async function baselineEstimate(deps: CheckDeps, only?: string): Promise<{ targets: number; calls: number; inputTokens: number; estimated: boolean }> {
  let targets = 0;
  let calls = 0;
  let inputTokens = 0;
  let estimated = false;
  const seen = new Set<string>();
  for (const t of await deps.baselineTargets()) {
    if (!isCheckableSlot(t.slot) || (only && only !== t.slot) || seen.has(`${t.slot}|${t.model}`)) continue;
    seen.add(`${t.slot}|${t.model}`);
    const set = await loadFixtureSet(deps.fixtures, t.slot);
    if (!set || set.fixtures.length === 0) continue;
    const est = await estimateRun(set, (await deps.defaultText(t.slot)).instructions, deps.count);
    targets += 1;
    calls += est.calls;
    inputTokens += est.inputTokens;
    estimated = estimated || est.estimated;
  }
  return { targets, calls, inputTokens, estimated };
}

/** The palette command's body: the estimate is shown and the person says Run BEFORE any model call (spending is never silent); a Cancel spends nothing. */
export async function refreshBaselinesAfterConfirm(deps: CheckDeps, confirm: (estimate: string) => Promise<boolean>, only?: string): Promise<string> {
  const e = await baselineEstimate(deps, only).catch(() => undefined);
  if (e && e.calls === 0) return 'There is no checkable step to measure a baseline for.';
  const text = e
    ? `Measure the J.O.B.S default agent as the baseline: ${e.targets} step and model pair(s), ${e.calls} model calls, about ${e.inputTokens} input tokens${e.estimated ? ' (estimated)' : ''}, plus the answers. These use your Copilot credits (capped).`
    : 'Measure the J.O.B.S default agent as the baseline on every checkable step and model. This uses your Copilot credits (capped); the estimate could not be made.';
  let run = false;
  try {
    run = await confirm(text);
  } catch {
    run = false;
  }
  if (!run) return 'Cancelled: nothing was run and nothing was spent.';
  return refreshBaselines(deps, only);
}

/** For the Agents screen: the comparison of what the store holds for (agent, slot, model), or undefined. A result under another file hash, model or fixture version is a miss: silent. */
export async function comparisonFor(deps: Pick<CheckDeps, 'fixtures' | 'store' | 'agentText'>, agent: string, slot: string, model: string): Promise<Comparison | undefined> {
  if (!isCheckableSlot(slot)) return undefined;
  const set = await loadFixtureSet(deps.fixtures, slot);
  const at = await deps.agentText(agent, slot);
  if (!set || set.fixtures.length === 0 || !at) return undefined;
  const run = await deps.store.get(keyOfRun(at, slot, model, set.version));
  if (!run) return undefined;
  return compare(run, await deps.store.get(baselineKey(slot, model, set.version)));
}

/** The tool's definition fields (the shape of `LmToolDef` in lmtools/core.ts, minus `run`): registration adds `run: (i, d) => checkAgentRun(i, d.agentChecks?.())`. */
export const CHECK_AGENT_DEF = {
  name: CHECK_AGENT_TOOL_NAME,
  mode: 'any' as const,
  costsModelCall: true,
  maxChars: 6000,
  invocation: (i: Record<string, unknown>): string => `J.O.B.S: checking the agent ${String(i.agent ?? '')}${typeof i.slot === 'string' && i.slot ? ` on ${i.slot}` : ''}`,
  confirmation: (i: Record<string, unknown>): { title: string; message: string } => ({
    title: `Run the checks for ${String(i.agent ?? 'this agent')}?`,
    message: 'J.O.B.S will run the planted fixtures of the step through the Copilot model the step uses, and compare the result with the J.O.B.S default. Each fixture is one model call and counts against your credit caps; a cap stops the run.',
  }),
};
