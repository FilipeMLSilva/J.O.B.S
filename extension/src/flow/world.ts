// What the queue knows, in the words of the flows: each ticket and pull request with its tags and what a condition may ask, and every piece of work as a
// row of the flow it goes through. Nothing is asked of Jira or GitHub for it. Pure.

import { tagOf } from '../flows/facts.js';
import { isBasic } from '../flows/lines.js';
import type { Known, World } from '../flows/pageHost.js';
import { placeKey, PLACE_USE, rowOfLane, type WorkRow } from '../flows/places.js';
import { startOf, type KeptRun } from '../flows/runs.js';
import { stateOf } from '../flows/state.js';
import { checkFlow } from '../flows/file.js';
import { stepDef } from '../flows/steps.js';
import type { QueueItem } from '../queue/states.js';
import { factsOf, nextTickets, plainTitle, type FlowInput } from './core.js';
import type { FlowView } from './render.js';

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

export function thingsOf(i: FlowInput): Known[] {
  const ready = new Map(nextTickets(i).map((n) => [n.key, n]));
  const out = new Map<string, Known>();
  for (const it of i.items.flatMap((x): QueueItem[] => (x.kind === 'prgroup' && x.children?.length ? [...x.children] : [x]))) {
    if (it.ignored || (it.kind !== 'ticket' && it.kind !== 'pr')) continue;
    const pr = it.kind === 'pr';
    const key = pr ? (it.ref.repo && it.ref.number !== undefined ? `${it.ref.repo}#${it.ref.number}` : undefined) : it.ref.key?.toUpperCase();
    if (!key || out.has(key)) continue;
    const tag = tagOf(it.stateId);
    const tags = [...(!pr && ready.has(key) ? ['ready'] : []), ...(tag && (tag.about === 'pr') === pr ? [tag.id] : [])];
    const of = i.keyOf(it);
    out.set(key, { key, title: pr && of ? plainTitle(it.title, of) : it.title, about: pr ? 'pr' : 'ticket', ...(pr && of ? { ticket: of.toUpperCase() } : {}), tags, facts: factsOf(it, i, tags[0]) });
  }
  return [...out.values()];
}

/** What a list beside a field offers: what was seen in Jira and GitHub, the most used first. */
export function seenIn(i: Pick<FlowInput, 'tickets' | 'items'>): Pick<World['options'], 'statuses' | 'labels' | 'types' | 'priorities' | 'repos'> {
  const most = (l: readonly (string | undefined)[]): string[] => {
    const n = new Map<string, number>();
    for (const x of l) if (x?.trim()) n.set(x.trim(), (n.get(x.trim()) ?? 0) + 1);
    return [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([x]) => x);
  };
  const t = i.tickets;
  return { statuses: most(t.map((x) => x.status)), labels: most(t.flatMap((x) => x.labels ?? [])), types: most(t.map((x) => x.issuetype)), priorities: most(t.map((x) => x.priority)), repos: most(i.items.map((x) => x.ref.repo)) };
}

/** Since when each piece of work stands where it stands. Known from the moment this window saw it come there; before that it is not said. */
export class StepClock {
  private readonly at = new Map<string, { place: string; since?: number }>();
  see(key: string, place: string, now: number): number | undefined {
    const had = this.at.get(key);
    if (had?.place === place) return had.since;
    const next = had ? { place, since: now } : { place };
    this.at.set(key, next);
    return next.since;
  }
  start(key: string, place: string, since: number): void {
    if (!this.at.has(key)) this.at.set(key, { place, since });
  }
}

export interface RowPorts {
  sub(key: string, repo: string | undefined): readonly string[];
  since(key: string, place: string): number | undefined;
  credits(key: string): number | undefined;
}

/** Every row of the Work page. A ticket that runs inside a flow of the person's stands in that one, at the step its work is at. */
export function rowsOf(v: Pick<FlowView, 'lanes' | 'reviews' | 'without' | 'asked'>, runs: readonly KeptRun[], p: RowPorts): WorkRow[] {
  const going = runs.flatMap((r) => {
    const s = startOf(r);
    const c = checkFlow(r.flow, stepDef);
    const st = c.flow && !s.parent && (!isBasic(r.flow.id) || s.why === 'hand') ? stateOf(c.flow, c.links, r.lines, stepDef) : undefined;
    return st && !st.over ? [{ r, s, st }] : [];
  });
  const by = new Map(going.flatMap((g) => (g.s.subject ? [[g.s.subject.toUpperCase(), g] as const] : [])));
  const more = (key: string, place: string): Pick<WorkRow, 'since' | 'credits'> => {
    const [since, credits] = [p.since(key, place), p.credits(key)];
    return { ...(since !== undefined ? { since } : {}), ...(credits !== undefined ? { credits } : {}) };
  };
  const seen = new Set<string>();
  const lanes = [...v.lanes, ...(v.reviews ?? [])].map((l) => {
    const key = l.review ? l.key : l.key.toUpperCase();
    const run = by.get(key.toUpperCase());
    seen.add(key.toUpperCase());
    const row = rowOfLane(l, p.sub(l.key, l.repo));
    const out = (v.without?.[l.key] ?? []).flatMap((n) => PLACE_USE[n] ?? []);
    return { ...row, key, ...more(key, row.place), ...(out.length ? { out } : {}), ...(run ? { flow: run.r.flow.id, run: run.r.run } : {}) };
  });
  // a basic flow started by hand on a pull request is on the line of its ticket, when there is one
  const shown = (g: (typeof going)[number]): boolean => [g.s.subject, ...(isBasic(g.r.flow.id) ? [text(g.s.given['ticket'])] : [])].some((k) => !!k && seen.has(k.toUpperCase()));
  const own = going.filter((g) => !shown(g)).map(({ r, s, st }): WorkRow => {
    const ids = Object.keys(r.flow.steps);
    const asks = Object.keys(st.asks)[0];
    const at = asks ?? ids.find((id) => st.steps[id] === 'runs') ?? ids.find((id) => st.steps[id] === 'ready');
    const key = s.subject ?? r.run;
    const waits = s.why === 'hand' && !asks && !!at && st.steps[at] === 'ready' && !r.lines.some((l) => l.t === 'begin');
    const place = at && !waits ? placeKey(r.flow, at) : 'start';
    return { key, title: text(s.given['title']) || (s.subject ?? r.flow.name), sub: s.subject ? p.sub(s.subject, undefined) : [], flow: r.flow.id, run: r.run, place, state: asks ? 'need' : 'run', caption: asks ? 'Waits for your answer' : waits ? 'Waits for its turn' : at ? stepDef(r.flow.steps[at]!.use)!.name : 'Goes on', ...(waits ? { waits } : {}), ...more(r.run, place) };
  });
  return [...lanes, ...own];
}
