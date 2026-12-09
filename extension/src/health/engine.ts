// Pure orchestration for `J.O.B.S: Health report` (the design notes D6): ask the
// sidecar for the report (six fixed sections, sanitized there), tell the user
// where it is. Nothing here reads company data.

import { appendFile } from 'node:fs/promises';
import { describeModelsStatus, type ModelsStatus } from '../models/status.js';
import { startupSection, type StartupRecord } from '../startup.js';
import { workspaceContainsTimeouts, workspaceTimeoutSection } from './exthostTimeout.js';
import type { HealthFinding, HealthPrompter, HealthReportResult, HealthRepoSource, HealthSidecar } from './ports.js';

export interface HealthEngineOptions {
  sidecar: HealthSidecar;
  prompter: HealthPrompter;
  repos: HealthRepoSource;
  storagePath: string;
  /** Probe the model roles and say what each resolved to. Absent: the report has no models section. */
  models?: () => Promise<ModelsStatus>;
  /** The last start's timing marks (startup.ts `lastStartup`). Absent: the report has no start-up section. */
  startup?: () => StartupRecord | undefined;
  /** The text of this window's extension host log. Absent: no check. Unreadable: `undefined`. */
  exthostLog?: () => string | undefined;
}

/** One finding per model role: a missing development model fails (it is never swapped), anything else that fell back or is missing warns. */
export function modelFindings(s: ModelsStatus): HealthFinding[] {
  const lines = describeModelsStatus(s);
  return s.roles.map((r, i) => ({
    id: `models.${r.role}`,
    severity: r.status === 'ok' ? 'ok' : r.status === 'missing' && r.role === 'development' ? 'fail' : r.status === 'not-probed' ? 'warn' : 'warn',
    label: `Model: ${r.role}`,
    detail: lines[i] ?? r.role,
  }));
}

export class HealthEngine {
  constructor(private readonly options: HealthEngineOptions) {}

  /** The result, or undefined if the sidecar failed. */
  async report(): Promise<HealthReportResult | undefined> {
    const { sidecar, prompter, repos, storagePath } = this.options;
    try {
      const result = await sidecar.request<HealthReportResult>('health/report', {
        storagePath,
        repos: repos.repoPaths(),
      });
      let shown = result;
      if (this.options.models) {
        try {
          const findings = modelFindings(await this.options.models());
          const section = `\n## Models by role\n\n${findings.map((f) => `- [${f.severity}] ${f.detail}`).join('\n')}\n`;
          await appendFile(result.path, section, 'utf8').catch(() => undefined);
          const worst = findings.some((f) => f.severity === 'fail') ? 'fail' : findings.some((f) => f.severity === 'warn') ? 'warn' : 'ok';
          shown = {
            ...result,
            markdown: result.markdown + section,
            sections: result.sections + 1,
            findings: [...result.findings, ...findings],
            ...(worst === 'ok' ? {} : { summaryLine: `${result.summaryLine} Models: ${worst === 'fail' ? 'the development model is missing' : 'a model fell back or is missing (see the report)'}.` }),
          };
        } catch (err) {
          console.log(`[jobs-health] models section skipped: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (this.options.startup) {
        try {
          const section = startupSection(this.options.startup());
          await appendFile(result.path, section, 'utf8').catch(() => undefined);
          shown = { ...shown, markdown: shown.markdown + section, sections: shown.sections + 1 };
        } catch (err) {
          console.log(`[jobs-health] start-up section skipped: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (this.options.exthostLog) {
        try {
          const section = workspaceTimeoutSection(workspaceContainsTimeouts(this.options.exthostLog() ?? ''));
          if (section) {
            await appendFile(result.path, section, 'utf8').catch(() => undefined);
            shown = { ...shown, markdown: shown.markdown + section, sections: shown.sections + 1, summaryLine: `${shown.summaryLine} Start-up: another extension's workspaceContains search timed out (see the report).` };
          }
        } catch (err) {
          console.log(`[jobs-health] exthost section skipped: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      await prompter.showReport(shown);
      return shown;
    } catch (err) {
      await prompter.showError(`Health report failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }
}
