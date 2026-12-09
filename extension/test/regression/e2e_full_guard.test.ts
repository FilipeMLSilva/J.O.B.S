// A full real-window E2E suite never starts by accident on a developer machine: it needs CI or --full; a targeted run (--only, one part) is always fine.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

interface Guard {
  REFUSAL: string;
  isTargeted(args: string[]): boolean;
  fullRunRefusal(args: string[], env?: Record<string, string | undefined>): string;
}
const scripts = path.join(__dirname, '..', '..', 'scripts');
const load = async (): Promise<Guard> => (await import(pathToFileURL(path.join(scripts, 'e2e', 'fullGuard.mjs')).href)) as Guard;

test('a full run (no --only, no single part) is refused locally with the one-line message', async () => {
  const g = await load();
  for (const args of [[], ['--stage', 'm4'], ['--suite', 'po', '--theme', 'dark'], ['--part', 'all'], ['--parts', 'cockpit,worktree'], ['--only', '']]) {
    assert.equal(g.fullRunRefusal(args, {}), g.REFUSAL, JSON.stringify(args));
  }
  assert.match(g.REFUSAL, /^Full suites run in CI when a version is published \(Actions > e2e\)\. Locally run a targeted set with --only F07,F09, or pass --full to run everything here\.$/);
});

test('a targeted run is allowed: --only, one --part, one --parts entry', async () => {
  const g = await load();
  for (const args of [['--only', 'F07,F09'], ['--only', 'K01', '--screen', 'primary'], ['--part', 'cockpit'], ['--parts', 'v240']]) {
    assert.equal(g.isTargeted(args), true, JSON.stringify(args));
    assert.equal(g.fullRunRefusal(args, {}), '', JSON.stringify(args));
  }
});

test('CI or --full allows a full run', async () => {
  const g = await load();
  assert.equal(g.fullRunRefusal([], { CI: 'true' }), '');
  assert.equal(g.fullRunRefusal(['--full'], {}), '');
  assert.equal(g.fullRunRefusal(['--part', 'all', '--full'], {}), '');
});

test('each e2e entry script exits 2 with the refusal on a full run (no window is opened)', () => {
  for (const script of ['e2e-vscode.mjs', 'e2e-ui.mjs', 'e2e-all.mjs', 'e2e-v2.mjs']) {
    const args = script === 'e2e-v2.mjs' ? ['--part', 'all'] : script === 'e2e-ui.mjs' ? ['--suite', 'po'] : [];
    const env = { ...process.env, CI: '' };
    const r = spawnSync(process.execPath, [path.join(scripts, script), ...args], { encoding: 'utf8', env, timeout: 30000 });
    assert.equal(r.status, 2, `${script}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /Full suites run in CI when a version is published/, script);
  }
});
