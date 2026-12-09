// A Jira-write Developer action goes through JiraPoWriter with the person's click as its consent. Until consent is given it is refused, never run.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LmToolDeps } from '../../lmtools/core.js';
import { lmToolActionPorts } from '../../lmtools/devActionPorts.js';
import { JiraPoWriter } from '../../po/actions/jiraWriter.js';
import type { JiraPort } from '../../jira/types.js';
import type { PoAllowance, PoConsent, PoWriteOp } from '../../po/actions/types.js';

const deps = {} as unknown as LmToolDeps;
const INPUT = { key: 'ABC-1', text: 'Deployed to non-prod.' };

function rig(opts: { click?: boolean; wired?: boolean; mode?: 'dev' | 'po' }) {
  const comments: string[] = [];
  const jira = { comment: async (_k: string, t: string) => void comments.push(t) } as unknown as JiraPort;
  const writer = new JiraPoWriter({ jira, gate: { mode: async () => opts.mode ?? 'po', stopped: async () => false } });
  const applied: { op: PoWriteOp; consent: PoConsent }[] = [];
  const spy = { apply: async (op: PoWriteOp, consent: PoConsent, exception?: PoAllowance) => (applied.push({ op, consent }), writer.apply(op, consent, exception)) };
  const asked: string[] = [];
  const ports = lmToolActionPorts({
    defs: [],
    deps,
    ...(opts.wired === false ? {} : { jira: { writer: spy, ask: async (text: string) => (asked.push(text), opts.click === true) } }),
  });
  return { ports, applied, asked, comments };
}

test('D4 (5): with no consent path wired a Jira write action is refused and never run', async () => {
  const r = rig({ wired: false });
  const g = await r.ports.gate('jobs_jiraComment', INPUT);
  assert.equal(g.kind, 'refuse');
  assert.deepEqual(r.applied, []);
  const ran = await r.ports.run('jobs_jiraComment', INPUT);
  assert.equal(ran.ok, false, 'run without a consent is refused too');
  assert.deepEqual(r.comments, []);
});

test('D4 (5): the person says no: nothing is written', async () => {
  const r = rig({ click: false });
  const g = await r.ports.gate('jobs_jiraComment', INPUT);
  assert.equal(g.kind, 'wait');
  const settled = await (g as Extract<typeof g, { kind: 'wait' }>).settled;
  assert.equal(settled.approved, false);
  assert.equal((await r.ports.run('jobs_jiraComment', INPUT)).ok, false);
  assert.deepEqual(r.comments, []);
  assert.match(r.asked[0]!, /ABC-1/);
});

test('D4 (5): the person clicks yes: the write goes through JiraPoWriter with a panel-click consent, once', async () => {
  const r = rig({ click: true });
  const g = await r.ports.gate('jobs_jiraComment', INPUT);
  assert.equal(g.kind, 'wait');
  assert.equal((await (g as Extract<typeof g, { kind: 'wait' }>).settled).approved, true);
  const ran = await r.ports.run('jobs_jiraComment', INPUT);
  assert.equal(ran.ok, true, ran.text);
  assert.deepEqual(r.comments, ['Deployed to non-prod.']);
  assert.equal(r.applied.length, 1);
  assert.equal(r.applied[0]!.consent.via, 'panel-click');
  assert.ok(r.applied[0]!.consent.text.includes('ABC-1'));
  assert.equal((await r.ports.run('jobs_jiraComment', INPUT)).ok, false, 'the consent was for one write');
  assert.equal(r.comments.length, 1);
});

test('D4 (5): a Jira tool that maps to no write op is refused', async () => {
  const r = rig({ click: true });
  assert.equal((await r.ports.gate('jobs_jiraTransmogrify', INPUT)).kind, 'refuse');
});

test('D5 (was D4 refusal; ON PURPOSE): in Dev mode the click now carries the allowance `dev-action-jira-write`, so the comment is written; with no click it is still refused', async () => {
  const r = rig({ click: true, mode: 'dev' });
  const g = await r.ports.gate('jobs_jiraComment', INPUT);
  assert.equal((await (g as Extract<typeof g, { kind: 'wait' }>).settled).approved, true);
  const ran = await r.ports.run('jobs_jiraComment', INPUT);
  assert.equal(ran.ok, true, ran.text);
  assert.deepEqual(r.comments, ['Deployed to non-prod.']);
  const n = rig({ click: false, mode: 'dev' });
  const ng = await n.ports.gate('jobs_jiraComment', INPUT);
  await (ng as Extract<typeof ng, { kind: 'wait' }>).settled;
  assert.equal((await n.ports.run('jobs_jiraComment', INPUT)).ok, false);
  assert.deepEqual(n.comments, []);
});
