// Signing in through VS Code's integrated browser. J.O.B.S opens the sign-in page in a browser tab of VS Code, the person signs in
// there THEMSELVES (company SSO, YubiKey, whatever the page asks), and a listener notices once they are in and takes what the service needs
// (cookies, a page value, the page's session storage). J.O.B.S never types into the page and never reads or keeps a username, PIN or code.
// While the company's SSO cookie still holds, the page signs in with no input at all and the listener takes it at once.
//
// The browser is a port (`EmbeddedBrowserPort`): VS Code's browser tools behind `vscode.lm.invokeTool` (vscodeEmbeddedBrowser.ts), a fake in
// a test. The tools' answers are text; the parsers below read them. vscode-free.
//
// Field note (VS Code 1.147, from its source): invoked outside a chat, `open_browser_page` and every `run_playwright_code` ask the person to
// confirm in a dialog (unless "always allow" was chosen for the tool); `read_page` asks nothing. So the polling reads the page's address with
// `read_page`, and Playwright code runs only once the page is on the service: one capture, which also closes the tab when it got what it came for.
//
// Field note (VS Code 1.148, 2.5.5): the open tool opens the tab WITHOUT focus (`preserveFocus`), so J.O.B.S reveals it (`reveal`); and it waits for the
// first load, which an SSO page that bounces straight back cuts short ("ERR_ABORTED (-3)"): the tab stays open, so its id is found again (`openOrRecover`).
// Field note: the open tool asks the person to allow it on EVERY call and, asked again without `forceNew`, opens a second tab when
// the first has moved on to the company sign-in. So a lost tab is found in `list_browser_pages` (no confirmation, opens nothing), and a sign-in reuses
// the tab it already has (`reuse`, `pages`) instead of opening another.

export interface EmbeddedBrowserPort {
  /** Opens a new tab on `url`; its page id. */
  open(url: string): Promise<string>;
  /** Runs Playwright code against the page (`page` is given; the code `return`s a value): the value, as JSON text. */
  evaluate(pageId: string, code: string, timeoutMs?: number): Promise<string>;
  /** The page's current address without running code (no confirmation); undefined when the page cannot be read (closed). */
  location?(pageId: string): Promise<string | undefined>;
  close?(pageId: string): Promise<void>;
  /** Brings the tab to the front and gives it the keyboard (VS Code opens it without focus): the person signs in at once, with no extra click. */
  reveal?(pageId: string): Promise<void>;
  /** The tabs open now (id and address), without opening anything or asking the person. */
  pages?(): Promise<PageRow[]>;
  /**
   * The open tool asked for `url` WITHOUT forcing a new
   * tab. It hands back a tab the tools can read: the one already shared on that host, else a new one (the SSO cookie lets it straight in). Undefined when it
   * gives none.
   */
  adopt?(url: string): Promise<string | undefined>;
}

/** One tab of the integrated browser, as the page list gives it. */
export interface PageRow {
  id: string;
  url: string;
}

/** What one service's sign-in looks for. The capture code answers `{ signedIn: true, ... }` once it has what it needs. */
export interface SignInTarget<T> {
  /** For the person: "ServiceNow", "the developer portal". */
  service: string;
  /** The page to open. */
  url: string;
  /** The address is the service's own (not the company sign-in's): only then is the capture tried. */
  onTarget(url: string): boolean;
  /** Playwright code (the body of `async (page) => { ... }`); it must `return` an object with `signedIn`. */
  captureCode: string;
  captureTimeoutMs?: number;
  /** The capture's answer as the value, or undefined when it says the person is not in yet. */
  parse(answer: unknown): T | undefined;
}

export type SignInStage = 'opening' | 'waiting' | 'checking' | 'signed-in';
/** `unreadable`: the tab is still open (the page list has it), but the browser tools cannot reach it ("Page not found"). */
export type SignInFailure = 'unavailable' | 'cancelled' | 'timeout' | 'closed' | 'unreadable' | 'failed';
export type SignInOutcome<T> = { ok: true; value: T } | { ok: false; reason: SignInFailure; detail?: string };

export interface WaitOptions {
  /** The tab this sign-in used last time; still open, it is used again (no new tab, no new "Allow?"). */
  reuse?: string;
  /** Told the tab the sign-in is in, so the next one can reuse it. and whether J.O.B.S opened it (`own`). */
  onPage?: (pageId: string, own: boolean) => void;
  /** True for a tab J.O.B.S itself opened. A tab it did not open (the person's own, on the service) may be used, never closed. Absent: only the remembered `reuse` tab counts as J.O.B.S's. */
  owns?: (pageId: string) => boolean;
  /** Between two looks at the page (default 2 s). */
  pollMs?: number;
  /** How long the person has to sign in (default 5 minutes). */
  timeoutMs?: number;
  /** After a capture that found the person not in yet, how long before another on the same address (default 15 s): each capture may ask for a confirmation. */
  recheckMs?: number;
  /** How many looks in a row may fail before the tab counts as closed (default 3). */
  maxMisses?: number;
  /** Past those, while the page list still has the tab, how many more failed looks before it counts as unreadable (default 15, about 30 s). */
  maxUnreadable?: number;
  /**
   * A tab J.O.B.S opens stays in the background this long before the person is asked. While the company SSO holds (the person signed
   * in to another service with it), the service signs them in by itself within it and nobody is asked anything. Default 0: asked at once.
   */
  quietMs?: number;
  /** Only the quiet try (another service just signed in with the same SSO): past `quietMs` the tab J.O.B.S opened is closed and the wait ends as `timeout`. */
  quietOnly?: boolean;
  /** Told once, when the person is asked to sign in (the tab is brought to the front). */
  prompted?: () => void;
  cancelled?: () => boolean;
  progress?: (stage: SignInStage, url?: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The capture code as it runs: the target's code and its answer. The capture no longer closes the tab from inside the page. VS Code's run tool waits for
 * what the code set going on the page, the delayed close included, then describes the page: the page was gone, so the tool answered with an error instead
 * of the capture's answer, the sign-in took that for "not in yet" and then found its tab closed. The tab J.O.B.S opened is closed once the answer is in.
 */
export function wrapCapture(code: string, host?: string): string {
  return [
    'const jobsAnswer = await (async () => {',
    // the tab can move on between J.O.B.S's look at its address and this read: only a page of the service is read
    // (by its host, as `onTarget` looks: an http address the service moves to https is still the service)
    ...(host ? [`if ((/^https?:\\/\\/([^/?#]*)/i.exec(page.url()) || [])[1] !== ${JSON.stringify(host)}) return { signedIn: false };`] : []),
    code,
    '})();',
    'return jobsAnswer;',
  ].join('\n');
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

/**
 * Opens the target's page and waits until the person has signed in there: every `pollMs` it reads the page's address; on the service's own
 * address it runs the capture; the value it parses ends the wait. Times out, can be cancelled, and says it when the tab was closed.
 */
export async function waitForSignIn<T>(port: EmbeddedBrowserPort, target: SignInTarget<T>, o: WaitOptions = {}): Promise<SignInOutcome<T>> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = o.pollMs ?? 2000;
  const recheckMs = o.recheckMs ?? 15_000;
  const maxMisses = o.maxMisses ?? 3;
  // A tab the page list still has, which the read tool cannot
  // reach for a moment (the company sign-in redirecting, a second factor), is given much longer than a tab that is gone
  const maxUnreadable = o.maxUnreadable ?? 15;
  let unreadable = 0;
  let reopened = 0;
  const cancelled = (): boolean => o.cancelled?.() === true;
  o.progress?.('opening', target.url);
  let pageId: string;
  let own = true;
  let reused = false;
  // The tabs that were there before, so a new one is the successor
  const known = new Set<string>(port.pages ? await port.pages().then((rows) => rows.map((p) => p.id), () => [] as string[]) : []);
  try {
    const found = await reusablePage(port, target, o.reuse);
    if (found) {
      reused = true;
      pageId = found;
      own = found === o.reuse ? (o.owns ? o.owns(found) : true) : o.owns?.(found) === true;
    } else {
      pageId = await port.open(target.url);
    }
  } catch (err) {
    return cancelled() ? { ok: false, reason: 'cancelled' } : { ok: false, reason: 'failed', detail: `The browser tab could not be opened: ${err instanceof Error ? err.message : String(err)}` };
  }
  o.onPage?.(pageId, own);
  // A tab J.O.B.S just opened is first given the quiet time; a tab it goes on in (the person may be typing there) is shown at once, except
  // in a quiet-only try, which never shows anything
  const quietMs = reused && !o.quietOnly ? 0 : Math.max(0, o.quietMs ?? 0);
  let shown = false;
  const show = async (): Promise<void> => {
    shown = true;
    o.prompted?.();
    await port.reveal?.(pageId).catch(() => undefined);
  };
  if (quietMs === 0 && !o.quietOnly) await show();
  const quietUntil = now() + quietMs;
  const where = async (): Promise<string | undefined> => {
    if (port.location) return port.location(pageId);
    const v = parseJson(await port.evaluate(pageId, 'return page.url();'));
    return typeof v === 'string' ? v : undefined;
  };
  const deadline = o.quietOnly ? quietUntil : quietUntil + (o.timeoutMs ?? 5 * 60_000);
  let misses = 0;
  let tried: { url: string; at: number } | undefined;
  let lastUrl = '';
  o.progress?.('waiting', target.url);
  for (let first = true; ; first = false) {
    if (cancelled()) return { ok: false, reason: 'cancelled' };
    if (now() >= deadline) {
      if (own) await port.close?.(pageId).catch(() => undefined); // B-22: never a tab J.O.B.S did not open
      return { ok: false, reason: 'timeout' };
    }
    if (!shown && !o.quietOnly && now() >= quietUntil) await show();
    // The first look is at once: while the SSO cookie holds, the page may already be on the service.
    if (!first) await sleep(pollMs);
    if (cancelled()) return { ok: false, reason: 'cancelled' };
    let url: string | undefined;
    try {
      url = await where();
    } catch {
      url = undefined;
    }
    if (!url) {
      if (++misses >= maxMisses) {
        // A tab the page list still has was not closed: VS Code's browser tools lost it (seen after an SSO bounce on the first load)
        const rows = port.pages ? await port.pages().catch(() => undefined) : undefined;
        const row = rows?.find((p) => p.id === pageId) ?? (rows ? rows.find((p) => p.id === successorPage(rows, known, pageId, target.url)) : undefined);
        // The tab is listed but its id is not one the read tools know: once it is on the service (the person is signed in), it is adopted under the
        // id the open tool gives it; while it is still on the company sign-in, it is waited for (the person may be typing) until the sign-in's own time limit
        if (row && port.adopt) {
          if (target.onTarget(row.url)) {
            const adopted = await port.adopt(row.url).catch(() => undefined);
            if (adopted) {
              known.add(pageId);
              pageId = adopted;
              o.onPage?.(pageId, own);
              misses = 0;
              unreadable = 0;
              continue;
            }
          } else {
            if (row.url && row.url !== lastUrl) {
              lastUrl = row.url;
              o.progress?.('waiting', row.url);
            }
            misses = 0;
            continue;
          }
        }
        const listed = rows?.some((p) => p.id === pageId) === true;
        if (!listed) {
          // The same tab under a new id (a cross-site hop of the sign-in): the one tab that was not there before, on the service or any other host
          const next = successorPage(rows ?? [], known, pageId, target.url);
          // Tools called without a chat session all run as one session; after the SSO hop VS Code loses that
          // page's binding for it, so neither the read tool nor the page list knows the tab any more (it looked "closed"). Opening the service's address again,
          // not forced, gives a tab the tools can read (the shared one, or a fresh one the SSO cookie lets straight in); at most twice per sign-in.
          if (!next && port.adopt && reopened < MAX_REOPENS) {
            reopened++;
            const again = await port.adopt(target.url).catch(() => undefined);
            if (again && again !== pageId) {
              known.add(pageId);
              pageId = again;
              o.onPage?.(pageId, own);
              misses = 0;
              unreadable = 0;
              continue;
            }
          }
          if (!next) return { ok: false, reason: 'closed' };
          known.add(pageId);
          pageId = next;
          o.onPage?.(pageId, own);
          misses = 0;
          continue;
        }
        if (++unreadable >= maxUnreadable) return { ok: false, reason: 'unreadable' };
      }
      continue;
    }
    misses = 0;
    unreadable = 0;
    if (url !== lastUrl) {
      lastUrl = url;
      o.progress?.('waiting', url);
    }
    if (!target.onTarget(url)) continue;
    if (tried && tried.url === url && now() - tried.at < recheckMs) continue;
    tried = { url, at: now() };
    o.progress?.('checking', url);
    let answer: unknown;
    try {
      answer = parseJson(await port.evaluate(pageId, wrapCapture(target.captureCode, new URL(target.url).host), target.captureTimeoutMs));
    } catch {
      continue; // still navigating, or the confirmation was declined: looked at again later
    }
    const value = target.parse(answer);
    if (value !== undefined) {
      o.progress?.('signed-in', url);
      // Only a tab J.O.B.S opened; from outside the page, once the answer is in (see wrapCapture)
      if (own && port.close) void port.close(pageId).catch(() => undefined);
      return { ok: true, value };
    }
  }
}

/** How many times one sign-in opens the service's address again to get a tab the tools can read. */
const MAX_REOPENS = 2;

/**
 * The tab a lost page id became: among the tabs that were not there before (`known`), the newest on the service's host, else the only new one.
 * Several new tabs on other hosts: undefined (it may be a tab J.O.B.S did not open, and it is never guessed).
 */
export function successorPage(rows: readonly PageRow[], known: ReadonlySet<string>, lost: string, url: string): string | undefined {
  const fresh = rows.filter((p) => p.id !== lost && !known.has(p.id));
  const host = hostOf(url);
  return (fresh.filter((p) => host !== undefined && hostOf(p.url) === host).at(-1) ?? (fresh.length === 1 ? fresh[0] : undefined))?.id;
}

/**
 * A tab this sign-in can go on in, so no new one is opened: the one it used last time while it is still open (on the company sign-in, where
 * the person may be typing), else a tab already on the service. Undefined when there is none, or the browser cannot say.
 */
export async function reusablePage<T>(port: EmbeddedBrowserPort, target: Pick<SignInTarget<T>, 'url' | 'onTarget'>, reuse?: string): Promise<string | undefined> {
  const pages = port.pages ? await port.pages().catch(() => undefined) : undefined;
  if (reuse) {
    if (pages) {
      if (pages.some((p) => p.id === reuse)) return reuse;
    } else if (port.location && (await port.location(reuse).catch(() => undefined))) {
      return reuse;
    }
  }
  const host = hostOf(target.url);
  return pages?.filter((p) => target.onTarget(p.url) || (host !== undefined && hostOf(p.url) === host)).at(-1)?.id;
}

/** The host's sign-in: available or not, and the wait with its notification (VS Code: vscodeEmbeddedBrowser.ts). */
export interface EmbeddedSignIn {
  /** VS Code's integrated browser tools are there. */
  available(): boolean;
  /** Why they are not, in a sentence. */
  unavailableReason(): string;
  /** `quietOnly`: only the quiet try (another service just signed in with the same SSO); nothing is shown, and it ends as `timeout` when it did not work. */
  signIn<T>(target: SignInTarget<T>, opts?: { quietOnly?: boolean }): Promise<SignInOutcome<T>>;
}

export const BROWSER_TOOLS_MISSING =
  "VS Code's integrated browser tools are not available: turn on the setting workbench.browser.enableChatTools (VS Code 1.110 or later is needed).";

/** The outcome of a failed sign-in in a sentence. */
export function signInFailureText(service: string, r: { reason: SignInFailure; detail?: string }): string {
  switch (r.reason) {
    case 'unavailable':
      return r.detail ?? BROWSER_TOOLS_MISSING;
    case 'cancelled':
      return `The ${service} sign-in was cancelled.`;
    case 'timeout':
      return `No signed-in ${service} page appeared in time. Run the sign-in again and sign in in the browser tab J.O.B.S opens.`;
    case 'closed':
      return `The browser tab was closed before the ${service} sign-in finished.`;
    case 'unreadable':
      return `VS Code's browser tools could not read the ${service} tab J.O.B.S opened (it is still open), so the sign-in could not be taken from it.`;
    default:
      return r.detail ?? `The ${service} sign-in did not complete.`;
  }
}

// ------------------------------------------------------------------------------------------------------- VS Code's browser tools, as text

/** The tool ids J.O.B.S uses, and the names they may go by (the id, or the reference name a chat uses). */
export const BROWSER_TOOL_NAMES = {
  open: ['open_browser_page', 'openBrowserPage'],
  read: ['read_page', 'readPage'],
  run: ['run_playwright_code', 'runPlaywrightCode'],
} as const;

export type BrowserToolIds = { open: string; read: string; run: string };

const squash = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Prefixes VS Code and its own chat give their tools. A name another extension chose is not theirs, however it ends. */
const OWN = ['', 'vscode', 'copilot'];

/**
 * The three tools among those VS Code lists (`vscode.lm.tools`), by name: exact, or with VS Code's own prefix. 2.6.0: no longer "ends in it" nor a tag, which any
 * extension can carry: these tools read a signed-in page, so the wrong one would be handed a session.
 */
export function resolveBrowserTools(tools: readonly { name: string }[]): BrowserToolIds | undefined {
  const find = (names: readonly string[]): string | undefined => {
    const exact = tools.find((t) => names.includes(t.name));
    if (exact) return exact.name;
    const wanted = new Set(names.flatMap((n) => OWN.map((p) => p + squash(n))));
    return tools.find((t) => wanted.has(squash(t.name)))?.name;
  };
  const open = find(BROWSER_TOOL_NAMES.open);
  const read = find(BROWSER_TOOL_NAMES.read);
  const run = find(BROWSER_TOOL_NAMES.run);
  return open && read && run ? { open, read, run } : undefined;
}

/** The page id in the open tool's answer ("Page ID: <id>"), else a bracketed uuid (the page list's form). */
export function pageIdFrom(text: string): string | undefined {
  return /Page ID:\s*([\w-]+)/i.exec(text)?.[1] ?? /\[([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]/i.exec(text)?.[1];
}

/**
 * The first load of the tab was cut short by the page itself: an SSO page that sends the browser straight back while its cookie holds
 * ("ERR_ABORTED (-3) loading '<sign-in address>'"). VS Code has opened the tab all the same, and the sign-in goes on in it.
 */
export function abortedLoad(message: string): boolean {
  return /\bERR_ABORTED\b|\(-3\)/.test(message);
}

/** The page an open error says is open ("The page (ID: <id>) is open and can be reused", `browser page "<id>"`). */
export function pageIdFromError(message: string): string | undefined {
  return /\(ID:\s*([\w-]+)\)/.exec(message)?.[1] ?? /browser page "([\w-]+)"/.exec(message)?.[1];
}

const hostOf = (url: string): string | undefined => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return undefined;
  }
};

/** The rows of a tab list ("- [<id>] Title (<address>) (visible)"), as the page list and the open tool give them. */
export function pageRowsFrom(text: string): PageRow[] {
  return [...text.matchAll(/\[([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\][^\n]*/gi)].map((m) => ({ id: m[1]!, url: [...m[0].matchAll(/\(((?:https?|about|file):[^\s)]*)\)/g)].at(0)?.[1] ?? '' }));
}

/** From the open tool's list of the tabs already open, the newest on the target's host; else (unless `sameHostOnly`) the newest. */
export function similarPageId(text: string, url: string, o: { sameHostOnly?: boolean } = {}): string | undefined {
  const rows = pageRowsFrom(text);
  const host = hostOf(url);
  const onHost = host ? rows.filter((r) => hostOf(r.url) === host) : [];
  return (onHost.at(-1) ?? (o.sameHostOnly ? undefined : rows.at(-1)))?.id;
}

/**
 * Opens the tab and answers its page id, also when the first load did not finish cleanly. `open(forceNew)` is the open tool's text answer.
 * A load that timed out names its page. A load the page cut short (an SSO bounce) names none: with `list` (the page list, which opens nothing and asks
 * nothing) the tab is the one that was not there before the open, and the open tool is NEVER called a second time (asked again without `forceNew`,
 * it opened a second tab once the first had moved on to the company sign-in). Without `list`, the open tool is asked once more without `forceNew`
 * and only a tab on the target's own host is taken, never another service's.
 */
export async function openOrRecover(open: (forceNew: boolean) => Promise<string>, url: string, o: { sleep?: (ms: number) => Promise<void>; settleMs?: number; list?: () => Promise<PageRow[]> } = {}): Promise<string> {
  // no page list (an older VS Code): the open tool's own fallback below
  const before = o.list ? await o.list().then((rows) => new Set(rows.map((p) => p.id)), () => undefined) : undefined;
  let first: string;
  try {
    first = await open(true);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const named = pageIdFromError(message);
    if (named) return named;
    if (!abortedLoad(message)) throw err;
    // the bounce settles first, so the tab is on the address it is listed under
    await (o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(o.settleMs ?? 1500);
    if (o.list && before) {
      const fresh = (await o.list().catch(() => [] as PageRow[])).filter((p) => !before.has(p.id));
      // several new tabs (another sign-in opened one meanwhile): the one on the address asked for. With none on it, no guess at "the newest":
      // it may be a tab J.O.B.S did not open, which it would then close
      const host = hostOf(url);
      const id = (fresh.filter((p) => hostOf(p.url) === host).at(-1) ?? (fresh.length === 1 ? fresh[0] : undefined))?.id;
      if (!id) throw new Error(`${message} (the tab it opened could not be found again)`);
      return id;
    }
    const again = await open(false);
    const id = /Page ID:/i.test(again) ? pageIdFrom(again) : similarPageId(again, url, { sameHostOnly: true });
    if (!id) throw new Error(`${message} (the tab it opened could not be found again)`);
    return id;
  }
  const id = pageIdFrom(first);
  if (!id) throw new Error(first.slice(0, 300) || 'the browser gave no page id');
  return id;
}

/** The page's address in the read tool's summary (a line "URL: <address>"). */
export function urlFromSummary(text: string): string | undefined {
  const u = /^URL:\s*(\S+)/m.exec(text)?.[1];
  return u && /^[a-z][a-z0-9+.-]*:/i.test(u) ? u : undefined;
}

export type RunAnswer = { kind: 'result'; json: string } | { kind: 'deferred'; id: string } | { kind: 'error'; message: string };

/** The run tool's answer, from its text parts: "Result: <json>", a deferred run ("[deferredResultId=<id>]"), or the error it says. */
export function runAnswerFrom(parts: readonly string[]): RunAnswer {
  const result = parts.find((p) => p.startsWith('Result: '));
  if (result !== undefined) return { kind: 'result', json: result.slice('Result: '.length).trim() };
  const deferred = parts.map((p) => /\[deferredResultId=([^\]\s]+)\]/.exec(p)?.[1]).find(Boolean);
  if (deferred) return { kind: 'deferred', id: deferred };
  const said = parts.find((p) => p.trim() !== '' && !/^(Page Title|URL):/.test(p.trimStart()));
  return { kind: 'error', message: (said ?? 'The browser gave no answer.').trim().slice(0, 300) };
}
