import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import { commitFiles, git, initRepo } from './world/gitKit.js';
import { researchRefusalFor } from '../../live/allowList.js';
import { applyRepoAnswer, guardedRemove, pathInside, repoQuestion, resolveRepos, ResearchWorkspace, type KnownRepo } from './codeAccess.js';
import { ReadGit, ResearchRunner } from './gitRead.js';

const A = { name: 'Dana', email: 'dana@example.test' };
const scratch = (): string => mkdtempSync(join(os.tmpdir(), 'jobs-ca-test-'));

/** An origin (bare), and the PO's own checkout of it, on a feature branch with an uncommitted change. */
function fixture(): { base: string; origin: string; checkout: string; tip: () => string } {
  const base = scratch();
  const seed = join(base, 'seed');
  initRepo(seed);
  commitFiles(seed, { 'src/a.ts': 'export const a = 1;\n' }, 'SHOP-1 first', A, '2026-01-01T10:00:00+00:00');
  const origin = join(base, 'origin.git');
  git(base, ['clone', '-q', '--bare', seed, origin]);
  const checkout = join(base, 'po-checkout');
  git(base, ['clone', '-q', origin, checkout]);
  git(checkout, ['config', 'user.name', 'PO']);
  git(checkout, ['config', 'user.email', 'po@example.test']);
  git(checkout, ['switch', '-q', '-c', 'my-work']);
  writeFileSync(join(checkout, 'src', 'a.ts'), 'export const a = 2; // my unsaved idea\n');
  return { base, origin, checkout, tip: () => git(seed, ['rev-parse', 'HEAD']).trim() };
}

describe('research allow-list: read shapes only', () => {
  it('allows the read shapes research uses', () => {
    const ok: [string, string[]][] = [
      ['git', ['fetch', 'origin']],
      ['git', ['worktree', 'add', '--detach', 'C:\\Temp\\jobs-research-x\\shop-1', 'origin/main']],
      ['git', ['worktree', 'remove', 'C:\\Temp\\jobs-research-x\\shop-1']],
      ['git', ['clone', '--filter=blob:none', '--single-branch', '--branch', 'main', '--', 'https://git.example.test/acme/shop.git', '/tmp/x/shop']],
      ['git', ['grep', '-n', '-I', '-i', '-F', '-e', 'postcode']],
      ['git', ['grep', '-n', '-I', '-i', '-E', '-e', 'gift[ _-]?card']],
      ['git', ['blame', '--porcelain', '-L', '10,20', '--', 'src/a.ts']],
      ['git', ['log', '--follow', '-n', '5', '--format=%H%x1f%an%x1f%aI%x1f%s%x1f%b%x1e', '--', 'src/a.ts']],
      ['git', ['log', '-s', '--format=%H%x1f%an%x1f%aI%x1f%s%x1f%b%x1e', '-n', '5', '-L10,20:src/a.ts']],
      ['git', ['cat-file', '-e', 'abcdef1234567^{commit}']],
      ['gh', ['pr', 'list', '--search', 'a'.repeat(40), '--state', 'merged', '--json', 'number,title,headRefName,url', '--limit', '3']],
    ];
    for (const [c, a] of ok) assert.equal(researchRefusalFor(c, a), undefined, `${c} ${a.join(' ')}`);
  });

  it('refuses every write shape, and what is not a plain argument', () => {
    const bad: [string, string[]][] = [
      ['git', ['commit', '-m', 'x']],
      ['git', ['push', '-u', 'origin', 'feature']],
      ['git', ['push', '--force']],
      ['git', ['switch', 'main']],
      ['git', ['checkout', 'main']],
      ['git', ['reset', '--hard']],
      ['git', ['merge', 'origin/main']],
      ['git', ['stash']],
      ['git', ['pull', '--ff-only']],
      ['git', ['add', '-A']],
      ['git', ['worktree', 'remove', '--force', 'C:\\x']],
      ['git', ['worktree', 'add', '-b', 'new', 'C:\\x', 'origin/main']],
      ['git', ['-c', 'core.hooksPath=x', 'fetch', 'origin']],
      ['git', ['-C', '..', 'fetch', 'origin']],
      ['git', ['clone', '--shallow-since=2020', '--', 'https://x.test/a.git', '/tmp/x']],
      ['git', ['clone', '--filter=blob:none', '--single-branch', '--branch', 'main', '--', 'ext::sh -c touch% /tmp/pwn', '/tmp/x']],
      ['git', ['grep', '-n', '-I', '-i', '-F', '-e', '--open-files-in-pager=calc']],
      ['git', ['log', '-p']],
      ['git', ['config', 'user.name', 'x']],
      ['git', ['remote', 'add', 'x', 'y']],
      ['git', ['blame', '--porcelain', '-L', '1,2', '--', '../outside']],
      ['gh', ['pr', 'merge', '1']],
      ['gh', ['pr', 'create']],
      ['gh', ['api', '-X', 'POST', 'repos/a/b/issues']],
      ['gh', ['pr', 'list', '--search', 'a'.repeat(40), '--state', 'merged', '--json', 'number,title,headRefName,url', '--limit', '3', '--web']],
      ['rm', ['-rf', '/']],
    ];
    for (const [c, a] of bad) assert.ok(researchRefusalFor(c, a), `${c} ${a.join(' ')} must be refused`);
  });

  it('the research runner throws before starting a process for a write shape', async () => {
    let started = 0;
    const inner = {
      run: async () => {
        started++;
        return { code: 0, stdout: '', stderr: '' };
      },
    };
    const r = new ResearchRunner(inner);
    await assert.rejects(() => r.run('git', ['push', 'origin', 'main']), /refused/);
    await assert.rejects(() => r.run('git', ['commit', '-m', 'x']), /refused/);
    assert.equal(started, 0);
    await r.run('git', ['fetch', 'origin']);
    assert.equal(started, 1);
  });
});

describe('ResearchWorkspace: a temporary read-only worktree beside the PO checkout', () => {
  it('reads origin/main without touching the checkout, its branch or its unsaved change; removes everything after', async () => {
    const f = fixture();
    try {
      const status = (): string => git(f.checkout, ['status', '--porcelain']) + git(f.checkout, ['rev-parse', '--abbrev-ref', 'HEAD']) + git(f.checkout, ['rev-parse', 'HEAD']) + git(f.checkout, ['branch', '--list']);
      const before = status();
      const logs: string[] = [];
      const ws = new ResearchWorkspace({ runner: new NodeCommandRunner(), log: (l) => logs.push(l) });
      const repo = await ws.open({ name: 'acme/shop', checkout: f.checkout }, { refresh: true });
      assert.equal(repo.how, 'worktree');
      assert.equal(repo.sha, f.tip());
      assert.match(await repo.git.git(['show', `${repo.sha}:src/a.ts`]), /a = 1/, 'the main copy, not the unsaved edit');
      assert.equal(status(), before, 'the PO checkout is exactly as it was');
      assert.ok(existsSync(join(repo.root, 'src', 'a.ts')));
      assert.ok(logs.some((l) => l.includes('temp root')), 'the temp root is logged');
      const root = await ws.tempRoot();
      assert.ok(pathInside(repo.root, root));
      const left = await ws.closeAll();
      assert.deepEqual(left, []);
      assert.equal(existsSync(root), false, 'the temp root is gone');
      assert.equal(status(), before, 'still untouched after removal');
      assert.equal(git(f.checkout, ['worktree', 'list']).trim().split('\n').length, 1, 'git forgot the worktree');
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it('fetches only when told to: with Sync off it reads the last copy and says so; with it on it sees the new commit', async () => {
    const f = fixture();
    try {
      const seed = join(f.base, 'seed');
      const newTip = commitFiles(seed, { 'src/b.ts': 'export const b = 1;\n' }, 'SHOP-2 more', A, '2026-01-02T10:00:00+00:00');
      git(seed, ['push', '-q', f.origin, 'HEAD:main']);
      const ws = new ResearchWorkspace({ runner: new NodeCommandRunner() });
      const stale = await ws.open({ name: 'acme/shop', checkout: f.checkout }, { refresh: false });
      assert.notEqual(stale.sha, newTip);
      assert.match(stale.note ?? '', /not fetched/);
      await ws.closeAll();
      const ws2 = new ResearchWorkspace({ runner: new NodeCommandRunner() });
      const fresh = await ws2.open({ name: 'acme/shop', checkout: f.checkout }, { refresh: true });
      assert.equal(fresh.sha, newTip);
      assert.equal(fresh.note, undefined);
      await ws2.closeAll();
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it('with no checkout it makes a BLOBLESS clone, not a shallow one, and removes it', async () => {
    const f = fixture();
    try {
      const seed = join(f.base, 'seed');
      commitFiles(seed, { 'src/c.ts': 'export const c = 1;\n' }, 'SHOP-3 third', A, '2026-01-03T10:00:00+00:00');
      git(seed, ['push', '-q', f.origin, 'HEAD:main']);
      const ws = new ResearchWorkspace({ runner: new NodeCommandRunner() });
      const repo = await ws.open({ name: 'acme/shop', remote: `file://${f.origin.replace(/\\/g, '/')}` }, { refresh: true });
      assert.equal(repo.how, 'clone');
      assert.equal(git(repo.root, ['config', 'remote.origin.partialclonefilter']).trim(), 'blob:none');
      assert.equal(existsSync(join(repo.root, '.git', 'shallow')), false, 'full history, never shallow');
      assert.equal(git(repo.root, ['rev-list', '--count', 'HEAD']).trim(), '2');
      const root = await ws.tempRoot();
      assert.deepEqual(await ws.closeAll(), []);
      assert.equal(existsSync(root), false);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it('a master repository with no origin/HEAD is read, from a checkout and from a clone', async () => {
    const base = scratch();
    try {
      const seed = join(base, 'seed');
      initRepo(seed);
      git(seed, ['branch', '-m', 'master']);
      commitFiles(seed, { 'x.txt': 'x' }, 'init', A, '2026-01-01T10:00:00+00:00');
      const origin = join(base, 'origin.git');
      git(base, ['clone', '-q', '--bare', seed, origin]);
      const checkout = join(base, 'co');
      git(base, ['clone', '-q', origin, checkout]);
      git(checkout, ['remote', 'set-head', 'origin', '-d']);
      const ws = new ResearchWorkspace({ runner: new NodeCommandRunner() });
      const tip = git(seed, ['rev-parse', 'HEAD']).trim();
      assert.equal((await ws.open({ name: 'co', checkout }, { refresh: false })).sha, tip);
      assert.equal((await ws.open({ name: 'acme/co', remote: `file://${origin.replace(/\\/g, '/')}` }, { refresh: false })).sha, tip);
      assert.deepEqual(await ws.closeAll(), []);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('a checkout without origin/<default> is an error in words, and a repo with neither checkout nor address is too', async () => {
    const base = scratch();
    try {
      const lone = join(base, 'lone');
      initRepo(lone);
      commitFiles(lone, { 'x.txt': 'x' }, 'init', A, '2026-01-01T10:00:00+00:00');
      const ws = new ResearchWorkspace({ runner: new NodeCommandRunner() });
      await assert.rejects(() => ws.open({ name: 'lone', checkout: lone }, { refresh: false }), /origin\/main is not in/);
      await assert.rejects(() => ws.open({ name: 'nowhere' }, { refresh: false }), /no local checkout and no address/);
      await ws.closeAll();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('guardedRemove', () => {
  it('never follows a junction or symlink: the target outside survives', async () => {
    const base = scratch();
    try {
      const sentinel = join(base, 'precious');
      mkdirSync(sentinel);
      writeFileSync(join(sentinel, 'keep.txt'), 'do not delete');
      const root = join(base, 'jobs-research-x');
      mkdirSync(join(root, 'repo', 'deep'), { recursive: true });
      writeFileSync(join(root, 'repo', 'deep', 'f.txt'), 'f');
      symlinkSync(sentinel, join(root, 'repo', 'link'), 'junction');
      const r = await guardedRemove(root, root);
      assert.equal(r.removed, true);
      assert.equal(existsSync(root), false);
      assert.equal(existsSync(join(sentinel, 'keep.txt')), true, 'the folder the junction pointed at is untouched');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('refuses a path outside the root, and the root`s parent', async () => {
    const base = scratch();
    try {
      const root = join(base, 'jobs-research-x');
      mkdirSync(root);
      const other = join(base, 'other');
      mkdirSync(other);
      assert.equal((await guardedRemove(other, root)).removed, false);
      assert.equal((await guardedRemove(base, root)).removed, false);
      assert.equal((await guardedRemove(join(root, '..', 'other'), root)).removed, false);
      assert.ok(existsSync(other) && existsSync(base));
      assert.equal(readdirSync(base).length, 2);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('which repository: one business question, remembered', () => {
  const web: KnownRepo = { name: 'acme/shop-web', checkout: 'C:\\code\\shop-web' };
  const api: KnownRepo = { name: 'acme/shop-api', remote: 'https://git.example.test/acme/shop-api.git' };
  const t = (title: string, description = '') => ({ key: 'SHOP-47', title, description });

  it('one known repo is used; none says how to add one', async () => {
    assert.equal((await resolveRepos({ project: 'SHOP', ticket: t('x'), known: [web] })).kind, 'repos');
    const none = await resolveRepos({ project: 'SHOP', ticket: t('x'), known: [] });
    assert.equal(none.kind, 'none');
  });

  it('a ticket that names one repo picks it', async () => {
    const r = await resolveRepos({ project: 'SHOP', ticket: t('Postcode check in shop-web'), known: [web, api] });
    assert.equal(r.kind, 'repos');
    if (r.kind === 'repos') assert.deepEqual(r.repos.map((x) => x.name), ['acme/shop-web']);
  });

  it('an unclear ticket asks ONE plain question with the repos as options, and the answer is remembered per project', async () => {
    const store = new Map<string, string[]>();
    const memory = { get: (p: string) => store.get(p), set: (p: string, r: string[]) => void store.set(p, r) };
    const r = await resolveRepos({ project: 'SHOP', ticket: t('Postcode check before payment'), known: [web, api], memory });
    assert.equal(r.kind, 'ask');
    if (r.kind !== 'ask') return;
    assert.equal(r.question, 'Which product does SHOP change: shop-web, shop-api, both?');
    assert.deepEqual(r.options, ['shop-web', 'shop-api', 'both']);
    assert.equal(repoQuestion('SHOP', ['acme/shop-web']), 'Which product does SHOP change: shop-web?');
    const picked = applyRepoAnswer('SHOP', 'both', [web, api], memory);
    assert.equal(picked.length, 2);
    const again = await resolveRepos({ project: 'SHOP', ticket: t('Postcode check before payment'), known: [web, api], memory });
    assert.equal(again.kind, 'repos');
    assert.equal(applyRepoAnswer('SHOP', 'nonsense', [web, api], memory).length, 0, 'an answer that is not an option picks nothing');
  });
});

describe('ReadGit', () => {
  it('commitExists is false for a made-up sha and true for a real one', async () => {
    const base = scratch();
    try {
      initRepo(base);
      const sha = commitFiles(base, { 'a.txt': 'a' }, 'SHOP-9 a', A, '2026-01-01T10:00:00+00:00');
      const g = new ReadGit(new ResearchRunner(new NodeCommandRunner()), base);
      assert.equal(await g.commitExists(sha), true);
      assert.equal(await g.commitExists('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'), false);
      assert.equal(await g.commitExists('not-a-sha'), false);
      assert.equal((await g.commitInfo(sha))?.subject, 'SHOP-9 a');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
