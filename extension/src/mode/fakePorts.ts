// Fakes for ModeEngine's tests — same purpose as decide/fakePorts.ts and
// wizard/fakePorts.ts: in-memory stand-ins so engine.test.ts never touches
// `vscode` or a real sidecar process.

import type { ExecMode } from '../wizard/types.js';
import type { ModeSidecar, ModeStore } from './ports.js';

export class FakeModeStore implements ModeStore {
  private value: ExecMode | undefined;

  get(): ExecMode | undefined {
    return this.value;
  }

  set(mode: ExecMode): void {
    this.value = mode;
  }
}

/** Scripted responses to `request`, keyed by method — a test sets exactly
 * what jobs-core's `mode_rpc.rs` would answer for the scenario it's
 * exercising (an `ok: true` switch, a `task_running`/`decision_pending`
 * refusal, a `checkTool` result), so `ModeEngine`'s own logic is what's
 * under test, not a real RPC round trip. */
export class FakeModeSidecar implements ModeSidecar {
  private readonly responses = new Map<string, unknown>();
  readonly calls: Array<{ method: string; params: unknown }> = [];

  respond(method: string, response: unknown): void {
    this.responses.set(method, response);
  }

  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    this.calls.push({ method, params });
    if (!this.responses.has(method)) {
      throw new Error(`FakeModeSidecar: no scripted response for '${method}'`);
    }
    return this.responses.get(method) as T;
  }
}
