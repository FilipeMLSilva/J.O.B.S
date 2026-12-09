// Deterministic fakes for ports.ts, used by engine.test.ts. No process,
// editor or vscode API is touched.

import { FakeJiraWire } from '../jira/fakeJira.js';
import type { JiraClient } from '../jira/client.js';
import type { DegradedGate, PoSidecar, PoUi, ResumeChoice } from './ports.js';
import type { OpenSession, PoAnswer, PoComplete, PoProgress, PoQuestion } from './types.js';

export type FakeResponder = (method: string, params: unknown) => unknown;

export class FakePoSidecar implements PoSidecar {
  readonly calls: { method: string; params: unknown }[] = [];

  constructor(private readonly responder: FakeResponder) {}

  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    this.calls.push({ method, params });
    const answer = this.responder(method, params);
    if (answer instanceof Error) throw answer;
    return answer as T;
  }

  methods(): string[] {
    return this.calls.map((c) => c.method);
  }
}

export class FakePoUi implements PoUi {
  readonly messages: { level: 'info' | 'warn' | 'error'; text: string }[] = [];
  readonly asked: PoQuestion[] = [];
  results: PoComplete[] = [];
  pickedCount = 0;

  constructor(
    private readonly script: {
      story?: string | undefined;
      resume?: ResumeChoice | undefined;
      answers?: (PoAnswer | undefined)[];
    } = {},
  ) {}

  async pickStory(): Promise<string | undefined> {
    this.pickedCount += 1;
    return this.script.story;
  }

  async chooseResume(_sessions: OpenSession[]): Promise<ResumeChoice | undefined> {
    return this.script.resume;
  }

  async askQuestion(question: PoQuestion, _progress: PoProgress): Promise<PoAnswer | undefined> {
    this.asked.push(question);
    const answers = this.script.answers ?? [];
    return answers[this.asked.length - 1];
  }

  showResult(result: PoComplete): void {
    this.results.push(result);
  }

  info(text: string): void {
    this.messages.push({ level: 'info', text });
  }
  warn(text: string): void {
    this.messages.push({ level: 'warn', text });
  }
  error(text: string): void {
    this.messages.push({ level: 'error', text });
  }
}

export function degradedWith(refusal: string | undefined): () => DegradedGate {
  return () => ({ refusalFor: () => refusal });
}

// --- P6 ---------------------------------------------------------------------


/** The real Jira client over a recording fake wire: `writes` are the requests that changed something, with their parsed bodies. */
export class FakeWriteJira {
  readonly wire: FakeJiraWire;
  readonly client: JiraClient;

  constructor(refuse?: { status: number; message: string }) {
    this.wire = new FakeJiraWire('ABC-12');
    if (refuse) this.wire.refuse = refuse;
    this.client = this.wire.client();
  }

  get calls(): unknown[] {
    return this.wire.requests;
  }

  get writes(): { method: string; url: string; body: Record<string, any> }[] {
    return this.wire.writes;
  }
}
