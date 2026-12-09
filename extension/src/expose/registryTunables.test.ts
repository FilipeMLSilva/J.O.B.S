import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { tunable, setTunableSource } from '../resilience/tunables.js';
import { RegistryTunables } from './registryTunables.js';
import { TunablesLoader, TUNABLES_FILE } from './tunables.js';

test('tunables.json drives the central registry live, per key, and reaches the sidecar', async () => {
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'jobs-tun-'));
  const pushed: Record<string, number>[] = [];
  const warns: string[] = [];
  const reg = new RegistryTunables(async (v) => void pushed.push(v));
  const loader = new TunablesLoader(reg, (m) => warns.push(m));
  try {
    assert.equal(tunable('retry.gh.attempts'), 3);
    fs.writeFileSync(nodePath.join(root, TUNABLES_FILE), JSON.stringify({ 'retry.gh.attempts': 6, 'retry.baseMs': 5 }));
    loader.load(root);
    await reg.flush();
    assert.equal(tunable('retry.gh.attempts'), 6, 'applies at once');
    assert.equal(tunable('retry.baseMs'), 500, 'out of range: the built-in for that key');
    assert.match(warns[0]!, /retry\.baseMs: must be between 10 and 60000/);
    assert.deepEqual(pushed.at(-1), { 'retry.gh.attempts': 6 });
    fs.rmSync(nodePath.join(root, TUNABLES_FILE));
    loader.load(root);
    await reg.flush();
    assert.equal(tunable('retry.gh.attempts'), 3);
    assert.deepEqual(pushed.at(-1), {});
  } finally {
    setTunableSource(undefined);
  }
});
