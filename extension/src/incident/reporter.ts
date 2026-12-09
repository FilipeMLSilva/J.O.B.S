// B7 wiring for the failure paths the extension itself observes (the design notes
// B2/B7): the sidecar crashing, and degraded mode being entered. Each asks a
// live sidecar to write the sanitized report (`incident/report`, jobs-core's
// `incident_rpc.rs`) and then fires the existing toast. Free of `vscode`.
//
// The request carries only a closed `kind` and `stage` plus a number of
// milliseconds — no free text — so nothing company-specific can ride along.
// While the sidecar is down the request queues behind its readiness gate, so
// the report is written as soon as it is back; if it never returns, no
// report is written (there is nothing alive to write it).

import type { DegradedState, ProbeName } from '../degraded/ports.js';
import { appendFileSync } from 'node:fs';

export interface IncidentSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

type IncidentKind = 'sidecar_crash' | 'sidecar_timeout' | 'mcp_unreachable';
type IncidentStage = 'exit' | 'heartbeat' | 'probe';

export class IncidentReporter {
  /** True from an unexpected exit until the sidecar is ready again: the
   * crash has its own report, so the degraded banner it causes must not
   * write a second one for the same event. */
  private crashReported = false;

  constructor(
    private readonly sidecar: IncidentSidecar,
    private readonly storagePath: string,
    private readonly onReportReady: (path: string) => Promise<void>,
    private readonly log: (message: string) => void = () => {},
    /** One line on how busy the machine was when it happened (a starved sidecar is the usual cause of a missed heartbeat). */
    private readonly machine?: () => string,
  ) {}

  noteSidecarCrash(): Promise<void> {
    this.crashReported = true;
    return this.send('sidecar_crash', 'exit');
  }

  noteSidecarReady(): void {
    this.crashReported = false;
  }

  /** Feed from DegradedMonitor.onChange: reports each dependency that has
   * just become down (not ones that were already down). */
  onDegradedChange(next: DegradedState, previous: DegradedState): Promise<void[]> {
    const newlyDown: ProbeName[] = next.down.filter((name) => !previous.down.includes(name));
    return Promise.all(
      newlyDown.map((name) => {
        if (name === 'mcp') return this.send('mcp_unreachable', 'probe');
        // The sidecar went quiet because it exited: already reported.
        if (this.crashReported) return Promise.resolve();
        return this.send('sidecar_timeout', 'heartbeat', next.sidecarDownMs);
      }),
    );
  }

  private async send(kind: IncidentKind, stage: IncidentStage, downMs?: number): Promise<void> {
    try {
      const params: Record<string, unknown> = { storagePath: this.storagePath, kind, stage };
      if (downMs !== undefined && downMs > 0) params.downMs = Math.round(downMs);
      const result = await this.sidecar.request<{ incidentReport: string | null }>('incident/report', params);
      if (result.incidentReport && this.machine && kind !== 'mcp_unreachable') {
        try {
          appendFileSync(result.incidentReport, `\n## Machine at the time (J.O.B.S)\n\n- ${this.machine()}\n`);
        } catch {
          // the report stands without it
        }
      }
      if (result.incidentReport) await this.onReportReady(result.incidentReport);
    } catch (err) {
      this.log(`incident report (${kind}) failed — ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
