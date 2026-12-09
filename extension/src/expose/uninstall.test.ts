// The way back is a reinstall. These tests run the real `vscode:uninstall` hook under plain
// Node (a child process, no VS Code API) against a throwaway home, then drive the first
// activation after the "reinstall" through the real marker helpers. Nothing here touches the
// real `~/.copilot`: every home is an `mkdtemp` folder, and only those are deleted.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { ExposeEngine, UNINSTALL_MARKER, type ExposeHost, type ExposeLoad } from './core.js';
import { clearUninstallMarker, hasExposedMarker, hasUninstallMarker, setExposedMarker } from './marker.js';

const EXT = path.resolve(__dirname, '..', '..');
const HOOK = path.join(EXT, 'hooks', 'uninstall.js');

function tmpHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-uninstall-'));
}

function expose(home: string): string {
  const root = path.join(home, '.copilot', 'jobs');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'manifest.json'), '{"version":"0.1.0","files":{}}');
  fs.writeFileSync(path.join(root, 'models.json'), '{"mine":true}');
  return root;
}

/** Runs the hook exactly as VS Code does: `node ./hooks/uninstall.js`, in the extension folder. */
function runHook(home: string): { status: number | null } {
  const r = spawnSync(process.execPath, [HOOK], {
    cwd: EXT,
    // APPDATA and XDG_CONFIG_HOME point into the throwaway home too: the real user settings are never read.
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: path.join(home, '.config') },
    encoding: 'utf8',
  });
  return { status: r.status };
}

test('package.json wires vscode:uninstall to a script that ships in the VSIX', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(EXT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts['vscode:uninstall'], 'node ./hooks/uninstall.js');
  assert.ok(fs.existsSync(HOOK));
  const ignore = fs.readFileSync(path.join(EXT, '.vscodeignore'), 'utf8').split(/\r?\n/);
  assert.ok(!ignore.some((l) => /^hooks\b/.test(l.trim())), '.vscodeignore must not drop hooks/');
  assert.ok(!ignore.some((l) => /^\*\*\/\*\.js$/.test(l.trim())), '.vscodeignore must not drop .js files');
});

test('the hook runs under plain Node with no VS Code API and writes the marker into an exposed folder', () => {
  const home = tmpHome();
  try {
    const root = expose(home);
    const src = fs.readFileSync(HOOK, 'utf8');
    assert.ok(!/require\(['"]vscode['"]\)|from ['"]vscode['"]/.test(src), 'the hook must not use the VS Code API');
    const r = runHook(home);
    assert.equal(r.status, 0);
    assert.ok(fs.existsSync(path.join(root, UNINSTALL_MARKER)), 'marker written');
    assert.equal(fs.readFileSync(path.join(root, 'models.json'), 'utf8'), '{"mine":true}', 'nothing else touched');
    assert.ok(hasUninstallMarker(root));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the hook writes nothing and still exits 0 when the mechanism was never exposed', () => {
  const home = tmpHome();
  try {
    const r = runHook(home);
    assert.equal(r.status, 0);
    assert.ok(!fs.existsSync(path.join(home, '.copilot')), 'no folder is created');
    // A folder without a manifest is not an exposed folder either.
    const stray = path.join(home, '.copilot', 'jobs');
    fs.mkdirSync(stray, { recursive: true });
    assert.equal(runHook(home).status, 0);
    assert.ok(!fs.existsSync(path.join(stray, UNINSTALL_MARKER)));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('uninstall, reinstall, activate: the folder is backed up, un-exposed, the marker cleared, the folder kept', async () => {
  const home = tmpHome();
  try {
    const root = expose(home);
    assert.equal(runHook(home).status, 0); // the uninstall
    // ...the person reinstalls; the next activation runs with the real marker helpers.
    let enabled = true;
    const infos: string[] = [];
    const host: ExposeHost = {
      homeDir: () => home,
      extensionVersion: () => '0.1.0',
      enabled: () => enabled,
      configuredPath: () => '',
      setEnabled: async (v) => {
        enabled = v;
      },
      exposedMarker: hasExposedMarker,
      setExposedMarker,
      sourceDir: () => undefined,
      reloadWindow: async () => undefined,
      openUserSettings: async () => undefined,
      routeSeed: () => undefined,
      info: async (m) => (infos.push(m), undefined),
      warn: async () => undefined,
      modal: async () => undefined,
      hasUninstallMarker,
      clearUninstallMarker,
      reveal: async () => undefined,
      openFile: async () => undefined,
      openMarkdown: async () => undefined,
      log: () => undefined,
    };
    const sidecarCalls: string[] = [];
    const loaded: ExposeLoad = { status: 'disabled', root, version: null, overrides: [], warnings: [], repos: 0 };
    const engine = new ExposeEngine(host, {
      request: async (m) => {
        sidecarCalls.push(m);
        if (m === 'expose/unexpose') return { ok: true, backup: { dir: path.join(home, '.copilot', 'jobs-backups', 'x'), my_edits: 'x', edited: [] } } as never;
        return loaded as never;
      },
    });
    await engine.onActivate();
    assert.deepEqual(sidecarCalls, ['expose/unexpose', 'hardline/restorable', 'expose/load']);
    assert.equal(enabled, false, 'jobs.expose.enabled is now false');
    assert.ok(!fs.existsSync(path.join(root, UNINSTALL_MARKER)), 'marker cleared');
    assert.ok(fs.existsSync(path.join(root, 'manifest.json')) && fs.existsSync(path.join(root, 'models.json')), 'the exposed folder is never deleted');
    assert.match(infos[0]!, /back to the contained version/);
    assert.match(infos[0]!, /jobs-backups/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('clearing the marker removes that one file and nothing else', () => {
  const home = tmpHome();
  try {
    const root = expose(home);
    fs.writeFileSync(path.join(root, UNINSTALL_MARKER), '{}');
    clearUninstallMarker(root);
    assert.ok(!hasUninstallMarker(root));
    assert.ok(fs.existsSync(path.join(root, 'models.json')));
    clearUninstallMarker(root); // already gone: no error
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function userDir(home: string, edition: string): string {
  const base = process.platform === 'win32' ? path.join(home, 'AppData', 'Roaming') : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : path.join(home, '.config');
  return path.join(base, edition, 'User');
}

function exposeAt(root: string): void {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'manifest.json'), '{"version":"0.1.0","files":{}}');
}

test('a custom jobs.expose.path in a (JSONC) user settings.json gets the marker, for Stable, Insiders and a profile', () => {
  const home = tmpHome();
  try {
    const stable = path.join(home, 'work', 'my-jobs');
    const insiders = path.join(home, 'ins', 'jobs');
    const profile = path.join(home, 'prof', 'jobs');
    const hidden = path.join(home, 'commented-out');
    for (const r of [stable, insiders, profile, hidden]) exposeAt(r);
    fs.mkdirSync(userDir(home, 'Code'), { recursive: true });
    fs.writeFileSync(
      path.join(userDir(home, 'Code'), 'settings.json'),
      `\uFEFF// my settings\n{\n  /* the folder */\n  "jobs.expose.path": ${JSON.stringify(stable)}, // custom\n  "url": "http://x//y",\n  // "jobs.expose.path": ${JSON.stringify(hidden)},\n}\n`,
    );
    fs.mkdirSync(userDir(home, 'Code - Insiders'), { recursive: true });
    fs.writeFileSync(path.join(userDir(home, 'Code - Insiders'), 'settings.json'), JSON.stringify({ 'jobs.expose.path': insiders }));
    fs.mkdirSync(path.join(userDir(home, 'Code'), 'profiles', 'abc123'), { recursive: true });
    fs.writeFileSync(path.join(userDir(home, 'Code'), 'profiles', 'abc123', 'settings.json'), `{ "jobs.expose.path": ${JSON.stringify(profile)} }`);
    assert.equal(runHook(home).status, 0);
    for (const r of [stable, insiders, profile]) assert.ok(fs.existsSync(path.join(r, UNINSTALL_MARKER)), `marker in ${r}`);
    assert.ok(!fs.existsSync(path.join(hidden, UNINSTALL_MARKER)), 'a commented-out setting is not read');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a custom path is found with ~/, the default folder is still marked, and a broken settings.json never fails the hook', () => {
  const home = tmpHome();
  try {
    const custom = path.join(home, 'cust');
    exposeAt(custom);
    const dflt = expose(home);
    fs.mkdirSync(userDir(home, 'Code'), { recursive: true });
    fs.writeFileSync(path.join(userDir(home, 'Code'), 'settings.json'), '{ "jobs.expose.path": "~/cust" }');
    fs.mkdirSync(userDir(home, 'Code - Insiders'), { recursive: true });
    fs.writeFileSync(path.join(userDir(home, 'Code - Insiders'), 'settings.json'), '{ not json at all');
    assert.equal(runHook(home).status, 0);
    assert.ok(fs.existsSync(path.join(custom, UNINSTALL_MARKER)));
    assert.ok(fs.existsSync(path.join(dflt, UNINSTALL_MARKER)));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
