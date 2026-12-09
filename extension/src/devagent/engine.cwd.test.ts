// At the writer: `cwd` points a run at its own worktree. Edits, context files and the status read use that folder and never the
// window's; two runs in different folders go side by side while two in one folder are refused; another repo's worktree can be
// substituted by `beforeApply` (the edits were routed against the configured folder, they land in the worktree).

import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { DevAgentEngine, writerContextParams, type DevAgentUi, type DevAgentWorkspace, type FileChange } from './engine.js';
import { RepoMap } from './pipeline/repos.js';

const PROPOSED = (edits: { path: string; content: string; repo?: string }[]) => ({ status: 'proposed', summary: 'Add the limit', plan: ['edit'], edits });
const at = (root: string, rel: string): string => resolve(root, rel);

class Folders implements DevAgentWorkspace {
  readonly files = new Map<string, string>();
  applied: FileChange[][] = [];
  reads: string[] = [];
  readIn?: (root: string, rel: string) => Promise<string | undefined>;
  constructor(
    readonly windowRoot: string,
    withReadIn = true,
    private readonly active?: string,
  ) {
    if (withReadIn) {
      this.readIn = async (root, rel) => {
        this.reads.push(`${root}:${rel}`);
        return this.files.get(at(root, rel));
      };
    }
  }
  root(): string {
    return this.windowRoot;
  }
  activeFile(): string | undefined {
    return this.active;
  }
  async read(rel: string): Promise<string | undefined> {
    this.reads.push(`window:${rel}`);
    return this.files.get(at(this.windowRoot, rel));
  }
  async applyAndSave(changes: FileChange[]): Promise<boolean> {
    this.applied.push(changes);
    for (const c of changes) this.files.set(c.abs, c.after);
    return true;
  }
  async showDiffs(): Promise<void> {}
}

function build(ws: Folders, answers: Record<string, unknown>, gate?: Promise<boolean>, repos?: RepoMap) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const statusCwds: (string | undefined)[] = [];
  const ui: DevAgentUi = { confirm: async () => (gate ? gate : true), info() {}, warn() {}, error() {} };
  const engine = new DevAgentEngine({
    sidecar: {
      async request<T>(method: string, params: unknown): Promise<T> {
        calls.push({ method, params: params as Record<string, unknown> });
        if (method === 'review/scanSecrets') return { found: false, count: 0, labels: [] } as T;
        return answers[method] as T;
      },
    },
    storagePath: '/store',
    workspace: ws,
    git: { changedPaths: async (cwd) => (statusCwds.push(cwd), ['src/a.ts']) },
    ui,
    tickets: { getTicket: async (id) => ({ id, title: 'Add limit', description: 'Limit', labels: [] }) as never },
    gate: async () => undefined,
    trace: () => undefined,
    ...(repos ? { repos: () => repos } : {}),
  });
  return { engine, calls, statusCwds };
}

test('cwd: the context file is read from the worktree, the edit lands in the worktree, the status is read there, and the window\'s folder is never touched', async () => {
  const ws = new Folders('/window', true, 'src/open-in-window.ts');
  ws.files.set(at('/wt1', 'src/a.ts'), 'old\n');
  ws.files.set(at('/window', 'src/a.ts'), 'WINDOW COPY\n');
  const t = build(ws, { 'devagent/propose': PROPOSED([{ path: 'src/a.ts', content: 'new\n' }]) });
  const r = await t.engine.run({ ticketKey: 'ABC-1', files: ['src/a.ts'], cwd: '/wt1' });
  assert.equal(r.kind, 'applied');
  const propose = t.calls.find((c) => c.method === 'devagent/propose')!;
  assert.deepEqual(propose.params.files, [{ path: 'src/a.ts', content: 'old\n' }], 'the model saw the worktree\'s file, not the window\'s');
  assert.equal(ws.files.get(at('/wt1', 'src/a.ts')), 'new\n');
  assert.equal(ws.files.get(at('/window', 'src/a.ts')), 'WINDOW COPY\n');
  assert.ok(ws.applied[0]!.every((c) => c.abs === at('/wt1', 'src/a.ts')));
  assert.deepEqual(t.statusCwds, ['/wt1']);
  assert.ok(!ws.reads.some((x) => x.startsWith('window:')), 'nothing was read through the window\'s folder');
});

test('cwd: the active editor file of the window is not used as context for a run in a worktree', async () => {
  const ws = new Folders('/window', true, 'src/open-in-window.ts');
  ws.files.set(at('/wt1', 'src/open-in-window.ts'), 'same name exists in the worktree');
  const t = build(ws, { 'devagent/propose': PROPOSED([{ path: 'src/new.ts', content: 'x\n' }]) });
  await t.engine.run({ task: 'do it', cwd: '/wt1' });
  assert.deepEqual(t.calls.find((c) => c.method === 'devagent/propose')!.params.files, []);
});

test('cwd needs a host that can read it: without readIn the run is refused and nothing is written', async () => {
  const ws = new Folders('/window', false);
  const t = build(ws, { 'devagent/propose': PROPOSED([{ path: 'a.ts', content: 'x\n' }]) });
  const r = await t.engine.run({ task: 'do it', cwd: '/wt1' });
  assert.equal(r.kind, 'refused');
  assert.equal(t.calls.length, 0);
});

test('runs in different folders go side by side; a second run in the SAME folder is refused', async () => {
  const ws = new Folders('/window');
  let release!: (v: boolean) => void;
  const gate = new Promise<boolean>((res) => (release = res));
  const a = build(ws, { 'devagent/propose': PROPOSED([{ path: 'a.ts', content: 'a\n' }]) }, gate);
  const first = a.engine.run({ task: 'one', cwd: '/wt1' });
  await new Promise((r) => setTimeout(r, 20));
  const same = await a.engine.run({ task: 'three', cwd: '/wt1' });
  assert.equal(same.kind, 'refused');
  assert.match(same.kind === 'refused' ? same.reason : '', /already running/);
  release(true);
  assert.equal((await first).kind, 'applied');
  // The folder is free again once the run ended.
  assert.notEqual((await a.engine.run({ task: 'four', cwd: '/wt1' })).kind, 'refused');
});

test('two folders at once: both are in flight together (neither is refused)', async () => {
  const ws = new Folders('/window');
  let release!: (v: boolean) => void;
  const gate = new Promise<boolean>((res) => (release = res));
  const a = build(ws, { 'devagent/propose': PROPOSED([{ path: 'a.ts', content: 'a\n' }]) }, gate);
  const one = a.engine.run({ task: 'one', cwd: '/wt1' });
  const two = a.engine.run({ task: 'two', cwd: '/wt2' });
  await new Promise((r) => setTimeout(r, 20));
  release(true);
  assert.deepEqual([(await one).kind, (await two).kind], ['applied', 'applied']);
  assert.ok(ws.files.has(at('/wt1', 'a.ts')) && ws.files.has(at('/wt2', 'a.ts')));
});

test('multi-repo: beforeApply may name a worktree for the other repo; its edit lands there, read against that worktree; an edit that changes nothing there is dropped', async () => {
  const ws = new Folders('/window');
  const map = new RepoMap([{ name: 'acme/api', path: '/window' }, { name: 'acme/web', path: '/web-main' }], '/window', 'acme/api');
  ws.files.set(at('/web-wt', 'src/render.js'), 'same\n');
  ws.files.set(at('/web-main', 'src/render.js'), 'MAIN COPY\n');
  ws.files.set(at('/web-wt', 'src/same.js'), 'same\n');
  const t = build(
    ws,
    { 'devagent/propose': PROPOSED([{ repo: 'acme/web', path: 'src/render.js', content: 'new\n' }, { repo: 'acme/web', path: 'src/same.js', content: 'same\n' }]) },
    undefined,
    map,
  );
  const r = await t.engine.run({ ticketKey: 'ABC-1', cwd: '/api-wt', beforeApply: async () => ({ roots: { 'acme/web': '/web-wt' } }) });
  assert.equal(r.kind, 'applied');
  assert.equal(ws.files.get(at('/web-wt', 'src/render.js')), 'new\n');
  assert.equal(ws.files.get(at('/web-main', 'src/render.js')), 'MAIN COPY\n', 'the configured folder is not written');
  assert.deepEqual(ws.applied[0]!.map((c) => c.path), ['src/render.js'], 'the unchanged edit is dropped once read against the worktree');
});

test('(field case): the team\'s writers share one worktree in their own lanes, so none turns another away; a laneless second run still does', async () => {
  const ws = new Folders('/window');
  let release!: (v: boolean) => void;
  const gate = new Promise<boolean>((res) => (release = res));
  const a = build(ws, { 'devagent/propose': PROPOSED([{ path: 'a.ts', content: 'a\n' }]) }, gate);
  const one = a.engine.run({ task: 'one', cwd: '/wt1', lane: 'cache-store' });
  const two = a.engine.run({ task: 'two', cwd: '/wt1', lane: 'docs' });
  const same = a.engine.run({ task: 'three', cwd: '/wt1', lane: 'docs' });
  await new Promise((r) => setTimeout(r, 20));
  release(true);
  assert.deepEqual([(await one).kind, (await two).kind, (await same).kind], ['applied', 'applied', 'refused']);
});

test('(field case): a writer request is capped at no less than writer.promptChars; a larger setting or 0 (no cap) is kept', async () => {
  assert.deepEqual(writerContextParams(() => 48_000), { maxContextChars: 200_000 });
  assert.deepEqual(writerContextParams(() => 500_000), { maxContextChars: 500_000 });
  assert.deepEqual(writerContextParams(() => 0), { maxContextChars: 0 });
  assert.deepEqual(writerContextParams(), { maxContextChars: 200_000 });
  const ws = new Folders('/window');
  const t = build(ws, { 'devagent/propose': PROPOSED([{ path: 'a.ts', content: 'a\n' }]) });
  await t.engine.run({ task: 'x', cwd: '/wt9' });
  assert.equal(t.calls.find((c) => c.method === 'devagent/propose')!.params.maxContextChars, 200_000);
});

// ---- 2.4.3 (field case): the window's routing listed every repo; a single-repo run's edit labelled with its own repo went to the
// person's checkout of it (on another ticket's branch) instead of the run's worktree, and the worktree's diff stayed empty.

const WINDOW_MAP = new RepoMap(
  [
    { name: 'acme/app', path: '/ws/app' },
    { name: 'acme/management', path: '/ws/management' },
  ],
  '/ws',
  'acme/app',
);

test('A run with its own (single-repo) map writes an edit labelled with its repo into the worktree, never the person\'s checkout', async () => {
  const ws = new Folders('/ws');
  ws.files.set(at('/wt-mgmt', 'cypress/support/cockpit.ts'), 'old\n');
  ws.files.set(at('/ws/management', 'cypress/support/cockpit.ts'), 'old\n');
  const t = build(ws, { 'devagent/propose': PROPOSED([{ path: 'cypress/support/cockpit.ts', content: 'new\n', repo: 'acme/management' }]) }, undefined, WINDOW_MAP);
  const r = await t.engine.run({ ticketKey: 'ABC-1', files: ['cypress/support/cockpit.ts'], cwd: '/wt-mgmt', repoMap: null });
  assert.equal(r.kind, 'applied');
  assert.equal(ws.files.get(at('/wt-mgmt', 'cypress/support/cockpit.ts')), 'new\n');
  assert.equal(ws.files.get(at('/ws/management', 'cypress/support/cockpit.ts')), 'old\n', 'the person\'s checkout is untouched');
  assert.equal(t.calls.find((c) => c.method === 'devagent/propose')!.params.repos, undefined, 'the model is not told about the window\'s other repos');
});

test('Whatever the map says, a run in a worktree refuses an edit that would land outside its worktrees; nothing is written', async () => {
  const ws = new Folders('/ws');
  ws.files.set(at('/ws/management', 'src/a.ts'), 'old\n');
  const t = build(ws, { 'devagent/propose': PROPOSED([{ path: 'src/a.ts', content: 'new\n', repo: 'acme/management' }]) }, undefined, WINDOW_MAP);
  const r = await t.engine.run({ ticketKey: 'ABC-1', files: ['src/a.ts'], cwd: '/wt-app' });
  assert.equal(r.kind, 'refused');
  assert.ok((r.kind === 'refused' ? r.reason : '').includes(`acme/management: src/a.ts would be written outside this run's worktree (in ${resolve('/ws/management')})`));
  assert.deepEqual(ws.applied, []);
});
