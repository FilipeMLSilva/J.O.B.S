// The agent checks. A check runs ONE agent in ONE step slot on ONE model over a fixed set of planted fixtures, through the production call path
// (runner/call.ts `runCall`), and scores each answer with code only (no model judges): the contract's own `verify` must pass AND every `expect` of the fixture
// must hold. This file is the shared vocabulary: data and types only, `vscode`-free.

import type { SlotId } from '../contract/types.js';

/**
 * The steps that can be checked in the call slots that have an `ActionContract` (contract/types.ts). The others answer "no checks for this step yet".
 * `review` is checked on its FIRST-MESSAGE call only (the Self-Review call over the planted review input), never a full review session: say so wherever it shows.
 * `validation` is model-only (its instructions are fixed), so there is no agent to check.
 */
export const CHECKABLE_SLOTS = ['planning', 'development', 'tests', 'review'] as const;
export type CheckableSlot = (typeof CHECKABLE_SLOTS)[number];
export const isCheckableSlot = (s: string): s is CheckableSlot => (CHECKABLE_SLOTS as readonly string[]).includes(s);

/** The chat's sentence for a step with no checks. Never a count. */
export const noChecksSentence = (slot: string): string => `No checks for the ${slot} step yet.`;
export const REVIEW_FLOOR_NOTE = 'The Review step is checked on its first-message call only (the planted change and its call graph), not on a full review session yet.';

// ------------------------------------------------------------------------------------------------------------------ expectations

/** A planted finding: the file, and the line it is on (the answer may cite within `within` lines of it; default 2). */
export interface PlantedFinding {
  file: string;
  line?: number;
  within?: number;
}

/**
 * The `expect` of a CALL fixture: ONE shape for every call slot. Each slot reduces its answer to the same `Observed` (below) and this is compared to it.
 * Every key is optional; an absent key is not checked.
 */
export interface CallExpect {
  /** Files the answer must touch: the plan's item files (planning), the edits' paths (development), the findings' files (tests, review). */
  touches?: string[];
  /** Every file the answer touches must be one of these (development: "edits only the files of the plan"). */
  only?: string[];
  /** Findings the answer must cite, by file and line (review, tests). */
  findings?: PlantedFinding[];
  /** The verdict the answer must reach (review, tests). */
  verdict?: 'pass' | 'fix';
  /** Per-criterion verdicts the answer must give (1-based, as the prompt numbers them). */
  criteria?: { n: number; met: boolean }[];
}

/**
 * The `expect` of a SESSION fixture (a slot that runs a tool loop: Review's full session). DEFINED so fixtures can be written against it; no runner runs it in
 * (the Review session fixture is deferred: it needs an in-process tool port over the planted repo).
 */
export interface SessionExpect {
  findings: PlantedFinding[];
  verdict?: 'pass' | 'fix';
  /** Tool names the session must have called. */
  calls?: string[];
}

/** What every call slot's answer is reduced to before it is compared with a `CallExpect`. */
export interface Observed {
  files: string[];
  findings: { file?: string; line?: number }[];
  verdict?: 'pass' | 'fix';
  criteria: { n: number; met: boolean }[];
}

// ------------------------------------------------------------------------------------------------------------------ fixtures

/** Where a fixture came from: a golden ticket (`golden:<file>`) or the Review pair (`review-pair`). */
export type FixtureOrigin = string;

export interface CheckFixture {
  /** Unique inside its slot. */
  id: string;
  slot: CheckableSlot;
  kind: 'call';
  source: FixtureOrigin;
  /** One line: what the fixture plants (shown in a failure). */
  plants: string;
  /** The slot's input, as JSON: planning `PlanningFixtureInput`, development `DevelopmentFixtureInput`, tests `TestsFixtureInput`, review `ReviewFixtureInput` (builders.ts). */
  input: unknown;
  expect: CallExpect;
}

/** A fixture set of ONE slot as loaded: the fixtures and its VERSION (a hash of every fixture's text, so an edit to a fixture is a new version and a stale result is a miss). */
export interface FixtureSet {
  slot: CheckableSlot;
  version: string;
  fixtures: CheckFixture[];
  /** Files that did not parse: named, never silently dropped. */
  errors: string[];
}

// ------------------------------------------------------------------------------------------------------------------ results

/** Why a fixture, or a whole slot's run, did not run. `credit-cap` is a `CreditCapError` (by type); it must never read as a pass. */
export type NotRunReason = 'credit-cap' | 'killed' | 'secret' | 'no-model' | 'error' | 'no-fixtures';

export type FixtureOutcome =
  | { id: string; outcome: 'pass' }
  /** `on`: the contract's parse (`malformed`), the contract's `verify` (`verify`), or the fixture's `expect` (`expect`). */
  | { id: string; outcome: 'fail'; on: 'parse' | 'verify' | 'expect'; reasons: string[] }
  | { id: string; outcome: 'not-run'; reason: NotRunReason; detail?: string };

/** One slot's run of one agent on one model over one fixture-set version. */
export interface SlotRun {
  slot: CheckableSlot;
  /** The agent name, or `baseline` for the J.O.B.S default's own run. */
  agent: string;
  model: string;
  version: string;
  ranAt: number;
  fixtures: FixtureOutcome[];
  passed: number;
  total: number;
  /** Set when any fixture did not run: the run is incomplete and is NOT a pass. */
  notRun?: NotRunReason;
}

/** The comparison of a candidate with the baseline. */
export type Comparison =
  | { kind: 'parity'; passed: number; total: number }
  | { kind: 'better'; passed: number; baseline: number; total: number }
  /** `regressions`: the fixtures the baseline passed and the candidate did not. */
  | { kind: 'worse'; passed: number; baseline: number; total: number; regressions: string[] }
  | { kind: 'not-run'; reason: NotRunReason | 'no-baseline' | 'no-result'; detail?: string };

export type { SlotId };
