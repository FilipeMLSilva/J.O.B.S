// agentsmd/*'s injectable seams (the design notes D4, per-repo AGENTS.md and
// copilot-instructions). Same split as audit/ports.ts: engine.ts depends only
// on these, vscodePorts.ts is the real implementation, fakePorts.ts the doubles.

export interface AgentsmdSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export type AgentsmdAction = 'create' | 'merge' | 'update' | 'unchanged' | 'conflict';

/** One file in `agentsmd/plan`'s answer. */
export interface AgentsmdFilePlan {
  path: string;
  action: AgentsmdAction;
  reason: string;
  stale: boolean;
  lint: string[];
  diff: string[];
}

export interface AgentsmdPlan {
  files: AgentsmdFilePlan[];
  anyChanges: boolean;
  anyConflicts: boolean;
}

export interface AgentsmdApplyResult {
  approved: boolean;
  written: string[];
}

export interface AgentsmdPrompter {
  /** The repo to generate for; undefined when there is none or the user dismissed. */
  pickRepo(): Promise<string | undefined>;
  /** Shows what would change and asks. Never called when nothing would be written. */
  confirm(summary: string): Promise<boolean>;
  showUpToDate(): Promise<void>;
  showResult(written: string[], conflicts: string[]): Promise<void>;
  showError(message: string): Promise<void>;
}
