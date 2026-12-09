// rlcd/*'s injectable seams (the design notes C9, local decision model view).
// engine.ts depends only on these; vscodePorts.ts has the real `vscode`
// versions and fakePorts.ts the doubles.

export interface RlcdSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export interface RlcdUi {
  /** Show a markdown document (a read-only view). */
  showMarkdown(title: string, markdown: string): Promise<void>;
  info(message: string, action?: { label: string; run: () => void }): void;
  /** Re-read the pending decisions so a re-raised popup shows up. */
  refreshDecisions(): Promise<void>;
}

export interface RlcdSettings {
  /** `jobs.localDecisions.enabled`; false unless the person turned it on. */
  enabled(): boolean;
}

export interface ReliabilityBin {
  lo: number;
  hi: number;
  n: number;
  mean_stated: number;
  accuracy: number;
}

export interface KindStatus {
  kind: string;
  labelled: number;
  state: 'not_enough_data' | 'always_ask' | 'calibrated';
  reliability: ReliabilityBin[];
  /** Brier score on the held-out rows, computed by the sidecar (null below the minimum). */
  brier?: number | null;
  /** Raw decision kinds that feed this kind (older sidecars omit it). */
  accepts?: string[];
  // not_enough_data
  train?: number;
  calibration?: number;
  evaluated?: number;
  needed?: number;
  // always_ask / calibrated
  accuracy?: number;
  // calibrated
  threshold?: number;
  wilson_lower?: number;
  covered?: number;
}

/** The newest automatic decision that has not been undone (`rlcd/status`'s `lastAutomatic`). */
export interface LastAutomatic {
  ledgerRowId: string;
  ticketId: string;
  at: number;
}

/** `decision/undoLast`'s result. */
export interface UndoResult {
  undone: boolean;
  reRaised?: boolean;
  ledgerRowId?: string;
  ticketId?: string;
  message: string;
}

export interface RlcdStatus {
  enabled: boolean;
  target: number;
  minEvaluated: number;
  allowList: string[];
  /** Kinds that never auto-decide, with the plain reason (older sidecars omit it). */
  askOnly?: { kind: string; why: string }[];
  /** Why PO interpretation kinds stay ask-only. */
  poAskOnly?: string;
  ledgerRows: number;
  kinds: KindStatus[];
  lastAutomatic?: LastAutomatic | null;
}
