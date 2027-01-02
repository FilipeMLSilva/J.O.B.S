// Carries a run of a flow from one step to the next. What it promises, each with a test:
//   - a line is written BEFORE the thing it speaks of happens, so a window that dies leaves a true record, and another one goes on from it;
//   - a step that only reads is done again; one that spends asks first; one that WRITES is never repeated: it looks whether it is there already, and asks when it
//     is not, or when it cannot tell;
//   - no answer is never a yes;
//   - a step has no rights of its own: it is the function the button calls, with that function's own guards.
// Free of `vscode`.

import { StoppedWaiting } from '../pace/pace.js';
import { durationMs } from './file.js';
import { waysOf } from './facts.js';
import { ended, stateOf, valuesFor, type Given, type Line, type RunState } from './state.js';
import type { FlowFile, Link, StepDef, Value } from './types.js';

export interface StepResult {
  way: string;
  given?: Given;
  /** One short sentence for the history. */
  note?: string;
  /** An outside step began its work, and that goes on by itself. */
  under?: true;
  /** What it cost, when a model worked. Kept also when it failed: it was spent. */
  credits?: number;
}

export interface EnginePorts {
  catalogue(id: string): StepDef | undefined;
  /** Writes one line of a run to the disk, and returns it as it was kept (secrets masked) when it is there. */
  write(run: string, line: Line): Promise<Line>;
  /** Does one step. A throw counts as `failed`. `run` and `step` make the marker a write carries. */
  act(def: StepDef, values: Record<string, Value>, at: { run: string; step: string; credits?: number }): Promise<StepResult>;
  /** How the work an outside step began stands: how it ended, `undefined` while it goes on, `gone` when there is none (the window died before it began it). */
  settled?(def: StepDef, values: Record<string, Value>, at: { run: string; step: string; since: number }): Promise<StepResult | 'gone' | undefined>;
  /** Is what an interrupted write would have made there? `undefined`: it could not be told. */
  there(def: StepDef, values: Record<string, Value>, at: { run: string; step: string }): Promise<boolean | undefined>;
  /** Why nothing may go on now: Stop all, the flow paused, its limit for the day reached. Asked before every step. */
  hold(def: StepDef): Promise<string | undefined>;
  now(): number;
}

export interface Going {
  run: string;
  flow: FlowFile;
  links: readonly Link[];
  lines: Line[];
}

const TRIES = 3;
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const short = (s: string): string => s.replace(/\s+/g, ' ').trim().slice(0, 300);

export class FlowEngine {
  constructor(private readonly p: EnginePorts) {}

  state(g: Going): RunState {
    return stateOf(g.flow, g.links, g.lines, (id) => this.p.catalogue(id));
  }

  private async put(g: Going, line: Line): Promise<void> {
    g.lines.push(await this.p.write(g.run, line));
  }

  /**
   * Goes on until nothing can: the end, a person's answer, or a hold (returned, so the screen can say it). `fresh` is false when the run was found without a window:
   * a step that had begun is then looked at before anything else.
   */
  async go(g: Going, fresh = true): Promise<{ state: RunState; held?: string }> {
    const waits = fresh ? undefined : await this.pickUp(g);
    if (waits) return { state: this.state(g), held: waits };
    for (;;) {
      const s = this.state(g);
      if (s.over) return { state: s };
      const next = Object.keys(g.flow.steps).find((id) => s.steps[id] === 'ready');
      if (!next) {
        if (!ended(s)) return { state: s };
        const failed = Object.entries(s.ways).filter(([id, way]) => way === 'failed' && !g.links.some((l) => l.from === id && l.way === 'failed'));
        await this.put(g, { t: 'over', at: this.p.now(), how: failed.length ? 'failed' : 'done', ...(failed.length ? { note: this.nameOf(g, failed[0]![0]) } : {}) });
        return { state: this.state(g) };
      }
      const def = this.p.catalogue(g.flow.steps[next]!.use)!;
      const held = await this.p.hold(def).catch((e: unknown) => `it could not be checked whether it may go on: ${msg(e)}`); // a guard that cannot answer is a no
      if (held) return { state: s, held };
      await this.step(g, next, def, s);
    }
  }

  private nameOf(g: Going, step: string): string {
    return this.p.catalogue(g.flow.steps[step]!.use)?.name ?? step;
  }

  private async step(g: Going, id: string, def: StepDef, s: RunState): Promise<void> {
    if (def.effect === 'ask') {
      const ms = durationMs(g.flow.steps[id]!.after ?? '');
      return this.put(g, { t: 'ask', at: this.p.now(), step: id, ...(ms ? { until: this.p.now() + ms } : {}) });
    }
    await this.put(g, { t: 'begin', at: this.p.now(), step: id });
    await this.act(g, id, def, s);
  }

  private async act(g: Going, id: string, def: StepDef, s: RunState): Promise<void> {
    const values = valuesFor(g.flow, id, s.given);
    const credits = g.flow.steps[id]!.atMost?.credits;
    let out: StepResult | undefined;
    for (let n = 1; !out; n++) {
      try {
        out = await this.p.act(def, values, { run: g.run, step: id, ...(credits ? { credits } : {}) });
      } catch (e) {
        if (e instanceof StoppedWaiting) throw e; // the person ended the run while it waited for a service: the runner writes that down
        // only a read is simply tried again: a second write, or a second paid answer, is a person's decision
        if (def.effect !== 'read' || n >= TRIES) out = { way: 'failed', note: msg(e) };
      }
    }
    if (out.under) return; // it runs: `pickUp` asks for its end
    await this.close(g, id, def, out);
  }

  private async close(g: Going, id: string, def: StepDef, out: StepResult): Promise<void> {
    if (!waysOf(g.flow.steps[id]!, def).includes(out.way)) out = { way: def.ways.includes('failed') ? 'failed' : def.ways[0]!, note: out.note ?? 'it ended in a way J.O.B.S does not know', ...(out.credits ? { credits: out.credits } : {}) };
    await this.put(g, { t: 'end', at: this.p.now(), step: id, way: out.way, ...(out.given && out.way !== 'failed' ? { given: out.given } : {}), ...(out.note ? { note: short(out.note) } : {}), ...(out.credits ? { credits: out.credits } : {}) });
  }

  /** The window that ran this died. Each step it had begun is settled by what it does to the world. */
  private async pickUp(g: Going): Promise<string | undefined> {
    const s = this.state(g);
    for (const [id, st] of Object.entries(s.steps)) {
      if (st !== 'runs' || s.over) continue;
      const def = this.p.catalogue(g.flow.steps[id]!.use)!;
      if (def.outside) {
        // that work went on without this run: its end is looked at whatever holds the run now
        const begun = g.lines.filter((l) => l.t === 'begin' && l.step === id);
        const r = await this.p.settled?.(def, valuesFor(g.flow, id, s.given), { run: g.run, step: id, since: begun[0]?.at ?? 0 });
        if (r === undefined) continue;
        if (r !== 'gone') {
          await this.close(g, id, def, r);
          continue;
        }
        if (begun.length >= TRIES) {
          await this.close(g, id, def, { way: 'failed', note: `It was begun ${TRIES} times and did not go on.` });
          continue;
        }
      }
      const held = await this.p.hold(def).catch((e: unknown) => msg(e));
      if (held) return held; // it is settled when the run may go on
      if (def.outside) {
        await this.put(g, { t: 'begin', at: this.p.now(), step: id });
        await this.act(g, id, def, s);
      } else if (def.effect === 'write') {
        const is = await this.p.there(def, valuesFor(g.flow, id, s.given), { run: g.run, step: id }).catch(() => undefined);
        if (is) await this.put(g, { t: 'end', at: this.p.now(), step: id, way: def.ways[0]!, note: 'It was interrupted, and is there.' });
        else await this.put(g, { t: 'ask', at: this.p.now(), step: id, again: true, note: is === false ? 'It was interrupted before it was written.' : 'It was interrupted, and J.O.B.S could not check whether it was written.' });
      } else if (def.spends) await this.put(g, { t: 'ask', at: this.p.now(), step: id, again: true, note: 'It was interrupted. Running it again costs credits again.' });
      else await this.act(g, id, def, s);
    }
    return undefined;
  }

  /**
   * A person answered. The first answer counts: a second one, from another window or after the time ran out, changes nothing and is told so. `given` is what the
   * step gives with this way (the approved text, word for word).
   */
  async answer(g: Going, step: string, way: string, given?: Given): Promise<boolean> {
    const s = this.state(g);
    const ask = s.asks[step];
    if (!ask || s.over) return false;
    const def = this.p.catalogue(g.flow.steps[step]!.use)!;
    if (ask.again) {
      if (way === 'yes') {
        await this.put(g, { t: 'begin', at: this.p.now(), step });
        await this.act(g, step, def, s);
      } else await this.put(g, { t: 'end', at: this.p.now(), step, way: def.ways.includes('failed') ? 'failed' : def.ways[0]!, note: 'You said not to run it again.' });
      return true;
    }
    if (!def.ways.includes(way) || (way !== 'noAnswer' && ask.until !== undefined && this.p.now() >= ask.until)) return false;
    await this.put(g, { t: 'end', at: this.p.now(), step, way, ...(given ? { given } : {}) });
    return true;
  }

  /** The questions whose time ran out take their `noAnswer` way. An interrupted step has no time: it waits for the person. */
  async late(g: Going): Promise<boolean> {
    let any = false;
    for (const a of Object.values(this.state(g).asks)) {
      if (a.again || a.until === undefined || this.p.now() < a.until) continue;
      any = (await this.answer(g, a.step, 'noAnswer')) || any;
    }
    return any;
  }

  /** The person stopped this run, or a newer one replaces it. What is written stays written. */
  async stop(g: Going, note: string): Promise<void> {
    if (!this.state(g).over) await this.put(g, { t: 'over', at: this.p.now(), how: 'stopped', note: short(note) });
  }
}
