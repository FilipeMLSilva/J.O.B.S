// C5 (the design notes Stage C): the seams for archive search, docs status /
// verify and docs generate. Pure logic over narrow ports, tested with fakes;
// vscodePorts.ts and index.ts are the only files that import `vscode`.

export interface ResearchSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export interface ResearchDegradedGate {
  refusalFor(needs: ('sidecar' | 'mcp')[]): string | undefined;
}

export interface ResearchUi {
  /** Ask for one line of text; undefined when dismissed. */
  askText(title: string, prompt: string): Promise<string | undefined>;
  /**
   * The cost confirmation for a docs generate. `summary` is the cost text
   * (grounded units only). Resolves true only when the user explicitly
   * confirmed; dismissing is false.
   */
  confirmCost(summary: string): Promise<boolean>;
  showMarkdown(markdown: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface BudgetLimitsPort {
  maxModelRequestsPerRun: number;
  maxModelRequestsPerDay: number;
}

/** What `docs/generate` quotes. Counted units only; `price` is always 'unavailable'. */
export interface GenerateCost {
  modelRequests: number;
  inputChars: number;
  outputChars: number | null;
  price: string;
  files: string[];
  filesSkippedForSecrets: number;
  /** The files the model is shown only part of (the rest as an outline); absent from an older sidecar. */
  cut?: SourceCut[];
}

/** A file that did not fit what one model input may carry: how many of its characters were shown. */
export interface SourceCut {
  file: string;
  shownChars: number;
  totalChars: number;
}

export interface GenerateAnswer {
  status: string;
  modelCalls?: number;
  planId?: string;
  cost?: GenerateCost;
  markdown?: string;
  message?: string;
  changedSinceQuote?: boolean;
  budget?: { reason?: string };
}

export interface ArchiveHit {
  source: string;
  ticketId: string | null;
  runId: string | null;
  at: number | null;
  score: number;
  title: string;
  snippet: string;
}

export interface ArchiveAnswer {
  query: string;
  searched: number;
  totalHits: number;
  hits: ArchiveHit[];
  tickets: { ticketId: string; hitCount: number; sources: string[]; lastAt: number | null }[];
  notes: string[];
}

export interface DocsStatusAnswer {
  lastIndexed: string | null;
  fileCount: number;
  chunkCount: number;
  staleCount: number;
}

export interface DocsVerifyAnswer {
  ok: boolean;
  filesChecked: number;
  unindexedFiles: string[];
  staleFiles: string[];
  removedFiles: string[];
  orphanChunks: number;
  missingChunks: string[];
  summary: string;
}
