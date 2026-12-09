import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { CheckoutReader } from './checkout.js';
import { changedSymbols, integrationEvidence, prepareWorktree, reviewGitRefusal, usagesIn, WORKTREE_PREFIX, type IntegrationPorts, type ReviewPr } from './integration.js';
import type { ChecksRunResult, RepoCommands } from '../devagent/pipeline/checks.js';

const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);

const DIFF = [
  'diff --git a/src/retry.ts b/src/retry.ts',
  '--- a/src/retry.ts',
  '+++ b/src/retry.ts',
  '@@ -1,3 +1,3 @@ export function retryCall(n: number) {',
  '-export function retryCall(n: number) {',
  '+export function retryCall(n: number, delayMs: number) {',
  "+  return fetch('/api/v1/retry/{id}');",
].join('\n');

const SIB_DIFF = ['diff --git a/app/client.ts b/app/client.ts', '--- a/app/client.ts', '+++ b/app/client.ts', '@@ -1 +1 @@', "+export const loadThing = () => get('/api/v1/retry/1');"].join('\n');

/** Ports over a temp folder: `worktree add` writes the PR's files into the new folder, checks are scripted, every git call is recorded. */
function rig(opts: { files?: Record<string, string>; sibFiles?: Record<string, string>; checks?: 'pass' | 'fail'; noCheckout?: string[]; install?: 'fail' } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'jobs-int-test-'));
  const calls: { cwd: string; args: string[] }[] = [];
  const removed: string[] = [];
  let n = 0;
  const filesFor = (cwd: string): Record<string, string> => (cwd.includes('app') ? (opts.sibFiles ?? {}) : (opts.files ?? {}));
  const ports: IntegrationPorts = {
    git: async (cwd, args) => {
      calls.push({ cwd, args });
      if (args[0] === 'worktree' && args[1] === 'add') {
        const dir = args[3]!;
        for (const [rel, text] of Object.entries(filesFor(cwd))) {
          mkdirSync(dirname(join(dir, rel)), { recursive: true });
          writeFileSync(join(dir, rel), text);
        }
        mkdirSync(dir, { recursive: true });
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        rmSync(args[3]!, { recursive: true, force: true });
        removed.push(args[3]!);
      }
      if (args[0] === 'rev-parse') return { code: 0, stdout: `${SHA2}\n`, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
    checkoutOf: async (name) => (opts.noCheckout?.includes(name) ? undefined : `/checkouts/${name}`),
    tmpRoot: () => tmp,
    install: async () => (opts.install === 'fail' ? { ok: false, reason: 'npm ci exited with code 1' } : { ok: true }),
    commands: async (): Promise<RepoCommands> => ({ typecheck: 'npm run build', source: 'the repo profile' }),
    runChecks: async (): Promise<ChecksRunResult> =>
      opts.checks === 'fail'
        ? { ok: false, ran: [], summary: [], skipped: [], failure: { label: 'typecheck', command: 'npm run build', detail: 'The typecheck command `npm run build` exited with code 2.\nsrc/caller.ts(4,1): Expected 2 arguments, but got 1.' }, text: '' }
        : { ok: true, ran: ['npm run build'], summary: ['typecheck `npm run build`: passed'], skipped: [], text: 'typecheck `npm run build`: passed' },
    readerFor: (root) => new CheckoutReader([root]),
    removeDir: async (p) => rmSync(p, { recursive: true, force: true }),
    trace: () => undefined,
    random: () => String(++n),
  };
  return { ports, calls, removed, tmp, done: () => rmSync(tmp, { recursive: true, force: true }) };
}

test('The integration review runs only its own git shapes: fetch the PR head, a detached worktree in the temp folder, a forced remove of only such a folder', () => {
  const tmp = '/scratch/x';
  const wt = join(tmp, `${WORKTREE_PREFIX}acme-api-7-aaaaaaa-1`);
  for (const ok of [['fetch', 'origin', 'refs/pull/7/head'], ['rev-parse', 'FETCH_HEAD'], ['worktree', 'add', '--detach', wt, SHA], ['worktree', 'remove', '--force', wt], ['worktree', 'prune']]) {
    assert.equal(reviewGitRefusal(ok, tmp), undefined, ok.join(' '));
  }
  for (const bad of [
    ['checkout', 'main'],
    ['fetch', 'origin', 'main'],
    ['worktree', 'add', '--detach', '/srv/project', SHA],
    ['worktree', 'remove', '--force', '/srv/project'],
    ['worktree', 'remove', '--force', join(tmp, `${WORKTREE_PREFIX}x/../../etc`)],
    ['worktree', 'add', '--detach', wt, 'main'],
    ['reset', '--hard'],
    ['push', 'origin'],
  ]) {
    assert.ok(reviewGitRefusal(bad, tmp), bad.join(' '));
  }
});

test('What a diff changes that others may call: declared names (added, removed, hunk header) and API routes', () => {
  const s = changedSymbols(DIFF);
  assert.deepEqual(s.names, ['retryCall']);
  assert.deepEqual(s.routes, ['/api/v1/retry/{id}']);
  const py = changedSymbols(['+++ b/x.py', '+def load_user(id):', '-    return None', '+class UserRepo:'].join('\n'));
  assert.deepEqual(py.names.sort(), ['UserRepo', 'load_user']);
  assert.deepEqual(changedSymbols('+++ b/a.ts\n+  if (x) return;').names, [], 'keywords and noise are not symbols');
});

test('Usages are grouped by symbol; a line inside the PR\'s own changed files is marked', async () => {
  const r = rig({ files: { 'src/retry.ts': 'export function retryCall(n, delayMs) {}', 'src/caller.ts': 'import { retryCall } from "./retry";\nretryCall(3);' } });
  try {
    const dir = join(r.tmp, 'wt');
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src/retry.ts'), 'export function retryCall(n, delayMs) {}');
    writeFileSync(join(dir, 'src/caller.ts'), 'retryCall(3);');
    const text = await usagesIn(new CheckoutReader([dir]), { names: ['retryCall', 'unusedThing'], routes: [] }, new Set(['src/retry.ts']));
    assert.match(text, /retryCall:\n {2}src\/caller\.ts:1: retryCall\(3\);/);
    assert.match(text, /\(changed file\) src\/retry\.ts:1:/);
    assert.match(text, /unusedThing: no other usage found/);
  } finally {
    r.done();
  }
});

test('The PR head is fetched into a temporary worktree, the evidence is gathered there, and the worktree is removed', async () => {
  const r = rig({ files: { 'src/retry.ts': 'export function retryCall(n: number, delayMs: number) {}', 'src/caller.ts': 'retryCall(3);' } });
  try {
    const main: ReviewPr = { repo: 'ghe.example.test/acme/api', number: 7, headSha: SHA, diff: DIFF };
    const ev = await integrationEvidence(r.ports, main);
    assert.deepEqual(r.calls.slice(0, 2).map((c) => [c.cwd, c.args.join(' ')]), [
      ['/checkouts/acme/api', 'fetch origin refs/pull/7/head'],
      ['/checkouts/acme/api', `worktree add --detach ${join(r.tmp, `${WORKTREE_PREFIX}acme-api-7-aaaaaaa-1`)} ${SHA}`],
    ]);
    assert.deepEqual(ev.checkoutFiles.map((f) => f.path), ['src/retry.ts'], 'the full changed file, as it is in the pull request');
    assert.match(ev.checkoutRoots[0]!, /acme\/api at aaaaaaa \(the pull request's head, a temporary worktree\)/);
    const callers = ev.integration.find((s) => s.title.startsWith('Callers and usages'))!;
    assert.match(callers.text, /src\/caller\.ts:1: retryCall\(3\);/);
    assert.deepEqual(ev.integration.map((s) => s.title).filter((t) => t.startsWith('Checks')), ['Checks: passed']);
    assert.equal(r.removed.length, 1, 'the worktree was removed');
    assert.equal(existsSync(r.removed[0]!), false);
    assert.ok(r.calls.some((c) => c.args.join(' ') === 'worktree prune'));
    assert.match(ev.summary, /1 file\(s\), 2 changed symbol\(s\), checks passed \(1\)/);
  } finally {
    r.done();
  }
});

test('A failing check and a failing install are evidence, quoted; the worktree is still removed', async () => {
  const fail = rig({ checks: 'fail', files: { 'src/retry.ts': 'x' } });
  try {
    const ev = await integrationEvidence(fail.ports, { repo: 'acme/api', number: 7, headSha: SHA, diff: DIFF });
    const c = ev.integration.find((s) => s.title === 'Checks: FAILED')!;
    assert.match(c.text, /Expected 2 arguments, but got 1/);
    assert.equal(fail.removed.length, 1);
  } finally {
    fail.done();
  }
  const noInstall = rig({ install: 'fail', files: { 'src/retry.ts': 'x' } });
  try {
    const ev = await integrationEvidence(noInstall.ports, { repo: 'acme/api', number: 7, headSha: SHA, diff: DIFF });
    assert.match(ev.integration.find((s) => s.title === 'Checks')!.text, /The install in the worktree failed, so the checks did not run:\nnpm ci exited with code 1/);
  } finally {
    noInstall.done();
  }
});

test('A sibling pull request is checked out too, and the cross-repository usages are given both ways; both worktrees are removed', async () => {
  const r = rig({ files: { 'src/retry.ts': 'export function retryCall() {}', 'src/routes.ts': "router.get('/api/v1/retry/:id')" }, sibFiles: { 'app/client.ts': "export const loadThing = () => get('/api/v1/retry/1');", 'app/screen.ts': 'loadThing();' } });
  try {
    const ev = await integrationEvidence(r.ports, { repo: 'acme/api', number: 7, headSha: SHA, diff: DIFF }, [{ repo: 'acme/app', number: 4, diff: SIB_DIFF }]);
    const sib = ev.integration.find((s) => s.title.startsWith('Sibling pull request acme/app#4'))!;
    assert.match(sib.title, /at bbbbbbb/, 'the sibling head was read after its fetch');
    assert.match(sib.text, /Where acme\/app uses what this pull request changes:[\s\S]*\/api\/v1\/retry\/\{id\}:\n {2}app\/client\.ts:1:/);
    assert.equal(r.removed.length, 2);
    assert.match(ev.summary, /1 sibling pull request\(s\)/);
  } finally {
    r.done();
  }
});

test('No local checkout: the review says only the diff was reviewed, and nothing is created', async () => {
  const r = rig({ noCheckout: ['acme/api'] });
  try {
    const ev = await integrationEvidence(r.ports, { repo: 'acme/api', number: 7, diff: DIFF });
    assert.deepEqual(ev.integration.map((s) => s.title), ['Not checked out']);
    assert.match(ev.integration[0]!.text, /no local checkout of acme\/api[\s\S]*Only the diff was reviewed/);
    assert.equal(r.calls.length, 0);
  } finally {
    r.done();
  }
  const sibMissing = rig({ noCheckout: ['acme/app'], files: { 'src/retry.ts': 'x' } });
  try {
    const ev = await integrationEvidence(sibMissing.ports, { repo: 'acme/api', number: 7, headSha: SHA, diff: DIFF }, [{ repo: 'acme/app', number: 4, diff: SIB_DIFF }]);
    assert.match(ev.integration.find((s) => s.title.startsWith('Sibling'))!.text, /Not checked out: there is no local checkout of acme\/app/);
  } finally {
    sibMissing.done();
  }
});

// ---- ownership (hardline no-foreign-code-exec) and a KEPT worktree for the read-only PR session ------------------------------------------------

const FILES = { 'src/retry.ts': 'export function retryCall(n, delayMs) {}\n', 'src/caller.ts': 'import { retryCall } from "./retry";\nretryCall(3);\n' };
const T30 = { timeout: 30_000 };

test('B5b: on someone else\'s PR the worktree is never installed or run; GitHub CI\'s results are read instead (a failing one is the evidence\'s failing check)', T30, async () => {
  const r = rig({ files: FILES });
  let installed = 0;
  let ran = 0;
  r.ports.install = async () => (installed++, { ok: true });
  const real = r.ports.runChecks;
  r.ports.runChecks = async (c, root) => (ran++, real(c, root));
  try {
    const ev = await integrationEvidence(r.ports, { repo: 'acme/api', number: 7, diff: DIFF }, [], { ownership: 'foreign', ci: { state: 'FAILURE', checks: [{ name: 'build', conclusion: 'FAILURE' }, { name: 'lint', conclusion: 'SUCCESS' }] } });
    assert.equal(installed, 0, 'no install: its scripts would run');
    assert.equal(ran, 0, 'no checks');
    assert.equal(ev.ownership, 'foreign');
    assert.match(ev.ciText ?? '', /build: FAILURE/);
    assert.match(ev.ciText ?? '', /lint: SUCCESS/);
    assert.ok(ev.integration.some((s) => /^Checks \(GitHub CI/.test(s.title) && /build: FAILURE/.test(s.text)));
    assert.equal(ev.checks?.ok, false);
    assert.match(ev.checks?.label ?? '', /build/);
  } finally {
    r.done();
  }
});

test('B5b: on the person\'s own PR and a J.O.B.S one the install and the checks run as before', T30, async () => {
  for (const ownership of ['own', 'jobs'] as const) {
    const r = rig({ files: FILES });
    let installed = 0;
    r.ports.install = async () => (installed++, { ok: true });
    try {
      const ev = await integrationEvidence(r.ports, { repo: 'acme/api', number: 7, diff: DIFF }, [], { ownership });
      assert.equal(installed, 1, ownership);
      assert.equal(ev.checks?.ok, true, ownership);
      assert.ok(ev.integration.some((s) => /^Checks: passed/.test(s.title)));
    } finally {
      r.done();
    }
  }
});

test('B5b: with no ownership given the legacy behaviour holds (the existing callers); the editor wiring always gives one', T30, async () => {
  const r = rig({ files: FILES });
  try {
    const ev = await integrationEvidence(r.ports, { repo: 'acme/api', number: 7, diff: DIFF });
    assert.equal(ev.checks?.ok, true);
    assert.equal(ev.ownership, undefined);
  } finally {
    r.done();
  }
});

test('B5b: keep leaves the PR\'s worktree in place with a reader, and kept.dispose() removes it; siblings are still removed', T30, async () => {
  const r = rig({ files: FILES, sibFiles: { 'app/client.ts': 'export const loadThing = () => get("/api/v1/retry/1");\n' } });
  try {
    const sib: ReviewPr = { repo: 'acme/app', number: 3, diff: ['diff --git a/app/client.ts b/app/client.ts', '--- a/app/client.ts', '+++ b/app/client.ts', '@@ -1 +1 @@', '+export const x = 1;'].join('\n') };
    const ev = await integrationEvidence(r.ports, { repo: 'acme/api', number: 7, diff: DIFF }, [sib], { ownership: 'own', keep: true });
    assert.ok(ev.kept, 'a kept worktree');
    assert.equal(r.removed.length, 1, 'only the sibling was removed');
    assert.ok(existsSync(ev.kept!.root));
    const v = await ev.kept!.reader.view('src/caller.ts');
    assert.ok(v.ok && /retryCall\(3\)/.test(v.content));
    assert.ok(ev.kept!.root.includes(WORKTREE_PREFIX));
    await ev.kept!.dispose();
    assert.equal(r.removed.length, 2);
    assert.ok(!existsSync(ev.kept!.root));
    await ev.kept!.dispose(); // twice is fine
    assert.equal(r.removed.length, 2);
  } finally {
    r.done();
  }
});

test('B5b: without keep the worktree is removed as before and nothing is kept', T30, async () => {
  const r = rig({ files: FILES });
  try {
    const ev = await integrationEvidence(r.ports, { repo: 'acme/api', number: 7, diff: DIFF }, [], { ownership: 'own' });
    assert.equal(ev.kept, undefined);
    assert.equal(r.removed.length, 1);
  } finally {
    r.done();
  }
});

test('B5b: the kept session\'s checks are a closure over the worktree: the configured commands, run on request', T30, async () => {
  const r = rig({ files: FILES });
  let ran = 0;
  const real = r.ports.runChecks;
  r.ports.runChecks = async (c, root) => (ran++, real(c, root));
  try {
    const ev = await integrationEvidence(r.ports, { repo: 'acme/api', number: 7, diff: DIFF }, [], { ownership: 'foreign', keep: true });
    assert.equal(ran, 0);
    assert.ok(ev.kept?.runChecks, 'the closure exists (whether a session may call it is the hardline, in prSession.ts)');
    await ev.kept!.runChecks!();
    assert.equal(ran, 1);
    await ev.kept!.dispose();
  } finally {
    r.done();
  }
});

test('B5b: Warn on no-foreign-code-exec lets a foreign PR\'s install and checks run, with the amber line counted', T30, async () => {
  const { hardlines } = await import('../hardlines/index.js');
  const lines: string[] = [];
  hardlines.configure({ warn: () => ['no-foreign-code-exec'], trace: (l) => lines.push(l) });
  const r = rig({ files: FILES });
  try {
    const ev = await integrationEvidence(r.ports, { repo: 'acme/api', number: 7, diff: DIFF }, [], { ownership: 'foreign' });
    assert.equal(ev.checks?.ok, true, 'the checks ran');
    assert.equal(hardlines.warnCounts().get('no-foreign-code-exec'), 1);
    assert.ok(lines.some((l) => /AMBER no-foreign-code-exec/.test(l)));
  } finally {
    hardlines.reset();
    r.done();
  }
});

test('Review (N): two reviews of one repository at once each check out their OWN head (FETCH_HEAD is the checkout\'s one file); the fetch, add and remove go one at a time', async () => {
  const r = rig();
  try {
    let fetchHead = '';
    let inside = 0;
    let most = 0;
    const sha = (n: number) => String(n).repeat(40).slice(0, 40).replace(/[^0-9a-f]/g, 'c');
    const ports: IntegrationPorts = {
      ...r.ports,
      git: async (cwd, args) => {
        inside++;
        most = Math.max(most, inside);
        await new Promise((res) => setTimeout(res, 3));
        inside--;
        if (args[0] === 'fetch') fetchHead = sha(Number(/refs\/pull\/(\d+)\/head/.exec(args[2]!)![1]));
        return args[0] === 'rev-parse' ? { code: 0, stdout: `${fetchHead}\n`, stderr: '' } : r.ports.git(cwd, args);
      },
    };
    const prs: ReviewPr[] = [7, 8, 9].map((number) => ({ repo: 'ghe.example.test/acme/api', number, diff: DIFF }));
    const made = await Promise.all(prs.map((pr) => prepareWorktree(ports, pr)));
    assert.deepEqual(made.map((m) => (m.ok ? m.worktree.sha : m.reason)), [sha(7), sha(8), sha(9)], 'each review got its own pull request\'s head');
    assert.equal(most, 1, 'never two git writes on the one checkout at once');
    await Promise.all(made.map((m) => (m.ok ? m.worktree.dispose() : undefined)));
    assert.equal(most, 1);
  } finally {
    r.done();
  }
});
