// What a flow may ask about the ticket or pull request it is about: the tags J.O.B.S works out (they start flows, and no flow sets one by hand), and the
// conditions of an If. A condition is one line a person reads ("title contains [SPIKE]"), in the file as on the page. Pure.

import type { StateId, Tone } from '../queue/states.js';
import type { FlowFile, FlowStep, Link, StepDef } from './types.js';

export interface TagDef {
  id: string;
  name: string;
  tone: Tone;
  about: 'ticket' | 'pr';
  /** The states of the queue it stands for. "ready" has none: Flow works that one out (flow/core.ts nextTickets). */
  states: readonly StateId[];
  /** When no flow takes it: it comes to the person, or it only waits for somebody else. `always`: it is the person's, and no flow can start with it. */
  alone: 'you' | 'always' | 'wait';
}
const tag = (id: string, name: string, tone: Tone, about: TagDef['about'], alone: TagDef['alone'], ...states: StateId[]): TagDef => ({ id, name, tone, about, alone, states });
export const TAGS: readonly TagDef[] = [
  tag('needs-refinement', 'Needs refinement', 'yellow', 'ticket', 'you', 'needs-refinement'),
  tag('ready', 'Ready', 'green', 'ticket', 'you'),
  tag('needs-review', 'Needs review', 'yellow', 'pr', 'you', 'needs-review'),
  tag('re-review', 'Re-review', 'yellow', 'pr', 'you', 're-review'),
  tag('changes-requested', 'Changes requested', 'yellow', 'pr', 'you', 'changes-requested'),
  tag('comments-to-address', 'Comments to address', 'yellow', 'pr', 'you', 'comments-to-address'),
  tag('ci-failed', 'Pipelines Failed', 'red', 'pr', 'you', 'ci-failed'),
  tag('wiz-findings', 'Wiz findings', 'red', 'pr', 'you', 'wiz-findings'),
  tag('pipelines-stuck', 'Pipelines not progressing', 'yellow', 'pr', 'you', 'pipelines-stuck'),
  tag('blocked', 'Blocked', 'red', 'pr', 'you', 'blocked'),
  tag('ready-for-review', 'Ready to Review', 'green', 'pr', 'you', 'ready-for-review', 'pipelines-passed'),
  tag('backlog', 'Backlog', 'grey', 'ticket', 'wait', 'backlog', 'backlog-ready'),
  tag('needs-input', 'Needs input', 'yellow', 'ticket', 'always', 'needs-input', 'chat-asks', 'needs-gate', 'chat-idle'),
  tag('needs-decision', 'Needs decision', 'yellow', 'ticket', 'always', 'needs-decision'),
  tag('needs-hitl', 'Needs HITL validation', 'yellow', 'ticket', 'always', 'needs-hitl'),
  tag('ready-to-merge', 'Ready to merge', 'green', 'pr', 'always', 'ready-to-merge'),
  tag('pipelines-running', 'Pipelines Running', 'blue', 'pr', 'wait', 'pipelines-running', 'draft-running', 'waiting-on-ci'),
  tag('waiting-on-reviews', 'Waiting on reviews', 'green', 'pr', 'wait', 'waiting-on-reviews'),
  tag('ongoing', 'Ongoing', 'blue', 'ticket', 'wait', 'ongoing', 'adhoc', 'dispatched', 'queued', 'agent-ready'),
  tag('in-progress-other', 'In Progress by Other', 'blue', 'ticket', 'wait', 'in-progress-other'),
  tag('draft', 'Draft', 'grey', 'pr', 'wait', 'draft'),
];
const BY_TAG = new Map(TAGS.map((t) => [t.id, t]));
const BY_STATE = new Map(TAGS.flatMap((t) => t.states.map((s) => [s, t] as const)));
export const tagDef = (id: string): TagDef | undefined => BY_TAG.get(id);
export const tagOf = (s: StateId): TagDef | undefined => BY_STATE.get(s);
/** What can start a flow: everything but what is the person's alone. */
export const START_TAGS: readonly TagDef[] = TAGS.filter((t) => t.alone !== 'always');

// --------------------------------------------------------------------------------------------------------------------- the conditions

/** What is known of the ticket or pull request. What is not known is absent, and a condition about it is not met, whichever way it is asked. */
export interface Facts {
  title?: string;
  labels?: readonly string[];
  type?: string;
  priority?: string;
  status?: string;
  who?: 'me' | 'nobody' | 'somebody else';
  repo?: string;
  tag?: string;
}
export const WHO = ['me', 'nobody', 'somebody else'] as const;
interface FieldDef {
  id: string;
  name: string;
  ops: readonly string[];
  /** Its values when they are a closed list. Absent: typed. */
  values?: readonly string[];
}
const IS = ['is', 'is not'] as const;
export const FIELDS: readonly FieldDef[] = [
  { id: 'title', name: 'Title', ops: ['contains', 'does not contain'] },
  { id: 'label', name: 'Label', ops: IS },
  { id: 'type', name: 'Type', ops: IS },
  { id: 'priority', name: 'Priority', ops: IS },
  { id: 'status', name: 'Status', ops: IS },
  { id: 'assigned to', name: 'Assigned to', ops: IS, values: WHO },
  { id: 'repository', name: 'Repository', ops: IS },
  { id: 'tag', name: 'Tag', ops: IS, values: TAGS.map((t) => t.name) },
];
/** What a Split can go by: fields with one value. */
export const SPLIT_BY = ['type', 'priority', 'status', 'assigned to', 'repository'] as const;
export const SPLIT_WAYS = ['a', 'b', 'c', 'd', 'e', 'f'] as const;

export interface Condition {
  field: string;
  op: string;
  value: string;
}
/** "priority is not High" in its three parts. Undefined: it is none. An empty value is one that is not finished. */
export function conditionOf(line: string): Condition | undefined {
  const t = line.trim();
  const f = FIELDS.find((x) => t.toLowerCase().startsWith(`${x.id} `));
  if (!f) return undefined;
  const rest = t.slice(f.id.length + 1);
  const op = [...f.ops].sort((a, b) => b.length - a.length).find((o) => rest.toLowerCase() === o || rest.toLowerCase().startsWith(`${o} `));
  return op ? { field: f.id, op, value: rest.slice(op.length).trim() } : undefined;
}
export const conditionLine = (c: Condition): string => `${c.field} ${c.op} ${c.value}`.trim();
/** What is wrong with a condition, in words. */
export function badCondition(line: unknown): string | undefined {
  const c = typeof line === 'string' && line.length <= 200 ? conditionOf(line) : undefined;
  if (!c) return `"${String(line).slice(0, 60)}" is no condition: write it as "title contains [SPIKE]" or "priority is Low"`;
  const f = FIELDS.find((x) => x.id === c.field)!;
  if (!c.value) return `"${f.name} ${c.op}" has no value yet`;
  return f.values && !f.values.some((v) => eq(v, c.value)) ? `${f.name} is one of ${f.values.join(', ')}` : undefined;
}
const eq = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();
const valueOf = (f: Facts, field: string): string | undefined => (field === 'type' ? f.type : field === 'priority' ? f.priority : field === 'status' ? f.status : field === 'assigned to' ? f.who : field === 'repository' ? f.repo : field === 'tag' ? f.tag : undefined);

export function meets(line: string, f: Facts): boolean {
  const c = conditionOf(line);
  if (!c?.value) return false;
  const no = c.op.includes('not');
  if (c.field === 'title') return f.title !== undefined && f.title.toLowerCase().includes(c.value.toLowerCase()) !== no;
  if (c.field === 'label') return f.labels !== undefined && f.labels.some((l) => eq(l, c.value)) !== no;
  const v = valueOf(f, c.field);
  return v !== undefined && (eq(v, c.value) || (c.field === 'repository' && eq(v.split('/').at(-1)!, c.value))) !== no;
}
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** The way a ticket goes at an If or a Split. */
export function decide(step: FlowStep, f: Facts): string {
  if (step.use === 'if.split') {
    const v = valueOf(f, String(step.with?.['by'] ?? 'type'));
    const i = v === undefined ? -1 : list(step.with?.['values']).findIndex((x) => eq(x, v));
    return SPLIT_WAYS[i] ?? 'other';
  }
  const cs = list(step.with?.['if']);
  return (step.with?.['match'] === 'any' ? cs.some((c) => meets(c, f)) : cs.every((c) => meets(c, f))) ? 'yes' : 'no';
}
/** The name a person reads on the way out of a step. */
export function wayName(step: FlowStep, way: string): string {
  const i = step.use === 'if.split' ? (SPLIT_WAYS as readonly string[]).indexOf(way) : -1;
  return i >= 0 ? (list(step.with?.['values'])[i] ?? way) : ({ noAnswer: 'No answer', notNow: 'Not now' }[way] ?? way.charAt(0).toUpperCase() + way.slice(1));
}
/** The ways a step has with its settings: a Split has one for each of its values. */
export const waysOf = (step: FlowStep, def: StepDef): readonly string[] => (step.use === 'if.split' ? [...SPLIT_WAYS.slice(0, list(step.with?.['values']).length), 'other'] : def.ways);

/** What the start of a flow gives with its settings: a tag of a pull request gives the pull request too. */
export function outOf(step: FlowStep, def: StepDef): StepDef['out'] {
  const pick = (...names: string[]): StepDef['out'] => Object.fromEntries(Object.entries(def.out).filter(([k]) => names.includes(k)));
  if (step.use === 'on.tag') return list(step.with?.['tags']).every((t) => tagDef(t)?.about === 'pr') ? def.out : pick('ticket', 'title');
  if (step.use === 'on.by-hand') return step.with?.['about'] === 'a ticket' ? pick('ticket', 'title') : step.with?.['about'] === 'a pull request' ? def.out : {};
  return def.out;
}

/** What a flow with this start cannot do without: what it is about. A pull request may have no ticket. */
export const mainOf = (step: FlowStep, def: StepDef): 'pr' | 'ticket' | undefined => {
  const out = outOf(step, def);
  return 'pr' in out ? 'pr' : 'ticket' in out ? 'ticket' : undefined;
};

/**
 * The steps this ticket would pass, none of them done: what only decides is decided, everything else takes its usual way. `does`: there is something to do for
 * it. A flow that only looks at it and lets it go does not take it from the next one.
 */
export function walk(f: FlowFile, links: readonly Link[], facts: Facts, catalogue: (id: string) => StepDef | undefined): { ids: string[]; does: boolean } {
  const ids: string[] = [];
  let does = false;
  const todo = Object.keys(f.steps).filter((id) => catalogue(f.steps[id]!.use)?.effect === 'start');
  while (todo.length) {
    const id = todo.shift()!;
    if (ids.includes(id)) continue;
    ids.push(id);
    const s = f.steps[id]!;
    const def = catalogue(s.use);
    if (!def) continue;
    const way = def.group === 'Decide' ? decide(s, facts) : def.ways[0]!;
    if (def.group !== 'Decide' && def.effect !== 'start') does = true;
    todo.push(...links.filter((l) => l.from === id && l.way === way).map((l) => l.to));
  }
  return { ids, does };
}
/**
 * Could this flow start on it now, by what its first step asks? For a start by hand: a ticket for a flow that works on tickets, with the tag, the status or the label
 * it waits for. What its conditions say is `walk`'s to tell. `main`: what the flow cannot do without.
 */
export function startFits(step: FlowStep, def: StepDef, t: { about: 'ticket' | 'pr'; tags: readonly string[]; facts: Facts }): boolean {
  if (step.use === 'on.tag') return list(step.with?.['tags']).some((x) => t.tags.includes(x));
  if (mainOf(step, def) !== t.about) return false;
  if (step.use === 'on.ticket-assigned') return t.facts.who === 'me';
  if (step.use !== 'on.ticket') return true;
  const value = String(step.with?.['value'] ?? '');
  return step.with?.['when'] === 'moves to a status' ? eq(t.facts.status ?? '', value) : step.with?.['when'] === 'gets a label' ? !!t.facts.labels?.some((l) => eq(l, value)) : true;
}
/** Does this flow start with this tag? */
export const startsWith = (f: FlowFile, tagId: string): boolean => Object.values(f.steps).some((s) => s.use === 'on.tag' && list(s.with?.['tags']).includes(tagId));
