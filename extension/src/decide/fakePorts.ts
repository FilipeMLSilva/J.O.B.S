// Deterministic fakes for decide/ports.ts, used by engine.test.ts. Same
// style as record/fakePorts.ts's FakeSidecar-shaped fakes — no real
// process, timer, or vscode API touched.

import type { DecisionSidecar, Notifier } from './ports.js';

export type FakeResponder = (method: string, params: unknown) => unknown;

export class FakeDecisionSidecar implements DecisionSidecar {
  readonly calls: { method: string; params: unknown }[] = [];

  constructor(private readonly responder: FakeResponder) {}

  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    this.calls.push({ method, params });
    return this.responder(method, params) as T;
  }
}

export class FakeNotifier implements Notifier {
  readonly calls: number[] = [];

  constructor(private readonly clicked = false) {}

  async notifyWaiting(pendingCount: number): Promise<boolean> {
    this.calls.push(pendingCount);
    return this.clicked;
  }
}
