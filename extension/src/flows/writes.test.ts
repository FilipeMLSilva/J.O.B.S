import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeJira, restIssue, type FakeJiraSetup } from '../jira/fakeJira.js';
import { stepDef, STEPS } from './steps.js';
import type { Value } from './types.js';
import { thereOf, writeId, writeOf, WRITES, type WritePorts } from './writes.js';

const AT = { run: '2027-01-01T10:00:00.000Z/mine', step: 'w' };
const FLAG = { id: 'customfield_1', name: 'Flagged', custom: true } as NonNullable<FakeJiraSetup['fields']>[number];
function world(fields: Record<string, unknown> = {}, setup: FakeJiraSetup = {}, over: Partial<WritePorts> = {}) {
  const jira = new FakeJira({ issues: { 'ABC-1': restIssue('ABC-1', fields) }, fields: [FLAG], transitions: { default: [{ id: '5', name: 'Send to review', to: 'In Review' }, { id: '6', name: 'In Review', to: 'Done' }] }, ...setup });
  const posted: unknown[] = [];
  const claimed: string[] = [];
  const p: WritePorts = {
    jira: () => jira,
    postReview: async (r) => (posted.push(r), { posted: true }),
    reviewsOn: async () => [],
    madeMine: async (t) => void claimed.push(t),
    ...over,
  };
  const v = (x: Record<string, Value>): Record<string, Value> => ({ ticket: 'ABC-1', ...x });
  return { jira, posted, claimed, go: (id: string, x: Record<string, Value> = {}) => writeOf(p)(stepDef(id)!, v(x), AT), there: (id: string, x: Record<string, Value> = {}) => thereOf(p)(stepDef(id)!, v(x), AT) };
}
const MINE = { assignee: { name: 'alice' } };
const OTHER = { assignee: { name: 'bob', displayName: 'Alice A' } };
const SMALL: [string, Record<string, Value>][] = [['write.assign-me', {}], ['write.label', { label: 'seen' }], ['write.flag', {}], ['write.move', { to: 'In Review' }]];

test('every write of the catalogue is here, and the two that carry a text take only an approved one', () => {
  assert.deepEqual(STEPS.filter((s) => s.group === 'Write').map((s) => s.id).sort(), [...WRITES].sort());
  for (const id of ['write.post-review', 'write.comment']) {
    assert.equal(stepDef(id)!.in['text']!.kind, 'approved', id);
    assert.equal(stepDef(id)!.alone, 'never', id);
  }
  assert.equal(stepDef('write.label')!.in['label']!.kind, 'word');
  assert.equal(stepDef('write.move')!.in['to']!.kind, 'word');
});

test('the review goes up in the words approved, and a refusal is a failure', async () => {
  const w = world();
  assert.equal((await w.go('write.post-review', { pr: 'acme/widget#7', text: 'My words' })).way, 'done');
  assert.deepEqual(w.posted, [{ repo: 'acme/widget', number: 7, body: 'My words' }]);
  const no = await world({}, {}, { postReview: async () => ({ posted: false, message: 'Posted by another window.' }) }).go('write.post-review', { pr: 'acme/widget#7', text: 'x' });
  assert.deepEqual(no, { way: 'failed', note: 'Posted by another window.' });
});

test('each small write does its one thing on the person\'s ticket, and carries its id', async () => {
  const id = writeId(AT.run, AT.step);
  const done: Record<string, unknown> = {};
  for (const [use, x] of SMALL) {
    const w = world(use === 'write.assign-me' ? {} : MINE);
    const r = await w.go(use, x);
    assert.equal(r.way, 'done', `${use}: ${r.note}`);
    assert.equal(w.jira.writes().length, 1, use);
    assert.equal(w.jira.writes()[0]!.args['runId'], id, use);
    done[use] = w.jira.writes()[0];
  }
  assert.equal((done['write.assign-me'] as { args: Record<string, unknown> }).args['user'], 'alice');
  assert.deepEqual((done['write.label'] as { args: Record<string, unknown> }).args['change'], { update: { labels: [{ add: 'seen' }] } });
  assert.deepEqual((done['write.move'] as { args: Record<string, unknown> }).args['to'], { id: '5' }, 'the status it leads to goes before a move of that name');
});

test('a ticket that is somebody else\'s is never written, even when the two are called the same', async () => {
  for (const [use, x] of SMALL) {
    const w = world(OTHER);
    const r = await w.go(use, x);
    assert.equal(r.way, 'failed', use);
    assert.match(r.note!, /somebody else/);
    assert.deepEqual(w.jira.writes(), [], use);
    assert.deepEqual(w.claimed, []);
  }
});

test('what is so already is not written again', async () => {
  const w = world({ ...MINE, labels: ['Seen'], customfield_1: [{ value: 'Impediment' }], status: { name: 'in review' } });
  for (const [use, x] of SMALL) assert.equal((await w.go(use, x)).way, 'done', use);
  assert.deepEqual(w.jira.writes(), []);
});

test('only a ticket the flow really took is kept from starting other flows', async () => {
  const ok = world();
  await ok.go('write.assign-me');
  assert.deepEqual(ok.claimed, ['ABC-1']);
  const no = world({}, { fail: { assign: new Error('HTTP 403') } });
  await assert.rejects(no.go('write.assign-me'), /403/);
  assert.deepEqual(no.claimed, [], 'when a person gives it to them later, that is news');
});

test('a move Jira does not offer, and a label with a space, say so and change nothing', async () => {
  const w = world(MINE);
  const r = await w.go('write.move', { to: 'Shipped' });
  assert.equal(r.way, 'failed');
  assert.match(r.note!, /no move to Shipped\. It offers: In Review, Done\./);
  assert.match((await w.go('write.label', { label: 'two words' })).note!, /no spaces/);
  assert.deepEqual(w.jira.writes(), []);
});

test('the id is one Jira takes, and differs by run and by step however long the names are', () => {
  const long = 'x'.repeat(200);
  const ids = [writeId(`${long}a`, 's'), writeId(`${long}b`, 's'), writeId(`${long}a`, 't')];
  assert.equal(new Set(ids).size, 3);
  for (const i of ids) assert.match(i, /^[A-Za-z0-9_.-]{1,64}$/);
});

test('after an interruption, what the write left is found; what is not there is not said to be', async () => {
  const made = world({ ...MINE, labels: ['seen'], customfield_1: [{ value: 'Impediment' }], status: { name: 'In Review' } });
  const not = world();
  for (const [use, x] of SMALL) {
    assert.equal(await made.there(use, x), true, use);
    assert.equal(await not.there(use, x), false, use);
  }
  const id = writeId(AT.run, AT.step);
  const comment = (body: string) => world({}, { research: { 'ABC-1': { comments: [{ id: '1', author: 'alice', body, created: '', jobsWritten: true }] } } }).there('write.comment', { text: 'Hi' });
  assert.equal(await comment(`Hi\n\n${id}`), true);
  assert.equal(await comment('Hi'), false, 'the same words from another hand are not this comment');
  const review = (body: string) => world({}, {}, { reviewsOn: async () => [body] }).there('write.post-review', { pr: 'acme/widget#7', text: 'Line one\nline two' });
  assert.equal(await review('Line one\r\nline  two\n\n-- mark'), true);
  assert.equal(await review('Line one'), false);
});
