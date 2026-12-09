// C1 M2: discovery over a real parent folder of real checkouts, and the pick step (single, multi, tie as a gate question, fallback, stop).
// The field: a workspace folder holding about 20 checkouts, itself not a repo.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createApprovalPort } from '../../autonomy/approvals.js';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import { FakeUi } from '../fakePorts.js';
import { GateRegistry, type GateAnswer } from './gates.js';
import { discoverCheckouts, MAX_CHECKOUTS } from './repoDiscover.js';
import { gateAsk, pickRepos, type PickDeps } from './repoPick.js';

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
}

function checkout(parent: string, rel: string, remote?: string): string {
  const dir = join(parent, ...rel.split('/'));
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  if (remote) git(dir, 'remote', 'add', 'origin', remote);
  return dir;
}

/** A parent folder (not a repo) with three child checkouts, SSH remotes on a GHE host. */
function parentWithThree(): { parent: string; paths: Record<string, string>; done: () => void } {
  const parent = mkdtempSync(join(tmpdir(), 'jobs-c1-parent-'));
  const paths = {
    api: checkout(parent, 'widget-api', 'git@ghe.example.test:acme/widget-api.git'),
    ui: checkout(parent, 'widget-ui', 'git@ghe.example.test:acme/widget-ui.git'),
    billing: checkout(parent, 'billing-service', 'git@ghe.example.test:acme/billing-service.git'),
  };
  return { parent, paths, done: () => rmSync(parent, { recursive: true, force: true }) };
}

function deps(parent: string, ticket: { title: string; description?: string; labels?: string[] }, over: Partial<PickDeps> = {}): PickDeps & { traced: string[]; asked: Parameters<PickDeps['ask']>[0][] } {
  const traced: string[] = [];
  const asked: Parameters<PickDeps['ask']>[0][] = [];
  return {
    key: 'ABC-1',
    discover: () => discoverCheckouts({ folders: [parent], routing: [] }, new NodeCommandRunner()),
    getTicket: async () => ticket,
    pastRepos: async () => [],
    exists: async () => false,
    ask: async (q) => (asked.push(q), { action: 'decline' } as GateAnswer),
    trace: (l) => traced.push(l),
    ...over,
    traced,
    asked,
  };
}

test('discovery: a parent folder with 3 child checkouts finds all three, named by their remotes (host ignored)', async () => {
  const w = parentWithThree();
  try {
    const found = await discoverCheckouts({ folders: [w.parent], routing: [] }, new NodeCommandRunner());
    assert.deepEqual(found.map((c) => c.name).sort(), ['acme/billing-service', 'acme/widget-api', 'acme/widget-ui']);
    assert.ok(found.every((c) => c.where === 'child' && !c.isWorkspace));
    assert.equal(found.find((c) => c.name === 'acme/widget-api')!.ghName, 'ghe.example.test/acme/widget-api');
  } finally {
    w.done();
  }
});

test('discovery: two levels down, a plain folder in between; node_modules and dot folders are skipped; a checkout without a remote is named by its folder', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'jobs-c1-deep-'));
  try {
    checkout(parent, 'team/inner-repo', 'https://ghe.example.test/acme/inner-repo.git');
    checkout(parent, 'node_modules/ignored');
    checkout(parent, '.hidden/ignored2');
    checkout(parent, 'scratch');
    checkout(parent, 'a/b/too-deep');
    const found = await discoverCheckouts({ folders: [parent], routing: [] }, new NodeCommandRunner());
    assert.deepEqual(found.map((c) => c.name).sort(), ['acme/inner-repo', 'scratch']);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('discovery: the workspace folder that IS a checkout is the workspace candidate; configured repos match by remote name and by path', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'jobs-c1-ws-'));
  let farRoot: string | undefined;
  try {
    const ws = checkout(parent, 'main-app', 'git@ghe.example.test:acme/main-app.git');
    const other = checkout(parent, 'other', 'git@ghe.example.test:acme/other-lib.git');
    const farParent = mkdtempSync(join(tmpdir(), 'jobs-c1-far-'));
    farRoot = farParent;
    const far = checkout(farParent, 'far', 'git@ghe.example.test:acme/far.git');
    const found = await discoverCheckouts({ folders: [ws], routing: [{ name: 'acme/other-lib', path: other }, { name: 'acme/far', path: far }, { name: 'ghe.example.test/acme/ghost' }], defaultRepo: 'acme/main-app' }, new NodeCommandRunner());
    assert.deepEqual(found.map((c) => c.name).sort(), ['acme/far', 'acme/main-app', 'acme/other-lib']);
    const by = (n: string) => found.find((c) => c.name === n)!;
    assert.equal(by('acme/main-app').isWorkspace, true);
    assert.equal(by('acme/main-app').isDefault, true);
    assert.equal(by('acme/other-lib').configured, true);
    assert.equal(by('acme/far').configured, true);
    assert.ok(!found.some((c) => /ghost/.test(c.name)), 'a configured name with no local checkout is never invented');
  } finally {
    rmSync(parent, { recursive: true, force: true });
    if (farRoot) rmSync(farRoot, { recursive: true, force: true });
  }
});

test('discovery is bounded', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'jobs-c1-many-'));
  try {
    for (let i = 0; i < MAX_CHECKOUTS + 5; i++) {
      const d = join(parent, `r${String(i).padStart(3, '0')}`);
      mkdirSync(join(d, '.git'), { recursive: true });
    }
    const found = await discoverCheckouts({ folders: [parent], routing: [] }, new NodeCommandRunner());
    assert.equal(found.length, MAX_CHECKOUTS);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('pick: a ticket that names one repo works in that checkout, with no question', async () => {
  const w = parentWithThree();
  try {
    const d = deps(w.parent, { title: 'billing-service: round the invoice total' });
    const r = await pickRepos(d);
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.deepEqual(r.checkouts.map((c) => c.path), [resolve(w.paths.billing)]);
    assert.equal(r.how, 'single');
    assert.equal(r.repoName, 'ghe.example.test/acme/billing-service');
    assert.equal(d.asked.length, 0);
    assert.ok(d.traced.some((l) => /repo: single -> acme\/billing-service/.test(l)));
  } finally {
    w.done();
  }
});

test('pick: a ticket that names two repos is a multi-repo run, primary first', async () => {
  const w = parentWithThree();
  try {
    const r = await pickRepos(deps(w.parent, { title: 'Show the health check', description: 'Backend in widget-api, screen in widget-ui.' }));
    assert.ok(r.ok);
    if (r.ok) {
      assert.equal(r.how, 'multi');
      assert.deepEqual(r.checkouts.map((c) => c.name).sort(), ['acme/widget-api', 'acme/widget-ui']);
    }
  } finally {
    w.done();
  }
});

test('pick: a tie asks ONE question listing the candidates; the answer picks one or more', async () => {
  const w = parentWithThree();
  try {
    const exists = async (at: string, rel: string): Promise<boolean> => rel === 'src/health.ts' && (at === resolve(w.paths.api) || at === resolve(w.paths.ui));
    const one = deps(w.parent, { title: 'Fix the health endpoint', description: 'It lives in src/health.ts' }, { exists, ask: async (q) => (one.asked.push(q), { action: 'approve-subset', repos: ['acme/widget-ui'] }) });
    const r1 = await pickRepos(one);
    assert.equal(one.asked.length, 1);
    assert.deepEqual(one.asked[0]!.repos.map((x) => x.repo).sort(), ['acme/widget-api', 'acme/widget-ui']);
    assert.match(one.asked[0]!.detail, /src\/health\.ts exists here/);
    assert.ok(r1.ok && r1.checkouts.length === 1 && r1.checkouts[0]!.name === 'acme/widget-ui' && r1.how === 'ask');

    const both = deps(w.parent, { title: 'Fix the health endpoint', description: 'src/health.ts' }, { exists, ask: async () => ({ action: 'approve-subset', repos: ['acme/widget-api', 'acme/widget-ui'] }) });
    const r2 = await pickRepos(both);
    assert.ok(r2.ok && r2.checkouts.length === 2);

    const first = deps(w.parent, { title: 'Fix the health endpoint', description: 'src/health.ts' }, { exists, ask: async () => ({ action: 'approve' }) });
    const r3 = await pickRepos(first);
    assert.ok(r3.ok && r3.checkouts.length === 1 && r3.checkouts[0]!.name === 'acme/widget-api', 'approve takes the first listed');

    const no = await pickRepos(deps(w.parent, { title: 'Fix the health endpoint', description: 'src/health.ts' }, { exists }));
    assert.ok(!no.ok);
    if (!no.ok) assert.match(no.reason, /did not choose a repository/);
  } finally {
    w.done();
  }
});

test('pick: a tie answered "in chat" through the approval port and the gate registry', async () => {
  const w = parentWithThree();
  try {
    const gates = new GateRegistry();
    const pending: string[] = [];
    const port = createApprovalPort({
      ask: async (_t, _d, _l, allowChat) => (allowChat ? 'chat' : true),
      gates,
      openChat: (g) => void pending.push(g.gateId),
      autonomous: () => true, // even autonomous mode does not choose
      allowPushAndPr: () => false,
    });
    const ui = port.ui(new FakeUi());
    const exists = async (_at: string, rel: string): Promise<boolean> => rel === 'src/health.ts';
    const run = pickRepos(deps(w.parent, { title: 'Fix the health endpoint', description: 'src/health.ts' }, { exists, ask: gateAsk(ui, 'ABC-1', 'pick-1') }));
    // waits for the question (up to 10 s) instead of a fixed 400 ms, which flaked under a loaded parallel gate.
    for (let t = 0; t < 200 && gates.pending().length === 0; t++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(gates.pending().length, 1, 'one question');
    const g = gates.pending()[0]!;
    assert.equal(g.step, 'repo');
    assert.equal(g.key, 'ABC-1');
    assert.equal(g.repos.length, 3);
    assert.ok(g.repos.every((x) => x.files.length > 0));
    assert.equal(pending.length, 1, 'the chat was opened');
    assert.equal(gates.answer('pick-1', g.gateId, { action: 'revise', instructions: 'x' }).ok, false, 'a revision means nothing before a repo is chosen');
    const done = gates.answer('pick-1', g.gateId, { action: 'approve-subset', repos: ['acme/billing-service'] });
    assert.ok(done.ok);
    const r = await run;
    assert.ok(r.ok && r.checkouts.map((c) => c.name).join() === 'acme/billing-service');
  } finally {
    w.done();
  }
});

test('pick: nothing matching uses the configured repos (jobs.repo), without a question', async () => {
  const w = parentWithThree();
  try {
    const d = deps(w.parent, { title: 'Something unrelated' }, { discover: () => discoverCheckouts({ folders: [w.parent], routing: [], defaultRepo: 'acme/widget-ui' }, new NodeCommandRunner()), defaultRepo: 'acme/widget-ui' });
    const r = await pickRepos(d);
    assert.ok(r.ok);
    if (r.ok) {
      assert.equal(r.how, 'fallback');
      assert.deepEqual(r.checkouts.map((c) => c.name), ['acme/widget-ui']);
      assert.equal(r.repoName, 'acme/widget-ui');
    }
    assert.equal(d.asked.length, 0);
  } finally {
    w.done();
  }
});

test('pick: a folder that is not a repo and holds none is a clear stop, not "detached"', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'jobs-c1-empty-'));
  try {
    mkdirSync(join(empty, 'docs'));
    writeFileSync(join(empty, 'docs', 'a.md'), 'x');
    const d = deps(empty, { title: 'widget-api: anything' });
    const r = await pickRepos(d);
    assert.ok(!r.ok);
    if (!r.ok) {
      assert.match(r.reason, /No git checkout was found/);
      assert.doesNotMatch(r.reason, /detached/);
    }
    assert.equal(d.asked.length, 0);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test('pick: the research step runs first; its comment names the repo, and its text is handed on', async () => {
  const w = parentWithThree();
  try {
    const source = { id: 'jira-comments', gather: async () => [{ source: 'jira-comments' as const, title: 'Comment by A. Person', text: 'This is a widget-ui problem.', flags: [] }] };
    const d = deps(w.parent, { title: 'Fix the spacing' }, { research: { sources: () => [source] } });
    const r = await pickRepos(d);
    assert.ok(r.ok);
    if (r.ok) {
      assert.deepEqual(r.checkouts.map((c) => c.name), ['acme/widget-ui']);
      assert.match(r.research ?? '', /widget-ui problem/);
    }
  } finally {
    w.done();
  }
});

test('pick: past tickets come from the archive blocks through the setup record', async () => {
  const w = parentWithThree();
  try {
    const source = {
      id: 'archive',
      gather: async () => [
        { source: 'archive' as const, title: 'Archive: ABC-7 invoices', text: 'rounding', ref: 'ABC-7', flags: [] },
        { source: 'archive' as const, title: 'Archive: ABC-8 invoices', text: 'rounding', ref: 'ABC-8', flags: [] },
      ],
    };
    const r = await pickRepos(deps(w.parent, { title: 'Fix rounding' }, { research: { sources: () => [source] }, pastRepos: async () => ['acme/billing-service'] }));
    assert.ok(r.ok);
    if (r.ok) assert.deepEqual(r.checkouts.map((c) => c.name), ['acme/billing-service']);
  } finally {
    w.done();
  }
});

test('A whole-ticket takeover works in every repository of its PRs and branches: no deduction, no question; a missing one is named', async () => {
  const w = parentWithThree();
  try {
    const d = deps(w.parent, { title: 'Something about the api only' }, { required: () => ['acme/widget-ui', 'acme/billing-service', 'acme/not-here'] });
    const r = await pickRepos(d);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual(r.checkouts.map((c) => c.name), ['acme/widget-ui', 'acme/billing-service']);
    assert.equal(r.how, 'multi');
    assert.equal(d.asked.length, 0, 'nothing asked');
    assert.ok(d.traced.some((l) => /takeover: not checked out here, so not part of this run: acme\/not-here/.test(l)));
    assert.ok(d.traced.some((l) => /repo: takeover -> acme\/widget-ui, acme\/billing-service/.test(l)));
  } finally {
    w.done();
  }
});

test('A pinned repository (a re-plan or adopted work named it) is the run\'s, with no deduction and no question, ahead of what the ticket says', async () => {
  const { reposNamedIn, matchCheckouts } = await import('./repoPick.js');
  const co = (name: string): import('./repoDeduce.js').Checkout => ({ path: `/w/${name.split('/').pop()}`, name, key: name, ghName: `ghe.example.test/${name}`, where: 'child' });
  const all = [co('acme/acme-admin'), co('acme/acme-app'), co('acme/api')];
  const d = deps('/unused', { title: '[Cockpit] permissions reflect in acme-admin' }, { discover: async () => all, pinned: () => ['acme-app'] });
  const r = await pickRepos(d);
  assert.ok(r.ok);
  assert.deepEqual(r.checkouts.map((c) => c.name), ['acme/acme-app']);
  assert.equal(d.asked.length, 0);
  assert.ok(d.traced.some((l) => /repo: pinned -> acme\/acme-app/.test(l)), d.traced.join('\n'));
  assert.deepEqual(matchCheckouts(all, ['ghe.example.test/acme/api', 'nowhere']).missing, ['nowhere']);
  // The words of a re-plan: the repositories they name, in order; one they turn away from is not; a short one-word name only as owner/name.
  assert.deepEqual(reposNamedIn('Re-Plan taking into account acme-app, not acme-admin', all).map((c) => c.name), ['acme/acme-app']);
  assert.deepEqual(reposNamedIn('fix it in acme_app and acme admin', all).map((c) => c.name), ['acme/acme-app', 'acme/acme-admin']);
  assert.deepEqual(reposNamedIn('the api is slow', all), []);
  assert.deepEqual(reposNamedIn('move it to acme/api', all).map((c) => c.name), ['acme/api']);
});

test('A resumed run stays in the repository of its worktree, with no deduction, even when its research found nothing; a pin still wins', async () => {
  const co = (name: string): import('./repoDeduce.js').Checkout => ({ path: `/w/${name.split('/').pop()}`, name, key: name, ghName: `ghe.example.test/${name}`, where: 'child', configured: true });
  const all = [co('acme/acme-app'), co('acme/api'), co('acme/web')];
  const d = deps('/unused', { title: 'Back from the cart view' }, { discover: async () => all, worked: () => ['ghe.example.test/acme/acme-app'] });
  const r = await pickRepos(d);
  assert.ok(r.ok);
  assert.deepEqual(r.checkouts.map((c) => c.name), ['acme/acme-app']);
  assert.equal(d.asked.length, 0);
  assert.ok(d.traced.some((l) => /repo: resumed -> acme\/acme-app/.test(l)), d.traced.join('\n'));
  const pinned = await pickRepos(deps('/unused', { title: 't' }, { discover: async () => all, worked: () => ['acme/acme-app'], pinned: () => ['acme/api'] }));
  assert.ok(pinned.ok && pinned.checkouts[0]!.name === 'acme/api', 'a re-plan that pinned another repository wins over the old worktree');
});

// ---- 2.5.0 F1a (REVIEW S5): a stale worktree cannot take a run ----

test('S5: a recorded worktree (worked) cannot outrank a takeover\'s exact repositories (required)', async () => {
  const co = (name: string): import('./repoDeduce.js').Checkout => ({ path: `/w/${name.split('/').pop()}`, name, key: name, ghName: `ghe.example.test/${name}`, where: 'child', configured: true });
  const all = [co('acme/acme-app'), co('acme/api'), co('acme/web')];
  const d = deps('/unused', { title: 'Back from the cart view' }, { discover: async () => all, worked: () => ['acme/acme-app'], required: () => ['acme/api'] });
  const r = await pickRepos(d);
  assert.ok(r.ok);
  assert.deepEqual(r.checkouts.map((c) => c.name), ['acme/api'], 'the takeover\'s repository wins over a stale worktree');
});

test('S5: only a worktree that still exists and is on the ticket\'s own branch counts as "worked"', async () => {
  const { liveWorktreeRepos } = await import('./repoPick.js');
  const worktrees = { 'acme/acme-app': '/wt/app', 'acme/api': '/wt/api', 'acme/web': '/wt/web', 'acme/gone': '/wt/gone' };
  const branches: Record<string, string> = { '/wt/app': 'feature/ABC-1-fix', '/wt/api': 'main', '/wt/web': 'feature/ABC-12-other', '/wt/gone': 'feature/ABC-1-x' };
  const live = await liveWorktreeRepos(worktrees, 'ABC-1', { exists: async (p) => p !== '/wt/gone', branchOf: async (p) => branches[p] });
  assert.deepEqual(live, ['acme/acme-app'], 'another branch, another ticket\'s branch and a missing folder are all stale');
});
