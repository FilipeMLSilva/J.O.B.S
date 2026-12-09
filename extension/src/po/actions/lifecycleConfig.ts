// S0: `jobs.po.lifecycle.*` as the PO actions read it. The defaults live in ONE place (here) and package.json says the same
// (po/settings.test.ts pins them equal). `vscode`-free: the reader takes the configuration's `get`.

import { projectMap } from '../../projects/projects.js';
import type { PoLifecycleConfig } from './types.js';
import { readyStatusesKnown } from '../boards/readyMove.js';

/** A refinement ticket untouched for more than this many days is stale (`jobs.po.staleDays`). Same number as package.json. */
export const DEFAULT_STALE_DAYS = 5;

// No PO check stage by default (an empty poCheck is off).
export const DEFAULT_PO_LIFECYCLE: PoLifecycleConfig = { mode: 'labels', refineByDevs: 'refine-by-devs', poCheck: '', backlogReady: 'backlog-ready' };

type Get = <T>(key: string) => T | undefined;

const label = (v: unknown, fallback: string): string => (typeof v === 'string' && /^[^\s,]{1,255}$/.test(v.trim()) ? v.trim() : fallback);

/** From any `get('lifecycle.mode')`-style reader; a bad or missing value falls back to the default. with the boards' Ready statuses as last read. */
export function lifecycleFrom(get: Get, readyStatuses: readonly string[] = readyStatusesKnown()): PoLifecycleConfig {
  const d = DEFAULT_PO_LIFECYCLE;
  const mode = get<string>('lifecycle.mode');
  return {
    ...(readyStatuses.length ? { readyStatuses } : {}),
    mode: mode === 'statuses' ? 'statuses' : 'labels',
    refineByDevs: label(get('lifecycle.labels.refineByDevs'), d.refineByDevs),
    poCheck: label(get('lifecycle.labels.poCheck'), d.poCheck),
    backlogReady: label(get('lifecycle.labels.backlogReady'), d.backlogReady),
  };
}

/** `jobs.po.projects`: project keys, upper-cased, bad entries dropped. */
export function projectsFrom(get: Get): string[] {
  const raw = get<unknown>('projects');
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\s,]+/) : [];
  return [...new Set(list.map((p) => String(p).trim().toUpperCase()).filter((p) => /^[A-Z][A-Z0-9_]{1,19}$/.test(p)))];
}

/** The projects PO mode follows: `jobs.po.projects` and every project key of `jobs.projects` (each on its own Jira, Alpha or Beta). */
export function poProjectsFrom(get: Get): string[] {
  return [...new Set([...projectsFrom(get), ...(projectMap()?.configuredProjectKeys() ?? [])])];
}

/** `jobs.po.staleDays`: a whole number of days from 1 to 90 (default 5). */
export function staleDaysFrom(get: Get): number {
  const v = Number(get<unknown>('staleDays'));
  return Number.isFinite(v) && v >= 1 ? Math.min(90, Math.floor(v)) : DEFAULT_STALE_DAYS;
}
