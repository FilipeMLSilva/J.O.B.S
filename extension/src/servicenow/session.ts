// Your ServiceNow browser session, lent to J.O.B.S for as long as it lasts. You sign in in the browser (through the company sign-in), then
// hand over the session the browser already holds: the `Cookie` it sends and the `X-UserToken` (ServiceNow's `g_ck`) that the pages carry.
// J.O.B.S sends those on each call, exactly as the browser would, until the session expires and ServiceNow asks you to sign in again.
//
// This is your own session, used by your own tool; nothing is minted and no secret is stored. It is read-first: a write still needs the
// X-UserToken (the session's CSRF token), so capture one from a page, not from a plain GET. vscode-free.

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface SnowSession {
  /** The whole `Cookie` header the browser sends to the instance. */
  cookie: string;
  /** `g_ck` / `X-UserToken`: the session's CSRF token, needed for writes and for many reads. */
  userToken?: string;
  /** The instance host the session is for, for a sanity check and the status line. */
  host?: string;
  capturedAt: number;
}

export interface SnowSessionStore {
  get(): Promise<SnowSession | undefined>;
  set(s: SnowSession): Promise<void>;
  clear(): Promise<void>;
}

const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Keep only the cookies an instance session needs, and drop anything that is not a real `name=value` pair (defence against a pasted blob). */
export function cleanCookie(raw: string): string {
  return raw
    .split(';')
    .map((p) => p.trim())
    .filter((p) => {
      const eq = p.indexOf('=');
      return eq > 0 && COOKIE_NAME.test(p.slice(0, eq));
    })
    .join('; ');
}

/**
 * The session's `Cookie` after a response's `Set-Cookie` lines (one per line), as a browser would keep it: a cookie the instance renews is
 * replaced, a new one is added, one it expires (`Max-Age=0` or an `Expires` in the past) is dropped. Undefined when nothing changed.
 */
export function mergeSetCookie(cookie: string, setCookie: string, now: number = Date.now()): string | undefined {
  const jar = new Map<string, string>();
  for (const part of cleanCookie(cookie).split('; ').filter(Boolean)) {
    const eq = part.indexOf('=');
    jar.set(part.slice(0, eq), part.slice(eq + 1));
  }
  let changed = false;
  for (const line of setCookie.split('\n')) {
    const [pair = '', ...attrs] = line.split(';').map((x) => x.trim());
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq);
    if (!COOKIE_NAME.test(name)) continue;
    const value = pair.slice(eq + 1);
    const attr = (n: string): string | undefined => attrs.find((a) => a.toLowerCase().startsWith(`${n}=`))?.slice(n.length + 1);
    const maxAge = attr('max-age');
    const expires = attr('expires');
    const gone = (maxAge !== undefined && Number(maxAge) <= 0) || (maxAge === undefined && expires !== undefined && Date.parse(expires) <= now);
    if (gone) {
      if (jar.delete(name)) changed = true;
    } else if (jar.get(name) !== value) {
      jar.set(name, value);
      changed = true;
    }
  }
  return changed ? [...jar].map(([n, v]) => `${n}=${v}`).join('; ') : undefined;
}

export interface ParsedSession {
  cookie: string;
  userToken?: string;
  url?: string;
}

/**
 * The `Cookie` and `X-UserToken` out of a DevTools "Copy as cURL" (bash or cmd), or a raw header block. Quotes are ', " or bash's $'...', a header may be
 * `-H 'Cookie: ...'` or `-b '...'`, and the first `http(s)://...` is read as the instance URL. Throws when no cookie is found.
 */
export function parseCurlSession(text: string): ParsedSession {
  const t = text.replace(/\\\r?\n/g, ' ').replace(/\^\r?\n/g, ' ');
  const unquote = (s: string): string => s.replace(/^\s*['"]?/, '').replace(/['"]?\s*$/, '').trim();
  const header = (name: string): string | undefined => {
    const m = new RegExp(`-H\\s+\\$?(['"])\\s*${name}\\s*:\\s*([\\s\\S]*?)\\1`, 'i').exec(t);
    return m ? m[2]!.trim() : undefined;
  };
  const bFlag = /(?:-b|--cookie)\s+\$?(['"])([\s\S]*?)\1/i.exec(t);
  const rawCookie = header('Cookie') ?? (bFlag ? bFlag[2] : undefined);
  const cookie = rawCookie ? cleanCookie(unquote(rawCookie)) : '';
  if (!cookie) throw new Error('No Cookie found in what was pasted. Chrome leaves cookies out of "Copy as cURL" unless DevTools Settings > Preferences > Network > "Allow to generate HAR with sensitive data" is on. Turn it on, then right-click a data request to the instance (Fetch/XHR, like /api/now/... or xmlhttp.do) > Copy > Copy as cURL, and paste all of it.');
  const userToken = header('X-UserToken') ?? header('X-Usertoken');
  const url = /\bhttps?:\/\/[^\s'"]+/i.exec(t)?.[0];
  return { cookie, ...(userToken ? { userToken: unquote(userToken) } : {}), ...(url ? { url } : {}) };
}

function writePrivate(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** A file only you can read (0600 in a 0700 folder). For the terminal. */
export function fileSessionStore(file: string): SnowSessionStore {
  return {
    get: async () => {
      try {
        const s = JSON.parse(fs.readFileSync(file, 'utf8')) as SnowSession;
        return typeof s.cookie === 'string' && s.cookie ? s : undefined;
      } catch {
        return undefined;
      }
    },
    set: async (s) => writePrivate(file, s),
    clear: async () => fs.rmSync(file, { force: true }),
  };
}

export function memorySessionStore(initial?: SnowSession): SnowSessionStore & { value: SnowSession | undefined } {
  const s = {
    value: initial,
    get: async () => s.value,
    set: async (v: SnowSession) => void (s.value = v),
    clear: async () => void (s.value = undefined),
  };
  return s;
}
