// Test doubles for health/*.

import type { HealthPrompter, HealthReportResult, HealthRepoSource, HealthSidecar } from './ports.js';

export class FakeHealthSidecar implements HealthSidecar {
  calls: Array<{ method: string; params: unknown }> = [];
  failWith: Error | undefined;
  result: HealthReportResult = {
    path: '/s/health/health-2026-09-30.md',
    markdown: '# J.O.B.S health report',
    status: 'healthy',
    summaryLine: 'J.O.B.S is healthy: 8 check(s) ok, 0 warning(s), 0 failure(s).',
    ok: true,
    sections: 6,
    findings: [],
    curate: [],
  };

  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    this.calls.push({ method, params });
    if (this.failWith) {
      throw this.failWith;
    }
    return this.result as T;
  }
}

export class FakeHealthPrompter implements HealthPrompter {
  shown: HealthReportResult[] = [];
  errors: string[] = [];
  async showReport(result: HealthReportResult): Promise<void> {
    this.shown.push(result);
  }
  async showError(message: string): Promise<void> {
    this.errors.push(message);
  }
}

export class FakeHealthRepos implements HealthRepoSource {
  constructor(private readonly paths: string[] = []) {}
  repoPaths(): string[] {
    return this.paths;
  }
}
