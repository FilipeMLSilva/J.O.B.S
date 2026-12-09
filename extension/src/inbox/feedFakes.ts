// Deterministic fakes for the live inbox feed, used by *.test.ts.

import type { BoardPort, BoardTicket, FeedSettings, FeedState, FeedStorePort, FocusPort, IssueDetail } from './feedTypes.js';
import type { Conditional, GhApiPort, GhResponse } from './ghApi.js';

export type Handler = (cond: Conditional) => GhResponse | Error;

/** A scripted `gh api`: one handler per exact path, a call log, and ETag / Last-Modified helpers. */
export class FakeGhApi implements GhApiPort {
  readonly calls: { path: string; cond: Conditional }[] = [];
  private readonly routes = new Map<string, Handler>();

  on(path: string, handler: Handler): this {
    this.routes.set(path, handler);
    return this;
  }

  /** A resource with an ETag: answers 304 to a matching `If-None-Match`, else 200 with the body. */
  etagged(path: string, body: () => unknown, etag: () => string, headers: Record<string, string> = {}): this {
    return this.on(path, (cond) => {
      const tag = etag();
      if (cond.etag === tag) return { status: 304, headers: { etag: tag, ...headers }, body: undefined };
      return { status: 200, headers: { etag: tag, ...headers }, body: body() };
    });
  }

  async get(path: string, cond: Conditional = {}): Promise<GhResponse> {
    this.calls.push({ path, cond });
    const handler = this.routes.get(path);
    if (!handler) throw new Error(`FakeGhApi: not scripted: ${path}`);
    const out = handler(cond);
    if (out instanceof Error) throw out;
    return out;
  }

  paths(): string[] {
    return this.calls.map((c) => c.path);
  }

  count(prefix: string): number {
    return this.calls.filter((c) => c.path.startsWith(prefix)).length;
  }
}

export class MemoryFeedStore implements FeedStorePort {
  saved: FeedState | undefined;
  saves = 0;
  constructor(private initial?: FeedState) {}
  async load(): Promise<FeedState | undefined> {
    const from = this.saved ?? this.initial;
    return from ? (JSON.parse(JSON.stringify(from)) as FeedState) : undefined;
  }
  async save(state: FeedState): Promise<void> {
    this.saves += 1;
    this.saved = JSON.parse(JSON.stringify(state)) as FeedState;
  }
}

export class FakeFocus implements FocusPort {
  constructor(public isFocused = true) {}
  focused(): boolean {
    return this.isFocused;
  }
}

export const SETTINGS: FeedSettings = { focusedMinutes: 10, unfocusedMinutes: 30, sound: true, projectKey: 'ABC' };

export class FakeBoard implements BoardPort {
  loads = 0;
  constructor(
    public connected: boolean,
    public result: { tickets: BoardTicket[]; me?: string; warning?: string } | Error = { tickets: [] },
  ) {}
  ready(): boolean {
    return this.connected;
  }
  async load(): Promise<{ tickets: BoardTicket[]; me?: string; warning?: string }> {
    this.loads += 1;
    if (this.result instanceof Error) throw this.result;
    return this.result;
  }
  async issue(key: string): Promise<IssueDetail> {
    return { key, summary: 's', status: 'To Do', assignee: null, description: '' };
  }
}
