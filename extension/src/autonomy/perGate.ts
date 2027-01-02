//

import type { ApprovalAction } from './approvals.js';

export const SKIP_GATES = ['planning', 'validation', 'docs', 'commitPush', 'pr'] as const;
export type SkipGate = (typeof SKIP_GATES)[number];
export const EXTRA_SWITCHES = ['reviews', 'decisions', 'openOnClick'] as const;
export const AUTONOMY_SWITCHES = [...SKIP_GATES, ...EXTRA_SWITCHES] as const;
export type AutonomySwitch = (typeof AUTONOMY_SWITCHES)[number];
export type SkipSettings = Record<AutonomySwitch, boolean>;

export const SKIP_SETTING_PREFIX = 'jobs.autonomous.skip.';
export const skipSettingKey = (gate: AutonomySwitch): string => `${SKIP_SETTING_PREFIX}${gate}`;

/** The label the person reads for each gate (the cockpit chip's toggles, the Activity lines). */
export const SKIP_LABEL: Readonly<Record<AutonomySwitch, string>> = {
  planning: 'Planning',
  validation: 'Validation',
  docs: 'Documentation',
  commitPush: 'Commit & Push',
  pr: 'Opening the PR and marking it ready',
  reviews: 'Reviews of other people\'s pull requests',
  decisions: 'Development decisions',
  openOnClick: 'Opening a chat on a click',
};

export const NONE_SKIPPED: Readonly<SkipSettings> = { planning: false, validation: false, docs: false, commitPush: false, pr: false, reviews: false, decisions: false, openOnClick: false };
export const ALL_SKIPPED: Readonly<SkipSettings> = { planning: true, validation: true, docs: true, commitPush: true, pr: true, reviews: true, decisions: true, openOnClick: true };

/** Reads them all from any `get(key)` (the editor's configuration, a test's map). A value that is not exactly `true` is off. */
export function readSkips(get: (key: string) => unknown): SkipSettings {
  const out = { ...NONE_SKIPPED };
  for (const g of AUTONOMY_SWITCHES) out[g] = get(skipSettingKey(g)) === true;
  return out;
}

/** What the cockpit's "Autonomous: n of 8" chip shows, and what opens its toggles. `on === 0` is off, `on === of` is autonomous mode on. */
export interface AutonomyChip {
  on: number;
  of: number;
  skips: SkipSettings;
}

export function autonomyChip(skips: SkipSettings): AutonomyChip {
  return { on: AUTONOMY_SWITCHES.filter((g) => skips[g]).length, of: AUTONOMY_SWITCHES.length, skips: { ...skips } };
}

/** "Autonomous mode is on" (the AUTONOMOUS flag, the old single switch): EVERY switch on. */
export function allOn(skips: SkipSettings): boolean {
  return AUTONOMY_SWITCHES.every((g) => skips[g]);
}

/** The pipeline question an approval belongs to, or undefined for an action no per-gate setting covers. The gate step 'planning'/'validation' carry their own actions. */
export function gateOfAction(action: ApprovalAction): SkipGate | 'reviews' | undefined {
  switch (action) {
    case 'plan-approve':
      return 'planning';
    case 'validate':
      return 'validation';
    case 'docs-commit':
      return 'docs';
    case 'git-commit':
    case 'push':
      return 'commitPush';
    case 'pr':
      return 'pr';
    case 'review-post':
      return 'reviews';
    default:
      return undefined;
  }
}

/**
 */
export function skipsAction(skips: SkipSettings, action: ApprovalAction): boolean {
  const gate = gateOfAction(action);
  return gate ? skips[gate] : allOn(skips);
}

/** Migration of the old single switch, once: `jobs.autonomous` true becomes the five it meant (the pipeline questions); anything else changes nothing. */
export function migrateMaster(old: unknown, current: SkipSettings): { changed: boolean; next: SkipSettings } {
  if (old === true && !SKIP_GATES.every((g) => current[g])) return { changed: true, next: { ...current, ...Object.fromEntries(SKIP_GATES.map((g) => [g, true])) } as SkipSettings };
  return { changed: false, next: { ...current } };
}

/** The Activity line for a skipped gate ("Planning auto-approved (autonomous)"). */
export function skippedLine(gate: AutonomySwitch): string {
  return `${SKIP_LABEL[gate]} auto-approved (autonomous)`;
}

/** The warning that goes with turning ANY of them on (the same accountable style as the old master switch). */
export const SKIP_WARNING_TITLE = 'Let J.O.B.S skip this question?';
export function skipWarning(gate: AutonomySwitch): string {
  const what: Record<AutonomySwitch, string> = {
    planning: 'approve the plan Opus writes without showing it to you first',
    validation: 'tick the acceptance criteria itself where the E2E tests it ran proved them all, without asking you',
    docs: 'regenerate the docs for the touched files without quoting the cost first',
    commitPush: 'commit and push the ticket branch without asking',
    pr: 'open the pull request without asking',
    reviews: 'post its review of other people\'s pull requests, with its own verdict (approve or request changes), without showing it to you first',
    decisions: 'let the agent decide development questions that are a choice (which repository, whether to start with open questions) instead of asking you',
    openOnClick: 'open the item chat, and start its job, as soon as you click the item',
  };
  return `With this on, J.O.B.S will ${what[gate]}. You are accountable for everything it does under your name. It never merges (only your own click on Merge does), and every guard still holds: the secret scan, protected branches, repository hooks, the budget and context cap, the kill switch, and never force-pushing. The choice of repository, when it is not clear, is always asked. Each skipped question is written to the Activity tab and to the trace, marked autonomous.`;
}

/** What a change in the switches needs: the gates newly turned on, whether the accountable warning must be shown first (it is shown once per "on" period,
 * not per gate), and whether the acknowledgement lapses (every switch is off again). */
export function skipChange(prev: SkipSettings, next: SkipSettings, acked: boolean): { newlyOn: AutonomySwitch[]; needsWarning: boolean; clearAck: boolean } {
  const newlyOn = AUTONOMY_SWITCHES.filter((g) => next[g] && !prev[g]);
  return { newlyOn, needsWarning: newlyOn.length > 0 && !acked, clearAck: !AUTONOMY_SWITCHES.some((g) => next[g]) };
}

/** Switches that are on but not confirmed do nothing: the effective switches are the confirmed ones. */
export function effectiveSkips(setting: SkipSettings, acked: boolean): SkipSettings {
  return acked ? { ...setting } : { ...NONE_SKIPPED };
}
