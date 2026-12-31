import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unavailableReason } from '../devagent/pipeline/suiteUnavailable.js';
import { pipelineGitRefusal } from '../devagent/pipeline/gitOps.js';
import { plainRef } from './refName.js';

test('a branch name git accepts is accepted: accents, #, @ and quotes', () => {
  for (const name of ['main', 'feature/ABC-1-correção', 'fix/#42', 'user@host/x', "o'brien/fix", 'release/2.5.x', 'a+b']) assert.equal(plainRef(name), true, name);
});

test('the pipeline pushes a branch with an accent, and still no option in its place', () => {
  assert.equal(pipelineGitRefusal(['push', '-u', 'origin', 'fix/correção-#42']), undefined);
  assert.ok(pipelineGitRefusal(['push', '-u', 'origin', '--force']));
  assert.ok(pipelineGitRefusal(['push', '-u', 'origin', '+main']));
});

test('a name git refuses, an option or a force refspec is refused', () => {
  for (const name of ['', '-f', '--force', '+main', 'a..b', 'a b', 'a\nb', 'a:b', 'a~1', 'a^', 'x.lock', 'x/', '/x', 'a//b', '@', 'a@{1}', '.x', 'a/.b']) assert.equal(plainRef(name), false, JSON.stringify(name));
  assert.equal(plainRef(undefined), false);
});

test('a tool that could not start is named, and a package manager that did start is not blamed', async () => {
  const probe = { onPath: async () => true } as never;
  assert.match((await unavailableReason('sh: 1: jest: not found', 127, 'npm', probe))!, /not installed: jest$/);
  assert.match((await unavailableReason("'vitest' is not recognized as an internal or external command", 9009, 'yarn', probe))!, /not installed: vitest$/);
  assert.match((await unavailableReason('', 127, 'pytest', probe))!, /not installed: pytest$/);
  assert.equal(await unavailableReason('', 127, 'npm', probe), 'a tool the suite needs is not installed');
});
