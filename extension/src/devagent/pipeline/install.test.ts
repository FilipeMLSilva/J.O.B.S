// W3: the repo's own install command runs in every new worktree. The command is the profile's `install:` or what the lockfile says;
// the output tail goes in the trace; a failure is a clear stop (no lockfile means no install, because a plain install would write one
// and the commit would carry it).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseProfileCommands, resolveRepoCommands, type CheckRun } from './checks.js';
import { detectInstall, makeInstaller } from './install.js';

const files = (names: string[], contents: Record<string, string> = {}) => ({
  has: async (n: string) => names.includes(n),
  read: async (n: string) => contents[n],
});
const detect = (names: string[], contents: Record<string, string> = {}) => {
  const f = files(names, contents);
  return detectInstall(f.has, f.read);
};

test('the lockfile decides: npm ci, pnpm --frozen-lockfile, yarn --immutable (yarn 1: --frozen-lockfile), bun --frozen-lockfile', async () => {
  assert.equal((await detect(['package.json', 'package-lock.json']))?.command, 'npm ci');
  assert.equal((await detect(['package.json', 'npm-shrinkwrap.json']))?.command, 'npm ci');
  assert.equal((await detect(['package.json', 'pnpm-lock.yaml']))?.command, 'pnpm install --frozen-lockfile');
  assert.equal((await detect(['package.json', 'yarn.lock'], { 'yarn.lock': '__metadata:\n  version: 6\n' }))?.command, 'yarn install --immutable');
  assert.equal((await detect(['package.json', 'yarn.lock'], { 'yarn.lock': '# yarn lockfile v1\n' }))?.command, 'yarn install --frozen-lockfile');
  assert.equal((await detect(['package.json', 'bun.lock']))?.command, 'bun install --frozen-lockfile');
  // pnpm wins over a stray npm lockfile, as the probe's package manager does.
  assert.equal((await detect(['package.json', 'pnpm-lock.yaml', 'package-lock.json']))?.command, 'pnpm install --frozen-lockfile');
});

test('none: no package.json, or a package.json with no lockfile (a plain install would write one into the commit)', async () => {
  assert.equal(await detect(['Cargo.toml']), undefined);
  assert.equal(await detect(['package.json']), undefined);
  assert.equal(await detect([]), undefined);
});

test('a repo profile\'s `install:` is read like its build and test commands, and wins over the lockfile', async () => {
  assert.deepEqual(parseProfileCommands('---\nbuild: npm run build\ninstall: npm ci --ignore-scripts\n---\n'), { build: 'npm run build', install: 'npm ci --ignore-scripts' });
  const cmds = await resolveRepoCommands({
    repo: 'acme/widget-api',
    profileDirs: ['/p'],
    probe: async () => ({ testCommand: 'npm test' }),
    readFile: async () => '---\ninstall: yarn install --immutable --immutable-cache\ntest: yarn test\nbuild: yarn build\n---\n',
  });
  assert.equal(cmds.install, 'yarn install --immutable --immutable-cache');
  const seen: string[] = [];
  const installer = makeInstaller({
    runner: { run: async (c) => (seen.push(c), { code: 0, output: '', timedOut: false, ms: 5 }) },
    commands: async () => cmds,
    trace: () => undefined,
    has: async () => true,
    read: async () => undefined,
  });
  assert.deepEqual(await installer('/wt'), { ok: true, ran: 'yarn install --immutable --immutable-cache' });
  assert.deepEqual(seen, ['yarn install --immutable --immutable-cache']);
});

function installer(run: CheckRun, names: string[], traces: string[], ran: { command: string; cwd: string }[] = []) {
  return makeInstaller({
    runner: { run: async (command, cwd) => (ran.push({ command, cwd }), run) },
    trace: (l) => traces.push(l),
    has: async (_r, n) => names.includes(n),
    read: async () => undefined,
  });
}

test('it runs the command in the worktree, puts the output tail in the trace, and says what it ran', async () => {
  const traces: string[] = [];
  const ran: { command: string; cwd: string }[] = [];
  const r = await installer({ code: 0, output: 'added 120 packages\nfound 0 vulnerabilities', timedOut: false, ms: 2500 }, ['package.json', 'package-lock.json'], traces, ran)('/work/widget-worktrees/x');
  assert.deepEqual(r, { ok: true, ran: 'npm ci' });
  assert.deepEqual(ran, [{ command: 'npm ci', cwd: '/work/widget-worktrees/x' }]);
  assert.ok(traces.includes('[jobs-devagent] install: npm ci (from the lockfile)'));
  assert.ok(traces.includes('[jobs-devagent] install output: found 0 vulnerabilities'));
  assert.ok(traces.some((l) => /install done in 3 s/.test(l)));
});

test('a failure is a clear stop that names the command, the exit code and the output tail; a timeout says so', async () => {
  const bad = await installer({ code: 1, output: 'npm ERR! 401 Unauthorized - GET https://registry.example.test/x', timedOut: false, ms: 10 }, ['package.json', 'package-lock.json'], [])('/wt');
  assert.equal(bad.ok, false);
  assert.match(bad.ok ? '' : bad.reason, /`npm ci` exited with code 1 in the new worktree \/wt, so nothing was written/);
  assert.match(bad.ok ? '' : bad.reason, /401 Unauthorized/);
  const slow = await installer({ code: null, output: '', timedOut: true, ms: 600_000 }, ['package.json', 'pnpm-lock.yaml'], [])('/wt');
  assert.match(slow.ok ? '' : slow.reason, /did not finish within 600 s and was stopped/);
});

test('nothing to install says so in the trace and runs nothing', async () => {
  const traces: string[] = [];
  const ran: { command: string; cwd: string }[] = [];
  const r = await installer({ code: 0, output: '', timedOut: false, ms: 1 }, ['Cargo.toml'], traces, ran)('/wt');
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(ran, []);
  assert.ok(traces.some((l) => /install: none/.test(l)));
});

test('F5: the install timeout is the install.timeoutMs tunable (600 s by default), unless the caller names one', async () => {
  const { setTunableSource } = await import('../../resilience/tunables.js');
  const seen: number[] = [];
  const mk = (timeoutMs?: number) =>
    makeInstaller({ runner: { run: async (_c, _d, t) => (seen.push(t), { code: 0, output: '', timedOut: false, ms: 1 }) }, trace: () => undefined, has: async (_r, n) => ['package.json', 'package-lock.json'].includes(n), read: async () => undefined, ...(timeoutMs ? { timeoutMs } : {}) });
  try {
    await mk()('/wt');
    setTunableSource((k) => (k === 'install.timeoutMs' ? 45_000 : undefined));
    await mk()('/wt');
    await mk(7_000)('/wt');
  } finally {
    setTunableSource(undefined);
  }
  assert.deepEqual(seen, [600_000, 45_000, 7_000]);
});

test('Runs side by side install at once, except Yarn 1, whose shared cache breaks under two installs: those go one after another', async () => {
  const overlap = async (lock: string, yarnLock?: string): Promise<number> => {
    let inside = 0;
    let most = 0;
    const install = makeInstaller({
      runner: {
        run: async () => {
          inside++;
          most = Math.max(most, inside);
          await new Promise((r) => setTimeout(r, 5));
          inside--;
          return { code: 0, output: '', timedOut: false, ms: 5 };
        },
      },
      trace: () => undefined,
      has: async (_r, n) => n === 'package.json' || n === lock,
      read: async () => yarnLock,
    });
    await Promise.all(['/wt/ABC-1', '/wt/ABC-2', '/wt/ABC-3'].map((w) => install(w)));
    return most;
  };
  assert.equal(await overlap('yarn.lock', '# yarn lockfile v1\n'), 1, 'Yarn 1: one at a time');
  assert.equal(await overlap('package-lock.json'), 3, 'npm ci: all at once');
  assert.equal(await overlap('yarn.lock', '__metadata:\n  version: 6\n'), 3, 'Yarn Berry: all at once');
});
