// Item 1: the Jira writer is built on first use, so a Developer Jira action works with no cockpit ever opened. Driven through lmToolActionPorts (the Developer action path), not the holder alone.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LmToolDeps } from '../../lmtools/core.js';
import { lmToolActionPorts } from '../../lmtools/devActionPorts.js';
import type { JiraPort } from '../../jira/types.js';
import { JiraPoWriter } from './jiraWriter.js';
import { lazyHolder } from './lazyWriter.js';

const deps = {} as unknown as LmToolDeps;

test('the holder builds nothing until first use, then always the same instance', () => {
  const h = lazyHolder<{ n: number }>();
  assert.equal(h.get(), undefined, 'not armed: nothing to give');
  let built = 0;
  h.arm(() => ({ n: ++built }));
  assert.equal(built, 0, 'arming builds nothing');
  const a = h.get();
  assert.equal(h.get(), a);
  assert.equal(built, 1);
});

test('a Developer Jira comment is written through the lazily built writer, with no cockpit opened', async () => {
  const comments: string[] = [];
  const jira = { comment: async (_k: string, t: string) => void comments.push(t) } as unknown as JiraPort;
  const h = lazyHolder<JiraPoWriter>();
  let built = 0;
  h.arm(() => (built++, new JiraPoWriter({ jira, gate: { mode: async () => 'dev', stopped: async () => false } })));
  const ports = lmToolActionPorts({
    defs: [],
    deps,
    jira: { writer: { apply: async (op, consent, exception) => (h.get() ? h.get()!.apply(op, consent, exception) : { kind: 'refused' as const, reason: 'not ready' }) }, ask: async () => true },
  });
  assert.equal(built, 0, 'nothing built before the action');
  const input = { key: 'ABC-1', text: 'Deployed to non-prod.' };
  const g = await ports.gate('jobs_jiraComment', input);
  assert.equal((await (g as Extract<typeof g, { kind: 'wait' }>).settled).approved, true);
  const ran = await ports.run('jobs_jiraComment', input);
  assert.equal(ran.ok, true, ran.text);
  assert.deepEqual(comments, ['Deployed to non-prod.']);
  assert.equal(built, 1);
});
