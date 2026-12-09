//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PoEventBus } from '../actions/bus.js';
import { PoSurface } from '../cockpit/surface.js';
import { storySeed, syncStoryLinks } from '../../itsm/createStory.js';
import { ItsmLinks, memoryLinkStore } from '../../itsm/links.js';
import { createRig, LISTS } from './fakes.js';

const SEED = storySeed({
  number: 'INC0012345',
  className: 'Incident',
  shortDescription: "Customer's card payments time out (EU)",
  description: 'Card payments time out after 30 s on checkout.',
  caller: 'Jane Doe',
  priority: '2 - High',
  journal: [{ field: 'work_notes', text: 'Seen again at 10:00 on the EU node.', by: 'bob', at: '2026-11-17 10:00:00' }],
});

function make(o: { projects?: string[]; pick?: string | undefined } = {}) {
  const rig = createRig({ mode: 'po' });
  const view = { needsYou: [], running: [], watching: [], needYouCount: 0, watchingCount: 0, needsSetup: false };
  const offered: string[][] = [];
  const projects = o.projects ?? ['SHOP', 'BILL'];
  const confirm = async (): Promise<boolean> => true;
  const surface = new PoSurface({
    registry: rig.create,
    confirm,
    refresh: async () => ({ ran: true as const, view }),
    view: () => view,
    detail: async (item) => ({ key: item.key, project: item.project, title: item.title, labels: [], components: [], stage: 1, edge: [], accs: [], activity: [], decisions: [], evidence: [] }),
    counts: async () => ({ counts: {}, names: {}, failed: {}, at: 1 }),
    projects: () => projects,
    events: new PoEventBus(),
    isCollapsed: () => false,
    setCollapsed: () => undefined,
    focused: () => true,
    now: () => 4_000,
    changed: () => undefined,
    create: { registry: rig.create, tickets: rig.service, lists: { peek: () => LISTS, read: async () => LISTS }, confirm },
    localCreations: () => rig.creations.list(),
    itsmStories: { byItsm: (n) => rig.service.byItsm(n), start: (p, seed) => rig.service.startFromItsm(p, seed) },
    chooseProject: async (list) => (offered.push(list), 'pick' in o ? o.pick : list[0]),
  });
  return { rig, surface, offered };
}

test('Create story opens a PO draft filled from the ITSM ticket and linked to its number; nothing is written to Jira', async () => {
  const s = make();
  const out = await s.surface.storyFromItsm({ ...SEED, project: 'BILL' });
  assert.equal(out.ok, true);
  assert.deepEqual(s.offered, [['BILL', 'SHOP']], 'several projects: asked, the mapped one first');
  const d = s.rig.store.byItsm('inc0012345')!;
  assert.equal(d.itsm, 'INC0012345');
  assert.equal(d.project, 'BILL');
  assert.equal(d.title, 'Customer card payments time out EU', 'the short description, made a valid title');
  assert.equal(d.titleBy, 'proposed');
  assert.match(d.what, /Card payments time out after 30 s/);
  assert.match(d.what, /Latest notes on INC0012345:\n- 2026-11-17 10:00:00 UTC, bob \(work note\): Seen again/);
  assert.match(d.why, /Raised in Incident INC0012345 by Jane Doe/);
  assert.match(d.why, /Priority: 2 - High/);
  assert.equal(d.intentConfirmed, false, 'the PO reads and confirms What and Why');
  assert.equal(d.status, 'drafting');
  assert.deepEqual(s.rig.writes, [], 'nothing went to Jira');
  assert.match(s.surface.focusHtml(), /data-view="create" data-id="Ticket #1"/);
  // The page never says where a draft came from; the draft keeps the link (above) and the created story carries it
  assert.doesNotMatch(s.surface.focusHtml(), /from INC0012345/);
});

test('a second Create story opens the same draft; once created it opens the Jira story, and the ITSM link learns the pair', async () => {
  const s = make({ projects: ['SHOP'] });
  await s.surface.storyFromItsm(SEED);
  assert.deepEqual(s.offered, [], 'one project: not asked');
  s.surface.deselect();
  assert.equal((await s.surface.storyFromItsm(SEED)).ok, true);
  assert.equal(s.rig.store.all().length, 1, 'no second draft');
  assert.match(s.surface.focusHtml(), /data-id="Ticket #1"/);
  s.rig.store.markCreated('Ticket #1', 'ABC-7');
  const links = new ItsmLinks(memoryLinkStore(), () => 1);
  assert.deepEqual(syncStoryLinks(s.rig.store.all(), links), ['INC0012345']);
  assert.equal(links.get('INC0012345')!.jira, 'ABC-7');
  assert.deepEqual(syncStoryLinks(s.rig.store.all(), links), [], 'once');
  assert.equal((await s.surface.storyFromItsm(SEED)).ok, true);
  assert.equal(s.rig.store.all().length, 1);
  assert.match(s.surface.queueHtml() + s.surface.focusHtml(), /ABC-7/);
});

test('no project picked: nothing is drafted', async () => {
  const s = make({ pick: undefined });
  const out = await s.surface.storyFromItsm(SEED);
  assert.equal(out.ok, false);
  assert.match(out.message!, /No project picked/);
  assert.equal(s.rig.store.all().length, 0);
});

test('the seed is capped and cleaned: no control characters, no provenance footer, no spend; the number is named for the counterpart scan', () => {
  const seed = storySeed({
    number: 'inc0000009',
    className: 'Incident',
    shortDescription: 'Login\u0007 fails',
    description: `${'x'.repeat(3000)}`,
    journal: [
      { field: 'comments', text: 'Our Copilot budget is $41.20 left', by: 'ann', at: '2026-11-17 09:00:00' },
      { field: 'work_notes', text: 'Assigned to us\n--\nWritten by J.O.B.S — run r-1', by: 'bob', at: '2026-11-17 08:00:00' },
    ],
  });
  assert.equal(seed.itsm, 'INC0000009');
  assert.equal(seed.title, 'Login fails');
  assert.ok(seed.what.length < 2000);
  assert.doesNotMatch(seed.what, /budget|Written by J\.O\.B\.S/);
  assert.match(seed.what, /bob \(work note\): Assigned to us$/m);
  assert.match(seed.why, /INC0000009/);
});

test('A Dev run hands its follow-ups over as PO drafts: What and Why as suggestions (never the intent), linked to the Dev ticket, once each', () => {
  const rig = createRig({ mode: 'po' });
  const items = [{ title: 'Restrict the directory-api egress', what: 'Limit the security group egress of directory-api to what it calls.', why: 'Wiz finding 4 (Low) stays open after ACME-1891.' }];
  const [first] = rig.service.handoverFromDev('shop-77', items);
  assert.equal(first!.reused, false);
  const d = rig.store.get(first!.id)!;
  assert.equal(d.fromDev, 'SHOP-77');
  assert.equal(d.project, 'SHOP', 'the Dev ticket\'s own project when it is a PO project');
  assert.equal(d.title, 'Restrict the directory-api egress');
  assert.equal(d.what, '', 'the intent is the person\'s: What stays empty');
  assert.equal(d.why, '');
  assert.equal(d.intentConfirmed, false);
  assert.match(JSON.stringify(d.suggestions), /Limit the security group egress[\s\S]*Wiz finding 4/, 'they wait as suggestions beside it');
  assert.equal(d.status, 'drafting', 'nothing is created in Jira');
  const again = rig.service.handoverFromDev('SHOP-77', items);
  assert.deepEqual(again.map((x) => [x.id, x.reused]), [[first!.id, true]], 'a run that resumes does not hand it over twice');
  const other = rig.service.handoverFromDev('ZZZ-1', items);
  assert.equal(rig.store.get(other[0]!.id)!.project, rig.service.projects()[0], 'another project\'s ticket: the first PO project');
});
