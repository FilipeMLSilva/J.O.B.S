// The wizard's sidecar-backed port. Free of `vscode` so a test can drive it
// with a fake `request`, same "narrow request slice" seam as
// docs/ports.ts's `DocsSidecar`.

import type { HealthAuditPort, HealthAuditResult, ProbePromptPort } from './ports.js';

export interface WizardSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

/** Fetches the Copilot probe prompt from the Rust sidecar
 * (`wizard/probePrompt`, jobs-core/src/wizard_rpc.rs) — the one place that
 * prompt text exists. Rejects when the sidecar is missing or errors; the
 * caller reports that, it never substitutes a local copy. */
export class SidecarProbePromptPort implements ProbePromptPort {
  constructor(private readonly getSidecar: () => WizardSidecar | undefined) {}

  async getProbePrompt(): Promise<string> {
    const sidecar = this.getSidecar();
    if (!sidecar) {
      throw new Error('sidecar has not started');
    }
    const result = await sidecar.request<{ prompt?: unknown }>('wizard/probePrompt', {});
    if (typeof result?.prompt !== 'string' || result.prompt.length === 0) {
      throw new Error("sidecar returned no 'prompt' for wizard/probePrompt");
    }
    return result.prompt;
  }
}

/** The health audit from the Rust sidecar (`health/audit`, jobs-core/src/health_rpc.rs). */
export class SidecarHealthAuditPort implements HealthAuditPort {
  constructor(
    private readonly getSidecar: () => WizardSidecar | undefined,
    private readonly storagePath: string,
    private readonly repoPaths: () => string[] = () => [],
  ) {}

  async audit(): Promise<HealthAuditResult> {
    const sidecar = this.getSidecar();
    if (!sidecar) {
      throw new Error('sidecar has not started');
    }
    return sidecar.request<HealthAuditResult>('health/audit', {
      storagePath: this.storagePath,
      repos: this.repoPaths(),
    });
  }
}
