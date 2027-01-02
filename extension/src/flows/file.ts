// One flow is one JSON file, made to be read in a pull request. This module reads it, says in words what is wrong with it, and never throws: the file may
// be written by hand or come from somebody else. Whether a flow is on, what was agreed to and what ran are never in the file: they belong to this machine.
// Free of `vscode`.

import { createHash } from 'node:crypto';
import { isValidTimezone } from '../automations/model.js';
import { badCondition, outOf, START_TAGS, tagDef, waysOf } from './facts.js';
import { ABOUT, BASIC_IDS, type BasicId, isPart, lineProblems, partDef } from './lines.js';
import type { Field, FlowFile, FlowStep, Kind, Limits, Link, StepDef, Value } from './types.js';

export const FLOW_VERSION = 1;
export const MAX_STEPS = 25;
/** When a flow does not say how many of its runs go side by side. */
export const AT_ONCE = 3;
export const DEFAULT_LIMITS: Readonly<Limits> = { again: 'skip', runsPerHour: 10 };
/** A file larger than this is not a flow a person wrote; it is not parsed. */
export const MAX_FILE_CHARS = 64_000;

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const STEP_ID = /^[a-z][a-zA-Z0-9]{0,31}$/;
const LINK = /^([a-z][a-zA-Z0-9]{0,31})(?:\.([a-z][a-zA-Z]{0,31}))?\s*->\s*([a-z][a-zA-Z0-9]{0,31})$/;
const REF = /^=([a-z][a-zA-Z0-9]{0,31})\.([a-z][a-zA-Z0-9]{0,31})$/;
const PR = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}#\d{1,9}$/;
const TICKET = /^[A-Z][A-Z0-9_]{0,19}-\d{1,9}$/;
const ITSM = /^[A-Z]{2,8}\d{4,12}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY_NAMES = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const AFTER = /^(\d{1,3}) (minute|hour|day)s?$/;
const MAX_TEXT = 2000;

export interface Checked {
  /** Present only when nothing is wrong. */
  flow?: FlowFile;
  /** The same flow while it is not whole yet: it can be shown and worked on, never run. Absent when it holds something this J.O.B.S cannot show. */
  draft?: FlowFile;
  links: Link[];
  problems: string[];
  /** Written by a newer J.O.B.S: shown, never run, never saved over. */
  newer?: boolean;
}

type Catalogue = (id: string) => StepDef | undefined;
/** What the flow itself must be about for this step; undefined: it does not matter. */
export const aboutOf = (use: string): ('ticket' | 'pr')[] | undefined => {
  const d = partDef(use);
  return d ? [ABOUT[d.line]] : use === 'if.ticket' || use === 'if.split' ? ['ticket', 'pr'] : undefined;
};
/** An own field only: a step or a field called "constructor" is not one J.O.B.S has. */
const own = <T,>(o: Readonly<Record<string, T>> | undefined, k: string): T | undefined => (o && Object.hasOwn(o, k) ? o[k] : undefined);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `=asked.pr`: one field of an earlier step. A text that must begin with "=" is written "==". */
export function refOf(v: unknown): { step: string; field: string } | undefined {
  const m = typeof v === 'string' ? REF.exec(v) : null;
  return m ? { step: m[1]!, field: m[2]! } : undefined;
}
/** A fixed value as the step receives it. */
export const literal = (v: Value): Value => (typeof v === 'string' && v.startsWith('==') ? v.slice(1) : v);

/** Milliseconds of "30 minutes", "1 day"; undefined when it is not written that way, or is longer than 30 days. */
export function durationMs(text: string): number | undefined {
  const m = AFTER.exec(text.trim());
  const ms = m ? Number(m[1]) * { minute: 60_000, hour: 3_600_000, day: 86_400_000 }[m[2] as 'minute' | 'hour' | 'day'] : 0;
  return ms > 0 && ms <= 30 * 86_400_000 ? ms : undefined;
}

/**
 * Does what one step gives fit what another takes? The same kind, always. Anything may be READ as text. Nothing else turns into something else: a text is never a
 * pull request, a ticket or an approval, and a draft is not approved because somebody connected it.
 */
export function fits(given: Kind, taken: Kind): boolean {
  return given === taken || (taken === 'text' && given !== 'prs' && given !== 'tickets');
}

const KIND_WORDS: Readonly<Record<Kind, string>> = {
  pr: 'a pull request', ticket: 'a ticket', itsm: 'an ITSM record', run: 'a run', prs: 'a list of pull requests', tickets: 'a list of tickets', draft: 'a draft', text: 'text', word: 'a name you type', agent: 'the name of an agent', model: 'the name of a model', flow: 'one of your flows', tags: 'one tag or more', conditions: 'a condition such as "priority is Low"', words: 'one value or more',
  approved: 'a text you approved', number: 'a number', yesno: 'yes or no', time: 'a time such as 08:30', days: 'days such as mon, tue', zone: 'a time zone such as Europe/Lisbon, or local',
};
export const kindWords = (k: Kind): string => KIND_WORDS[k];

/** What is wrong with a fixed value, in words; undefined when it fits. */
function badLiteral(v: unknown, f: Field): string | undefined {
  const want = `needs ${KIND_WORDS[f.kind]}`;
  if (f.oneOf) return typeof v === 'string' && f.oneOf.includes(v) ? undefined : `must be one of ${f.oneOf.join(', ')}`;
  const str = (re: RegExp): string | undefined => (typeof v === 'string' && re.test(v) ? undefined : want);
  switch (f.kind) {
    case 'pr': return str(PR);
    case 'ticket': return str(TICKET);
    case 'itsm': return str(ITSM);
    case 'time': return str(TIME);
    case 'zone': return typeof v === 'string' && v.length < 64 && isValidTimezone(v) ? undefined : want;
    case 'days': return Array.isArray(v) && v.length > 0 && v.every((d) => DAY_NAMES.includes(d as string)) ? undefined : want;
    case 'number': return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? undefined : want;
    case 'yesno': return typeof v === 'boolean' ? undefined : want;
    case 'tags': return Array.isArray(v) && v.length > 0 && v.every((t) => START_TAGS.some((x) => x.id === t)) ? undefined : Array.isArray(v) && v.some((t) => tagDef(String(t))?.alone === 'always') ? 'has a tag that is yours alone: no flow starts with it' : want;
    case 'words': return Array.isArray(v) && v.length > 0 && v.length <= 6 && v.every((x) => typeof x === 'string' && x.trim() !== '' && x.length <= 100) && new Set(v.map((x) => String(x).trim().toLowerCase())).size === v.length ? undefined : 'needs one to six different values';
    case 'conditions': return Array.isArray(v) && v.length > 0 && v.length <= 8 ? v.map(badCondition).find(Boolean) : want;
    case 'flow': return typeof v === 'string' && ID.test(v) ? undefined : want;
    case 'agent':
    case 'model':
    case 'word': return typeof v === 'string' && v.trim() !== '' && v.length <= 100 && !/[\r\n]/.test(v) ? undefined : want;
    case 'text': return typeof v === 'string' && v.trim() !== '' && v.length <= MAX_TEXT ? undefined : typeof v === 'string' && v.length > MAX_TEXT ? `is longer than ${MAX_TEXT} characters` : want;
    // an approval, a draft, a run and a list exist only as what an earlier step gave
    default: return `${want}, which only an earlier step can give`;
  }
}

/** Every step reached from `from`, itself left out. */
export function after(links: readonly Link[], from: string): Set<string> {
  const seen = new Set<string>();
  const todo = [from];
  while (todo.length) {
    const at = todo.pop()!;
    for (const l of links) if (l.from === at && !seen.has(l.to)) (seen.add(l.to), todo.push(l.to));
  }
  return seen;
}

/** Reads a flow and checks all of it. Every problem is named, not only the first. */
export function checkFlow(raw: unknown, catalogue: Catalogue): Checked {
  const problems: string[] = [];
  const links: Link[] = [];
  const bad = (s: string): void => void problems.push(s);
  if (!isObject(raw)) return { links, problems: ['This is not a flow: it must be one JSON object.'] };
  if (typeof raw.jobsFlow !== 'number' || !Number.isInteger(raw.jobsFlow) || raw.jobsFlow < 1) return { links, problems: ['This is not a flow: "jobsFlow" (the version of the format) is missing.'] };
  if (raw.jobsFlow > FLOW_VERSION) return { links, problems: [`This flow was made by a newer J.O.B.S (format ${raw.jobsFlow}, this one knows ${FLOW_VERSION}). Update J.O.B.S to run it.`], newer: true };
  for (const k of Object.keys(raw)) if (!['$schema', 'jobsFlow', 'id', 'name', 'about', 'steps', 'links', 'limits', 'at', 'from'].includes(k)) bad(`"${k}" is not part of a flow.`);
  const id = typeof raw.id === 'string' && ID.test(raw.id) ? raw.id : (bad('"id" must be small letters, digits and hyphens, at most 64.'), '');
  const name = typeof raw.name === 'string' && raw.name.trim() && raw.name.length <= 120 ? raw.name.trim() : (bad('"name" must be a short text.'), '');
  if (raw.about !== undefined && (typeof raw.about !== 'string' || raw.about.length > 400)) bad('"about" must be a text of at most 400 characters.');

  const limits: Limits = { ...DEFAULT_LIMITS };
  if (raw.limits !== undefined) {
    if (!isObject(raw.limits)) bad('"limits" must be an object.');
    else {
      const l = raw.limits;
      const whole = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= max;
      for (const k of Object.keys(l)) if (!['again', 'runsPerHour', 'atOnce', 'creditsPerDay'].includes(k)) bad(`limits: "${k}" is not a limit.`);
      if (l.again !== undefined) l.again === 'skip' || l.again === 'replace' ? (limits.again = l.again) : bad('limits: "again" must be skip or replace.');
      if (l.runsPerHour !== undefined) whole(l.runsPerHour, 60) ? (limits.runsPerHour = l.runsPerHour) : bad('limits: "runsPerHour" must be a whole number from 1 to 60.');
      if (l.atOnce !== undefined) whole(l.atOnce, 10) ? (limits.atOnce = l.atOnce) : bad('limits: "atOnce" must be a whole number from 1 to 10.');
      if (l.creditsPerDay !== undefined) whole(l.creditsPerDay, 100_000) ? (limits.creditsPerDay = l.creditsPerDay) : bad('limits: "creditsPerDay" must be a whole number of at least 1.');
    }
  }

  // ------------------------------------------------------------------------------------------------------------------ the steps
  const steps: Record<string, FlowStep> = {};
  const defs = new Map<string, StepDef>();
  const rawSteps = isObject(raw.steps) ? Object.entries(raw.steps) : (bad('"steps" must be an object of steps.'), []);
  if (rawSteps.length > MAX_STEPS) return { links, problems: [...problems, `A flow has at most ${MAX_STEPS} steps; this one has ${rawSteps.length}.`] };
  for (const [sid, s] of rawSteps) {
    if (!STEP_ID.test(sid)) { bad(`Step "${sid.slice(0, 40)}": its id must start with a small letter and have only letters and digits, at most 32.`); continue; }
    if (!isObject(s) || typeof s.use !== 'string') { bad(`Step "${sid}": "use" (which step it is) is missing.`); continue; }
    const def = catalogue(s.use);
    if (!def) { bad(`Step "${sid}": J.O.B.S has no step "${s.use.slice(0, 60)}".`); continue; }
    for (const k of Object.keys(s)) if (!['use', 'with', 'after', 'atMost'].includes(k)) bad(`Step "${sid}": "${k}" is not part of a step.`);
    defs.set(sid, def);
    const step: FlowStep = { use: s.use };
    if (s.with !== undefined) isObject(s.with) ? (step.with = s.with as Record<string, Value>) : bad(`Step "${sid}": "with" must be an object.`);
    if (s.after !== undefined) {
      if (def.effect !== 'ask') bad(`Step "${sid}": only a step that asks has a time limit ("after").`);
      else if (typeof s.after !== 'string' || durationMs(s.after) === undefined) bad(`Step "${sid}": "after" is written as "30 minutes", "2 hours" or "1 day", at most 30 days.`);
      else step.after = s.after;
    }
    if (s.atMost !== undefined) {
      const c = isObject(s.atMost) ? s.atMost.credits : undefined;
      if (isPart(def.id)) bad(`Step "${sid}": what this work may cost is set for the whole run, in the settings.`);
      else if (!def.spends) bad(`Step "${sid}": it uses no credits, so it has no limit for them.`);
      else if (typeof c !== 'number' || !Number.isInteger(c) || c < 1) bad(`Step "${sid}": "atMost" is written as { "credits": 40 }.`);
      else step.atMost = { credits: c };
    }
    steps[sid] = step;
  }
  const starts = [...defs].filter(([, d]) => d.effect === 'start').map(([s]) => s);
  if (starts.length !== 1) bad(starts.length ? `A flow has one start; this one has ${starts.length} (${starts.join(', ')}).` : 'The flow has no start: add a step that says when it runs.');
  const named = (sid: string): string => `"${defs.get(sid)?.name ?? sid}" (${sid})`;

  // ------------------------------------------------------------------------------------------------------------------ the links
  const stated = (sid: string): boolean => rawSteps.some(([k]) => k === sid); // a step with a problem of its own is already named above
  const seen = new Set<string>();
  for (const l of Array.isArray(raw.links) ? raw.links : (raw.links === undefined ? [] : (bad('"links" must be a list.'), []))) {
    const m = typeof l === 'string' ? LINK.exec(l.trim()) : null;
    if (!m) { bad(`The link ${JSON.stringify(l).slice(0, 80)} is not written as "asked -> draft" or "ready.yes -> draft".`); continue; }
    const [, from, way, to] = m as unknown as [string, string, string | undefined, string];
    const [a, b] = [defs.get(from), defs.get(to)];
    if (!a || !b) { if (!stated(from)) bad(`The link "${from} -> ${to}": there is no step "${from}".`); if (!stated(to)) bad(`The link "${from} -> ${to}": there is no step "${to}".`); continue; }
    if (b.effect === 'start') bad(`The link "${from} -> ${to}": nothing can come before the start.`);
    const ways = waysOf(steps[from]!, a);
    if (way !== undefined && !ways.includes(way)) bad(`The link "${from}.${way} -> ${to}": ${named(from)} can end as ${ways.join(', ')}, not "${way}".`);
    const link = { from, way: way ?? a.ways[0]!, to };
    const key = `${from}.${link.way}>${to}`;
    if (seen.has(key)) bad(`The link "${from} -> ${to}" is there twice.`);
    else (seen.add(key), links.push(link));
  }
  const loop = Object.keys(steps).find((s) => after(links, s).has(s));
  if (loop) bad(`The steps go round in a circle through ${named(loop)}. A flow always ends.`);
  if (starts.length === 1) {
    const reached = after(links, starts[0]!);
    for (const s of defs.keys()) if (s !== starts[0] && !reached.has(s)) bad(`Nothing leads to ${named(s)}: connect it or take it out.`);
  }

  // ------------------------------------------------------------------------------------------------------------------ what each step takes
  for (const [sid, def] of defs) {
    const given = steps[sid]!.with ?? {};
    for (const k of Object.keys(given)) if (!own(def.in, k)) bad(`${named(sid)} has no field "${k.slice(0, 40)}".`);
    for (const [k, f] of Object.entries(def.in)) {
      const v = own(given, k);
      if (v === undefined) { if (!f.optional) bad(`${named(sid)}: "${f.label}" is empty; it ${`needs ${KIND_WORDS[f.kind]}`}.`); continue; }
      const ref = refOf(v);
      if (!ref) {
        const why = typeof v === 'string' && v.startsWith('=') && !v.startsWith('==') ? 'points to nothing: write it as =step.field' : badLiteral(literal(v as Value), f);
        if (why) bad(`${named(sid)}: "${f.label}" ${why}.`);
        continue;
      }
      const src = defs.get(ref.step);
      const gives = src ? outOf(steps[ref.step]!, src) : {};
      const field = own(gives, ref.field);
      if (!src) bad(`${named(sid)}: "${f.label}" comes from "${ref.step}", and there is no such step.`);
      else if (!field) bad(`${named(sid)}: "${f.label}" comes from ${named(ref.step)}, which gives ${Object.keys(gives).join(', ') || 'nothing'}, not "${ref.field}".`);
      else if (!loop && !after(links, ref.step).has(sid)) bad(`${named(sid)}: "${f.label}" comes from ${named(ref.step)}, which does not run before it.`);
      else if (!fits(field.kind, f.kind)) bad(`${named(sid)}: "${f.label}" needs ${KIND_WORDS[f.kind]}, and ${named(ref.step)} gives ${KIND_WORDS[field.kind]} there.`);
      else if (f.oneOf && !(field.oneOf && field.oneOf.every((x) => f.oneOf!.includes(x)))) bad(`${named(sid)}: "${f.label}" must be one of ${f.oneOf.join(', ')}; choose it, do not connect it.`);
    }
  }
  if (!loop) for (const p of lineProblems({ id, steps, links: [] }, links, named)) bad(p);
  for (const [sid, s] of Object.entries(steps)) if (s.use === 'on.ticket' && s.with?.['when'] !== 'is new on my boards' && !s.with?.['value']) bad(`${named(sid)}: say which ${s.with?.['when'] === 'gets a label' ? 'label' : 'status'}.`);
  const start = starts.length === 1 ? steps[starts[0]!]! : undefined;
  const gives = start ? outOf(start, defs.get(starts[0]!)!) : {};
  // the work, and what asks about the ticket, take what the flow is about
  for (const [sid, def] of defs) {
    const about = aboutOf(def.id);
    if (start && about?.length && !about.some((k) => own(gives, k))) bad(`${named(sid)} works on ${about.length > 1 ? 'a ticket or a pull request' : about[0] === 'pr' ? 'a pull request' : 'a ticket'}, and this flow does not start with one.`);
  }
  const about = typeof raw.about === 'string' && raw.about.trim() ? { about: raw.about.trim().slice(0, 400) } : {};
  // a place that makes no sense is left out: the block stands where the drawing puts it
  const at = Object.fromEntries(Object.entries(isObject(raw.at) ? raw.at : {}).flatMap(([s, p]) => (steps[s] && Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === 'number' && Math.abs(n) < 20_000) ? [[s, [Math.round(p[0] as number), Math.round(p[1] as number)] as const]] : [])));
  const flow: FlowFile = { jobsFlow: FLOW_VERSION, id, name, ...about, steps, links: links.map((l) => writeLink(l, defs.get(l.from)!)), limits, ...(Object.keys(at).length ? { at } : {}), ...(BASIC_IDS.some((b) => b === raw.from) ? { from: raw.from as BasicId } : {}) };
  if (!problems.length) return { flow, links, problems };
  const shown = id && name && defs.size === rawSteps.length && Array.isArray(raw.links ?? []) && links.length === ((raw.links as unknown[] | undefined) ?? []).length;
  return { ...(shown ? { draft: flow } : {}), links, problems };
}

const writeLink = (l: Link, from: StepDef): string => `${l.from}${l.way === from.ways[0] ? '' : `.${l.way}`} -> ${l.to}`;

/** The text of a file, checked. */
export function parseFlow(text: string, catalogue: Catalogue): Checked {
  if (text.length > MAX_FILE_CHARS) return { links: [], problems: ['This file is too large to be a flow.'] };
  try {
    return checkFlow(JSON.parse(text.replace(/^\uFEFF/, '')), catalogue);
  } catch (err) {
    return { links: [], problems: [`This is not valid JSON (${err instanceof Error ? err.message : String(err)}).`] };
  }
}

/** The file as it is saved and exported: the same flow gives the same text, so a pull request shows only what changed. */
export const writeFlow = (f: FlowFile): string => `${JSON.stringify(f, null, 2)}\n`;

const sorted = (v: unknown): unknown => (isObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : Array.isArray(v) ? v.map(sorted) : v);
/**
 * What the person agreed to, as one short mark: the steps, their values, the order and the limits. A new name or a moved box keeps it; anything that changes what
 * the flow does gives another one, and the flow waits for a new yes.
 */
export function consentMark(f: FlowFile): string {
  return createHash('sha256').update(JSON.stringify(sorted({ steps: f.steps, links: [...f.links].sort(), limits: f.limits }))).digest('hex').slice(0, 24);
}
