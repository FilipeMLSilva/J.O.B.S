// budget/*'s injectable seams (the design notes D5, "Budget view"). Same split
// as docs/ports.ts: engine.ts depends only on these interfaces; the real
// `vscode` implementations are in vscodePorts.ts; fakePorts.ts has doubles.

export interface BudgetSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

/** Limits as set in `jobs.budget.*`. 0 means no limit. */
export interface BudgetLimits {
  maxModelRequestsPerRun: number;
  maxModelRequestsPerDay: number;
}

export interface BudgetSettings {
  read(): BudgetLimits;
}

/** What `budget/status` answers: counted units only. */
export interface BudgetStatusPayload {
  requests: number;
  runs: number;
  inputChars: number;
  outputChars: number;
  breachesToday: number;
  limits: { perRun: number; perDay: number };
  cost: string;
}

export type BudgetLevel = 'ok' | 'near' | 'breached' | 'unavailable';

export interface BudgetSnapshot {
  /** Status bar text. */
  text: string;
  /** Multi-line detail for the tooltip and the `Show budget` command. */
  detail: string[];
  level: BudgetLevel;
}

export interface BudgetView {
  update(snapshot: BudgetSnapshot): void;
  /** Shows the detail lines (the `J.O.B.S: Show budget` command). */
  showDetail(snapshot: BudgetSnapshot): void;
}
