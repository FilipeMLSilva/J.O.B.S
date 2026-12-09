// The ServiceNow client against the in-memory ServiceNow (fakeSnow.ts) through the real HTTP layer: the OAuth client-credentials sign-in
// (form and basic, the cache, the 401 re-mint, the errors), the reads (number -> table, display values, paging, choices, users), the writes
// (PUT, never retried, the provenance marker on every text) and the diagnoses (a web page, 403, 404, not JSON).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HttpResponse } from '../github/http.js';
import { hasProvenanceMarker } from '../provenance/index.js';
import { normalizeSnowUrl, parseJournalText } from './client.js';
import { testSnowConnection } from './connection.js';
import { SnowAuthError, SnowForbiddenError, SnowHtmlError, SnowNotApplied, SnowNotConfigured, SnowNotFound, SnowTokenError, UnknownChoiceError } from './errors.js';
import { createSnowClient, type SnowClientDeps } from './factory.js';
import { FakeSnow, type FakeSnowSetup } from './fakeSnow.js';
import { tableForNumber } from './types.js';

const INC = 'a1'.repeat(16);
const RITM = 'b2'.repeat(16);
const ALICE = 'c3'.repeat(16);
const GROUP = 'd4'.repeat(16);

const tables = (): FakeSnowSetup['tables'] => ({
  incident: [{ sys_id: INC, number: 'INC0012345', short_description: 'Printer on fire', state: { value: '2', display: 'In Progress' }, priority: { value: '1', display: '1 - Critical' }, assigned_to: { value: ALICE, display: 'Alice Example' }, active: 'true' }],
  sc_req_item: [{ sys_id: RITM, number: 'RITM0001001', short_description: 'OAuth client for ITSM API', state: { value: '1', display: 'Open' }, active: 'true' }],
  sys_user: [{ sys_id: ALICE, user_name: 'alice', name: 'Alice Example' }],
  sys_user_group: [{ sys_id: GROUP, name: 'Service Desk' }],
  sys_choice: [
    { sys_id: 'e1'.repeat(16), name: 'incident', element: 'state', value: '1', label: 'New', language: 'en', inactive: 'false' },
    { sys_id: 'e2'.repeat(16), name: 'incident', element: 'state', value: '2', label: 'In Progress', language: 'en', inactive: 'false' },
    { sys_id: 'e3'.repeat(16), name: 'incident', element: 'state', value: '6', label: 'Resolved', language: 'en', inactive: 'false' },
    { sys_id: 'e4'.repeat(16), name: 'incident', element: 'state', value: '2', label: 'In Bearbeitung', language: 'de', inactive: 'false' },
    { sys_id: 'e5'.repeat(16), name: 'task', element: 'state', value: '3', label: 'Closed Complete', language: 'en', inactive: 'false' },
  ],
});

function make(setup: FakeSnowSetup = {}, deps: Partial<SnowClientDeps> = {}, env: Record<string, string> = {}) {
  const fake = new FakeSnow({ tables: tables(), ...setup });
  let clock = 1_000_000;
  const snow = createSnowClient({
    env: { JOBS_SERVICENOW_CLIENT_SECRET: 'secret-1', ...env },
    url: () => fake.origin,
    clientId: () => 'client-1',
    transport: fake,
    sleep: async () => undefined,
    now: () => clock,
    ...deps,
  });
  return { fake, snow, tick: (ms: number) => (clock += ms) };
}

const run = { runId: 'cli-1' };

// ---- address and sign-in ------------------------------------------------------------------------------------------------------

test('any instance address (a portal page, a record page, /api/now) is reduced to its origin', () => {
  assert.equal(normalizeSnowUrl('https://acme.service-now.test/portal?id=std_ticket&table=sc_req_item&sys_id=9a16'), 'https://acme.service-now.test');
  assert.equal(normalizeSnowUrl('https://x.service-now.test/api/now/table/incident/'), 'https://x.service-now.test');
  assert.equal(normalizeSnowUrl('  '), '');
});

test('sign-in: client credentials go in the form to <instance>/oauth_token.do, the token is a bearer and is reused', async () => {
  const { fake, snow } = make();
  await snow.find('INC0012345');
  await snow.find('INC0012345');
  const tokenCalls = fake.requests.filter((r) => r.path === '/oauth_token.do');
  assert.equal(tokenCalls.length, 1);
  assert.deepEqual(tokenCalls[0]!.body, { grant_type: 'client_credentials', client_id: 'client-1', client_secret: 'secret-1' });
  assert.equal(tokenCalls[0]!.auth, 'none');
  assert.ok(fake.requests.filter((r) => r.path.startsWith('/api/now/')).every((r) => r.auth === 'bearer'));
});

test('sign-in: tokenAuth basic sends the client as HTTP basic, a scope and a separate token address are honoured', async () => {
  const { fake, snow } = make({ basicClientAuth: true, tokenUrl: 'https://sso.example.test/oauth2/access_token' }, { tokenAuth: () => 'basic', tokenUrl: () => 'https://sso.example.test/oauth2/access_token', scope: () => 'itsm' });
  // The fake only issues tokens it knows; the token from the separate address is valid on the instance too (one fake).
  assert.equal((await snow.find('INC0012345')).record.number?.value, 'INC0012345');
  const t = fake.requests.find((r) => r.path === '/oauth2/access_token')!;
  assert.equal(t.auth, 'basic');
  assert.deepEqual(t.body, { grant_type: 'client_credentials', scope: 'itsm' });
});

test('sign-in: the token is minted again before it expires and once after a 401', async () => {
  const { fake, snow, tick } = make({ expiresIn: 600 });
  await snow.ping();
  tick(541_000); // within a minute of the end
  await snow.ping();
  assert.equal(fake.mints, 2);
  fake.revokeAll();
  await snow.ping();
  assert.equal(fake.mints, 3);
});

test('sign-in: a ready token in JOBS_SERVICENOW_TOKEN is used as given, and its 401 is final', async () => {
  const { fake, snow } = make({}, {}, { JOBS_SERVICENOW_TOKEN: 'outside-token' });
  await assert.rejects(snow.ping(), SnowAuthError);
  assert.equal(fake.mints, 0);
  assert.equal(fake.requests.length, 1);
});

test('sign-in: a missing client id, secret or address says which, and a refused client names the OAuth error, never the secret', async () => {
  await assert.rejects(make({}, { clientId: () => '' }).snow.ping(), (e: unknown) => e instanceof SnowNotConfigured && e.missing === 'client-id');
  await assert.rejects(make({}, {}, { JOBS_SERVICENOW_CLIENT_SECRET: '' }).snow.ping(), (e: unknown) => e instanceof SnowNotConfigured && e.missing === 'client-secret');
  await assert.rejects(make({}, { url: () => '' }).snow.ping(), (e: unknown) => e instanceof SnowNotConfigured && e.missing === 'url');
  await assert.rejects(make({ clientSecret: 'other' }).snow.ping(), (e: unknown) => e instanceof SnowTokenError && /invalid_client/.test(e.message) && !/secret-1/.test(e.message));
});

test('sign-in: the secret is read from SecretStorage when the environment has none', async () => {
  const { snow } = make({}, { secrets: { get: async (k) => (k === 'jobs.secret.servicenow-client-secret' ? 'secret-1' : undefined) } }, { JOBS_SERVICENOW_CLIENT_SECRET: '' });
  assert.equal(await snow.ping(), 1);
});

test('a web page instead of JSON (a portal or SSO page) is named, on the token address and on the API', async () => {
  const page: HttpResponse = { status: 200, headers: { 'content-type': 'text/html' }, text: '<!DOCTYPE html><html>Sign in</html>' };
  await assert.rejects(make({ fixed: { 'POST /oauth_token.do': page } }).snow.ping(), SnowHtmlError);
  await assert.rejects(make({ fixed: { 'GET /api/now/table/incident': page } }).snow.ping(), SnowHtmlError);
});

// ---- reads ---------------------------------------------------------------------------------------------------------------------

test('the table comes from the number prefix', () => {
  assert.equal(tableForNumber('INC0012345'), 'incident');
  assert.equal(tableForNumber('ritm0001001'), 'sc_req_item');
  assert.equal(tableForNumber('SCTASK0000001'), 'sc_task');
  assert.equal(tableForNumber('CHG0030001'), 'change_request');
  assert.equal(tableForNumber('XYZ0000001'), undefined);
  assert.equal(tableForNumber('INC'), undefined);
});

test('find: by number with value and display per field; by sys_id with --table; unknown is a clear not-found', async () => {
  const { snow, fake } = make();
  const a = await snow.find('INC0012345');
  assert.equal(a.table, 'incident');
  assert.deepEqual(a.record.state, { value: '2', display: 'In Progress' });
  assert.deepEqual(a.record.assigned_to, { value: ALICE, display: 'Alice Example' });
  const q = fake.requests.find((r) => r.path === '/api/now/table/incident')!;
  assert.equal(q.params.sysparm_query, 'number=INC0012345');
  assert.equal(q.params.sysparm_display_value, 'all');
  assert.equal((await snow.find(RITM, 'sc_req_item')).record.number?.value, 'RITM0001001');
  await assert.rejects(snow.find(RITM), /needs its table/);
  await assert.rejects(snow.find('INC0099999'), SnowNotFound);
});

test('queryAll pages until the max or a short page', async () => {
  const rows = Array.from({ length: 230 }, (_, i) => ({ sys_id: (i + 1).toString(16).padStart(32, '0'), number: `INC${String(i).padStart(7, '0')}`, active: 'true' }));
  const { snow, fake } = make({ tables: { incident: rows } });
  assert.equal((await snow.queryAll({ table: 'incident', query: 'active=true' }, 150)).length, 150);
  assert.equal((await snow.queryAll({ table: 'incident', query: 'active=true' }, 500)).length, 230);
  const offsets = fake.requests.filter((r) => r.path === '/api/now/table/incident').map((r) => r.params.sysparm_offset ?? '0');
  assert.deepEqual(offsets, ['0', '100', '0', '100', '200']);
});

test('choices prefer the table\'s own English labels; state names resolve case-insensitively or by value, an unknown lists the options', async () => {
  const { snow } = make();
  assert.deepEqual(await snow.choices('incident', 'state'), [
    { value: '1', label: 'New' },
    { value: '2', label: 'In Progress' },
    { value: '6', label: 'Resolved' },
  ]);
  assert.equal((await snow.resolveState('incident', 'in progress')).value, '2');
  assert.equal((await snow.resolveState('incident', '6')).label, 'Resolved');
  await assert.rejects(snow.resolveState('incident', 'Parked'), (e: unknown) => e instanceof UnknownChoiceError && e.available.includes('Resolved (6)'));
});

test('choices come from the form metadata first; with sys_choice queries refused (seen with itil) states still resolve; without metadata, sys_choice', async () => {
  const hidden = make({ choiceTableHidden: true });
  assert.deepEqual((await hidden.snow.choices('incident', 'state')).map((c) => c.label), ['New', 'In Progress', 'Resolved']);
  assert.equal((await hidden.snow.resolveState('incident', 'in progress')).value, '2');
  assert.ok(!hidden.fake.requests.some((r) => r.path === '/api/now/table/sys_choice'), 'the choice table was not needed');
  const old = make({ noUiMeta: true });
  assert.deepEqual((await old.snow.choices('incident', 'state')).map((c) => c.value), ['1', '2', '6']);
  assert.ok(old.fake.requests.some((r) => r.path === '/api/now/table/sys_choice'));
});

test('a query value with ^ is refused (it would change the query)', async () => {
  const { snow } = make();
  await assert.rejects(snow.user('alice^active=false'), /cannot contain/);
});

test('403 says it is a role or ACL, with ServiceNow\'s own reason', async () => {
  const denied: HttpResponse = { status: 403, headers: { 'content-type': 'application/json' }, text: JSON.stringify({ error: { message: 'Operation Failed', detail: 'ACL Exception Update Failed due to security constraints' } }) };
  await assert.rejects(make({ fixed: { 'GET /api/now/table/incident': denied } }).snow.ping(), (e: unknown) => e instanceof SnowForbiddenError && /ACL Exception/.test(e.message));
});

// ---- writes ----------------------------------------------------------------------------------------------------------------------

test('comment and work note: one PUT each, never retried, the text carries the plain provenance marker', async () => {
  const { snow, fake } = make();
  await snow.comment('incident', INC, 'We replaced the toner.', run);
  await snow.workNote('incident', INC, 'Root cause: firmware.', run);
  assert.deepEqual(fake.journal.map((j) => j.field), ['comments', 'work_notes']);
  for (const j of fake.journal) {
    assert.ok(hasProvenanceMarker(j.text), j.text);
    assert.match(j.text, /\n--\nWritten by J\.O\.B\.S — run cli-1$/);
  }
  assert.deepEqual(fake.writes().map((w) => `${w.method} ${w.path}`), [`PUT /api/now/table/incident/${INC}`, `PUT /api/now/table/incident/${INC}`]);
});

test('a write is not sent twice when the server fails with a 5xx', async () => {
  const boom: HttpResponse = { status: 502, headers: { 'content-type': 'application/json' }, text: '{}' };
  const { snow, fake } = make({ fixed: { [`PUT /api/now/table/incident/${INC}`]: boom } });
  await assert.rejects(snow.comment('incident', INC, 'hello', run), /HTTP 502/);
  assert.equal(fake.writes().length, 1);
});

test('a write needs a valid run id (the provenance marker)', async () => {
  const { snow, fake } = make();
  await assert.rejects(snow.comment('incident', INC, 'x', { runId: 'bad id!' }), /run id/);
  assert.equal(fake.writes().length, 0);
});

test('assign: user and group by name; no target means you (JOBS_SERVICENOW_USER here); unknown names are refused before any write', async () => {
  const { snow, fake } = make({}, { user: () => 'alice' });
  const a = await snow.assign('incident', INC, { group: 'Service Desk', user: 'alice' }, run);
  assert.equal(a.record.assigned_to?.display, 'Alice Example');
  assert.equal(a.record.assignment_group?.display, 'Service Desk');
  await snow.assign('incident', INC, {}, run);
  assert.deepEqual(fake.writes().at(-1)!.body, { assigned_to: ALICE });
  const before = fake.writes().length;
  await assert.rejects(snow.assign('incident', INC, { user: 'bob' }, run), SnowNotFound);
  assert.equal(fake.writes().length, before);
});

test('Me is who is signed in (ServiceNow\'s gs.getUserID()), kept until a reset; JOBS_SERVICENOW_USER names someone instead; no target assigns to me', async () => {
  const { snow, fake } = make({ signedInUser: ALICE });
  assert.deepEqual(await snow.me(), { sysId: ALICE, userName: 'alice', name: 'Alice Example' });
  await snow.me();
  assert.equal(fake.requests.filter((r) => r.params.sysparm_query === 'sys_id=javascript:gs.getUserID()').length, 1, 'asked once');
  await snow.assign('incident', INC, {}, run);
  assert.deepEqual(fake.writes().at(-1)!.body, { assigned_to: ALICE });
  assert.equal(await make({}).snow.me(), undefined, 'nobody signed in: undefined');
  assert.equal((await make({}, { user: () => 'alice' }).snow.me())?.sysId, ALICE);
});

test('setState and resolve: the value from the label, the note and the resolution notes marked', async () => {
  const { snow, fake } = make();
  const s = await snow.setState('incident', INC, 'New', run, 'Back to the queue');
  assert.equal(s.state.value, '1');
  assert.equal(s.record.state?.display, 'New');
  const r = await snow.resolve('incident', INC, { code: 'Solution provided', notes: 'Replaced the toner' }, run);
  assert.equal(r.record.state?.display, 'Resolved');
  const body = fake.writes().at(-1)!.body as Record<string, string>;
  assert.equal(body.state, '6');
  assert.equal(body.close_code, 'Solution provided');
  assert.ok(hasProvenanceMarker(body.close_notes!));
  await assert.rejects(snow.resolve('incident', INC, { code: '', notes: 'x' }, run), /resolution code/);
});

// ---- connection test -------------------------------------------------------------------------------------------------------------

test('create: one POST, never retried, the description carries the marker; a refused insert says it is an ACL', async () => {
  const { snow, fake } = make();
  const made = await snow.create('incident', { shortDescription: '[TEST] please ignore', extra: { impact: '3', urgency: '3', assignment_group: GROUP } }, run);
  assert.match(made.number?.value ?? '', /^INC\d+$/);
  assert.equal(made.assignment_group?.display, 'Service Desk');
  const post = fake.writes().at(-1)!;
  assert.equal(post.method, 'POST');
  assert.equal(post.path, '/api/now/table/incident');
  const body = post.body as Record<string, string>;
  assert.equal(body.short_description, '[TEST] please ignore');
  assert.ok(hasProvenanceMarker(body.description!), 'marked');
  assert.equal(body.impact, '3');
  await assert.rejects(snow.create('incident', { shortDescription: '  ' }, run), /short description/);
  await assert.rejects(snow.create('incident', { shortDescription: 'x', extra: { 'bad key': '1' } }, run), /not a field name/);
  const boom: HttpResponse = { status: 502, headers: { 'content-type': 'application/json' }, text: '{}' };
  const failing = make({ fixed: { 'POST /api/now/table/incident': boom } });
  await assert.rejects(failing.snow.create('incident', { shortDescription: 'x' }, run), /HTTP 502/);
  assert.equal(failing.fake.writes().length, 1, 'never sent twice');
  const locked = make({ readOnlyTables: ['incident'] });
  await assert.rejects(locked.snow.create('incident', { shortDescription: 'x' }, run), (e: unknown) => e instanceof SnowForbiddenError && /ACL Exception Insert/.test(e.message));
});

// ---- connection test (the address, the sign-in, one read, the user) ----------------------------------------------------------------

test('an update ServiceNow answers 200 but does not apply (field ACL) is reported, never claimed: the end-user (no itil) case', async () => {
  const { snow, fake } = make({ readOnlyFields: ['work_notes', 'state'], journalTableHidden: true });
  await snow.comment('incident', INC, 'as the caller', run);
  await assert.rejects(snow.workNote('incident', INC, 'fulfiller only', run), (e: unknown) => e instanceof SnowNotApplied && e.fields.join() === 'work_notes' && /did not apply it on INC0012345: work note was not changed/.test(e.message));
  await assert.rejects(snow.setState('incident', INC, 'Resolved', run), (e: unknown) => e instanceof SnowNotApplied && e.fields.join() === 'state');
  // A state change that carries a note: the note lands (the count moves), the state does not: partly applied, the state is named.
  const { snow: s2 } = make({ readOnlyFields: ['state'] });
  await assert.rejects(s2.setState('incident', INC, 'Resolved', run, 'why'), (e: unknown) => e instanceof SnowNotApplied && e.partly && e.fields.join() === 'state' && /did not apply all of it/.test(e.message));
  // The journal table is closed to this account: the record's own activity text is read instead.
  const j = await snow.journal(INC);
  assert.deepEqual(j.map((x) => [x.field, x.by]), [['comments', 'Alice Example']]);
  assert.match(j[0]!.text, /^as the caller\n\n--\nWritten by J\.O\.B\.S — run cli-1$/);
  assert.equal(fake.journal.length, 1, 'only the comment reached the record');
});

test('parseJournalText splits ServiceNow activity text into entries, newest first as shown', () => {
  const text = '2026-11-03 14:02:00 - Bob B (Work notes)\nsecond\nline\n\n2026-11-03 14:01:17 - Alice A (ext.) (Additional comments)\nfirst\n\n';
  assert.deepEqual(parseJournalText(text), [
    { field: 'work_notes', by: 'Bob B', at: '2026-11-03 14:02:00', text: 'second\nline' },
    { field: 'comments', by: 'Alice A (ext.)', at: '2026-11-03 14:01:17', text: 'first' },
  ]);
  assert.deepEqual(parseJournalText(''), []);
});

test('connection test: address, sign-in, read, user, stopping at the first failure', async () => {
  const ok = await testSnowConnection(make({}, { user: () => 'alice' }).snow);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.steps.map((s) => `${s.id}:${s.ok}`), ['address:true', 'sign-in:true', 'read:true', 'user:true']);
  assert.match(ok.steps[3]!.detail, /Alice Example \(alice\)/);
  const bad = await testSnowConnection(make({ clientSecret: 'other' }).snow);
  assert.deepEqual(bad.steps.map((s) => `${s.id}:${s.ok}`), ['address:true', 'sign-in:false']);
  const noUser = await testSnowConnection(make({}, { user: () => 'nobody' }).snow);
  assert.equal(noUser.ok, false);
  assert.match(noUser.steps.at(-1)!.detail, /no ServiceNow user/);
});
