// /M4: the moves along the lifecycle and the close safeguard, each both ways. HARDLINE 3: a ticket whose work is in flight (In Progress, In Review, a branch with commits, an
// open pull request, an active J.O.B.S run) is never closed or duplicated, whatever the person says, and the check is made AGAIN at write time (a change between the menu and the
// write refuses the write in words). HARDLINE 2: nothing is written without the person's yes for exactly the words shown. HARDLINE 4: Dev mode refuses every one of these.

import '../../testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JiraRawIssue, JiraTransition } from '../../jira/types.js';
import { PO_ACTIONS } from '../actions/actions.js';
import { poRig } from '../actions/fakes.js';
import { JiraPoWriter } from '../actions/jiraWriter.js';
import { consentFor, PoActionRegistry } from '../actions/registry.js';
import type { PoCloseGuardPort } from '../actions/types.js';
import { inFlightReason, makeCloseGuard, type BranchFact, type PrFact } from './guard.js';

const jiraAt = (status: string) => ({ issue: async (): Promise<JiraRawIssue> => ({ key: 'SHOP-41', fields: { status: { name: status } } }) });
const yes = (r: ReturnType<typeof poRig>, id: string, p: Record<string, unknown>) => r.registry.confirmationFor(id, p);

async function run(r: ReturnType<typeof poRig>, id: string, p: Record<string, unknown>, origin: 'panel' | 'tool' = 'panel') {
  const c = r.registry.confirmationFor(id, p);
  assert.ok(c.ok, c.ok ? '' : c.message);
  return r.registry.invoke(id, p, { origin, consent: consentFor(origin === 'panel' ? 'panel-click' : 'tool-confirmation', c.ok ? c.text : '') });
}

// ---- the reason -----------------------------------------------------------------------------------------------------------------

test('inFlightReason: each fact on its own says why, nothing says nothing; several are said together in one sentence', () => {
  const base = { status: 'To Do', branches: [] as BranchFact[], openPrs: [] as PrFact[] };
  assert.equal(inFlightReason(base), undefined);
  assert.equal(inFlightReason({ ...base, status: 'Done' }), undefined);
  assert.match(inFlightReason({ ...base, status: 'In Progress' })!, /it is In Progress/);
  assert.match(inFlightReason({ ...base, status: 'In Review' })!, /it is In Review/);
  assert.match(inFlightReason({ ...base, branches: [{ branch: 'feature/SHOP-41-x', ahead: 3 }] })!, /a branch with commits \(feature\/SHOP-41-x\)/);
  assert.equal(inFlightReason({ ...base, branches: [{ branch: 'feature/SHOP-41-x', ahead: 0 }] }), undefined, 'a branch with no commits beyond its base is not work');
  assert.match(inFlightReason({ ...base, openPrs: [{ number: 41 }] })!, /an open pull request \(#41\)/);
  assert.match(inFlightReason({ ...base, activeRun: 'run-9' })!, /a J\.O\.B\.S run is working on it/);
  const all = inFlightReason({ status: 'In Progress', branches: [{ branch: 'b', ahead: 1 }], openPrs: [{ number: 2 }], activeRun: 'r' })!;
  assert.match(all, /In Progress/);
  assert.match(all, /commits/);
  assert.match(all, /pull request/);
  assert.match(all, /run/);
});

test('the guard reads the status fresh and blocks on each fact; an unknown blocks (a lookup that fails is not a yes); a lookup that is not wired is skipped', async () => {
  const g = (status: string, o: Partial<Parameters<typeof makeCloseGuard>[0]> = {}) => makeCloseGuard({ jira: jiraAt(status), ...o });
  assert.deepEqual(await g('To Do').check('SHOP-41'), { ok: true });
  for (const s of ['In Progress', 'In Review']) assert.equal((await g(s).check('SHOP-41')).ok, false, s);
  const branch = await g('To Do', { branches: async () => [{ branch: 'x', ahead: 2 }] }).check('SHOP-41');
  assert.ok(!branch.ok && /branch with commits/.test(branch.why));
  const pr = await g('To Do', { prs: async () => [{ number: 7 }] }).check('SHOP-41');
  assert.ok(!pr.ok && /open pull request/.test(pr.why));
  const run = await g('To Do', { run: () => 'run-3' }).check('SHOP-41');
  assert.ok(!run.ok && /J\.O\.B\.S run/.test(run.why));
  const broken = await g('To Do', { branches: async () => { throw new Error('gh is not signed in'); } }).check('SHOP-41');
  assert.ok(!broken.ok && /could not be checked \(gh is not signed in\), so it is not closed/.test(broken.why));
  const down = await makeCloseGuard({ jira: { issue: async () => { throw new Error('timeout'); } } }).check('SHOP-41');
  assert.ok(!down.ok && /Jira could not be asked/.test(down.why));
  const draft = await g('To Do').check('Ticket #4');
  assert.ok(!draft.ok && /draft, not a Jira ticket/.test(draft.why));
});

// ---- closeTicket ------------------------------------------------------------------------------------------------------------------

function rigWith(guard: PoCloseGuardPort | undefined, mode: 'po' | 'dev' = 'po') {
  const rig = poRig({ mode });
  if (guard) (rig.ports as { guard?: PoCloseGuardPort }).guard = guard;
  return rig;
}

test('HARDLINE 3: a ticket whose work is not in flight is closed ONCE, with the person\'s yes; a ticket in flight is refused in words and nothing is written', async () => {
  const free = rigWith({ check: async () => ({ ok: true }) });
  const ok = await run(free, 'closeTicket', { key: 'SHOP-41', how: 'done' });
  assert.ok(ok.ok, ok.message);
  assert.deepEqual(free.writes.map((w) => w.op), [{ kind: 'close', key: 'SHOP-41', how: 'done' }]);
  const busy = rigWith({ check: async () => ({ ok: false, why: 'Work is in flight: it is In Progress. It cannot be closed while someone is on it.' }) });
  const no = await run(busy, 'closeTicket', { key: 'SHOP-41', how: 'done' });
  assert.ok(!no.ok && /was not closed: Work is in flight: it is In Progress/.test(no.message));
  assert.equal(busy.writes.length, 0, 'nothing reached the writer');
  const dup = await run(busy, 'closeTicket', { key: 'SHOP-41', how: 'duplicate', duplicateOf: 'SHOP-12' });
  assert.ok(!dup.ok && /was not closed/.test(dup.message));
  assert.equal(busy.writes.length, 0, 'the same for a duplicate');
});

test('HARDLINE 3, re-checked at write time: the menu said free, then a PR was opened; the write is refused in words and nothing is closed', async () => {
  let prOpened = false;
  const guard: PoCloseGuardPort = { check: async () => (prOpened ? { ok: false, why: 'Work is in flight: it has an open pull request (#7). It cannot be closed while someone is on it.' } : { ok: true }) };
  const rig = rigWith(guard);
  assert.deepEqual(await guard.check('SHOP-41'), { ok: true }, 'the menu opened: free');
  prOpened = true; // a change in between
  const r = await run(rig, 'closeTicket', { key: 'SHOP-41', how: 'done' });
  assert.ok(!r.ok && /open pull request \(#7\)/.test(r.message));
  assert.equal(rig.writes.length, 0);
});

test('closeTicket: no guard in this window = nothing is closed; no consent = nothing is written; a draft is not a ticket; a duplicate names another ticket, not itself', async () => {
  const none = rigWith(undefined);
  const a = await run(none, 'closeTicket', { key: 'SHOP-41', how: 'done' });
  assert.ok(!a.ok && /cannot check whether work on this ticket is in flight/.test(a.message));
  const rig = rigWith({ check: async () => ({ ok: true }) });
  const noConsent = await rig.registry.invoke('closeTicket', { key: 'SHOP-41', how: 'done' }, { origin: 'panel' });
  assert.ok(!noConsent.ok && noConsent.refusal === 'no-consent');
  const draft = await rig.registry.invoke('closeTicket', { key: 'Ticket #4', how: 'done' }, { origin: 'panel', consent: consentFor('panel-click', 'Close Ticket #4 as done in Jira') });
  assert.ok(!draft.ok && /not a ticket key/.test(draft.message), 'the registry itself refuses a draft number for a write');
  const self = await run(rig, 'closeTicket', { key: 'SHOP-41', how: 'duplicate', duplicateOf: 'SHOP-41' });
  assert.ok(!self.ok && /duplicate of itself/.test(self.message));
  const missing = await run(rig, 'closeTicket', { key: 'SHOP-41', how: 'duplicate' });
  assert.ok(!missing.ok && /which ticket it duplicates/.test(missing.message));
  assert.equal(rig.writes.length, 0);
  // the chat door: a yes for other words is not a yes
  const wrong = await rig.registry.invoke('closeTicket', { key: 'SHOP-41', how: 'done' }, { origin: 'tool', consent: consentFor('tool-confirmation', 'Close SHOP-99 as done in Jira') });
  assert.ok(!wrong.ok && wrong.refusal === 'no-consent');
});

test('HARDLINE 4: in Dev mode every Board write is refused, even with consent', async () => {
  const rig = rigWith({ check: async () => ({ ok: true }) }, 'dev');
  for (const [id, p] of [['closeTicket', { key: 'SHOP-41', how: 'done' }], ['moveTicket', { key: 'SHOP-41', stage: 'backlogReady' }], ['untagRefineByDevs', { key: 'SHOP-41' }], ['tagRefineByDevs', { key: 'SHOP-41' }], ['dispatchDraft', { source: 'text', ref: 'One\nTwo' }]] as const) {
    const r = await run(rig, id, p as Record<string, unknown>);
    assert.ok(!r.ok && r.refusal === 'dev-mode', id);
  }
  assert.equal(rig.writes.length, 0);
});

// ---- the writer's close -----------------------------------------------------------------------------------------------------------

function writerOver(transitions: JiraTransition[]) {
  const sent: { op: string; args: unknown[] }[] = [];
  const jira = {
    transitions: async () => transitions,
    transition: async (...args: unknown[]) => (sent.push({ op: 'transition', args }), transitions[0]),
    comment: async (...args: unknown[]) => void sent.push({ op: 'comment', args }),
  };
  return { sent, writer: new JiraPoWriter({ jira: jira as never, runId: () => 'run-1' }) };
}
const T = (id: string, name: string, to = name): JiraTransition => ({ id, name, to });

test('the writer closes by the workflow\'s own closing transition; a duplicate prefers a Duplicate transition and says which ticket in the comment; a workflow with no way out is refused in words', async () => {
  const c = consentFor('panel-click', 'Close SHOP-41 as done in Jira');
  const a = writerOver([T('11', 'Start'), T('31', 'Done')]);
  const done = await a.writer.apply({ kind: 'close', key: 'SHOP-41', how: 'done' }, c);
  assert.equal(done.kind, 'written');
  assert.deepEqual(a.sent[0]!.args.slice(0, 2), ['SHOP-41', { id: '31' }]);
  const b = writerOver([T('31', 'Done'), T('41', 'Mark as duplicate', 'Duplicate')]);
  const dup = await b.writer.apply({ kind: 'close', key: 'SHOP-41', how: 'duplicate', duplicateOf: 'SHOP-12' }, c);
  assert.equal(dup.kind, 'written');
  assert.deepEqual(b.sent[0]!.args.slice(0, 2), ['SHOP-41', { id: '41' }]);
  assert.equal((b.sent[0]!.args[2] as { comment?: string }).comment, 'Closed as a duplicate of SHOP-12.');
  const none = writerOver([T('11', 'Start'), T('12', 'Block')]);
  const out = await none.writer.apply({ kind: 'close', key: 'SHOP-41', how: 'done' }, c);
  assert.ok(out.kind === 'refused' && /no way to close it from here\. Jira offers: Start, Block/.test(out.reason));
  assert.equal(none.sent.length, 0);
});

// ---- moves ------------------------------------------------------------------------------------------------------------------------

test('moves are ONE lifecycle write each, forward and back; the Refine by Devs tag leaves only when the person says the developers refined it (2.5.5: or the ticket is Ready)', async () => {
  const rig = poRig();
  const L = rig.lifecycle;
  const go = async (id: string, p: Record<string, unknown>) => {
    const r = await run(rig, id, p);
    assert.ok(r.ok, r.ok ? '' : r.message);
    assert.equal(rig.writes.length, 1, `${id}: one write`);
    const op = rig.writes.pop()!.op;
    return op;
  };
  assert.deepEqual(await go('moveTicket', { key: 'SHOP-41', stage: 'readyForCheck' }), { kind: 'lifecycle', key: 'SHOP-41', mode: 'labels', add: [L.poCheck], remove: [L.backlogReady] });
  assert.deepEqual(await go('moveTicket', { key: 'SHOP-41', stage: 'readyForCheck', devsRefined: true }), { kind: 'lifecycle', key: 'SHOP-41', mode: 'labels', add: [L.poCheck], remove: [L.backlogReady, L.refineByDevs] });
  // A move to Ready is Mark as Ready: the Refine by Devs tag always comes off (no watched Ready column here, so the label goes on)
  assert.deepEqual(await go('moveTicket', { key: 'SHOP-41', stage: 'backlogReady' }), { kind: 'lifecycle', key: 'SHOP-41', mode: 'labels', add: [L.backlogReady], remove: [L.refineByDevs, L.poCheck] });
  // Back to Refine by Devs puts the tag on
  assert.deepEqual(await go('moveTicket', { key: 'SHOP-41', stage: 'refining' }), { kind: 'lifecycle', key: 'SHOP-41', mode: 'labels', add: [L.refineByDevs], remove: [L.poCheck, L.backlogReady] }, 'back to Refine by Devs: the tag goes on, the other lifecycle labels go');
  assert.deepEqual(await go('untagRefineByDevs', { key: 'SHOP-41' }), { kind: 'lifecycle', key: 'SHOP-41', mode: 'labels', add: [], remove: [L.refineByDevs] });
  assert.deepEqual(await go('tagRefineByDevs', { key: 'SHOP-41' }), { kind: 'lifecycle', key: 'SHOP-41', mode: 'labels', add: [L.refineByDevs], remove: [L.poCheck, L.backlogReady] });
  // the confirmation says what the yes covers, including the tag
  const c = yes(rig, 'moveTicket', { key: 'SHOP-41', stage: 'readyForCheck', devsRefined: true });
  assert.ok(c.ok && /the developers refined it, so the Refine by Devs tag is removed/.test(c.text));
});

test('moves: a draft is not in Jira (refused in words); in statuses mode a move back to Refining and an untag are refused in words, one status transition per forward move; nothing without the yes', async () => {
  const rig = poRig();
  const draft = await rig.registry.invoke('moveTicket', { key: 'Ticket #3', stage: 'readyForCheck' }, { origin: 'panel', consent: consentFor('panel-click', 'Move Ticket #3 to Ready for PO check') });
  assert.ok(!draft.ok && /not a ticket key/.test(draft.message));
  rig.lifecycle.mode = 'statuses';
  rig.lifecycle.backlogReady = 'Backlog Ready';
  const back = await run(rig, 'moveTicket', { key: 'SHOP-41', stage: 'refining' });
  assert.ok(!back.ok && /move back to Refine by Devs needs a status of its own/.test(back.message), 'the stage is called Refine by Devs, not Refining');
  const untag = await run(rig, 'untagRefineByDevs', { key: 'SHOP-41' });
  assert.ok(!untag.ok && /is a status, not a tag/.test(untag.message));
  const fwd = await run(rig, 'moveTicket', { key: 'SHOP-41', stage: 'backlogReady' });
  assert.ok(fwd.ok);
  // Mark as Ready (no watched Ready column) takes the refinement off too
  assert.deepEqual(rig.writes.map((w) => w.op), [{ kind: 'lifecycle', key: 'SHOP-41', mode: 'statuses', add: ['Backlog Ready'], remove: ['po-check', 'refine-by-devs'] }]);
  const bare = await rig.registry.invoke('moveTicket', { key: 'SHOP-41', stage: 'backlogReady' }, { origin: 'panel' });
  assert.ok(!bare.ok && bare.refusal === 'no-consent');
  assert.equal(rig.writes.length, 1);
});

test('the registry is the Board\'s only door: closeTicket and moveTicket are in the one registry, with a command and a chat tool each', () => {
  const r = new PoActionRegistry(poRig().ports);
  for (const id of ['openBoard', 'moveTicket', 'untagRefineByDevs', 'closeTicket', 'dispatchDraft']) assert.ok(r.get(id as never), id);
});


import { FakeJira } from '../../jira/fakeJira.js';

const closer = (setup: ConstructorParameters<typeof FakeJira>[0] = {}) => {
  const jira = new FakeJira({ transitions: { default: [T('31', 'Done')] }, ...setup });
  return { jira, writer: new JiraPoWriter({ jira, runId: () => 'run-1' }) };
};
const C = consentFor('panel-click', 'Close SHOP-41 as a duplicate of SHOP-12');
const DUP = { kind: 'close', key: 'SHOP-41', how: 'duplicate', duplicateOf: 'SHOP-12' } as const;

test('a duplicate close does all three steps: the comment naming the original, the close with the Duplicate resolution, the Duplicate link; the plain Done close does none of the other two', async () => {
  const w = closer();
  const out = await w.writer.apply(DUP, C);
  assert.ok(out.kind === 'written', JSON.stringify(out));
  assert.match(out.summary, /resolution Duplicate, linked as a duplicate/);
  const t = w.jira.of('transition')[0]!.args as { comment?: string; resolution?: string };
  assert.equal(t.comment, 'Closed as a duplicate of SHOP-12.');
  assert.equal(t.resolution, 'Duplicate');
  assert.deepEqual(w.jira.of('linkIssues').map((c) => [c.args['from'], c.args['to'], c.args['type']]), [['SHOP-41', 'SHOP-12', 'Duplicate']]);
  const plain = closer();
  await plain.writer.apply({ kind: 'close', key: 'SHOP-41', how: 'done' }, C);
  assert.equal((plain.jira.of('transition')[0]!.args as { resolution?: string }).resolution, undefined);
  assert.equal(plain.jira.of('linkIssues').length, 0);
});

test('no Duplicate resolution in this Jira: closed without one, said in words (never faked); the link is still made', async () => {
  const w = closer({ resolutions: ['Done', "Won't Do"] });
  const out = await w.writer.apply(DUP, C);
  assert.ok(out.kind === 'written');
  assert.match(out.summary, /no "Duplicate" resolution, so it was closed without one/);
  assert.equal((w.jira.of('transition')[0]!.args as { resolution?: string }).resolution, undefined);
  assert.equal(w.jira.of('linkIssues').length, 1);
});

test('a workflow step that does not take a resolution: retried once without it and said in words', async () => {
  const w = closer();
  const real = w.jira.transition.bind(w.jira);
  w.jira.transition = async (k, to, wr) => {
    if (wr.resolution) throw new Error("HTTP 400: Field 'resolution' cannot be set. It is not on the appropriate screen, or unknown.");
    return real(k, to, wr);
  };
  const out = await w.writer.apply(DUP, C);
  assert.ok(out.kind === 'written');
  assert.match(out.summary, /does not take a resolution, so it was closed without "Duplicate"/);
  assert.equal(w.jira.of('linkIssues').length, 1);
});

test('the link type missing AFTER the close: the close stands, the failed step is reported in the outcome, not hidden', async () => {
  const w = closer({ fail: { linkIssues: new Error("HTTP 404 POST /issueLink: No issue link type with name 'Duplicate' found.") } });
  const out = await w.writer.apply(DUP, C);
  assert.ok(out.kind === 'written');
  assert.match(out.summary, /Note: the "Duplicate" link to SHOP-12 could not be made \(No issue link type with name 'Duplicate' found\.\); link it in Jira/);
  assert.doesNotMatch(out.summary, /linked as a duplicate/);
  assert.equal(w.jira.of('transition').length, 1);
});

test('the confirmation names all three steps', () => {
  const asked = PO_ACTIONS.find((d) => d.id === 'closeTicket')!.confirm({ key: 'SHOP-41', how: 'duplicate', duplicateOf: 'SHOP-12' });
  assert.match(asked, /comment naming SHOP-12.*Duplicate resolution.*linked to SHOP-12 as a duplicate/);
});
