// A scripted in-memory `ConfluencePort` for tests of the parts that USE Confluence (research, PO mode). It records every call and answers
// from simple tables; a test that needs the wire (marker, storage format, request shapes) uses the real `ConfluenceClient` over a fake
// transport instead (client.test.ts). Mirrors jira/fakeJira.ts.

import { ConfluenceNotFoundError, ConfluenceValidationError, ConfluenceWriteRefused } from './errors.js';
import { assertRunId } from '../provenance/index.js';
import type { ConfluenceAttachment, ConfluenceComment, ConfluenceFormat, ConfluencePageContent, ConfluencePageRef, ConfluencePort, ConfluenceSearchHit, ConfluenceSearchQuery, ConfluenceSpace, ConfluenceUser, ConfluenceWrite } from './types.js';

export interface FakeCall {
  op: string;
  args: Record<string, unknown>;
}

export interface FakePage {
  id: string;
  title: string;
  spaceKey: string;
  version?: number;
  /** Markdown body. */
  body: string;
  parentId?: string;
  comments?: ConfluenceComment[];
  attachments?: ConfluenceAttachment[];
}

export interface FakeConfluenceSetup {
  url?: string;
  me?: ConfluenceUser;
  spaces?: ConfluenceSpace[];
  pages?: FakePage[];
  allowWrite?: boolean;
  /** Make an op throw. */
  fail?: Partial<Record<string, Error>>;
}

export class FakeConfluence implements ConfluencePort {
  readonly calls: FakeCall[] = [];
  private readonly pages = new Map<string, FakePage>();
  private nextId = 9000;

  constructor(private readonly setup: FakeConfluenceSetup = {}) {
    for (const p of setup.pages ?? []) this.pages.set(p.id, { version: 1, ...p });
  }

  private note(op: string, args: Record<string, unknown> = {}): void {
    this.calls.push({ op, args });
    const err = this.setup.fail?.[op];
    if (err) throw err;
  }

  of(op: string): FakeCall[] {
    return this.calls.filter((c) => c.op === op);
  }

  writes(): FakeCall[] {
    return this.calls.filter((c) => ['create', 'update', 'comment'].includes(c.op));
  }

  private ref(p: FakePage, extra: Partial<ConfluencePageRef> = {}): ConfluencePageRef {
    return { id: p.id, title: p.title, type: 'page', spaceKey: p.spaceKey, version: p.version ?? 1, url: `${this.baseUrl()}/pages/viewpage.action?pageId=${p.id}`, ...extra };
  }

  private get(ref: string): FakePage {
    const id = /(\d+)\s*$/.exec(ref)?.[1] ?? ref;
    const p = this.pages.get(id);
    if (!p) throw new ConfluenceNotFoundError({ errorMessages: [`no page ${ref}`] }, 'GET /content');
    return p;
  }

  private guard(write: ConfluenceWrite): void {
    if (!this.setup.allowWrite) throw new ConfluenceWriteRefused();
    assertRunId(write.runId);
  }

  baseUrl(): string {
    return this.setup.url ?? 'https://confluence.example.test';
  }
  flavor(): 'cloud' | 'datacenter' {
    return 'datacenter';
  }
  async ping(): Promise<void> {
    this.note('ping');
  }
  async currentUser(): Promise<ConfluenceUser> {
    this.note('currentUser');
    return this.setup.me ?? { name: 'fake.user', displayName: 'Fake User' };
  }
  async spaces(limit = 200): Promise<ConfluenceSpace[]> {
    this.note('spaces', { limit });
    return (this.setup.spaces ?? [{ key: 'ABC', name: 'Alpha', type: 'global' }]).slice(0, limit);
  }
  async search(q: ConfluenceSearchQuery): Promise<ConfluenceSearchHit[]> {
    this.note('search', { ...q });
    const words = q.query.toLowerCase().split(/\s+/).filter(Boolean);
    return [...this.pages.values()]
      .filter((p) => (!q.space || p.spaceKey === q.space) && words.every((w) => `${p.title} ${p.body}`.toLowerCase().includes(w)))
      .slice(0, q.limit ?? 25)
      .map((p) => ({ id: p.id, title: p.title, type: 'page', spaceKey: p.spaceKey, url: this.ref(p).url, excerpt: p.body.slice(0, 80) }));
  }
  async view(ref: string, format: ConfluenceFormat = 'markdown'): Promise<ConfluencePageContent> {
    this.note('view', { ref, format });
    const p = this.get(ref);
    return { ...this.ref(p), format, body: p.body, ancestors: [] };
  }
  async children(ref: string, depth = 1): Promise<ConfluencePageRef[]> {
    this.note('children', { ref, depth });
    const out: ConfluencePageRef[] = [];
    const walk = (parent: string, level: number): void => {
      for (const p of this.pages.values()) {
        if (p.parentId !== parent) continue;
        out.push(this.ref(p, { parentId: parent, depth: level }));
        if (level < depth) walk(p.id, level + 1);
      }
    };
    walk(this.get(ref).id, 1);
    return out;
  }
  async comments(ref: string): Promise<ConfluenceComment[]> {
    this.note('comments', { ref });
    return this.get(ref).comments ?? [];
  }
  async attachments(ref: string): Promise<ConfluenceAttachment[]> {
    this.note('attachments', { ref });
    return this.get(ref).attachments ?? [];
  }
  async create(input: { title: string; spaceKey: string; markdown: string; parentId?: string }, write: ConfluenceWrite): Promise<{ id: string; title: string; version: number; url: string }> {
    this.guard(write);
    this.note('create', { ...input, runId: write.runId });
    const id = String(this.nextId++);
    const p: FakePage = { id, title: input.title, spaceKey: input.spaceKey, body: input.markdown, version: 1, ...(input.parentId ? { parentId: input.parentId } : {}) };
    this.pages.set(id, p);
    return { id, title: p.title, version: 1, url: this.ref(p).url };
  }
  async update(ref: string, input: { markdown: string; title?: string; expectedVersion?: number }, write: ConfluenceWrite): Promise<{ id: string; title: string; version: number; url: string }> {
    this.guard(write);
    this.note('update', { ref, ...input, runId: write.runId });
    const p = this.get(ref);
    if (input.expectedVersion !== undefined && input.expectedVersion !== (p.version ?? 1)) throw new ConfluenceValidationError(409, { errorMessages: ['stale version'] }, 'PUT /content', 'view it again and retry');
    p.body = input.markdown;
    if (input.title) p.title = input.title;
    p.version = (p.version ?? 1) + 1;
    return { id: p.id, title: p.title, version: p.version, url: this.ref(p).url };
  }
  async comment(ref: string, markdown: string, write: ConfluenceWrite): Promise<{ id: string }> {
    this.guard(write);
    this.note('comment', { ref, markdown, runId: write.runId });
    const p = this.get(ref);
    const id = String(this.nextId++);
    p.comments = [...(p.comments ?? []), { id, author: 'Fake User', created: '2026-10-28T00:00:00.000Z', body: markdown, jobsWritten: true }];
    return { id };
  }
}
