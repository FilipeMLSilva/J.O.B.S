// F2: the resolver finds gh / uv / uvx past a stale PATH, per OS, in a fixed order.
// Fake hosts model each OS; one test also uses a real mkdtemp folder with a real file.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { envWithToolDir, expandWindowsVars, installCommand, knownLocations, nodeResolveHost, resolveTool, uvMissingMessage, type Platform, type ResolveHost } from './toolResolver.js';

interface FakeOpts {
  platform: Platform;
  env?: Record<string, string>;
  home: string;
  files?: string[];
  capture?: ResolveHost['capture'];
}

function host(o: FakeOpts): ResolveHost & { captured: string[] } {
  const files = new Set(o.files ?? []);
  const captured: string[] = [];
  return {
    platform: o.platform,
    env: o.env ?? {},
    home: o.home,
    isFile: (f) => files.has(f),
    capture: async (cmd, args, ms) => {
      captured.push(`${cmd} ${args.join(' ')}`);
      return o.capture ? o.capture(cmd, args, ms) : undefined;
    },
    captured,
  };
}

// ---- 1. the process PATH ----

test('resolver: a tool on the process PATH is found first and nothing else is consulted', async () => {
  const h = host({ platform: 'darwin', home: '/Users/f', env: { PATH: '/usr/bin:/opt/homebrew/bin' }, files: ['/opt/homebrew/bin/gh'] });
  const r = await resolveTool('gh', h);
  assert.deepEqual(r, { name: 'gh', path: '/opt/homebrew/bin/gh', via: 'process-path' });
  assert.deepEqual(h.captured, []);
});

test('resolver: Windows PATH search honours PATHEXT and the Path/PATH spelling', async () => {
  const h = host({ platform: 'win32', home: 'C:\\Users\\example-user', env: { Path: 'C:\\Windows;C:\\tools', PATHEXT: '.COM;.EXE;.BAT;.CMD' }, files: ['C:\\tools\\uvx.exe'] });
  const r = await resolveTool('uvx', h);
  assert.equal(r.path, 'C:\\tools\\uvx.exe');
  assert.equal(r.via, 'process-path');
});

// ---- 2. a freshly read PATH ----

test('Windows: a tool installed after VS Code started is found through the registry User/Machine Path', async () => {
  const h = host({
    platform: 'win32',
    home: 'C:\\Users\\example-user',
    env: { Path: 'C:\\Windows', USERPROFILE: 'C:\\Users\\example-user' },
    files: ['C:\\Program Files\\GitHub CLI\\gh.exe'],
    capture: async (cmd, args) => {
      assert.equal(cmd, 'reg');
      if (args[1] === 'HKCU\\Environment') return { code: 0, stdout: '\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\bin;C:\\Other\r\n' };
      return { code: 0, stdout: '\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\...\\Environment\r\n    Path    REG_EXPAND_SZ    C:\\Windows;C:\\Program Files\\GitHub CLI\\\r\n' };
    },
  });
  const r = await resolveTool('gh', h);
  assert.equal(r.via, 'fresh-path');
  assert.equal(r.path, 'C:\\Program Files\\GitHub CLI\\gh.exe');
  assert.deepEqual(h.captured.map((c) => c.split(' ')[2]), ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session', ]);
});

test('Windows: %VARS% in a registry Path are expanded before searching', async () => {
  const h = host({ platform: 'win32', home: 'C:\\Users\\example-user', env: { USERPROFILE: 'C:\\Users\\example-user' } });
  assert.equal(expandWindowsVars('%USERPROFILE%\\bin;%UNKNOWN%', h), 'C:\\Users\\example-user\\bin;%UNKNOWN%');
  const h2 = host({
    platform: 'win32',
    home: 'C:\\Users\\example-user',
    env: { USERPROFILE: 'C:\\Users\\example-user' },
    files: ['C:\\Users\\example-user\\bin\\uv.exe'],
    capture: async (_c, args) => (args[1] === 'HKCU\\Environment' ? { code: 0, stdout: '    Path    REG_EXPAND_SZ    %USERPROFILE%\\bin\r\n' } : undefined),
  });
  assert.equal((await resolveTool('uv', h2)).path, 'C:\\Users\\example-user\\bin\\uv.exe');
});

for (const platform of ['darwin', 'linux'] as const) {
  test(`${platform}: a Dock-launched VS Code without Homebrew on PATH finds the tool through the login shell, noise in rc files ignored`, async () => {
    const h = host({
      platform,
      home: '/Users/f',
      env: { PATH: '/usr/bin:/bin', SHELL: '/bin/zsh' },
      files: ['/opt/homebrew/bin/gh'],
      capture: async (cmd, args, ms) => {
        assert.equal(cmd, '/bin/zsh');
        assert.deepEqual(args, ['-ilc', 'command -v gh']);
        assert.ok(ms > 0 && ms <= 10000, 'has a timeout');
        return { code: 0, stdout: 'Welcome back!\nnvm loaded\n/opt/homebrew/bin/gh\n' };
      },
    });
    const r = await resolveTool('gh', h);
    assert.deepEqual(r, { name: 'gh', path: '/opt/homebrew/bin/gh', via: 'fresh-path' });
  });
}

test('login shell: a hung or failing shell (timeout -> undefined) falls through to the known locations', async () => {
  const h = host({ platform: 'darwin', home: '/Users/f', env: { PATH: '/usr/bin', SHELL: '/bin/zsh' }, files: ['/opt/homebrew/bin/uvx'], capture: async () => undefined });
  const r = await resolveTool('uvx', h);
  assert.deepEqual(r, { name: 'uvx', path: '/opt/homebrew/bin/uvx', via: 'known-location' });
});

// ---- 3. known install locations ----

const known: [Platform, string, string, Record<string, string>][] = [
  ['win32', 'gh', 'C:\\Program Files\\GitHub CLI\\gh.exe', {}],
  ['win32', 'gh', 'C:\\Users\\example-user\\AppData\\Local\\Programs\\GitHub CLI\\gh.exe', { LOCALAPPDATA: 'C:\\Users\\example-user\\AppData\\Local' }],
  ['win32', 'uvx', 'C:\\Users\\example-user\\.local\\bin\\uvx.exe', {}],
  ['win32', 'uv', 'C:\\Users\\example-user\\.local\\bin\\uv.exe', {}],
  ['win32', 'uvx', 'C:\\Users\\example-user\\AppData\\Local\\Microsoft\\WinGet\\Links\\uvx.exe', { LOCALAPPDATA: 'C:\\Users\\example-user\\AppData\\Local' }],
  ['win32', 'uv', 'C:\\Users\\example-user\\.cargo\\bin\\uv.exe', {}],
  ['darwin', 'gh', '/opt/homebrew/bin/gh', {}],
  ['darwin', 'gh', '/usr/local/bin/gh', {}],
  ['darwin', 'uvx', '/Users/f/.local/bin/uvx', {}],
  ['darwin', 'uv', '/Users/f/.cargo/bin/uv', {}],
  ['linux', 'gh', '/usr/bin/gh', {}],
  ['linux', 'uvx', '/home/f/.local/bin/uvx', {}],
  ['linux', 'uv', '/home/linuxbrew/.linuxbrew/bin/uv', {}],
];

for (const [platform, name, file, env] of known) {
  test(`known location (${platform}): ${name} at ${file}`, async () => {
    const home = platform === 'win32' ? 'C:\\Users\\example-user' : platform === 'darwin' ? '/Users/f' : '/home/f';
    const h = host({ platform, home, env: { ...env, PATH: platform === 'win32' ? 'C:\\Windows' : '/usr/sbin' }, files: [file] });
    // Windows registry and the login shell both come back empty: only the known locations can answer.
    const r = await resolveTool(name, h);
    assert.equal(r.path, file);
    assert.equal(r.via, 'known-location');
  });
}

test('not found anywhere: no path, no throw', async () => {
  const h = host({ platform: 'darwin', home: '/Users/f', env: { PATH: '/usr/bin' } });
  assert.deepEqual(await resolveTool('uvx', h), { name: 'uvx' });
});

test('"Detect again": nothing is cached, so a tool installed between two calls is found by the second', async () => {
  const files: string[] = [];
  const h = host({ platform: 'darwin', home: '/Users/f', env: { PATH: '/usr/bin', SHELL: '/bin/zsh' }, files });
  assert.equal((await resolveTool('gh', h)).path, undefined);
  files.push('/opt/homebrew/bin/gh');
  h.isFile = (f) => files.includes(f);
  assert.equal((await resolveTool('gh', h)).path, '/opt/homebrew/bin/gh');
});

test('knownLocations lists the Homebrew prefixes, ~/.local/bin and ~/.cargo/bin on macOS', () => {
  const dirs = knownLocations(host({ platform: 'darwin', home: '/Users/f' }));
  for (const d of ['/opt/homebrew/bin', '/usr/local/bin', '/Users/f/.local/bin', '/Users/f/.cargo/bin']) assert.ok(dirs.includes(d), d);
});

test('real filesystem: a fake executable in a mkdtemp folder on PATH is found, a folder with a space too', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-resolver-'));
  try {
    const dir = path.join(base, 'with space');
    fs.mkdirSync(dir);
    const exe = path.join(dir, process.platform === 'win32' ? 'gh.exe' : 'gh');
    fs.writeFileSync(exe, process.platform === 'win32' ? 'MZ' : '#!/bin/sh\nexit 0\n');
    const real = nodeResolveHost();
    const r = await resolveTool('gh', { ...real, env: { ...real.env, PATH: dir, Path: dir } });
    assert.equal(r.path, exe);
    assert.equal(r.via, 'process-path');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ---- helpers ----

test('install commands per OS, and the uv-missing sentence', () => {
  assert.equal(installCommand('gh', 'win32'), 'winget install --id GitHub.cli');
  assert.equal(installCommand('gh', 'darwin'), 'brew install gh');
  assert.match(installCommand('uv', 'win32'), /winget install --id astral-sh\.uv/);
  assert.match(installCommand('uv', 'darwin'), /brew install uv/);
  assert.match(installCommand('uv', 'linux'), /astral\.sh\/uv\/install\.sh/);
  assert.equal(uvMissingMessage('darwin'), `uv isn't installed — install it: ${installCommand('uv', 'darwin')}`);
});

test("envWithToolDir puts the tool's folder first so uvx finds its sibling uv", () => {
  assert.equal(envWithToolDir('/Users/f/.local/bin/uvx', { PATH: '/usr/bin', HOME: '/Users/f' }, 'darwin').PATH, '/Users/f/.local/bin:/usr/bin');
  assert.equal(envWithToolDir('C:\\Users\\example-user\\.local\\bin\\uvx.exe', { Path: 'C:\\Windows' }, 'win32').Path, 'C:\\Users\\example-user\\.local\\bin;C:\\Windows');
  // P3 (2026-10-16): the key is found whatever its case, on any platform, and never duplicated.
  const mixed = envWithToolDir('/Users/f/.local/bin/uvx', { Path: '/usr/bin' }, 'darwin');
  assert.deepEqual(Object.keys(mixed).filter((k) => k.toLowerCase() === 'path'), ['Path']);
  assert.equal(mixed.Path, '/Users/f/.local/bin:/usr/bin');
  const lower = envWithToolDir('C:\\Users\\example-user\\.local\\bin\\uvx.exe', { path: 'C:\\Windows' }, 'win32');
  assert.deepEqual(Object.keys(lower).filter((k) => k.toLowerCase() === 'path'), ['path']);
  assert.equal(lower.path, 'C:\\Users\\example-user\\.local\\bin;C:\\Windows');
  assert.equal(envWithToolDir('/Users/f/.local/bin/uvx', { PATH: '/a', Path: '/b' }, 'darwin').PATH, '/Users/f/.local/bin:/a', 'an exact PATH wins');
  assert.equal(envWithToolDir('/Users/f/.local/bin/uvx', {}, 'darwin').PATH, '/Users/f/.local/bin', 'no PATH at all: a new one');
});
