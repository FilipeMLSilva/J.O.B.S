// FX6: node, npm and cargo are found when the editor's PATH lacks them (macOS/Linux GUI launch), on every platform.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commonToolDirs, loginShellPathReader, parseShellPath, resolveToolPath } from './toolPath.js';

const present = (...dirs: string[]) => (d: string) => dirs.includes(d);

test('the login shell PATH is the last line, and junk is refused', () => {
  assert.equal(parseShellPath('Welcome back\n/usr/bin:/opt/homebrew/bin\n'), '/usr/bin:/opt/homebrew/bin');
  assert.equal(parseShellPath(''), undefined);
  assert.equal(parseShellPath('command not found'), undefined);
});

test('macOS: editor PATH first, then the login shell PATH, then existing common places, each folder once', () => {
  const path = resolveToolPath({
    platform: 'darwin',
    editorPath: '/usr/bin:/bin',
    loginShellPath: '/usr/bin:/Users/ann/.nvm/versions/node/v20.1.0/bin:/opt/homebrew/bin',
    home: '/Users/ann',
    exists: present('/opt/homebrew/bin', '/usr/local/bin', '/Users/ann/.cargo/bin', '/Users/ann/.nvm/versions/node/v20.1.0/bin'),
    listDirs: () => [],
  });
  assert.equal(path, '/usr/bin:/bin:/Users/ann/.nvm/versions/node/v20.1.0/bin:/opt/homebrew/bin:/usr/local/bin:/Users/ann/.cargo/bin');
});

test('Linux: nvm versions are listed newest first and homebrew is not assumed', () => {
  const dirs = commonToolDirs({
    platform: 'linux',
    home: '/home/ann',
    exists: (d) => d.startsWith('/home/ann/.nvm') || d === '/usr/local/bin',
    listDirs: (d) => (d === '/home/ann/.nvm/versions/node' ? ['v18.0.0', 'v20.0.0'] : []),
  });
  assert.deepEqual(dirs, ['/usr/local/bin', '/home/ann/.nvm/versions/node/v20.0.0/bin', '/home/ann/.nvm/versions/node/v18.0.0/bin']);
});

test('Windows: no login shell, `;` separator, nodejs and .cargo only when they exist, case-insensitive dedupe', () => {
  const path = resolveToolPath({
    platform: 'win32',
    editorPath: 'C:\\Windows;C:\\Program Files\\nodejs',
    loginShellPath: '/should/be/ignored',
    home: 'C:\\Users\\example-user',
    programFiles: 'C:\\PROGRAM FILES',
    exists: present('C:\\PROGRAM FILES\\nodejs', 'C:\\Users\\example-user\\.cargo\\bin'),
    listDirs: () => [],
  });
  assert.equal(path, 'C:\\Windows;C:\\Program Files\\nodejs;C:\\Users\\example-user\\.cargo\\bin');
});

test('an editor PATH that already has everything is returned unchanged', () => {
  assert.equal(resolveToolPath({ platform: 'linux', editorPath: '/a:/b', home: '/h', exists: () => false, listDirs: () => [] }), '/a:/b');
});

test('the login shell is asked once, with a timeout, and a hung or failing shell is not an error', async () => {
  let runs = 0;
  const ok = loginShellPathReader({ platform: 'darwin', shell: '/bin/zsh', run: async () => (runs++, '/a:/b\n') });
  assert.equal(await ok(), '/a:/b');
  assert.equal(await ok(), '/a:/b');
  assert.equal(runs, 1);
  const hung = loginShellPathReader({ platform: 'linux', shell: '/bin/bash', run: () => new Promise(() => undefined), timeoutMs: 20 });
  assert.equal(await hung(), undefined);
  const failing = loginShellPathReader({ platform: 'linux', shell: '/bin/bash', run: async () => { throw new Error('boom'); } });
  assert.equal(await failing(), undefined);
  let winRuns = 0;
  const win = loginShellPathReader({ platform: 'win32', shell: 'cmd', run: async () => (winRuns++, '/x') });
  assert.equal(await win(), undefined);
  assert.equal(winRuns, 0);
  const noShell = loginShellPathReader({ platform: 'linux', shell: undefined, run: async () => '/x' });
  assert.equal(await noShell(), undefined);
});
