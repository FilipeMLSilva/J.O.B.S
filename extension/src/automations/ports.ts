// E7: the engine's seams. engine.ts depends only on these; fileStore.ts and
// panel.ts hold the real implementations, fakePorts.ts the test doubles.
// Free of `vscode`.

import type { ActionDef } from './actions.js';
import type { Recipe, RecipesFile } from './model.js';

export type RunReason = 'schedule' | 'catch-up' | 'event' | 'manual';
export type RunStatus = 'ok' | 'refused' | 'declined' | 'failed';

export interface RunRecord {
  runId: string;
  recipeId: string;
  behaviour: string;
  reason: RunReason;
  at: number;
  status: RunStatus;
  /** A short plain-text reason for anything but `ok`. Never a raw payload. */
  detail?: string;
  /** Where the output went (a file path, or the output kind). */
  output?: string;
}

export interface RecipeState {
  /** The schedule has been accounted for up to this instant (epoch ms). */
  handledUpTo: number;
  /** Event keys already run for (PR numbers, ticket keys), newest last, bounded. */
  seenEvents: string[];
  /** The trigger the schedule was last accounted for under; an edit resets the baseline. */
  sig?: string;
}

export type StateFile = Record<string, RecipeState>;

export interface LoadedRecipes {
  file: RecipesFile;
  problems: string[];
  /** True when the file could not be parsed; the engine keeps its last good copy and says so. */
  unreadable: boolean;
}

export interface AutomationStore {
  loadRecipes(): Promise<LoadedRecipes>;
  saveRecipes(file: RecipesFile): Promise<void>;
  loadState(): Promise<StateFile>;
  saveState(state: StateFile): Promise<void>;
  /**
   * Takes one start (a due time, one pull request) for this window. True for exactly one caller, whatever the number of
   * windows on this storage folder; false when another one already took it.
   */
  claim(key: string): Promise<boolean>;
  appendRun(record: RunRecord): Promise<void>;
  recentRuns(limit: number): Promise<RunRecord[]>;
  /** One structured trace line per step of a run. */
  appendTrace(line: { runId: string; step: string; detail?: string; at: number }): Promise<void>;
}

export interface ApprovalRequest {
  recipeId: string;
  recipeName: string;
  behaviour: string;
  label: string;
  reason: RunReason;
  params: Record<string, string>;
}

/** The A7 approval popup. Resolves true only on an explicit approve. */
export interface ApprovalPort {
  request(req: ApprovalRequest): Promise<boolean>;
}

export interface ActionResult {
  /** Plain text for the output. */
  text: string;
  /** True when the behaviour itself reported it did not do the work (refused, nothing fetched). */
  failed?: boolean;
  /** Set when the behaviour was refused by its own gate (wrong mode, nothing to run it on). Not a failure: no incident report. */
  refused?: string;
}

export interface ExecutorPort {
  run(action: ActionDef, params: Record<string, string>): Promise<ActionResult>;
}

/** Each returns the refusal text, or undefined when the run may go ahead. */
export interface GuardPort {
  killSwitch(): Promise<string | undefined>;
  degraded(): string | undefined;
  budget(action: ActionDef): Promise<string | undefined>;
}

export interface OutputPort {
  /** Delivers the result and returns where it went. Throws on failure. */
  deliver(recipe: Recipe, result: ActionResult, runId: string): Promise<string>;
}

export interface NoticePort {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface IncidentPort {
  /** Writes the sanitized breakage report; returns its path when one was written. */
  report(input: { recipeId: string; stage: IncidentStage; kind: IncidentKind }): Promise<string | undefined>;
}

export type IncidentStage = 'trigger' | 'guard' | 'approval' | 'action' | 'output';
export type IncidentKind = 'action_failed' | 'output_failed' | 'approval_error' | 'guard_error' | 'recipe_unreadable';

export interface TimerPort {
  /** Calls `fn` every `ms`; returns a disposer. */
  every(ms: number, fn: () => void): () => void;
}

export interface AutomationPorts {
  now: () => number;
  store: AutomationStore;
  approval: ApprovalPort;
  executor: ExecutorPort;
  guard: GuardPort;
  output: OutputPort;
  notice: NoticePort;
  incident: IncidentPort;
  timer: TimerPort;
  newRunId: () => string;
}
