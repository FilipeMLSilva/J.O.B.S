import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HealthEngine } from './engine.js';
import { FakeHealthPrompter, FakeHealthRepos, FakeHealthSidecar } from './fakePorts.js';

function build(repos: string[] = []) {
  const sidecar = new FakeHealthSidecar();
  const prompter = new FakeHealthPrompter();
  const engine = new HealthEngine({ sidecar, prompter, repos: new FakeHealthRepos(repos), storagePath: '/storage' });
  return { sidecar, prompter, engine };
}

test('the report is requested for the storage path and the configured repos, then shown', async () => {
  const { sidecar, prompter, engine } = build(['/a', '/b']);
  const result = await engine.report();
  assert.deepEqual(sidecar.calls, [{ method: 'health/report', params: { storagePath: '/storage', repos: ['/a', '/b'] } }]);
  assert.equal(prompter.shown.length, 1);
  assert.equal(result?.sections, 6);
});

test('a sidecar failure is shown to the user, not thrown', async () => {
  const { sidecar, prompter, engine } = build();
  sidecar.failWith = new Error('sidecar down');
  assert.equal(await engine.report(), undefined);
  assert.match(prompter.errors[0], /Health report failed: sidecar down/);
  assert.equal(prompter.shown.length, 0);
});

const EXTHOST = [
  '2026-11-19 09:14:02.100 [info] ExtensionService#_doActivateExtension filipemlsilva.jobs, startup: true, activationEvent: \'onStartupFinished\'',
  '2026-11-19 09:14:11.482 [warning] [ms-python.python] Timed out while searching for **/pylock.*.toml (workspaceContains)',
  '2026-11-19 09:14:12.000 [info] something else',
].join('\n');

test('S3a 17.9: the report names a workspaceContains timeout from the extension host log, with the advice', async () => {
  const engine = new HealthEngine({ sidecar: new FakeHealthSidecar(), prompter: new FakeHealthPrompter(), repos: new FakeHealthRepos([]), storagePath: '/s', exthostLog: () => EXTHOST });
  const result = await engine.report();
  assert.equal(result?.sections, 7);
  assert.match(result!.markdown, /## A start-up wait that is not J\.O\.B\.S/);
  assert.match(result!.markdown, /`\*\*\/pylock\.\*\.toml` \(ms-python\.python\)/);
  assert.match(result!.markdown, /files\.exclude/);
  assert.match(result!.summaryLine, /workspaceContains/);
});

test('S3a 17.9: no timeout in the log, or no log, adds nothing to the report', async () => {
  for (const log of ['2026-11-19 09:14:02.100 [info] all quiet', undefined]) {
    const engine = new HealthEngine({ sidecar: new FakeHealthSidecar(), prompter: new FakeHealthPrompter(), repos: new FakeHealthRepos([]), storagePath: '/s', exthostLog: () => log });
    const result = await engine.report();
    assert.equal(result?.sections, 6);
    assert.ok(!/start-up wait/.test(result!.markdown));
  }
});

test('F2b 17.7: the report ends with the last start-up section when the engine is given a start-up record', { timeout: 10_000 }, async () => {
  const sidecar = new FakeHealthSidecar();
  const prompter = new FakeHealthPrompter();
  const rec = { id: 'x', at: '2026-11-20T08:00:00.000Z', totalMs: 900, marks: [{ name: 'storage-handover', atMs: 40, sinceMs: 40 }, { name: 'activate-end', atMs: 900, sinceMs: 860 }] };
  const engine = new HealthEngine({ sidecar, prompter, repos: new FakeHealthRepos([]), storagePath: '/s', startup: () => rec });
  const result = await engine.report();
  assert.equal(result?.sections, 7);
  assert.match(result!.markdown, /## Last start/);
  assert.match(result!.markdown, /activate-end: 860 ms \(at 900 ms\)/);
  const none = new HealthEngine({ sidecar: new FakeHealthSidecar(), prompter: new FakeHealthPrompter(), repos: new FakeHealthRepos([]), storagePath: '/s', startup: () => undefined });
  assert.match((await none.report())!.markdown, /No start-up record yet/);
  const plain = new HealthEngine({ sidecar: new FakeHealthSidecar(), prompter: new FakeHealthPrompter(), repos: new FakeHealthRepos([]), storagePath: '/s' });
  assert.ok(!/Last start/.test((await plain.report())!.markdown), 'no option, no section');
});
