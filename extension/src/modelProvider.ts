// The shell-side answer to the sidecar's `model/request` call. Rust never
// touches the network (the design notes, A2), so every model call the
// sidecar wants made is relayed through here instead. The interface is the
// seam: production wires it to `vscode.lm` by model role (models/routing.ts, with
// the editor behind models/register.ts, never imported by a test), and tests use `StubModelProvider` so none of this
// needs a running VS Code host to exercise.

import { resilience } from './resilience/report.js';
import { tunable } from './resilience/tunables.js';

export interface ModelRequestParams {
  prompt: string;
  [key: string]: unknown;
}

export interface ModelResponseResult {
  text: string;
  [key: string]: unknown;
}

export interface ModelProvider {
  requestCompletion(params: ModelRequestParams): Promise<ModelResponseResult>;
}

function isModelRequestParams(params: unknown): params is ModelRequestParams {
  return (
    typeof params === 'object' &&
    params !== null &&
    typeof (params as { prompt?: unknown }).prompt === 'string'
  );
}

export function asModelRequestParams(params: unknown): ModelRequestParams {
  if (!isModelRequestParams(params)) {
    throw new Error("model/request params must be an object with a string 'prompt'");
  }
  return params;
}

/** J13: how many times a blank answer is asked for in all. */
export const EMPTY_OUTPUT_ATTEMPTS = 3;

/** J13: the model sometimes answers with nothing at all (the Copilot CLI exits 0 with its stdout lost at shutdown; a
 * language-model stream can end empty). Ask again, up to `attempts` times, only while the answer is blank. A thrown
 * error is a real failure and is never retried. Nothing downstream ever sees a blank answer: after the last blank
 * one this throws, and callers must not try to extract or repair anything from it (J14). */
export async function retryEmptyOutput(attempt: () => Promise<string>, who: string, attempts = tunable('retry.model.blankAttempts')): Promise<string> {
  for (let i = 0; i < attempts; i++) {
    const text = await attempt();
    if (text.trim() !== '') {
      // A blank answer that was asked for again and then came is a retry that fired: it leaves a report (the design notes, F5).
      if (i > 0) resilience.report({ kind: 'model_transient', outcome: 'recovered', attempts: i + 1, via: 'retry', stage: 'blank-answer' });
      return text;
    }
  }
  resilience.report({ kind: 'model_transient', outcome: 'gave-up', attempts, via: 'retry', stage: 'blank-answer' });
  throw new Error(`${who} returned no assistant output in ${attempts} attempts`);
}

/** A deterministic stand-in for `vscode.lm`, used by every test in this crate. */
export class StubModelProvider implements ModelProvider {
  readonly calls: ModelRequestParams[] = [];

  constructor(
    private readonly responder: (
      params: ModelRequestParams,
    ) => ModelResponseResult | Promise<ModelResponseResult> = (params) => ({
      text: `stub:${params.prompt}`,
    }),
  ) {}

  async requestCompletion(params: ModelRequestParams): Promise<ModelResponseResult> {
    this.calls.push(params);
    return this.responder(params);
  }
}
