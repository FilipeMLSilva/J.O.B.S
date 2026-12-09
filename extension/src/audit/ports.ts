// audit/*'s injectable seams (the design notes D2, "Audit export"). Same split
// as docs/ports.ts: engine.ts depends only on these interfaces, the real
// `vscode` implementations live in vscodePorts.ts, fakePorts.ts has doubles.

export interface AuditSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

/** What `audit/export` answers. Paths are where the sanitized files landed. */
export interface AuditExportResult {
  markdown: string;
  json: string;
  prs: number;
  decisions: number;
  modelRequests: number;
  traces: number;
}

export interface AuditPrompter {
  /** Offers `months` (YYYY-MM, newest first); undefined when dismissed. */
  pickMonth(months: string[]): Promise<string | undefined>;
  showExported(result: AuditExportResult): Promise<void>;
  showError(message: string): Promise<void>;
}

export interface AuditClock {
  now(): Date;
}
