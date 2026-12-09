import type { PickItem, PlanSidecar, PlanUi } from './ports.js';

export class FakePlanSidecar implements PlanSidecar {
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

export class FakePlanUi implements PlanUi {
  picked: Array<{ title: string; items: PickItem[] }> = [];
  shown: Array<{ title: string; markdown: string }> = [];
  messages: string[] = [];
  constructor(private readonly choice: string | undefined = undefined) {}
  async pick(title: string, items: PickItem[]): Promise<string | undefined> {
    this.picked.push({ title, items });
    return this.choice;
  }
  async showMarkdown(title: string, markdown: string): Promise<void> {
    this.shown.push({ title, markdown });
  }
  info(message: string): void {
    this.messages.push(message);
  }
}
