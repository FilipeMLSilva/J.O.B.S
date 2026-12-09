// Step 2 — Copilot (the design notes A5 / Kink #20; A5b /
// the design notes Conflict 2). Lists the models available to the
// extension, makes one real request to trigger VS Code's one-time "allow
// this extension to use Copilot models" consent prompt (done here in the
// wizard so it never surprises the user mid-ticket later), and — A5b —
// makes a second real request built from the literal production prompt
// shape, so the wizard proves Copilot works for the actual call the
// pipeline will make, not just for a trivial one.

import type { CopilotPort, ProbePromptPort } from './ports.js';
import type { ProofResult } from './types.js';
import { extractJsonObject } from './jsonExtract.js';
import { normaliseModels } from './modelChoices.js';

export interface CopilotScanResult {
  modelCount: number;
  models: string[];
}

export async function listCopilotModels(port: CopilotPort): Promise<CopilotScanResult> {
  const models = normaliseModels(await port.listModels());
  return { modelCount: models.length, models: models.map((m) => m.name) };
}

const TEST_PROMPT = 'J.O.B.S setup check — reply with "ok".';

/** The consent-triggering proof. A model that never replies (or errors) is
 * reported, not thrown — Verify needs a `ProofResult`, not an exception. */
export async function proveCopilot(port: CopilotPort): Promise<ProofResult> {
  try {
    const started = Date.now();
    const response = await port.testRequest(TEST_PROMPT);
    const latencyMs = response.latencyMs || Date.now() - started;
    return {
      stepId: 'copilot',
      proofId: 'copilot-test-request',
      label: 'Copilot',
      ok: response.text.trim().length > 0,
      detail: response.text.trim().length > 0 ? `reply in ${(latencyMs / 1000).toFixed(1)} s` : 'empty reply',
    };
  } catch (err) {
    return {
      stepId: 'copilot',
      proofId: 'copilot-test-request',
      label: 'Copilot',
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

// --- A5b: the literal production prompt shape --------------------------
//

function promptShapeResult(ok: boolean, detail: string): ProofResult {
  return {
    stepId: 'copilot',
    proofId: 'copilot-prompt-shape',
    label: 'Copilot (production prompt shape)',
    ok,
    detail,
  };
}

/** Distinguishes a transport/consent failure from the model simply
 * answering badly. `vscode.lm` throws distinct messages for "no model
 * available", a declined consent prompt, and a request that timed out or
 * was blocked; this maps the ones this milestone's breakpoint names to a
 * stable, human-readable reason instead of a raw stack — so a real
 * transport failure is never misread as "the model didn't return JSON",
 * the exact confusion the harvest's §13 lesson warns about. */
function classifyTransportError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();
  if (lower.includes('no copilot chat model is available') || lower.includes('no model')) {
    return 'no models available';
  }
  if (lower.includes('consent') || lower.includes('permission')) {
    return 'consent not granted';
  }
  if (lower.includes('timed out') || lower.includes('timeout')) {
    return 'timeout';
  }
  if (lower.includes('block') || lower.includes('refus') || lower.includes('declin')) {
    return `model refused: ${message}`;
  }
  return message;
}

/** The A5b proof: a real request built from the literal production prompt
 * shape, validated the same way the pipeline validates a real response —
 * liberal JSON extraction, then strict field validation. Never throws:
 * every failure path (transport error, empty reply, prose instead of JSON,
 * JSON missing the required field) reports its own reason as a
 * `ProofResult`, matching the milestone's own examples ("model returned
 * prose, not JSON", "consent not granted", "no models available"). */
export async function provePromptShape(port: CopilotPort, prompts: ProbePromptPort): Promise<ProofResult> {
  let prompt: string;
  try {
    prompt = await prompts.getProbePrompt();
  } catch (err) {
    // No hardcoded fallback copy: without the sidecar there is no probe.
    return promptShapeResult(false, `sidecar unavailable — cannot fetch the probe prompt (${err instanceof Error ? err.message : String(err)})`);
  }

  let response: { text: string; latencyMs: number };
  try {
    response = await port.testRequest(prompt);
  } catch (err) {
    return promptShapeResult(false, classifyTransportError(err));
  }

  const text = response.text.trim();
  if (text.length === 0) {
    return promptShapeResult(false, 'empty reply');
  }

  const jsonStr = extractJsonObject(text);
  if (!jsonStr) {
    return promptShapeResult(false, 'model returned prose, not JSON');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    return promptShapeResult(false, 'model returned prose, not JSON');
  }

  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof (parsed as { status?: unknown }).status !== 'string'
  ) {
    return promptShapeResult(false, "response JSON is missing the required 'status' field");
  }

  return promptShapeResult(true, `valid JSON in ${(response.latencyMs / 1000).toFixed(1)} s`);
}
