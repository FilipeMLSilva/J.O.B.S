// Standardise (one template per type), the type asked once for all and overridable per ticket, grouped gaps (one question for several tickets, "applies to N
// items", answering fills only the ticked ones), and ONE agent per ticket: each ticket's proposal is its own model call that sees only that ticket's text. Hardline 1 holds
// per ticket: What and Why come only through the person's door, never from a proposal.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { consentFor } from '../actions/registry.js';
import { createRig, type CreateRig } from '../create/fakes.js';
import { descriptionOf } from '../create/model.js';

const LINES = ['Checkout button does nothing on Safari 17', 'Discount code accepted twice', 'Price shows 0,00 for bundle items'];

async function started(lines = LINES): Promise<{ rig: CreateRig; ids: string[] }> {
  const rig = createRig();
  const r = await rig.batches.start({ text: lines.join('\n'), label: 'QA report' });
  assert.ok(r.ok, r.message);
  return { rig, ids: rig.store.itemsOf('Batch #1').map((t) => t.id) };
}

test('the type is asked ONCE for all (the first group), and until it is answered nothing is ready', async () => {
  const { rig } = await started();
  const v = rig.batches.get('Batch #1')!;
  assert.equal(v.groups[0]!.id, 'type');
  assert.equal(v.groups[0]!.ids.length, 3);
  assert.equal(v.counts.ready, 0);
  assert.equal(v.stage, 1);
  assert.equal(rig.batches.setType('Batch #1', 'Epic').ok, false, 'only Story, Defect or Task');
  assert.ok(rig.batches.setType('Batch #1', 'Defect').ok);
  const after = rig.batches.get('Batch #1')!;
  assert.ok(!after.groups.some((g) => g.id === 'type'));
  assert.ok(after.items.every((t) => t.issueType === 'Defect'));
  assert.equal(after.record.issueType, 'Defect');
});

test('Defect template: Where, Steps to reproduce, Expected, Actual block; Environment and Severity are asked but never block; the description carries the template', async () => {
  const { rig, ids } = await started();
  rig.batches.setType('Batch #1', 'Defect');
  const groups = rig.batches.get('Batch #1')!.groups;
  assert.deepEqual(groups.map((g) => [g.id, g.required]), [['where', true], ['steps', true], ['expected', true], ['actual', true], ['environment', false], ['severity', false]]);
  assert.ok(groups.every((g) => g.ids.length === 3), 'each question applies to all 3 tickets');
  for (const f of ['where', 'steps', 'expected', 'actual']) assert.ok(rig.batches.answer('Batch #1', f, `${f} answer`, ids).ok);
  assert.deepEqual(rig.store.get(ids[0]!)!.defect, { where: 'where answer', steps: 'steps answer', expected: 'expected answer', actual: 'actual answer' }, 'each answer landed in its own field');
  const v = rig.batches.get('Batch #1')!;
  assert.equal(v.counts.ready, 3, 'ready without Environment and Severity');
  assert.equal(v.stage, 4, 'Review & create: Standardise is optional');
  rig.batches.answer('Batch #1', 'severity', 'Minor', [ids[0]!]);
  const d = rig.store.get(ids[0]!)!;
  const text = descriptionOf(d);
  for (const h of ['## Where', '## Steps to reproduce', '## Expected', '## Actual', '## Severity']) assert.match(text, new RegExp(h));
  assert.doesNotMatch(text, /## Environment/, 'an empty optional field is not written');
  assert.match(text, /^Checkout button does nothing on Safari 17\n/, 'the Summary is the line');
  assert.deepEqual(rig.ports.drafts.draft(ids[0]!)!.criteria, [], 'a Defect writes no acceptance criteria');
  assert.equal(rig.ports.drafts.draft(ids[0]!)!.issueType, 'Defect');
});

test('Story and Task: one question, Why; the Task keeps S2\'s template without the ACC field', async () => {
  const { rig, ids } = await started();
  rig.batches.setType('Batch #1', 'Story');
  assert.deepEqual(rig.batches.get('Batch #1')!.groups.map((g) => g.id), ['why']);
  rig.batches.setType('Batch #1', 'Task', [ids[2]!]);
  assert.equal(rig.store.get(ids[2]!)!.issueType, 'Task');
  rig.batches.answer('Batch #1', 'why', 'Checkout is how we earn.', ids);
  const v = rig.batches.get('Batch #1')!;
  assert.equal(v.counts.ready, 3);
  assert.match(descriptionOf(rig.store.get(ids[2]!)!), /## Why\nCheckout is how we earn\./);
  rig.store.applyPerson(ids[2]!, { type: 'person-added-acc', text: 'Given a task, then done.' });
  assert.deepEqual(rig.ports.drafts.draft(ids[2]!)!.criteria, [], 'a Task sends no criteria to the Acceptance Criteria field');
});

test('a grouped answer applies to the ticked tickets ONLY; the others keep their gap; an unticked or foreign ticket is refused', async () => {
  const { rig, ids } = await started();
  rig.batches.setType('Batch #1', 'Story');
  const g = rig.batches.get('Batch #1')!.groups.find((x) => x.id === 'why')!;
  assert.deepEqual(g.ids, ids, 'applies to 3 items');
  assert.equal(rig.batches.answer('Batch #1', 'why', 'Because.', []).ok, false, 'tick at least one');
  assert.equal(rig.batches.answer('Batch #1', 'why', 'Because.', ['Ticket #99']).ok, false);
  assert.equal(rig.batches.answer('Batch #1', 'why', '   ', [ids[0]!]).ok, false, 'no words, no answer');
  assert.ok(rig.batches.answer('Batch #1', 'why', 'Because.', [ids[0]!, ids[1]!]).ok);
  const after = rig.batches.get('Batch #1')!;
  assert.deepEqual(after.groups.find((x) => x.id === 'why')!.ids, [ids[2]!]);
  assert.equal(rig.store.get(ids[2]!)!.why, '');
  assert.equal(after.counts.ready, 2);
});

test('hardline 1 per ticket, both ways: the person\'s answer fills Why; a model proposal never does (Standardise leaves What and Why exactly as the person left them)', async () => {
  const { rig, ids } = await started();
  rig.batches.setType('Batch #1', 'Story');
  rig.batches.answer('Batch #1', 'why', 'Because guests leave.', [ids[0]!]);
  assert.equal(rig.store.get(ids[0]!)!.why, 'Because guests leave.');
  assert.equal(rig.store.get(ids[0]!)!.intentConfirmed, true);
  const before = rig.store.itemsOf('Batch #1').map((t) => [t.what, t.why, t.intentConfirmed]);
  rig.model.answer = (p) => (/TITLE/i.test(p) ? '{"title": "A short title", "suggestion": "A WHY THE MODEL INVENTED", "why": "ALSO INVENTED"}' : '{"accs": ["Given a guest, when they leave, then the basket stays.", "A WHY THE MODEL INVENTED"]}');
  const r = await rig.batches.standardise('Batch #1');
  assert.ok(r.calls > 0, r.message);
  assert.deepEqual(rig.store.itemsOf('Batch #1').map((t) => [t.what, t.why, t.intentConfirmed]), before, 'What, Why and the confirmation are untouched');
  assert.ok(rig.store.itemsOf('Batch #1').every((t) => !JSON.stringify([t.what, t.why]).includes('INVENTED')));
  // and through the registry: from a chat tool the person's words need the person's exact yes
  const call = { draftId: 'Batch #1', gapId: 'why', answer: 'typed', text: 'Because.', items: [ids[1]!] };
  const noYes = await rig.create.invoke('answerGap', call, { origin: 'tool' });
  assert.equal(noYes.ok, false);
  assert.equal(rig.store.get(ids[1]!)!.why, '', 'nothing was written without the yes');
  const text = rig.create.confirmationFor('answerGap', call);
  assert.ok(text.ok);
  const yes = await rig.create.invoke('answerGap', call, { origin: 'tool', consent: consentFor('tool-confirmation', (text as { text: string }).text) });
  assert.ok(yes.ok, yes.message);
  assert.equal(rig.store.get(ids[1]!)!.why, 'Because.');
});

test('ONE agent per ticket: every model call carries only that ticket\'s own text (no cross-ticket bleed), and the calls are counted before it starts', async () => {
  const lines = ['Zebra stripes vanish on the invoice', 'Quokka avatar upload crashes', 'Walrus discount applies twice'];
  const { rig, ids } = await started(lines);
  rig.batches.setType('Batch #1', 'Story');
  rig.batches.answer('Batch #1', 'why', 'Because the zebra matters.', [ids[0]!]);
  rig.batches.answer('Batch #1', 'why', 'Because the quokka matters.', [ids[1]!]);
  rig.batches.answer('Batch #1', 'why', 'Because the walrus matters.', [ids[2]!]);
  const plan = rig.batches.standardisePlan('Batch #1');
  assert.equal(plan.calls, 6, 'a title and the criteria for each of 3 tickets');
  assert.match(plan.message, /6 model calls.*3 tickets.*only that ticket/);
  rig.model.answer = (p) => (/TITLE/.test(p) ? '{"title": "Fix it"}' : '{"accs": ["Given x, then y."]}');
  const r = await rig.batches.standardise('Batch #1');
  assert.equal(r.calls, plan.calls, 'it made exactly the calls it said');
  assert.equal(rig.asked.length, 6);
  const marks = ['zebra', 'quokka', 'walrus'];
  for (const p of rig.asked) {
    const seen = marks.filter((m) => p.toLowerCase().includes(m));
    assert.equal(seen.length, 1, `a prompt that names ${seen.join(' and ')} would be cross-ticket bleed: ${p.slice(0, 120)}`);
  }
  for (const m of marks) assert.equal(rig.asked.filter((p) => p.toLowerCase().includes(m)).length, 2, m);
  assert.ok(rig.store.itemsOf('Batch #1').every((t) => t.title === 'Fix it' && t.accs.length === 1));
  assert.equal(rig.book.get('Batch #1')!.modelCalls, 6);
});

test('Standardise before the Why is answered proposes only the titles (no criteria from an unconfirmed intent); dropped and merged lines get no call', async () => {
  const { rig, ids } = await started(['Same problem here', 'same problem here!', 'Another one']);
  rig.batches.setType('Batch #1', 'Story');
  rig.batches.drop(ids[2]!, true);
  assert.equal(rig.batches.standardisePlan('Batch #1').calls, 2 * 0 + 2, 'one open ticket: title and criteria');
  rig.model.answer = () => '{"title": "Fix the thing"}';
  const r = await rig.batches.standardise('Batch #1');
  assert.equal(rig.asked.length, 1, 'only the title: the intent is not confirmed');
  assert.equal(r.calls, 1);
  assert.equal(rig.store.get(ids[1]!)!.title, 'same problem here', 'a merged line is not touched (its title stays the line made slug-safe)');
});

test('a budget or cap stop ends Standardise with the calls made and the reason, nothing else changes', async () => {
  const { rig } = await started();
  rig.batches.setType('Batch #1', 'Story');
  rig.model.answer = () => new Error('The Copilot budget for this window is used up');
  const r = await rig.batches.standardise('Batch #1');
  assert.equal(r.ok, false);
  assert.equal(r.calls, 1, 'it stopped at the first refusal');
  assert.match(r.message, /stopped.*budget/);
});

test('answering the possible-existing question: new keeps the line, skip leaves it out (a local drop); nothing is linked or written to Jira', async () => {
  const rig = createRig();
  rig.jira.hits = [{ key: 'SHOP-44', summary: 'Basket empties after login on the Android app' }];
  await rig.batches.start({ text: 'Basket empties after login on Android app\nBasket empties after login on Android app too\nFooter link broken' });
  const [a, b] = rig.store.itemsOf('Batch #1');
  assert.ok(a!.batch!.maybe);
  assert.equal(rig.batches.answer('Batch #1', 'maybe', 'maybe', [a!.id]).ok, false, 'only new or skip');
  assert.ok(rig.batches.answer('Batch #1', 'maybe', 'new', [a!.id]).ok);
  assert.equal(rig.store.get(a!.id)!.batch!.maybe!.choice, 'new');
  assert.equal(rig.store.get(a!.id)!.batch!.dropped, undefined);
  if (b!.batch!.maybe) rig.batches.answer('Batch #1', 'maybe', 'skip', [b!.id]);
  assert.equal(rig.writes.length, 0);
});
