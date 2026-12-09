// C12: the settings page lists every jobs.* setting, edits round-trip through a
// fake configuration, and a rejected edit changes nothing.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { handleSettingsMessage } from './settingsCore.js';
import { buildAgentsHtml, type AgentsInput } from './agentsScreen.js';
import { buildSettingsHtml, renderGroups } from './settingsHtml.js';
import { agentsScreenGroup, buildDefs, GROUPS, groupFor, mechanismAdvancedDefs, MECHANISM_ADVANCED_KEYS, parseInput, readSchemas, screenOf, type SettingState, type SettingsStore } from './settingsModel.js';
import { HIDE_SWITCHES } from '../inbox/board.js';

const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
const defs = buildDefs(pkg.contributes.configuration);

/** A configuration with user values over package defaults, standing in for workspace.getConfiguration. */
class FakeStore implements SettingsStore {
  user = new Map<string, unknown>();
  writes: [string, unknown][] = [];
  constructor(private readonly overridden: string[] = []) {}
  read(key: string): SettingState {
    const def = defs.find((d) => d.key === key);
    return { value: this.user.has(key) ? this.user.get(key) : def?.schema.default, userSet: this.user.has(key), overridden: this.overridden.includes(key) };
  }
  async write(key: string, value: unknown): Promise<void> {
    this.writes.push([key, value]);
    if (value === undefined) this.user.delete(key);
    else this.user.set(key, value);
  }
}

test('C12: every jobs.* key in package.json is on the rendered page', () => {
  const keys = Object.keys(readSchemas(pkg.contributes.configuration));
  assert.ok(keys.length >= 8, 'package.json declares settings');
  const html = buildSettingsHtml(defs, new FakeStore());
  // M2/M3: the keys of the Agents screen and of Mechanism > Advanced are drawn there (the invariant over the three pages is in settingsNotify.test.ts).
  for (const key of keys.filter((k) => screenOf(k) === 'settings')) assert.ok(html.includes(`data-key="${key}"`), `${key} is missing from the settings page`);
  for (const key of keys.filter((k) => agentsScreenGroup(k) !== undefined)) assert.ok(!html.includes(`data-key="${key}"`), `${key} moved to the Agents screen`);
  for (const key of keys.filter((k) => screenOf(k) === 'mechanism')) assert.ok(!html.includes(`data-key="${key}"`), `${key} moved to Mechanism > Advanced`);
  for (const key of keys) assert.ok(html.split(`data-key="${key}"`).length - 1 <= 1, key);
});

// M3, ON PURPOSE (the boards): the Settings page is eight sections plus Cockpit, in the board's order; Models, Pipeline and Advanced are not on it.
test('C12: the Settings page has the eight sections and Cockpit, in board order, and not Models, Pipeline or Advanced', () => {
  assert.deepEqual(GROUPS.map((g) => g.title), ['Connections', 'Jira board', 'Confluence', 'PO mode', 'Checks per repo', 'Budget', 'AWS', 'Notifications', 'Cockpit']);
  const html = buildSettingsHtml(defs, new FakeStore());
  assert.deepEqual([...html.matchAll(/<h2 class="pg-t">([^<]+)<\/h2>/g)].map((m) => m[1]).slice(0, 9), ['Connections', 'Jira board', 'Confluence', 'PO mode', 'Checks per repo', 'Budget', 'AWS', 'Notifications', 'Cockpit']);
  for (const gone of ['models', 'pipeline', 'advanced']) assert.ok(!html.includes(`id="g-${gone}"`), `${gone} left the Settings page`);
  const cockpit = /<section[^>]*id="g-cockpit"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
  assert.match(cockpit, /What the cockpit hides, where it opens, and whether it opens by itself\./);
  const rows = [...cockpit.matchAll(/data-key="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...rows].sort(), ['jobs.cockpit.openIn', 'jobs.cockpit.openOnStartup', 'jobs.prs.ignore', 'jobs.tickets.ignore']);
});

// A setting added later still appears on exactly one screen with no other change: an unknown prefix lands in Mechanism > Advanced, after the board keys.
test('C12: a setting added later appears with no other change, in Mechanism > Advanced when its prefix is unknown', () => {
  const extra = { properties: { ...readSchemas(pkg.contributes.configuration), 'jobs.future.thing': { type: 'boolean', default: true, description: 'A later setting.' } } };
  const all = buildDefs(extra);
  assert.ok(!buildSettingsHtml(all, new FakeStore()).includes('data-key="jobs.future.thing"'), 'not on the Settings page');
  const adv = mechanismAdvancedDefs(all);
  assert.equal(adv.at(-1)?.key, 'jobs.future.thing', 'after the board keys and the other keys, in package order');
  const html = renderGroups(adv, new FakeStore(), undefined, '', [{ id: 'advanced', title: 'Advanced', blurb: 'x' }]);
  assert.match(html, /<section[^>]*id="g-advanced"[\s\S]*data-key="jobs\.future\.thing"/);
});

test('M3: Mechanism > Advanced holds the 11 board keys in board order with the four role models before summaryMaxChars, then every other key no screen takes', () => {
  const adv = mechanismAdvancedDefs(defs).map((d) => d.key);
  assert.deepEqual(adv.slice(0, MECHANISM_ADVANCED_KEYS.length), [...MECHANISM_ADVANCED_KEYS]);
  const i = adv.indexOf('jobs.models.summaryMaxChars');
  assert.deepEqual(adv.slice(i - 4, i), ['jobs.models.summarize', 'jobs.models.light', 'jobs.models.development', 'jobs.models.plan']);
  assert.equal(screenOf('jobs.models.plan'), 'mechanism', 'jobs.models.plan is now on Mechanism');
  assert.ok(!buildSettingsHtml(defs, new FakeStore()).includes('data-key="jobs.models.plan"'));
  assert.equal(new Set(adv).size, adv.length, 'no key twice');
});

// ON PURPOSE (the Settings design): a row shows "default x" and a "Reset" only once the person changed it (and the warm switches always show their
// default); the description stays whole (a line, and "More" for the rest) and the notification kinds are chips that carry it in their tooltip.
test('C12: every setting carries a description, and a changed one shows its default and a Reset', () => {
  for (const d of defs) assert.ok(d.description.length > 10, `${d.key} needs a description`);
  const store = new FakeStore();
  const plain = buildSettingsHtml(defs, store);
  assert.equal(plain.split('data-reset title').length - 1, 0, 'nothing changed: no Reset anywhere');
  store.user.set('jobs.context.maxTokens', 90);
  const html = buildSettingsHtml(defs, store);
  assert.equal(html.split('data-reset title').length - 1, 1);
  assert.match(html, /data-key="jobs.context.maxTokens"[\s\S]*?default <span class="mono">100000<\/span>/);
  assert.match(html, /<span class="pg-pill pg-tb">Changed<\/span>/);
});

test('C12: groups are assigned by key, with Advanced (Mechanism) as the fallback (2.5.1 M3: eight sections plus Cockpit)', () => {
  const cases: [string, string][] = [
    ['jobs.budget.maxModelRequestsPerRun', 'budget'],
    ['jobs.context.maxChars', 'budget'],
    ['jobs.budget.rates', 'advanced'],
    ['jobs.localDecisions.enabled', 'pipeline'],
    ['jobs.routing.repos', 'pipeline'],
    ['jobs.repo', 'connections'],
    ['jobs.agentMaxWaitMinutes', 'pipeline'],
    ['jobs.agentPollIntervalSeconds', 'pipeline'],
    ['jobs.autonomous.skip.openOnClick', 'pipeline'],
    ['jobs.chat.switchTarget', 'pipeline'],
    ['jobs.chat.model', 'models'],
    ['jobs.models.plan', 'models'],
    ['jobs.checks.repos', 'checks'],
    ['jobs.notify.types.merged', 'notifications'],
    ['jobs.inbox.sound', 'notifications'],
    ['jobs.github.token', 'connections'],
    ['jobs.atlassian.site', 'connections'],
    // ON PURPOSE: the board, Board only and the Hide switches are their own "Jira board" section (the board id was in Connections).
    ['jobs.jira.boardId', 'board'],
    ['jobs.jira.boardOnly', 'board'],
    ['jobs.jira.hide.epics', 'board'],
    ['jobs.jira.hide.otherTypes', 'board'],
    ['jobs.confluence.url', 'confluence'],
    ['jobs.confluence.allowWrite', 'confluence'],
    ['jobs.jira.projectKey', 'connections'],
    ['jobs.jira.transitions', 'advanced'],
    ['jobs.jira.autoTransitions', 'pipeline'],
    ['jobs.expose.path', 'advanced'],
    ['jobs.automations.standup', 'advanced'],
    ['jobs.record.pauseOnIdle', 'advanced'],
    ['jobs.somethingNew', 'advanced'],
    // M3: the Cockpit section (a KEY_RULES entry).
    ['jobs.prs.ignore', 'cockpit'],
    ['jobs.tickets.ignore', 'cockpit'],
    ['jobs.cockpit.openOnStartup', 'cockpit'],
    ['jobs.cockpit.openIn', 'cockpit'],
  ];
  for (const [key, group] of cases) assert.equal(groupFor(key), group, key);
});

test('The Jira board section holds the board id, Board only and a Hide switch per issue type, with the package.json defaults the board uses', () => {
  const html = buildSettingsHtml(defs, new FakeStore());
  const section = /<section[^>]*id="g-board"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
  assert.match(section, /<h2 class="pg-t">Jira board<\/h2>/);
  for (const key of ['jobs.jira.boardId', 'jobs.jira.boardOnly', 'jobs.jira.hide.epics', 'jobs.jira.hide.sagas', 'jobs.jira.hide.initiatives', 'jobs.jira.hide.tests', 'jobs.jira.hide.subtasks', 'jobs.jira.hide.otherTypes']) {
    assert.ok(section.includes(`data-key="${key}"`), key);
  }
  const schemas = readSchemas(pkg.contributes.configuration);
  for (const [name, sw] of Object.entries(HIDE_SWITCHES)) assert.equal(schemas[`jobs.jira.hide.${name}`]?.default, sw.default, name);
  assert.equal(schemas['jobs.jira.boardOnly']?.default, true);
});

test('The Confluence section holds the address, the sign-in type, the spaces and the write switch; the package.json defaults equal the code (read-only by default)', async () => {
  const html = buildSettingsHtml(defs, new FakeStore());
  const section = /<section[^>]*id="g-confluence"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
  assert.match(section, /<h2 class="pg-t">Confluence<\/h2>/);
  for (const key of ['jobs.confluence.url', 'jobs.confluence.email', 'jobs.confluence.spaces', 'jobs.confluence.allowWrite']) assert.ok(section.includes(`data-key="${key}"`), key);
  const schemas = readSchemas(pkg.contributes.configuration);
  assert.equal(schemas['jobs.confluence.allowWrite']?.default, false);
  assert.equal(schemas['jobs.confluence.url']?.default, '');
  assert.equal(schemas['jobs.confluence.email']?.default, '');
  assert.deepEqual(schemas['jobs.confluence.spaces']?.default, []);
  // the code's own default: a client built with no write answer refuses to write (the headless config's default is pinned in confluence_cli.test.ts)
  const { createConfluenceClient } = await import('../confluence/factory.js');
  const client = createConfluenceClient({ url: () => 'https://confluence.example.test', secrets: { get: async () => undefined } });
  await assert.rejects(() => client.comment('1', 'hello', { runId: 'run-1' }), (err: Error) => err.name === 'ConfluenceWriteRefused' || /allow|write|read-only/i.test(err.message));
});

test('C12: editors match the setting type, with min/max on numbers', () => {
  const by = (k: string) => defs.find((d) => d.key === k)!;
  assert.equal(by('jobs.localDecisions.enabled').editor, 'boolean');
  assert.equal(by('jobs.routing.repos').editor, 'json');
  assert.equal(by('jobs.repo').editor, 'string');
  assert.equal(by('jobs.agentPollIntervalSeconds').editor, 'number');
  const html = buildSettingsHtml(defs, new FakeStore());
  assert.match(html, /id="ed-jobs.context.maxTokens"[^>]*min="0"/);
});

test('C12: an edit round-trips through the fake configuration, and reset removes it', async () => {
  const store = new FakeStore();
  const set = await handleSettingsMessage(defs, store, { type: 'edit', op: 'set', key: 'jobs.agentPollIntervalSeconds', raw: '90' });
  assert.deepEqual(store.writes, [['jobs.agentPollIntervalSeconds', 90]]);
  assert.equal(store.read('jobs.agentPollIntervalSeconds').value, 90);
  assert.ok(set?.type === 'row' && set.html.includes('value="90"') && set.html.includes('Changed') && set.html.includes('Saved \u2713'));
  assert.ok(set.html.includes('data-reset title'), 'a changed row offers Reset');

  await handleSettingsMessage(defs, store, { type: 'edit', op: 'set', key: 'jobs.localDecisions.enabled', raw: true });
  assert.equal(store.read('jobs.localDecisions.enabled').value, true);

  const repos = [{ name: 'o/r', pathPrefixes: ['src/'] }];
  await handleSettingsMessage(defs, store, { type: 'edit', op: 'set', key: 'jobs.routing.repos', raw: JSON.stringify(repos) });
  assert.deepEqual(store.read('jobs.routing.repos').value, repos);

  const reset = await handleSettingsMessage(defs, store, { type: 'edit', op: 'reset', key: 'jobs.agentPollIntervalSeconds' });
  assert.equal(store.read('jobs.agentPollIntervalSeconds').value, 45);
  assert.equal(store.read('jobs.agentPollIntervalSeconds').userSet, false);
  assert.ok(reset?.type === 'row' && !reset.html.includes('data-reset title'), 'back at the default: no Reset');
  assert.deepEqual(store.writes.at(-1), ['jobs.agentPollIntervalSeconds', undefined]);
});

test('C12: a rejected edit writes nothing and keeps what was typed', async () => {
  const store = new FakeStore();
  const cases: [string, unknown, RegExp][] = [
    ['jobs.agentPollIntervalSeconds', '2', /at least 5/],
    ['jobs.agentPollIntervalSeconds', 'abc', /Enter a number/],
    ['jobs.routing.repos', '{not json', /Not valid JSON/],
    ['jobs.routing.repos', '{"a":1}', /must be array/],
    ['jobs.routing.repos', '[{"path":"x"}]', /needs &quot;name&quot;/],
    ['jobs.localDecisions.enabled', 'yes', /on or off/],
  ];
  for (const [key, raw, why] of cases) {
    const a = await handleSettingsMessage(defs, store, { type: 'edit', op: 'set', key, raw });
    assert.ok(a?.type === 'row' && why.test(a.html), `${key} ${String(raw)}`);
    assert.ok(a.html.includes('class="pg-note fail"'));
  }
  assert.equal(store.writes.length, 0);
  const typed = await handleSettingsMessage(defs, store, { type: 'edit', op: 'set', key: 'jobs.agentPollIntervalSeconds', raw: '2' });
  assert.ok(typed?.type === 'row' && typed.html.includes('value="2"'));
  assert.equal(await handleSettingsMessage(defs, store, { type: 'edit', op: 'set', key: 'jobs.nope', raw: 1 }), undefined);
});

test('C12: enum and range validation, and a workspace override is called out', () => {
  const d = buildDefs({
    properties: {
      'jobs.x.level': { type: 'string', enum: ['low', 'high'], default: 'low', description: 'Level of x for the test.' },
      'jobs.x.n': { type: 'integer', minimum: 1, maximum: 3, default: 2, description: 'Count of x for the test.' },
    },
  });
  assert.deepEqual(parseInput(d[0], 'high'), { ok: true, value: 'high' });
  assert.equal(parseInput(d[0], 'mid').ok, false);
  assert.equal(parseInput(d[1], '4').ok, false);
  assert.equal(parseInput(d[1], '1.5').ok, false);
  assert.deepEqual(parseInput(d[1], '3'), { ok: true, value: 3 });
  assert.match(buildSettingsHtml(defs, new FakeStore(['jobs.repo'])), /A workspace setting overrides this one here/);
});

test('C12: values are escaped on the page', () => {
  const store = new FakeStore();
  store.user.set('jobs.repo', '"><script>alert(1)</script>');
  assert.ok(!buildSettingsHtml(defs, store).includes('<script>alert(1)'));
});

test('F4: every setting has a plain title that is not its key, and package.json titles them explicitly', () => {
  const schemas = readSchemas(pkg.contributes.configuration);
  for (const d of defs) {
    assert.ok(d.title.length > 3 && !d.title.includes('jobs.') && d.title !== d.key, `${d.key} title "${d.title}"`);
    assert.ok(/^[A-Z]/.test(d.title), `${d.key} title starts with a capital`);
  }
  for (const [key, schema] of Object.entries(schemas)) {
    assert.ok(schema.title && !schema.title.startsWith('jobs.'), `${key} needs an explicit title in package.json`);
  }
  const html = buildSettingsHtml(defs, new FakeStore());
  // The title is the row's name; the raw key is its tooltip (and shown in mono for the settings the design names by key).
  assert.ok(html.includes('title="jobs.budget.maxModelRequestsPerRun">Model requests per run'));
});

test('F4: a setting with no title gets words made from its key', () => {
  const d = buildDefs({ properties: { 'jobs.budget.maxModelRequestsPerRun': { type: 'number', description: 'x' } } });
  assert.equal(d[0].title, 'Budget max model requests per run');
});

// D4(a), 2026-10-16: jobs.budget.enforce is on the Settings page, in the budget group, as a tick box (default on) with a plain explanation.
test('jobs.budget.enforce is listed on the Settings page: budget group, a tick box, on by default, with a plain explanation', () => {
  const d = defs.find((x) => x.key === 'jobs.budget.enforce');
  assert.ok(d, 'the setting exists');
  assert.equal(d.group, 'budget');
  assert.equal(d.editor, 'boolean');
  assert.equal(d.schema.default, true);
  assert.match(d.description, /still counts credits and shows them/i);
  assert.match(d.description, /never warns, never refuses a call and never stops your work/i);
  assert.match(d.description, /comes from Copilot, not from J\.O\.B\.S/i);
  const html = buildSettingsHtml(defs, new FakeStore());
  assert.ok(html.includes('jobs.budget.enforce'), 'rendered in the page');
});

const AGENTS_INPUT: AgentsInput = { mode: 'dev', all: undefined, map: { version: 1, repos: {} }, userAgents: [], models: [], lane: undefined };

test('a locked switch (Validation before an agentic E2E suite) is drawn off and disabled with why, and the page cannot turn it on; it can still be reset', async () => {
  const store = new FakeStore();
  const why = 'No repository has an agentic E2E suite J.O.B.S can run (L2).';
  const extras = { locks: { 'jobs.autonomous.skip.validation': why } };
  const html = buildAgentsHtml(defs, store, undefined, extras, AGENTS_INPUT);
  assert.match(html, /<button type="button" class="pg-tgl locked" id="ed-jobs\.autonomous\.skip\.validation" role="switch" aria-checked="false" aria-disabled="true" disabled/);
  assert.match(html, /🔒 No repository has an agentic E2E suite J\.O\.B\.S can run \(L2\)\./);
  const tried = await handleSettingsMessage(defs, store, { type: 'edit', op: 'set', key: 'jobs.autonomous.skip.validation', raw: true }, extras);
  assert.deepEqual(store.writes, [], 'nothing written');
  assert.ok(tried?.type === 'row' && tried.html.includes(why));
  await handleSettingsMessage(defs, store, { type: 'edit', op: 'set', key: 'jobs.autonomous.skip.planning', raw: true }, extras);
  assert.equal(store.read('jobs.autonomous.skip.planning').value, true, 'the other switches are not locked');
  assert.doesNotMatch(buildAgentsHtml(defs, store, undefined, {}, AGENTS_INPUT), /pg-tgl locked/, 'no lock: an ordinary switch');
});
