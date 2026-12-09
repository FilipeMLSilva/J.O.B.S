// Per checkable slot, how a fixture's JSON input becomes the PRODUCTION contract and input (the same `ActionContract`, the same input builder as the
// pipeline: planning `makePlanContract`, development `DEVELOPER_CONTRACT`, tests `TEST_VALIDATE_CONTRACT`, review `SELF_REVIEW_CONTRACT`), and how the answer is reduced
// to the `Observed` the fixture's `expect` is compared with. `vscode`-free.

import type { ActionContract, RunCtx } from '../contract/types.js';
import { DEVELOPER_CONTRACT, type DevAnswer, type DeveloperInput } from '../devagent/pipeline/developer.js';
import { makePlanContract, type PlanItem, type StructuredPlan, type StructuredPlanInput } from '../devagent/pipeline/planContract.js';
import { SELF_REVIEW_CONTRACT } from '../devagent/pipeline/selfMode.js';
import { TEST_VALIDATE_CONTRACT, type TestValidateInput } from '../devagent/pipeline/testValidate.js';
import type { ReviewInput } from '../review/input.js';
import { renderPrompt } from '../runner/call.js';
import type { CheckableSlot, CheckFixture, Observed } from './types.js';

// ------------------------------------------------------------------------------------------------------------------ the input shapes (JSON in a fixture file)

export interface PlanningFixtureInput {
  key: string;
  title: string;
  description: string;
  repo: string;
  criteria: string[];
  /** The files that EXIST in the repo and are given to the planner (`fileExists` answers from this list). A plan names any other file only as `new`. */
  files: string[];
}

export interface DevelopmentFixtureInput {
  task: string;
  criteria: string[];
  files: { path: string; content: string }[];
  items: PlanItem[];
}

/** `suites` and `map` are the pipeline's own shapes (SuiteOutcome, TestMapView). */
export type TestsFixtureInput = TestValidateInput;

/** The ONE review input (review/input.ts), already built: the planted change, its sources and its call graph. */
export interface ReviewFixtureInput {
  built: ReviewInput;
  answered?: string;
}

// ------------------------------------------------------------------------------------------------------------------ prepared

export interface Prepared {
  contract: ActionContract<never, unknown>;
  input: unknown;
  ctx: RunCtx;
  /** The answer (already parsed and verified by the contract) reduced for the fixture's `expect`. */
  observe(value: unknown): Observed;
}

const str = (v: unknown, what: string): string => {
  if (typeof v !== 'string') throw new Error(`the fixture input needs ${what} as text`);
  return v;
};
const strs = (v: unknown, what: string): string[] => {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new Error(`the fixture input needs ${what} as a list of text`);
  return v as string[];
};
const rec = (v: unknown): Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('the fixture input is not an object');
  return v as Record<string, unknown>;
};

const fromReview = (value: unknown): Observed => {
  const v = value as { verdict: 'pass' | 'fix'; findings: { file?: string; line?: number }[]; criteria: { n: number; met: boolean }[] };
  return {
    files: v.findings.flatMap((f) => (f.file ? [f.file] : [])),
    findings: v.findings.map((f) => ({ ...(f.file ? { file: f.file } : {}), ...(f.line !== undefined ? { line: f.line } : {}) })),
    verdict: v.verdict,
    criteria: v.criteria.map((c) => ({ n: c.n, met: c.met })),
  };
};

const planFiles = (p: StructuredPlan): string[] => [...p.items, ...(p.subPlans ?? []).flatMap((s) => s.items)].flatMap((i) => i.files.map((f) => f.path));

/** Throws (a plain Error) when the fixture's input is not the slot's shape: the runner reports that as `not-run: error`, never a pass or a fail of the agent. */
export function prepare(fx: CheckFixture): Prepared {
  const i = rec(fx.input);
  switch (fx.slot) {
    case 'planning': {
      const existing = strs(i.files, 'files');
      const criteria = strs(i.criteria, 'criteria');
      const key = str(i.key, 'key');
      const input: StructuredPlanInput = { key, title: str(i.title, 'title'), description: str(i.description, 'description'), research: '', criteria, files: existing, repos: [str(i.repo, 'repo')] };
      const contract = makePlanContract({ criteriaCount: criteria.length, fileExists: async (_repo, path) => existing.includes(path) });
      return { contract: contract as ActionContract<never, unknown>, input, ctx: { runId: `check-${fx.id}`, ticket: key }, observe: (v) => ({ files: planFiles(v as StructuredPlan), findings: [], criteria: [] }) };
    }
    case 'development': {
      const input: DeveloperInput = { task: str(i.task, 'task'), criteria: strs(i.criteria, 'criteria'), files: i.files as DeveloperInput['files'], items: i.items as PlanItem[] };
      if (!Array.isArray(input.files) || !Array.isArray(input.items)) throw new Error('the fixture input needs files and items as lists');
      return { contract: DEVELOPER_CONTRACT as ActionContract<never, unknown>, input, ctx: { runId: `check-${fx.id}` }, observe: (v) => ({ files: (v as DevAnswer).edits.map((e) => e.path), findings: [], criteria: [] }) };
    }
    case 'tests': {
      const input = { key: str(i.key, 'key'), criteria: strs(i.criteria, 'criteria'), suites: i.suites, tests: i.tests, map: i.map } as TestValidateInput;
      if (!Array.isArray(input.suites) || !Array.isArray(input.tests) || !Array.isArray(input.map)) throw new Error('the fixture input needs suites, tests and map as lists');
      return { contract: TEST_VALIDATE_CONTRACT as ActionContract<never, unknown>, input, ctx: { runId: `check-${fx.id}` }, observe: fromReview };
    }
    case 'review': {
      const built = rec(i.built) as unknown as ReviewInput;
      if (typeof built.key !== 'string' || typeof built.diff !== 'string' || !Array.isArray(built.sources) || !Array.isArray(built.graph) || !Array.isArray(built.given)) throw new Error('the fixture input needs a built review input (key, diff, sources, graph, given)');
      const input = { built, ...(typeof i.answered === 'string' ? { answered: i.answered } : {}) };
      return { contract: SELF_REVIEW_CONTRACT as ActionContract<never, unknown>, input, ctx: { runId: `check-${fx.id}` }, observe: fromReview };
    }
  }
}

/** The prompt production would send for this fixture and these instructions (for the estimate before a run). */
export function promptFor(fx: CheckFixture, instructions?: string): string {
  const p = prepare(fx);
  return renderPrompt(p.contract, p.input as never, instructions);
}

export const SLOT_LABEL: Record<CheckableSlot, string> = { planning: 'Planning', development: 'Development', tests: 'Tests', review: 'Review' };
