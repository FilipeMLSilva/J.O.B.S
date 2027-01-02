// "Try it": a flow walked through once without doing anything. What only reads is read for real; what costs, asks, writes or tells is only said. Nothing
// is kept on the disk. Each step takes its usual way, so what comes after it can be seen. `vscode`-free.

import type { StepResult } from './engine.js';
import type { StepMark } from './page.js';
import { outOf, waysOf } from './facts.js';
import { stateOf, valuesFor, type Given, type Line } from './state.js';
import { stepDef } from './steps.js';
import type { Field, FlowFile, FlowStep, Link, StepDef, Value } from './types.js';

export interface TryPorts {
  read(def: StepDef, values: Record<string, Value>, flow: FlowFile): Promise<StepResult>;
  /** Stop all: then nothing is read either. */
  hold(def: StepDef): Promise<string | undefined>;
  now(): number;
}

const SAMPLE: Readonly<Partial<Record<Field['kind'], Value>>> = { pr: 'example/shop#1', ticket: 'ABC-1' };
const sample = (def: StepDef, step: FlowStep): Given => Object.fromEntries(Object.entries(outOf(step, def)).map(([k, o]) => [k, SAMPLE[o.kind] ?? `(${o.label.toLowerCase()})`]));
const text = (v: Value | undefined): string => (v === undefined ? '' : Array.isArray(v) ? v.join(', ') : String(v));
const WOULD: Readonly<Record<string, string>> = { 'tell.notify': 'It would show you this', 'tell.inbox': 'It would add this to your feed', 'tell.report': 'It would save this as a file' };

export async function tryOut(flow: FlowFile, links: readonly Link[], p: TryPorts): Promise<Record<string, StepMark>> {
  const marks: Record<string, StepMark> = {};
  const first = Object.entries(flow.steps).find(([, s]) => stepDef(s.use)?.effect === 'start');
  if (!first) return marks;
  const given = sample(stepDef(first[1].use)!, first[1]);
  const lines: Line[] = [{ t: 'start', at: p.now(), run: 'try', flow: flow.id, mark: '', why: 'hand', given }];
  marks[first[0]] = { state: 'done', note: Object.keys(given).length ? `With an example: ${Object.values(given).map(text).join(', ')}` : 'It would start here' };
  for (;;) {
    const s = stateOf(flow, links, lines, stepDef);
    const id = Object.keys(flow.steps).find((x) => s.steps[x] === 'ready');
    if (!id) break;
    const def = stepDef(flow.steps[id]!.use)!;
    const v = valuesFor(flow, id, s.given);
    let way = waysOf(flow.steps[id]!, def)[0]!;
    let out: Given = sample(def, flow.steps[id]!);
    if (def.group === 'Decide') marks[id] = { state: 'done', note: 'It would look at the ticket here. The try goes on the first way' };
    else if (def.effect === 'read') {
      const held = await p.hold(def);
      const r = held ? { way: 'failed', note: held } : await p.read(def, v, flow).catch((e: unknown): StepResult => ({ way: 'failed', note: e instanceof Error ? e.message : String(e) }));
      way = r.way;
      out = r.given ?? {};
      marks[id] = way === 'failed' ? { state: 'failed', note: r.note ?? 'It gave no answer.' } : { state: 'done', note: 'Read for real', gave: Object.values(out).map(text).join('\n').slice(0, 4000) };
    } else if (def.effect === 'ask') marks[id] = { state: 'asks', note: 'It would wait for you here. The try goes on as if you said yes', gave: text(Object.values(v)[0]) };
    else if (def.spends) marks[id] = { state: 'done', note: 'Not done now: it uses credits' };
    else if (def.effect === 'write') marks[id] = { state: 'done', note: 'Not done now: it writes', gave: Object.values(v).map(text).join('\n').slice(0, 4000) };
    else marks[id] = { state: 'done', note: WOULD[def.id] ?? 'Not done now', gave: text(v['text']).slice(0, 4000) };
    lines.push({ t: 'end', at: p.now(), step: id, way, given: out });
  }
  const last = stateOf(flow, links, lines, stepDef);
  for (const id of Object.keys(flow.steps)) marks[id] ??= { state: 'out', note: last.steps[id] === 'out' ? 'This try went another way' : 'Nothing led here' };
  return marks;
}
