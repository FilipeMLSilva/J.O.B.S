// The work of J.O.B.S as flows. Four lines of steps do it: the development of a ticket, the review of somebody else's pull request, the answer to a
// review of the person's own, the refinement of a ticket. Each ships as a BASIC flow whose own steps are locked: a person chooses agent and model for each, and adds steps before the first and after the last. To
// have other steps they make a copy, where every step moves, so there is always a way back to the flow as it was shipped.
//
// The steps of one line stand in one row and are ONE piece of work: each works on what the one before it made, and the run that carries them (devagent/pipeline,
// the review engine, the refinement) stays the one it is. It reads from the flow what differs: where it ends, what is left out, which agent and model. Pure.

import type { SlotId } from '../contract/types.js';
import type { Field, FlowFile, Link, StepDef, Value } from './types.js';

export type LineId = 'dev' | 'review' | 'address' | 'refine';
/** The tags of the person's own pull request that Development answers by itself, at its step Reviewers (flow/core.ts PR_LANE). It needs no start for them. */
export const DEV_ANSWERS: readonly string[] = ['ci-failed', 'blocked', 'ready-for-review'];
export const BASIC_IDS = ['development', 'review', 'address', 'refinement'] as const;
export type BasicId = (typeof BASIC_IDS)[number];
export const isBasic = (id: string): id is BasicId => (BASIC_IDS as readonly string[]).includes(id);
export const LINE_OF: Readonly<Record<BasicId, LineId>> = { development: 'dev', review: 'review', address: 'address', refinement: 'refine' };
export const BASIC_OF: Readonly<Record<LineId, BasicId>> = { dev: 'development', review: 'review', address: 'address', refine: 'refinement' };

/** `needs`: the step that must stand before it. `cut`: what the pull request says when a flow that opens one goes without it. */
interface PartDef extends StepDef {
  line: LineId;
  needs?: string;
  cut?: string;
}
const AGENT: Field = { kind: 'agent', label: 'Agent', optional: true };
const MODEL: Field = { kind: 'model', label: 'Model', optional: true };
const part = (line: LineId, id: string, name: string, says: string, o: Partial<PartDef> & { picks?: 'both' | 'model' } = {}): PartDef => {
  const { picks, ...rest } = o;
  const spends = rest.spends ?? true;
  return { id: `${line}.${id}`, line, group: 'Work', name, says, in: { ...(picks === 'both' ? { agent: AGENT } : {}), ...(picks ? { model: MODEL } : {}) }, out: {}, ways: ['then', 'failed'], effect: 'local', alone: 'yes', spends, ...rest };
};

/** In the order of the work. */
export const PARTS: readonly PartDef[] = [
  part('dev', 'research', 'Research', 'Reads the ticket, the code it touches, the documentation and finished work.'),
  part('dev', 'planning', 'Plan', 'Writes the plan the change is made from.', { needs: 'dev.research', picks: 'model' }),
  part('dev', 'development', 'Develop', 'Writes the change in a branch of its own.', { needs: 'dev.planning', picks: 'both' }),
  part('dev', 'tests', 'Tests', 'Writes the tests of the change and runs them.', { needs: 'dev.development', picks: 'both', cut: 'No tests were written for this change: the flow goes without that step.' }),
  part('dev', 'self-review', 'Self-Review', 'Reads the change as a reviewer would, and sends back what is wrong.', { needs: 'dev.development', picks: 'model', cut: 'J.O.B.S did not review this change: the flow goes without that step.' }),
  part('dev', 'checks', 'Checks', 'Builds, lints and proves each criterion of the ticket. What is red goes back to Develop.', { needs: 'dev.development', spends: false }),
  part('dev', 'docs', 'Docs', 'Brings the documents the change touches up to date.', { needs: 'dev.checks', cut: 'The documentation was not looked at: the flow goes without that step.' }),
  part('dev', 'commit-push', 'Commit & Push', 'Commits what went through Checks and pushes its branch.', { needs: 'dev.checks', effect: 'write', alone: 'consent', spends: false }),
  part('dev', 'pr', 'Pull request', 'Opens the pull request and asks the reviewers.', { needs: 'dev.commit-push', effect: 'write', alone: 'consent', spends: false }),
  part('dev', 'people', 'Reviewers', 'Waits for the reviewers and repairs a red check. What they ask for goes to Address comments.', { needs: 'dev.pr', effect: 'write', alone: 'consent' }),
  part('dev', 'merge', 'You merge', 'Waits for your merge. Nothing else merges.', { needs: 'dev.people', group: 'Person', spends: false }),

  part('review', 'read', 'Read the change', 'Reads the pull request against its ticket.', { picks: 'model' }),
  part('review', 'verdict', 'Post the verdict', 'Comments, asks for changes or approves, in your name.', { needs: 'review.read', effect: 'write', alone: 'consent', spends: false }),

  part('address', 'research', 'Research', 'Reads every open comment, the code it points at, what the ticket asks for and what you decided before.'),
  part('address', 'weigh', 'Weigh', 'Is the comment right? Is the change needed? Was something missed elsewhere? It decides for each: a change, or an answer with the reason.', { needs: 'address.research' }),
  part('address', 'change', 'Change', 'Makes only the changes that hold up, in the branch of the pull request. With none, it goes on to the answers.', { needs: 'address.weigh' }),
  part('address', 'checks', 'Checks', 'Runs the lint and the tests, and reads the change before it leaves this PC.', { needs: 'address.change', spends: false }),
  part('address', 'push', 'Commit & Push', 'Commits the change and pushes it to the same pull request.', { needs: 'address.checks', effect: 'write', alone: 'consent', spends: false }),
  part('address', 'reply', 'Reply', 'Answers each comment: what was done, or why not. Who asked for changes is asked to look again when the checks pass.', { needs: 'address.push', effect: 'write', alone: 'consent' }),

  part('refine', 'research', 'Research', 'Reads the ticket, the code it will touch and finished work.'),
  part('refine', 'write', 'Write the refinement', 'Writes the approach, the edge cases and what is still open as a comment on the ticket.', { needs: 'refine.research', effect: 'write', alone: 'consent', spends: false }),
  part('refine', 'stage', 'Set the stage', 'Takes the refinement label off, so the board says it is done.', { needs: 'refine.write', effect: 'write', alone: 'consent', spends: false }),
];
const AT = new Map(PARTS.map((d, i) => [d.id, i]));
export const partDef = (id: string): PartDef | undefined => PARTS[AT.get(id) ?? -1];
export const isPart = (use: string): boolean => AT.has(use);
export const partsOf = (line: LineId): readonly PartDef[] => PARTS.filter((d) => d.line === line);

/** What a whole line is for the engine: one step that begins the work, and is looked at until it ended. They are in no list and in no file. */
const whole = (line: LineId, name: string, kind: 'ticket' | 'pr'): StepDef => ({
  id: `line.${line}`, group: 'Work', name, says: name, in: { [kind]: { kind, label: kind === 'pr' ? 'Pull request' : 'Ticket' } }, out: {}, ways: ['then', 'failed'], effect: 'local', alone: 'yes', spends: true, outside: true,
});
const WHOLE = new Map([whole('dev', 'The development', 'ticket'), whole('review', 'The review', 'pr'), whole('address', 'The answer to the review', 'pr'), whole('refine', 'The refinement', 'ticket')].map((d) => [d.id, d]));
export const lineDef = (id: string): StepDef | undefined => partDef(id) ?? WHOLE.get(id);
/** What a line works on, which the start of its flow must give. */
export const ABOUT: Readonly<Record<LineId, 'ticket' | 'pr'>> = { dev: 'ticket', review: 'pr', address: 'pr', refine: 'ticket' };

/** What may stand between two steps of a development: the run itself asks it or shows it. */
export const BETWEEN: ReadonlySet<string> = new Set(['ask.go-on', 'tell.notify', 'tell.inbox']);
const USUAL: Readonly<Record<string, string>> = { 'ask.go-on': 'yes', 'tell.notify': 'done', 'tell.inbox': 'done' };
const usual = (use: string): string => USUAL[use] ?? 'then';

// ------------------------------------------------------------------------------------------------------------------- the four as they ship

const ship = (id: BasicId, name: string, about: string, tags: readonly string[]): FlowFile => {
  const ids = partsOf(LINE_OF[id]).map((d) => d.id.split('.')[1]!.replace(/-(\w)/g, (_m, c: string) => c.toUpperCase()));
  return {
    jobsFlow: 1, id, name, about,
    steps: { start: { use: 'on.tag', with: { tags } }, ...Object.fromEntries(partsOf(LINE_OF[id]).map((d, i) => [ids[i]!, { use: d.id }])) },
    links: ids.map((n, i) => `${i ? ids[i - 1] : 'start'} -> ${n}`),
    limits: { again: 'skip', runsPerHour: 20 },
  };
};
export const BASICS: Readonly<Record<BasicId, FlowFile>> = {
  development: ship('development', 'Development', 'A ticket, from reading it to its merged pull request.', ['ready']),
  review: ship('review', 'Review', 'Somebody else\'s pull request, from reading it to the verdict.', ['needs-review', 're-review']),
  address: ship('address', 'Address comments', 'Comments on your pull request, weighed and then answered.', ['changes-requested', 'comments-to-address']),
  refinement: ship('refinement', 'Refinement', 'A ticket the product owner asks the developers to refine.', ['needs-refinement']),
};
/** A step of a basic flow that came with it. */
export const isLocked = (f: Pick<FlowFile, 'id'>, step: string): boolean => isBasic(f.id) && Object.hasOwn(BASICS[f.id as BasicId].steps, step);
/** The steps a person added to a basic flow. */
export const added = (f: FlowFile): string[] => (isBasic(f.id) ? Object.keys(f.steps).filter((s) => !isLocked(f, s)) : []);

// --------------------------------------------------------------------------------------------------------------------- the row of a line

export interface Segment {
  line: LineId;
  /** Every step from its first to its last, what stands between them included. */
  ids: string[];
  /** Only the steps of the line. */
  parts: string[];
}
type Named = (id: string) => string;

/** The lines in a flow, each from its first step to its last by the usual way. What does not fit in the row is not in `ids`. */
export function segmentsOf(f: Pick<FlowFile, 'steps'>, links: readonly Link[]): Segment[] {
  const out: Segment[] = [];
  for (const line of Object.keys(BASIC_OF) as LineId[]) {
    const mine = Object.keys(f.steps).filter((id) => partDef(f.steps[id]!.use)?.line === line);
    if (!mine.length) continue;
    const first = mine.reduce((a, b) => (AT.get(f.steps[b]!.use)! < AT.get(f.steps[a]!.use)! ? b : a));
    const row: string[] = [];
    let last = 0;
    for (let at: string | undefined = first; at !== undefined && !row.includes(at); ) {
      const use: string = f.steps[at]!.use;
      const own = partDef(use)?.line === line;
      if (!own && !(line === 'dev' && BETWEEN.has(use))) break;
      row.push(at);
      if (own) last = row.length;
      at = links.find((l) => l.from === at && l.way === usual(use))?.to;
    }
    const ids = row.slice(0, last);
    out.push({ line, ids, parts: ids.filter((id) => partDef(f.steps[id]!.use)) });
  }
  return out;
}

/** What is wrong with the steps of a line in a flow, in words; each names its step as the other checks do, so the page can mark it. */
export function lineProblems(f: Pick<FlowFile, 'id' | 'steps' | 'links'>, links: readonly Link[], name: Named): string[] {
  const out: string[] = [];
  const use = (id: string): string => f.steps[id]!.use;
  if (isBasic(f.id)) out.push(...basicProblems(f, links, name));
  for (const s of segmentsOf(f, links)) {
    const mine = Object.keys(f.steps).filter((id) => partDef(use(id))?.line === s.line);
    const has = new Map<string, string>();
    for (const id of mine) has.has(use(id)) ? out.push(`${name(id)} is there twice.`) : has.set(use(id), id);
    for (const [u, id] of has) {
      const d = partDef(u)!;
      if (d.needs && !has.has(d.needs)) out.push(`${name(id)} needs "${partDef(d.needs)!.name}" before it.`);
    }
    const together: Readonly<Record<string, string>> = { 'dev.commit-push': 'dev.pr', 'review.read': 'review.verdict', 'address.research': 'address.reply', 'refine.research': 'refine.stage' };
    for (const [u, v] of Object.entries(together)) if (has.has(u) && !has.has(v)) out.push(`${name(has.get(u)!)} leads to "${partDef(v)!.name}", and it is not there.`);
    for (const id of mine) if (!s.parts.includes(id) && has.get(use(id)) === id) out.push(`${name(id)} is not in the row of the others: each step works on what the one before it made.`);
    for (let i = 1; i < s.parts.length; i++) if (AT.get(use(s.parts[i]!))! < AT.get(use(s.parts[i - 1]!))!) out.push(`${name(s.parts[i]!)} comes too late: it goes before "${partDef(use(s.parts[i - 1]!))!.name}".`);
    const inner = new Set(s.ids.slice(0, -1));
    for (const id of inner) {
      const on = links.filter((l) => l.from === id);
      const other = on.find((l) => l.way !== usual(use(id)));
      if (other) out.push(`${name(id)}: in the middle of the work a run only goes on or ends. Take out what comes after "${other.way}".`);
      else if (on.length > 1) out.push(`${name(id)}: one step comes after another here; two lead on from it.`);
      if (f.steps[id]!.after) out.push(`${name(id)}: a question in the middle of the work waits until you answer. Take out its time limit.`);
      if (!partDef(use(id)) && f.steps[links.find((l) => l.to === id)?.from ?? '']?.use === 'dev.commit-push') out.push(`${name(id)} stands between Commit & Push and the pull request: put it before both, or after.`);
    }
    for (const id of s.ids.slice(1)) {
      const from = links.filter((l) => l.to === id);
      if (from.length > 1) out.push(`${name(id)}: the work is entered at its first step only; ${name(from.find((l) => !inner.has(l.from))?.from ?? from[1]!.from)} leads into the middle of it.`);
    }
  }
  return out;
}

/** A basic flow keeps its own steps, in their places. */
function basicProblems(f: Pick<FlowFile, 'id' | 'steps'>, links: readonly Link[], name: Named): string[] {
  const was = BASICS[f.id as BasicId];
  const out: string[] = [];
  const own = Object.keys(was.steps);
  const COPY = `"${was.name}" keeps its own steps. To have other ones, make a copy of it.`;
  for (const id of own) if (f.steps[id]?.use !== was.steps[id]!.use) return [COPY];
  if (JSON.stringify(f.steps['start']!.with) !== JSON.stringify(was.steps['start']!.with)) out.push(`${name('start')}: when "${was.name}" starts stays as it is. To start it another way, make a flow that runs it.`);
  for (let i = 2; i < own.length; i++) if (!links.some((l) => l.from === own[i - 1] && l.to === own[i] && l.way === 'then')) return [COPY];
  for (const id of Object.keys(f.steps)) if (!own.includes(id) && isPart(f.steps[id]!.use)) out.push(`${name(id)} cannot be added to "${was.name}". ${COPY}`);
  return out;
}

// ----------------------------------------------------------------------------------------------------------------- what the work reads

/** A question or a notice between two steps of a development. */
export interface DevExtra {
  id: string;
  use: 'ask.go-on' | 'tell.notify' | 'tell.inbox';
  text: string;
}
export type Milestone = 'research' | 'planning' | 'development' | 'tests' | 'self-review' | 'checks' | 'docs' | 'commit-push' | 'pr';
export const MILESTONES: readonly Milestone[] = ['research', 'planning', 'development', 'tests', 'self-review', 'checks', 'docs', 'commit-push', 'pr'];
export interface StepPick {
  agent?: string;
  model?: string;
}
/** How a flow wants its work done. For a development: where it ends, and what differs on the way. */
export interface Recipe {
  flow: string;
  name: string;
  /** Agent and model by the step they were chosen on ("planning", "read"). */
  picks: Readonly<Record<string, StepPick>>;
  /** The last step it has. Absent: the pull request. Then the work stays in its worktree, as it is. */
  until?: Milestone;
  /** It looks after the pull request until the person merged it. */
  toMerge?: true;
  without: Milestone[];
  after: Partial<Record<Milestone, DevExtra[]>>;
}
const text = (v: Value | undefined): string => (typeof v === 'string' ? (v.startsWith('==') ? v.slice(1) : v) : '');
const milestone = (use: string): string => use.slice(use.indexOf('.') + 1);

/** The recipe of one line of a whole flow (`checkFlow` found nothing wrong). Undefined: the flow has no such line. */
export function recipeOf(f: FlowFile, links: readonly Link[], line: LineId = 'dev'): Recipe | undefined {
  const s = segmentsOf(f, links).find((x) => x.line === line);
  if (!s) return undefined;
  const has = new Set(s.parts.map((id) => milestone(f.steps[id]!.use)));
  const picks: Record<string, StepPick> = {};
  const after: Recipe['after'] = {};
  let at: Milestone | undefined;
  for (const id of s.ids) {
    const st = f.steps[id]!;
    if (partDef(st.use)) {
      at = milestone(st.use) as Milestone;
      const p: StepPick = { ...(text(st.with?.['agent']) ? { agent: text(st.with?.['agent']) } : {}), ...(text(st.with?.['model']) ? { model: text(st.with?.['model']) } : {}) };
      if (p.agent || p.model) picks[at] = p;
    } else if (at) (after[at] ??= []).push({ id, use: st.use as DevExtra['use'], text: text(st.with?.['question'] ?? st.with?.['text']) });
  }
  const last = line === 'dev' ? MILESTONES.filter((m) => has.has(m)).at(-1) : undefined;
  const until = last && last !== 'pr' ? last : undefined;
  const to = until ? MILESTONES.indexOf(until) : line === 'dev' ? MILESTONES.length - 1 : -1;
  return { flow: f.id, name: f.name, picks, ...(until ? { until } : {}), ...(line === 'dev' && has.has('merge') ? { toMerge: true as const } : {}), without: MILESTONES.filter((m, i) => i < to && !has.has(m)), after };
}

/** The step slots a pick on a step of a flow stands for (roster/slots.ts). Only steps whose pick reaches a model are offered one. */
const SLOTS: Readonly<Record<string, readonly SlotId[]>> = { planning: ['planning'], development: ['development'], tests: ['tests', 'testing'], 'self-review': ['validation'], read: ['review'] };
export const slotPicks = (r: Recipe | undefined): Partial<Record<SlotId, StepPick>> => Object.fromEntries(Object.entries(r?.picks ?? {}).flatMap(([step, p]) => (SLOTS[step] ?? []).map((slot) => [slot, p])));

/** The agent and the model of each step when the flow names none, from the resolved slots. An agent is named only when it is the person's own pick. */
export const inSettings = (res: Readonly<Partial<Record<SlotId, { agent: string; model: string; agentFrom: string }>>>): Record<string, { agent?: string; model: string }> =>
  Object.fromEntries(Object.entries(SLOTS).flatMap(([step, slots]) => {
    const r = res[slots[0]!];
    return r ? [[step === 'read' ? 'review.read' : `dev.${step}`, { ...(r.agentFrom !== 'default' ? { agent: r.agent } : {}), model: r.model }]] : [];
  }));

/** What the pull request says about a step a flow goes without. */
export const cutWords = (m: Milestone): string => partDef(`dev.${m}`)?.cut ?? '';
/** What a flow that opens a pull request goes without, for the person who agrees to it: the words its pull request will say. */
export function leftOut(f: FlowFile, links: readonly Link[]): string[] {
  const r = recipeOf(f, links);
  return r && !r.until ? r.without.map(cutWords).filter(Boolean) : [];
}

/** The flow as the engine runs it: each line is one step, under the id of its first. */
export function folded(f: FlowFile, links: readonly Link[]): { flow: FlowFile; links: Link[] } {
  let steps = { ...f.steps };
  let ls = [...links];
  const start = Object.keys(steps).find((id) => steps[id]!.use.startsWith('on.'));
  for (const s of segmentsOf(f, links)) {
    const [head, last] = [s.ids[0]!, s.ids.at(-1)!];
    const inside = new Set(s.ids);
    steps = Object.fromEntries(Object.entries(steps).flatMap(([id, st]) => (id === head ? [[id, { use: `line.${s.line}`, with: { [ABOUT[s.line]]: `=${start}.${ABOUT[s.line]}` } }]] : inside.has(id) ? [] : [[id, st]])));
    ls = ls.filter((l) => !(inside.has(l.from) && inside.has(l.to))).map((l) => (l.from === last ? { ...l, from: head } : l));
  }
  return { flow: { ...f, steps }, links: ls };
}
