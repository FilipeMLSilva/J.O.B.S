// F3: the four gh states, from realistic captured `gh auth status` text.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeGh, detectGh, parseAuthStatus } from './ghStatus.js';
import { proveGithub } from './githubStep.js';
import { FakeCommandRunner } from './fakePorts.js';
import type { CommandResult } from './types.js';

const NEW_GH_STDOUT = `github.com
  ✓ Logged in to github.com account octocat (keyring)
  - Active account: true
  - Git operations protocol: https
  - Token: gho_************************************
  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'
`;

const OLD_GH_STDERR = `github.com
  ✓ Logged in to github.com as octocat (/Users/f/.config/gh/hosts.yml)
  ✓ Git operations for github.com configured to use https protocol.
  ✓ Token: *******************
`;

const ENTERPRISE_ONLY = `ghe.acme-corp.com
  ✓ Logged in to ghe.acme-corp.com account jdoe (keyring)
  - Active account: true
  - Git operations protocol: https
  - Token: ghp_************************************
`;

const NOT_LOGGED_IN = `You are not logged into any GitHub hosts. To log in, run: gh auth login
`;

const NOT_LOGGED_IN_HOST = `You are not logged into any accounts on github.com. To log in, run: gh auth login
`;

const BAD_TOKEN = `github.com
  X Failed to log in to github.com account octocat (keyring)
  - Active account: true
  - The token in keyring is invalid.
  - To re-authenticate, run: gh auth login -h github.com
  - To forget about this account, run: gh auth logout -h github.com -u octocat
`;

const NETWORK_ERROR = `error connecting to api.github.com
check your internet connection or https://githubstatus.com
`;

function runnerFor(responses: Record<string, CommandResult>, installed = true) {
  const r = new FakeCommandRunner((cmd, args) => (cmd === 'gh' ? responses[args.join(' ')] : undefined));
  return installed ? r.withTools({ gh: '/opt/homebrew/bin/gh' }) : r.withTools({});
}

test('parseAuthStatus reads newest and oldest gh wording, and every host', () => {
  assert.deepEqual(parseAuthStatus(NEW_GH_STDOUT).hosts, [{ host: 'github.com', account: 'octocat', ok: true }]);
  assert.deepEqual(parseAuthStatus(OLD_GH_STDERR).hosts, [{ host: 'github.com', account: 'octocat', ok: true }]);
  assert.equal(parseAuthStatus(BAD_TOKEN).hosts[0]?.ok, false);
  assert.equal(parseAuthStatus(`${NEW_GH_STDOUT}${ENTERPRISE_ONLY}`).hosts.length, 2);
});

test('state: not installed (the resolver finds no gh), with the install command per OS', async () => {
  const runner = runnerFor({}, false);
  assert.deepEqual(await detectGh(runner, 'darwin'), { kind: 'not-installed', installCommand: 'brew install gh' });
  assert.deepEqual(await detectGh(runner, 'win32'), { kind: 'not-installed', installCommand: 'winget install --id GitHub.cli' });
  assert.equal(runner.calls.length, 0, 'gh is never spawned when it is not there');
});

test('state: not installed, from a runner that only reports command-not-found', async () => {
  const state = await detectGh(new FakeCommandRunner(), 'win32');
  assert.equal(state.kind, 'not-installed');
});

test('state: signed in, newer gh writing to stdout', async () => {
  const state = await detectGh(runnerFor({ 'auth status --hostname github.com': { code: 0, stdout: NEW_GH_STDOUT, stderr: '' } }));
  assert.deepEqual(state, { kind: 'signed-in', host: 'github.com', account: 'octocat', enterprise: false, hosts: ['github.com'] });
  assert.equal(describeGh(state), 'signed in to github.com as octocat');
});

test('state: signed in, older gh writing the status to stderr', async () => {
  const state = await detectGh(runnerFor({ 'auth status --hostname github.com': { code: 0, stdout: '', stderr: OLD_GH_STDERR } }));
  assert.deepEqual(state, { kind: 'signed-in', host: 'github.com', account: 'octocat', enterprise: false, hosts: ['github.com'] });
});

test('state: a gh too old for --hostname is asked again without it', async () => {
  const runner = runnerFor({
    'auth status --hostname github.com': { code: 1, stdout: '', stderr: 'unknown flag: --hostname\n\nUsage:  gh auth status [flags]' },
    'auth status': { code: 0, stdout: '', stderr: OLD_GH_STDERR },
  });
  assert.equal((await detectGh(runner)).kind, 'signed-in');
  assert.equal(runner.calls.length, 2);
});

test('state: GitHub Enterprise only — signed in on another host is signed in, and the repo check uses that host', async () => {
  const runner = runnerFor({
    'auth status --hostname github.com': { code: 1, stdout: '', stderr: 'Hostname "github.com" not found among authenticated GitHub hosts\n' },
    'auth status': { code: 0, stdout: ENTERPRISE_ONLY, stderr: '' },
    'repo view ghe.acme-corp.com/acme/orders': { code: 0, stdout: 'acme/orders\n', stderr: '' },
  });
  const state = await detectGh(runner);
  assert.deepEqual(state, { kind: 'signed-in', host: 'ghe.acme-corp.com', account: 'jdoe', enterprise: true, hosts: ['ghe.acme-corp.com'] });
  const proof = await proveGithub(runner, 'acme/orders');
  assert.equal(proof.ok, true);
  assert.match(proof.detail, /ghe\.acme-corp\.com as jdoe/);
  assert.deepEqual(runner.calls.at(-1)?.args, ['repo', 'view', 'ghe.acme-corp.com/acme/orders']);
});

test('state: github.com and an Enterprise host both listed: github.com wins', async () => {
  const state = await detectGh(runnerFor({ 'auth status --hostname github.com': { code: 0, stdout: NEW_GH_STDOUT + ENTERPRISE_ONLY, stderr: '' } }));
  assert.equal(state.kind === 'signed-in' && state.host, 'github.com');
});

test('state: installed but not signed in, offers gh auth login', async () => {
  for (const text of [NOT_LOGGED_IN, NOT_LOGGED_IN_HOST]) {
    const state = await detectGh(runnerFor({
      'auth status --hostname github.com': { code: 1, stdout: '', stderr: text },
      'auth status': { code: 1, stdout: '', stderr: NOT_LOGGED_IN },
    }));
    assert.equal(state.kind, 'not-signed-in');
    assert.match(describeGh(state), /gh auth login/);
  }
});

test('state: a signed-out token that GitHub no longer accepts is "not signed in", not an error', async () => {
  const state = await detectGh(runnerFor({
    'auth status --hostname github.com': { code: 1, stdout: BAD_TOKEN, stderr: '' },
    'auth status': { code: 1, stdout: BAD_TOKEN, stderr: '' },
  }));
  assert.equal(state.kind, 'not-signed-in');
  assert.match(describeGh(state), /no longer valid/);
});

test('state: an error shows the CLI stderr in plain words', async () => {
  const state = await detectGh(runnerFor({
    'auth status --hostname github.com': { code: 1, stdout: '', stderr: NETWORK_ERROR },
    'auth status': { code: 1, stdout: '', stderr: NETWORK_ERROR },
  }));
  assert.equal(state.kind, 'error');
  assert.match(describeGh(state), /error connecting to api\.github\.com/);
});

test('proveGithub reports each state, and the repo view is reached only when signed in', async () => {
  const ok = runnerFor({
    'auth status --hostname github.com': { code: 0, stdout: NEW_GH_STDOUT, stderr: '' },
    'repo view': { code: 0, stdout: 'octocat/hello\n', stderr: '' },
  });
  const proof = await proveGithub(ok);
  assert.equal(proof.ok, true);
  assert.match(proof.detail, /octocat/);

  const states: string[] = [];
  const out = runnerFor({ 'auth status --hostname github.com': { code: 1, stdout: '', stderr: NOT_LOGGED_IN }, 'auth status': { code: 1, stdout: '', stderr: NOT_LOGGED_IN } });
  const p2 = await proveGithub(out, undefined, (s) => states.push(s.kind));
  assert.equal(p2.ok, false);
  assert.deepEqual(states, ['not-signed-in']);
  assert.ok(out.calls.every((c) => c.args[0] === 'auth'));
});

test('"Detect again": a gh installed after the first check is picked up by the next one', async () => {
  const runner = runnerFor({ 'auth status --hostname github.com': { code: 0, stdout: NEW_GH_STDOUT, stderr: '' } }, false);
  assert.equal((await detectGh(runner, 'darwin')).kind, 'not-installed');
  runner.withTools({ gh: '/opt/homebrew/bin/gh' }); // brew install gh, no VS Code restart
  assert.equal((await detectGh(runner, 'darwin')).kind, 'signed-in');
});

test('An old token in VS Code\'s environment hides a fresh gh sign-in: said, with Reload Window as the step, not "gh auth login" again', async () => {
  const saved = process.env.GH_ENTERPRISE_TOKEN;
  process.env.GH_ENTERPRISE_TOKEN = 'stale-value';
  try {
    const runner = new FakeCommandRunner((_c, args) => (args.length === 4 ? { code: 1, stdout: '', stderr: 'github.example.test\n  X Failed to log in to github.example.test using token (GH_ENTERPRISE_TOKEN)\n  - The token in GH_ENTERPRISE_TOKEN is invalid.' } : undefined));
    let n = 0;
    runner.run = async (command, args, opts) => {
      runner.calls.push({ command, args, ...(opts?.env ? { env: opts.env } : {}) });
      n++;
      if (opts?.env?.GH_ENTERPRISE_TOKEN === '') return { code: 0, stdout: '', stderr: 'github.example.test\n  ✓ Logged in to github.example.test account alice (keyring)' };
      return { code: 1, stdout: '', stderr: 'github.example.test\n  X Failed to log in to github.example.test using token (GH_ENTERPRISE_TOKEN)\n  - The token in GH_ENTERPRISE_TOKEN is invalid.' };
    };
    const state = await detectGh(runner);
    assert.equal(state.kind, 'not-signed-in');
    assert.match(describeGh(state), /signed in to github\.example\.test as alice, but VS Code still has an old token in GH_ENTERPRISE_TOKEN[\s\S]*Reload Window/);
    assert.ok(n >= 3);
  } finally {
    if (saved === undefined) delete process.env.GH_ENTERPRISE_TOKEN;
    else process.env.GH_ENTERPRISE_TOKEN = saved;
  }
});
