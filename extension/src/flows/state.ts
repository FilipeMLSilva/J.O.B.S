// Where a run of a flow stands. A run is a list of lines, each written before the next thing happens; the state is always worked out from them, so a window
// that opens later knows exactly as much as the one that closed. Pure: no clock, no disk.

import { literal, refOf } from './file.js';
import type { FlowFile, Link, StepDef, Value } from './types.js';

/** What a step gave, by field name. */
export type Given = Readonly<Record<string, Value>>;

export type Line =
  /** `parent`: the step of another flow ("run|step") this run is. `mark` is the consent this run started under; `subject` is what it is about (a pull request, a ticket), for "one at a time" and for the history. */
  | { t: 'start'; at: number; run: string; flow: string; mark: string; why: 'time' | 'late' | 'event' | 'hand' | 'flow'; subject?: string; given: Given; parent?: string }
  /** There was room for it among the runs of its flow. Until then it waits in the line, on the disk. */
  | { t: 'turn'; at: number }
  | { t: 'begin'; at: number; step: string }
  | { t: 'end'; at: number; step: string; way: string; given?: Given; note?: string; credits?: number }
  /** The step asks a person. `again`: not the step's own question, but "it was interrupted, run it again?". */
  | { t: 'ask'; at: number; step: string; until?: number; again?: true; note?: string }
  | { t: 'over'; at: number; how: 'done' | 'stopped' | 'failed'; note?: string };

/**
 * `waits`: what comes before it is not finished. `ready`: its turn. `runs`: it began and has not ended, so either it runs now or its window died. `asks`: a person
 * answers. `done`. `out`: the run went another way, or something it needs never came.
 */
export type StepState = 'waits' | 'ready' | 'runs' | 'asks' | 'done' | 'out';

export interface RunState {
  steps: Record<string, StepState>;
  /** How each finished step ended. */
  ways: Record<string, string>;
  given: Record<string, Given>;
  asks: Record<string, Extract<Line, { t: 'ask' }>>;
  over?: Extract<Line, { t: 'over' }>;
  start?: Extract<Line, { t: 'start' }>;
}

export const inputsOf = (flow: FlowFile, step: string): [string, Value][] => Object.entries(flow.steps[step]?.with ?? {});

/** Why a step cannot run although its turn came: a field it needs was to come from a step that gave nothing. */
function missing(flow: FlowFile, def: StepDef, step: string, given: RunState['given']): string | undefined {
  for (const [k, v] of inputsOf(flow, step)) {
    const ref = refOf(v);
    if (ref && given[ref.step]?.[ref.field] === undefined && !def.in[k]?.optional) return k;
  }
  return undefined;
}

export function stateOf(flow: FlowFile, links: readonly Link[], lines: readonly Line[], catalogue: (id: string) => StepDef | undefined): RunState {
  const s: RunState = { steps: {}, ways: {}, given: {}, asks: {} };
  const began = new Set<string>();
  const first = Object.keys(flow.steps).find((id) => catalogue(flow.steps[id]!.use)?.effect === 'start');
  for (const l of lines) {
    if (l.t === 'start') {
      s.start = l;
      if (first) (s.ways[first] = catalogue(flow.steps[first]!.use)!.ways[0]!), (s.given[first] = l.given);
    } else if (l.t === 'begin') (began.add(l.step), delete s.asks[l.step]);
    else if (l.t === 'ask') s.asks[l.step] = l;
    else if (l.t === 'end') (delete s.asks[l.step], (s.ways[l.step] = l.way), (s.given[l.step] = l.given ?? {}));
    else if (l.t === 'over') s.over = l;
  }
  // a step is looked at once everything that leads to it is settled; the file has no circles, so this ends
  const look = (id: string): StepState => {
    const had = s.steps[id];
    if (had) return had;
    const into = links.filter((l) => l.to === id);
    const settle = (v: StepState): StepState => (s.steps[id] = v);
    if (s.ways[id] !== undefined) return settle('done');
    if (s.asks[id]) return settle('asks');
    if (began.has(id)) return settle('runs');
    if (id === first) return settle('waits');
    const from = into.map((l) => ({ l, st: look(l.from) }));
    const open = from.some(({ st }) => st !== 'done' && st !== 'out');
    if (open) return settle('waits');
    if (!from.some(({ l, st }) => st === 'done' && s.ways[l.from] === l.way)) return settle('out');
    const def = catalogue(flow.steps[id]!.use);
    return settle(!def || missing(flow, def, id, s.given) ? 'out' : 'ready');
  };
  for (const id of Object.keys(flow.steps)) look(id);
  return s;
}

/** The values a step gets, with what earlier steps gave put in. An optional field whose value never came is left out. */
export function valuesFor(flow: FlowFile, step: string, given: RunState['given']): Record<string, Value> {
  const out: Record<string, Value> = {};
  for (const [k, v] of inputsOf(flow, step)) {
    const ref = refOf(v);
    const got = ref ? given[ref.step]?.[ref.field] : literal(v);
    if (got !== undefined) out[k] = got;
  }
  return out;
}

/** Nothing is ready, runs or waits for a person: the run is at its end. */
export const ended = (s: RunState): boolean => !Object.values(s.steps).some((x) => x === 'ready' || x === 'runs' || x === 'asks' || x === 'waits');
