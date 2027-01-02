// Where the work of a flow stands, for the Work page and for the numbers on the canvas: the blocks a ticket passes, in order, with the steps of a flow
// inside it in their place. Pure.

import type { Lane, LaneState } from '../flow/core.js';
import { iconOf, nameOf } from './draw.js';
import { waysOf } from './facts.js';
import { partDef, isPart } from './lines.js';
import { stepDef } from './steps.js';
import type { FlowFile, Link } from './types.js';

export interface Place {
  /** A step of a line by its kind ("dev.tests"), which every flow with that line shares; another step by its flow and id. */
  key: string;
  name: string;
  icon: string;
}
export interface Drawn {
  flow: FlowFile;
  links: readonly Link[];
}
export type Find = (id: string) => Drawn | undefined;

/** One ticket or pull request, and where it stands in its flow. */
export interface WorkRow {
  key: string;
  title: string;
  /** "Story", "High", "shop": small words under the title. */
  sub: readonly string[];
  flow: string;
  place: string;
  state: LaneState;
  caption: string;
  itemId?: string;
  /** The person ran it by hand and nothing of it began: it waits for a place, and has none yet. */
  waits?: true;
  /** A run of a flow of the person's that is no ticket's line. */
  run?: string;
  /** Since when it is in this step. */
  since?: number;
  credits?: number;
  /** Places it went past without the work: never shown as done. */
  out?: readonly string[];
}

/** The places of Flow's own line (flow/core.ts PLACES), as steps. Committing and opening the pull request are one place. */
export const PLACE_USE = ['start', 'dev.research', 'dev.planning', 'dev.development', 'dev.tests', 'dev.self-review', 'dev.checks', 'dev.docs', 'dev.pr', 'dev.people', 'dev.merge'] as const;
const SHORT: Readonly<Record<string, string>> = { 'dev.merge': 'Merge', 'dev.pr': 'Pull request', 'review.read': 'Read', 'review.verdict': 'Verdict', 'address.push': 'Push', 'refine.write': 'Write it', 'refine.stage': 'Stage' };

/** Does this flow develop a ticket, itself or in a flow it runs? */
export function develops(f: FlowFile, find: Find, seen: readonly string[] = []): boolean {
  if (seen.includes(f.id)) return false;
  return Object.values(f.steps).some((s) => partDef(s.use)?.line === 'dev' || (s.use === 'do.flow' && ((d) => !!d && develops(d.flow, find, [...seen, f.id]))(find(String(s.with?.['flow'])))));
}

/** The usual way through a flow, from its start: an If and a Split are passed, not stood on. */
export function placesOf(d: Drawn, find: Find, seen: readonly string[] = []): Place[] {
  const { flow: f, links } = d;
  const out: Place[] = [];
  const done = new Set<string>();
  const name = (id: string): string | undefined => find(id)?.flow.name;
  let at = Object.keys(f.steps).find((id) => stepDef(f.steps[id]!.use)?.effect === 'start');
  if (!seen.length) out.push({ key: 'start', name: 'Picked up', icon: 'bell' });
  while (at !== undefined && !done.has(at)) {
    done.add(at);
    const id: string = at;
    const s = f.steps[id]!;
    const def = stepDef(s.use)!;
    if (def.effect !== 'start' && def.group !== 'Decide' && s.use !== 'dev.commit-push') {
      const inner = s.use === 'do.flow' ? String(s.with?.['flow'] ?? '') : '';
      const deep = inner && inner !== f.id && !seen.includes(inner) ? find(inner) : undefined;
      if (deep) out.push(...placesOf(deep, find, [...seen, f.id]));
      else out.push({ key: placeKey(f, id), name: SHORT[s.use] ?? nameOf(s, name), icon: iconOf(s.use) });
    }
    at = waysOf(s, def).map((w) => links.find((l) => l.from === id && l.way === w)?.to).find((x) => x !== undefined);
  }
  return out.filter((p, i) => out.findIndex((x) => x.key === p.key) === i);
}
/** What a step is called among the places. */
export const placeKey = (f: Pick<FlowFile, 'id' | 'steps'>, step: string): string => {
  const use = f.steps[step]!.use;
  return use === 'dev.commit-push' ? 'dev.pr' : isPart(use) ? use : `${f.id}/${step}`;
};

/** A ticket's line, or the review of somebody else's pull request, as a row of its flow. */
export function rowOfLane(l: Lane, sub: readonly string[], more: Pick<WorkRow, 'since' | 'credits' | 'out'> = {}): WorkRow {
  return {
    key: l.review ? (l.pr ?? l.key) : l.key, title: l.title, sub, itemId: l.itemId, state: l.state, caption: l.caption, ...more,
    flow: l.step ? 'address' : (l.flow ?? (l.review ? 'review' : 'development')),
    place: l.step ?? (l.review ? (l.state === 'run' ? 'review.read' : 'review.verdict') : PLACE_USE[l.at] ?? 'start'),
  };
}
