// On the Settings page: the filter row has Test and (for the saved-filter name) a picker; saving a filter that could widen the scope is
// refused with the reason; the test answers with the count, the error ServiceNow gives, or a reason for an empty list.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { savedFilterQuery, savedFilters, testFilter } from '../itsm/filterTest.js';
import { itsmTables, makeSnow, ME, sid } from '../itsm/testKit.js';
import { handleSettingsMessage } from './settingsCore.js';
import { buildSettingsHtml, type SettingsExtras } from './settingsHtml.js';
import { buildDefs, groupFor, type SettingState, type SettingsStore } from './settingsModel.js';

const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
const defs = buildDefs(pkg.contributes.configuration);

class Store implements SettingsStore {
  user = new Map<string, unknown>();
  read(key: string): SettingState {
    const def = defs.find((d) => d.key === key);
    return { value: this.user.has(key) ? this.user.get(key) : def?.schema.default, userSet: this.user.has(key), overridden: false };
  }
  async write(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.user.delete(key);
    else this.user.set(key, value);
  }
}

function extrasOver(snow: ReturnType<typeof makeSnow>['snow']): SettingsExtras {
  return {
    itsm: {
      test: async (f) => (await testFilter(snow, f)).text,
      testName: async (name) => {
        const q = await savedFilterQuery(snow, name);
        return q.ok ? (await testFilter(snow, q.query)).text : q.error;
      },
      saved: () => savedFilters(snow),
    },
  };
}

test('the ITSM settings exist, default to no filter, and sit under Connections', () => {
  const filter = defs.find((d) => d.key === 'jobs.itsm.filter')!;
  assert.equal(filter.schema.default, '');
  assert.equal(groupFor('jobs.itsm.filter'), 'connections');
  for (const k of ['jobs.itsm.filterName', 'jobs.itsm.mapping', 'jobs.itsm.enabled']) assert.ok(defs.some((d) => d.key === k), k);
  // The sign-in types nothing: no user name, PIN layout or sign-in selector settings.
  assert.ok(!defs.some((d) => d.key === 'jobs.servicenow.user' || d.key.startsWith('jobs.servicenow.signin.')));
});

test('the filter rows carry a Test button, and the name row the picker', () => {
  const html = buildSettingsHtml(defs, new Store());
  const row = (key: string): string => html.slice(html.indexOf(`data-key="${key}"`), html.indexOf('data-key=', html.indexOf(`data-key="${key}"`) + 10));
  assert.match(row('jobs.itsm.filter'), /data-itsm-test/);
  assert.ok(!row('jobs.itsm.filter').includes('data-itsm-saved'));
  assert.match(row('jobs.itsm.filterName'), /data-itsm-saved/);
});

test('saving a filter that could widen the scope is refused with the reason; a good one is saved', async () => {
  const store = new Store();
  const bad = await handleSettingsMessage(defs, store, { type: 'edit', op: 'set', key: 'jobs.itsm.filter', raw: 'state=1^NQstate=2' });
  assert.equal(bad?.type, 'row');
  assert.match(bad?.type === 'row' ? bad.html : '', /\^NQ/);
  assert.equal(store.user.has('jobs.itsm.filter'), false);
  const lead = await handleSettingsMessage(defs, store, { type: 'edit', op: 'set', key: 'jobs.itsm.filter', raw: 'ORstate=2' });
  assert.match(lead?.type === 'row' ? lead.html : '', /starts with OR/);
  await handleSettingsMessage(defs, store, { type: 'edit', op: 'set', key: 'jobs.itsm.filter', raw: 'state=2^ORstate=1' });
  assert.equal(store.user.get('jobs.itsm.filter'), 'state=2^ORstate=1');
});

test('Test shows the count; an invalid query shows the error of ServiceNow; an empty result says why', async () => {
  const { snow } = makeSnow({ rejectQuery: (_t, q) => (q.includes('bogus') ? 'Invalid field: bogus' : undefined) });
  const extras = extrasOver(snow);
  const ask = async (raw: string) => (await handleSettingsMessage(defs, new Store(), { type: 'itsmTest', key: 'jobs.itsm.filter', raw }, extras)) as { type: string; key: string; text: string };
  assert.equal((await ask('state=2')).text, 'The filter matches 2 records in your scope.');
  assert.match((await ask('bogus=1')).text, /Invalid query: Invalid field: bogus/);
  assert.match((await ask('state=99')).text, /matches 0 of the 4 records in your scope: it is valid/);
  assert.equal((await ask('state=2')).key, 'jobs.itsm.filter');
  assert.match((await ask('state=1^NQstate=2')).text, /\^NQ/);
});

test('without ServiceNow here the buttons still answer, in words', async () => {
  const a = (await handleSettingsMessage(defs, new Store(), { type: 'itsmTest', key: 'jobs.itsm.filter', raw: 'state=1' })) as { text: string };
  assert.match(a.text, /not available/);
  const b = (await handleSettingsMessage(defs, new Store(), { type: 'itsmSaved', key: 'jobs.itsm.filterName' })) as { names: string[]; note: string };
  assert.deepEqual(b.names, []);
  assert.match(b.note, /not available/);
});

test('the saved filters come back by name and testing by name uses the saved query', async () => {
  const { snow } = makeSnow({ tables: { ...itsmTables(), sys_filter: [{ sys_id: sid(301), title: 'My urgent', table: 'incident', filter: 'state=2', user: ME }] } });
  const extras = extrasOver(snow);
  const list = (await handleSettingsMessage(defs, new Store(), { type: 'itsmSaved', key: 'jobs.itsm.filterName' }, extras)) as { names: string[] };
  assert.deepEqual(list.names, ['My urgent']);
  const t = (await handleSettingsMessage(defs, new Store(), { type: 'itsmTest', key: 'jobs.itsm.filterName', raw: 'My urgent' }, extras)) as { text: string };
  assert.equal(t.text, 'The filter matches 2 records in your scope.');
  const miss = (await handleSettingsMessage(defs, new Store(), { type: 'itsmTest', key: 'jobs.itsm.filterName', raw: 'Nope' }, extras)) as { text: string };
  assert.match(miss.text, /No saved filter is named 'Nope'/);
});

test('The ITSM Routing Rules are listed in the ITSM group as a box of several lines, and saved as typed (newlines kept)', async () => {
  const def = defs.find((d) => d.key === 'jobs.itsm.routingRules')!;
  assert.ok(def, 'contributed and listed');
  assert.equal(def.title, 'ITSM: Routing Rules');
  assert.equal(def.editor, 'string');
  assert.equal(groupFor('jobs.itsm.routingRules'), groupFor('jobs.itsm.mapping'), 'next to the other ITSM settings');
  const store = new Store();
  const rules = 'Payments tickets go to PAY-L2.\nNever resolve a P1 without the incident manager.';
  await handleSettingsMessage(defs, store, { type: 'edit', op: 'set', key: 'jobs.itsm.routingRules', raw: rules });
  assert.equal(store.user.get('jobs.itsm.routingRules'), rules);
  const html = buildSettingsHtml(defs, store);
  const row = html.slice(html.indexOf('data-key="jobs.itsm.routingRules"'));
  assert.match(row.slice(0, 2000), /<textarea class="pg-inp ed"[^>]*>Payments tickets go to PAY-L2\.\nNever resolve a P1 without the incident manager\.<\/textarea>/);
});
