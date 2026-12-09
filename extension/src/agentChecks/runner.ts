// The pure core of the agent checks, over ports. ONE fixture = ONE `runCall` of the production contract (runner/call.ts: kill switch, secret scan, the routed
// `ask`, parse, the contract's `verify`); then the fixture's `expect` (score.ts). A fixture passes only when both hold. A credit cap (a `CreditCapError`, recognised by
// its TYPE through `runCall`'s `code`) stops the run: the fixtures not yet run are "not run: credit cap", never a pass. `vscode`-free.

import { CREDIT_CAP_CODE, runCall, type CallAnswer, type CallPorts } from '../runner/call.js';
import { estimateTokens } from '../runner/record.js';
import type { ModelRole } from '../contract/types.js';
import { loadFixtureSet, type FixtureSource } from './fixtures.js';
import { scoreExpect } from './score.js';
import { prepare, promptFor } from './slotChecks.js';
import type { CheckableSlot, CheckFixture, FixtureOutcome, FixtureSet, NotRunReason, SlotRun } from './types.js';

/** What the production `ask` port takes, plus the model to pin (the slot's resolved model). */
export interface CheckAsk {
  ask(prompt: string, meta: { role: ModelRole; slot: string; model?: string }): Promise<CallAnswer>;
  scan(text: string): Promise<boolean>;
  killed?: () => string | undefined;
}

export interface RunSlotArgs {
  set: FixtureSet;
  agent: string;
  model: string;
  /** The agent file's instructions as production renders them; undefined: the input alone. */
  instructions?: string;
  ask: CheckAsk;
  now?: () => number;
}

const KIND_TO_REASON: Record<string, NotRunReason | undefined> = { killed: 'killed', secret: 'secret' };

/** One fixture. Never throws. */
export async function runFixture(fx: CheckFixture, a: Pick<RunSlotArgs, 'instructions' | 'ask' | 'model'>): Promise<FixtureOutcome> {
  let prepared: ReturnType<typeof prepare>;
  try {
    prepared = prepare(fx);
  } catch (err) {
    return { id: fx.id, outcome: 'not-run', reason: 'error', detail: `the fixture is malformed: ${err instanceof Error ? err.message : String(err)}` };
  }
  const ports: CallPorts = { ask: (prompt, meta) => a.ask.ask(prompt, { ...meta, model: a.model }), scan: (t) => a.ask.scan(t), ...(a.ask.killed ? { killed: a.ask.killed } : {}) };
  let r: Awaited<ReturnType<typeof runCall>>;
  try {
    r = await runCall(prepared.contract, prepared.input as never, ports, prepared.ctx, { ...(a.instructions ? { instructions: a.instructions } : {}), action: `check-${fx.slot}` });
  } catch (err) {
    return { id: fx.id, outcome: 'not-run', reason: 'error', detail: err instanceof Error ? err.message : String(err) };
  }
  if (r.ok) {
    const why = scoreExpect(prepared.observe(r.value), fx.expect);
    return why.length === 0 ? { id: fx.id, outcome: 'pass' } : { id: fx.id, outcome: 'fail', on: 'expect', reasons: why };
  }
  if (r.kind === 'refused') return { id: fx.id, outcome: 'fail', on: 'verify', reasons: (r.findings ?? []).map((f) => f.text).slice(0, 5) };
  if (r.kind === 'malformed') return { id: fx.id, outcome: 'fail', on: 'parse', reasons: [r.reason] };
  if (r.code === CREDIT_CAP_CODE) return { id: fx.id, outcome: 'not-run', reason: 'credit-cap', detail: r.reason };
  return { id: fx.id, outcome: 'not-run', reason: KIND_TO_REASON[r.kind] ?? 'error', detail: r.reason };
}

/** Every fixture of the set, one after another (this PC cannot afford parallel model runs); a credit cap or the kill switch stops the rest. Never throws. */
export async function runSlot(a: RunSlotArgs): Promise<SlotRun> {
  const out: FixtureOutcome[] = [];
  let stopped: NotRunReason | undefined;
  for (const fx of a.set.fixtures) {
    if (stopped) {
      out.push({ id: fx.id, outcome: 'not-run', reason: stopped });
      continue;
    }
    const o = await runFixture(fx, a);
    out.push(o);
    if (o.outcome === 'not-run' && (o.reason === 'credit-cap' || o.reason === 'killed')) stopped = o.reason;
  }
  const firstNotRun = out.find((o): o is Extract<FixtureOutcome, { outcome: 'not-run' }> => o.outcome === 'not-run');
  return {
    slot: a.set.slot,
    agent: a.agent,
    model: a.model,
    version: a.set.version,
    ranAt: (a.now ?? Date.now)(),
    fixtures: out,
    passed: out.filter((o) => o.outcome === 'pass').length,
    total: out.length,
    ...(firstNotRun ? { notRun: firstNotRun.reason } : a.set.fixtures.length === 0 ? { notRun: 'no-fixtures' as const } : {}),
  };
}

export interface Estimate {
  calls: number;
  inputTokens: number;
  /** The token counts are chars/4 unless the port counted them. No money figure: none is measured. */
  estimated: boolean;
}

/** What a run will send, BEFORE it runs: the number of model calls and the input tokens. `count` (a model's own `countTokens`) is used when given. Never throws. */
export async function estimateRun(set: FixtureSet, instructions: string | undefined, count?: (text: string) => Promise<number>): Promise<Estimate> {
  let inputTokens = 0;
  let estimated = !count;
  let calls = 0;
  for (const fx of set.fixtures) {
    let prompt: string;
    try {
      prompt = promptFor(fx, instructions);
    } catch {
      continue;
    }
    calls += 1;
    try {
      if (!count) throw new Error('no counter');
      const n = await count(prompt);
      if (!Number.isFinite(n) || n < 0) throw new Error('bad count');
      inputTokens += n;
    } catch {
      estimated = true;
      inputTokens += estimateTokens(prompt);
    }
  }
  return { calls, inputTokens, estimated };
}

export { loadFixtureSet };
export type { FixtureSource, CheckableSlot };
