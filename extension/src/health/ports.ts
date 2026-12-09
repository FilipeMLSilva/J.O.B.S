// health/*'s injectable seams (the design notes D6, health report).

export interface HealthSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export interface HealthFinding {
  id: string;
  severity: 'ok' | 'warn' | 'fail';
  label: string;
  detail: string;
}

/** What `health/report` answers. */
export interface HealthReportResult {
  path: string;
  markdown: string;
  status: string;
  summaryLine: string;
  ok: boolean;
  sections: number;
  findings: HealthFinding[];
  curate: string[];
}

export interface HealthPrompter {
  showReport(result: HealthReportResult): Promise<void>;
  showError(message: string): Promise<void>;
}

/** Repos whose generated instructions the report should check. */
export interface HealthRepoSource {
  repoPaths(): string[];
}
