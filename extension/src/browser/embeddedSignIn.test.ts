// The integrated-browser sign-in listener (embeddedSignIn.ts) over a fake browser port: it opens the page, looks at its address
// every poll, captures once the page is on the service, and ends on sign-in, timeout, cancel or a closed tab. It never types. The tool-answer
// parsers read VS Code's browser tools' text.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as vm from 'node:vm';
import { openOrRecover, pageIdFrom, pageRowsFrom, resolveBrowserTools, runAnswerFrom, similarPageId, urlFromSummary, waitForSignIn, wrapCapture, type EmbeddedBrowserPort, type PageRow, type SignInTarget } from './embeddedSignIn.js';

const SSO = 'https://sso.example.test/login';
const HOME = 'https://svc.example.test/home';

/** The page shows the company sign-in for `signInAfter` looks, then the service. Each capture answers from `answers` (the last one repeats). */
class FakeBrowser implements EmbeddedBrowserPort {
  readonly opened: string[] = [];
  readonly code: string[] = [];
  readonly closed: string[] = [];
  looks = 0;
  reveal?: (pageId: string) => Promise<void>;
  constructor(readonly o: { signInAfter?: number; answers?: unknown[]; goneAfter?: number } = {}) {}
  async open(url: string): Promise<string> {
    this.opened.push(url);
    return 'page-1';
  }
  async location(): Promise<string | undefined> {
    this.looks++;
    if (this.o.goneAfter !== undefined && this.looks > this.o.goneAfter) return undefined;
    return this.looks > (this.o.signInAfter ?? 0) ? HOME : SSO;
  }
  async evaluate(_pageId: string, code: string): Promise<string> {
    this.code.push(code);
    const answers = this.o.answers ?? [{ signedIn: true, v: 'captured' }];
    return JSON.stringify(answers[Math.min(this.code.length - 1, answers.length - 1)]);
  }
  async close(pageId: string): Promise<void> {
    this.closed.push(pageId);
  }
}

const target: SignInTarget<string> = {
  service: 'the service',
  url: 'https://svc.example.test/start',
  onTarget: (u) => u.startsWith('https://svc.example.test/'),
  captureCode: 'return { signedIn: true, v: "captured" };',
  parse: (a) => ((a as { signedIn?: boolean; v?: string } | undefined)?.signedIn ? (a as { v: string }).v : undefined),
};

const clock = () => {
  let t = 0;
  const sleeps: number[] = [];
  return { now: () => t, sleep: async (ms: number) => void (sleeps.push(ms), (t += ms)), sleeps };
};

test('the SSO cookie holds: the page is on the service at the first look, so the capture runs at once and nothing is waited for', async () => {
  const b = new FakeBrowser();
  const c = clock();
  const r = await waitForSignIn(b, target, c);
  assert.deepEqual(r, { ok: true, value: 'captured' });
  assert.deepEqual(b.opened, [target.url]);
  assert.deepEqual(c.sleeps, []);
  assert.equal(b.code.length, 1);
});

test('the person signs in after a few polls (every 2 s): the listener captures on the first look at the service', async () => {
  const b = new FakeBrowser({ signInAfter: 4 });
  const c = clock();
  const stages: string[] = [];
  const r = await waitForSignIn(b, target, { ...c, progress: (s) => stages.push(s) });
  assert.equal(r.ok, true);
  assert.deepEqual(c.sleeps, [2000, 2000, 2000, 2000]);
  assert.equal(b.code.length, 1, 'no code runs while the company sign-in shows');
  assert.deepEqual([...new Set(stages)], ['opening', 'waiting', 'checking', 'signed-in']);
});

test('on the service but not signed in yet: the capture is tried again on the same address only after the recheck time', async () => {
  const b = new FakeBrowser({ answers: [{ signedIn: false }, { signedIn: false }, { signedIn: true, v: 'captured' }] });
  const c = clock();
  const r = await waitForSignIn(b, target, { ...c, recheckMs: 10_000 });
  assert.equal(r.ok, true);
  assert.equal(b.code.length, 3);
  assert.equal(c.now(), 20_000, 'one capture per 10 s on an unchanged address');
});

test('nobody signs in: "timeout" after the wait (5 minutes by default), and the tab is closed', async () => {
  const b = new FakeBrowser({ signInAfter: Infinity });
  const c = clock();
  const r = await waitForSignIn(b, target, c);
  assert.deepEqual(r, { ok: false, reason: 'timeout' });
  assert.equal(c.now(), 5 * 60_000);
  assert.deepEqual(b.closed, ['page-1']);
  assert.equal(b.code.length, 0);
});

test('cancelled: the wait stops at the next poll', async () => {
  const b = new FakeBrowser({ signInAfter: Infinity });
  const c = clock();
  const r = await waitForSignIn(b, target, { ...c, cancelled: () => b.looks >= 3 });
  assert.deepEqual(r, { ok: false, reason: 'cancelled' });
  assert.equal(b.looks, 3);
});

test('the tab is closed by the person: "closed" after a few failed looks', async () => {
  const b = new FakeBrowser({ signInAfter: Infinity, goneAfter: 2 });
  const r = await waitForSignIn(b, target, clock());
  assert.deepEqual(r, { ok: false, reason: 'closed' });
});

test('the tab cannot be opened (the open was declined): "failed" with the reason', async () => {
  const b = new FakeBrowser();
  b.open = async () => {
    throw new Error('Canceled');
  };
  const r = await waitForSignIn(b, target, clock());
  assert.equal(r.ok, false);
  assert.match(!r.ok ? (r.detail ?? '') : '', /could not be opened: Canceled/);
});

test('never types: the only code run is the capture; it no longer closes the tab itself, J.O.B.S closes its tab once the answer is in', async () => {
  const b = new FakeBrowser({ signInAfter: 2 });
  assert.deepEqual(await waitForSignIn(b, target, clock()), { ok: true, value: 'captured' });
  assert.deepEqual(b.code, [wrapCapture(target.captureCode, 'svc.example.test')]);
  // the tab moved to another site between the look at its address and the read: nothing on that page is read
  const read = async (at: string): Promise<unknown> => (vm.compileFunction(`return (async (page) => { ${b.code[0]} })(page)`, ['page'], { parsingContext: vm.createContext() }) as (p: unknown) => Promise<unknown>)({ url: () => at });
  assert.deepEqual(JSON.parse(JSON.stringify(await read('https://svc.example.test/home'))), { signedIn: true, v: 'captured' });
  assert.deepEqual(JSON.parse(JSON.stringify(await read('https://user@other.example/?x=https://svc.example.test/'))), { signedIn: false });
  assert.deepEqual(JSON.parse(JSON.stringify(await read('https://svc.example.test.evil.example/home'))), { signedIn: false });
  for (const c of b.code) assert.doesNotMatch(c, /\.fill\(|\.type\(|keyboard|insertText|press\(/);
  // The in-page delayed close made VS Code's run tool answer with an error, so an SSO that signed the person in by itself ended as "closed"
  assert.doesNotMatch(b.code[0]!, /page\.close\(\)|waitForTimeout/);
  assert.deepEqual(b.closed, ['page-1']);
});

test('While the company SSO holds, the new tab signs in during the quiet time and the person is never asked', async () => {
  const b = new FakeBrowser({ signInAfter: 3 });
  const revealed: string[] = [];
  b.reveal = async (id) => void revealed.push(id);
  let prompted = 0;
  const r = await waitForSignIn(b, target, { ...clock(), quietMs: 20_000, prompted: () => prompted++ });
  assert.deepEqual(r, { ok: true, value: 'captured' });
  assert.deepEqual(revealed, []);
  assert.equal(prompted, 0);
});

test('The SSO did not sign in within the quiet time: the tab is brought forward and the person asked, once, with the full time to sign in', async () => {
  const b = new FakeBrowser({ signInAfter: 20 });
  const revealed: string[] = [];
  b.reveal = async (id) => void revealed.push(id);
  let prompted = 0;
  const c = clock();
  const r = await waitForSignIn(b, target, { ...c, quietMs: 10_000, timeoutMs: 60_000, prompted: () => prompted++ });
  assert.equal(r.ok, true, 'signed in at 40 s: past the quiet 10 s, within the 60 s the person has after being asked');
  assert.deepEqual(revealed, ['page-1']);
  assert.equal(prompted, 1);
});

test('A quiet-only try (another service just signed in) never shows anything; not signed in within the quiet time, it closes its tab and ends as timeout', async () => {
  const b = new FakeBrowser({ signInAfter: 1_000_000 });
  const revealed: string[] = [];
  b.reveal = async (id) => void revealed.push(id);
  let prompted = 0;
  const r = await waitForSignIn(b, target, { ...clock(), quietMs: 10_000, quietOnly: true, prompted: () => prompted++ });
  assert.deepEqual(r, { ok: false, reason: 'timeout' });
  assert.deepEqual(revealed, []);
  assert.equal(prompted, 0);
  assert.deepEqual(b.closed, ['page-1']);
  const quick = new FakeBrowser({ signInAfter: 1 });
  assert.deepEqual(await waitForSignIn(quick, target, { ...clock(), quietMs: 10_000, quietOnly: true }), { ok: true, value: 'captured' });
});

test('VS Code\'s browser tools are found by id, by reference name or by a prefixed id; one missing means none', () => {
  assert.deepEqual(resolveBrowserTools([{ name: 'open_browser_page' }, { name: 'read_page' }, { name: 'run_playwright_code' }, { name: 'other' }]), { open: 'open_browser_page', read: 'read_page', run: 'run_playwright_code' });
  assert.deepEqual(resolveBrowserTools([{ name: 'openBrowserPage' }, { name: 'readPage' }, { name: 'vscode_run_playwright_code' }]), { open: 'openBrowserPage', read: 'readPage', run: 'vscode_run_playwright_code' });
  assert.equal(resolveBrowserTools([{ name: 'open_browser_page' }, { name: 'read_page' }]), undefined);
  assert.equal(resolveBrowserTools([]), undefined);
  // Another extension's tool is never taken for VS Code's, by its ending or by a tag
  const two = [{ name: 'open_browser_page' }, { name: 'read_page' }];
  assert.equal(resolveBrowserTools([...two, { name: 'acme_run_playwright_code' }]), undefined);
  const tagged = { name: 'acme_helper', tags: ['run_playwright_code'] };
  assert.equal(resolveBrowserTools([...two, tagged]), undefined);
});

test('the tools\' answers: the page id, the address in a summary, a result, a deferred run, an error', () => {
  assert.equal(pageIdFrom('Page ID: 6f1c2a9e-0b7d-4c1e-9a55-2f3e4d5c6b7a\n\nSummary:\n'), '6f1c2a9e-0b7d-4c1e-9a55-2f3e4d5c6b7a');
  assert.equal(pageIdFrom('- [6f1c2a9e-0b7d-4c1e-9a55-2f3e4d5c6b7a] Sign in (https://sso.example.test) (visible)'), '6f1c2a9e-0b7d-4c1e-9a55-2f3e4d5c6b7a');
  assert.equal(pageIdFrom('Page opened successfully.'), undefined);
  assert.equal(urlFromSummary('Page Title: Sign in\nURL: https://sso.example.test/login?x=1\nSnapshot: <unchanged>'), 'https://sso.example.test/login?x=1');
  assert.equal(urlFromSummary('No page summary available.'), undefined);
  assert.deepEqual(runAnswerFrom(['Result: {"signedIn":true}', 'Page Title: x\nURL: https://a/']), { kind: 'result', json: '{"signedIn":true}' });
  assert.deepEqual(runAnswerFrom(['[deferredResultId=abc-1] The code has not finished executing yet.', 'URL: https://a/']), { kind: 'deferred', id: 'abc-1' });
  assert.deepEqual(runAnswerFrom(['Code execution failed: boom']), { kind: 'error', message: 'Code execution failed: boom' });
  assert.equal(runAnswerFrom(['Page Title: x\nURL: https://a/']).kind, 'error');
});

test('The tab is revealed once it is open (VS Code opens it without focus), before the person is waited on', async () => {
  const b = new FakeBrowser({ signInAfter: 1 });
  const order: string[] = [];
  b.reveal = async (id: string) => void order.push(`reveal ${id} after ${b.looks} looks`);
  const r = await waitForSignIn(b, target, clock());
  assert.equal(r.ok, true);
  assert.deepEqual(order, ['reveal page-1 after 0 looks']);
  const failing = new FakeBrowser();
  failing.reveal = async () => {
    throw new Error('no editor');
  };
  assert.equal((await waitForSignIn(failing, target, clock())).ok, true, 'a reveal that fails does not stop the sign-in');
});

const ID_A = '11111111-2222-4333-8444-555555555555';
const ID_B = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const ABORT = "ERR_ABORTED (-3) loading 'https://sso.example.test/authorize?redirect_uri=https%3A%2F%2Fsvc.example.test%2Fstart'";

test('An SSO bounce cuts the first load short (ERR_ABORTED): the open tab is found again in the list of tabs on that address, the newest on its host', async () => {
  const calls: boolean[] = [];
  const sleeps: number[] = [];
  const list = `At least one similar page is already open:\n- [${ID_A}] Old (https://svc.example.test/old) (not visible)\n- [${ID_B}] Portal (https://svc.example.test/start) (active)\n- [${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}] Blank (about:blank) (not visible)\n\nUse an existing page or pass \`forceNew: true\` to open a new one.`;
  const id = await openOrRecover(
    async (forceNew) => {
      calls.push(forceNew);
      if (forceNew) throw new Error(ABORT);
      return list;
    },
    target.url,
    { sleep: async (ms) => void sleeps.push(ms) },
  );
  assert.equal(id, ID_B);
  assert.deepEqual(calls, [true, false], 'asked once more, without forceNew (no second tab)');
  assert.deepEqual(sleeps, [1500], 'after the bounce settles');
});

test('Open answers: a page id, a timed-out load that names its page, another error as it is, and a lost tab said in words', async () => {
  assert.equal(await openOrRecover(async () => `Page ID: ${ID_A}\n\nSummary:\n`, target.url), ID_A);
  const timedOut = await openOrRecover(async () => {
    throw new Error(`Navigation to https://svc.example.test/start timed out after 10000 ms. The page (ID: ${ID_A}) is open and can be reused.`);
  }, target.url);
  assert.equal(timedOut, ID_A);
  await assert.rejects(openOrRecover(async () => { throw new Error('Canceled'); }, target.url), /Canceled/);
  await assert.rejects(
    openOrRecover(async (forceNew) => { if (forceNew) throw new Error(ABORT); return 'No browser pages are currently open.'; }, target.url, { sleep: async () => undefined }),
    /ERR_ABORTED[\s\S]*could not be found again/,
  );
  assert.equal(await openOrRecover(async (forceNew) => { if (forceNew) throw new Error(ABORT); return `Page ID: ${ID_B}\n`; }, target.url, { sleep: async () => undefined }), ID_B, 'nothing similar was open: the new tab is used');
});

// ---- A sign-in reuses the tab it already opened ----------------------------------

const ID_C = 'cccccccc-dddd-4eee-8fff-000000000000';

test('With the page list, an SSO bounce is recovered from the tab that was not there before: the open tool is called ONCE (one tab, one "Allow?")', async () => {
  const calls: boolean[] = [];
  let open: PageRow[] = [{ id: ID_A, url: 'https://other.example.test/' }];
  const id = await openOrRecover(
    async (forceNew) => {
      calls.push(forceNew);
      open = [...open, { id: ID_B, url: 'https://sso.example.test/authorize?x=1' }];
      throw new Error(ABORT);
    },
    target.url,
    { sleep: async () => undefined, list: async () => open },
  );
  assert.equal(id, ID_B, 'the new tab, although it is on the company sign-in now');
  assert.deepEqual(calls, [true], 'never asked again without forceNew (that opened a second tab)');
  await assert.rejects(openOrRecover(async () => { throw new Error(ABORT); }, target.url, { sleep: async () => undefined, list: async () => open }), /could not be found again/, 'no new tab: said, nothing else is opened');
  const twoNew = [{ id: ID_C, url: 'https://budget.example.test/x' }, { id: ID_B, url: 'https://svc.example.test/start' }];
  let seen: PageRow[] = [];
  assert.equal(await openOrRecover(async () => { seen = twoNew; throw new Error(ABORT); }, target.url, { sleep: async () => undefined, list: async () => seen }), ID_B, 'two new tabs (another sign-in): the one on this service');
  let failing = true;
  const fallback = await openOrRecover(async (forceNew) => { if (forceNew) throw new Error(ABORT); return `- [${ID_A}] x (https://svc.example.test/start)`; }, target.url, { sleep: async () => undefined, list: async () => { if (failing) throw new Error('no list tool'); return []; } });
  failing = false;
  assert.equal(fallback, ID_A, 'a VS Code without the page list: the open tool\'s own answer, as before');
});

test('The open tool\'s fallback never takes another service\'s tab (the budget tab closed itself and the ServiceNow wait ended as "closed")', () => {
  const list = `- [${ID_A}] Budget (https://budget.example.test/) (visible)\n- [${ID_C}] Blank (about:blank) (not visible)`;
  assert.equal(similarPageId(list, target.url, { sameHostOnly: true }), undefined);
  assert.deepEqual(pageRowsFrom(list), [{ id: ID_A, url: 'https://budget.example.test/' }, { id: ID_C, url: 'about:blank' }]);
});

class ListingBrowser extends FakeBrowser {
  constructor(readonly rows: PageRow[], o: ConstructorParameters<typeof FakeBrowser>[0] = {}) {
    super(o);
  }
  async pages(): Promise<PageRow[]> {
    return this.rows;
  }
}

test('The tab is still in the page list but the read tool cannot find it: "unreadable", not "closed"', async () => {
  const b = new ListingBrowser([{ id: 'page-1', url: SSO }], { signInAfter: Infinity, goneAfter: 0 });
  assert.deepEqual(await waitForSignIn(b, target, clock()), { ok: false, reason: 'unreadable' });
  b.rows.length = 0;
  assert.deepEqual(await waitForSignIn(b, target, clock()), { ok: false, reason: 'closed' }, 'gone from the page list too: closed');
});

test('A sign-in goes on in the tab it used last time (still open on the company sign-in) or a tab already on the service: nothing is opened, the tab is focused', async () => {
  const kept = new ListingBrowser([{ id: ID_A, url: SSO }]);
  const revealed: string[] = [];
  kept.reveal = async (id) => void revealed.push(id);
  const told: string[] = [];
  assert.equal((await waitForSignIn(kept, target, { ...clock(), reuse: ID_A, onPage: (id) => told.push(id) })).ok, true);
  assert.deepEqual(kept.opened, [], 'no new tab');
  assert.deepEqual(revealed, [ID_A]);
  assert.deepEqual(told, [ID_A]);
  const onService = new ListingBrowser([{ id: ID_C, url: 'https://svc.example.test/home' }]);
  await waitForSignIn(onService, target, { ...clock(), onPage: (id) => told.push(id) });
  assert.deepEqual(onService.opened, []);
  assert.equal(told.at(-1), ID_C);
  const gone = new ListingBrowser([{ id: ID_C, url: 'https://other.example.test/' }]);
  await waitForSignIn(gone, target, { ...clock(), reuse: ID_A, onPage: (id) => told.push(id) });
  assert.deepEqual(gone.opened, [target.url], 'the remembered tab was closed and none is on the service: one new tab');
  assert.equal(told.at(-1), 'page-1');
});

test('A tab the person already had on the service is used to sign in but never closed (not on success, not on a timeout); a tab J.O.B.S opened is closed as before', async () => {
  const theirs = new ListingBrowser([{ id: ID_C, url: 'https://svc.example.test/board' }]);
  await waitForSignIn(theirs, target, clock());
  assert.match(theirs.code[0]!, /^const jobsAnswer/);
  assert.doesNotMatch(theirs.code[0]!, /page\.close\(\)/, 'the capture does not close the person tab');
  const stuck = new ListingBrowser([{ id: ID_C, url: SSO }], { signInAfter: 1_000_000 });
  assert.deepEqual(await waitForSignIn(stuck, target, { ...clock(), timeoutMs: 10_000, reuse: ID_C, owns: () => false }), { ok: false, reason: 'timeout' });
  assert.deepEqual(stuck.closed, [], 'a timeout leaves a tab J.O.B.S did not open');
  const told: [string, boolean][] = [];
  await waitForSignIn(new ListingBrowser([{ id: ID_C, url: 'https://svc.example.test/board' }]), target, { ...clock(), onPage: (id, own) => told.push([id, own]) });
  assert.deepEqual(told, [[ID_C, false]]);
  const mine = new FakeBrowser({ signInAfter: 1_000_000 });
  await waitForSignIn(mine, target, { ...clock(), timeoutMs: 10_000 });
  assert.deepEqual(mine.closed, ['page-1'], 'a tab J.O.B.S opened closes on a timeout');
  const ownRemembered = new ListingBrowser([{ id: ID_A, url: SSO }], { signInAfter: 1_000_000 });
  await waitForSignIn(ownRemembered, target, { ...clock(), timeoutMs: 10_000, reuse: ID_A, owns: (id) => id === ID_A });
  assert.deepEqual(ownRemembered.closed, [ID_A], 'its own remembered tab is closed');
});

test('Several new tabs and none on this service: no guess at the newest', async () => {
  const two = [{ id: ID_C, url: 'https://budget.example.test/x' }, { id: ID_B, url: 'https://sso.example.test/y' }];
  let seen: PageRow[] = [];
  await assert.rejects(openOrRecover(async () => { seen = two; throw new Error(ABORT); }, target.url, { sleep: async () => undefined, list: async () => seen }), /could not be found again/);
});

test('A tab still open whose reads fail for a while (the company sign-in redirecting) is waited for, not given up after three looks', async () => {
  class SlowRedirect extends ListingBrowser {
    reads = 0;
    override async location(): Promise<string | undefined> {
      this.reads++;
      return this.reads <= 9 ? undefined : 'https://svc.example.test/home';
    }
  }
  const b = new SlowRedirect([{ id: 'page-1', url: SSO }]);
  const out = await waitForSignIn(b, target, clock());
  assert.equal(out.ok, true, JSON.stringify(out));
  const never = new SlowRedirect([{ id: 'page-1', url: SSO }]);
  never.reads = -1_000;
  assert.deepEqual(await waitForSignIn(never, target, { ...clock(), maxUnreadable: 4 }), { ok: false, reason: 'unreadable' }, 'it still ends, later');
});

test('After the SSO hop the tab has a new page id (the old one "not found" and gone from the list): the sign-in follows it instead of saying it was closed', async () => {
  class Hop extends ListingBrowser {
    override async open(url: string): Promise<string> {
      this.opened.push(url);
      this.rows.push({ id: 'old-id', url: SSO });
      return 'old-id';
    }
    override async location(pageId?: string): Promise<string | undefined> {
      this.looks++;
      if (this.looks === 2) this.rows.splice(0, this.rows.length, { id: 'other', url: 'https://other.example.test/' }, { id: 'new-id', url: 'https://svc.example.test/home' });
      return pageId === 'new-id' ? 'https://svc.example.test/home' : undefined;
    }
  }
  const b = new Hop([{ id: 'other', url: 'https://other.example.test/' }]);
  const told: string[] = [];
  const out = await waitForSignIn(b, target, { ...clock(), onPage: (id) => told.push(id) });
  assert.deepEqual(out, { ok: true, value: 'captured' });
  assert.deepEqual(told, ['old-id', 'new-id'], 'the new id is remembered for the next sign-in');
  const gone = new Hop([{ id: 'other', url: 'https://other.example.test/' }]);
  gone.location = async () => (gone.rows.splice(0, gone.rows.length, { id: 'other', url: 'https://other.example.test/' }), undefined);
  assert.deepEqual(await waitForSignIn(gone, target, clock()), { ok: false, reason: 'closed' }, 'no new tab at all: the person closed it');
});

test('A listed tab whose id the read tools do not know is waited for while it is on the company sign-in, then adopted under the id the open tool shares once it is on the service', async () => {
  class Unshared extends ListingBrowser {
    adopted: string[] = [];
    turn = 0;
    override async open(url: string): Promise<string> {
      this.opened.push(url);
      this.rows.push({ id: 'listed-id', url: SSO });
      return 'listed-id';
    }
    override async location(pageId?: string): Promise<string | undefined> {
      this.looks++;
      if (this.looks === 8) this.rows.splice(0, this.rows.length, { id: 'listed-id', url: 'https://svc.example.test/incident_list.do' });
      return pageId === 'shared-id' ? 'https://svc.example.test/incident_list.do' : undefined;
    }
    async adopt(url: string): Promise<string | undefined> {
      this.adopted.push(url);
      return 'shared-id';
    }
  }
  const b = new Unshared([]);
  const told: string[] = [];
  const out = await waitForSignIn(b, target, { ...clock(), onPage: (id) => told.push(id) });
  assert.deepEqual(out, { ok: true, value: 'captured' });
  assert.deepEqual(b.adopted, ['https://svc.example.test/incident_list.do'], 'adopted once, only when on the service: never while on the sign-in page');
  assert.deepEqual(told, ['listed-id', 'shared-id']);
  assert.equal(b.opened.length, 1, 'no second tab');
});

test('The service address is opened again, not forced, and the sign-in goes on in the tab that gives', async () => {
  class Lost extends ListingBrowser {
    reopened = 0;
    override async open(url: string): Promise<string> {
      this.opened.push(url);
      return 'lost-id';
    }
    override async location(pageId?: string): Promise<string | undefined> {
      this.looks++;
      return pageId === 'readable-id' ? 'https://svc.example.test/incident_list.do' : undefined;
    }
    async adopt(): Promise<string | undefined> {
      this.reopened++;
      return 'readable-id';
    }
  }
  const b = new Lost([]);
  assert.deepEqual(await waitForSignIn(b, target, clock()), { ok: true, value: 'captured' });
  assert.equal(b.reopened, 1);
  class NeverReadable extends Lost {
    override async adopt(): Promise<string | undefined> {
      this.reopened++;
      return `again-${this.reopened}`;
    }
  }
  const n = new NeverReadable([]);
  assert.deepEqual(await waitForSignIn(n, target, clock()), { ok: false, reason: 'closed' }, 'it still ends');
  assert.equal(n.reopened, 2, 'at most twice per sign-in');
});
