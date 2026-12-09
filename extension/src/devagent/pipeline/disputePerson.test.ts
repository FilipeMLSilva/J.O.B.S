// A dispute that reaches the person. The pick becomes an RLCD label ONLY from the person's own answer; Follow-up story drafts a story and asks consent
// before anything is written; Disregard writes an Activity line with its reason. Scripted ports, never a real model, never a real Jira.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { GateAnswer } from './gates.js';
import type { DisputeCase } from './disputes.js';
import { draftStory, settleWithPerson, type DisputePersonDeps, type StoryDraft } from './disputePerson.js';
import { createRlcdLabeler } from './disputeRlcd.js';

const c: DisputeCase = { key: 'ABC-1', finding: { severity: 'minor', file: 'src/a.ts', line: 3, problem: 'The helper is not unit tested', fix: 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight' }, answer: 'a', cited: [], criteria: ['It retries once'], rounds: 4, reach: 2 };

function rig(answer: GateAnswer | Error, opts: { yes?: boolean; create?: 'ok' | 'refused' | 'throws' } = {}) {
  const log = { asked: [] as string[], labels: [] as { choice: string; why?: string }[], confirmed: [] as StoryDraft[], created: [] as { draft: StoryDraft; consent: { via: string; text: string } }[], activity: [] as string[] };
  const deps: DisputePersonDeps = {
    ask: async (d) => {
      log.asked.push(d.proposed);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    label: async (l) => void log.labels.push({ choice: l.choice, ...(l.why ? { why: l.why } : {}) }),
    confirmStory: async (d) => (log.confirmed.push(d), opts.yes === true),
    createStory: async (draft, consent) => {
      log.created.push({ draft, consent });
      if (opts.create === 'throws') throw new Error('jira down');
      return opts.create === 'refused' ? { ok: false, reason: 'J.O.B.S is in Dev mode' } : { ok: true, key: 'ABC-99', summary: 'created ABC-99' };
    },
    activity: (l) => void log.activity.push(l),
  };
  return { deps, log };
}
const pick = (verdict: 'fix_now' | 'follow_up' | 'disregard' | 'other', text?: string): GateAnswer => ({ action: 'pick', verdict, ...(text ? { text } : {}), byPerson: true });

test('M4: the card is asked with the proposer\'s pick (a minor finding, large fix, 4 rounds: follow-up)', { timeout: 10_000 }, async () => {
  const r = rig(pick('fix_now'));
  await settleWithPerson(c, r.deps);
  assert.deepEqual(r.log.asked, ['follow_up']);
});

test('M4: Fix now: back to the writer, and the person\'s pick is the label (option 1)', { timeout: 10_000 }, async () => {
  const r = rig(pick('fix_now'));
  assert.deepEqual(await settleWithPerson(c, r.deps), { kind: 'fix_now' });
  assert.deepEqual(r.log.labels, [{ choice: 'option:1' }]);
});

test('M4: a label is the PERSON\'s answer, never the proposer\'s: the person picks Disregard while the proposer says follow-up, and the label is option 3', { timeout: 10_000 }, async () => {
  const r = rig(pick('disregard'));
  const out = await settleWithPerson(c, r.deps);
  assert.equal(out.kind, 'disregard');
  assert.deepEqual(r.log.labels, [{ choice: 'option:3' }]);
  assert.notEqual(r.log.labels[0]!.choice, 'option:2', 'the proposer\'s pick (follow-up) was not recorded');
});

test('M4: no label from anything that is not a person\'s pick: a pick not stamped byPerson, a decline, an error, a closed question', { timeout: 10_000 }, async () => {
  for (const a of [{ action: 'pick', verdict: 'fix_now' } as GateAnswer, { action: 'decline' } as GateAnswer, new Error('no window')]) {
    const r = rig(a);
    const out = await settleWithPerson(c, r.deps);
    assert.equal(out.kind, 'stop', JSON.stringify(a));
    assert.deepEqual(r.log.labels, [], 'no label');
    assert.deepEqual(r.log.created, []);
  }
});

test('M4: a plain yes (the popup, or the chat\'s approve) is the person confirming the proposal, and that is the label', { timeout: 10_000 }, async () => {
  const r = rig({ action: 'approve' }, { yes: false });
  const out = await settleWithPerson({ ...c, finding: { ...c.finding, severity: 'blocking' }, rounds: 1, reach: 0 }, r.deps);
  assert.equal(out.kind, 'disregard', 'no evidence at all: the proposal is Disregard');
  assert.deepEqual(r.log.labels, [{ choice: 'option:3' }]);
});

test('M4: Disregard writes an Activity line with its reason and the finding', { timeout: 10_000 }, async () => {
  const r = rig(pick('disregard'));
  const out = await settleWithPerson(c, r.deps);
  assert.equal(out.kind, 'disregard');
  assert.equal(r.log.activity.length, 1);
  assert.match(r.log.activity[0]!, /Disregarded/);
  assert.match(r.log.activity[0]!, /src\/a\.ts:3/);
  assert.match(r.log.activity[0]!, /reason/i);
  assert.ok(out.kind === 'disregard' && out.reason.length > 0);
});

test('M4: Other carries the person\'s words to the writer and labels every option wrong; empty words are not an answer', { timeout: 10_000 }, async () => {
  const r = rig(pick('other', 'Extract it into a helper first'));
  assert.deepEqual(await settleWithPerson(c, r.deps), { kind: 'other', text: 'Extract it into a helper first' });
  assert.deepEqual(r.log.labels, [{ choice: 'other', why: 'Extract it into a helper first' }]);
  const empty = rig({ action: 'pick', verdict: 'other', text: '  ', byPerson: true });
  assert.equal((await settleWithPerson(c, empty.deps)).kind, 'stop');
  assert.deepEqual(empty.log.labels, []);
  // the chat's revise is the same thing: the person's words
  const rv = rig({ action: 'revise', instructions: 'Split it' });
  assert.deepEqual(await settleWithPerson(c, rv.deps), { kind: 'other', text: 'Split it' });
});

test('M4: Follow-up story: NOTHING is written without the person\'s yes (consent asked first, declined: no create call)', { timeout: 10_000 }, async () => {
  const no = rig(pick('follow_up'), { yes: false });
  const out = await settleWithPerson(c, no.deps);
  assert.equal(out.kind, 'follow_up');
  assert.equal(no.log.confirmed.length, 1, 'consent was asked');
  assert.deepEqual(no.log.created, [], 'no write without the yes');
  assert.match(no.log.activity.join('\n'), /not created|no story/i);
  assert.deepEqual(no.log.labels, [{ choice: 'option:2' }], 'the pick still teaches RLCD');
});

test('M4: Follow-up story with the yes: written once, through the writer, with the consent text the person saw', { timeout: 10_000 }, async () => {
  const yes = rig(pick('follow_up'), { yes: true });
  const out = await settleWithPerson(c, yes.deps);
  assert.deepEqual(out, { kind: 'follow_up', created: 'ABC-99', note: 'created ABC-99' });
  assert.equal(yes.log.created.length, 1);
  assert.equal(yes.log.created[0]!.consent.text, yes.log.confirmed[0]!.consentText, 'the text the person was asked about is the text consented to');
  assert.equal(yes.log.created[0]!.consent.via, 'panel-click');
  assert.match(yes.log.activity.join('\n'), /ABC-99/);
});

test('M4: a refused or failed story write is said in Activity, never retried, never hidden', { timeout: 10_000 }, async () => {
  for (const create of ['refused', 'throws'] as const) {
    const r = rig(pick('follow_up'), { yes: true, create });
    const out = await settleWithPerson(c, r.deps);
    assert.ok(out.kind === 'follow_up' && !out.created);
    assert.equal(r.log.created.length, 1, 'one attempt');
    assert.match(r.log.activity.join('\n'), /not created/i);
    assert.match(r.log.activity.join('\n'), /ABC-1/, 'the draft is kept in the line so it is not lost');
  }
  // no writer wired at all: the consent is still asked, nothing is written, and it is said
  const none = rig(pick('follow_up'), { yes: true });
  delete (none.deps as { createStory?: unknown }).createStory;
  const out = await settleWithPerson(c, none.deps);
  assert.ok(out.kind === 'follow_up' && !out.created);
  assert.match(none.log.activity.join('\n'), /not created/i);
});

test('M4: the story draft is built by code from the finding and the ticket, and names its parent', { timeout: 10_000 }, () => {
  const d = draftStory(c);
  assert.match(d.summary, /^Follow-up: /);
  assert.match(d.description, /ABC-1/);
  assert.match(d.description, /src\/a\.ts:3/);
  assert.match(d.description, /The helper is not unit tested/);
  assert.ok(d.consentText.includes(d.summary));
});

test('M4: the labeler sends the person\'s answer to rlcd/label with the same typed features and options the decision used', { timeout: 10_000 }, async () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const label = createRlcdLabeler({ sidecar: { request: async <T>(method: string, params: unknown) => (calls.push({ method, params: params as Record<string, unknown> }), {} as T) }, storagePath: 'S' });
  await label({ id: 'dispute:ABC-1:x', case: c, choice: 'option:3', why: 'w' });
  assert.equal(calls[0]!.method, 'rlcd/label');
  const p = calls[0]!.params as { kind: string; choice: string; features: Record<string, string>; options: { label: string }[]; id: string; ticketId: string; why: string };
  assert.deepEqual([p.kind, p.choice, p.id, p.ticketId, p.why], ['review-dispute', 'option:3', 'dispute:ABC-1:x', 'ABC-1', 'w']);
  assert.equal(p.features.severity, 'minor');
  assert.deepEqual(p.options.map((o) => o.label), ['fix_now', 'follow_up', 'disregard']);
  // a failing sidecar never breaks the run
  const bad = createRlcdLabeler({ sidecar: { request: async () => { throw new Error('down'); } }, storagePath: 'S' });
  await assert.doesNotReject(bad({ id: 'x', case: c, choice: 'option:1' }));
});
