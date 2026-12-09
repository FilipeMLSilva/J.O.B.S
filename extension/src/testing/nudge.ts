// The pressure without the nagging.
// Every validation a person does by hand in a repo with no agentic E2E is counted (ticket, minutes). The count shows on the Validation card and in the
// testing scan. After `THRESHOLD` of them J.O.B.S offers ONCE to draft a story that adds an agentic E2E setup: "Not now" snoozes it 30 days, "Never
// for this repo" silences it, a drafted story ends it. Pure.

export interface NudgeState {
  hand: { key: string; at: number; minutes: number }[];
  /** Hand validations counted toward the next offer start after this (an answered offer resets the count). */
  since?: number;
  snoozedUntil?: number;
  never?: boolean;
  drafted?: number;
}

export const THRESHOLD = 5;
export const SNOOZE_MS = 30 * 24 * 3_600_000;
const WEEK_MS = 7 * 24 * 3_600_000;
const KEEP = 200;

/** One more validation by hand (the same ticket on the same day counts once). */
export function recordHand(s: NudgeState | undefined, key: string, at: number, minutes: number): NudgeState {
  const base = s ?? { hand: [] };
  const day = (t: number): string => new Date(t).toISOString().slice(0, 10);
  if (base.hand.some((h) => h.key === key && day(h.at) === day(at))) return base;
  return { ...base, hand: [...base.hand, { key, at, minutes: Math.max(0, Math.round(minutes)) }].slice(-KEEP) };
}

/** The last seven days, in numbers. */
export function weekly(s: NudgeState | undefined, now: number): { count: number; minutes: number } {
  const recent = (s?.hand ?? []).filter((h) => now - h.at < WEEK_MS);
  return { count: recent.length, minutes: recent.reduce((n, h) => n + h.minutes, 0) };
}

/** The validations by hand that count toward the next offer (all of them until an offer was answered). */
export const counted = (s: NudgeState): NudgeState['hand'] => (s.since === undefined ? s.hand : s.hand.filter((h) => h.at > s.since!));

/** Is it time for the one offer? */
export function shouldOffer(s: NudgeState | undefined, now: number, threshold = THRESHOLD): boolean {
  if (!s || s.never || s.drafted || (s.snoozedUntil !== undefined && now < s.snoozedUntil)) return false;
  return counted(s).length >= threshold;
}

export type NudgeAnswer = 'draft' | 'not-now' | 'never';

/** The answer to the offer (no answer at all is "Not now"). */
export function answerOffer(s: NudgeState, a: NudgeAnswer, now: number): NudgeState {
  if (a === 'never') return { ...s, never: true };
  if (a === 'draft') return { ...s, drafted: now };
  return { ...s, since: now, snoozedUntil: now + SNOOZE_MS };
}

/** The line under the Validation card's criteria: what hand validation has cost here this week. */
export function costLine(repo: string, s: NudgeState | undefined, now: number): string | undefined {
  const w = weekly(s, now);
  return w.count ? `${repo}: ${w.count} validation${w.count === 1 ? '' : 's'} by hand in the last 7 days${w.minutes ? `, about ${w.minutes} min` : ''}.` : undefined;
}

/** The story J.O.B.S offers to draft: the stack, what is there, what is missing, the recipe it found. */
export function storyPrompt(repo: string, facts: { stack?: string; layers?: string[]; tools?: string[]; gaps?: string[]; plan?: string[]; recipe?: string[]; count: number; minutes: number }): string {
  return [
    `Draft a Jira story to add an agentic end-to-end test setup to the ${repo} repository, so J.O.B.S can validate acceptance criteria on its own instead of a person checking them by hand.`,
    '',
    facts.count ? `Why: in ${repo}, ${facts.count} validations were done by hand${facts.minutes ? ` (about ${facts.minutes} minutes)` : ''} because no automated end-to-end suite J.O.B.S can run proves the criteria.` : `Why: J.O.B.S could not plan an automated validation environment for ${repo}, so its acceptance criteria are validated by hand.`,
    facts.stack ? `What the repo is: ${facts.stack}.` : '',
    facts.layers?.length ? `Test layers it already has: ${facts.layers.join(', ')}.` : 'It has no test layer J.O.B.S could find.',
    facts.tools?.length ? `Tools on this machine: ${facts.tools.join(', ')}.` : '',
    facts.gaps?.length ? `What is missing: ${facts.gaps.join('; ')}.` : '',
    facts.plan?.length ? `The environment J.O.B.S planned, and what it lacks:\n${facts.plan.join('\n')}` : '',
    facts.recipe?.length ? `How its tests run today:\n${facts.recipe.join('\n')}` : '',
    '',
    'The acceptance criteria should cover: an E2E suite (mocked or against a test environment) that runs with one command, unattended; it runs in CI; it leaves screenshots or a report as proof; it is saved in J.O.B.S Setup (jobs.checks.repos) and passes a J.O.B.S testing dry run.',
    'Show me the story first, then create it with jobsAdhocCreateTicket once I approve.',
  ].filter(Boolean).join('\n');
}
