// Test doubles for audit/*.

import type { AuditClock, AuditExportResult, AuditPrompter, AuditSidecar } from './ports.js';

export class FakeAuditSidecar implements AuditSidecar {
  calls: Array<{ method: string; params: unknown }> = [];
  failWith: Error | undefined;
  result: AuditExportResult = {
    markdown: '/s/audit/audit-2026-09.md',
    json: '/s/audit/audit-2026-09.json',
    prs: 2,
    decisions: 3,
    modelRequests: 5,
    traces: 2,
  };

  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    this.calls.push({ method, params });
    if (this.failWith) {
      throw this.failWith;
    }
    return this.result as T;
  }
}

export class FakeAuditPrompter implements AuditPrompter {
  offered: string[][] = [];
  pick: string | undefined;
  shown: AuditExportResult[] = [];
  errors: string[] = [];

  async pickMonth(months: string[]): Promise<string | undefined> {
    this.offered.push(months);
    return this.pick;
  }
  async showExported(result: AuditExportResult): Promise<void> {
    this.shown.push(result);
  }
  async showError(message: string): Promise<void> {
    this.errors.push(message);
  }
}

export class FakeAuditClock implements AuditClock {
  constructor(private readonly at: Date) {}
  now(): Date {
    return this.at;
  }
}
