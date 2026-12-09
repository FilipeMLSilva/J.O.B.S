import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditExportEngine, recentMonths } from './engine.js';
import { FakeAuditClock, FakeAuditPrompter, FakeAuditSidecar } from './fakePorts.js';

function build(now = new Date('2026-09-30T10:00:00Z')) {
  const sidecar = new FakeAuditSidecar();
  const prompter = new FakeAuditPrompter();
  const engine = new AuditExportEngine({
    sidecar,
    prompter,
    clock: new FakeAuditClock(now),
    storagePath: '/storage',
  });
  return { sidecar, prompter, engine };
}

test('recentMonths lists the current month and the previous ones, crossing a year boundary', () => {
  assert.deepEqual(recentMonths(new Date('2026-02-10T00:00:00Z'), 4), ['2026-02', '2026-01', '2025-12', '2025-11']);
});

test('picking a month asks the sidecar for exactly that month and reports the result', async () => {
  const { sidecar, prompter, engine } = build();
  prompter.pick = '2026-08';

  const result = await engine.exportAudit();

  assert.equal(prompter.offered[0][0], '2026-09', 'the current month is offered first');
  assert.deepEqual(sidecar.calls, [{ method: 'audit/export', params: { storagePath: '/storage', month: '2026-08' } }]);
  assert.equal(prompter.shown.length, 1);
  assert.equal(result?.prs, 2);
});

test('dismissing the picker exports nothing', async () => {
  const { sidecar, prompter, engine } = build();
  prompter.pick = undefined;
  assert.equal(await engine.exportAudit(), undefined);
  assert.equal(sidecar.calls.length, 0);
  assert.equal(prompter.shown.length, 0);
});

test('an explicit month skips the picker', async () => {
  const { sidecar, prompter, engine } = build();
  await engine.exportAudit('2026-07');
  assert.equal(prompter.offered.length, 0);
  assert.equal((sidecar.calls[0].params as { month: string }).month, '2026-07');
});

test('a sidecar failure is shown to the user, not thrown', async () => {
  const { sidecar, prompter, engine } = build();
  sidecar.failWith = new Error('month must look like 2026-09');
  const result = await engine.exportAudit('bad');
  assert.equal(result, undefined);
  assert.match(prompter.errors[0], /Audit export failed: month must look like/);
  assert.equal(prompter.shown.length, 0);
});
