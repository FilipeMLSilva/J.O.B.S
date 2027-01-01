// S0 M1: the PO action registry and its three doors. One handler per action, shared by the command, the chat tool and the panel act;
// a write refuses without consent, in Dev mode and under the kill switch; nothing but the listed parameters is accepted.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeJira } from '../../jira/fakeJira.js';
import { refusalFor } from '../../lmtools/core.js';
import { panelActDispatcher, poLmTools, runPoCommand, type PoCommandUi } from './adapters.js';
import { PO_ACTIONS } from './actions.js';
import { DEFAULT_LIFECYCLE, poRig } from './fakes.js';
import { JiraPoWriter } from './jiraWriter.js';
import { commandIdOf, consentFor, inputSchemaOf, PoActionRegistry, toolNameOf, toolReferenceOf } from './registry.js';
import { PO_ACTION_IDS, type PoActionDef, type PoActionId, type PoChange } from './types.js';

/** One valid set of parameters per action. */
const SAMPLE: Record<PoActionId, Record<string, unknown>> = {
  focus: { key: 'SHOP-41' },
  leaveIt: { key: 'SHOP-41' },
  setPriority: { key: 'SHOP-41', priority: 'High' },
  setFlag: { key: 'SHOP-41', on: true },
  acknowledge: { key: 'SHOP-41', reaction: 'up' },
  quickReply: { key: 'SHOP-41', text: 'Yes, 7 days.', recordAsDecision: true },
  recordDecision: { key: 'SHOP-41', text: 'The basket lasts 7 days.' },
  answerGap: { draftId: 'Ticket #7', gapId: 'g1', answer: 'typed', text: 'Seven days.' },
  keepChange: { key: 'SHOP-33', changeId: 'c1' },
  revertChange: { key: 'SHOP-33', changeId: 'c1' },
  setEpic: { key: 'SHOP-41', epic: 'SHOP-3' },
  setLabels: { key: 'SHOP-41', add: ['basket'], remove: ['old'] },
  setComponents: { key: 'SHOP-41', add: ['checkout'] },
  setTeam: { key: 'SHOP-41', team: '501' },
  tagRefineByDevs: { key: 'SHOP-41' },
  markRefined: { key: 'SHOP-41' },
  markBacklogReady: { key: 'SHOP-41' },
  writeResearch: { key: 'ABC-41' },
  openBoard: { project: 'SHOP' },
  moveTicket: { key: 'SHOP-41', stage: 'readyForCheck' },
  untagRefineByDevs: { key: 'SHOP-41' },
  closeTicket: { key: 'SHOP-41', how: 'done' },
  dispatchDraft: { source: 'text', ref: 'One thing broke\nAnother thing broke' },
  researchRun: { key: 'SHOP-41' },
  researchAnswerNow: { key: 'SHOP-41' },
  researchStop: { key: 'SHOP-41' },
  checkReadiness: { key: 'SHOP-41' },
  overruleFinding: { key: 'SHOP-41', findingId: 'contradiction:abcd1234', reason: 'The 30 days is agreed with legal.' },
  overruleGroup: { batchId: 'Batch #1', group: 'The payments team owns refunds', reason: 'Agreed with the payments team.' },
  skipResearch: { key: 'SHOP-41', reason: 'A copy change, nothing to check.' },
  researchRerun: { key: 'SHOP-41' },
  acceptFix: { key: 'Ticket #7', findingId: 'missing-edge-case:ab12' },
  researchBatch: { batchId: 'Batch #1' },
  setPoAutonomy: { switch: 'settle', on: true },
  undoAutonomousAct: { id: 'abc-1' },
  focusSet: { title: 'Stories in the backlog', jql: 'issuetype = Story' },
  stageForSet: { action: 'markBacklogReady', keys: ['SHOP-41'] },
  pendingChanges: {},
  createBatch: { batchId: 'Batch #1' },
  createDraft: { draftId: 'Ticket #7' },
  openInJira: { key: 'SHOP-41' },
  openInChat: { key: 'SHOP-41' },
  newTicket: { project: 'SHOP' },
  fillSection: { draftId: 'Ticket #8', section: 'title', text: 'Keep a guest basket for 7 days' },
  acceptSuggestion: { draftId: 'Ticket #8', section: 'what' },
  confirmWhatWhy: { draftId: 'Ticket #8' },
  proposeSection: { draftId: 'Ticket #8', section: 'title' },
  addItem: { draftId: 'Ticket #8', section: 'accs', text: 'Given a guest, then the basket stays 7 days.' },
  markEdgeCase: { draftId: 'Ticket #8', number: '1', state: 'inconclusive' },
  markNoEdgeCases: { draftId: 'Ticket #8' },
  removeItem: { draftId: 'Ticket #8', section: 'accs', number: '1' },
  classify: { draftId: 'Ticket #8', field: 'labels', values: ['basket'] },
  createEpic: { draftId: 'Ticket #8', name: 'Guest checkout' },
  createComponent: { draftId: 'Ticket #8', name: 'Basket' },
  saveDraft: { draftId: 'Ticket #8' },
  discardDraft: { draftId: 'Ticket #8' },
  newBatch: { text: 'Checkout button does nothing on Safari 17\nDiscount code accepted twice' },
  setBatchType: { batchId: 'Batch #1', type: 'Defect' },
  batchShared: { batchId: 'Batch #1', field: 'labels', values: ['qa'] },
  dropTicket: { draftId: 'Ticket #9' },
  standardiseBatch: { batchId: 'Batch #1' },
  discardBatch: { batchId: 'Batch #1' },
};

const CHANGE: PoChange = { id: 'c1', key: 'SHOP-33', field: 'description', by: 'G. Hopper', before: 'old text', after: 'new text', at: 1 };

const ui = (answer = true): PoCommandUi & { asked: string[]; said: string[] } => {
  const asked: string[] = [];
  const said: string[] = [];
  return { asked, said, confirm: async (t) => (asked.push(t), answer), say: (t) => void said.push(t) };
};

const textOf = (id: PoActionId, p: Record<string, unknown> = SAMPLE[id]): string => PO_ACTIONS.find((d) => d.id === id)!.confirm(p);

test('the registry lists the fifty-seven PO actions, each with a plain description, and their command and tool names follow the id', () => {
  assert.deepEqual(PO_ACTIONS.map((d) => d.id), [...PO_ACTION_IDS]);
  assert.equal(PO_ACTIONS.length, 62, '2.5.5 ON PURPOSE: +writeResearch (a write: the research into a Jira ticket\'s description)');
  for (const d of PO_ACTIONS) {
    assert.ok(d.description.length > 30, d.id);
    assert.equal(commandIdOf(d.id), `jobs.po.${d.id}`);
    assert.match(toolNameOf(d.id), /^jobs_po[A-Z]/);
    assert.match(toolReferenceOf(d.id), /^jobsPo[A-Z]/);
    assert.ok(d.confirm(SAMPLE[d.id]).length > 5, d.id);
  }
  assert.deepEqual(PO_ACTIONS.filter((d) => d.kind === 'write').map((d) => d.id), ['quickReply', 'recordDecision', 'revertChange', 'setPriority', 'setFlag', 'setEpic', 'setLabels', 'setComponents', 'tagRefineByDevs', 'markRefined', 'markBacklogReady', 'writeResearch', 'createBatch', 'createDraft', 'createEpic', 'createComponent', 'setTeam', 'moveTicket', 'untagRefineByDevs', 'closeTicket', 'overruleFinding', 'overruleGroup']);
});

test('the command, the chat tool and the panel act call the SAME handler with the SAME arguments', async () => {
  const calls: { via: string; id: string; params: unknown; handler: unknown }[] = [];
  let via = '';
  const spies: PoActionDef[] = PO_ACTIONS.map((d) => {
    const handler: PoActionDef['handler'] = async (p) => {
      calls.push({ via, id: d.id, params: p, handler });
      return { message: `did ${d.id}`, echo: `echo ${d.id}` };
    };
    return { ...d, handler };
  });
  const rig = poRig();
  const registry = new PoActionRegistry(rig.ports, spies);
  const tools = poLmTools(() => registry, spies);
  const panel = panelActDispatcher(registry);
  for (const d of PO_ACTIONS) {
    const params = SAMPLE[d.id];
    via = 'command';
    assert.equal((await runPoCommand(registry, ui(), d.id, params)).ok, true, `${d.id} command`);
    via = 'tool';
    const tool = tools.find((t) => t.name === toolNameOf(d.id))!;
    assert.equal(await tool.run(params, undefined as never), `did ${d.id}`, `${d.id} tool`);
    via = 'panel';
    assert.equal((await panel({ id: d.id, params, ...(d.kind === 'write' ? { confirmedText: registry.textOf(d, params) } : {}) })).ok, true, `${d.id} panel`);
  }
  assert.equal(calls.length, PO_ACTIONS.length * 3);
  for (const d of PO_ACTIONS) {
    const mine = calls.filter((c) => c.id === d.id);
    assert.deepEqual(mine.map((c) => c.via), ['command', 'tool', 'panel'], d.id);
    assert.ok(mine.every((c) => c.handler === mine[0]!.handler), `${d.id}: one handler`);
    for (const c of mine) assert.deepEqual(c.params, mine[0]!.params, `${d.id}: same arguments through ${c.via}`);
  }
});

test('a write is refused without consent, with consent for other words, with a consent from the wrong door; nothing reaches the writer', async () => {
  const rig = poRig();
  const p = SAMPLE.quickReply;
  const text = textOf('quickReply');
  const none = await rig.registry.invoke('quickReply', p, { origin: 'command' });
  assert.ok(!none.ok && none.refusal === 'no-consent');
  const other = await rig.registry.invoke('quickReply', p, { origin: 'command', consent: consentFor('command-confirmed', 'Something else') });
  assert.ok(!other.ok && other.refusal === 'no-consent');
  const wrongDoor = await rig.registry.invoke('quickReply', p, { origin: 'tool', consent: consentFor('panel-click', text) });
  assert.ok(!wrongDoor.ok && wrongDoor.refusal === 'no-consent');
  const wrongDoor2 = await rig.registry.invoke('quickReply', p, { origin: 'panel', consent: consentFor('tool-confirmation', text) });
  assert.ok(!wrongDoor2.ok && wrongDoor2.refusal === 'no-consent');
  assert.equal(rig.writes.length, 0);
  const ok = await rig.registry.invoke('quickReply', p, { origin: 'tool', consent: consentFor('tool-confirmation', text) });
  assert.ok(ok.ok);
  assert.equal(rig.writes.length, 1);
});

test('a declined command writes nothing; a command with the yes writes once', async () => {
  const rig = poRig();
  const no = ui(false);
  const r = await runPoCommand(rig.registry, no, 'setLabels', SAMPLE.setLabels);
  assert.ok(!r.ok && r.refusal === 'no-consent');
  assert.equal(rig.writes.length, 0);
  assert.equal(no.asked.length, 1);
  const yes = ui(true);
  assert.ok((await runPoCommand(rig.registry, yes, 'setLabels', SAMPLE.setLabels)).ok);
  assert.equal(rig.writes.length, 1);
  assert.equal(yes.asked[0], textOf('setLabels'));
});

test('in Dev mode every write is refused, even with consent, and so is each local-state action; navigation still works', async () => {
  const rig = poRig({ mode: 'dev' });
  for (const d of PO_ACTIONS) {
    const r = await rig.registry.invoke(d.id, SAMPLE[d.id], { origin: 'panel', consent: consentFor('panel-click', d.confirm(SAMPLE[d.id])) });
    if (d.kind === 'nav') assert.ok(r.ok, d.id);
    else assert.ok(!r.ok && r.refusal === 'dev-mode', d.id);
  }
  assert.equal(rig.writes.length, 0);
});

test('under the kill switch every write is refused, even with consent in PO mode', async () => {
  const rig = poRig({ stopped: true });
  for (const d of PO_ACTIONS.filter((x) => x.kind === 'write')) {
    const r = await rig.registry.invoke(d.id, SAMPLE[d.id], { origin: 'panel', consent: consentFor('panel-click', d.confirm(SAMPLE[d.id])) });
    assert.ok(!r.ok && r.refusal === 'kill-switch', d.id);
  }
  assert.equal(rig.writes.length, 0);
});

test('the chat tools are PO-mode only for the guard in front of every tool, and a write tool carries a confirmation', async () => {
  const rig = poRig();
  const tools = poLmTools(() => rig.registry);
  assert.equal(tools.length, 62);
  const deps = (mode: string) => ({ sidecar: { request: async (m: string) => (m === 'control/status' ? { stopped: false } : { mode }) } as never, degraded: () => undefined, storagePath: '/s' });
  for (const t of tools) {
    assert.equal(t.mode, 'po');
    assert.match((await refusalFor(t, deps('dev')))!, /Dev mode and this tool is PO only/, t.name);
    assert.equal(await refusalFor(t, deps('po')), undefined, t.name);
  }
  const writes = new Set(PO_ACTIONS.filter((d) => d.kind === 'write' || d.consentWhen).map((d) => toolNameOf(d.id))); // acknowledge asks only when it also reacts in Jira
  for (const t of tools) {
    assert.equal(!!t.confirmation, writes.has(t.name), t.name);
    assert.equal(t.costsModelCall, false);
  }
  const q = tools.find((t) => t.name === 'jobs_poQuickReply')!;
  assert.match(q.confirmation!(SAMPLE.quickReply).message, /^J\.O\.B\.S wants to post this comment on SHOP-41.*Allow\?$/);
});

test('an unknown or malformed parameter is refused for every action, and nothing runs', async () => {
  const rig = poRig();
  for (const d of PO_ACTIONS) {
    const extra = await rig.registry.invoke(d.id, { ...SAMPLE[d.id], intent: 'make it faster' }, { origin: 'tool' });
    assert.ok(!extra.ok && extra.refusal === 'invalid' && /"intent"/.test(extra.message), d.id);
  }
  assert.ok(!(await rig.registry.invoke('focus', { key: 'nope' }, { origin: 'tool' })).ok);
  assert.ok(!(await rig.registry.invoke('focus', {}, { origin: 'tool' })).ok);
  assert.ok(!(await rig.registry.invoke('answerGap', { draftId: 'Ticket #1', gapId: 'g', answer: 'maybe' }, { origin: 'tool' })).ok);
  assert.ok(!(await rig.registry.invoke('answerGap', { draftId: 'Ticket #1', gapId: 'g', answer: 'typed' }, { origin: 'tool' })).ok, 'typed needs its text');
  assert.ok(!(await rig.registry.invoke('setLabels', { key: 'SHOP-1' }, { origin: 'tool' })).ok, 'no labels named');
  assert.ok(!(await rig.registry.invoke('nothing', {}, { origin: 'tool' })).ok);
  assert.equal(rig.views.length + rig.writes.length, 0);
});

test('a panel action is recorded in the item\'s own history (the chat reads it through the focus tool); nothing is pushed into Copilot; a chat action tells the panel it filled something', async () => {
  const rig = poRig();
  rig.changes.set('SHOP-33|c1', CHANGE);
  const panel = panelActDispatcher(rig.registry);
  assert.ok((await panel({ id: 'keepChange', params: SAMPLE.keepChange })).ok);
  assert.deepEqual(rig.events.map((e) => [e.type, 'text' in e ? e.text : '']), [['activity', "You kept G. Hopper's change in the panel"]]);
  assert.deepEqual(rig.state.activity('SHOP-33').map((a) => a.text), ["You kept G. Hopper's change in the panel"]);
  const focus = poLmTools(() => rig.registry).find((t) => t.name === 'jobs_poFocus')!;
  assert.match(await focus.run({ key: 'SHOP-33' }, undefined as never), /Done in the panel lately: You kept G\. Hopper's change in the panel/, 'the chat can read it when it asks');
  assert.equal(rig.state.changeKept('SHOP-33', 'c1'), true);
  rig.events.length = 0;
  const tool = poLmTools(() => rig.registry).find((t) => t.name === 'jobs_poAcknowledge')!;
  await tool.run({ key: 'SHOP-41', reaction: 'up' }, undefined as never);
  assert.equal(rig.events.length, 1);
  assert.equal(rig.events[0]!.type, 'filled-from-chat');
  assert.equal(rig.state.acknowledgedAt('SHOP-41') !== undefined, true);
});

test('each action does what it says over its ports', async () => {
  const rig = poRig();
  rig.changes.set('SHOP-33|c1', CHANGE);
  // The yes is the registry's own question (Mark as Ready describes where the ticket goes)
  const go = (id: PoActionId, p: Record<string, unknown> = SAMPLE[id]) => panelActDispatcher(rig.registry)({ id, params: p, confirmedText: rig.registry.textOf(PO_ACTIONS.find((d) => d.id === id)!, p) });
  assert.ok((await go('focus')).ok);
  assert.deepEqual(rig.views, ['focus SHOP-41']);
  assert.ok((await go('quickReply')).ok);
  assert.deepEqual(rig.writes.at(-1)!.op, { kind: 'comment', key: 'SHOP-41', text: 'Yes, 7 days.' });
  assert.equal(rig.state.decisions('SHOP-41').length, 1, 'recordAsDecision');
  assert.ok((await go('recordDecision')).ok);
  assert.deepEqual(rig.writes.at(-1)!.op, { kind: 'comment', key: 'SHOP-41', text: 'Decision D2: The basket lasts 7 days.' });
  assert.deepEqual(rig.state.decisions('SHOP-41').map((d) => d.id), ['D1', 'D2']);
  assert.ok((await go('answerGap')).ok);
  assert.deepEqual(rig.state.gapAnswer('Ticket #7', 'g1'), { kind: 'typed', text: 'Seven days.' });
  assert.ok((await go('revertChange')).ok);
  assert.deepEqual(rig.writes.at(-1)!.op, { kind: 'restore', key: 'SHOP-33', field: 'description', text: 'old text' });
  assert.ok((await go('setEpic')).ok);
  assert.deepEqual(rig.writes.at(-1)!.op, { kind: 'epic', key: 'SHOP-41', epic: 'SHOP-3' });
  assert.ok((await go('setEpic', { key: 'SHOP-41' })).ok);
  assert.deepEqual(rig.writes.at(-1)!.op, { kind: 'epic', key: 'SHOP-41', epic: null });
  assert.ok((await go('setLabels')).ok);
  assert.deepEqual(rig.writes.at(-1)!.op, { kind: 'labels', key: 'SHOP-41', add: ['basket'], remove: ['old'] });
  assert.ok((await go('setComponents')).ok);
  assert.deepEqual(rig.writes.at(-1)!.op, { kind: 'components', key: 'SHOP-41', add: ['checkout'], remove: [] });
  const L = DEFAULT_LIFECYCLE;
  assert.ok((await go('tagRefineByDevs')).ok);
  assert.deepEqual(rig.writes.at(-1)!.op, { kind: 'lifecycle', key: 'SHOP-41', mode: 'labels', add: [L.refineByDevs], remove: [L.poCheck, L.backlogReady] });
  assert.ok((await go('markRefined')).ok);
  assert.deepEqual(rig.writes.at(-1)!.op, { kind: 'lifecycle', key: 'SHOP-41', mode: 'labels', add: [L.poCheck], remove: [L.backlogReady] }, 'S4: the Refine by Devs tag is not removed unless the person says the developers refined it');
  { const r = await go('markRefined', { key: 'SHOP-41', devsRefined: true }); assert.ok(r.ok, r.message); }
  assert.deepEqual(rig.writes.at(-1)!.op, { kind: 'lifecycle', key: 'SHOP-41', mode: 'labels', add: [L.poCheck], remove: [L.backlogReady, L.refineByDevs] });
  assert.ok((await go('markBacklogReady')).ok);
  // Mark as Ready always takes the Refine by Devs tag off (and po-check, when set); no watched Ready column here, so the label goes on
  assert.deepEqual(rig.writes.at(-1)!.op, { kind: 'lifecycle', key: 'SHOP-41', mode: 'labels', add: [L.backlogReady], remove: [L.refineByDevs, L.poCheck] }, 'Mark as Ready removes refine-by-devs and po-check');
  rig.lifecycle.refineByDevs = 'needs-devs';
  rig.lifecycle.mode = 'statuses';
  await go('tagRefineByDevs');
  assert.deepEqual(rig.writes.at(-1)!.op, { kind: 'lifecycle', key: 'SHOP-41', mode: 'statuses', add: ['needs-devs'], remove: [L.poCheck, L.backlogReady] }, 'the configured names are used');
  const jira = await go('openInJira');
  assert.ok(jira.ok && jira.data?.url === 'https://jira.example.test/browse/SHOP-41');
  const chat = await go('openInChat');
  assert.ok(chat.ok && chat.data?.title === 'PO - SHOP-41');
});

test('a change that does not exist, a non-description revert, and a refusing or failing writer come back as plain words', async () => {
  const rig = poRig();
  const panel = panelActDispatcher(rig.registry);
  const act = (id: PoActionId, p = SAMPLE[id]) => panel({ id, params: p, confirmedText: textOf(id, p) });
  const missing = await act('keepChange');
  assert.ok(!missing.ok && missing.refusal === 'nothing-found');
  rig.changes.set('SHOP-33|c1', { ...CHANGE, field: 'labels' });
  const labels = await act('revertChange');
  assert.ok(!labels.ok && labels.refusal === 'invalid');
  rig.writerAnswer.next = { kind: 'refused', reason: 'Jira says no.' };
  const refused = await act('setLabels');
  assert.ok(!refused.ok && refused.refusal === 'failed' && /Jira says no/.test(refused.message));
  rig.writerAnswer.next = { kind: 'failed', message: 'HTTP 500' };
  const failed = await act('quickReply');
  assert.ok(!failed.ok && /HTTP 500/.test(failed.message));
  assert.equal(rig.state.decisions('SHOP-41').length, 0, 'a failed reply records no decision');
});

test('JiraPoWriter: the Jira client calls and verbs; no consent text, no write', async () => {
  const jira = new FakeJira({ fields: [{ id: 'customfield_10014', name: 'Epic Link', custom: true }] });
  const w = new JiraPoWriter({ jira, runId: () => 'po-act-1' });
  const consent = consentFor('panel-click', 'Do it');
  assert.deepEqual(await w.apply({ kind: 'comment', key: 'SHOP-1', text: 'hi' }, consent), { kind: 'written', summary: 'commented on SHOP-1' });
  await w.apply({ kind: 'restore', key: 'SHOP-1', field: 'description', text: 'old' }, consent);
  await w.apply({ kind: 'labels', key: 'SHOP-1', add: ['a'], remove: ['b'] }, consent);
  await w.apply({ kind: 'components', key: 'SHOP-1', add: ['c'], remove: [] }, consent);
  await w.apply({ kind: 'epic', key: 'SHOP-1', epic: 'SHOP-3' }, consent);
  await w.apply({ kind: 'lifecycle', key: 'SHOP-1', mode: 'statuses', add: ['Backlog ready'], remove: [] }, consent);
  assert.deepEqual(jira.writes().map((c) => c.op), ['comment', 'editIssue', 'updateFields', 'updateFields', 'updateFields', 'transition']);
  const fields = jira.of('updateFields').map((c) => c.args.change);
  assert.deepEqual(fields[0], { update: { labels: [{ add: 'a' }, { remove: 'b' }] } });
  assert.deepEqual(fields[1], { update: { components: [{ add: { name: 'c' } }] } });
  assert.deepEqual(fields[2], { set: { customfield_10014: 'SHOP-3' } });
  const before = jira.writes().length;
  const refused = await w.apply({ kind: 'comment', key: 'SHOP-1', text: 'x' }, { via: 'panel-click', text: ' ' });
  assert.equal(refused.kind, 'refused');
  assert.equal(jira.writes().length, before);
});

test('inputSchemaOf lists every parameter, marks the required ones and keeps the allowed answers', () => {
  const gap = inputSchemaOf(PO_ACTIONS.find((d) => d.id === 'answerGap')!);
  assert.deepEqual(gap.required, ['draftId', 'gapId', 'answer']);
  assert.deepEqual((gap.properties.answer as { enum: string[] }).enum, ['yes', 'no', 'research', 'typed']);
  assert.equal(inputSchemaOf(PO_ACTIONS.find((d) => d.id === 'setLabels')!).properties.add!.type, 'array');
});

test('package.json declares exactly the forty-one commands and tools of the registry, with the registry\'s own schemas, and confirmations on the writes', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'package.json'), 'utf8')) as {
    contributes: {
      commands: { command: string; title: string }[];
      languageModelTools: { name: string; toolReferenceName: string; modelDescription: string; inputSchema: unknown }[];
      menus: { commandPalette: { command: string; when?: string }[] };
    };
  };
  assert.deepEqual(pkg.contributes.commands.filter((c) => c.command.startsWith('jobs.po.')).map((c) => c.command), PO_ACTIONS.map((d) => commandIdOf(d.id)));
  const tools = pkg.contributes.languageModelTools.filter((t) => /^jobs_po[A-Z]/.test(t.name));
  assert.deepEqual(tools.map((t) => t.name), PO_ACTIONS.map((d) => toolNameOf(d.id)));
  for (const d of PO_ACTIONS) {
    const t = tools.find((x) => x.name === toolNameOf(d.id))!;
    assert.equal(t.toolReferenceName, toolReferenceOf(d.id));
    assert.deepEqual(t.inputSchema, inputSchemaOf(d), d.id);
    assert.ok(t.modelDescription.startsWith(d.description), d.id);
    assert.ok(pkg.contributes.menus.commandPalette.some((m) => m.command === commandIdOf(d.id) && m.when === 'false'), `${d.id} needs parameters, so it is hidden from the palette`);
  }
  // the write tools carry the confirmation in their description for the model, and the registry's tool has one for VS Code
  const defs = poLmTools(() => undefined);
  for (const d of PO_ACTIONS.filter((x) => x.kind === 'write')) assert.match(tools.find((x) => x.name === toolNameOf(d.id))!.modelDescription, /person is asked first/, d.id);
  // which ones ask first, by name: a number could stay right while one stopped asking and another started
  assert.deepEqual(PO_ACTIONS.map((d) => d.id).filter((id) => defs.find((t) => t.name === toolNameOf(id))!.confirmation), [
    'acknowledge', 'quickReply', 'recordDecision', 'answerGap', 'revertChange', 'setPriority', 'setFlag', 'setEpic', 'setLabels', 'setComponents',
    'tagRefineByDevs', 'markRefined', 'markBacklogReady', 'writeResearch', 'createBatch', 'createDraft', 'fillSection', 'acceptSuggestion',
    'confirmWhatWhy', 'createEpic', 'createComponent', 'discardDraft', 'setTeam', 'newBatch', 'setBatchType', 'dropTicket', 'standardiseBatch',
    'discardBatch', 'moveTicket', 'untagRefineByDevs', 'closeTicket', 'dispatchDraft', 'overruleFinding', 'overruleGroup', 'researchBatch',
    'setPoAutonomy',
  ]);
});

test('a draft number is accepted by the two navigation actions only; a write refuses it as a ticket key', async () => {
  const rig = poRig();
  const focus = await rig.registry.invoke('focus', { key: ' ticket #7 ' }, { origin: 'tool' });
  assert.ok(focus.ok && /Ticket #7 is open/.test(focus.message), 'normalised to Ticket #7');
  const chat = await rig.registry.invoke('openInChat', { key: 'Ticket #7' }, { origin: 'tool' });
  assert.ok(chat.ok && chat.data?.title === 'Creating - Ticket #7');
  const reply = await rig.registry.invoke('quickReply', { key: 'Ticket #7', text: 'Yes.' }, { origin: 'tool', consent: consentFor('tool-confirmation', 'x') });
  assert.ok(!reply.ok && reply.refusal === 'invalid');
  assert.equal(rig.writes.length, 0);
});

test('Mark as Ready moves the ticket to its board\'s Ready column, takes the refinement labels off and settles the developers\' refinement; already there, only the labels', async () => {
  const rig = poRig();
  rig.lifecycle.refineByDevs = 'refinement';
  rig.lifecycle.poCheck = '';
  let move: ReturnType<NonNullable<typeof rig.ports.readyMove>> = { already: false, to: 'Open' };
  rig.ports.readyMove = () => move;
  const go = () => panelActDispatcher(rig.registry)({ id: 'markBacklogReady', params: { key: 'SHOP-41' }, confirmedText: rig.registry.textOf(PO_ACTIONS.find((d) => d.id === 'markBacklogReady')!, { key: 'SHOP-41' }) });
  assert.match(rig.registry.textOf(PO_ACTIONS.find((d) => d.id === 'markBacklogReady')!, { key: 'SHOP-41' }), /it moves to Open/);
  const r = await go();
  assert.ok(r.ok);
  assert.deepEqual(rig.writes.slice(-2).map((w) => w.op), [
    { kind: 'lifecycle', key: 'SHOP-41', mode: 'statuses', add: ['Open'], remove: [] },
    { kind: 'lifecycle', key: 'SHOP-41', mode: 'labels', add: [], remove: ['refinement', 'backlog-ready'] },
  ]);
  assert.ok(rig.state.acknowledgedAt('SHOP-41'), 'the refinement is read: it leaves Needs you');
  move = { already: true };
  const before = rig.writes.length;
  assert.ok((await go()).ok);
  assert.deepEqual(rig.writes.slice(before).map((w) => (w.op as { mode?: string }).mode), ['labels'], 'already in Ready: no status change');
  // the move goes through, the label write does not: the person is told both, and nothing says the move failed
  move = { already: false, to: 'Open' };
  const apply = rig.ports.writer.apply.bind(rig.ports.writer);
  rig.ports.writer.apply = async (op, consent) => ((op as { mode?: string }).mode === 'labels' ? { kind: 'failed', message: 'HTTP 500' } : apply(op, consent)) as Awaited<ReturnType<typeof apply>>;
  const half = await go();
  assert.ok(!half.ok);
  assert.match(half.message, /SHOP-41 moved to Open, but its refinement label could not be taken off[\s\S]*Press Mark as Ready again[\s\S]*HTTP 500/);
});
