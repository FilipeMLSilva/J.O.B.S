// C11 adapters: the allow-list's new shapes, local git facts, pull requests,
// the re-key command sequence, and the sidecar->extension handlers. Every
// assertion on a command is on the exact line.

import { mergeClickFromUi } from '../github/mergeConsent.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GuardedRunner, refusalFor } from '../live/allowList.js';
import { markWrite } from '../provenance/index.js';
import { RecordingRunner } from '../live/fakePorts.js';
import { FakePullRequests } from './fakePorts.js';
import { CheckoutRepoResolver, GitWorkspace, LocalGitInspector } from './git.js';
import { buildAdHocHandlers } from './handlers.js';
import { GhPullRequests } from './pullRequests.js';
import { executeRekey } from './rekey.js';

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const fail = (stderr: string) => ({ code: 1, stdout: '', stderr });

// ---------------------------------------------------------------- allow-list

test('the allow-list names the exact ad-hoc git shapes', () => {
  for (const args of [
    ['rev-parse', '--abbrev-ref', 'HEAD'],
    ['rev-parse', '--verify', '--quiet', 'refs/heads/jobs/task-0000-x'],
    ['switch', '-c', 'jobs/task-0000-x'],
    ['branch', '-m', 'jobs/task-0000-x', 'jobs/abc-1-x'],
    ['branch', '--set-upstream-to=origin/jobs/abc-1-x', 'jobs/abc-1-x'],
    ['fetch', 'origin'],
    ['push', '--set-upstream', 'origin', 'jobs/abc-1-x'],
    ['log', '--oneline', 'origin/main..jobs/abc-1-x'],
    ['diff', '--name-only', 'origin/main...jobs/abc-1-x'],
    ['diff', 'origin/main...jobs/abc-1-x'],
  ]) {
    assert.equal(refusalFor('git', args), undefined, `git ${args.join(' ')}`);
  }
});

test('force pushes, merges, resets, deletes and option-looking refs are refused', () => {
  for (const args of [
    ['push', '--force', 'origin', 'main'],
    ['push', '--set-upstream', 'origin', 'jobs/x', '--force'],
    ['push', 'origin', '--delete', 'jobs/x'],
    ['push'],
    ['merge', 'jobs/x'],
    ['reset', '--hard'],
    ['branch', '-D', 'jobs/x'],
    ['switch', '-c', '--orphan'],
    ['checkout', 'main'],
    ['diff', '--name-only', 'a..b..c'],
  ]) {
    assert.match(refusalFor('git', args) ?? '', /allow-list/, `git ${args.join(' ')}`);
  }
  assert.match(refusalFor('git', ['merge', 'x']) ?? '', /allow-list/);
});

test('gh gains pr list/create/edit and exactly one api call (a branch rename), merging only with the Merge click', () => {
  assert.equal(refusalFor('gh', ['pr', 'list', '--repo', 'o/r']), undefined);
  assert.equal(refusalFor('gh', ['pr', 'create', '--repo', 'o/r']), undefined);
  assert.equal(refusalFor('gh', ['pr', 'edit', '7', '--repo', 'o/r', '--title', 'x']), undefined);
  assert.equal(
    refusalFor('gh', ['api', '-X', 'POST', 'repos/o/r/branches/jobs%2Ftask-0000-x/rename', '-f', 'new_name=jobs/abc-1-x']),
    undefined,
  );
  assert.match(refusalFor('gh', ['api', '-X', 'DELETE', 'repos/o/r/git/refs/heads/main']) ?? '', /allow-list/);
  assert.match(refusalFor('gh', ['api', '-X', 'PUT', 'repos/o/r/pulls/1/merge']) ?? '', /merging is never allowed|allow-list/);
  // C2: a merge WITHOUT the person's click is refused, whatever its shape; the strict shape passes only with the click for that very PR.
  assert.match(refusalFor('gh', ['pr', 'merge', '1']) ?? '', /needs the person's click/);
  const sha = 'a'.repeat(40);
  const shape = ['pr', 'merge', '1', '--repo', 'o/r', '--squash', '--match-head-commit', sha];
  assert.match(refusalFor('gh', shape) ?? '', /needs the person's click/);
  const click = mergeClickFromUi({ repo: 'o/r', number: 1, headSha: sha }, 1);
  assert.equal(refusalFor('gh', shape, click), undefined);
  assert.ok(refusalFor('gh', ['pr', 'merge', '2', '--repo', 'o/r', '--squash', '--match-head-commit', sha], click), 'another PR');
  assert.ok(refusalFor('gh', [...shape, '--admin'], click), 'another shape');
});

// ------------------------------------------------------------ local git facts

test('the local inspector asks git for the branch, commits, files and diff against origin/<default>', async () => {
  const runner = new RecordingRunner((command, args) => {
    const line = [command, ...args].join(' ');
    if (line.startsWith('gh repo view')) return ok('main\n');
    if (line === 'git rev-parse --verify --quiet refs/heads/jobs/task-0000-x') return ok('abc\n');
    if (line.startsWith('git log')) return ok('a1b2c3d add limiter\nd4e5f6a more\n');
    if (line.startsWith('git diff --name-only')) return ok('src/limit.rs\ntests/limit_test.rs\n');
    if (line.startsWith('git diff ')) return ok('+fn limit() {}\n');
    return undefined;
  });
  const workspace = new GitWorkspace(runner, '/work');
  const git = new LocalGitInspector(runner, '/work', (repo) => workspace.defaultBranch(repo));

  assert.equal(await git.branchExists('o/r', 'jobs/task-0000-x'), true);
  assert.deepEqual(await git.commits('o/r', 'jobs/task-0000-x'), ['a1b2c3d add limiter', 'd4e5f6a more']);
  assert.deepEqual(await git.diffFiles('o/r', 'jobs/task-0000-x'), ['src/limit.rs', 'tests/limit_test.rs']);
  assert.equal(await git.diffContent('o/r', 'jobs/task-0000-x'), '+fn limit() {}\n');

  const defaultView = 'gh repo view o/r --json defaultBranchRef --jq .defaultBranchRef.name';
  assert.deepEqual(runner.lines, [
    'git rev-parse --verify --quiet refs/heads/jobs/task-0000-x',
    defaultView,
    'git log --oneline origin/main..jobs/task-0000-x',
    defaultView,
    'git diff --name-only origin/main...jobs/task-0000-x',
    defaultView,
    'git diff origin/main...jobs/task-0000-x',
  ]);
  assert.ok(runner.calls.every((c) => c.cwd === '/work'));
});

test('a missing branch is reported as absent, not as an error', async () => {
  const runner = new RecordingRunner(() => ({ code: 1, stdout: '', stderr: '' }));
  const git = new LocalGitInspector(runner, undefined, async () => 'main');
  assert.equal(await git.branchExists('o/r', 'jobs/nope'), false);
});

test('workspace git reads the current branch and creates a branch with switch -c', async () => {
  const runner = new RecordingRunner((command, args) => {
    if (args[0] === 'rev-parse') return ok('main\n');
    if (command === 'git' && args[0] === 'switch') return ok('');
    return undefined;
  });
  const workspace = new GitWorkspace(runner, '/work');
  assert.equal(await workspace.currentBranch(), 'main');
  await workspace.createBranch('jobs/task-0000-x');
  assert.deepEqual(runner.lines, ['git rev-parse --abbrev-ref HEAD', 'git switch -c jobs/task-0000-x']);
});

// ------------------------------------------------------------- pull requests

test('opening a PR pushes the branch plainly, then creates it with the given title', async () => {
  const runner = new RecordingRunner((command, args) => {
    if (command === 'git') return ok('');
    if (args[0] === 'pr' && args[1] === 'create') return ok('https://github.com/o/r/pull/12\n');
    return undefined;
  });
  const prs = new GhPullRequests(new GuardedRunner(runner), '/work');
  const { url } = await prs.open({ repo: 'o/r', branch: 'jobs/task-0000-x', base: 'main', title: '[TASK-0000] Add x', body: 'body', runId: 'adhoc-k1' });
  assert.equal(url, 'https://github.com/o/r/pull/12');
  assert.deepEqual(runner.lines, [
    'git push --set-upstream origin jobs/task-0000-x',
    `gh pr create --draft --repo o/r --head jobs/task-0000-x --base main --title [TASK-0000] Add x --body ${markWrite('body', 'adhoc-k1')}`,
  ]);
  assert.match(runner.calls[1].args.join(' '), /Written by J\.O\.B\.S — run adhoc-k1/, 'the PR body carries the provenance marker');
});

test('a failed push stops before any PR is created', async () => {
  const runner = new RecordingRunner(() => fail('rejected'));
  const prs = new GhPullRequests(runner, undefined);
  await assert.rejects(prs.open({ repo: 'o/r', branch: 'b', base: 'main', title: 't', body: 'x', runId: 'adhoc-k1' }), /git push failed/);
  assert.equal(runner.calls.length, 1);
});

test('finding a PR reads number, url and title for the head branch', async () => {
  const runner = new RecordingRunner(() => ok(JSON.stringify([{ number: 7, url: 'https://github.com/o/r/pull/7', title: '[TASK-0000] Add x' }])));
  const prs = new GhPullRequests(runner, undefined);
  assert.deepEqual(await prs.find('o/r', 'jobs/task-0000-x'), { number: 7, url: 'https://github.com/o/r/pull/7', title: '[TASK-0000] Add x' });
  assert.deepEqual(runner.lines, ['gh pr list --repo o/r --head jobs/task-0000-x --state open --json number,url,title --limit 1']);
  const none = new GhPullRequests(new RecordingRunner(() => ok('[]')), undefined);
  assert.equal(await none.find('o/r', 'b'), undefined);
});

// ------------------------------------------------------------------- re-key

const plan = {
  oldKey: 'TASK-0000',
  newKey: 'ABC-123',
  oldBranch: 'jobs/task-0000-add-limiter',
  newBranch: 'jobs/abc-123-add-limiter',
  newPrTitle: '[ABC-123] Add limiter',
};

test('re-keying with an open PR renames the remote branch, the local one, and retitles the PR (exact lines, all on the allow-list)', async () => {
  const inner = new RecordingRunner(() => ok(''));
  const guarded = new GuardedRunner(inner);
  const result = await executeRekey(
    guarded,
    '/work',
    'o/r',
    plan,
    { number: 7, url: 'https://github.com/o/r/pull/7', title: '[TASK-0000] Add limiter' },
    new GhPullRequests(guarded, '/work'),
  );
  const expected = [
    'gh api -X POST repos/o/r/branches/jobs%2Ftask-0000-add-limiter/rename -f new_name=jobs/abc-123-add-limiter',
    'git branch -m jobs/task-0000-add-limiter jobs/abc-123-add-limiter',
    'git fetch origin',
    'git branch --set-upstream-to=origin/jobs/abc-123-add-limiter jobs/abc-123-add-limiter',
    'gh pr edit 7 --repo o/r --title [ABC-123] Add limiter',
  ];
  assert.deepEqual(inner.lines, expected);
  assert.deepEqual(result.commands, expected);
});

test('re-keying with no PR only renames the local branch', async () => {
  const inner = new RecordingRunner(() => ok(''));
  await executeRekey(new GuardedRunner(inner), undefined, 'o/r', plan, undefined, new FakePullRequests());
  assert.deepEqual(inner.lines, ['git branch -m jobs/task-0000-add-limiter jobs/abc-123-add-limiter']);
});

test('a failing re-key step stops and says what was already done', async () => {
  const runner = new RecordingRunner((command, args) => (command === 'git' && args[0] === 'fetch' ? fail('no network') : ok('')));
  await assert.rejects(
    executeRekey(runner, undefined, 'o/r', plan, { number: 7, url: 'u', title: 't' }, new FakePullRequests()),
    (err: Error) => /stopped at 'git fetch origin'/.test(err.message) && /no network/.test(err.message) && /done so far: gh api/.test(err.message),
  );
  assert.equal(runner.calls.length, 3, 'nothing after the failure ran');
});

// ------------------------------------------------------------------ handlers

test('the ad-hoc handlers answer only while a run is active', async () => {
  let active = false;
  const git = new LocalGitInspector(new RecordingRunner(() => ok('')), undefined, async () => 'main');
  const prs = new FakePullRequests({ number: 3, url: 'https://github.com/o/r/pull/3', title: 't' });
  const handlers = buildAdHocHandlers({ git, prs, isActive: () => active, runId: () => 'adhoc-k1' });

  await assert.rejects(handlers['adhoc/git/commits']({ repo: 'o/r', branch: 'b' }), /no ad-hoc run is in progress/);
  await assert.rejects(handlers['adhoc/pr/open']({ repo: 'o/r', branch: 'b', base: 'main', title: 't', body: 'x' }), /no ad-hoc run/);
  assert.equal(prs.opened.length, 0);

  active = true;
  assert.deepEqual(await handlers['adhoc/pr/existing']({ repo: 'o/r', branch: 'b' }), { url: 'https://github.com/o/r/pull/3' });
  assert.deepEqual(await handlers['adhoc/pr/open']({ repo: 'o/r', branch: 'b', base: 'main', title: 't', body: 'x' }), {
    url: 'https://example.invalid/pr/1',
  });
  assert.equal(prs.opened[0].runId, 'adhoc-k1', 'the run id reaches the PR body marker');
  await assert.rejects(handlers['adhoc/git/commits']({ repo: 'o/r' }), /'branch' must be a non-empty string/);
});

test('The work\'s repository is its checkout\'s origin (SSH or HTTPS, host kept), over a configured jobs.repo; no GitHub remote: the fallback', async () => {
  const fallback = { resolveRepo: async () => 'ghe.example.test/acme/configured' };
  const remote = (url: string, code = 0) => new RecordingRunner((c, a) => (c === 'git' && a.join(' ') === 'remote get-url origin' ? { code, stdout: `${url}\n`, stderr: '' } : undefined));
  const ssh = remote(`${['git', 'ghe.example.test'].join('@')}:Acme/Widget-App.git`); // built in code: the package's sanitiser redacts every literal address
  assert.equal(await new CheckoutRepoResolver(ssh, () => '/ws/app', fallback).resolveRepo(), 'ghe.example.test/Acme/Widget-App');
  assert.deepEqual(ssh.calls.map((c) => c.cwd), ['/ws/app']);
  assert.equal(await new CheckoutRepoResolver(remote('https://github.com/acme/widget.git'), () => '/ws/w', fallback).resolveRepo(), 'acme/widget');
  assert.equal(await new CheckoutRepoResolver(remote('', 2), () => '/ws/x', fallback).resolveRepo(), 'ghe.example.test/acme/configured');
  assert.equal(await new CheckoutRepoResolver(remote('/srv/git/local.git'), () => '/ws/x', fallback).resolveRepo(), 'ghe.example.test/acme/configured');
  assert.equal(await new CheckoutRepoResolver(remote('x'), () => undefined, fallback).resolveRepo(), 'ghe.example.test/acme/configured');
});
