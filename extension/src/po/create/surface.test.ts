// S2 M2/M3: the Create view through the PO surface (the same object the cockpit page talks to): New ticket opens a draft, typing is saved quietly, Confirm gates the
// proposals, the template collapses what is complete, the pickers open and choose, Create is one write and the ticket takes the draft's place. Hardline 1 and 2 are
// proved here too, in the HTML the person sees: a suggestion is shown beside the text, never in it.

import { BUSY_CSS } from '../../ui/busy.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PoEventBus } from '../actions/bus.js';
import { PoSurface } from '../cockpit/surface.js';
import { PO_CSS } from '../cockpit/css.js';
import { createRig, LISTS } from './fakes.js';
import type { PoResearchPatch } from '../cockpit/types.js';
import { RESEARCH_CANCELLED } from '../../research/po/service.js';
import { assertWired } from '../../testWired.js';

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function make(over: { mode?: 'dev' | 'po'; ports?: Partial<ConstructorParameters<typeof PoSurface>[0]> } = {}) {
  const rig = createRig(over);
  const bus = new PoEventBus();
  const redraws = { n: 0 };
  const asked: string[] = [];
  const answer = { yes: true };
  const view = { needsYou: [], running: [], watching: [], needYouCount: 0, watchingCount: 0, needsSetup: false };
  const confirm = async (t: string): Promise<boolean> => (asked.push(t), answer.yes);
  const surface = new PoSurface({
    registry: rig.create,
    confirm,
    refresh: async () => ({ ran: true as const, view }),
    view: () => view,
    detail: async (item) => ({ key: item.key, project: item.project, title: item.title, labels: [], components: [], stage: 1, edge: [], accs: [], activity: [], decisions: [], evidence: [] }),
    counts: async () => ({ counts: {}, names: { SHOP: 'checkout' }, failed: {}, at: 1 }),
    projects: () => ['SHOP', 'BILL'],
    events: bus,
    isCollapsed: () => false,
    setCollapsed: () => undefined,
    focused: () => true,
    now: () => 4_000,
    changed: () => void redraws.n++,
    create: { registry: rig.create, tickets: rig.service, lists: { peek: () => LISTS, read: async () => LISTS }, confirm, projectName: () => 'checkout' },
    localCreations: () => rig.creations.list(),
    ...over.ports,
  });
  rig.store; // eslint-disable-line @typescript-eslint/no-unused-expressions
  return { rig, surface, redraws, asked, answer, bus };
}

const act = (s: ReturnType<typeof make>, op: string, id?: string, text?: string) => s.surface.handle({ act: 'po-draft', data: op, ...(id !== undefined ? { id } : {}), ...(text !== undefined ? { text } : {}) });
const html = (s: ReturnType<typeof make>): string => s.surface.focusHtml();
const flat = (h: string): string => h.replace(/<svg.*?<\/svg>/g, '');
/** The buttons that are a primary action and can be pressed (the page has one). */
const primaries = (h: string): string[] => [...flat(h).matchAll(/<button type="button" class="act[^"]*\bprimary\b[^"]*"(?![^>]*disabled)[^>]*>([^<]+)</g)].map((m) => m[1]!);

async function opened() {
  const s = make();
  await s.surface.handle({ act: 'po-new' });
  return s;
}

test('New ticket (and a project\'s Create issue) starts "Ticket #1" and opens it: the tracker row is Decide, the Create view is the focus', async () => {
  const s = make();
  await s.surface.handle({ act: 'po-new', data: 'BILL' });
  const h = html(s);
  assert.match(h, /data-view="create" data-id="Ticket #1"/);
  assert.match(h, /BILL · checkout · New ticket|BILL · New ticket/);
  assert.match(s.surface.queueHtml(), /Ticket #1[\s\S]*Decide/);
  assert.match(s.surface.queueHtml(), /sel/, 'the row is the selection');
  assert.equal(s.rig.store.get('Ticket #1')!.project, 'BILL');
  assert.equal(s.rig.writes.length, 0, 'a draft is local');
});

/** The "What's left" panel's rows, in order, as the person reads them (section=Label · state). */
const panelOf = (h: string): string => h.match(/<aside class="card wb-side cleft"[\s\S]*?<\/aside>/)?.[0] ?? '';
const strip = (h: string): string[] => [...panelOf(h).matchAll(/data-help="(\w+)"[\s\S]*?class="pl"[^>]*>([^<]+)<\/span><span class="pill[^"]*">([^<]+)<\/span>/g)].map((m) => `${m[1]}=${m[2]} · ${m[3]}`);

test('the template, in the order a person thinks: six sections open and empty, each with its own "Suggest", the bar on Title, and ONE card: Confirm the intent', async () => {
  const s = await opened();
  const h = html(s);
  const bar = [...h.matchAll(/<li class="stage ([a-z]*)( rw)?"[^>]*><i[^>]*><\/i><span>([^<]+)<\/span>/g)].map((m) => `${m[3]}:${m[1] || 'wait'}${m[2] ? ':jump' : ''}`);
  assert.deepEqual(bar, ['Title:current:jump', 'What:wait:jump', 'Why:wait:jump', 'Acceptance criteria:wait:jump', 'Edge cases:wait:jump', 'Details:wait:jump', 'Research:wait', 'Create:wait'], 'a section\'s step jumps to it (Research and Create only once there is something to go to)');
  assert.match(h, /<li class="stage done rw|<li class="stage current rw" role="button" tabindex="0" data-act="po-goto" data-po-goto="title" title="To Title" aria-current="step">/);
  assert.deepEqual([...h.matchAll(/<details class="tgroup" data-key="po-sec-(\w+)" open>/g)].map((m) => m[1]), ['title', 'what', 'why', 'accs', 'edgeCases', 'classification'], 'every section starts open, Title first');
  // ONE Suggest per section, in its header beside the state pill (not a loose button under the field)
  for (const id of ['what', 'why', 'title', 'edgeCases', 'accs', 'classification']) assert.match(flat(h), new RegExp(`data-key="po-sec-${id}" open><summary>(?:(?!</summary>).)*data-act="po-draft" data-data="propose" data-id="${id}"[^>]*>Suggest</button><span class="pill tone-grey">To fill</span></summary>`), id);
  assert.equal([...h.matchAll(/data-data="propose"/g)].length, 6);
  assert.doesNotMatch(flat(h), />Propose /, '"Propose <section>" is now "Suggest"');
  // the hints are short questions, the pills plain words, and an empty field has a placeholder instead of "Not written yet." / "Your own text:"
  for (const q of ['What should change\\?', 'Why does it matter\\?', 'How will we know it&#39;s done\\?', 'What could go wrong or is still open\\?', '<span class="gt">Details</span>']) assert.match(h, new RegExp(q), q);
  assert.equal([...h.matchAll(/<span class="pill tone-grey">To fill<\/span>/g)].length, 10, 'one pill set: six sections and four rows in What\'s left');
  assert.equal([...panelOf(h).matchAll(/<span class="pill tone-blue">Optional<\/span>/g)].length, 2, 'Acceptance criteria and Edge cases are optional: their rows say so');
  assert.doesNotMatch(h, /Not written yet\.|Your own text:|Every section starts open|You write, the agent improves it|Improves what you wrote|Infers the priority|from this project|from the research/);
  assert.match(h, /data-po-field="what" data-po-gap="what"[^>]*placeholder="Write what should change, in your own words"/);
  // No "Template" kicker and no type pill over the sections: the issue type is beside the title
  assert.doesNotMatch(h, />Template<|<span class="chip">Story<\/span>/);
  assert.match(h, /<div class="ftrow"><h2 class="ft">New ticket<\/h2><span class="wty ty-story"[^>]*>Story<\/span><\/div>/);
  assert.match(h, /<div class="tsecs" data-po-template data-draft="Ticket #1">/);
  // the boxes grow with their text: no fixed height (the page sizes them), and the lists add inline, on one row, with no word about where the criteria go
  assert.equal([...h.matchAll(/<textarea class="vtext" data-grow/g)].length, 4);
  assert.doesNotMatch(h, /<textarea[^>]*style="height/);
  assert.doesNotMatch(h, /Acceptance Criteria field/);
  assert.match(flat(h), /<div class="u-row cadd"><textarea class="vtext" data-grow data-po-enter data-po-field="acc-new"[^>]*><\/textarea><button[^>]*data-data="acc-add"[^>]*data-from="acc-new"[^>]*> Add criterion<\/button><\/div>/);
  assert.match(flat(h), /<div class="u-row cadd"><textarea class="vtext" data-grow data-po-enter data-po-field="edge-new"[^>]*><\/textarea><button[^>]*data-data="edge-add"[^>]*> Add edge case<\/button><button[^>]*data-data="edge-none" data-id="on"[^>]*>No edge cases foreseen<\/button><\/div>/);
  // The header holds Open in chat, Save draft and Discard draft (Dev's ghosts); Create ticket is in What's left, only once the draft is ready
  assert.doesNotMatch(h, /data-data="create"/, 'not ready: no Create ticket on the page');
  assert.match(flat(h), /<div class="fbtns"><button type="button" class="act" data-act="po-draft" data-data="chat">Open in chat<\/button><button type="button" class="act ghost" data-act="po-draft" data-data="save">Save draft<\/button><button type="button" class="act ghost" data-act="po-draft" data-data="discard">Discard draft<\/button><\/div>/);
  assert.doesNotMatch(h, /Create in Jira|class="act[^"]*small/, 'no second Create, and Dev-size buttons only');
  // nothing is written yet: no button can move it on but the person's words (Confirm waits for them)
  assert.deepEqual(primaries(h), []);
  // the strip: every section is a gap, in page order; each chip jumps to its section's field
  assert.deepEqual(strip(h), ['title=Title · To fill', 'what=What · To fill', 'why=Why · To fill', 'accs=Acceptance criteria · Optional', 'edgeCases=Edge cases · Optional', 'classification=Details · To fill'], 'the strip says what the sections say (2.5.5: the optional ones say Optional)');
  for (const id of ['title', 'what', 'why', 'accs', 'edgeCases', 'classification']) assert.equal((h.match(new RegExp(`data-po-gap="${id}"`, 'g')) ?? []).length, 1, `one field to jump to for ${id}`);
  assert.match(h, /data-po-next="Ticket #1\|title"/, 'the cursor goes to the first gap');
  assert.match(flat(h), /data-data="fill" disabled[^>]*title="Write What or Why first[^"]*"[^>]*>Fill the gaps</, 'nothing to suggest from yet');
  // The header (Back, the ticket, the steps) is the first thing on the page; What's left is a sidecar beside the sections, not a bar over them
  assert.ok(h.indexOf('class="card fcard"') < h.indexOf('class="card wb-side cleft"'), 'the milestones are up top');
  assert.match(h, /<div class="focus" data-view="create" data-id="Ticket #1"><nav class="crumb pcrumb" aria-label="Breadcrumb" data-crumb><button type="button" class="quiet pcb" data-act="back"><svg[^>]*>[\s\S]*?<\/svg><span>Overview<\/span><\/button><span class="psep" aria-hidden="true">\/<\/span><span class="here" aria-current="page">New ticket · Ticket #1<\/span><\/nav><section class="card fcard">/);
  assert.match(h, /<div class="wb-body cwrap"><aside class="card wb-side cleft" aria-label="What(?:&#39;|')s left"[^>]*>[\s\S]*<\/aside><div class="cmain">[\s\S]*<section class="card ctemplate">/);
  assert.doesNotMatch(h, /gapstrip|gchip/, 'the old top bar is gone');
  assert.match(h, /Needs you · Confirm the intent/);
  assert.match(h, /Is this what you mean\?/);
  assert.equal([...h.matchAll(/class="decision/g)].length, 1, 'one decision card (the template is not another)');
  assert.equal([...h.matchAll(/<p class="row-actions">/g)].length, 1);
  assert.match(flat(h), /<button[^>]*disabled[^>]*title="Write What first[^"]*"[^>]*>Confirm what and why</, 'Confirm waits for the person\'s words');
  assert.doesNotMatch(h, /Create in Jira/);
  assert.match(h, /Open in chat/);
  assert.match(h, /Save draft/);
});

test('typing is saved as the person\'s own words, quietly (no redraw under their hands), and a blur redraws', async () => {
  const s = await opened();
  const before = s.redraws.n;
  await s.surface.handle({ act: 'po-draft-save', data: 'what', text: 'Guests keep their basket for 7 days.' });
  await s.surface.handle({ act: 'po-draft-save', data: 'why', text: 'Orders are lost.' });
  assert.equal(s.redraws.n, before, 'no redraw while typing is saved');
  assert.deepEqual([s.rig.store.get('Ticket #1')!.what, s.rig.store.get('Ticket #1')!.why, s.rig.store.get('Ticket #1')!.intentSource], ['Guests keep their basket for 7 days.', 'Orders are lost.', 'typed']);
  await s.surface.handle({ act: 'po-draft-save', data: 'edge-new', text: 'x' });
  assert.equal(s.rig.store.get('Ticket #1')!.edgeCases.length, 0, 'only What, Why and Title are kept by a keystroke');
  await s.surface.handle({ act: 'po-draft-flush' });
  assert.equal(s.redraws.n, before + 1);
  assert.match(html(s), /Guests keep their basket for 7 days\./);
  assert.match(s.surface.queueHtml(), /Guests keep their basket for 7 days\./, 'the tracker row carries the words');
});

test('typed text is saved in the draft its box was drawn for, also when the chat has opened another ticket meanwhile', async () => {
  const s = await opened();
  assert.match(html(s), /data-po-template data-draft="Ticket #1"/, 'the page knows whose boxes these are');
  await s.surface.handle({ act: 'po-new' });
  assert.match(html(s), /data-draft="Ticket #2"/, 'another draft is open now');
  await s.surface.handle({ act: 'po-draft-save', data: 'what', id: 'Ticket #1', text: 'Guests keep their basket for 7 days.' });
  assert.equal(s.rig.store.get('Ticket #1')!.what, 'Guests keep their basket for 7 days.');
  assert.ok(!s.rig.store.get('Ticket #2')!.what, 'the open one is untouched');
});

test('Confirm what and why: the intent sections collapse as Done, the strip lists what is left and the cursor moves to the next gap', async () => {
  const s = await opened();
  await act(s, 'confirm');
  assert.match(html(s), /Write What first|not written|empty/i);
  await s.surface.handle({ act: 'po-draft-save', data: 'what', text: 'Guests keep their basket for 7 days.' });
  await s.surface.handle({ act: 'po-draft-save', data: 'why', text: 'Orders are lost.' });
  await act(s, 'confirm');
  const h = html(s);
  assert.equal(s.rig.store.get('Ticket #1')!.intentConfirmed, true);
  assert.match(h, /<li class="stage current rw"[^>]*><i[^>]*><\/i><span>Title<\/span>/);
  assert.match(h, /data-key="po-sec-what">/, 'collapsed: no open attribute (the person\'s Confirm is "this is what I mean")');
  assert.match(h, /data-key="po-sec-title" open>/);
  assert.deepEqual(strip(h), ['title=Title · To fill', 'accs=Acceptance criteria · Optional', 'edgeCases=Edge cases · Optional', 'classification=Details · To fill'], 'the optional ones say Optional');
  assert.match(h, /data-po-next="Ticket #1\|title"/);
  // A Done section, closed, is one line with its value (the question gives way); open, its value is only in the field
  assert.match(h, /<details class="tgroup" data-key="po-sec-what"><summary><i class="chev" aria-hidden="true"><svg[^>]*><path d="M4 6l4 4 4-4"><\/path><\/svg><\/i><span class="gt">What<\/span><span class="gs gq">What should change\?<\/span><span class="gs gv" title="Guests keep their basket for 7 days\.">Guests keep their basket for 7 days\.<\/span><button[^>]*>Suggest<\/button><span class="pill tone-green">Done<\/span><\/summary>/);
  assert.match(PO_CSS, /\[data-po-template\] \.tgroup:not\(\[open\]\) > summary \.gq:has\(\+ \.gv\), \[data-po-template\] \.tgroup\[open\] > summary \.gv \{ display: none; \}/);
  assert.deepEqual(primaries(h), ['Suggest'], 'no card now: the first row\'s action in What\'s left is the one primary');
  assert.match(panelOf(h), /data-help="title">[\s\S]*?<button type="button" class="act primary" data-act="po-draft" data-data="propose" data-id="title"[^>]*>Suggest<\/button>/, 'the Title row\'s Suggest');
  assert.doesNotMatch(h, /Needs you · /, 'no card between the intent and Ready: the strip says what is next');
  assert.match(flat(h), /data-data="fill"(?![^>]*disabled)[^>]*>Fill the gaps</, 'Fill the gaps can run now');
  assert.match(h, /<span class="pill tone-green">Done<\/span>/);
});

test('The strip before the OK: written but unconfirmed What and Why are "confirm", and a confirmed section leaves the strip', async () => {
  const s = await opened();
  await s.surface.handle({ act: 'po-draft-save', data: 'what', text: 'Keep the basket.' });
  await s.surface.handle({ act: 'po-draft-save', data: 'title', text: 'Keep the basket' });
  let h = html(s);
  assert.deepEqual(strip(h), ['what=What · Confirm', 'why=Why · To fill', 'accs=Acceptance criteria · Optional', 'edgeCases=Edge cases · Optional', 'classification=Details · To fill']);
  assert.match(h, /<details class="tgroup" data-key="po-sec-what" open><summary><i class="chev" aria-hidden="true"><svg[^>]*><path d="M4 6l4 4 4-4"><\/path><\/svg><\/i><span class="gt">What<\/span><span class="gs gq">What should change\?<\/span><button[^>]*data-data="propose" data-id="what"[^>]*>Suggest<\/button><span class="pill tone-yellow">Confirm<\/span>/);
  assert.match(panelOf(h), /<span class="pl"[^>]*>What<\/span><span class="pill tone-yellow">Confirm<\/span>/, 'the row and the section say the same word');
  await s.surface.handle({ act: 'po-draft-save', data: 'why', text: 'Orders are lost.' });
  assert.deepEqual(primaries(html(s)), ['Confirm what and why'], 'once both are written, the card\'s Confirm is the one primary (Next gap steps back)');
  await act(s, 'confirm');
  await act(s, 'edge-none', 'on');
  h = html(s);
  assert.deepEqual(strip(h), ['accs=Acceptance criteria · Optional', 'classification=Details · To fill']);
  assert.match(h, /data-po-next="Ticket #1\|classification"/, 'the next gap takes the cursor (2.5.5: the next REQUIRED one)');
});

test('Fill the gaps: ONE click proposes every EMPTY section (2.5.5: at the same time, edge cases marked), never touches what the person wrote, and Accept all takes the suggestions', async () => {
  const s = await opened();
  await s.surface.handle({ act: 'po-draft-save', data: 'what', text: 'Keep the basket for 7 days.' });
  s.rig.model.answer = (p) => (/Suggest the WHY/.test(p) ? '{"suggestion": "Guests lose their basket and orders are lost."}' : '{}');
  await act(s, 'fill');
  let d = s.rig.store.get('Ticket #1')!;
  assert.equal(s.rig.asked.length, 1, 'only the empty Why was asked for; What has the person\'s words');
  assert.equal(d.what, 'Keep the basket for 7 days.');
  assert.equal(d.why, '', 'HARDLINE 1: the suggestion is not in the field');
  assert.equal(d.suggestions.why, 'Guests lose their basket and orders are lost.');
  assert.equal(d.suggestions.what, undefined, 'What is not empty, so nothing is suggested for it');
  let h = html(s);
  assert.deepEqual(strip(h), ['title=Title · To fill', 'what=What · Confirm', 'why=Why · Confirm', 'accs=Acceptance criteria · Optional', 'edgeCases=Edge cases · Optional', 'classification=Details · To fill']);
  assert.match(flat(h), /data-data="accept-all"[^>]*>Accept all</);
  assert.match(flat(h), /data-data="dismiss" data-id="why">Dismiss</, 'beside an empty field the choice is Use this / Dismiss');
  await act(s, 'accept-all');
  d = s.rig.store.get('Ticket #1')!;
  assert.equal(d.why, 'Guests lose their basket and orders are lost.', 'the person\'s click put it in');
  assert.equal(d.intentSource, 'mixed');
  assert.equal(d.intentConfirmed, false, 'still the person\'s OK to give');
  // after the OK, the same button fills the rest, one section at a time, in the proposal order
  await act(s, 'confirm');
  s.rig.asked.length = 0;
  s.rig.model.answer = (p) =>
    /TITLE/.test(p) ? '{"title": "Keep a guest basket for 7 days"}' : /edge cases/.test(p) ? '{"edgeCases": [{"text": "A guest signs in.", "leaning": "settled"}, {"text": "An item goes off sale.", "leaning": "inconclusive"}]}' : /acceptance criteria/.test(p) ? '{"accs": ["Given a guest, then the basket stays."]}' : '{"priority": "High", "reason": "Orders are lost."}';
  await act(s, 'fill');
  d = s.rig.store.get('Ticket #1')!;
  assert.equal(s.rig.asked.length, 4);
  assert.deepEqual([d.title, d.edgeCases.length, d.accs.length, d.classification.priority?.value], ['Keep a guest basket for 7 days', 2, 1, 'High']);
  h = html(s);
  // The edge cases arrive marked with the agent's lean (research reconsiders them); nothing is left to click
  assert.deepEqual(d.edgeCases.map((e) => [e.state, e.markedBy]), [['settled', 'agent'], ['inconclusive', 'agent']]);
  for (const id of ['title', 'accs', 'classification']) assert.match(h, new RegExp(`data-key="po-sec-${id}">`), `${id}: filled by Fill the gaps and never touched here, so it closes on its value`);
  assert.match(h, /Marked by the agent; research reconsiders it\./);
  assert.deepEqual(strip(h), []);
  assert.match(panelOf(h), /<p class="csum" role="status"><i class="dot tone-green" aria-hidden="true"><\/i><span>Ready to create<\/span><\/p>/, 'nothing left: the panel says so');
  assert.match(panelOf(h), /<div class="u-row cleft-acts cleft-lead"><button type="button" class="act primary" data-act="po-draft" data-data="create"[^>]*>Create ticket<\/button>/, 'ready, Create ticket leads the panel (not the header)');
  assert.doesNotMatch(h.match(/<div class="fbtns">[\s\S]*?<\/div>/)![0], /data-data="create"/);
  assert.deepEqual(primaries(h), ['Create ticket'], 'Create ticket is the one primary, once');
  assert.equal([...h.matchAll(/data-data="create"/g)].length, 1);
  assert.match(h, /<p class="startnote est" role="status">Ready to create “Keep a guest basket for 7 days” in SHOP\./, 'what it writes, in one line under the header (no big card)');
  s.rig.asked.length = 0;
  await act(s, 'fill');
  assert.equal(s.rig.asked.length, 0, 'nothing empty: nothing asked');
});

test('Keep mine: the suggested edge cases nobody marked go, the person\'s own stay', async () => {
  const s = await opened();
  await s.surface.handle({ act: 'po-draft-save', data: 'what', text: 'Keep the basket.' });
  await s.surface.handle({ act: 'po-draft-save', data: 'why', text: 'Orders are lost.' });
  await act(s, 'confirm');
  await act(s, 'edge-add', undefined, 'Mine.');
  s.rig.model.answer = () => '{"edgeCases": [{"text": "One.", "leaning": "settled"}, {"text": "Two.", "leaning": "inconclusive"}]}';
  await act(s, 'propose', 'edgeCases');
  await act(s, 'edge-keep');
  assert.deepEqual(s.rig.store.get('Ticket #1')!.edgeCases.map((e) => e.text), ['Mine.']);
});

test('C-09 Use this (edge-accept): open edge cases that carry a lean are marked the way they lean, by the person; one the person marked stays; the button is drawn for them', async () => {
  const s = await opened();
  await s.surface.handle({ act: 'po-draft-save', data: 'what', text: 'Keep the basket.' });
  await s.surface.handle({ act: 'po-draft-save', data: 'why', text: 'Orders are lost.' });
  await act(s, 'confirm');
  s.rig.model.answer = () => '{"edgeCases": [{"text": "A guest signs in.", "leaning": "settled"}, {"text": "An item goes off sale.", "leaning": "inconclusive"}, {"text": "Mine to mark.", "leaning": "settled"}]}';
  await act(s, 'propose', 'edgeCases');
  let d = s.rig.store.get('Ticket #1')!;
  assert.deepEqual(d.edgeCases.map((e) => [e.state, e.leaning]), [['open', 'settled'], ['open', 'inconclusive'], ['open', 'settled']], 'proposed one section at a time: open, with the lean beside');
  assert.match(html(s), /data-data="edge-accept"/, 'the button is drawn for open edge cases that carry a lean');
  await act(s, 'edge-mark', '3:inconclusive');
  await act(s, 'edge-accept');
  d = s.rig.store.get('Ticket #1')!;
  assert.deepEqual(d.edgeCases.map((e) => e.state), ['settled', 'inconclusive', 'inconclusive'], 'each open one marked as it leans; the own mark of the person is not touched');
  assert.deepEqual(d.edgeCases.map((e) => e.markedBy), [undefined, undefined, undefined], 'marked by the person: no agent or research mark');
  assert.doesNotMatch(html(s), /data-data="edge-accept"/, 'nothing open is left to accept');
});

test('HARDLINE 1 in the page: Propose What shows a suggestion BESIDE the text and the text is unchanged until the person\'s click ("Use this")', async () => {
  const s = await opened();
  await s.surface.handle({ act: 'po-draft-save', data: 'what', text: 'Keep the basket.' });
  await s.surface.handle({ act: 'po-draft-save', data: 'why', text: 'Orders are lost.' });
  s.rig.model.answer = () => '{"suggestion": "A guest\'s basket stays for 7 days after they leave checkout."}';
  await act(s, 'propose', 'what');
  let h = html(s);
  assert.match(h, /Suggestion · it is not in your text[\s\S]*after they leave checkout/);
  assert.match(h, /<textarea[^>]*data-po-field="what"[^>]*>Keep the basket\.<\/textarea>/, 'the field still holds the person\'s words');
  assert.equal(s.rig.store.get('Ticket #1')!.what, 'Keep the basket.');
  await act(s, 'accept', 'what');
  h = html(s);
  assert.match(h, /<textarea[^>]*data-po-field="what"[^>]*>A guest&#39;s basket stays for 7 days after they leave checkout\.<\/textarea>/);
  assert.doesNotMatch(h, /Suggestion · it is not in your text/);
  s.rig.model.answer = () => '{"suggestion": "Better."}';
  await act(s, 'propose', 'why');
  await act(s, 'dismiss', 'why');
  assert.equal(s.rig.store.get('Ticket #1')!.why, 'Orders are lost.', 'dismissing changes nothing');
});

test('Propose before Confirm is refused in words, and the model is not asked', async () => {
  const s = await opened();
  await s.surface.handle({ act: 'po-draft-save', data: 'what', text: 'Keep the basket.' });
  await s.surface.handle({ act: 'po-draft-save', data: 'why', text: 'Orders are lost.' });
  await act(s, 'propose', 'title');
  assert.match(html(s), /Confirm What and Why first/);
  assert.equal(s.rig.asked.length, 0);
});

test('the whole flow to Ready: propose title, edge cases, ACCs and a priority; mark an edge case inconclusive; a section worked in stays open until the person closes it', async () => {
  const s = await opened();
  await s.surface.handle({ act: 'po-draft-save', data: 'what', text: 'Guests keep their basket for 7 days.' });
  await s.surface.handle({ act: 'po-draft-save', data: 'why', text: 'Orders are lost.' });
  await act(s, 'confirm');
  s.rig.model.answer = () => '{"title": "Keep a guest basket for 7 days"}';
  await act(s, 'propose', 'title');
  s.rig.model.answer = () => '{"edgeCases": [{"text": "A guest signs in.", "leaning": "settled"}, {"text": "An item goes off sale after day 3.", "leaning": "inconclusive"}]}';
  await act(s, 'propose', 'edgeCases');
  let h = html(s);
  assert.match(h, /data-key="po-sec-title" open>/, 'complete, but the person asked for its suggestion here: it stays open');
  await act(s, 'sec', 'title:0');
  assert.match(html(s), /data-key="po-sec-title">/, 'the person closed it: closed');
  assert.match(h, /data-key="po-sec-edgeCases" open>/);
  // Its state is one segmented control (Settled | Inconclusive), none selected while it is not marked; no pill beside it
  assert.match(h, /<div class="segmode segmark" role="group" aria-label="Edge case 1: not marked yet"><button type="button" aria-pressed="false" data-act="po-draft" data-data="edge-mark" data-id="1:settled" data-po-gap="edgeCases">Settled<\/button><button type="button" aria-pressed="false" data-act="po-draft" data-data="edge-mark" data-id="1:inconclusive">Inconclusive<\/button><\/div>/);
  assert.doesNotMatch(h, /Not marked|class="pill tone-(green|yellow|grey)">(Settled|Inconclusive)</);
  assert.match(h, /Needs a developer(&#39;|')s look\./, 'the lean, in plain words');
  assert.doesNotMatch(h, /Refine by Devs/, 'nothing is inconclusive until the person marks it');
  await act(s, 'edge-mark', '1:settled');
  await act(s, 'edge-mark', '2:inconclusive');
  h = html(s);
  assert.match(h, /aria-label="Edge case 1: settled"><button type="button" class="on" aria-pressed="true" data-act="po-draft" data-data="edge-mark" data-id="1:settled">Settled<\/button><button type="button" aria-pressed="false"[^>]*>Inconclusive/, 'the current one selected');
  assert.match(h, /aria-label="Edge case 2: inconclusive"><button type="button" aria-pressed="false"[^>]*>Settled<\/button><button type="button" class="on" aria-pressed="true"/);
  const reg = s.rig.create as unknown as { invoke: (...a: unknown[]) => unknown };
  const invoke = reg.invoke.bind(reg);
  let calls = 0;
  reg.invoke = (...a: unknown[]) => (calls++, invoke(...a));
  await act(s, 'edge-mark', '1:settled');
  assert.equal(calls, 0, 'the segment already selected changes nothing');
  reg.invoke = invoke;
  assert.match(h, /<span class="chip tone-yellow">Refine by Devs<\/span>/);
  assert.match(h, /2 found · 1 settled, 1 inconclusive/);
  s.rig.model.answer = () => '{"accs": ["Given a guest, when they return within 7 days, then the basket is the same.", "Given day 8, then the basket is empty."]}';
  await act(s, 'propose', 'accs');
  s.rig.model.answer = () => '{"priority": "High", "reason": "Lost baskets cost finished orders."}';
  await act(s, 'propose', 'classification');
  h = html(s);
  assert.equal(s.rig.store.get('Ticket #1')!.classification.priority?.inferred, true, 'the draft knows the agent chose it');
  assert.doesNotMatch(h, />Inferred<|\(inferred\)|Priority inferred|>Suggested</, 'the page never tags who wrote a value');
  assert.match(h, /Why High: Lost baskets cost finished orders\./, 'the reason stays: it is about the ticket, not its origin');
  assert.match(h, /<p class="startnote est" role="status">Ready to create “Keep a guest basket for 7 days” in SHOP\. Guests keep their basket for 7 days\. It goes to the backlog, not to a sprint\. An edge case is marked inconclusive, so it gets the label refine-by-devs\.[^<]*Nothing is written to Jira before the click\.<\/p>/);
  assert.doesNotMatch(h, /class="decision tone-blue"|Create “[^”]*” in SHOP\?/, 'no big "Ready to create" card');
  // ON PURPOSE (S5 finish): the bar has a Research step before Create; with every section complete and no research done, Research is the current step
  assert.match(h, /<li class="stage current" aria-current="step"><i[^>]*><\/i><span>Research<\/span>/);
  assert.match(flat(h), /<button type="button" class="act primary" data-act="po-draft" data-data="create" data-po-gap="create" data-busy="Creating…">Create ticket</);
});

test('the Classification pickers: Priority (inferred, overridable), Epic / Labels / Components from the project plus None and New; labels choose several; a new label is a string', async () => {
  const s = await opened();
  await act(s, 'pick-open', 'epic');
  let h = html(s);
  assert.match(h, /Epics in use in SHOP/);
  assert.match(h, /<span class="k mono">SHOP-9<\/span><span>Guest checkout<\/span>/);
  assert.match(flat(h), /<span>None<\/span>/);
  assert.match(flat(h), /<span>New epic\.\.\.<\/span>/);
  await act(s, 'pick-epic', 'SHOP-9');
  assert.equal(s.rig.store.get('Ticket #1')!.classification.epic?.summary, 'Guest checkout');
  assert.doesNotMatch(html(s), /class="menu"/, 'choosing an epic closes its list');
  await act(s, 'pick-open', 'labels');
  await act(s, 'pick-labels', 'basket');
  await act(s, 'pick-labels', 'guest');
  assert.deepEqual(s.rig.store.get('Ticket #1')!.classification.labels, ['basket', 'guest']);
  assert.match(html(s), /Labels in use in SHOP · choose several/, 'a multi-select stays open');
  await act(s, 'pick-labels', 'basket');
  assert.deepEqual(s.rig.store.get('Ticket #1')!.classification.labels, ['guest'], 'a second click takes it off');
  await act(s, 'adding', 'label');
  await act(s, 'new-label', undefined, 'two words');
  assert.match(html(s), /cannot contain spaces/);
  await act(s, 'adding', 'label');
  await act(s, 'new-label', undefined, 'brand-new');
  assert.deepEqual(s.rig.store.get('Ticket #1')!.classification.labels, ['guest', 'brand-new']);
  await act(s, 'pick-remove', 'labels:guest');
  assert.deepEqual(s.rig.store.get('Ticket #1')!.classification.labels, ['brand-new']);
  await act(s, 'pick-open', 'priority');
  assert.match(html(s), /Highest[\s\S]*High[\s\S]*Medium[\s\S]*Low/);
  await act(s, 'pick-priority', 'Medium');
  assert.deepEqual(s.rig.store.get('Ticket #1')!.classification.priority, { value: 'Medium', inferred: false });
  h = html(s);
  assert.match(h, /data-id="priority"><span>Medium<\/span>/, 'the picked priority is shown');
  assert.doesNotMatch(h, />Inferred</);
});

test('a new epic is a Jira write: the person is asked in words first, "no" writes nothing, "yes" is one write through the writer and the epic is chosen', async () => {
  const s = await opened();
  await act(s, 'adding', 'epic');
  s.answer.yes = false;
  await act(s, 'new-epic', undefined, 'Returns');
  assert.equal(s.rig.writes.length, 0);
  assert.match(s.asked[0]!, /Create a new epic "Returns" in SHOP in Jira/);
  assert.match(html(s), /Nothing was written\./);
  s.answer.yes = true;
  await act(s, 'adding', 'epic');
  await act(s, 'new-epic', undefined, 'Returns');
  assert.equal(s.rig.writes.length, 1);
  assert.equal(s.rig.writes[0]!.op.kind, 'createEpic');
  assert.deepEqual(s.rig.store.get('Ticket #1')!.classification.epic, { key: 'SHOP-101', summary: 'Returns' });
});

test('a new component Jira refuses: said in plain words in the panel, and the draft does not get it', async () => {
  const s = await opened();
  s.rig.writerAnswer.next = { kind: 'refused', reason: 'Jira did not let you add the component "Fresh" to SHOP: adding components needs the project administrator right.' };
  await act(s, 'adding', 'component');
  await act(s, 'new-component', undefined, 'Fresh');
  assert.match(html(s), /needs the project administrator right/);
  assert.deepEqual(s.rig.store.get('Ticket #1')!.classification.components, []);
});

async function ready() {
  const s = await opened();
  await s.surface.handle({ act: 'po-draft-save', data: 'what', text: 'Guests keep their basket for 7 days.' });
  await s.surface.handle({ act: 'po-draft-save', data: 'why', text: 'Orders are lost.' });
  await act(s, 'confirm');
  await s.surface.handle({ act: 'po-draft-save', data: 'title', text: 'Keep a guest basket for 7 days' });
  await act(s, 'edge-none', 'on');
  await act(s, 'acc-add', undefined, 'Given a guest, then the basket stays.');
  await act(s, 'pick-priority', 'High');
  return s;
}

test('Create ticket (2.5.5: the primary leading What\'s left once ready, the line under the header says what is written) is the yes for that text; ONE write; then the ticket takes the draft\'s place with its tabs, and the tracker is read again', async () => {
  const s = await ready();
  assert.match(html(s), /Ready to create “Keep a guest basket for 7 days” in SHOP\./);
  assert.match(panelOf(html(s)), /<div class="u-row cleft-acts cleft-lead"><button type="button" class="act primary" data-act="po-draft" data-data="create"[^>]*>Create ticket<\/button>/);
  assert.match(html(s), /<div class="fbtns"><button[^>]*data-data="chat"[^>]*>Open in chat</, 'the header starts with Open in chat');
  const reads = { n: 0 };
  void reads;
  await act(s, 'create');
  assert.equal(s.rig.writes.length, 1, 'exactly one write');
  assert.equal(s.rig.writes[0]!.op.kind, 'createTicket');
  assert.equal(s.rig.writes[0]!.consent.via, 'panel-click');
  assert.match(s.rig.writes[0]!.consent.text, /Create "Keep a guest basket for 7 days" \(Ticket #1\) in SHOP in Jira: it goes to the backlog/);
  assert.equal(s.asked.length, 0, 'the card already says what is written; the click is the yes');
  assert.equal(s.rig.store.get('Ticket #1')!.status, 'created');
  await tick();
  const h = html(s);
  assert.match(h, /data-view="focus"/, 'the draft became the ticket');
  assert.match(h, /SHOP-101/);
  assert.doesNotMatch(h, /data-view="create"/);
  for (const tab of ['What', 'Why', 'Edge cases', 'ACCs', 'Classification', 'Activity', 'Decisions', 'Evidence']) assert.match(h, new RegExp(`data-data="\\w+">${tab}`), tab);
  // a second click (a stale page) writes nothing
  await act(s, 'create');
  assert.equal(s.rig.writes.length, 1);
});

test('Create is refused in words when Jira says no: the draft stays, the reason is on the card, Try again is offered', async () => {
  const s = await ready();
  s.rig.writerAnswer.next = { kind: 'refused', reason: 'Jira says the project is archived.' };
  await act(s, 'create');
  const h = html(s);
  assert.match(h, /data-view="create"/);
  assert.match(h, /project is archived/);
  assert.match(flat(h), />Try again</);
  assert.equal(s.rig.store.get('Ticket #1')!.status, 'drafting');
});

test('HARDLINE 4 in the page: in Dev mode "New ticket" starts nothing and says why', async () => {
  const s = make({ mode: 'dev' });
  await s.surface.handle({ act: 'po-new' });
  assert.equal(s.rig.store.all().length, 0);
  assert.match(html(s), /Dev mode/);
});

test('a chat that fills the template opens the draft in the panel, with no "Filled from chat" tag (2.5.4: the page never says where its words came from)', async () => {
  const s = make();
  s.surface.start();
  const r = await s.rig.create.invoke('newTicket', { project: 'SHOP' }, { origin: 'tool' });
  assert.ok(r.ok);
  for (const e of s.rig.events) s.bus.emit(e); // the registry's events port is the rig's own list; the surface listens on the bus
  await tick();
  await tick();
  assert.match(html(s), /data-view="create" data-id="Ticket #1"/);
  assert.doesNotMatch(html(s), /Filled from chat/);
});

test('after a pick the panel draws no sentence of its own (the chosen value is the answer), the card never doubles a full stop, and a chat\'s fill shows no origin tag or bar', async () => {
  const s = await ready();
  await act(s, 'pick-priority', 'High');
  const h = flat(html(s));
  assert.doesNotMatch(h, /class="msg"/);
  assert.doesNotMatch(h, /\.\.\s|\.\s*\.\s/);
  await s.surface.handle({ act: 'po-draft-save', data: 'what', text: 'Keep it for 7 days!' });
  await s.surface.handle({ act: 'po-draft-flush' });
  await act(s, 'confirm');
  assert.match(flat(html(s)), /Keep it for 7 days! It goes to the backlog/);
  s.surface.start();
  s.bus.emit({ type: 'filled-from-chat', key: 'Ticket #1', text: 'Filled the Title', area: 'Title', at: 1 } as never);
  for (let i = 0; i < 5; i++) await tick();
  const h2 = flat(html(s));
  assert.match(h2, /data-view="create" data-id="Ticket #1"/);
  assert.doesNotMatch(h2, /Filled from chat|Chat is working here/);
});

test('M0b: Jira names a field it will not take -> "Create without <field>" leads, then Try again; the click writes once with the field named, and a refusal naming none offers only Try again', async () => {
  const s = await ready();
  s.rig.writerAnswer.next = { kind: 'refused', reason: 'The field Severity is not available for defects in the Checkout component.' };
  await act(s, 'create');
  const h = flat(html(s));
  assert.match(h, />Create without Severity</);
  assert.ok(h.indexOf('Create without Severity') < h.indexOf('>Try again<'), 'the fix leads');
  assert.equal(s.rig.writes.length, 1);
  await act(s, 'create-without', 'Severity');
  assert.equal(s.rig.writes.length, 2, 'one more write, with the click');
  const op = s.rig.writes[1]!.op as { kind: string; without?: string[] };
  assert.deepEqual(op.without, ['Severity']);
});

test('M0b: a refusal that names no field offers only Try again in Create', async () => {
  const s = await ready();
  s.rig.writerAnswer.next = { kind: 'refused', reason: 'Jira did not answer in time.' };
  await act(s, 'create');
  const h = flat(html(s));
  assert.doesNotMatch(h, /Create without/);
  assert.match(h, />Try again</);
});

test('The Definition of Ready is folded into What\'s left: a line a section stands for is its row (the detail under it), the others listed with their way to close it in the row itself; no second list on the page', async () => {
  const lines = [
    { id: 'intent', label: 'What and Why confirmed by you', state: 'ok' as const, detail: 'You confirmed them.' },
    { id: 'research', label: 'Research done on the current text', state: 'open' as const, detail: 'Research has not run. Run it, or skip it.' },
    { id: 'classification', label: 'Classification set', state: 'open' as const, detail: 'Pick the priority, epic, labels and components, or say none.' },
    { id: 'duplicates', label: 'No unresolved duplicate or already-built', state: 'open' as const, detail: 'SHOP-12 Guest basket. Decide.' },
  ];
  const s = make({ ports: { readiness: async () => ({ ready: false, research: 'run' as const, lines }) } });
  await s.surface.handle({ act: 'po-new' });
  html(s);
  await tick();
  const h = html(s);
  assert.doesNotMatch(h, /data-dor>|Ready to develop\?<\/span><\/p>/, 'no "Ready to develop?" card above the template');
  assert.match(h, /<div class="phase dor hrow" data-help="classification"><i class="dot tone-grey" aria-hidden="true"><\/i><div class="dor-b"><div class="hhead"><span class="pl" title="Pick the priority, epic, labels and components, or say none\.">Details<\/span><span class="pill tone-grey">To fill<\/span><\/div><span class="pd">Priority, epic and labels put it in the right place\.<\/span>/, 'the Classification line is the Details row (its detail the tooltip, why it matters under it)');
  assert.equal((h.match(/Classification set/g) ?? []).length, 0, 'and is not listed again');
  const nav = panelOf(h);
  assert.match(nav, /^<aside class="card wb-side cleft" aria-label="What's left"[^>]*><h2 class="ctitle">What's left<\/h2><p class="csum" role="status"><i class="dot tone-yellow" aria-hidden="true"><\/i><span>4 things left before you can create<\/span><\/p><div class="u-row cleft-acts"><button[^>]*data-data="fill"[^>]*>Fill the gaps<\/button><\/div>/, 'its title, one status line (2.5.5: only the required things count), then its own actions');
  assert.deepEqual([...nav.matchAll(/data-dor-line="([a-z-]+)"/g)].map((m) => m[1]), ['research', 'duplicates']);
  assert.match(nav, /data-dor-line="research" data-po-gap="check-research" tabindex="-1">[\s\S]*data-act="po-research" data-data="run"[\s\S]*data-data="skip"/, 'research: run it, or skip it, in its row');
  assert.doesNotMatch(nav, /data-po-field="skip-reason"/, 'Skip research is one click, no reason box');
  assert.match(nav, /data-dor-line="duplicates"[\s\S]*data-act="po-goto" data-po-goto="findings">Show the findings</);
  assert.equal([...h.matchAll(/data-act="po-research" data-data="run"/g)].length, 1, 'Run research once: on its check line while it is open, not in the header too');
});

test('Every end of a research leaves its busy state at once ("Researching…" forever after a cancel): cancelled, refused, running, stopped, failed; the row says what happened', async () => {
  const lines = [{ id: 'research', label: 'Research done on the current text', state: 'open' as const, detail: 'Research has not run. Run it, or skip it.' }];
  let run: PoResearchPatch | undefined;
  let start: { started: boolean; message: string } = { started: false, message: RESEARCH_CANCELLED };
  const s = make({ ports: { readiness: async () => ({ ready: false, research: 'run' as const, lines }), research: () => run } });
  (s.rig.ports as { research?: unknown }).research = { start: async () => start, answerNow: async () => '', stop: async () => '' };
  await s.surface.handle({ act: 'po-new' });
  html(s);
  await tick();
  const row = (): string => panelOf(html(s)).match(/data-dor-line="research"[\s\S]*?<\/div><\/div><\/div>/)?.[0] ?? '';
  const idle = /<button type="button" class="act toned tone-blue oa" data-act="po-research" data-data="(run|rerun)"[^>]*data-busy="Researching…"><svg[\s\S]*?<\/svg> ?Run research( again)?<\/button>/;
  await s.surface.handle({ act: 'po-research', data: 'run' });
  assert.match(row(), /<p class="msg" role="status" data-research-note>Research cancelled\. Run it again or skip it\.<\/p>/, 'cancelled: said in the row');
  assert.match(row(), idle, 'and the button is Run research again, not running');
  assert.doesNotMatch(html(s), /aria-busy="true"|<p class="msg" role="status">Research cancelled/, 'nothing spins; the line is not said twice on top');
  start = { started: false, message: 'The text of Ticket #1 could not be read, so nothing was researched.' };
  await s.surface.handle({ act: 'po-research', data: 'run' });
  assert.match(row(), /data-research-note>The text of Ticket #1 could not be read/, 'refused: the reason, in place');
  assert.match(row(), idle);
  start = { started: true, message: 'Researching.' };
  run = { research: { looking: '', where: '', places: [], running: true }, evidence: [] };
  await s.surface.handle({ act: 'po-research', data: 'run' });
  assert.match(row(), /aria-busy="true"><i class="spin" aria-hidden="true"><\/i> ?Researching…<\/button>/, 'running: busy, from the run itself');
  assert.doesNotMatch(row(), /data-research-note/, 'the old note is gone');
  for (const ended of ['Research stopped. The window was closed while this ran, so it stopped. Run it again to finish.', 'Research failed. Run it again or skip it.']) {
    run = { research: { looking: '', where: '', places: [], running: false, ended }, evidence: [] };
    assert.match(row(), new RegExp(`data-research-note>${ended.replace(/[.]/g, '\\.')}</p>`), 'a run that stopped or failed says so');
    assert.match(row(), idle, 'and Run research again is back');
  }
  const src = readFileSync(join(__dirname, '..', '..', 'cockpit', 'render.ts'), 'utf8');
  assertWired(src, ['replaceChildren', 'acted', '[data-busy-local]'], 'the page puts back a button it turned at the click when the act ends with no redraw');
  const panel = readFileSync(join(__dirname, '..', '..', 'cockpit', 'panel.ts'), 'utf8');
  assertWired(panel, ['postMessage', 'acted'], 'every PO act ends with "acted", done, refused or failed');
});

test('The page script: a header button does not open or close its section, a list\'s add box adds on Enter, and the boxes grow with their text', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'cockpit', 'render.ts'), 'utf8');
  assertWired(src, ['BUTTON', 'SUMMARY']);
  assertWired(src, ['Enter', 'data-po-enter']);
  assert.match(src, /const grow = \(el\) => \{ el\.style\.height = 'auto'; el\.style\.height = el\.scrollHeight \+ 'px'; \};/);
  assertWired(src, ['growAll', '#focus']);
  assert.match(PO_CSS, /\.vtext\[data-grow\] \{ resize: none; overflow: hidden; \}/);
  assert.match(PO_CSS, /\.focus\[data-view="create"\] \.lbl, \[data-po-template\] \.lbl[^{]* \{ text-transform: none;/, 'sentence-case labels on this page');
});

test('A section stays as the person left it ("the whole collapsible item closes"): adding or removing a criterion, adding an edge case, a pick in Details and the Details toggle never close it', async () => {
  const s = await opened();
  await s.surface.handle({ act: 'po-draft-save', data: 'what', text: 'Guests keep their basket for 7 days.' });
  await s.surface.handle({ act: 'po-draft-save', data: 'why', text: 'Orders are lost.' });
  await act(s, 'confirm');
  const isOpen = (id: string): boolean => new RegExp(`data-key="po-sec-${id}" open>`).test(html(s));
  await act(s, 'acc-add', undefined, 'Given a guest, then the basket stays.');
  assert.equal(s.rig.store.get('Ticket #1')!.accs.length, 1);
  assert.ok(isOpen('accs'), 'one criterion makes the section complete; it stays open under the person\'s hands');
  await act(s, 'acc-add', undefined, 'Given day 8, then it is empty.');
  await act(s, 'remove', 'accs:2');
  assert.ok(isOpen('accs'), 'and after a remove');
  await act(s, 'edge-add', undefined, 'A guest signs in.');
  await act(s, 'edge-mark', '1:settled');
  assert.equal(s.rig.store.get('Ticket #1')!.edgeCases[0]!.state, 'settled');
  assert.ok(isOpen('edgeCases'), 'its last mark completes it; it stays open');
  await act(s, 'pick-open', 'priority');
  await act(s, 'pick-priority', 'High');
  assert.ok(isOpen('classification'), 'a pick completes Details; it stays open');
  await act(s, 'sec', 'classification:0');
  assert.ok(!isOpen('classification'), 'the person closed Details: closed');
  html(s);
  assert.ok(!isOpen('classification'), 'and a redraw keeps it closed');
  await act(s, 'sec', 'classification:1');
  assert.ok(isOpen('classification'), 'opened again by the person: open');
  assert.ok(isOpen('accs') && isOpen('edgeCases'), 'the others are as the person left them');
  // another draft keeps its own
  await s.surface.handle({ act: 'po-new' });
  assert.match(html(s), /data-view="create" data-id="Ticket #2"/);
  assert.deepEqual([...html(s).matchAll(/data-key="po-sec-(\w+)" open>/g)].map((m) => m[1]), ['title', 'what', 'why', 'accs', 'edgeCases', 'classification'], 'a new draft starts from its own completeness');
});

test('The page script keeps the person\'s place: a header click and a jump are sent as the section\'s open state, the button with the cursor gets it back after a redraw, and an add box is emptied but keeps the cursor', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'cockpit', 'render.ts'), 'utf8');
  assertWired(src, ['secKey', 'act', 'po-draft', 'sec']);
  assert.match(src, /if \(!sm \|\| !secKey\(sm\.parentElement\) \|\| \(e\.target\.closest\('button'\) && e\.target\.closest\('button'\) !== sm\)\) return;\s*setTimeout\(\(\) => secSay\(sm\.parentElement\), 0\);/);
  assert.match(src, /const d = el\.closest\('details'\); if \(d && !d\.open\) d\.open = true;\s*if \(d\) secSay\(d\);/, 'a jump opens the section and says so');
  assert.match(src, /const to = same \|\| \(head && head\.querySelector\('summary'\)\);\s*if \(to\) to\.focus\(\{ preventScroll: true \}\);/);
  assert.match(src, /if \(src && src\.hasAttribute\('data-po-enter'\) && src\.value\.trim\(\)\) \{ src\.value = ''; src\.removeAttribute\('data-dirty'\); grow\(src\); src\.focus\(\); \}/);
  assert.match(src, /!\(ae && ae\.closest && ae\.closest\('\[data-po-template\]'\)\)\) poGoto/, 'the next-gap move never pulls the cursor out of a section the person is in');
  assert.match(src, /e\.target\.matches\('\.row, \.nr, \.ti, \.stage\.rw'\)/, 'a step and a What\'s left row take Enter and Space');
  assert.match(PO_CSS, /\.cleft \{ gap: 10px; overflow-y: auto; \}/);
});

// ---- 2.5.4 ----

/** Holds the registry's model-call actions until `release()`, so the page can be read while they run. */
function hold(s: ReturnType<typeof make>) {
  const real = s.rig.create.invoke.bind(s.rig.create);
  const gate: { open?: () => void; calls: string[] } = { calls: [] };
  s.rig.create.invoke = (async (id: string, params: never, call: never) => {
    gate.calls.push(id);
    if (id === 'proposeSection' || id === 'createDraft') await new Promise<void>((r) => (gate.open = r));
    return real(id, params, call);
  }) as typeof s.rig.create.invoke;
  return { gate, release: () => gate.open?.() };
}

async function confirmed() {
  const s = await opened();
  await s.surface.handle({ act: 'po-draft-save', data: 'what', text: 'Guests keep their basket for 7 days.' });
  await s.surface.handle({ act: 'po-draft-save', data: 'why', text: 'Orders are lost.' });
  await act(s, 'confirm');
  return s;
}

test('Suggest shows it runs: its button spins and is off, the section shows a progress line, its step runs in the steps bar, every other model button waits; a double click starts ONE call', async () => {
  const s = await confirmed();
  const { gate, release } = hold(s);
  s.rig.model.answer = () => '{"accs": ["Given a guest, then the basket stays."]}';
  const run = act(s, 'propose', 'accs');
  await tick();
  const h = flat(html(s));
  assert.match(h, /<button type="button" class="act ghost" data-act="po-draft" data-data="propose" data-id="accs" disabled aria-disabled="true" title="It is running now\." aria-label="Suggest Acceptance criteria" aria-busy="true"><i class="spin" aria-hidden="true"><\/i> Suggesting…<\/button>/);
  assert.match(h, /data-key="po-sec-accs" open>[\s\S]*?<div class="cbody"><div class="pline" aria-hidden="true"><\/div><p class="busy" role="status" aria-live="polite"><i class="spin" aria-hidden="true"><\/i>The agent is writing Acceptance criteria; it comes back here…<\/p>/);
  assert.match(h, /<li class="stage\s+running rw"[^>]*><i aria-hidden="true"><\/i><span>Acceptance criteria<\/span>/, 'the page\'s steps bar shows it');
  assert.match(h, /data-data="propose" data-id="title" disabled aria-disabled="true" title="Wait for the agent: it is writing Acceptance criteria\."/, 'another Suggest waits');
  assert.match(h, /data-data="fill" disabled aria-disabled="true" title="Wait: another action is running\."/);
  await act(s, 'propose', 'accs');
  await act(s, 'fill');
  assert.deepEqual(gate.calls.filter((c) => c === 'proposeSection'), ['proposeSection'], 'a second click while it runs starts nothing');
  release();
  await run;
  const after = flat(html(s));
  assert.doesNotMatch(after, /aria-busy="true"|class="pline"|stage[^"]* running/);
  assert.match(after, /<p class="msg" role="status">Suggested\. Keep it, change it or remove it\.<\/p>/, 'a short note in place when it is done');
  assert.equal(s.rig.asked.length, 1, 'ONE model call');
});

test('A failed Suggest says why in place, with Try again (no line on top); Fill the gaps says what it is writing (2.5.5: all four at once) and how it ended', async () => {
  const s = await confirmed();
  s.rig.model.answer = () => new Error('The model did not answer in time.');
  await act(s, 'propose', 'title');
  let h = flat(html(s));
  assert.match(h, /data-key="po-sec-title" open>[\s\S]*?<p class="caution tone-red" role="status">[^<]*did not answer in time[^<]*<\/p><button[^>]*data-data="propose" data-id="title"[^>]*>Try again<\/button>/);
  assert.doesNotMatch(h, /class="msg" role="status">[^<]*did not answer/, 'not twice');
  s.rig.model.answer = (p) =>
    /TITLE/.test(p) ? '{"title": "Keep a guest basket for 7 days"}' : /edge cases/.test(p) ? '{"edgeCases": [{"text": "A guest signs in.", "leaning": "settled"}]}' : /acceptance criteria/.test(p) ? '{"accs": ["Given a guest, then the basket stays."]}' : '{"priority": "High", "reason": "Orders are lost."}';
  let release = (): void => undefined;
  s.rig.asked.length = 0;
  s.rig.model.wait = new Promise<void>((r) => (release = r));
  const run = act(s, 'fill');
  for (let i = 0; i < 6; i++) await tick();
  h = flat(html(s));
  // The four are written at the same time
  assert.match(panelOf(h), /data-data="fill" disabled aria-disabled="true" title="It is running now\."[^>]*aria-busy="true"><i class="spin" aria-hidden="true"><\/i> Writing 4 at once…<\/button>/);
  assert.match(panelOf(h), /Writing Title, Edge cases, Acceptance criteria and Details at the same time…/);
  for (const sec of ['title', 'edgeCases', 'accs', 'classification']) assert.match(h, new RegExp(`data-key="po-sec-${sec}" open>[\\s\\S]*?class="pline"`), `${sec} shows it is being written`);
  assert.equal(s.rig.asked.length, 4, 'the four were asked at the same time, before any answer');
  release();
  delete s.rig.model.wait;
  await run;
  assert.match(panelOf(flat(html(s))), /<p class="msg" role="status">Filled 4 of 4: check each, then keep it or change it\.<\/p>/);
});

test('A run that throws on the way (Suggest, Fill the gaps, Create ticket) leaves nothing spinning: the busy state is the run itself, cleared however it ends', async () => {
  const s = await confirmed();
  const real = s.rig.create.invoke.bind(s.rig.create);
  s.rig.create.invoke = (async (id: string, params: never, call: never) => {
    if (id === 'proposeSection' || id === 'createDraft') throw new Error('The window reloaded.');
    return real(id, params, call);
  }) as typeof s.rig.create.invoke;
  for (const [op, id] of [['propose', 'accs'], ['fill', undefined], ['create', undefined]] as const) {
    await act(s, op, id).catch(() => undefined);
    const h = flat(html(s));
    assert.doesNotMatch(h, /aria-busy="true"|class="pline"|<li class="stage[^"]* running/, `${op}: nothing runs after it ended`);
  }
  assert.match(flat(html(s)), /data-data="propose" data-id="accs"[^>]*data-busy="Suggesting…">Suggest<\/button>/, 'Suggest is back');
  s.rig.create.invoke = real;
});

test('Create ticket (2.5.5: in What\'s left) says "Creating…" and spins while Jira answers, the Create step runs; the page script turns a running button at the click', async () => {
  const s = await ready();
  const { release } = hold(s);
  const run = act(s, 'create');
  await tick();
  const h = flat(html(s));
  assert.match(h, /<div class="u-row cleft-acts cleft-lead"><button type="button" class="act primary" data-act="po-draft" data-data="create" disabled aria-disabled="true" title="It is running now\." data-po-gap="create" aria-busy="true"><i class="spin" aria-hidden="true"><\/i> Creating…<\/button>/);
  assert.match(h, /<li class="stage[^"]* running[^"]*"[^>]*><i aria-hidden="true"><\/i><span>Create<\/span>/);
  release();
  await run;
  assert.equal(s.rig.writes.length, 1);
  const src = readFileSync(join(__dirname, '..', '..', 'cockpit', 'render.ts'), 'utf8');
  assert.match(src, /const busyLab = t\.getAttribute\('data-busy'\);\s*if \(busyLab\) \{[\s\S]*?t\.disabled = true; t\.setAttribute\('aria-busy', 'true'\);/, 'off and spinning at the click, before the host answers');
  // The spinner is the shared one on every page (ui/busy.ts)
  assert.match(BUSY_CSS, /\.spin \{[^}]*border-radius: 50%;/);
  assert.match(BUSY_CSS, /@media \(prefers-reduced-motion: no-preference\) \{ \.spin \{ animation: jobs-spin/, 'still with reduced motion');
});

test('A Defect on the single page: the same section cards (Title, What, Steps as rows, Expected, Actual, Where, Environment, Severity picker, Edge cases, Details), saved as the person types; What\'s left lists its gaps; switching the type loses nothing', async () => {
  const s = await opened();
  await act(s, 'set-type', 'Defect');
  assert.equal(s.rig.store.get('Ticket #1')!.issueType, 'Defect');
  let h = flat(html(s));
  assert.match(h, /aria-label="Type"><button type="button" aria-pressed="false" data-act="po-draft" data-data="set-type" data-id="Story">Story<\/button><button type="button" class="on" aria-pressed="true"[^>]*data-id="Defect">Defect</);
  assert.deepEqual([...h.matchAll(/<details class="tgroup" data-key="po-sec-(\w+)"/g)].map((m) => m[1]), ['title', 'what', 'steps', 'expected', 'actual', 'where', 'environment', 'severity', 'edgeCases', 'classification']);
  assert.match(h, /<li class="stage[^"]*"[^>]*><i[^>]*><\/i><span>Steps to reproduce<\/span>/, 'the steps bar follows its sections');
  assert.deepEqual([...panelOf(h).matchAll(/data-help="(\w+)"/g)].map((m) => m[1]), ['title', 'what', 'steps', 'expected', 'actual', 'where', 'edgeCases', 'classification'], 'What\'s left: its own gaps (Environment and Severity are optional)');
  assert.match(panelOf(h), /data-help="steps"[\s\S]*?data-act="po-goto" data-po-goto="steps">Write it</, 'a reporter\'s field: no Suggest, its row takes the person there');
  await act(s, 'step-add', undefined, 'Place an order');
  await act(s, 'step-add', undefined, 'Open the email');
  await act(s, 'step-remove', '1');
  await s.surface.handle({ act: 'po-draft-save', data: 'df-expected', text: 'A VAT line.' });
  await act(s, 'pick-severity', 'Major');
  const d = s.rig.store.get('Ticket #1')!;
  assert.deepEqual([d.defect?.steps, d.defect?.expected, d.defect?.severity], ['Open the email', 'A VAT line.', 'Major']);
  h = flat(html(s));
  assert.match(h, /data-key="po-sec-steps" open>/, 'worked in: it stays open');
  assert.match(h, /data-data="pick-open" data-id="severity"[^>]*><span>Major<\/span>/);
  // the description layout to Jira is the Defect template's, as before
  const { descriptionOf } = await import('./model.js');
  assert.match(descriptionOf(s.rig.store.get('Ticket #1')!), /## Steps to reproduce\nOpen the email\n\n## Expected\nA VAT line\.\n\n## Severity\nMajor/);
  await s.surface.handle({ act: 'po-draft-save', data: 'title', text: 'Order email misses VAT' });
  await act(s, 'set-type', 'Story');
  const back = s.rig.store.get('Ticket #1')!;
  assert.deepEqual([back.issueType, back.title, back.defect?.expected], ['Story', 'Order email misses VAT', 'A VAT line.'], 'the title stays (it is the Summary), the Defect fields are kept in the draft');
  const src = readFileSync(join(__dirname, '..', '..', 'cockpit', 'render.ts'), 'utf8');
  assertWired(src, ['indexOf', 'df-steps-new'], 'the page saves a Defect field as it is typed');
});

test('Every collapsible has Dev\'s chevron icon (16px, turned by CSS) before its name: sections, batch rows, Dev\'s groups', async () => {
  const { SUMMARY_CHEV } = await import('../../cockpit/focus.js');
  assert.match(SUMMARY_CHEV, /^<i class="chev" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 16 16"[^>]*><path d="M4 6l4 4 4-4"><\/path><\/svg><\/i>$/);
  const s = await opened();
  assert.equal([...html(s).matchAll(/<details class="tgroup" data-key="po-sec-\w+"[^>]*><summary><i class="chev"/g)].length, 6);
  const css = readFileSync(join(__dirname, '..', '..', 'cockpit', 'render.ts'), 'utf8');
  assert.match(css, /summary > \.chev \{[^}]*width: 16px; height: 16px;[^}]*color: var\(--dim\); transform: rotate\(-90deg\)/);
  assert.match(css, /details\[open\] > summary > \.chev \{ transform: none; \}/);
  assert.doesNotMatch(css, /summary::before \{ content: '\\\\25B8'/, 'no tiny text triangle');
});

test('Edit on a ticket opened from a board (pinned, not a tracker row) opens its pre-filled draft; again, the same draft', async () => {
  const s = make({
    ports: {
      detail: async (item) => ({ key: item.key, project: 'SHOP', title: 'Keep the basket', labels: [], components: [], stage: 2, what: '{*}Guests{*} keep {{basket}} for 7 days.', why: 'They leave otherwise.', rawDescription: 'h2. What\n{*}Guests{*} keep {{basket}} for 7 days.', edge: [], accs: ['Given a guest, the basket stays.'], activity: [], decisions: [], evidence: [] }),
    },
  });
  const sf = s.surface as unknown as { pinned: unknown; select(id: string): void };
  sf.pinned = { id: 'watching:SHOP-61', group: 'watching', kind: 'watching', key: 'SHOP-61', project: 'SHOP', title: 'Keep the basket', pill: 'Medium', tone: 'green', detail: 'On the Board', priority: 2, since: 1, updatedAt: 1 };
  sf.select('watching:SHOP-61');
  await s.surface.handle({ act: 'po-edit', id: 'watching:SHOP-61' });
  const d = s.rig.service.editing('SHOP-61')!;
  assert.ok(d, 'a draft edits SHOP-61');
  assert.equal(s.rig.store.get(d.id)!.what, '**Guests** keep `basket` for 7 days.', 'the ticket\'s words, as Markdown');
  assert.match(html(s), new RegExp(`>Update SHOP-61<|${d.id}`), 'the draft is the focus now');
  await s.surface.handle({ act: 'po-edit', id: 'watching:SHOP-61' });
  assert.equal(s.rig.service.editing('SHOP-61')!.id, d.id, 'one draft per ticket');
});
