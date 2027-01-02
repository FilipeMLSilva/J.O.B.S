// The changes a person makes to a flow on the page. Each gives a new flow and touches nothing else; what is not whole yet is said by `checkFlow`, never
// repaired behind the person's back. What can be known is filled in: a new step takes what it needs from the nearest step before it that gives it. Pure.

import { after, checkFlow, fits, MAX_STEPS, refOf } from './file.js';
import { outOf, waysOf } from './facts.js';
import { added, BASIC_IDS, BASICS, BETWEEN, isBasic, isLocked, isPart, partsOf, PARTS, segmentsOf, type LineId } from './lines.js';
import { stepDef, STEPS } from './steps.js';
import type { Field, FlowFile, FlowStep, Limits, Link, StepDef, Value } from './types.js';

const linksOf = (f: FlowFile): Link[] => checkFlow(f, stepDef).links;
const written = (l: Link): string => `${l.from}.${l.way} -> ${l.to}`;
/** Links in their one written form, so the file stays the same whatever the way there. */
const tidy = (f: FlowFile, links: readonly Link[] = linksOf(f)): FlowFile => {
  const c = checkFlow({ ...f, links: [...new Set(links.map(written))] }, stepDef);
  return c.flow ?? c.draft ?? f;
};

export const startId = (f: FlowFile): string | undefined => Object.keys(f.steps).find((id) => stepDef(f.steps[id]!.use)?.effect === 'start');

/** The steps from the start on, each after all that lead to it. What nothing leads to comes last. */
export function order(f: FlowFile, links: readonly Link[] = linksOf(f)): string[] {
  const out: string[] = [];
  const ids = Object.keys(f.steps);
  while (out.length < ids.length) {
    const next = ids.find((id) => !out.includes(id) && links.every((l) => l.to !== id || out.includes(l.from)));
    if (next === undefined) return [...out, ...ids.filter((id) => !out.includes(id))]; // a circle: said elsewhere
    out.push(next);
  }
  return out;
}

/** What this field may be connected to, the nearest step first. */
export function sourcesFor(f: FlowFile, step: string, field: Field): { step: string; field: string; label: string }[] {
  const links = linksOf(f);
  return order(f, links)
    .filter((id) => id !== step && after(links, id).has(step))
    .reverse()
    .flatMap((id) => {
      const def = stepDef(f.steps[id]!.use)!;
      return Object.entries(outOf(f.steps[id]!, def)).filter(([, o]) => fits(o.kind, field.kind) && !field.oneOf).map(([k, o]) => ({ step: id, field: k, label: `${o.label}, from "${def.name}"` }));
    });
}

const FIRST: Readonly<Record<string, Value>> = { 'on.time.at': '09:00', 'on.time.days': ['mon', 'tue', 'wed', 'thu', 'fri'], 'ask.go-on.question': 'Go on?', 'on.tag.tags': ['ready'], 'on.ticket.when': 'is new on my boards', 'if.ticket.if': ['title contains '], 'if.split.by': 'type', 'if.split.values': ['Bug', 'Story'], 'do.flow.flow': 'development' };

/** Fills what is empty and can be known. A text is only taken from a step that looked something up or made it, not from a title that happens to be a text. */
function filled(f: FlowFile, id: string): FlowFile {
  const step = f.steps[id]!;
  const def = stepDef(step.use)!;
  const w: Record<string, Value> = { ...step.with };
  for (const [k, field] of Object.entries(def.in)) {
    if (w[k] !== undefined) continue;
    const given = FIRST[`${def.id}.${k}`];
    const near = field.optional && field.kind === 'text' ? undefined : sourcesFor(f, id, field).find((s) => field.kind !== 'text' || stepDef(f.steps[s.step]!.use)!.effect !== 'start');
    if (given !== undefined) w[k] = given;
    else if (near) w[k] = `=${near.step}.${near.field}`;
  }
  return { ...f, steps: { ...f.steps, [id]: { ...step, ...(Object.keys(w).length ? { with: w } : {}) } } };
}

const freeId = (f: FlowFile, use: string): string => {
  const base = use.split('.')[1]!.replace(/-(\w)/g, (_m, c: string) => c.toUpperCase());
  for (let n = 1; ; n++) if (!f.steps[n === 1 ? base : `${base}${n}`]) return n === 1 ? base : `${base}${n}`;
};

export interface Place {
  after: string;
  way: string;
  /** Between two steps: the one that came next. */
  to?: string;
}

/** Why this step cannot go there, in words; undefined: it can. */
export function whyNot(f: FlowFile, def: StepDef & { line?: LineId }, at?: Place): string | undefined {
  const has = startId(f);
  if (def.effect === 'start') return has ? 'This flow has a start already.' : undefined;
  if (!has || !at) return 'Choose a start first.';
  if (Object.keys(f.steps).length >= MAX_STEPS) return `A flow has at most ${MAX_STEPS} steps.`;
  const t = addStep(f, def.id, at);
  for (const [k, field] of Object.entries(def.in)) {
    // a text, a time and a choice can be written by hand; the rest must come from somewhere
    if (field.optional || field.oneOf || ['text', 'word', 'time', 'days', 'zone', 'number', 'yesno', 'pr', 'ticket'].includes(field.kind)) continue;
    if (t.flow.steps[t.id]!.with?.[k] === undefined) return `It needs ${field.kind === 'approved' ? 'a text you approved: add "Show me the text" before it' : field.kind === 'draft' ? 'a draft: add "Draft a review" before it' : `"${field.label}" from a step before it`}.`;
  }
  const was = checkFlow(f, stepDef).problems;
  const no = checkFlow(t.flow, stepDef).problems.find((p) => !was.includes(p) && !/is empty|no value yet|say which|leads to "/.test(p) && (def.line !== undefined || isBasic(f.id) || inside(f, at)));
  if (no) return no.replace(/^"[^"]*" \([^)]*\):? /, 'It ');
  return undefined;
}

/** Is this place between two steps of a line of work? There the run itself carries what stands there. */
export const inside = (f: FlowFile, at: Place): boolean => !!at.to && segmentsOf(f, linksOf(f)).some((s) => s.ids.includes(at.after) && s.ids.includes(at.to!));

export function addStep(f: FlowFile, use: string, at?: Place): { flow: FlowFile; id: string } {
  const def = stepDef(use)!;
  const id = freeId(f, use);
  const step: FlowStep = { use, ...(def.effect === 'ask' && !(at && inside(f, at)) ? { after: '1 day' } : {}) };
  let links = linksOf(f);
  if (at) {
    if (at.to) {
      const mine = { from: at.after, way: at.way, to: at.to };
      links = [...links.filter((l) => written(l) !== written(mine)), { from: id, way: def.ways[0]!, to: at.to }];
    }
    links = [...links, { from: at.after, way: at.way, to: id }];
  }
  return { flow: tidy(filled(tidy({ ...f, steps: { ...f.steps, [id]: step } }, links), id)), id };
}

/** The steps before it go on to the ones after it. What came from it is taken from another step when one gives the same; if none does, the field is empty and said. */
export function removeStep(f: FlowFile, id: string): FlowFile {
  const links = linksOf(f);
  const def = stepDef(f.steps[id]!.use)!;
  const into = links.filter((l) => l.to === id);
  const on = links.filter((l) => l.from === id && l.way === def.ways[0]); // a decision goes on by its first way
  const { [id]: _gone, ...rest } = f.steps;
  const lost: string[] = [];
  const steps = Object.fromEntries(
    Object.entries(rest).map(([k, s]) => {
      const kept = Object.entries(s.with ?? {}).filter(([, v]) => refOf(v)?.step !== id);
      if (kept.length === Object.keys(s.with ?? {}).length) return [k, s];
      lost.push(k);
      const { with: _w, ...bare } = s;
      return [k, kept.length ? { ...bare, with: Object.fromEntries(kept) } : bare];
    }),
  );
  const joined = into.flatMap((a) => on.map((b) => ({ from: a.from, way: a.way, to: b.to })));
  let out = tidy({ ...f, steps }, [...links.filter((l) => l.from !== id && l.to !== id), ...joined]);
  for (const k of lost) out = filled(out, k);
  return tidy(out);
}

/** The same step again, right after it. */
export function twin(f: FlowFile, id: string): { flow: FlowFile; id: string } | { no: string } {
  const s = f.steps[id]!;
  const def = stepDef(s.use)!;
  const way = waysOf(s, def)[0]!;
  const to = linksOf(f).find((l) => l.from === id && l.way === way)?.to;
  const at: Place = { after: id, way, ...(to ? { to } : {}) };
  const no = isPart(s.use) ? 'A step of the work is there once.' : whyNot(f, def, at);
  if (no) return { no };
  const t = addStep(f, s.use, at);
  return { id: t.id, flow: { ...t.flow, steps: { ...t.flow.steps, [t.id]: structuredClone(s) } } };
}
/** Another step in its place: what led to it still does, and what came after it follows its usual way. */
export function swap(f: FlowFile, id: string, use: string): FlowFile {
  const was = f.steps[id]!;
  const first = waysOf(was, stepDef(was.use)!)[0]!;
  const def = stepDef(use)!;
  const links = linksOf(f).flatMap((l) => (l.from !== id ? [l] : l.way === first ? [{ ...l, way: def.ways[0]! }] : def.ways.includes(l.way) ? [l] : []));
  return tidy(filled(tidy({ ...f, steps: { ...f.steps, [id]: { use, ...(def.effect === 'ask' ? { after: '1 day' } : {}) } } }, links), id));
}
/** These steps as a flow of their own, with one step that runs it where they stood. */
export function toFlow(f: FlowFile, ids: readonly string[], name: string, taken: readonly string[]): { outer: FlowFile; inner: FlowFile; id: string } | { no: string } {
  const links = linksOf(f);
  const on = new Set(ids);
  const start = startId(f);
  if (ids.some((id) => id === start)) return { no: 'The start stays in this flow. Choose the blocks after it.' };
  if (ids.some((id) => isLocked(f, id))) return { no: 'The basic steps stay in this flow.' };
  const into = links.filter((l) => !on.has(l.from) && on.has(l.to));
  const out = links.filter((l) => on.has(l.from) && !on.has(l.to));
  const firsts = [...new Set(into.map((l) => l.to))];
  if (firsts.length !== 1 || new Set(out.map((l) => l.to)).size > 1) return { no: 'Choose blocks that stand together, with one way in and one way out.' };
  const gives = start ? outOf(f.steps[start]!, stepDef(f.steps[start]!.use)!) : {};
  const about = 'pr' in gives ? 'a pull request' : 'ticket' in gives ? 'a ticket' : 'nothing';
  const steps: Record<string, FlowStep> = { start: { use: 'on.by-hand', with: { about } } };
  for (const id of order(f, links).filter((x) => on.has(x))) {
    const s = structuredClone(f.steps[id]!);
    for (const [k, v] of Object.entries(s.with ?? {})) {
      const r = refOf(v);
      if (!r || on.has(r.step)) continue;
      if (r.step !== start) return { no: `"${stepDef(s.use)!.name}" uses what "${stepDef(f.steps[r.step]!.use)!.name}" found. Choose that one too.` };
      s.with![k] = `=start.${r.field}`;
    }
    steps[id === 'start' ? 'start2' : id] = s;
  }
  const lost = Object.entries(f.steps).find(([id, s]) => !on.has(id) && Object.values(s.with ?? {}).some((v) => on.has(refOf(v)?.step ?? '')));
  if (lost) return { no: `"${stepDef(lost[1].use)!.name}" uses what these blocks find. Choose that one too.` };
  const inside = links.filter((l) => on.has(l.from) && on.has(l.to));
  const inner = tidy({ jobsFlow: f.jobsFlow, id: flowId(name, [...taken, ...BASIC_IDS]), name, steps, links: [], limits: { ...f.limits } }, [{ from: 'start', way: 'then', to: firsts[0]! }, ...inside]);
  const id = freeId(f, 'do.flow');
  const rest = Object.fromEntries(Object.entries(f.steps).filter(([k]) => !on.has(k)));
  const outer = tidy({ ...f, steps: { ...rest, [id]: { use: 'do.flow', with: { flow: inner.id } } } }, [
    ...links.filter((l) => !on.has(l.from) && !on.has(l.to)), ...into.map((l) => ({ ...l, to: id })), ...(out[0] ? [{ from: id, way: 'done', to: out[0].to }] : []),
  ]);
  return { outer, inner, id };
}

/** `undefined` empties the field. A value is a fixed one or `=step.field`, as in the file. */
export function setValue(f: FlowFile, id: string, key: string, v: Value | undefined): FlowFile {
  const s = f.steps[id]!;
  const { [key]: _old, ...rest } = s.with ?? {};
  const w = v === undefined || v === '' ? rest : { ...s.with, [key]: v };
  const { with: _w, ...bare } = s;
  return { ...f, steps: { ...f.steps, [id]: { ...bare, ...(Object.keys(w).length ? { with: w } : {}) } } };
}

export const setStep = (f: FlowFile, id: string, change: Partial<Pick<FlowStep, 'after' | 'atMost'>>): FlowFile => {
  const s: FlowStep = { ...f.steps[id]!, ...change };
  if (!s.after) delete s.after;
  if (!s.atMost?.credits) delete s.atMost;
  return { ...f, steps: { ...f.steps, [id]: s } };
};
export const setLimits = (f: FlowFile, change: Partial<Limits>): FlowFile => {
  const limits: Limits = { ...f.limits, ...change };
  if (!limits.creditsPerDay) delete limits.creditsPerDay;
  return { ...f, limits };
};

export function connect(f: FlowFile, l: Link, on: boolean): FlowFile {
  const links = linksOf(f).filter((x) => written(x) !== written(l));
  return tidy(f, on ? [...links, l] : links);
}

/** An id for a flow with this name, free among `taken`. */
export function flowId(name: string, taken: readonly string[]): string {
  const base = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56).replace(/-+$/, '') || 'flow';
  for (let n = 1; ; n++) if (!taken.includes(n === 1 ? base : `${base}-${n}`)) return n === 1 ? base : `${base}-${n}`;
}

/** What it may do, one line for each thing that leaves this PC, costs, or waits for the person. Read from the catalogue, so the consent cannot say less than the steps do. */
export function mayDo(f: FlowFile): { text: string; kind: 'write' | 'spend' | 'ask' | 'read' | 'start' | 'local' }[] {
  const seen = new Set<string>();
  const out: ReturnType<typeof mayDo> = [];
  for (const id of order(f)) {
    const d = stepDef(f.steps[id]!.use)!;
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    out.push({ text: `${d.name}. ${d.says}`, kind: d.effect === 'write' ? 'write' : d.spends ? 'spend' : d.effect });
  }
  return out;
}
export const ALL_STEPS = STEPS;
/** What may be added to this flow at all. A basic flow keeps its own steps; another one may have each step of a line once. */
export const stepsFor = (f: FlowFile): readonly StepDef[] => [...(isBasic(f.id) ? [] : PARTS.filter((d) => !Object.values(f.steps).some((s) => s.use === d.id))), ...STEPS];

/** Every step of a line at once, after this step: what most flows want when they have work in them. */
export function addLine(f: FlowFile, line: LineId, at: Place, until?: string): { flow: FlowFile; id: string } {
  let flow = f;
  let first = '';
  let here = at;
  for (const d of partsOf(line)) {
    const a = addStep(flow, d.id, here);
    flow = a.flow;
    first ||= a.id;
    here = { after: a.id, way: 'then', ...(at.to ? { to: at.to } : {}) };
    if (d.id === until) break;
  }
  return { flow, id: first };
}

/** A flow of the person's own, made from another: whole, with every step free to change, and off until they say yes. */
export function copyOf(f: FlowFile, name: string, taken: readonly string[]): FlowFile {
  return { ...structuredClone(f), id: flowId(name, [...taken, ...BASIC_IDS]), name };
}
/** Why this step stays where it is. */
export const stays = (f: FlowFile, step: string): string | undefined => (isLocked(f, step) ? `"${BASICS[f.id as 'development'].name}" keeps its own steps. Make a copy to change them.` : undefined);
export { added, isLocked, isPart, waysOf };
