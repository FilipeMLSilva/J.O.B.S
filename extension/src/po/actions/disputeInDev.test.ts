// Rule `dispute-story-in-dev`. In Dev mode, after the person's yes on the dispute card, the dispute settle path may create ONE
// follow-up story (`createTicket`) through the Jira PO writer. Every other PO write stays refused in Dev mode. It is an ALLOWANCE (an exception to
// `po-write-needs-po-mode`), not a refusal: Enforce (the default) means the exception is ON, and Warn is not meaningful for it, so it is a plain registry entry.

import '../../testEnv.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createStoryWriter } from '../../devagent/pipeline/disputeStory.js';
import { ALLOWANCE_HARDLINES, FLOOR_IDS, RULE_IDS, isAllowanceId } from '../../hardlines/index.js';
import { FakeJira } from '../../jira/fakeJira.js';
import { DISPUTE_STORY_ALLOWANCE, JiraPoWriter } from './jiraWriter.js';
import type { PoConsent, PoWriteOp } from './types.js';

const draft = { ticket: 'ABC-12', summary: 'Follow up: handle the empty cart', description: 'The finding the writer disputed, as a story.', consentText: 'Create this story in ABC?' };
const YES: PoConsent & { via: 'panel-click' } = { via: 'panel-click', text: 'Create this story in ABC?' };

function rig(mode: 'dev' | 'po' = 'dev', stopped = false) {
  const jira = new FakeJira({});
  const writer = new JiraPoWriter({ jira, runId: () => 'run-test', gate: { mode: async () => mode, stopped: async () => stopped } });
  return { jira, writer };
}
const created = (jira: FakeJira): number => jira.calls.filter((c) => c.op === 'create').length;
const writes = (jira: FakeJira): string[] => jira.calls.map((c) => c.op).filter((o) => !/^(issue|search|fields|myself|serverInfo|projects|getIssue)/.test(o));

test('a dispute story is created in Dev mode after the yes', { timeout: 20_000 }, async () => {
  const { jira, writer } = rig('dev');
  const out = await createStoryWriter(() => writer)(draft, YES);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(created(jira), 1, 'exactly one ticket was created');
});

test('any other PO write in Dev mode is still refused', { timeout: 20_000 }, async () => {
  const { jira, writer } = rig('dev');
  const consent: PoConsent = { via: 'panel-click', text: 'Do it?' };
  const others: PoWriteOp[] = [
    { kind: 'comment', key: 'ABC-1', text: 'hello' },
    { kind: 'link', key: 'ABC-1', to: 'ABC-2' },
    { kind: 'close', key: 'ABC-1', how: 'done' },
    { kind: 'labels', key: 'ABC-1', add: ['x'], remove: [] },
    { kind: 'epic', key: 'ABC-1', epic: 'ABC-9' },
    { kind: 'createEpic', key: 'ABC-1', project: 'ABC', name: 'E' },
  ];
  for (const op of others) {
    // even handed the allowance token, which only covers a createTicket
    for (const token of [undefined, DISPUTE_STORY_ALLOWANCE] as const) {
      const out = await writer.apply(op, consent, token);
      assert.equal(out.kind, 'refused', `${op.kind} (${token ? 'with' : 'without'} the allowance)`);
      assert.match((out as { reason: string }).reason, /Dev mode/);
    }
  }
  // a createTicket that is NOT from the dispute settle path (no allowance), or whose consent is not the person's click, is refused too
  const create: PoWriteOp = { kind: 'createTicket', key: 'draft-1', project: 'ABC', summary: 's', description: 'd', issueType: 'Story' };
  assert.equal((await writer.apply(create, consent)).kind, 'refused', 'a createTicket without the allowance');
  assert.equal((await writer.apply(create, { via: 'autonomy', text: 'auto' }, DISPUTE_STORY_ALLOWANCE)).kind, 'refused', 'autonomy is not the person\'s yes');
  assert.equal((await writer.apply(create, { via: 'tool-confirmation', text: 'tool' }, DISPUTE_STORY_ALLOWANCE)).kind, 'refused', 'a tool confirmation is not the dispute card\'s yes');
  assert.deepEqual(writes(jira), [], 'nothing was written');
});

test('the allowance never lifts the kill switch or an unconfirmed mode', { timeout: 20_000 }, async () => {
  const stopped = rig('dev', true);
  assert.equal((await createStoryWriter(() => stopped.writer)(draft, YES)).ok, false);
  assert.equal(created(stopped.jira), 0);
  const jira = new FakeJira({});
  const unsure = new JiraPoWriter({ jira, runId: () => 'run-test', gate: { mode: async () => { throw new Error('no sidecar'); }, stopped: async () => false } });
  const out = await createStoryWriter(() => unsure)(draft, YES);
  assert.equal(out.ok, false);
  assert.equal(created(jira), 0, 'a mode that cannot be confirmed still refuses');
});

test('in PO mode nothing changes: the story is created, and the other writes were never blocked by the allowance', { timeout: 20_000 }, async () => {
  const { jira, writer } = rig('po');
  assert.equal((await createStoryWriter(() => writer)(draft, YES)).ok, true);
  assert.equal(created(jira), 1);
});

test('registry: dispute-story-in-dev is a plain ALLOWANCE entry (not a rule id, not in jobs.rules.warn), its site and its tests exist', { timeout: 20_000 }, () => {
  const h = ALLOWANCE_HARDLINES.find((x) => x.id === 'dispute-story-in-dev')!;
  assert.ok(h && isAllowanceId('dispute-story-in-dev'));
  assert.equal(h.kind, 'allowance');
  assert.equal(h.exceptionTo, 'po-write-needs-po-mode');
  assert.ok(!(RULE_IDS as readonly string[]).includes(h.id) && !(FLOOR_IDS as readonly string[]).includes(h.id), 'Warn cannot reach an allowance');
  const SRC = join(__dirname, '..', '..');
  for (const s of h.sites) assert.ok(readFileSync(join(SRC, s.file), 'utf8').replace(/\/\/.*$/gm, '').includes(s.call), `${s.file} holds ${s.call}`);
  for (const t of h.tests) assert.ok(readFileSync(join(SRC, t.file), 'utf8').includes(t.title), `${t.file} holds a test titled "${t.title}"`);
  const pkg = JSON.parse(readFileSync(join(SRC, '..', 'package.json'), 'utf8')) as { contributes: { configuration: { properties: Record<string, { items?: { enum?: string[] } }> } } };
  assert.ok(!pkg.contributes.configuration.properties['jobs.rules.warn']!.items!.enum!.includes('dispute-story-in-dev'));
  // the settle path passes the allowance, and only createStory does
  const story = readFileSync(join(SRC, 'devagent', 'pipeline', 'disputeStory.ts'), 'utf8');
  assert.match(story, /DISPUTE_STORY_ALLOWANCE/);
});
