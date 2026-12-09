// Deterministic fakes for briefing/ports.ts, used by engine.test.ts — same
// style as decide/fakePorts.ts's FakeDecisionSidecar.

import type { BriefingSidecar, BriefingState } from './ports.js';

export type FakeResponder = (method: string, params: unknown) => unknown;

export class FakeBriefingSidecar implements BriefingSidecar {
  readonly calls: { method: string; params: unknown }[] = [];

  constructor(private readonly responder: FakeResponder) {}

  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    this.calls.push({ method, params });
    return this.responder(method, params) as T;
  }
}

/** An in-memory stand-in for `vscode.Memento`'s narrow slice `ports.ts`
 * declares. */
export class FakeBriefingState implements BriefingState {
  private readonly values = new Map<string, unknown>();

  get<T>(key: string): T | undefined {
    return this.values.get(key) as T | undefined;
  }

  async update(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
  }
}
