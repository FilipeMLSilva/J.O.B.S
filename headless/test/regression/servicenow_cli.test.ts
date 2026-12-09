// `jobs servicenow ... --json` (alias `jobs snow`): the extension's ServiceNow client from a terminal, against the in-memory ServiceNow
// (extension/src/servicenow/fakeSnow.ts; never a real instance). Reads, the writes with their provenance marker, and the errors.
import '../../../extension/src/testEnv';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { hasProvenanceMarker } from '../../../extension/src/provenance/index.js';
import { FakeSnow } from '../../../extension/src/servicenow/fakeSnow.js';
import { main } from '../../src/cli';
import { loadConfig } from '../../src/config';
import { runServiceNow } from '../../src/servicenow';

const INC = 'a1'.repeat(16);
const ALICE = 'c3'.repeat(16);

function world(): FakeSnow {
  return new FakeSnow({
    tables: {
      incident: [
        { sys_id: INC, number: 'INC0012345', short_description: 'Printer on fire', description: 'Smoke from tray 2', state: { value: '2', display: 'In Progress' }, priority: { value: '1', display: '1 - Critical' }, assigned_to: { value: ALICE, display: 'Alice Example' }, active: 'true' },
        { sys_id: 'b2'.repeat(16), number: 'INC0012346', short_description: 'VPN slow', state: { value: '1', display: 'New' }, active: 'true' },
      ],
      sys_user: [{ sys_id: ALICE, user_name: 'alice', name: 'Alice Example' }],
      sys_choice: [
        { sys_id: 'e1'.repeat(16), name: 'incident', element: 'state', value: '2', label: 'In Progress', language: 'en', inactive: 'false' },
        { sys_id: 'e3'.repeat(16), name: 'incident', element: 'state', value: '6', label: 'Resolved', language: 'en', inactive: 'false' },
      ],
    },
  });
}

const ENV = { JOBS_SERVICENOW_URL: 'https://fake.service-now.test', JOBS_SERVICENOW_CLIENTID: 'client-1', JOBS_SERVICENOW_CLIENT_SECRET: 'secret-1', JOBS_SERVICENOW_USER: 'alice', JOBS_SERVICENOW_TOKENCACHE: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-snow-cli-')), 'token.json') };

async function run(args: string[], fake = world(), env: Record<string, string> = ENV) {
  const [verb, ...rest] = args;
  const r = await runServiceNow(verb, rest, loadConfig({ env }), env, { transport: fake });
  return { ...r, fake, json: (): Record<string, any> => JSON.parse(r.text) as Record<string, any> };
}

test('config: jobs.servicenow.* come from JOBS_SERVICENOW_* and a --config file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-snow-cfg-'));
  const file = path.join(dir, 'c.json');
  fs.writeFileSync(file, JSON.stringify({ jobs: { servicenow: { url: 'https://file.service-now.test', clientId: 'from-file', tokenAuth: 'basic' } } }));
  const c = loadConfig({ file, env: { JOBS_SERVICENOW_CLIENTID: 'from-env' } });
  assert.deepEqual(c.servicenow, { url: 'https://file.service-now.test', tokenUrl: undefined, clientId: 'from-env', scope: undefined, tokenAuth: 'basic', user: undefined, authorizeUrl: undefined, redirectUri: undefined, userToken: undefined, browserLogin: undefined });
});

test('test: every step OK, one JSON object', async () => {
  const r = await run(['test', '--json']);
  assert.equal(r.exitCode, 0, r.text);
  assert.deepEqual(r.json().steps.map((s: { id: string; ok: boolean }) => `${s.id}:${s.ok}`), ['address:true', 'sign-in:true', 'read:true', 'user:true']);
});

test('test without a secret fails on the sign-in step and names what is missing', async () => {
  const r = await run(['test'], world(), { ...ENV, JOBS_SERVICENOW_CLIENT_SECRET: '' });
  assert.equal(r.exitCode, 1);
  assert.match(r.text, /FAILED Sign-in: .*client secret/);
});

test('search, view (with the journal), mine and states read without writing', async () => {
  const s = await run(['search', 'incident', 'active=true', '--json']);
  assert.equal(s.exitCode, 0, s.text);
  assert.equal(s.json().count, 2);
  assert.equal(s.json().records[0].state, 'In Progress');
  const v = await run(['view', 'INC0012345', '--journal', '--json']);
  assert.equal(v.exitCode, 0, v.text);
  assert.equal(v.json().view, 'servicenow-record');
  assert.equal(v.json().assignedTo, 'Alice Example');
  assert.equal(v.json().url, `https://fake.service-now.test/incident.do?sys_id=${INC}`);
  assert.deepEqual(v.json().fields.priority, { value: '1', display: '1 - Critical' });
  assert.deepEqual(v.json().journal, []);
  const m = await run(['mine', '--json']);
  assert.deepEqual(m.json().records.map((x: { number: string }) => x.number), ['INC0012345']);
  const st = await run(['states', 'INC0012345']);
  assert.equal(st.text, '2  In Progress\n6  Resolved');
  for (const r of [s, v, m, st]) assert.equal(r.fake.writes().length, 0);
});

test('comment and work-note write once with the marker, and show up in the journal', async () => {
  const fake = world();
  const c = await run(['comment', 'INC0012345', '--text', 'We are on it', '--json'], fake);
  assert.equal(c.exitCode, 0, c.text);
  assert.match(c.json().runId, /^cli-\d+$/);
  const w = await run(['work-note', 'INC0012345', '--text', 'Firmware 1.2 is the cause'], fake);
  assert.equal(w.text, 'INC0012345: work note added');
  assert.equal(fake.writes().length, 2);
  assert.ok(fake.journal.every((j) => hasProvenanceMarker(j.text)));
  const v = await run(['view', 'INC0012345', '--journal', '--json'], fake);
  assert.deepEqual(v.json().journal.map((j: { field: string }) => j.field), ['work_notes', 'comments']);
});

test('assign (yourself by default), state and resolve', async () => {
  const fake = world();
  assert.equal((await run(['assign', 'INC0012346'], fake)).text, 'INC0012346 assigned to Alice Example');
  const s = await run(['state', 'INC0012346', '--to', 'in progress', '--note', 'Picked up', '--json'], fake);
  assert.equal(s.json().state.value, '2');
  const bad = await run(['state', 'INC0012346', '--to', 'Parked', '--json'], fake);
  assert.equal(bad.exitCode, 1);
  assert.deepEqual(bad.json().available, ['In Progress (2)', 'Resolved (6)']);
  const r = await run(['resolve', 'INC0012346', '--code', 'Solution provided', '--notes', 'Rebooted the VPN concentrator'], fake);
  assert.equal(r.text, 'INC0012346 resolved');
  assert.equal(fake.writes().length, 3);
});

test('a missing argument or an unknown verb is a usage error and writes nothing', async () => {
  const fake = world();
  for (const args of [['comment', 'INC0012345'], ['state', 'INC0012345'], ['resolve', 'INC0012345', '--code', 'x'], ['view'], ['nope']]) {
    const r = await run([...args, '--json'], fake);
    assert.equal(r.exitCode, 1, args.join(' '));
    assert.ok(typeof r.json().error === 'string');
  }
  assert.equal(fake.requests.length, 0);
});

test('login: start prints the sign-in address, --redirect-url finishes it, the token is kept in a private file and used; logout clears it', async () => {
  const fake = world();
  const env = { ...ENV, JOBS_SERVICENOW_CLIENT_SECRET: '', JOBS_SERVICENOW_REDIRECTURI: 'https://localhost/callback', JOBS_SERVICENOW_TOKENCACHE: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-snow-login-')), 'c', 'token.json') };
  const start = await run(['login', '--json'], fake, env);
  assert.equal(start.exitCode, 0, start.text);
  const signIn = start.json().url as string;
  assert.ok(signIn.startsWith('https://fake.service-now.test/oauth_auth.do?'), signIn);
  const human = await run(['login'], fake, env);
  assert.match(human.text, /Open this address in your browser and sign in:[\s\S]*--redirect-url/);
  const back = fake.authorize(human.text.split('\n')[2]!.trim());
  const done = await run(['login', '--redirect-url', back], fake, env);
  assert.equal(done.exitCode, 0, done.text);
  assert.match(done.text, /^logged in as alice\.example, token until .* UTC \(refreshed by itself\)/);
  // POSIX permission bits do not exist on Windows.
  if (process.platform !== 'win32') assert.equal(fs.statSync(env.JOBS_SERVICENOW_TOKENCACHE).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(path.dirname(env.JOBS_SERVICENOW_TOKENCACHE), 'servicenow-login.json')), false, 'the pending login is gone');
  const t = await run(['test', '--json'], fake, env);
  assert.equal(t.exitCode, 0, t.text);
  assert.match(t.json().steps[1].detail, /your own login/);
  assert.equal(fake.mints, 0);
  assert.match((await run(['login', '--status'], fake, env)).text, /^logged in as alice\.example/);
  assert.equal((await run(['logout'], fake, env)).text, 'logged out');
  assert.equal(fs.existsSync(env.JOBS_SERVICENOW_TOKENCACHE), false);
});

test('login: finishing without a started login, or with an address from another login, is refused', async () => {
  const fake = world();
  const env = { ...ENV, JOBS_SERVICENOW_REDIRECTURI: 'https://localhost/callback', JOBS_SERVICENOW_TOKENCACHE: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-snow-login-')), 'token.json') };
  assert.match((await run(['login', '--redirect-url', 'https://localhost/callback?code=x&state=y'], fake, env)).text, /No login is waiting/);
  await run(['login'], fake, env);
  const r = await run(['login', '--redirect-url', 'https://localhost/callback?code=x&state=y'], fake, env);
  assert.equal(r.exitCode, 1);
  assert.match(r.text, /state differs/);
  const noRedirect = await run(['login', '--json'], fake, { ...env, JOBS_SERVICENOW_REDIRECTURI: '' });
  assert.equal(noRedirect.exitCode, 0, noRedirect.text);
  assert.equal(new URL(noRedirect.json().url).searchParams.get('redirect_uri'), null, 'no redirect address: the registered one is used');
});

test('session: paste a DevTools cURL (via stdin), then reads use the session, not the client; status and clear work', async () => {
  const fake = world();
  const env = { ...ENV, JOBS_SERVICENOW_CLIENT_SECRET: '', JOBS_SERVICENOW_TOKENCACHE: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-snow-sess-')), 'c', 'token.json') };
  fake.sessions.add('JSESSIONID=XYZ; glide_user_route=glide.1');
  const curl = `curl 'https://fake.service-now.test/api/now/table/incident' -H 'X-UserToken: g_ck_fake' -H 'Cookie: JSESSIONID=XYZ; glide_user_route=glide.1'`;
  const stored = await runServiceNow('session', ['--curl-stdin'], loadConfig({ env }), env, { transport: fake, stdin: curl });
  assert.equal(stored.exitCode, 0, stored.text);
  assert.match(stored.text, /session stored for fake\.service-now\.test \(with X-UserToken\)/);
  const t = await run(['test', '--json'], fake, env);
  assert.equal(t.exitCode, 0, t.text);
  assert.match(t.json().steps[1].detail, /your browser session/);
  assert.equal(fake.mints, 0);
  assert.match((await run(['session', '--status'], fake, env)).text, /a session is set for fake\.service-now\.test \(with X-UserToken\)/);
  assert.equal((await run(['session', '--clear'], fake, env)).text, 'session cleared');
  assert.match((await run(['session', '--status'], fake, env)).text, /no session is set/);
});

test('session: a paste with no cookie is refused and stores nothing', async () => {
  const fake = world();
  const env = { ...ENV, JOBS_SERVICENOW_TOKENCACHE: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-snow-sess-')), 'token.json') };
  const r = await runServiceNow('session', ['--curl-stdin', '--json'], loadConfig({ env }), env, { transport: fake, stdin: 'curl https://x.example.test -H "accept: application/json"' });
  assert.equal(r.exitCode, 1);
  assert.match(JSON.parse(r.text).error, /No Cookie/);
});

test('login --browser: signs in through the J.O.B.S window and keeps the session; --silent fails cleanly when the hidden window cannot', async () => {
  const fake = world();
  fake.sessions.add('JSESSIONID=NEW1; glide_user_route=r1');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-snow-blogin-'));
  const env = { ...ENV, JOBS_SERVICENOW_CLIENT_SECRET: '', JOBS_SERVICENOW_BROWSER: 'chrome', JOBS_SERVICENOW_BROWSERPROFILE: path.join(dir, 'profile'), JOBS_SERVICENOW_TOKENCACHE: path.join(dir, 'c', 'token.json') };
  const launcher = (hiddenOk: boolean) => ({
    launch: (_e: string, args: string[]) => {
      const headless = args.includes('--headless=new');
      const ok = !headless || hiddenOk;
      const data: ((c: string) => void)[] = [];
      const exit: (() => void)[] = [];
      const reply = (id: number, result: unknown) => queueMicrotask(() => data.forEach((l) => l(JSON.stringify({ id, result }) + '\0')));
      return {
        write: (chunk: string) => {
          for (const raw of chunk.split('\0').filter(Boolean)) {
            const m = JSON.parse(raw) as { id: number; method: string };
            if (m.method === 'Target.getTargets') reply(m.id, { targetInfos: ok ? [{ type: 'page', targetId: 't', url: 'https://fake.service-now.test/incident_list.do' }] : [] });
            else if (m.method === 'Target.attachToTarget') reply(m.id, { sessionId: 's' });
            else if (m.method === 'Runtime.evaluate') reply(m.id, { result: { value: { ck: 'g_ck_fake', status: 200 } } });
            else if (m.method === 'Storage.getCookies') reply(m.id, { cookies: [{ name: 'JSESSIONID', value: 'NEW1', domain: 'fake.service-now.test' }, { name: 'glide_user_route', value: 'r1', domain: 'fake.service-now.test' }] });
            else reply(m.id, {});
          }
        },
        onData: (l: (c: string) => void) => void data.push(l),
        onExit: (l: () => void) => void exit.push(l),
        kill: () => exit.forEach((l) => l()),
      };
    },
  });
  let t = 0;
  const now = () => (t += 50_000);
  const r = await runServiceNow('login', ['--browser', '--json'], loadConfig({ env }), env, { transport: fake, browserLauncher: launcher(true), now });
  assert.equal(r.exitCode, 0, r.text);
  assert.equal(JSON.parse(r.text).via, 'browser');
  const testRun = await runServiceNow('test', ['--json'], loadConfig({ env }), env, { transport: fake });
  assert.equal(testRun.exitCode, 0, testRun.text);
  assert.match(JSON.parse(testRun.text).steps[1].detail, /your browser session/);
  const silent = await runServiceNow('login', ['--browser', '--silent', '--json'], loadConfig({ env }), env, { transport: fake, browserLauncher: launcher(false), now });
  assert.equal(silent.exitCode, 1);
  assert.match(JSON.parse(silent.text).error, /hidden window could not sign in/);
});

test('create: a test record with --short, --group by name and --set, then a work note on it, all marked', async () => {
  const fake = world();
  fake.tables.sys_user_group = [{ sys_id: 'd4'.repeat(16), name: 'Test Team' }];
  const c = await run(['create', 'incident', '--short', '[TEST] J.O.B.S, please ignore', '--group', 'Test Team', '--set', 'impact=3,urgency=3', '--json'], fake);
  assert.equal(c.exitCode, 0, c.text);
  const made = c.json();
  assert.match(made.number, /^INC\d+$/);
  assert.equal(made.assignmentGroup, 'Test Team');
  const body = fake.writes()[0]!.body as Record<string, string>;
  assert.deepEqual([body.impact, body.urgency, body.assignment_group], ['3', '3', 'd4'.repeat(16)]);
  const w = await run(['work-note', made.number, '--text', 'test note'], fake);
  assert.equal(w.exitCode, 0, w.text);
  assert.ok(fake.journal.every((j) => hasProvenanceMarker(j.text)));
  assert.match((await run(['create', 'incident', '--short', 'x', '--set', 'oops'], fake)).text, /not field=value/);
  assert.match((await run(['create', 'incident', '--short', 'x', '--group', 'Nobody'], fake)).text, /No group named 'Nobody'/);
  assert.match((await run(['create', 'incident'], fake)).text, /Needs --short/);
});

test('`jobs servicenow` and `jobs snow` reach the ServiceNow command (no network for a usage error)', async () => {
  for (const verb of ['servicenow', 'snow']) {
    let out = '';
    const code = await main([verb, 'nope', '--json'], { ...ENV }, {}, (s) => (out += s));
    assert.equal(code, 1);
    assert.match(JSON.parse(out).error, /unknown servicenow command 'nope'/);
  }
});
