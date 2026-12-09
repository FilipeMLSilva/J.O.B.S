// Pure orchestration for `J.O.B.S: Export audit` (the design notes D2): pick a
// month, ask the sidecar to build the sanitized export, tell the user where it
// is. The sidecar does the reading and the redaction; nothing here touches
// company data.

import type { AuditClock, AuditExportResult, AuditPrompter, AuditSidecar } from './ports.js';

export const MONTHS_OFFERED = 6;

/** `YYYY-MM` for the current UTC month and the previous `count - 1`, newest first. */
export function recentMonths(now: Date, count: number = MONTHS_OFFERED): string[] {
  const out: string[] = [];
  let year = now.getUTCFullYear();
  let month = now.getUTCMonth() + 1;
  for (let i = 0; i < count; i += 1) {
    out.push(`${year}-${String(month).padStart(2, '0')}`);
    month -= 1;
    if (month === 0) {
      month = 12;
      year -= 1;
    }
  }
  return out;
}

export interface AuditEngineOptions {
  sidecar: AuditSidecar;
  prompter: AuditPrompter;
  clock: AuditClock;
  storagePath: string;
}

export class AuditExportEngine {
  constructor(private readonly options: AuditEngineOptions) {}

  /** Returns the result, or undefined if the user dismissed the picker or the export failed. */
  async exportAudit(month?: string): Promise<AuditExportResult | undefined> {
    const { sidecar, prompter, clock, storagePath } = this.options;
    const chosen = month ?? (await prompter.pickMonth(recentMonths(clock.now())));
    if (chosen === undefined) {
      return undefined;
    }
    try {
      const result = await sidecar.request<AuditExportResult>('audit/export', { storagePath, month: chosen });
      await prompter.showExported(result);
      return result;
    } catch (err) {
      await prompter.showError(`Audit export failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }
}
