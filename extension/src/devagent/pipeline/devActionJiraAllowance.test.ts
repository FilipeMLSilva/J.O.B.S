// The allowance `dev-action-jira-write`. In Dev mode, after the person's panel click, a Developer action may write ONLY a Jira comment or
// link, from the devActions path, through JiraPoWriter. Every other PO write stays refused in Dev mode, also when handed the token.

import '../../testEnv.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ALLOWANCE_HARDLINES, FLOOR_IDS, RULE_IDS, isAllowanceId } from '../../hardlines/index.js';
import type { LmToolDeps } from '../../lmtools/core.js';
import { lmToolActionPorts } from '../../lmtools/devActionPorts.js';
import { DEV_ACTION_JIRA_ALLOWANCE, DISPUTE_STORY_ALLOWANCE, JiraPoWriter } from '../../po/actions/jiraWriter.js';
import type { JiraPort } from '../../jira/types.js';
import type { PoConsent, PoWriteOp } from '../../po/actions/types.js';

const deps = {} as unknown as LmToolDeps;

function rig(click: boolean) {
  const writes: string[] = [];
  const jira = { comment: async (_k: string, t: string) => void writes.push(`comment:${t}`), linkIssues: async (a: string, b: string) => void writes.push(`link:${a}>${b}`) } as unknown as JiraPort;
  const writer = new JiraPoWriter({ jira, gate: { mode: async () => 'dev', stopped: async () => false } });
  const ports = lmToolActionPorts({ defs: [], deps, jira: { writer, ask: async () => click } });
  return { ports, writer, writes };
}
async function go(r: ReturnType<typeof rig>, tool: string, input: Record<string, unknown>) {
  const g = await r.ports.gate(tool, input);
  assert.equal(g.kind, 'wait');
  const settled = await (g as Extract<typeof g, { kind: 'wait' }>).settled;
  return { settled, ran: await r.ports.run(tool, input) };
}

test('D5 (a): in Dev mode, after the click, a Jira comment and a Jira link go through', { timeout: 20_000 }, async () => {
  const r = rig(true);
  const c = await go(r, 'jobs_jiraComment', { key: 'ABC-1', text: 'Deployed.' });
  assert.equal(c.settled.approved, true);
  assert.equal(c.ran.ok, true, c.ran.text);
  const l = await go(r, 'jobs_jiraLink', { key: 'ABC-1', to: 'ABC-2' });
  assert.equal(l.ran.ok, true, l.ran.text);
  assert.deepEqual(r.writes, ['comment:Deployed.', 'link:ABC-1>ABC-2']);
});

test('D5 (b): no click: refused, nothing written', { timeout: 20_000 }, async () => {
  const r = rig(false);
  const c = await go(r, 'jobs_jiraComment', { key: 'ABC-1', text: 'Deployed.' });
  assert.equal(c.settled.approved, false);
  assert.equal(c.ran.ok, false);
  assert.deepEqual(r.writes, []);
  // the token alone is not a click: the writer itself refuses a non-click consent
  const w = rig(true).writer;
  const op: PoWriteOp = { kind: 'comment', key: 'ABC-1', text: 'x' };
  for (const consent of [{ via: 'autonomy', text: 'auto' }, { via: 'tool-confirmation', text: 'tool' }] as PoConsent[]) {
    assert.equal((await w.apply(op, consent, DEV_ACTION_JIRA_ALLOWANCE)).kind, 'refused', consent.via);
  }
  assert.equal((await w.apply(op, { via: 'panel-click', text: 'ok' })).kind, 'refused', 'a panel click without the token is still a Dev-mode refusal');
});

test('D5 (c): any other PO write in Dev mode is still refused, even with the token and the click', { timeout: 20_000 }, async () => {
  const { writer, writes } = rig(true);
  const consent: PoConsent = { via: 'panel-click', text: 'Do it?' };
  const others: PoWriteOp[] = [
    { kind: 'close', key: 'ABC-1', how: 'done' },
    { kind: 'labels', key: 'ABC-1', add: ['x'], remove: [] },
    { kind: 'epic', key: 'ABC-1', epic: 'ABC-9' },
    { kind: 'createEpic', key: 'ABC-1', project: 'ABC', name: 'E' },
    { kind: 'createTicket', key: 'draft-1', project: 'ABC', summary: 's', description: 'd', issueType: 'Story' },
  ];
  for (const op of others) {
    // (the dispute token legitimately opens a createTicket: that is its own allowance, tested in disputeInDev.test.ts)
    for (const token of op.kind === 'createTicket' ? [DEV_ACTION_JIRA_ALLOWANCE] : [DEV_ACTION_JIRA_ALLOWANCE, DISPUTE_STORY_ALLOWANCE]) {
      const out = await writer.apply(op, consent, token);
      assert.equal(out.kind, 'refused', `${op.kind} with ${token.allowance}`);
      assert.match((out as { reason: string }).reason, /Dev mode/);
    }
  }
  // and the dispute token does not open a comment or a link
  assert.equal((await writer.apply({ kind: 'comment', key: 'ABC-1', text: 'x' }, consent, DISPUTE_STORY_ALLOWANCE)).kind, 'refused');
  assert.deepEqual(writes, []);
});

test('D5: the allowance is a plain registry entry with its site and tests, the ports pass it, register.ts wires `jira`', { timeout: 20_000 }, () => {
  const h = ALLOWANCE_HARDLINES.find((x) => x.id === 'dev-action-jira-write')!;
  assert.ok(h && isAllowanceId('dev-action-jira-write'));
  assert.equal(h.exceptionTo, 'po-write-needs-po-mode');
  assert.ok(!(RULE_IDS as readonly string[]).includes(h.id) && !(FLOOR_IDS as readonly string[]).includes(h.id));
  const SRC = join(__dirname, '..', '..');
  for (const s of h.sites) assert.ok(readFileSync(join(SRC, s.file), 'utf8').replace(/\/\/.*$/gm, '').includes(s.call), `${s.file} holds ${s.call}`);
  for (const t of h.tests) assert.ok(readFileSync(join(SRC, t.file), 'utf8').includes(t.title), `${t.file} holds a test titled "${t.title}"`);
  assert.match(readFileSync(join(SRC, 'lmtools', 'devActionPorts.ts'), 'utf8'), /DEV_ACTION_JIRA_ALLOWANCE/);
  assert.match(readFileSync(join(SRC, 'lmtools', 'register.ts'), 'utf8').replace(/\/\/.*$/gm, ''), /lmToolActionPorts\([^;]*jira:/s);
});
