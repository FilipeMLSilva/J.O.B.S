// "Find my budget". The page link the person gives is split into the portal and the page; the budget data's address is found in the
// page's own traffic (an in-memory browser that plays the portal: its network events on the watched session), the token endpoint and client id
// in the sign-in's token request; nothing secret reaches a trace or the report; a page with no budget answer says exactly that.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as vm from 'node:vm';
import type { EmbeddedSignIn, SignInOutcome, SignInTarget } from '../browser/embeddedSignIn.js';
import type { BrowserLauncher, BrowserPipes } from '../servicenow/browserLogin.js';
import {
  budgetPathFor,
  budgetPathIsPage,
  clientIdFromAccessToken,
  clientIdFromAuthorizeUrl,
  discoveryTarget,
  pickBudgetAnswer,
  runPortalDiscovery,
  splitPageLink,
  tokenEndpointFromConfig,
  tokenRequestInfo,
} from './portalDiscovery.js';
import { PortalClient, PORTAL_WEB_PAGE_TEXT, budgetUrlOf, type PortalTokens } from './portal.js';

const ORIGIN = 'https://portal.example.test';
const LINK = `${ORIGIN}/do-it-yourself/copilot?tab=budget`;
const NOW0 = 1_800_000_000_000;
const BUDGET = JSON.stringify({ budgetLimit: 30, consumedAmount: 17.5, remainingAmount: 12.5, resetDate: '2026-12-01T00:00:00Z' });
const jwt = (claims: Record<string, unknown>): string => `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.c2lnbmF0dXJl`;

test('the page link splits into the portal origin and the page (with its query); a bad link says why', () => {
  assert.deepEqual(splitPageLink(` ${LINK} `), { ok: true, origin: ORIGIN, loginPath: '/do-it-yourself/copilot?tab=budget', url: LINK });
  assert.deepEqual(splitPageLink('portal.example.test/#/copilot'), { ok: true, origin: ORIGIN, loginPath: '/#/copilot', url: `${ORIGIN}/#/copilot` });
  assert.equal(splitPageLink('').ok, false);
  assert.equal(splitPageLink('ftp://portal.example.test/x').ok, false);
  assert.equal(splitPageLink('ftp://user@portal.example.test/x').ok, false);
});

test('a saved budget endpoint that is the page itself is told apart from a data address', () => {
  assert.equal(budgetPathIsPage('/do-it-yourself/copilot?tab=budget', '/do-it-yourself/copilot?tab=budget', ORIGIN), true);
  assert.equal(budgetPathIsPage('/do-it-yourself/copilot', '/do-it-yourself/copilot?tab=budget', ORIGIN), true);
  assert.equal(budgetPathIsPage(LINK, '/do-it-yourself/copilot?tab=budget', ORIGIN), true);
  assert.equal(budgetPathIsPage('/api/copilot/budget', '/do-it-yourself/copilot?tab=budget', ORIGIN), false);
  assert.equal(budgetPathIsPage('', '/', ORIGIN), false);
});

test('the budget answer is recognised among the page answers, and its address becomes budgetPath (secret-looking parameters dropped)', () => {
  const hit = pickBudgetAnswer(
    [
      { url: `${ORIGIN}/api/me`, body: '{"name":"me"}' },
      { url: `${ORIGIN}/index.html`, body: '<!doctype html><html></html>' },
      { url: `${ORIGIN}/api/budget?team=7&access_token=abc`, body: BUDGET },
    ],
    ORIGIN,
    NOW0,
  );
  assert.equal(hit?.budgetPath, '/api/budget?team=7');
  assert.deepEqual(hit?.budget, { limit: 30, consumed: 17.5, remaining: 12.5, resetAt: '2026-12-01T00:00:00Z', fetchedAt: NOW0 });
  assert.equal(budgetPathFor('https://api.example.test/v1/budget', ORIGIN), 'https://api.example.test/v1/budget', 'another origin keeps the whole address');
  assert.equal(budgetUrlOf({ origin: ORIGIN, budgetPath: 'https://api.example.test/v1/budget' }), 'https://api.example.test/v1/budget');
});

test('the token request gives the token endpoint and the client id (form or JSON); nothing else of the body is kept', () => {
  const form = tokenRequestInfo({ url: 'https://sso.example.test/oidc/token?x=1', method: 'POST', contentType: 'application/x-www-form-urlencoded', body: 'grant_type=refresh_token&client_id=portal-ui&refresh_token=RT-SECRET' });
  assert.deepEqual(form, { tokenUrl: 'https://sso.example.test/oidc/token', clientId: 'portal-ui' });
  const json = tokenRequestInfo({ url: 'https://sso.example.test/token', method: 'POST', contentType: 'application/json', body: '{"grant_type":"authorization_code","client_id":"portal-ui","code":"C-SECRET"}' });
  assert.deepEqual(json, { tokenUrl: 'https://sso.example.test/token', clientId: 'portal-ui' });
  assert.ok(!JSON.stringify([form, json]).includes('SECRET'));
  assert.equal(tokenRequestInfo({ url: 'https://sso.example.test/token', method: 'GET', body: 'grant_type=x' }), undefined);
  assert.equal(tokenRequestInfo({ url: 'https://sso.example.test/token', method: 'POST', body: 'client_id=portal-ui' }), undefined, 'no grant_type: not a token request');
  assert.equal(clientIdFromAuthorizeUrl('https://sso.example.test/authorize?response_type=code&client_id=portal-ui&state=s'), 'portal-ui');
  assert.equal(clientIdFromAuthorizeUrl('https://portal.example.test/?client_id=portal-ui'), undefined);
  assert.equal(tokenEndpointFromConfig('{"issuer":"https://sso.example.test","token_endpoint":"https://sso.example.test/token"}'), 'https://sso.example.test/token');
  assert.equal(tokenEndpointFromConfig('{"token_endpoint":"https://sso.example.test/token"}'), undefined);
  assert.equal(clientIdFromAccessToken(jwt({ azp: 'portal-ui', sub: 'me' })), 'portal-ui');
  assert.equal(clientIdFromAccessToken('not-a-jwt'), undefined);
});

test('the portal client says a web page answer is a web page, with the way out', async () => {
  const client = new PortalClient({
    settings: () => ({ origin: ORIGIN, budgetPath: '/do-it-yourself/copilot?tab=budget', tokenUrl: '', clientId: '', loginPath: '/' }),
    store: { get: async () => ({ accessToken: 'AT', expiresAt: NOW0 + 3_600_000 }), set: async () => undefined, clear: async () => undefined },
    transport: async () => ({ status: 200, html: true, json: async () => Promise.reject(new Error('not JSON')) }),
    now: () => NOW0,
  });
  const r = await client.read();
  assert.deepEqual(r, { ok: false, reason: 'unreadable', message: PORTAL_WEB_PAGE_TEXT });
  assert.match(PORTAL_WEB_PAGE_TEXT, /Find my budget/);
  assert.match(PORTAL_WEB_PAGE_TEXT, /budgetPage/);
});

// --- The discovery against an in-memory portal ----------------------------------------------------------------------------------------------------

type Traffic = { request: Record<string, unknown>; response?: { status: number; mimeType: string; body: string }; type?: string; postData?: string };

/** The SSO cookie holds (no sign-in page); the page's traffic is played on the watched session when the network is enabled (`onEnable`) and on
 * each navigation (`onNavigate`). */
class PortalBrowser implements BrowserLauncher {
  closed = false;
  readonly calls: string[] = [];
  constructor(readonly play: { onEnable: Traffic[]; onNavigate: Traffic[]; accessToken?: string }) {}

  launch(_exe: string, _args: string[]): BrowserPipes {
    const data: ((c: string) => void)[] = [];
    const exit: (() => void)[] = [];
    let sessions = 0;
    let watched = '';
    const bodies = new Map<string, string>();
    const posts = new Map<string, string>();
    let seq = 0;
    const send = (msg: unknown): void => void queueMicrotask(() => data.forEach((l) => l(JSON.stringify(msg) + '\0')));
    const emit = (method: string, params: Record<string, unknown>): void => send({ method, params, sessionId: watched });
    const run = (traffic: Traffic[]): void => {
      for (const t of traffic) {
        const requestId = `r${++seq}`;
        if (t.postData !== undefined) posts.set(requestId, t.postData);
        emit('Network.requestWillBeSent', { requestId, request: t.request });
        if (!t.response) continue;
        bodies.set(requestId, t.response.body);
        emit('Network.responseReceived', { requestId, type: t.type ?? 'Fetch', response: { url: t.request.url, status: t.response.status, mimeType: t.response.mimeType } });
        emit('Network.loadingFinished', { requestId });
      }
    };
    const close = (): void => {
      if (this.closed) return;
      this.closed = true;
      exit.forEach((l) => l());
    };
    return {
      write: (chunk) => {
        for (const raw of chunk.split('\0').filter(Boolean)) {
          const m = JSON.parse(raw) as { id: number; method: string; sessionId?: string; params?: Record<string, unknown> };
          this.calls.push(m.method);
          const reply = (result: unknown): void => send({ id: m.id, result });
          if (m.method === 'Target.getTargets') reply({ targetInfos: [{ type: 'page', targetId: 't1', url: LINK }] });
          else if (m.method === 'Target.attachToTarget') reply({ sessionId: `s${++sessions}` });
          else if (m.method === 'Network.enable') {
            watched = m.sessionId ?? '';
            reply({});
            run(this.play.onEnable);
          } else if (m.method === 'Page.navigate') {
            reply({});
            run(this.play.onNavigate);
          } else if (m.method === 'Network.getResponseBody') reply({ body: bodies.get(String(m.params?.requestId)) ?? '', base64Encoded: false });
          else if (m.method === 'Network.getRequestPostData') reply({ postData: posts.get(String(m.params?.requestId)) ?? '' });
          else if (m.method === 'Runtime.evaluate') reply({ result: { value: { at: this.play.accessToken ?? 'ACCESS-TOKEN-xyz', rt: 'REFRESH-TOKEN-abc', exp: String(NOW0 + 3_600_000) } } });
          else if (m.method === 'Browser.close') {
            reply({});
            queueMicrotask(close);
          } else reply({});
        }
      },
      onData: (l) => void data.push(l),
      onExit: (l) => void exit.push(l),
      kill: close,
    };
  }
}

const tokenPost: Traffic = {
  request: { url: 'https://sso.example.test/oidc/token', method: 'POST', hasPostData: true, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
  postData: 'grant_type=authorization_code&client_id=portal-ui&code=CODE-SECRET&code_verifier=VERIFIER-SECRET',
  response: { status: 200, mimeType: 'application/json', body: '{"access_token":"ACCESS-TOKEN-xyz","refresh_token":"REFRESH-TOKEN-abc","expires_in":3600}' },
};
const page: Traffic = { request: { url: LINK, method: 'GET' }, type: 'Document', response: { status: 200, mimeType: 'text/html', body: '<!doctype html><html></html>' } };
const me: Traffic = { request: { url: `${ORIGIN}/api/me`, method: 'GET' }, response: { status: 200, mimeType: 'application/json', body: '{"name":"me"}' } };
const budget: Traffic = { request: { url: `${ORIGIN}/api/copilot/budget`, method: 'GET' }, response: { status: 200, mimeType: 'application/json', body: BUDGET } };

function settings(b: BrowserLauncher, traces: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-discovery-'));
  return {
    launcher: b,
    env: { JOBS_SERVICENOW_BROWSER: 'chrome', JOBS_DEVPORTAL_BROWSERPROFILE: path.join(dir, 'profile') },
    origin: () => '',
    loginPath: () => '/',
    trace: (l: string) => void traces.push(l),
  };
}

const clock = () => {
  let t = NOW0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms), pollMs: 200 };
};

test('discovery: the page is opened with the sign-in, the budget answer gives budgetPath, the token request gives tokenUrl and clientId; no secret is traced or reported', async () => {
  const b = new PortalBrowser({ onEnable: [page, tokenPost, me, budget], onNavigate: [] });
  const traces: string[] = [];
  const { report, tokens } = await runPortalDiscovery(settings(b, traces), LINK, clock());
  assert.deepEqual(report, {
    found: true,
    opened: true,
    signedIn: true,
    origin: ORIGIN,
    loginPath: '/do-it-yourself/copilot?tab=budget',
    link: LINK,
    budgetPath: '/api/copilot/budget',
    tokenUrl: 'https://sso.example.test/oidc/token',
    clientId: 'portal-ui',
    budget: { limit: 30, consumed: 17.5, remaining: 12.5, resetAt: '2026-12-01T00:00:00Z' },
  });
  assert.equal((tokens as PortalTokens).accessToken, 'ACCESS-TOKEN-xyz', 'the tokens come back apart, for the sign-in store');
  assert.ok(!b.calls.includes('Page.navigate'), 'the first reads were seen: the page is not opened again');
  assert.ok(b.closed, 'the browser is closed');
  const said = JSON.stringify([traces, report]);
  for (const secret of ['CODE-SECRET', 'VERIFIER-SECRET', 'ACCESS-TOKEN-xyz', 'REFRESH-TOKEN-abc']) assert.ok(!said.includes(secret), `leaked ${secret}`);
});

test('discovery: the first reads went before the traffic was watched: the page is opened again; the client id comes from the access token', async () => {
  const b = new PortalBrowser({ onEnable: [], onNavigate: [page, budget], accessToken: jwt({ azp: 'portal-ui' }) });
  const { report } = await runPortalDiscovery(settings(b, []), LINK, clock());
  assert.ok(b.calls.includes('Page.navigate'));
  assert.equal(report.found, true);
  assert.equal(report.budgetPath, '/api/copilot/budget');
  assert.equal(report.clientId, 'portal-ui');
  assert.equal(report.tokenUrl, undefined, 'not seen: left unset, never guessed');
});

test('discovery: no budget answer within the wait says exactly that and keeps what was learned', async () => {
  const b = new PortalBrowser({ onEnable: [page, tokenPost, me], onNavigate: [me] });
  const { report, tokens } = await runPortalDiscovery(settings(b, []), LINK, { ...clock(), waitMs: 20_000 });
  assert.equal(report.found, false);
  assert.equal(report.signedIn, true);
  assert.equal(report.tokenUrl, 'https://sso.example.test/oidc/token');
  assert.equal(report.clientId, 'portal-ui');
  assert.equal(report.budgetPath, undefined);
  assert.match(report.problem!, /signed in, but no answer with the budget figures \(budgetLimit, consumedAmount, remainingAmount\) came back within 20 seconds/);
  assert.ok(tokens, 'the sign-in still counts');
});

test('discovery: a bad link opens nothing', async () => {
  const b = new PortalBrowser({ onEnable: [], onNavigate: [] });
  const { report } = await runPortalDiscovery(settings(b, []), 'not a link at all', clock());
  assert.equal(report.opened, false);
  assert.ok(report.problem);
  assert.deepEqual(b.calls, []);
});

/** VS Code's Playwright `page`, played: `goto` sends the traffic through the `request` and `response` listeners. */
function playwrightPage(traffic: Traffic[], accessToken = 'ACCESS-TOKEN-xyz') {
  const listeners: Record<string, ((x: unknown) => void)[]> = { request: [], response: [] };
  const calls: string[] = [];
  return {
    calls,
    page: {
      waitForFunction: async () => true,
      waitForTimeout: async () => undefined,
      evaluate: async () => ({ at: accessToken, rt: 'REFRESH-TOKEN-abc', exp: String(NOW0 + 3_600_000) }),
      on: (event: string, l: (x: unknown) => void) => void listeners[event]!.push(l),
      off: (event: string, l: (x: unknown) => void) => void (listeners[event] = listeners[event]!.filter((x) => x !== l)),
      goto: async (url: string) => {
        calls.push(`goto ${url}`);
        for (const t of traffic) {
          const request = { url: () => t.request.url, method: () => t.request.method, postData: () => t.postData ?? null, resourceType: () => (t.type ?? 'Fetch').toLowerCase() };
          listeners.request!.forEach((l) => l(request));
          if (!t.response) continue;
          const r = t.response;
          listeners.response!.forEach((l) => l({ status: () => r.status, url: () => t.request.url, request: () => request, headers: () => ({ 'content-type': r.mimeType }), text: async () => r.body }));
        }
      },
      fill: () => assert.fail('never types'),
      type: () => assert.fail('never types'),
    },
  };
}

/** An integrated browser that runs the capture code as VS Code does (a fresh vm context, `page` given). */
class PlayedEmbedded implements EmbeddedSignIn {
  constructor(private readonly page: unknown) {}
  available(): boolean {
    return true;
  }
  unavailableReason(): string {
    return '';
  }
  async signIn<T>(target: SignInTarget<T>): Promise<SignInOutcome<T>> {
    const fn = vm.compileFunction(`return (async (page) => { ${target.captureCode} })(page)`, ['page'], { parsingContext: vm.createContext() }) as (p: unknown) => Promise<unknown>;
    const value = target.parse(JSON.parse(JSON.stringify(await fn(this.page))));
    return value === undefined ? { ok: false, reason: 'timeout' } : { ok: true, value };
  }
}

test('Discovery in VS Code\'s browser: once signed in, the page is opened again and watched; budgetPath and clientId come from what it saw; no token body is kept or reported', async () => {
  const config: Traffic = { request: { url: 'https://sso.example.test/.well-known/openid-configuration', method: 'GET' }, response: { status: 200, mimeType: 'application/json', body: JSON.stringify({ issuer: 'https://sso.example.test', token_endpoint: 'https://sso.example.test/oidc/token' }) } };
  const played = playwrightPage([page, config, tokenPost, me, budget], jwt({ azp: 'portal-ui' }));
  const b = new PortalBrowser({ onEnable: [], onNavigate: [] });
  const traces: string[] = [];
  const { report, tokens } = await runPortalDiscovery({ ...settings(b, traces), embedded: new PlayedEmbedded(played.page) }, LINK, clock());
  assert.deepEqual(played.calls, [`goto ${LINK}`]);
  assert.equal(report.found, true);
  assert.equal(report.budgetPath, '/api/copilot/budget');
  assert.equal(report.tokenUrl, 'https://sso.example.test/oidc/token');
  assert.equal(report.clientId, 'portal-ui');
  assert.ok(tokens, 'the tokens come back apart, for the sign-in store');
  assert.deepEqual(b.calls, [], "J.O.B.S's own browser is not started");
  const said = JSON.stringify([traces, report]);
  for (const secret of ['CODE-SECRET', 'VERIFIER-SECRET', 'REFRESH-TOKEN-abc']) assert.ok(!said.includes(secret), `leaked ${secret}`);
});

test('Discovery in VS Code\'s browser: the token request in the capture keeps only grant_type and client_id', async () => {
  const t = discoveryTarget(ORIGIN, '/x', LINK, 0, () => NOW0);
  const played = playwrightPage([tokenPost]);
  const fn = vm.compileFunction(`return (async (page) => { ${t.captureCode} })(page)`, ['page'], { parsingContext: vm.createContext() }) as (p: unknown) => Promise<unknown>;
  const v = t.parse(JSON.parse(JSON.stringify(await fn(played.page))));
  assert.deepEqual(v?.posts, [{ url: 'https://sso.example.test/oidc/token', body: 'grant_type=authorization_code&client_id=portal-ui' }]);
  assert.deepEqual(v?.answers, [], 'the token answer (it carries tokens) is not kept');
});
