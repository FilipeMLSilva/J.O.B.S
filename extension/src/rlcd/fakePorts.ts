import type { RlcdSettings, RlcdSidecar, RlcdUi } from './ports.js';

export class FakeRlcdSidecar implements RlcdSidecar {
  calls: Array<{ method: string; params: unknown }> = [];
  constructor(private readonly answers: Record<string, unknown>) {}
  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    this.calls.push({ method, params });
    const a = this.answers[method];
    if (a instanceof Error) throw a;
    if (a === undefined) throw new Error(`no fake answer for ${method}`);
    return a as T;
  }
}

export class FakeRlcdUi implements RlcdUi {
  shown: Array<{ title: string; markdown: string }> = [];
  messages: string[] = [];
  actions: Array<{ label: string; run: () => void }> = [];
  refreshed = 0;
  async showMarkdown(title: string, markdown: string): Promise<void> {
    this.shown.push({ title, markdown });
  }
  info(message: string, action?: { label: string; run: () => void }): void {
    this.messages.push(message);
    if (action) this.actions.push(action);
  }
  async refreshDecisions(): Promise<void> {
    this.refreshed += 1;
  }
}

export class FakeRlcdSettings implements RlcdSettings {
  constructor(private readonly on = false) {}
  enabled(): boolean {
    return this.on;
  }
}
