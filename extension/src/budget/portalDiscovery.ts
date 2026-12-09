// "Find my budget". The person gives the link of the portal page where they see their budget (like
// https://portal.example.test/copilot?tab=budget): a web page, not the budget data. J.O.B.S splits it into the portal's origin and the page
// (`loginPath`), opens the page for the person to sign in (portalLogin.ts), and watches the page's own network traffic. in VS Code's
// integrated browser (`discoveryTarget`: once signed in, the page is opened again and its answers are collected by Playwright), else in
// J.O.B.S's own window (CDP `Network.*` on a session that stays attached from the start):
//   - the JSON answer whose body `parseBudget` accepts (budgetLimit, consumedAmount, remainingAmount...) gives `budgetPath`;
//   - the sign-in's token request (a POST with a `grant_type`, form or JSON body) gives `tokenUrl` and its `client_id` gives `clientId`; failing
//     that, the OIDC discovery document's `token_endpoint`, the authorize redirect's `client_id`, or the access token's `azp` claim.
// When the budget answer is not seen within the wait, it says exactly that and keeps what was learned. Nothing secret is kept or traced: a request
// body is read for `grant_type` and `client_id` only, the tokens stay where the sign-in keeps them (SecretStorage), and a trace names paths only.
// `vscode`-free; the browser is injected through the sign-in's launcher.

import { signInFailureText, type SignInTarget } from '../browser/embeddedSignIn.js';
import { parseBudget, type PortalBudget, type PortalTokens } from './portal.js';
import { PORTAL_SERVICE, portalFailureText, runPortalLogin, TOKEN_PROBE, TOKEN_READY, tokensFrom, type PortalLoginExtras, type PortalLoginSettings, type PortalPage } from './portalLogin.js';

export type PageLink = { ok: true; origin: string; loginPath: string; url: string } | { ok: false; error: string };

/** The page link split into the portal's origin and the page's path (with its query and fragment). A link without a scheme is taken as https. */
export function splitPageLink(raw: string): PageLink {
  const t = raw.trim();
  if (!t) return { ok: false, error: 'Enter the link of the portal page where you see your budget.' };
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`);
  } catch {
    return { ok: false, error: "That is not a link. Copy it from the browser's address bar, like https://portal.example.com/copilot?tab=budget." };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, error: 'The link must start with https:// or http://' };
  if (!u.hostname) return { ok: false, error: "That is not a link. Copy it from the browser's address bar." };
  if (u.username || u.password) return { ok: false, error: 'Give the link without a user name or password in it.' };
  const loginPath = `${u.pathname || '/'}${u.search}${u.hash}`;
  return { ok: true, origin: u.origin, loginPath, url: `${u.origin}${loginPath}` };
}

const pathOnly = (p: string): string => (p.split(/[?#]/)[0] ?? '').replace(/\/+$/, '') || '/';

/** On the origin: the path with its query, or undefined when it is on another origin or not an address. */
function onOrigin(p: string, origin: string): string | undefined {
  const s = p.trim();
  if (!/^https?:\/\//i.test(s)) return `/${s.replace(/^\/+/, '')}`;
  try {
    const u = new URL(s);
    return origin && u.origin === new URL(origin).origin ? `${u.pathname}${u.search}${u.hash}` : undefined;
  } catch {
    return undefined;
  }
}

/** The saved budget endpoint is the page itself (the page path, with or without its query), not the data behind it. */
export function budgetPathIsPage(budgetPath: string, loginPath: string, origin = ''): boolean {
  if (!budgetPath.trim()) return false;
  const b = onOrigin(budgetPath, origin);
  const l = onOrigin(loginPath || '/', origin);
  return b !== undefined && l !== undefined && (b === l || pathOnly(b) === pathOnly(l));
}

const SECRET_PARAM = /token|code|secret|password|passwd|signature|sig$|session|key/i;

/** What `budgetPath` becomes for an answer at `url`: its path and query on the portal's origin, else the whole address. Never a secret-looking parameter. */
export function budgetPathFor(url: string, origin: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  for (const k of [...u.searchParams.keys()]) if (SECRET_PARAM.test(k)) u.searchParams.delete(k);
  const path = `${u.pathname}${u.search}`;
  let same = false;
  try {
    same = u.origin === new URL(origin).origin;
  } catch {
    same = false;
  }
  return same ? path : `${u.origin}${path}`;
}

/** The budget in an answer's body (text), when `parseBudget` accepts it. */
export function budgetFromBody(text: string, now: number): PortalBudget | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  return parseBudget(body, now);
}

/** Among the page's answers (address and body), the first that carries the budget, and the `budgetPath` it gives. */
export function pickBudgetAnswer(answers: readonly { url: string; body: string }[], origin: string, now: number): { budget: PortalBudget; budgetPath: string } | undefined {
  for (const a of answers) {
    const budget = budgetFromBody(a.body, now);
    const budgetPath = budget ? budgetPathFor(a.url, origin) : undefined;
    if (budget && budgetPath) return { budget, budgetPath };
  }
  return undefined;
}

export interface TokenRequestInfo {
  /** The token endpoint: the request's address without its query. */
  tokenUrl: string;
  clientId?: string;
}

/** A token request (a POST with a `grant_type`, as a form or JSON): its address and `client_id`. Nothing else of the body is kept. */
export function tokenRequestInfo(req: { url: string; method: string; body?: string; contentType?: string }): TokenRequestInfo | undefined {
  if (req.method.toUpperCase() !== 'POST' || !req.body) return undefined;
  const body = req.body.trim();
  let grant: unknown;
  let clientId: unknown;
  if ((req.contentType ?? '').toLowerCase().includes('json') || body.startsWith('{')) {
    try {
      const j = JSON.parse(body) as Record<string, unknown> | null;
      grant = j?.grant_type;
      clientId = j?.client_id;
    } catch {
      return undefined;
    }
  } else {
    const f = new URLSearchParams(body);
    grant = f.get('grant_type');
    clientId = f.get('client_id');
  }
  if (typeof grant !== 'string' || !grant) return undefined;
  let u: URL;
  try {
    u = new URL(req.url);
  } catch {
    return undefined;
  }
  const id = typeof clientId === 'string' ? clientId.trim() : '';
  return { tokenUrl: `${u.origin}${u.pathname}`, ...(id ? { clientId: id } : {}) };
}

/** The `client_id` of an OIDC authorize redirect (an address with `response_type` and `client_id`). */
export function clientIdFromAuthorizeUrl(url: string): string | undefined {
  try {
    const q = new URL(url).searchParams;
    const id = q.get('client_id')?.trim();
    return q.has('response_type') && id ? id : undefined;
  } catch {
    return undefined;
  }
}

/** The `token_endpoint` of an OIDC discovery document (a body with an issuer or an authorize endpoint too). */
export function tokenEndpointFromConfig(text: string): string | undefined {
  try {
    const j = JSON.parse(text) as Record<string, unknown> | null;
    const t = j?.token_endpoint;
    return typeof t === 'string' && /^https?:\/\//i.test(t) && (typeof j?.issuer === 'string' || typeof j?.authorization_endpoint === 'string') ? t : undefined;
  } catch {
    return undefined;
  }
}

/** The client id an access token names (`azp`, `client_id` or `appid` of a JWT). The token itself is only decoded here, never kept. */
export function clientIdFromAccessToken(token: string): string | undefined {
  const part = token.split('.')[1];
  if (!part) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as Record<string, unknown> | null;
    const id = [claims?.azp, claims?.client_id, claims?.appid].find((v) => typeof v === 'string' && /^[\w.:@/-]{1,200}$/.test(v));
    return typeof id === 'string' ? id : undefined;
  } catch {
    return undefined;
  }
}

export interface DiscoveryFound {
  budget?: PortalBudget;
  budgetPath?: string;
  tokenUrl?: string;
  clientId?: string;
  /** How many data answers were looked at. */
  answersSeen: number;
}

const MAX_BODIES = 60;
const MAX_BODY_CHARS = 512_000;

/** Watches one page's network traffic for the budget answer and the sign-in's token request. */
export class TrafficWatch {
  readonly found: DiscoveryFound = { answersSeen: 0 };
  private page: PortalPage | undefined;
  private readonly answers = new Map<string, { url: string; status: number; mimeType: string; type: string }>();
  private readonly posts = new Map<string, { url: string; contentType: string }>();
  private bodies = 0;
  private pending = 0;
  private tokenFrom: 'request' | 'config' | undefined;
  private clientFrom: 'request' | 'authorize' | undefined;

  constructor(
    private readonly origin: string,
    private readonly now: () => number,
    private readonly trace?: (line: string) => void,
  ) {}

  async attach(page: PortalPage): Promise<void> {
    this.page = page;
    page.onEvent((method, params) => this.onEvent(method, params));
    await page.send('Network.enable', { maxPostDataSize: 65_536 });
  }

  /** Waits until the budget answer is seen (true), the time is up or the browser is gone (false). */
  async waitForBudget(until: number, sleep: (ms: number) => Promise<void>, pollMs: number, closed: () => boolean): Promise<boolean> {
    while (!this.found.budget && this.now() < until && !closed()) await sleep(pollMs);
    while (this.pending > 0 && this.now() < until && !closed()) await sleep(pollMs);
    return this.found.budget !== undefined;
  }

  private track(p: Promise<unknown>): void {
    this.pending++;
    void p.catch(() => undefined).finally(() => this.pending--);
  }

  private onEvent(method: string, params: Record<string, unknown>): void {
    const id = typeof params.requestId === 'string' ? params.requestId : '';
    if (!id) return;
    if (method === 'Network.requestWillBeSent') this.onRequest(id, params);
    else if (method === 'Network.responseReceived') {
      const r = (params.response ?? {}) as { url?: unknown; status?: unknown; mimeType?: unknown };
      this.answers.set(id, { url: String(r.url ?? ''), status: Number(r.status ?? 0), mimeType: String(r.mimeType ?? ''), type: String(params.type ?? '') });
    } else if (method === 'Network.loadingFinished') this.onFinished(id);
  }

  private onRequest(id: string, params: Record<string, unknown>): void {
    const req = (params.request ?? {}) as { url?: unknown; method?: unknown; postData?: unknown; hasPostData?: unknown; headers?: Record<string, unknown>; postDataEntries?: { bytes?: unknown }[] };
    const url = typeof req.url === 'string' ? req.url : '';
    if (!url) return;
    if (this.clientFrom === undefined) {
      const c = clientIdFromAuthorizeUrl(url);
      if (c) {
        this.found.clientId = c;
        this.clientFrom = 'authorize';
      }
    }
    if (String(req.method ?? '').toUpperCase() !== 'POST' || this.tokenFrom === 'request') return;
    let path = '';
    try {
      path = new URL(url).pathname;
    } catch {
      return;
    }
    if (!/token/i.test(path)) return;
    const contentType = String(Object.entries(req.headers ?? {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '');
    const inline = typeof req.postData === 'string' ? req.postData : (req.postDataEntries ?? []).map((e) => (typeof e.bytes === 'string' ? Buffer.from(e.bytes, 'base64').toString('utf8') : '')).join('');
    if (inline) this.takeTokenRequest(url, inline, contentType);
    else if (req.hasPostData === true && this.page) {
      this.posts.set(id, { url, contentType });
      this.track(
        this.page.send('Network.getRequestPostData', { requestId: id }).then((r) => {
          const p = this.posts.get(id);
          this.posts.delete(id);
          if (p && typeof r.postData === 'string') this.takeTokenRequest(p.url, r.postData, p.contentType);
        }),
      );
    }
  }

  private takeTokenRequest(url: string, body: string, contentType: string): void {
    const info = tokenRequestInfo({ url, method: 'POST', body, contentType });
    if (!info) return;
    this.found.tokenUrl = info.tokenUrl;
    this.tokenFrom = 'request';
    if (info.clientId) {
      this.found.clientId = info.clientId;
      this.clientFrom = 'request';
    }
    this.trace?.(`[jobs-budget] discovery: the sign-in's token request is at ${info.tokenUrl}`);
  }

  private onFinished(id: string): void {
    const a = this.answers.get(id);
    this.answers.delete(id);
    if (!a || a.status !== 200 || !this.page || this.bodies >= MAX_BODIES) return;
    const data = /json/i.test(a.mimeType) || ((a.type === 'XHR' || a.type === 'Fetch') && !/html|image|font|css|javascript/i.test(a.mimeType));
    if (!data || (this.found.budget && this.tokenFrom !== undefined)) return;
    this.bodies++;
    this.track(
      this.page.send('Network.getResponseBody', { requestId: id }).then((r) => {
        const raw = typeof r.body === 'string' ? r.body : '';
        const text = r.base64Encoded === true ? Buffer.from(raw, 'base64').toString('utf8') : raw;
        if (!text || text.length > MAX_BODY_CHARS) return;
        this.found.answersSeen++;
        if (!this.found.budget) {
          const hit = pickBudgetAnswer([{ url: a.url, body: text }], this.origin, this.now());
          if (hit) {
            this.found.budget = hit.budget;
            this.found.budgetPath = hit.budgetPath;
            this.trace?.(`[jobs-budget] discovery: the budget answer is at ${hit.budgetPath.split('?')[0]}`);
            return;
          }
        }
        if (this.tokenFrom === undefined) {
          const t = tokenEndpointFromConfig(text);
          if (t) {
            this.found.tokenUrl = t;
            this.tokenFrom = 'config';
          }
        }
      }),
    );
  }
}

/** What "Find my budget" found, without a token: the page, the sign-in, the budget and the addresses learned. */
export interface PortalDiscoveryReport {
  /** The budget answer was seen. */
  found: boolean;
  /** J.O.B.S's browser opened the page. */
  opened: boolean;
  signedIn: boolean;
  origin?: string;
  loginPath?: string;
  /** The page's link, as opened. */
  link?: string;
  budgetPath?: string;
  tokenUrl?: string;
  clientId?: string;
  budget?: { limit: number; consumed: number; remaining: number; resetAt?: string };
  /** Why the budget was not found, in a sentence. */
  problem?: string;
}

export interface DiscoveryOptions {
  /** How long to wait for the budget answer once signed in (default 45 s). */
  waitMs?: number;
  /** How long to wait before opening the page again to see its first reads (default 8 s). */
  settleMs?: number;
}

/** What the integrated browser's capture brings back: the tokens, and the page's answers and token requests (nothing else of them). */
export interface CapturedTraffic {
  tokens: PortalTokens;
  answers: { url: string; body: string }[];
  /** Token requests: the address, and only `grant_type` and `client_id` of the body (as a form). */
  posts: { url: string; body: string }[];
  /** Authorize redirects seen (they carry the client id). */
  authorizeUrls: string[];
}

const MAX_CAPTURED_BODIES = 40;
const MAX_CAPTURED_CHARS = 64_000;

/**
 * "Find my budget" in VS Code's integrated browser. Once the person is signed in (the page holds an access token), the capture opens the
 * page again with its traffic watched for `waitMs`: the data answers (JSON, no token-bearing body), the token requests' `grant_type` and
 * `client_id`, and authorize redirects. It stops early once an answer looks like the budget. Runs in VS Code's Playwright sandbox: plain JS only.
 */
export function discoveryTarget(origin: string, loginPath: string, url: string, waitMs: number, now: () => number = Date.now): SignInTarget<CapturedTraffic> {
  const o = origin.replace(/\/+$/, '');
  return {
    service: PORTAL_SERVICE,
    url,
    onTarget: (u) => u === o || u.startsWith(`${o}/`) || u.startsWith(`${o}?`) || u.startsWith(`${o}#`),
    captureCode: [
      `const ready = await page.waitForFunction(${JSON.stringify(TOKEN_READY)}, null, { timeout: 15000 }).then(() => true, () => false);`,
      'if (!ready) return { signedIn: false };',
      'const answers = []; const posts = []; const authorizeUrls = []; const work = [];',
      'const field = (body, name) => { const m = new RegExp("(?:^|&)" + name + "=([^&]*)").exec(body); if (m) { try { return decodeURIComponent(m[1].replace(/\\+/g, " ")); } catch { return m[1]; } } try { const j = JSON.parse(body); return typeof j[name] === "string" ? j[name] : ""; } catch { return ""; } };',
      'const onRequest = (q) => { try { const u = q.url(); if (/[?&]client_id=/.test(u) && /[?&]response_type=/.test(u) && authorizeUrls.length < 10) authorizeUrls.push(u); if (q.method() === "POST" && /token/i.test(u.split("?")[0])) { const b = q.postData() || ""; const grant = field(b, "grant_type"); const client = field(b, "client_id"); if (grant) posts.push({ url: u, body: "grant_type=" + encodeURIComponent(grant) + (client ? "&client_id=" + encodeURIComponent(client) : "") }); } } catch {} };',
      `const onResponse = (r) => { work.push((async () => { try { if (r.status() !== 200 || answers.length >= ${MAX_CAPTURED_BODIES}) return; const type = r.request().resourceType(); const mime = r.headers()["content-type"] || ""; const data = /json/i.test(mime) || ((type === "xhr" || type === "fetch") && !/html|image|font|css|javascript/i.test(mime)); if (!data) return; const body = await r.text(); if (body.length > ${MAX_CAPTURED_CHARS} || /"(access|refresh|id)_token"\\s*:/.test(body)) return; answers.push({ url: r.url(), body }); } catch {} })()); };`,
      "page.on('request', onRequest); page.on('response', onResponse);",
      'try {',
      `  await page.goto(${JSON.stringify(url)}, { waitUntil: 'load', timeout: 30000 }).catch(() => undefined);`,
      `  const until = Date.now() + ${Math.max(0, Math.round(waitMs))};`,
      '  while (Date.now() < until && !answers.some((a) => /budgetLimit|remainingAmount|consumedAmount/.test(a.body))) { await page.waitForTimeout(500); await Promise.all(work.splice(0)); }',
      '  await Promise.all(work.splice(0));',
      "} finally { page.off('request', onRequest); page.off('response', onResponse); }",
      `const t = await page.evaluate(${JSON.stringify(TOKEN_PROBE)});`,
      'return t && t.at ? { signedIn: true, at: t.at, rt: t.rt, exp: t.exp, answers, posts, authorizeUrls } : { signedIn: false };',
    ].join('\n'),
    captureTimeoutMs: waitMs + 60_000,
    parse: (answer) => {
      const a = (answer ?? {}) as { signedIn?: unknown; at?: unknown; rt?: unknown; exp?: unknown; answers?: unknown; posts?: unknown; authorizeUrls?: unknown };
      const tokens = a.signedIn === true ? tokensFrom(a, now()) : undefined;
      if (!tokens) return undefined;
      const pairs = (v: unknown): { url: string; body: string }[] =>
        Array.isArray(v) ? v.filter((x): x is { url: string; body: string } => !!x && typeof x === 'object' && typeof (x as { url?: unknown }).url === 'string' && typeof (x as { body?: unknown }).body === 'string') : [];
      return { tokens, answers: pairs(a.answers), posts: pairs(a.posts), authorizeUrls: Array.isArray(a.authorizeUrls) ? a.authorizeUrls.filter((u): u is string => typeof u === 'string') : [] };
    },
  };
}

/** The report from what the integrated browser's capture brought back. */
export function reportFromCapture(c: CapturedTraffic, split: { origin: string; loginPath: string; url: string }, waitMs: number, now: number, trace?: (line: string) => void): PortalDiscoveryReport {
  const hit = pickBudgetAnswer(c.answers, split.origin, now);
  const fromPost = c.posts.map((p) => tokenRequestInfo({ url: p.url, method: 'POST', body: p.body })).find((i) => i !== undefined);
  const tokenUrl = fromPost?.tokenUrl ?? c.answers.map((a) => tokenEndpointFromConfig(a.body)).find((t) => t !== undefined);
  const clientId = fromPost?.clientId ?? c.authorizeUrls.map(clientIdFromAuthorizeUrl).find((id) => id !== undefined) ?? clientIdFromAccessToken(c.tokens.accessToken);
  if (hit) trace?.(`[jobs-budget] discovery: the budget answer is at ${hit.budgetPath.split('?')[0]}`);
  const report: PortalDiscoveryReport = {
    found: hit !== undefined,
    opened: true,
    signedIn: true,
    origin: split.origin,
    loginPath: split.loginPath,
    link: split.url,
    ...(hit ? { budgetPath: hit.budgetPath } : {}),
    ...(tokenUrl ? { tokenUrl } : {}),
    ...(clientId ? { clientId } : {}),
  };
  if (hit) report.budget = { limit: hit.budget.limit, consumed: hit.budget.consumed, remaining: hit.budget.remaining, ...(hit.budget.resetAt ? { resetAt: hit.budget.resetAt } : {}) };
  else report.problem = `J.O.B.S opened ${split.url} and you signed in, but no answer with the budget figures (budgetLimit, consumedAmount, remainingAmount) came back within ${Math.round(waitMs / 1000)} seconds (${c.answers.length} data ${c.answers.length === 1 ? 'answer' : 'answers'} looked at).`;
  return report;
}

/** Opens the page with the sign-in, watches its traffic, and reports. The tokens (for the sign-in's store) come back apart from the report. */
export async function runPortalDiscovery(s: PortalLoginSettings, link: string, o: DiscoveryOptions & Pick<PortalLoginExtras, 'now' | 'sleep' | 'pollMs'> = {}): Promise<{ report: PortalDiscoveryReport; tokens?: PortalTokens }> {
  const split = splitPageLink(link);
  if (!split.ok) return { report: { found: false, opened: false, signedIn: false, problem: split.error } };
  const now = o.now ?? Date.now;
  // VS Code's integrated browser when its tools are there: the person signs in in its tab, the capture watches the page's answers.
  if (s.embedded?.available()) {
    const waitMs = o.waitMs ?? 45_000;
    const r = await s.embedded.signIn(discoveryTarget(split.origin, split.loginPath, split.url, waitMs, now));
    const base = { origin: split.origin, loginPath: split.loginPath, link: split.url };
    if (!r.ok) return { report: { found: false, opened: r.reason !== 'unavailable' && r.reason !== 'failed', signedIn: false, ...base, problem: signInFailureText(PORTAL_SERVICE, r) } };
    return { report: reportFromCapture(r.value, split, waitMs, now(), s.trace), tokens: r.value.tokens };
  }
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = o.pollMs ?? 500;
  const waitMs = o.waitMs ?? 45_000;
  const watch = new TrafficWatch(split.origin, now, s.trace);
  let page: PortalPage | undefined;
  let closed = false;
  const base = { origin: split.origin, loginPath: split.loginPath, link: split.url };
  const out = await runPortalLogin(
    { ...s, origin: () => split.origin, loginPath: () => split.loginPath },
    {
      watch: async (p) => {
        page = p;
        await watch.attach(p);
      },
      afterSignIn: async () => {
        const until = now() + waitMs;
        const isClosed = (): boolean => closed;
        if (await watch.waitForBudget(Math.min(until, now() + (o.settleMs ?? 8000)), sleep, pollMs, isClosed)) return;
        // The page's first reads may have gone before the traffic was watched: open it again, now watched.
        await page?.send('Page.navigate', { url: split.url }).catch(() => (closed = true));
        await watch.waitForBudget(until, sleep, pollMs, isClosed);
      },
      ...(o.now ? { now: o.now } : {}),
      ...(o.sleep ? { sleep: o.sleep } : {}),
      ...(o.pollMs !== undefined ? { pollMs: o.pollMs } : {}),
    },
  );
  const f = watch.found;
  const learned = {
    ...(f.budgetPath ? { budgetPath: f.budgetPath } : {}),
    ...(f.tokenUrl ? { tokenUrl: f.tokenUrl } : {}),
  };
  if (!out.ok) {
    const opened = out.reason !== 'not-configured' && out.reason !== 'no-browser';
    return { report: { found: false, opened, signedIn: false, ...base, ...learned, ...(f.clientId ? { clientId: f.clientId } : {}), problem: portalFailureText(out) } };
  }
  const clientId = f.clientId ?? clientIdFromAccessToken(out.tokens.accessToken);
  const report: PortalDiscoveryReport = { found: f.budget !== undefined, opened: true, signedIn: true, ...base, ...learned, ...(clientId ? { clientId } : {}) };
  if (f.budget) report.budget = { limit: f.budget.limit, consumed: f.budget.consumed, remaining: f.budget.remaining, ...(f.budget.resetAt ? { resetAt: f.budget.resetAt } : {}) };
  else report.problem = `J.O.B.S opened ${split.url} and you signed in, but no answer with the budget figures (budgetLimit, consumedAmount, remainingAmount) came back within ${Math.round(waitMs / 1000)} seconds (${f.answersSeen} data ${f.answersSeen === 1 ? 'answer' : 'answers'} looked at).`;
  return { report, tokens: out.tokens };
}

/** The host's "Find my budget" (vscodePortal.ts sets it while the budget hub runs; the wizard calls it). */
export type PortalDiscoverer = (link: string) => Promise<PortalDiscoveryReport>;

let discoverer: PortalDiscoverer | undefined;

export function setPortalDiscoverer(d: PortalDiscoverer | undefined): void {
  discoverer = d;
}

export function portalDiscoverer(): PortalDiscoverer | undefined {
  return discoverer;
}
