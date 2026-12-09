// J9: the real runner must keep large output and must never call an overflow "not installed".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NodeCommandRunner } from './nodePorts.js';

const writeBytes = (n: number): string[] => ['-e', `process.stdout.write('x'.repeat(${n}))`];

test('NodeCommandRunner keeps 300,000 bytes of stdout whole', async () => {
  const r = await new NodeCommandRunner().run(process.execPath, writeBytes(300_000));
  assert.equal(r.code, 0);
  assert.equal(r.stdout.length, 300_000);
});

test('NodeCommandRunner keeps 1.5 MB of stdout (past Node\'s default 1 MB limit)', async () => {
  const r = await new NodeCommandRunner().run(process.execPath, writeBytes(1_500_000));
  assert.equal(r.code, 0);
  assert.equal(r.stdout.length, 1_500_000);
});

test('an output overflow is reported as an overflow, never as "not installed" (code 127)', async () => {
  const r = await new NodeCommandRunner(undefined, 1000).run(process.execPath, writeBytes(300_000));
  assert.notEqual(r.code, 127);
  assert.match(r.stderr, /printed more than/);
  assert.doesNotMatch(r.stderr, /not installed/);
});

test('a command that does not exist is still code 127', async () => {
  const r = await new NodeCommandRunner().run('jobs-no-such-program-xyz', []);
  assert.equal(r.code, 127);
});
