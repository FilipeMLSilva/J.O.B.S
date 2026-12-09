// Self-tests of the runner's hard per-scenario time limit (testing-structure spec): a stuck scenario fails with
// "timed out after Ns", its process tree is killed, and the run carries on with the next one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scenarioLimitSec } from './run.mjs';

const SANDBOX = path.dirname(fileURLToPath(import.meta.url));
const run = (...ids) => spawnSync(process.execPath, [path.join(SANDBOX, 'run.mjs'), ...ids], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300000 });

test('the limit: timeoutSec, else 120, else 600 when slow', () => {
  assert.equal(scenarioLimitSec({}), 120);
  assert.equal(scenarioLimitSec(undefined), 120);
  assert.equal(scenarioLimitSec({ slow: true }), 600);
  assert.equal(scenarioLimitSec({ timeoutSec: 7 }), 7);
  assert.equal(scenarioLimitSec({ slow: true, timeoutSec: 30 }), 30);
  assert.equal(scenarioLimitSec({ timeoutSec: 0 }), 120, 'a zero or negative limit is not a limit');
  assert.equal(scenarioLimitSec({ timeoutSec: 'soon' }), 120);
});

test('no shipped scenario is left to the default when it is known to wait for real time', () => {
  const root = path.join(SANDBOX, 'scenarios');
  for (const d of fs.readdirSync(root)) {
    const def = JSON.parse(fs.readFileSync(path.join(root, d, 'scenario.json'), 'utf8'));
    if (def.env?.JIRA_DC_COLD_MS && Number(def.env.JIRA_DC_COLD_MS) >= 10000) assert.ok(def.slow, `${d} waits for a cold connector and must be marked slow`);
  }
});

test('z01: a scenario that hangs is killed at its timeoutSec, marked FAIL "timed out after 5s", and the run carries on', () => {
  const t0 = Date.now();
  const r = run('z01', 's05');
  const took = (Date.now() - t0) / 1000;
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /XFAIL\s+z01-runner-timeout/);
  assert.match(r.stdout, /failed as designed: timed out after 5s/);
  assert.match(r.stdout, /PASS\s+s05-no-token/, 'the scenario after the hung one still ran');
  assert.match(r.stdout, /2\/2 scenarios passed.*1 of them failed as designed/);
  assert.ok(took < 120, `took ${took} s: the hung scenario was not cut at 5 s`);
  const report = fs.readFileSync(path.join(SANDBOX, 'reports', 'z01-runner-timeout-latest.md'), 'utf8');
  assert.match(report, /FAIL: timed out after 5s/);
  assert.match(report, /killed: scenario-timeout/);
});
