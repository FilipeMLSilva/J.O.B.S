// The direct lane. A simple single-repo ticket gets a one-sub-plan plan and the conductor runs it without fan-out. The escalation triggers are deterministic code:
// a second repository is touched, files changed over a threshold, lines over a threshold, a cross-repo link. The thresholds are derived from past runs when there are enough of
// them, otherwise the starter values, labelled. On a trigger the run is re-planned with the state so far: "Lane: Planned, was Direct".

import { effectiveSubPlans, type StructuredPlan } from '../pipeline/planContract.js';

export const STARTER_THRESHOLDS = { files: 8, lines: 400 } as const;
/** Past runs needed before the thresholds are derived from them (fewer: the starter values). */
export const MIN_RUNS = 10;
/** The percentile of past runs' size a direct run may reach before it escalates. */
export const PERCENTILE = 0.9;

/** The size of one finished run (files changed, lines added plus removed). */
export interface PastRun {
  files: number;
  lines: number;
}

export interface Thresholds {
  files: number;
  lines: number;
  /** Where each value comes from, said in words: "derived from N past runs" or "not enough runs yet, starter value". */
  filesLabel: string;
  linesLabel: string;
}

const nearestRank = (xs: number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length, Math.max(1, Math.ceil(p * s.length))) - 1]!;
};

/** The person's `jobs.pipeline.laneThresholds` (`{ files?, lines? }`): a positive whole number replaces that value; anything else is ignored. */
export interface LaneOverride {
  files?: number;
  lines?: number;
}

export function parseLaneOverride(raw: unknown): LaneOverride {
  const out: LaneOverride = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const k of ['files', 'lines'] as const) {
    const v = (raw as Record<string, unknown>)[k];
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1) out[k] = v;
  }
  return out;
}

/** Past-run derivation (or the starter values), then the person's override on top, per value. The caller reads `jobs.pipeline.laneThresholds` (this file stays `vscode`-free) and passes it as `override`. */
export function deriveThresholds(past: readonly PastRun[], override?: unknown): Thresholds {
  const base = deriveFromRuns(past);
  const o = parseLaneOverride(override);
  const why = 'set by you in the Agents screen';
  return {
    files: o.files ?? base.files,
    lines: o.lines ?? base.lines,
    filesLabel: o.files !== undefined ? why : base.filesLabel,
    linesLabel: o.lines !== undefined ? why : base.linesLabel,
  };
}

function deriveFromRuns(past: readonly PastRun[]): Thresholds {
  if (past.length < MIN_RUNS) {
    const why = `not enough runs yet, starter value (${past.length} of ${MIN_RUNS} runs)`;
    return { ...STARTER_THRESHOLDS, filesLabel: why, linesLabel: why };
  }
  const how = `derived from ${past.length} past runs (90th percentile)`;
  return { files: Math.max(1, nearestRank(past.map((r) => r.files), PERCENTILE)), lines: Math.max(1, nearestRank(past.map((r) => r.lines), PERCENTILE)), filesLabel: how, linesLabel: how };
}

export type TriggerKind = 'second-repo' | 'cross-repo-link' | 'files' | 'lines';
export interface Trigger {
  kind: TriggerKind;
  text: string;
}

/** What the run has done so far: the repositories it touched, files and lines changed, and the links to other repositories the ticket carries. */
export interface LaneState {
  repos: readonly string[];
  files: number;
  lines: number;
  links: readonly string[];
}

/** The first trigger that fires, in a fixed order (second repo, cross-repo link, files, lines), or undefined. */
export function detectTrigger(s: LaneState, th: Thresholds): Trigger | undefined {
  const repos = [...new Set(s.repos)];
  if (repos.length > 1) return { kind: 'second-repo', text: `a second repository was touched: ${repos.slice(1).join(', ')}` };
  if (s.links.length > 0) return { kind: 'cross-repo-link', text: `the ticket links to another repository: ${s.links.join(', ')}` };
  if (s.files > th.files) return { kind: 'files', text: `${s.files} files changed, over ${th.files} (${th.filesLabel})` };
  if (s.lines > th.lines) return { kind: 'lines', text: `${s.lines} lines changed, over ${th.lines} (${th.linesLabel})` };
  return undefined;
}

const LINK = /(?:https?:\/\/)?(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?\/([\w.-]+)\/([\w.-]+)\/(?:-\/)?(?:pull|pulls|issues|blob|tree|commit|commits|merge_requests)\b/gi;

/** The other repositories (owner/name) that links in `text` point to. A link to `thisRepo` is not a cross-repo link. */
export function crossRepoLinks(text: string, thisRepo: string): string[] {
  const mine = thisRepo.toLowerCase();
  const out = new Set<string>();
  for (const m of text.matchAll(LINK)) {
    const repo = `${m[1]}/${m[2]}`;
    if (!mine.endsWith(repo.toLowerCase())) out.add(repo);
  }
  return [...out];
}

/** What a trigger does to the run: the Activity line, the tray line that names it, and the instructions the Planner gets (the state so far). */
export function escalation(t: Trigger, changed: readonly string[], beyond?: readonly string[]): { activity: string; tray: string; instructions: string } {
  const scope = beyond?.length ? ` It went beyond the approved plan: ${beyond.slice(0, 20).join(', ')} are not named by it; the new plan says whether they belong to this ticket.` : '';
  return {
    activity: `Lane: Planned, was Direct (${t.text})`,
    tray: `Lane: Planned, was Direct: ${t.text}`,
    instructions: `This ticket started as a Direct (single-repo, one sub-plan) run and escalated: ${t.text}.${scope} Re-plan the REST of the work with that in mind, as sub-plans if several repositories or agents are needed. The change so far touches: ${changed.slice(0, 40).join(', ') || 'nothing yet'}.`,
  };
}

/** Is the ticket a Direct run: switched on, one sub-plan, one repository (the plan's files name no second one), no link to another repository. */
export function directEligible(i: { plan: StructuredPlan; ticketText: string; repo: string; enabled: boolean }): boolean {
  if (!i.enabled) return false;
  const subs = effectiveSubPlans(i.plan);
  if (subs.length !== 1) return false;
  const repos = new Set(subs[0]!.items.flatMap((it) => it.files.map((f) => (f.repo ?? '').toLowerCase())).filter((r) => r !== ''));
  if (subs[0]!.repo) repos.add(subs[0]!.repo.toLowerCase());
  if (repos.size > 1) return false;
  return crossRepoLinks(i.ticketText, i.repo).length === 0;
}
