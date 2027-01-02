//

import '../../extension/src/testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApprovalPort } from '../../extension/src/autonomy/approvals.js';
import { skipsAction } from '../../extension/src/autonomy/perGate.js';
import { loadConfig } from './config.js';
import { portFor } from './autonomyPort.js';

const cfg = (env: Record<string, string>) => loadConfig({ env: env as NodeJS.ProcessEnv, cwd: '/x' });
const NONE = { planning: false, validation: false, docs: false, commitPush: false, pr: false, reviews: false, decisions: false, openOnClick: false };

test('nothing set: no gate is skipped', () => {
  const c = cfg({});
  assert.deepEqual(c.autonomousSkips, NONE);
  assert.equal(c.autonomous, false);
});

test('the old jobs.autonomous true turns on all eight', () => {
  const c = cfg({ JOBS_AUTONOMOUS: 'true' });
  assert.deepEqual(c.autonomousSkips, { planning: true, validation: true, docs: true, commitPush: true, pr: true, reviews: true, decisions: true, openOnClick: true });
  assert.equal(c.autonomous, true);
});

test('each jobs.autonomous.skip.<gate> switch is read on its own', () => {
  const c = cfg({ JOBS_AUTONOMOUS_SKIP_PLANNING: 'true', JOBS_AUTONOMOUS_SKIP_COMMITPUSH: 'true' });
  assert.deepEqual(c.autonomousSkips, { ...NONE, planning: true, commitPush: true });
  assert.equal(c.autonomous, false, 'the master is "all eight"');
});

test('a config file with nested skip keys is read', () => {
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-skip-'));
  try {
    const file = path.join(dir, 'c.json');
    fs.writeFileSync(file, JSON.stringify({ jobs: { autonomous: { skip: { validation: true, pr: true } } } }));
    const c = loadConfig({ file, env: {} as NodeJS.ProcessEnv, cwd: '/x' });
    assert.deepEqual(c.autonomousSkips, { ...NONE, validation: true, pr: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the approval port follows the per-gate switches: a skipped gate is not asked, the others are', async () => {
  const c = cfg({ JOBS_AUTONOMOUS_SKIP_PLANNING: 'true' });
  const asked: string[] = [];
  const port = createApprovalPort({ ask: async (title) => (asked.push(title), true), ...portFor(c), allowPushAndPr: () => false });
  const plan = await port.request({ action: 'plan-approve', title: 'plan?', detail: '', label: 'Yes', subject: 'A-1' });
  assert.equal(plan.how, 'autonomous');
  assert.deepEqual(asked, [], 'planning was skipped');
  await port.request({ action: 'validate', title: 'validate?', detail: '', label: 'Yes', subject: 'A-1' });
  assert.deepEqual(asked, ['validate?']);
  assert.equal(skipsAction(c.autonomousSkips, 'plan-approve'), true);
});
