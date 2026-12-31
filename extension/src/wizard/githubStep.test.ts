import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proveGhAuth, proveGhRepoView, proveGithub } from './githubStep.js';
import { FakeCommandRunner } from './fakePorts.js';

test('proveGhAuth: signed in passes', async () => {
  const runner = new FakeCommandRunner((cmd, args) =>
    cmd === 'gh' && args[0] === 'auth' ? { code: 0, stdout: '', stderr: 'Logged in to github.com as octocat' } : undefined,
  );
  const proof = await proveGhAuth(runner);
  assert.equal(proof.ok, true);
  assert.match(proof.detail, /octocat/);
});

test('proveGhAuth: not signed in fails with the fix command', async () => {
  const runner = new FakeCommandRunner(() => ({ code: 1, stdout: '', stderr: 'You are not logged into any GitHub hosts' }));
  const proof = await proveGhAuth(runner);
  assert.equal(proof.ok, false);
  assert.match(proof.detail, /gh auth login/);
});

test('proveGhRepoView: a real repo passes', async () => {
  const runner = new FakeCommandRunner((cmd, args) =>
    cmd === 'gh' && args[0] === 'repo' ? { code: 0, stdout: 'orders-api\n', stderr: '' } : undefined,
  );
  const proof = await proveGhRepoView(runner, 'me/orders-api');
  assert.equal(proof.ok, true);
  assert.match(proof.detail, /orders-api/);
});

test('proveGithub: combines both calls, and a failed auth check short-circuits the repo-view call', async () => {
  const runner = new FakeCommandRunner((cmd, args) => {
    if (args[0] === 'auth') return { code: 1, stdout: '', stderr: 'not logged in' };
    return { code: 0, stdout: 'should not run', stderr: '' };
  });
  const proof = await proveGithub(runner);
  assert.equal(proof.ok, false);
  assert.equal(proof.proofId, 'github');
  assert.ok(runner.calls.every((c) => c.args[0] === 'auth'), 'repo view is never reached when auth fails');
});

test('proveGithub: both calls succeeding is one passing GitHub proof', async () => {
  const runner = new FakeCommandRunner((cmd, args) => {
    if (args[0] === 'auth') return { code: 0, stdout: '', stderr: 'Logged in' };
    return { code: 0, stdout: 'orders-api', stderr: '' };
  });
  const proof = await proveGithub(runner, 'me/orders-api');
  assert.equal(proof.ok, true);
  assert.equal(proof.label, 'GitHub');
  assert.equal(runner.calls.length, 2);
});

test('proveGithub with no repository proves the sign-in only, whatever folder the extension host is in', async () => {
  const runner = new FakeCommandRunner((_cmd, args) => (args[0] === 'auth' ? { code: 0, stdout: '', stderr: 'Logged in' } : { code: 1, stdout: '', stderr: 'fatal: not a git repository' }));
  const proof = await proveGithub(runner);
  assert.equal(proof.ok, true);
  assert.ok(runner.calls.every((c) => c.args[0] === 'auth'));
});

const H = 'ghe.example.com';
/** Like gh: `auth status --hostname X` answers for X only; plain `auth status` lists every signed-in host. */
const statusFor = (hosts: string[]) => (cmd: string, args: string[]) => {
  if (args[0] === 'auth') {
    const i = args.indexOf('--hostname');
    const shown = i >= 0 ? hosts.filter((h) => h === args[i + 1]) : hosts;
    if (shown.length === 0) return { code: 1, stdout: '', stderr: 'You are not logged into any GitHub hosts' };
    const lines = shown.map((h) => `${h}`+String.fromCharCode(10)+`  Logged in to ${h} account octocat (keyring)`);
    return { code: 0, stdout: lines.join(String.fromCharCode(10)), stderr: '' };
  }
  return { code: 0, stdout: 'example-repo', stderr: '' };
};

test('F2: the gh call carries the host and owner/repo (https remote on an enterprise host)', async () => {
  const runner = new FakeCommandRunner(statusFor([H]));
  const proof = await proveGithub(runner, `https://${H}/ExampleOrg/example-repo.git`);
  assert.equal(proof.ok, true);
  const view = runner.calls.find((c) => c.args[0] === 'repo')!;
  assert.deepEqual(view.args, ['repo', 'view', `${H}/ExampleOrg/example-repo`]);
});

test('F2: a bare owner/repo uses the signed-in enterprise host', async () => {
  const runner = new FakeCommandRunner(statusFor([H]));
  await proveGithub(runner, 'ExampleOrg/example-repo');
  assert.deepEqual(runner.calls.find((c) => c.args[0] === 'repo')!.args, ['repo', 'view', `${H}/ExampleOrg/example-repo`]);
});

test('F2: github.com repo stays plain owner/repo', async () => {
  const runner = new FakeCommandRunner(statusFor(['github.com']));
  await proveGithub(runner, 'git@github.com:acme/orders-api.git');
  assert.deepEqual(runner.calls.find((c) => c.args[0] === 'repo')!.args, ['repo', 'view', 'acme/orders-api']);
});

test('F2: signed in to github.com only, repo on the enterprise host: exact mismatch sentence, no repo call', async () => {
  const runner = new FakeCommandRunner(statusFor(['github.com']));
  const proof = await proveGithub(runner, `git@${H}:ExampleOrg/example-repo.git`);
  assert.equal(proof.ok, false);
  assert.equal(proof.detail, `signed in to github.com, but this repo is on ${H}; run \`gh auth login --hostname ${H}\``);
  assert.equal(runner.calls.some((c) => c.args[0] === 'repo'), false);
});

test('F2: signed in to both hosts, the enterprise repo is found through the full status', async () => {
  const runner = new FakeCommandRunner(statusFor(['github.com', H]));
  const proof = await proveGithub(runner, `${H}/ExampleOrg/example-repo`);
  assert.equal(proof.ok, true);
  assert.match(proof.detail, new RegExp(`^signed in to ${H.replaceAll('.', '\\.')} as \\S+; `), 'the account on the repository\'s own host is named');
  assert.deepEqual(runner.calls.find((c) => c.args[0] === 'repo')!.args, ['repo', 'view', `${H}/ExampleOrg/example-repo`]);
});

test('F2: host/repo with the org missing is refused with the explanation, gh is never asked about it', async () => {
  const runner = new FakeCommandRunner(statusFor([H]));
  const proof = await proveGithub(runner, `${H}/example-repo`);
  assert.equal(proof.ok, false);
  assert.match(proof.detail, /host with no organisation/);
  assert.equal(runner.calls.some((c) => c.args[0] === 'repo'), false);
});
