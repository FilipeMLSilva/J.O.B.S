// On the Settings page: the two ignore lists (one pattern per line, a live preview count against what the viewers last loaded,
// the Dependabot and Renovate suggestions that are NOT applied), and the two follow-up settings from stage F (the GitHub host and how a
// handoff chat opens) shown in plain words in a group of their own.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { agentsHarness } from '../ui/harness.js';
import { handleSettingsMessage } from './settingsCore.js';
import { buildSettingsHtml, previewText, renderRow, type SettingsExtras } from './settingsHtml.js';
import { buildDefs, groupFor, parseInput, type SettingState, type SettingsStore } from './settingsModel.js';

const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
const defs = buildDefs(pkg.contributes.configuration);
const def = (key: string) => defs.find((d) => d.key === key)!;

class FakeStore implements SettingsStore {
  user = new Map<string, unknown>();
  read(key: string): SettingState {
    return { value: this.user.has(key) ? this.user.get(key) : def(key)?.schema.default, userSet: this.user.has(key), overridden: false };
  }
  async write(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.user.delete(key);
    else this.user.set(key, value);
  }
}

test('the ignore lists are declared: string arrays, EMPTY by default, with the example in their words', () => {
  for (const key of ['jobs.prs.ignore', 'jobs.tickets.ignore']) {
    const s = def(key).schema;
    assert.equal(s.type, 'array');
    assert.deepEqual(s.default, []);
    assert.equal(def(key).editor, 'lines');
    assert.equal(def(key).group, 'cockpit'); // the ignore lists live in the Cockpit section
  }
  assert.match(def('jobs.prs.ignore').description, /author:dependabot\[bot\]/);
  assert.match(def('jobs.prs.ignore').description, /never hidden/);
  assert.match(def('jobs.tickets.ignore').description, /project:OPS \|\| type:Epic/);
});

test('one pattern per line becomes the array; blank lines go; an invalid filter is refused with its line number', () => {
  const d = def('jobs.prs.ignore');
  assert.deepEqual(parseInput(d, 'author:dependabot[bot]\n\n  branch:renovate/*  \r\n'), { ok: true, value: ['author:dependabot[bot]', 'branch:renovate/*'] });
  assert.deepEqual(parseInput(d, ''), { ok: true, value: [] });
  const bad = parseInput(d, 'author:x\n/(/');
  assert.equal(bad.ok, false);
  assert.match(!bad.ok ? bad.error : '', /^Line 2 is not a valid filter: Invalid regex/);
  assert.equal(parseInput(d, 5 as never).ok, false);
});

test('saving writes the array, and the reset puts the empty default back', async () => {
  const store = new FakeStore();
  const a = await handleSettingsMessage(defs, store, { type: 'edit', op: 'set', key: 'jobs.prs.ignore', raw: 'author:dependabot[bot]\nlabel:dependencies' });
  assert.equal(a?.type, 'row');
  assert.deepEqual(store.user.get('jobs.prs.ignore'), ['author:dependabot[bot]', 'label:dependencies']);
  await handleSettingsMessage(defs, store, { type: 'edit', op: 'reset', key: 'jobs.prs.ignore' });
  assert.equal(store.user.has('jobs.prs.ignore'), false);
  const rejected = await handleSettingsMessage(defs, store, { type: 'edit', op: 'set', key: 'jobs.tickets.ignore', raw: 'project:(' });
  assert.equal(store.user.has('jobs.tickets.ignore'), false, 'nothing is saved for a bad line');
  assert.match(rejected?.type === 'row' ? rejected.html : '', /Line 1 is not a valid filter/);
  assert.match(rejected?.type === 'row' ? rejected.html : '', /project:\(/, 'what was typed stays in the box');
});

const extras: SettingsExtras = {
  ignorePreview: (list, patterns) => (list === 'prs' ? { count: patterns.length * 2, total: 41, errors: [] } : undefined),
};

test('the row shows the preview count and the Dependabot and Renovate suggestions, which only add to the box', () => {
  const html = renderRow(def('jobs.prs.ignore'), { value: ['author:dependabot[bot]'], userSet: true, overridden: false }, undefined, extras);
  assert.match(html, /data-preview role="status">Would hide 2 of 41 pull requests now\./);
  assert.match(html, /data-add="author:dependabot\[bot\] \|\| branch:dependabot\/\*"[^>]*>Add Dependabot</);
  assert.match(html, /data-add="author:renovate\[bot\] \|\| branch:renovate\/\*"[^>]*>Add Renovate</);
  assert.match(html, /nothing changes until you leave the box/); // a field saves when you leave it (no Save button), as in the design
  assert.match(html, /<textarea class="pg-inp ed mono"[^>]*placeholder="One pattern per line">author:dependabot\[bot\]<\/textarea>/);
  const tickets = renderRow(def('jobs.tickets.ignore'), { value: [], userSet: false, overridden: false }, undefined, extras);
  assert.doesNotMatch(tickets, /data-add=/, 'the suggestions are for pull requests');
  assert.match(tickets, /Open the Tickets page once/);
});

test('suggestions are never applied by being offered: the stored value and the default stay empty', async () => {
  const store = new FakeStore();
  buildSettingsHtml(defs, store, undefined, {}, extras);
  assert.deepEqual(store.read('jobs.prs.ignore').value, []);
  assert.equal(store.read('jobs.prs.ignore').userSet, false);
});

test('the live preview message answers with the count for what is typed, saves nothing, and ignores other keys', async () => {
  const store = new FakeStore();
  const a = await handleSettingsMessage(defs, store, { type: 'ignorePreview', key: 'jobs.prs.ignore', raw: 'a\nb\nc' }, extras);
  assert.deepEqual(a, { type: 'preview', key: 'jobs.prs.ignore', text: 'Would hide 6 of 41 pull requests now.' });
  assert.equal(store.user.size, 0);
  assert.equal(await handleSettingsMessage(defs, store, { type: 'ignorePreview', key: 'jobs.budget.enforce', raw: 'x' }, extras), undefined);
  assert.equal(await handleSettingsMessage(defs, store, { type: 'ignorePreview', key: 'jobs.prs.ignore', raw: 5 }, extras), undefined);
});

test('previewText: nothing loaded, hides nothing, would hide N, and bad patterns named', () => {
  assert.match(previewText('prs', undefined), /^Open the Pull requests page once/);
  assert.equal(previewText('tickets', { count: 0, total: 12, errors: [] }), 'Hides nothing right now (12 tickets loaded).');
  assert.equal(previewText('prs', { count: 3, total: 9, errors: [] }), 'Would hide 3 of 9 pull requests now.');
  assert.match(previewText('prs', { count: 0, total: 9, errors: [{ pattern: '/(/', error: 'Invalid regex' }] }), /Not valid, so ignored: "\/\(\/" \(Invalid regex\)/);
});

test('the page script has the add-suggestion and live-preview handlers, and the preview answer handler', () => {
  const html = buildSettingsHtml(defs, new FakeStore(), undefined, {}, extras);
  assert.match(html, /data-add/);
  assert.match(html, /type: 'ignorePreview'/);
  assert.match(html, /msg\.type === 'preview'/);
});

// ---- follow-up (a): the two settings from stage F -----------------------------------------------------------------------------------

test('jobs.github.host and jobs.handoff.chatMode are on the page, each in a sensible group, in plain words', () => {
  const html = buildSettingsHtml(defs, new FakeStore());
  assert.ok(html.includes('data-key="jobs.github.host"'));
  assert.ok(!html.includes('data-key="jobs.handoff.chatMode"'), 'moved to the Agents screen (Chats & code)');
  assert.ok(agentsHarness().includes('data-key="jobs.handoff.chatMode"'));
  assert.equal(groupFor('jobs.github.host'), 'connections');
  // The seven sections of the Settings design replace the thirteen groups.
  assert.equal(groupFor('jobs.handoff.chatMode'), 'pipeline');
  assert.equal(groupFor('jobs.prs.ignore'), 'cockpit');
  assert.ok(!html.includes('<h2 class="pg-t">Pipeline &amp; autonomy</h2>') && !html.includes('<h2 class="pg-t">Advanced / Expose</h2>'), 'those sections left the Settings page');
  assert.ok(html.includes('<h2 class="pg-t">Cockpit</h2>'));
  const host = def('jobs.github.host');
  assert.equal(host.title, 'Your GitHub Enterprise address');
  assert.match(host.description, /Your company's GitHub address, like ghe\.example\.com/);
  assert.match(host.description, /GH_HOST/);
  assert.match(host.description, /Sign in to GitHub/);
  const mode = def('jobs.handoff.chatMode');
  assert.equal(mode.editor, 'enum');
  assert.match(mode.description, /Open in chat/);
  assert.match(mode.description, /recommended/);
  assert.match(mode.description, /follow-up messages stay in that chat/);
  for (const d of [host, mode]) {
    assert.doesNotMatch(d.description, /[`*]/, 'no markdown left in what a person reads');
    assert.ok(d.description.length > 120, 'explained, not just named');
  }
});

test('the GitHub host setting takes a host name or nothing, and is empty by default', () => {
  assert.equal(parseInput(def('jobs.github.host'), 'ghe.example.com').ok, true);
  assert.equal(parseInput(def('jobs.github.host'), '').ok, true);
  assert.equal(def('jobs.github.host').schema.default, '');
});
