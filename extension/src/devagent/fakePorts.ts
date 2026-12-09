// E2: in-memory ports for the engine tests. The "working tree" is a Map; the fake
// git records every call it gets, so a test can assert there was never anything
// but a status read.

import type { TicketSourcePort } from '../live/ports.js';
import type { DevAgentDeps, DevAgentUi, DevAgentWorkspace, FileChange, GitStatusPort } from './engine.js';

export class FakeWorkspace implements DevAgentWorkspace {
  applied: FileChange[][] = [];
  diffsShown: string[] = [];
  refuseApply = false;
  constructor(
    readonly files: Map<string, string>,
    private readonly rootPath: string | undefined,
    private readonly active?: string,
  ) {}
  root(): string | undefined {
    return this.rootPath;
  }
  activeFile(): string | undefined {
    return this.active;
  }
  async read(rel: string): Promise<string | undefined> {
    return this.files.get(rel);
  }
  async applyAndSave(changes: FileChange[]): Promise<boolean> {
    if (this.refuseApply) return false;
    this.applied.push(changes);
    for (const c of changes) {
      if (c.deleted) this.files.delete(c.path);
      else this.files.set(c.path, c.after);
    }
    return true;
  }
  async showDiffs(changes: FileChange[]): Promise<void> {
    this.diffsShown.push(...changes.map((c) => c.path));
  }
}

/** Reports every file the fake workspace holds as changed, as `git status` would for an uncommitted tree. */
export class FakeGit implements GitStatusPort {
  /** Every call, by name. The engine may only ever read the status. */
  calls: string[] = [];
  constructor(private readonly ws: FakeWorkspace, private readonly dirtyOnly?: Set<string>) {}
  async changedPaths(): Promise<string[] | undefined> {
    this.calls.push('status');
    return [...this.ws.files.keys()].filter((p) => !this.dirtyOnly || this.dirtyOnly.has(p));
  }
}

export class FakeUi implements DevAgentUi {
  confirms: { title: string; detail: string; label: string; action?: string }[] = [];
  /** B8c: the guard each question carried (a guard no mode answers), in order. */
  guards: (string | undefined)[] = [];
  /** Answer a step by its approval action (`plan-approve`, `validate`, `git-commit`, ...), whatever `answer` says for the rest. */
  by: Record<string, boolean> = {};
  infos: string[] = [];
  warns: string[] = [];
  errors: string[] = [];
  constructor(public answer = true) {}
  async confirm(title: string, detail: string, label: string, meta?: { action?: string; guard?: string }): Promise<boolean> {
    this.guards.push(meta?.guard);
    this.confirms.push({ title, detail, label, ...(meta?.action ? { action: meta.action } : {}) });
    return meta?.action !== undefined && meta.action in this.by ? this.by[meta.action]! : this.answer;
  }
  /** The questions of one approval action, in order (Stage M: `plan-approve`, `validate`, `git-commit` for commit and push, `docs-commit`, `pr`). */
  asked(action: string): { title: string; detail: string; label: string; action?: string }[] {
    return this.confirms.filter((c) => c.action === action);
  }
  info(m: string): void {
    this.infos.push(m);
  }
  warn(m: string): void {
    this.warns.push(m);
  }
  error(m: string): void {
    this.errors.push(m);
  }
}

export interface Harness {
  deps: DevAgentDeps;
  ws: FakeWorkspace;
  git: FakeGit;
  ui: FakeUi;
  calls: { method: string; params: Record<string, unknown> }[];
  trace: string[];
}

export function harness(opts: {
  files?: Record<string, string>;
  answers?: Record<string, unknown>;
  answerYes?: boolean;
  root?: string | undefined;
  active?: string;
  gate?: string;
  tickets?: TicketSourcePort;
}): Harness {
  const ws = new FakeWorkspace(new Map(Object.entries(opts.files ?? {})), 'root' in opts ? opts.root : '/ws', opts.active);
  const git = new FakeGit(ws);
  const ui = new FakeUi(opts.answerYes ?? true);
  const calls: Harness['calls'] = [];
  const trace: string[] = [];
  const answers: Record<string, unknown> = { 'review/scanSecrets': { found: false, count: 0, labels: [] }, ...opts.answers };
  const deps: DevAgentDeps = {
    sidecar: {
      async request<T>(method: string, params: unknown): Promise<T> {
        calls.push({ method, params: params as Record<string, unknown> });
        if (!(method in answers)) throw new Error(`unscripted ${method}`);
        return answers[method] as T;
      },
    },
    storagePath: '/store',
    workspace: ws,
    git,
    ui,
    tickets: opts.tickets ?? { getTicket: async (id) => ({ id, title: 'Add limit', description: 'Limit to 100', labels: [] }) as never },
    gate: async () => opts.gate,
    budget: () => ({ maxModelRequestsPerRun: 3, maxModelRequestsPerDay: 30 }),
    maxContextChars: () => 5000,
    trace: (l) => trace.push(l),
  };
  return { deps, ws, git, ui, calls, trace };
}
