// D6 hookup (the design notes Stage D): the health audit feeds the wizard's
// Verify step. The audit itself is the sidecar's (`health/audit`, built on
// jobs-health); this file is only the proof shape. A failed check fails the
// proof; a warning does not (it is shown in the detail), so Verify does not
// block a fresh install that simply has no history yet.

import type { HealthAuditPort } from './ports.js';
import type { ProofResult } from './types.js';

export async function proveHealth(port: HealthAuditPort): Promise<ProofResult> {
  try {
    const audit = await port.audit();
    const failing = audit.findings.filter((f) => f.severity === 'fail').map((f) => f.label);
    const warning = audit.findings.filter((f) => f.severity === 'warn').map((f) => f.label);
    const notes = [
      failing.length > 0 ? `failing: ${failing.join(', ')}` : '',
      warning.length > 0 ? `warnings: ${warning.join(', ')}` : '',
    ].filter((s) => s.length > 0);
    return {
      stepId: 'verify',
      proofId: 'health-audit',
      label: 'Health',
      ok: audit.ok,
      detail: notes.length > 0 ? `${audit.summaryLine} (${notes.join('; ')})` : audit.summaryLine,
    };
  } catch (err) {
    return {
      stepId: 'verify',
      proofId: 'health-audit',
      label: 'Health',
      ok: false,
      detail: `couldn't confirm — ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
