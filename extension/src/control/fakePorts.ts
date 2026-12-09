// Deterministic fakes for control/ports.ts, used by engine.test.ts.

import type { ControlNotifier, ControlSidecar, ControlState, ControlView } from './ports.js';

export type FakeResponder = (method: string, params: unknown) => unknown;

export class FakeControlSidecar implements ControlSidecar {
  readonly calls: { method: string; params: unknown }[] = [];

  constructor(private readonly responder: FakeResponder) {}

  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    this.calls.push({ method, params });
    return this.responder(method, params) as T;
  }
}

export class FakeControlView implements ControlView {
  readonly states: ControlState[] = [];

  render(state: ControlState): void {
    this.states.push(state);
  }

  get last(): ControlState | undefined {
    return this.states[this.states.length - 1];
  }
}

export class FakeControlNotifier implements ControlNotifier {
  readonly infos: string[] = [];
  readonly errors: string[] = [];

  info(message: string): void {
    this.infos.push(message);
  }

  error(message: string): void {
    this.errors.push(message);
  }
}
