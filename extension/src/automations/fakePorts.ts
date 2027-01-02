// E7 test doubles: a fake clock, an in-memory store and recording ports.
// Used by the tests only.

import type { ActionDef } from './actions.js';
import { emptyFile, parseRecipesFile, type Recipe, type RecipesFile } from './model.js';
import type {
  AutomationPorts,
  AutomationStore,
  IncidentKind,
  IncidentStage,
  LoadedRecipes,
  RunRecord,
  StateFile,
  ActionResult,
  ApprovalRequest,
} from './ports.js';

export class FakeStore implements AutomationStore {
  file: RecipesFile;
  rawText: string | undefined;
  state: StateFile = {};
  runs: RunRecord[] = [];
  traces: { runId: string; step: string; detail?: string; at: number }[] = [];

  constructor(recipes: Recipe[] = []) {
    this.file = { ...emptyFile(), recipes };
  }

  async loadRecipes(): Promise<LoadedRecipes> {
    if (this.rawText !== undefined) return parseRecipesFile(this.rawText);
    return { file: JSON.parse(JSON.stringify(this.file)) as RecipesFile, problems: [], unreadable: false };
  }
  async saveRecipes(file: RecipesFile): Promise<void> {
    this.file = JSON.parse(JSON.stringify(file)) as RecipesFile;
    this.rawText = undefined;
  }
  async loadState(): Promise<StateFile> {
    return JSON.parse(JSON.stringify(this.state)) as StateFile;
  }
  async saveState(state: StateFile): Promise<void> {
    this.state = JSON.parse(JSON.stringify(state)) as StateFile;
  }
  claimed = new Set<string>();
  async claim(key: string): Promise<boolean> {
    if (this.claimed.has(key)) return false;
    this.claimed.add(key);
    return true;
  }
  async appendRun(record: RunRecord): Promise<void> {
    this.runs.push(record);
  }
  async recentRuns(limit: number): Promise<RunRecord[]> {
    return this.runs.slice(-limit);
  }
  async appendTrace(line: { runId: string; step: string; detail?: string; at: number }): Promise<void> {
    this.traces.push(line);
  }
}

export interface Harness {
  ports: AutomationPorts;
  store: FakeStore;
  clock: { ms: number };
  executed: { action: string; params: Record<string, string> }[];
  approvals: ApprovalRequest[];
  notices: { level: string; message: string }[];
  incidents: { recipeId: string; stage: IncidentStage; kind: IncidentKind }[];
  delivered: string[];
  /** Control knobs. */
  approve: { answer: boolean | 'throw' };
  kill: { stopped: boolean | 'throw' };
  degradedText: { value: string | undefined };
  budgetText: { value: string | undefined };
  exec: { mode: 'ok' | 'throw' | 'fail' };
  output: { fail: boolean };
  timer: { fn?: () => void; disposed: boolean };
}

export function makeHarness(recipes: Recipe[], startMs: number): Harness {
  const store = new FakeStore(recipes);
  const clock = { ms: startMs };
  const h: Harness = {
    store,
    clock,
    executed: [],
    approvals: [],
    notices: [],
    incidents: [],
    delivered: [],
    approve: { answer: true },
    kill: { stopped: false },
    degradedText: { value: undefined },
    budgetText: { value: undefined },
    exec: { mode: 'ok' },
    output: { fail: false },
    timer: { disposed: false },
    ports: undefined as unknown as AutomationPorts,
  };
  let n = 0;
  h.ports = {
    now: () => clock.ms,
    store,
    approval: {
      async request(req) {
        h.approvals.push(req);
        if (h.approve.answer === 'throw') throw new Error('popup unavailable');
        return h.approve.answer;
      },
    },
    executor: {
      async run(action: ActionDef, params): Promise<ActionResult> {
        h.executed.push({ action: action.id, params });
        if (h.exec.mode === 'throw') throw new Error('boom');
        if (h.exec.mode === 'fail') return { text: 'it did not work', failed: true };
        return { text: `ran ${action.id}` };
      },
    },
    guard: {
      async killSwitch() {
        if (h.kill.stopped === 'throw') throw new Error('sidecar silent');
        return h.kill.stopped ? 'J.O.B.S is stopped (kill switch).' : undefined;
      },
      degraded: () => h.degradedText.value,
      async budget() {
        return h.budgetText.value;
      },
    },
    output: {
      async deliver(recipe, _result, runId) {
        if (h.output.fail) throw new Error('disk full');
        h.delivered.push(`${recipe.id}:${runId}`);
        return `${recipe.output.type}:${runId}`;
      },
    },
    notice: {
      info: (message) => h.notices.push({ level: 'info', message }),
      warn: (message) => h.notices.push({ level: 'warn', message }),
      error: (message) => h.notices.push({ level: 'error', message }),
    },
    incident: {
      async report(input) {
        h.incidents.push(input);
        return `incident-${h.incidents.length}.report.md`;
      },
    },
    timer: {
      every(_ms, fn) {
        h.timer.fn = fn;
        return () => {
          h.timer.disposed = true;
        };
      },
    },
    newRunId: () => `run-${++n}`,
  };
  return h;
}
