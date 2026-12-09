// -M3: the Create actions through the registry (the same entries the command, the chat tool and the panel run). Hardlines, each both ways:
//   1 the intent is a person's: a panel act lands; a chat tool lands only with the person's yes for those exact words; a model's own text never lands;
//   2 nothing reaches Jira without consent, and Create is ONE write with the marker (the writer's own test) and idempotent;
//   3 (never close or duplicate work in flight) a Create of a created draft writes nothing and answers the existing key;
//   4 Dev mode refuses every Create action.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { consentFor } from '../actions/registry.js';
import { createRig, type CreateRig } from './fakes.js';

const panel = { origin: 'panel' as const };
const tool = (rig: CreateRig, id: string, params: Record<string, unknown>) => ({ origin: 'tool' as const, consent: consentFor('tool-confirmation', rig.create.confirmationFor(id, params).ok ? (rig.create.confirmationFor(id, params) as { text: string }).text : '') });

async function started(rig = createRig()): Promise<{ rig: CreateRig; id: string }> {
  const r = await rig.create.invoke('newTicket', { project: 'SHOP' }, { origin: 'tool' });
  assert.ok(r.ok, r.message);
  return { rig, id: String(r.ok && r.data?.draftId) };
}

/** A draft that is complete and confirmed, built through the actions. */
async function complete(rig = createRig()): Promise<{ rig: CreateRig; id: string }> {
  const { id } = await started(rig);
  const go = async (a: string, p: Record<string, unknown>) => assert.ok((await rig.create.invoke(a, { draftId: id, ...p }, panel)).ok, a);
  await go('fillSection', { section: 'what', text: 'Guests keep their basket for 7 days.' });
  await go('fillSection', { section: 'why', text: 'Guests lose the basket and leave.' });
  await go('confirmWhatWhy', {});
  await go('fillSection', { section: 'title', text: 'Keep a guest basket for 7 days' });
  await go('addItem', { section: 'edgeCases', text: 'A guest signs in.' });
  await go('markEdgeCase', { number: '1', state: 'inconclusive' });
  await go('addItem', { section: 'accs', text: 'Given a guest, when they return, then the basket is the same.' });
  await go('classify', { field: 'priority', values: ['High'] });
  await go('classify', { field: 'epic', values: ['SHOP-9'] });
  await go('classify', { field: 'labels', values: ['basket', 'guest'] });
  await go('classify', { field: 'components', values: ['Basket'] });
  return { rig, id };
}

test('HARDLINE 1 through the registry: the panel writes What and Why; a chat tool writes them only with the person\'s yes for those exact words', async () => {
  const { rig, id } = await started();
  const p = { draftId: id, section: 'what', text: 'Keep the basket for 7 days.' };
  const noYes = await rig.create.invoke('fillSection', p, { origin: 'tool' });
  assert.ok(!noYes.ok && noYes.refusal === 'no-consent', 'a chat tool with no yes');
  assert.equal(rig.store.get(id)!.what, '');
  const otherWords = await rig.create.invoke('fillSection', p, { origin: 'tool', consent: consentFor('tool-confirmation', 'Put these words, which you wrote, in What of Ticket #1: "something else"') });
  assert.ok(!otherWords.ok, 'a yes for other words');
  assert.equal(rig.store.get(id)!.what, '');
  const viaCommand = await rig.create.invoke('fillSection', p, { origin: 'command' });
  assert.ok(!viaCommand.ok, 'a command with no yes');
  assert.ok((await rig.create.invoke('fillSection', p, tool(rig, 'fillSection', p))).ok, 'with the yes for exactly these words');
  assert.equal(rig.store.get(id)!.what, 'Keep the basket for 7 days.');
  assert.equal(rig.store.get(id)!.intentSource, 'chat-quote');
  assert.ok((await rig.create.invoke('fillSection', { ...p, section: 'why', text: 'Typed in the panel.' }, panel)).ok);
  assert.equal(rig.store.get(id)!.why, 'Typed in the panel.');
  assert.equal(rig.writes.length, 0, 'nothing went to Jira');
});

test('HARDLINE 1: accepting a suggestion and confirming What and Why are the person\'s act only (panel click, or the native yes for the exact words)', async () => {
  const { rig, id } = await started();
  await rig.create.invoke('fillSection', { draftId: id, section: 'what', text: 'Basket stays.' }, panel);
  await rig.create.invoke('fillSection', { draftId: id, section: 'why', text: 'Orders are lost.' }, panel);
  rig.model.answer = () => '{"suggestion": "A guest\'s basket stays for 7 days."}';
  assert.ok((await rig.create.invoke('proposeSection', { draftId: id, section: 'what' }, { origin: 'tool' })).ok);
  assert.equal(rig.store.get(id)!.what, 'Basket stays.', 'the proposal did not write What');
  const acc = { draftId: id, section: 'what' };
  assert.ok(!(await rig.create.invoke('acceptSuggestion', acc, { origin: 'tool' })).ok, 'a chat tool alone cannot accept it');
  assert.equal(rig.store.get(id)!.what, 'Basket stays.');
  assert.ok((await rig.create.invoke('acceptSuggestion', acc, tool(rig, 'acceptSuggestion', acc))).ok);
  assert.equal(rig.store.get(id)!.what, 'A guest\'s basket stays for 7 days.');
  assert.ok(!(await rig.create.invoke('confirmWhatWhy', { draftId: id }, { origin: 'tool' })).ok);
  assert.equal(rig.store.get(id)!.intentConfirmed, false);
  assert.ok((await rig.create.invoke('confirmWhatWhy', { draftId: id }, tool(rig, 'confirmWhatWhy', { draftId: id }))).ok);
  assert.equal(rig.store.get(id)!.intentConfirmed, true);
  // the confirmation text a person is shown carries the exact words they confirm
  const ask = rig.create.confirmationFor('confirmWhatWhy', { draftId: id });
  assert.ok(ask.ok && /A guest's basket stays for 7 days\./.test(ask.text) && /Orders are lost\./.test(ask.text));
});

test('a model-written title through the chat is validated; special characters are refused with the reason', async () => {
  const { rig, id } = await started();
  const bad = await rig.create.invoke('fillSection', { draftId: id, section: 'title', text: 'Fix: the guest’s basket' }, { origin: 'tool' });
  assert.ok(!bad.ok && /apostrophe/.test(bad.message));
  const colon = await rig.create.invoke('fillSection', { draftId: id, section: 'title', text: 'Fix: the guest basket' }, { origin: 'tool' });
  assert.ok(!colon.ok && /special characters/.test(colon.message));
  assert.equal(rig.store.get(id)!.title, '');
  assert.ok((await rig.create.invoke('fillSection', { draftId: id, section: 'title', text: 'Fix the guest basket' }, { origin: 'tool' })).ok);
});

test('HARDLINE 4: in Dev mode every Create action is refused and nothing is started', async () => {
  const rig = createRig({ mode: 'dev' });
  for (const [a, p] of [['newTicket', { project: 'SHOP' }], ['proposeSection', { draftId: 'Ticket #1', section: 'title' }], ['confirmWhatWhy', { draftId: 'Ticket #1' }], ['createDraft', { draftId: 'Ticket #1' }]] as const) {
    const r = await rig.create.invoke(a, p, { origin: 'panel', consent: consentFor('panel-click', 'x') });
    assert.ok(!r.ok && r.refusal === 'dev-mode', a);
  }
  assert.equal(rig.store.all().length, 0);
  assert.equal(rig.writes.length, 0);
});

test('Create: nothing is written until the person says yes; with yes it is ONE write carrying the title, the criteria and the classification, with the lifecycle label', async () => {
  const { rig, id } = await complete();
  const ask = rig.create.confirmationFor('createDraft', { draftId: id });
  assert.ok(ask.ok);
  assert.match((ask as { text: string }).text, /Keep a guest basket for 7 days.*SHOP.*backlog.*priority High.*epic SHOP-9.*"basket", "guest", "refine-by-devs".*component "Basket".*1 acceptance criterion/);
  const refused = await rig.create.invoke('createDraft', { draftId: id }, { origin: 'panel' });
  assert.ok(!refused.ok && refused.refusal === 'no-consent');
  assert.equal(rig.writes.length, 0);
  const r = await rig.create.invoke('createDraft', { draftId: id }, { origin: 'panel', consent: consentFor('panel-click', (ask as { text: string }).text) });
  assert.ok(r.ok, r.message);
  assert.equal(rig.writes.length, 1, 'exactly one write');
  const op = rig.writes[0]!.op;
  assert.equal(op.kind, 'createTicket');
  if (op.kind === 'createTicket') {
    assert.equal(op.summary, 'Keep a guest basket for 7 days');
    assert.deepEqual(op.criteria, ['Given a guest, when they return, then the basket is the same.']);
    assert.deepEqual([op.priority, op.epic, op.labels, op.components], ['High', 'SHOP-9', ['basket', 'guest', 'refine-by-devs'], ['Basket']]);
    assert.doesNotMatch(op.description, /Acceptance Criteria/);
  }
  assert.equal(rig.store.get(id)!.status, 'created');
  assert.equal(rig.store.get(id)!.createdKey, 'SHOP-101');
  assert.equal(rig.creations.list().find((c) => c.number === id)!.status, 'created');
});

// Every created ticket goes to the developers to refine, whatever its edge cases; it is never created Ready
test('without an inconclusive edge case the ticket still carries refine-by-devs and never backlog-ready', async () => {
  const { rig, id } = await complete();
  await rig.create.invoke('markEdgeCase', { draftId: id, number: '1', state: 'settled' }, panel);
  const ask = rig.create.confirmationFor('createDraft', { draftId: id }) as { text: string };
  assert.match(ask.text, /refine-by-devs/);
  assert.doesNotMatch(ask.text, /backlog-ready/);
  assert.ok((await rig.create.invoke('createDraft', { draftId: id }, { origin: 'panel', consent: consentFor('panel-click', ask.text) })).ok);
  const op = rig.writes[0]!.op;
  assert.ok(op.kind === 'createTicket' && op.labels!.includes('refine-by-devs') && !op.labels!.includes('backlog-ready'));
});

test('a yes given to one state of the draft cannot be used for another (the text carries a fingerprint)', async () => {
  const { rig, id } = await complete();
  const ask = rig.create.confirmationFor('createDraft', { draftId: id }) as { text: string };
  await rig.create.invoke('classify', { draftId: id, field: 'priority', values: ['Low'] }, panel);
  const r = await rig.create.invoke('createDraft', { draftId: id }, { origin: 'panel', consent: consentFor('panel-click', ask.text) });
  assert.ok(!r.ok && r.refusal === 'no-consent');
  assert.equal(rig.writes.length, 0);
});

test('idempotent: a second Create (double click, chat retry, reload) answers the existing key and writes nothing', async () => {
  const { rig, id } = await complete();
  const ask = rig.create.confirmationFor('createDraft', { draftId: id }) as { text: string };
  const call = { origin: 'panel' as const, consent: consentFor('panel-click', ask.text) };
  const [a, b] = await Promise.all([rig.create.invoke('createDraft', { draftId: id }, call), rig.create.invoke('createDraft', { draftId: id }, call)]);
  assert.equal([a, b].filter((x) => x.ok && /created/.test(x.message) && !/already/.test(x.message)).length + [a, b].filter((x) => !x.ok).length >= 1, true);
  assert.equal(rig.writes.length, 1, 'two racing clicks wrote once');
  const again = await rig.create.invoke('createDraft', { draftId: id }, { origin: 'tool', consent: consentFor('tool-confirmation', (rig.create.confirmationFor('createDraft', { draftId: id }) as { text: string }).text) });
  assert.ok(again.ok && /already in Jira as SHOP-101\. Nothing was written/.test(again.message), again.message);
  assert.equal(rig.writes.length, 1);
  // after a reload the same
  const rel = rig.service.get(id)!;
  assert.equal(rel.createdKey, 'SHOP-101');
});

test('Create of an incomplete draft is refused in words and writes nothing', async () => {
  const { rig, id } = await started();
  const ask = rig.create.confirmationFor('createDraft', { draftId: id }) as { text: string };
  const r = await rig.create.invoke('createDraft', { draftId: id }, { origin: 'panel', consent: consentFor('panel-click', ask.text) });
  assert.ok(!r.ok && /not complete yet: Confirm What and Why/.test(r.message), r.message);
  assert.equal(rig.writes.length, 0);
});

test('Jira refuses the create: the draft stays a draft, the reason is kept, and Create can be pressed again', async () => {
  const { rig, id } = await complete();
  rig.writerAnswer.next = { kind: 'refused', reason: 'Jira says the project is archived.' };
  const ask = rig.create.confirmationFor('createDraft', { draftId: id }) as { text: string };
  const r = await rig.create.invoke('createDraft', { draftId: id }, { origin: 'panel', consent: consentFor('panel-click', ask.text) });
  assert.ok(!r.ok && /archived/.test(r.message), r.message);
  const d = rig.store.get(id)!;
  assert.equal(d.status, 'drafting');
  assert.match(d.refused!, /archived/);
  assert.equal(rig.creations.list().find((c) => c.number === id)!.status, 'refused');
});

test('Classification: epics and components must be in use in the project, labels are plain words, None clears; a new component needs the writer and says a refusal in plain words', async () => {
  const { rig, id } = await started();
  const c = (p: Record<string, unknown>) => rig.create.invoke('classify', { draftId: id, ...p }, panel);
  assert.ok(!(await c({ field: 'epic', values: ['SHOP-99'] })).ok, 'an epic that is not in the project');
  assert.ok(!(await c({ field: 'components', values: ['Nope'] })).ok);
  assert.ok(!(await c({ field: 'labels', values: ['two words'] })).ok);
  assert.ok(!(await c({ field: 'priority', values: ['Urgent'] })).ok);
  assert.ok((await c({ field: 'labels', values: ['brand-new'] })).ok, 'a new label is just a string');
  assert.ok((await c({ field: 'epic', values: ['shop-9'] })).ok);
  assert.equal(rig.store.get(id)!.classification.epic?.summary, 'Guest checkout');
  assert.ok((await c({ field: 'epic' })).ok, 'None');
  assert.equal(rig.store.get(id)!.classification.epic, undefined);
  rig.writerAnswer.next = { kind: 'refused', reason: 'Jira did not let you add the component "Fresh" to SHOP: adding components needs the project administrator right.' };
  const make = { draftId: id, name: 'Fresh' };
  const ask = rig.create.confirmationFor('createComponent', make) as { text: string };
  assert.ok(!(await rig.create.invoke('createComponent', make, { origin: 'panel' })).ok, 'no consent');
  const refused = await rig.create.invoke('createComponent', make, { origin: 'panel', consent: consentFor('panel-click', ask.text) });
  assert.ok(!refused.ok && /administrator right/.test(refused.message));
  assert.deepEqual(rig.store.get(id)!.classification.components, [], 'the draft did not get a component that does not exist');
  const epic = { draftId: id, name: 'Returns' };
  const askEpic = rig.create.confirmationFor('createEpic', epic) as { text: string };
  const made = await rig.create.invoke('createEpic', epic, { origin: 'panel', consent: consentFor('panel-click', askEpic.text) });
  assert.ok(made.ok, made.message);
  assert.deepEqual(rig.store.get(id)!.classification.epic, { key: 'SHOP-101', summary: 'Returns' });
});

test('Create asks the view to rename the chat of the draft after the write; a failed rename is said in the message and the ticket is still created', async () => {
  for (const fail of [false, true]) {
    const { rig, id } = await complete();
    const seen: string[] = [];
    rig.ports.view.renameChat = async (d, k) => (seen.push(`${d} -> ${k}`), fail ? { renamed: false, note: 'The chat could not be renamed to "PO - SHOP-101" (x); it keeps the name "Creating - Ticket #1". The ticket is created.' } : { renamed: true });
    const ask = rig.create.confirmationFor('createDraft', { draftId: id }) as { text: string };
    const r = await rig.create.invoke('createDraft', { draftId: id }, { origin: 'panel', consent: consentFor('panel-click', ask.text) });
    assert.ok(r.ok, r.message);
    assert.deepEqual(seen, [`${id} -> SHOP-101`], 'asked once, after the write');
    assert.equal(rig.writes.length, 1);
    assert.equal(/could not be renamed/.test(r.message), fail);
    const again = await rig.create.invoke('createDraft', { draftId: id }, { origin: 'panel', consent: consentFor('panel-click', ask.text) });
    assert.ok(again.ok);
    assert.equal(seen.length, 1, 'a second Create renames nothing');
  }
});

// ---- the Plans team. Derived (or set) -> it goes with Create; none can be derived -> Create asks, and the person names one or says "no team" ----------

const createIt = async (rig: CreateRig, id: string) => {
  const ask = rig.create.confirmationFor('createDraft', { draftId: id }) as { text: string };
  return { ask, r: await rig.create.invoke('createDraft', { draftId: id }, { origin: 'panel', consent: consentFor('panel-click', ask.text) }) };
};
const createOps = (rig: CreateRig) => rig.writes.filter((w) => w.op.kind === 'createTicket').map((w) => w.op as { team?: string | null });

test('no team can be derived for the project: Create asks which team owns the ticket and writes nothing; jobsPoSetTeam names one and it goes with the create', async () => {
  const { rig, id } = await complete();
  rig.lists.value = { ...rig.lists.value, team: { field: 'Team', known: [{ id: '40197', name: 'Falcon Team' }, { id: '40200', name: 'Owl Team' }] } };
  const asked = await createIt(rig, id);
  assert.equal(asked.r.ok, false);
  assert.match(asked.r.message, new RegExp(`Which team owns ${id}\\? None found on SHOP's recent tickets.*Falcon Team, Owl Team`));
  assert.equal(rig.writes.length, 0, 'nothing is created without a team, silently');
  const { draftSummary } = await import('./service.js');
  assert.match(draftSummary(rig.store.get(id)!, rig.lists.value), /Which team owns this ticket\?.*jobs_poSetTeam/, 'the chat reads the question too');
  const unknown = await rig.create.invoke('setTeam', { key: id, team: 'Hawk Team' }, tool(rig, 'setTeam', { key: id, team: 'Hawk Team' }));
  assert.equal(unknown.ok, false);
  assert.match(unknown.message, /No team "Hawk Team".*Teams in use: Falcon Team, Owl Team/);
  const set = await rig.create.invoke('setTeam', { key: id, team: 'falcon team' }, tool(rig, 'setTeam', { key: id, team: 'falcon team' }));
  assert.ok(set.ok, set.message);
  assert.deepEqual(rig.store.get(id)!.classification.team, { id: '40197', name: 'Falcon Team' });
  const made = await createIt(rig, id);
  assert.match(made.ask.text, /team Falcon Team/);
  assert.ok(made.r.ok, made.r.message);
  assert.equal(createOps(rig)[0]!.team, '40197');
});

test('the person may say "no team" explicitly: the ticket is created with none', async () => {
  const { rig, id } = await complete();
  rig.lists.value = { ...rig.lists.value, team: { field: 'Team', known: [] } };
  assert.ok((await rig.create.invoke('setTeam', { key: id, team: 'none' }, tool(rig, 'setTeam', { key: id, team: 'none' }))).ok);
  const made = await createIt(rig, id);
  assert.ok(made.r.ok, made.r.message);
  assert.equal(createOps(rig)[0]!.team, null);
});

test('a team derived for the project is shown ("Team: Falcon Team, from ACME-2084") and Create goes ahead, leaving it to the one create path', async () => {
  const { rig, id } = await complete();
  rig.lists.value = { ...rig.lists.value, team: { field: 'Team', project: { id: '40197', name: 'Falcon Team', source: 'derived', from: 'ACME-2084' }, known: [] } };
  const { draftSummary } = await import('./service.js');
  assert.match(draftSummary(rig.store.get(id)!, rig.lists.value), /Team: Falcon Team, from ACME-2084\./);
  const made = await createIt(rig, id);
  assert.ok(made.r.ok, made.r.message);
  assert.equal(createOps(rig)[0]!.team, '40197', 'A:B-2: the create carries the id of the team the page showed, no re-resolve at click time');
});

test('the create panel shows the team the ticket gets (its name only, never where it came from), and with none known it asks and holds Create', async () => {
  const { renderCreate } = await import('./render.js');
  const { rig, id } = await complete();
  const d = rig.store.get(id)!;
  const derived = renderCreate({ draft: d, lists: { ...rig.lists.value, team: { field: 'Team', project: { id: '40197', name: 'Falcon Team', source: 'derived', from: 'ACME-2084' }, known: [] } } });
  assert.match(derived, /Team: Falcon Team[.,]/);
  assert.match(derived, /<span>Falcon Team<\/span>/, 'the Team picker shows the team');
  assert.match(derived, /<div class="u-g5 dgrid"><div class="u-col6 u-rel"><span class="lbl">Priority<\/span>[\s\S]*<span class="lbl">Team<\/span>/, 'Priority, Epic, Labels, Components and Team in one row');
  assert.doesNotMatch(derived, /ACME-2084|from the research|from this project|jobs\.jira\.teams|remembered/, 'no provenance on the page');
  assert.doesNotMatch(derived, /Which team owns/);
  const unknown = renderCreate({ draft: d, lists: { ...rig.lists.value, team: { field: 'Team', known: [{ id: '40197', name: 'Falcon Team' }] } } });
  assert.match(unknown, /Which team owns this ticket\? None found on SHOP&#39;s recent tickets|Which team owns this ticket\? None found on SHOP's recent tickets/);
  assert.match(unknown, /data-data="create"[^>]* disabled/);
  assert.doesNotMatch(renderCreate({ draft: d, lists: rig.lists.value }), /Which team owns|Team: /, 'a Jira with no Team field: nothing about teams');
});
