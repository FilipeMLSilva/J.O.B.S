// C1 M3: the writer's file context. Field: "The model proposed no edits" because the first request went out with no file in front of it.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GitRepoFiles } from '../../acceptance/wiring.js';
import { setTunableSource } from '../../resilience/tunables.js';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import { DevAgentEngine, NO_CANDIDATES_MESSAGE, type DevAgentUi, type DevAgentWorkspace, type FileChange } from '../engine.js';
import { FakeUi } from '../fakePorts.js';
import { contextHintFiles, findCandidateFiles, namedFiles, type CandidateRepo } from './candidateFiles.js';
import { PipelineGit } from './gitOps.js';
import { PipelineSession } from './session.js';

const PATHS = ['src/app.ts', 'src/billing/invoice.ts', 'src/billing/tax.ts', 'test/invoice.test.ts', 'README.md', 'docs/a/tax.ts'];
const repo = (paths: string[], grep: Record<string, string[]> = {}): CandidateRepo['repo'] => ({ files: async () => paths, grep: async (t) => grep[t] ?? [] });

test('namedFiles: whole paths, path suffixes and bare file names that match one or two files', () => {
  assert.deepEqual(namedFiles('Fix src/billing/invoice.ts please', PATHS), ['src/billing/invoice.ts']);
  assert.deepEqual(namedFiles('see billing/tax.ts', PATHS), ['src/billing/tax.ts']);
  assert.deepEqual(namedFiles('the bug is in app.ts', PATHS), ['src/app.ts']);
  assert.deepEqual(namedFiles('see tax.ts', PATHS).sort(), ['docs/a/tax.ts', 'src/billing/tax.ts'], 'two matches are both kept');
  assert.deepEqual(namedFiles('nothing here, README is not a file name with a dot ending', PATHS), []);
  assert.deepEqual(namedFiles('see https://ghe.example.test/acme/x/blob/main/src/app.ts', PATHS), []);
});

test('candidates: named files first, then the open file, then ranked ones; the cap applies to the whole list', async () => {
  const r = repo(PATHS, { invoice: ['src/billing/invoice.ts', 'test/invoice.test.ts'] });
  const found = await findCandidateFiles({
    ticket: { title: 'Round the invoice total', description: 'The total is wrong in src/billing/tax.ts' },
    repos: [{ root: '/r', repo: r }],
    active: () => 'src/app.ts',
    limit: 3,
  });
  assert.equal(found.files[0], 'src/billing/tax.ts');
  assert.equal(found.files[1], 'src/app.ts', 'the open file is an extra candidate');
  assert.equal(found.files.length, 3, 'the cap');
  assert.equal(found.named, 1);
  const wide = await findCandidateFiles({ ticket: { title: 'Round the invoice total', description: '' }, repos: [{ root: '/r', repo: r }], limit: 8 });
  assert.ok(wide.files.includes('src/billing/invoice.ts'), 'ranked by the ticket words (Stage A rankFiles)');
});

test('candidates: files named in research blocks count; an open file that is not in the repo does not; no signal means no candidates', async () => {
  const r = repo(PATHS);
  const viaResearch = await findCandidateFiles({ ticket: { title: 'x', description: '' }, research: 'Comment: look at src/app.ts', repos: [{ root: '/r', repo: r }], limit: 8 });
  assert.deepEqual(viaResearch.files, ['src/app.ts']);
  const outside = await findCandidateFiles({ ticket: { title: 'x', description: '' }, repos: [{ root: '/r', repo: r }], active: () => 'elsewhere/file.ts', limit: 8 });
  assert.deepEqual(outside, { files: [], repoFiles: [], named: 0 });
});

test('candidates: a multi-repo run splits the files by repo, the primary first', async () => {
  const a = repo(['src/a.ts']);
  const b = repo(['lib/b.ts']);
  const found = await findCandidateFiles({ ticket: { title: 'x', description: 'a.ts and lib/b.ts' }, repos: [{ root: '/a', repo: a }, { label: 'acme/b', root: '/b', repo: b }], limit: 8 });
  assert.deepEqual(found.files, ['src/a.ts']);
  assert.deepEqual(found.repoFiles, [{ repo: 'acme/b', path: 'lib/b.ts' }]);
});

// ---- the engine: no candidates, no model request; the caps

class Ws implements DevAgentWorkspace {
  constructor(readonly store: Map<string, string>) {}
  root(): string {
    return '/win';
  }
  activeFile(): string | undefined {
    return undefined;
  }
  async read(rel: string): Promise<string | undefined> {
    return this.store.get(`/win/${rel}`);
  }
  readIn = async (root: string, rel: string): Promise<string | undefined> => this.store.get(`${root}/${rel}`);
  async applyAndSave(changes: FileChange[]): Promise<boolean> {
    for (const c of changes) this.store.set(c.abs, c.after);
    return true;
  }
  async showDiffs(): Promise<void> {}
}

function engineOver(store: Map<string, string>) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const ui: DevAgentUi = { confirm: async () => true, info() {}, warn() {}, error() {} };
  const engine = new DevAgentEngine({
    sidecar: {
      async request<T>(method: string, params: unknown): Promise<T> {
        calls.push({ method, params: params as Record<string, unknown> });
        if (method === 'review/scanSecrets') return { found: false, count: 0, labels: [] } as T;
        return { status: 'proposed', summary: 's', plan: [], edits: [{ path: 'src/app.ts', content: 'new\n' }] } as T;
      },
    },
    storagePath: '/store',
    workspace: new Ws(store),
    git: { changedPaths: async () => ['src/app.ts'] },
    ui,
    tickets: { getTicket: async (id) => ({ id, title: 'Add limit', description: 'Limit', labels: [] }) as never },
    gate: async () => undefined,
    trace: () => undefined,
  });
  return { engine, calls };
}

test('the engine: with required files and none readable, it stops BEFORE any model request, with a clear message', async () => {
  const t = engineOver(new Map());
  const r = await t.engine.run({ ticketKey: 'ABC-1', files: [], requireFiles: true, cwd: '/wt' });
  assert.equal(r.kind, 'nothing');
  if (r.kind === 'nothing') assert.equal(r.message, NO_CANDIDATES_MESSAGE);
  assert.match(NO_CANDIDATES_MESSAGE, /No file to change was found for this ticket/);
  assert.match(NO_CANDIDATES_MESSAGE, /Name a file .* or open it/);
  assert.equal(t.calls.length, 0, 'no model request, no scan');
  const missing = await t.engine.run({ ticketKey: 'ABC-1', files: ['src/gone.ts'], requireFiles: true, cwd: '/wt' });
  assert.equal(missing.kind, 'nothing', 'a candidate that cannot be read is no candidate');
  assert.equal(t.calls.length, 0);
});

test('the engine: candidates reach the request with their contents; the file, per-file and total caps (tunables) apply', async () => {
  const store = new Map([
    ['/wt/src/a.ts', 'A'.repeat(50)],
    ['/wt/src/b.ts', 'B'.repeat(50)],
    ['/wt/src/c.ts', 'C'.repeat(50)],
  ]);
  const t = engineOver(store);
  await t.engine.run({ ticketKey: 'ABC-1', files: ['src/a.ts', 'src/b.ts', 'src/c.ts'], requireFiles: true, cwd: '/wt' });
  const first = t.calls.find((c) => c.method === 'devagent/propose')!.params.files as { path: string; content: string }[];
  assert.deepEqual(first.map((f) => f.path), ['src/a.ts', 'src/b.ts', 'src/c.ts']);
  assert.equal(first[0]!.content, 'A'.repeat(50));
  setTunableSource((k) => ({ 'writer.contextFiles': 2, 'writer.contextFileChars': 1_000, 'writer.contextTotalChars': 5_000 })[k]);
  try {
    t.calls.length = 0;
    await t.engine.run({ ticketKey: 'ABC-1', files: ['src/a.ts', 'src/b.ts', 'src/c.ts'], requireFiles: true, cwd: '/wt' });
    const capped = t.calls.find((c) => c.method === 'devagent/propose')!.params.files as { path: string }[];
    assert.deepEqual(capped.map((f) => f.path), ['src/a.ts', 'src/b.ts'], 'the file cap');
  } finally {
    setTunableSource(undefined);
  }
  setTunableSource((k) => ({ 'writer.contextFileChars': 1_000, 'writer.contextTotalChars': 5_000 })[k]);
  try {
    store.set('/wt/src/a.ts', 'A'.repeat(3_000));
    store.set('/wt/src/b.ts', 'B'.repeat(3_000));
    t.calls.length = 0;
    await t.engine.run({ ticketKey: 'ABC-1', files: ['src/a.ts', 'src/b.ts'], requireFiles: true, cwd: '/wt' });
    const sizes = (t.calls.find((c) => c.method === 'devagent/propose')!.params.files as { content: string }[]).map((f) => f.content.length);
    assert.deepEqual(sizes, [1_000, 1_000], 'the per-file cap (the tunables clamp to their ranges)');
  } finally {
    setTunableSource(undefined);
  }
});

test('without requireFiles the engine behaves as before: a task with no file is still sent', async () => {
  const t = engineOver(new Map());
  const r = await t.engine.run({ task: 'do it', cwd: '/wt' });
  assert.equal(t.calls.filter((c) => c.method === 'devagent/propose').length, 1);
  assert.notEqual(r.kind, 'refused');
});

// ---- the pipeline session with a real repository

function sh(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function repoWith(files: Record<string, string>): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-c1-cand-'));
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.email', 'dev@example.invalid');
  sh(dir, 'config', 'user.name', 'Dev');
  sh(dir, 'config', 'commit.gpgsign', 'false');
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(dir, ...p.split('/').slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, ...p.split('/')), c);
  }
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'ABC-1 initial');
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

function sessionOver(dir: string, ticket: { title: string; description: string }, engine: { run: DevAgentEngine['run'] }, active?: string) {
  const traced: string[] = [];
  const s = new PipelineSession({
    engine,
    root: dir,
    git: new PipelineGit(new NodeCommandRunner(), dir),
    tickets: { getTicket: async (id) => ({ id, ...ticket, repo: 'acme/widget-app', labels: [] }) },
    sidecar: {
      async request<T>(method: string): Promise<T> {
        if (method === 'adhoc/branchName') return { branch: 'feature/ABC-123-x' } as T;
        if (method === 'review/scanSecrets') return { found: false, count: 0, labels: [] } as T;
        throw new Error(`unscripted ${method}`);
      },
    },
    storagePath: mkdtempSync(join(tmpdir(), 'jobs-c1-cand-store-')),
    ui: new FakeUi(true),
    settings: () => ({ commitMessage: '{TICKET} {headline}', branchPattern: 'feature/{TICKET}-{slug}' }),
    trace: (l) => traced.push(l),
    candidates: { repoFiles: (at) => new GitRepoFiles(() => at), ...(active ? { activeFile: () => active } : {}) },
  });
  return { s, traced };
}

test('session: the files the ticket names reach the writer\'s first request, and the active file is an extra', async () => {
  const w = repoWith({ 'src/billing/invoice.ts': 'export const total = 1;\n', 'src/app.ts': 'x\n', 'README.md': 'r\n' });
  try {
    const seen: Parameters<DevAgentEngine['run']>[0][] = [];
    const { s, traced } = sessionOver(w.dir, { title: 'Round the total', description: 'The bug is in src/billing/invoice.ts' }, { run: async (i) => (seen.push(i), { kind: 'nothing', message: 'stop' }) }, 'src/app.ts');
    await s.run({ ticketKey: 'ABC-123' });
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0]!.files, ['src/billing/invoice.ts', 'src/app.ts']);
    assert.equal(seen[0]!.requireFiles, true);
    assert.ok(traced.some((l) => /writer context: 2 candidate file\(s\) \(1 named/.test(l)));
  } finally {
    w.done();
  }
});

test('session: with NO candidates the real engine makes no model request and the run says why', async () => {
  const w = repoWith({ 'README.md': 'r\n' });
  try {
    const t = engineOver(new Map());
    const { s } = sessionOver(w.dir, { title: 'Something vague', description: 'Make it nicer' }, t.engine);
    const r = await s.run({ ticketKey: 'ABC-123' });
    assert.equal(t.calls.filter((c) => c.method === 'devagent/propose').length, 0, 'no model request');
    assert.equal(r.kind, 'not_applied');
    if (r.kind === 'not_applied' && r.result.kind === 'nothing') assert.equal(r.result.message, NO_CANDIDATES_MESSAGE);
  } finally {
    w.done();
  }
});

test('A symbol a finding names (CamelCase, a hook, backticked) is the file of that name, source before its test; a common word is not', async () => {
  const { symbolFiles } = await import('./candidateFiles.js');
  const paths = ['src/containers/CartSummaryScreen.tsx', 'src/containers/CartSummaryScreen.spec.tsx', 'src/api/useRefreshCartItems.ts', 'src/navigation/AppScreens.tsx', 'README.md', 'src/Screen.tsx'];
  const text = 'CartSummaryScreen is now mounted outside RouteStack. Audit the navigate() calls in `CartSummaryScreen` and its children; import useRefreshCartItems. Screen';
  assert.deepEqual(symbolFiles(text, paths), ['src/containers/CartSummaryScreen.tsx', 'src/containers/CartSummaryScreen.spec.tsx', 'src/api/useRefreshCartItems.ts']);
  assert.deepEqual(symbolFiles('nothing named here', paths), []);
});

test('A context request in words names real files: an elided path, a folder, two words a path holds', () => {
  const paths = ['src/navigation/ScreenConfigs/PrivateScreens.tsx', 'src/navigation/ScreenConfigs/PrivateScreens.spec.tsx', 'src/redux/modules/authentication/authentication.reducers.ts', 'src/redux/modules/authentication/authentication.actions.ts', 'src/redux/modules/authentication/authentication.reducers.spec.ts', 'src/platform/Layout/Main.tsx', 'docs/readme.md'];
  assert.equal(contextHintFiles('the exact path of src/navigation/…/PrivateScreens.tsx', paths)[0], 'src/navigation/ScreenConfigs/PrivateScreens.tsx', 'the source first (its spec may follow)');
  assert.ok(contextHintFiles('Read the authentication reducer to see how LOGIN_FAILURE is handled', paths).includes('src/redux/modules/authentication/authentication.reducers.ts'));
  assert.deepEqual(contextHintFiles('src/redux/modules/authentication/', paths).sort(), ['src/redux/modules/authentication/authentication.actions.ts', 'src/redux/modules/authentication/authentication.reducers.ts']);
  assert.deepEqual(contextHintFiles('a database migration tool', paths), []);
});

test('"the same error pattern as the other list pages" gives the writer the pages beside the one it changes', async () => {
  const { siblingFiles, REFERS_TO_SIBLINGS } = await import('./candidateFiles.js');
  const paths = ['src/app/orders/page.tsx', 'src/app/products/page.tsx', 'src/app/invoices/page.tsx', 'src/app/products/page.test.tsx', 'src/app/layout.tsx', 'src/lib/api.ts'];
  assert.deepEqual(siblingFiles(['src/app/orders/page.tsx'], paths), ['src/app/invoices/page.tsx', 'src/app/products/page.tsx']);
  assert.ok(REFERS_TO_SIBLINGS.test('Handle the error with the same error pattern as other list pages.'));
  assert.ok(REFERS_TO_SIBLINGS.test('Follow the existing pattern'));
  assert.ok(!REFERS_TO_SIBLINGS.test('Show the error message on the orders page.'));
});
