// Scrubbing at write time, same approach as `jobs-incident`'s Redactor (jobs-incident/src/sanitize.rs): secrets first,
// then the caller's KNOWN values as whole units (longest first), then patterns (emails, URL hosts, IPs, home
// directories, ticket keys). A placeholder is stable within one Scrubber (the same value always gets the same one),
// and format-preserving where a parser reads the value (a host stays a host name, an email an email) on the reserved
// `example.invalid` domain so it can never resolve. The scrub report keeps counts per class, never the originals.
// `findLeaks` is the second, independent line: it re-scans the FINISHED text and reports classes only.

export interface KnownValues {
  hosts: string[];
  orgs: string[];
  repos: string[];
  /** Account names, display names, and any extra company words the person typed. */
  persons: string[];
  /** Exact secret values (a token the extension holds). */
  secrets: string[];
  /** Machine folders known at runtime (home, temp, data dir, workspace roots): replaced literally in any spelling. */
  roots?: string[];
}

export const emptyKnown = (): KnownValues => ({ hosts: [], orgs: [], repos: [], persons: [], secrets: [] });

type Category = 'secret' | 'host' | 'org' | 'repo' | 'person' | 'email' | 'ip' | 'path' | 'ticket' | 'text';

/** Public hosts and reserved example domains that never need hiding. */
const SAFE_HOST = /^(?:(?:[a-z0-9-]+\.)*(?:github\.com|githubusercontent\.com|modelcontextprotocol\.io|visualstudio\.com|npmjs\.org|pypi\.org|astral\.sh|example\.com|example\.org|example\.invalid)|localhost|127\.0\.0\.1)(?::\d+)?$/i;

const TICKET_DENY = new Set(['UTF', 'ISO', 'SHA', 'MD', 'HTTP', 'TLS', 'AES', 'RFC', 'GPT', 'CVE', 'SSL', 'EXAMPLE']);

const SECRET_RES: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/g,
  /\bBasic\s+[A-Za-z0-9+/=]{16,}/g,
  /\b(?:sk|xox[bap]|AKIA)[-A-Za-z0-9_]{16,}/g,
  /(?<![/\w.-])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{40,}/g,
  /-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g,
];
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const URL_HOST_RE = /\b((?:https?|ssh|git):\/\/(?:[^@/\s"'\\]+@)?)([A-Za-z0-9.-]+\.[A-Za-z]{2,}|\d{1,3}(?:\.\d{1,3}){3})((?::\d+)?)/g;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
// A home folder name may hold single spaces (`Jane Doe`): up to four words that a separator follows, else one token.
const HOME_NAME = String.raw`((?:[^\\/"'\s]+(?: [^\\/"'\s]+){0,3}(?=[\\/])|[^\\/"'\s]+))`;
const HOME_RES: RegExp[] = [
  new RegExp(String.raw`(C:\\{1,2}Users\\{1,2})` + HOME_NAME, 'gi'),
  new RegExp(String.raw`(?<![\w.~$%-])(/Users/)` + HOME_NAME, 'g'),
  new RegExp(String.raw`(?<![\w.~$%-])(/home/)` + HOME_NAME, 'g'),
];
/** Where an absolute path starts: a drive on any drive (optionally behind `\\?\`), a UNC share, or a well-known POSIX root. */
const PATH_START_RE = /(?:\\\\\?\\(?:UNC\\)?)?[A-Za-z]:[\\/]|\\\\\?\\UNC\\|\\\\[A-Za-z0-9_.$-]+\\|\/(?:Users|home|tmp|var\/folders|private)\//g;
const PATH_PREV_RE = /[A-Za-z0-9_.~$%-]/;
const isSep = (c: string): boolean => c === '\\' || c === '/';
const HARD_STOP = new Set(['"', "'", '`', '<', '>', '|', '*', '?', ')', ']', '}', '\n', '\r', '\t', ':', ';']);

/** A space belongs to the path when the segment so far is not a file name with an extension and, within the next
 * few words, a word with a separator follows that does not itself start a new absolute path. */
function spaceContinues(text: string, at: number, cur: string): boolean {
  if (/\.[A-Za-z0-9]{1,5}$/.test(cur)) return false;
  let rest = text.slice(at + 1);
  for (let n = 0; n < 5; n++) {
    let end = 0;
    while (end < rest.length && rest[end] !== ' ' && !HARD_STOP.has(rest[end]!)) end++;
    const word = rest.slice(0, end);
    const term = rest[end];
    if (word === '' || word.endsWith(',') || isSep(word[0]!)) return false;
    if (term === ':' && word.length === 1) return false;
    if ([...word].some(isSep)) return true;
    if (term !== ' ') return false;
    rest = rest.slice(end + 1);
  }
  return false;
}

/** The end of a path whose start matched up to `from`: through further segments, crossing single spaces only where
 * a separator follows, stopping at a quote, a bracket close, a newline or `, `, and dropping sentence punctuation. */
function extendPath(text: string, from: number): number {
  let cur = '';
  for (let k = from - 1; k >= 0 && !isSep(text[k]!); k--) cur = text[k]! + cur;
  let i = from;
  while (i < text.length) {
    const c = text[i]!;
    if (HARD_STOP.has(c)) break;
    if (c === ',' && (i + 1 >= text.length || text[i + 1] === ' ')) break;
    if (c === ' ') {
      if (!spaceContinues(text, i, cur)) break;
      cur += ' ';
      i++;
      continue;
    }
    cur = isSep(c) ? '' : cur + c;
    i++;
  }
  while (i > from && '.,!'.includes(text[i - 1]!)) i--;
  return i;
}

/** A machine folder as a regex over its spellings: either separator (or a doubled backslash), a `\\?\` prefix, 8.3
 * short names for segments that would be shortened, case-insensitive for Windows paths. Null when too short to be safe. */
function rootRegex(raw: string): { re: RegExp; len: number } | null {
  let r = raw.trim().replace(/^"|"$/g, '');
  r = r.replace(/^\\\\\?\\/, '').replace(/^\/\/\?\//, '');
  while (r.length > 1 && isSep(r[r.length - 1]!)) r = r.slice(0, -1);
  if (r.length < 4) return null;
  const win = /^[A-Za-z]:/.test(r) || r.startsWith('\\\\');
  const lead = /^[\\/]*/.exec(r)![0].length;
  const segs = r.split(/[\\/]/).filter((x) => x !== '');
  if (!segs.length) return null;
  const parts = segs.map((seg, i) => {
    const esc = escapeRe(seg);
    const shortenable = !(i === 0 && seg.endsWith(':')) && (seg.includes(' ') || seg.length > 8 || seg.includes('.'));
    return shortenable && win ? String.raw`(?:${esc}|[^\s\\/:*?"<>|]{1,6}~[0-9]+)` : esc;
  });
  const pre = (win ? String.raw`(?:\\\\\?\\|//\?/)?` : '') + (lead >= 2 ? String.raw`[\\/]{2}` : lead === 1 ? String.raw`[\\/]` : '');
  return { re: new RegExp(pre + parts.join(String.raw`[\\/]{1,2}`), win ? 'gi' : 'g'), len: r.length };
}
const TICKET_RE = /\b([A-Z][A-Z0-9]{1,9})-(\d{1,6})\b/g;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export class Scrubber {
  private readonly seen = new Map<string, string>();
  private readonly counts = new Map<Category, number>();
  private readonly hits = new Map<Category, number>();

  constructor(private known: KnownValues) {}

  /** Adds values learned from output while it is read, such as the host and account `gh auth status` names. */
  learn(text: string): void {
    for (const m of text.matchAll(/Logged in to (\S+) (?:as|account) (\S+)/g)) {
      this.addKnown('hosts', m[1]!);
      this.addKnown('persons', m[2]!.replace(/[()]/g, ''));
    }
    for (const m of text.matchAll(/Failed to log in to (\S+) (?:as|account) (\S+)/g)) {
      this.addKnown('hosts', m[1]!);
      this.addKnown('persons', m[2]!);
    }
    for (const m of text.matchAll(/^([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\s*$/gm)) this.addKnown('hosts', m[1]!);
  }

  addKnown(kind: Exclude<keyof KnownValues, 'roots'>, value: string): void {
    const v = value.trim();
    if (v.length < 2 || (kind === 'hosts' && SAFE_HOST.test(v))) return;
    if (!this.known[kind].some((k) => k.toLowerCase() === v.toLowerCase())) this.known[kind].push(v);
  }

  /** Counts per placeholder class so far (hits, not distinct values). */
  report(): Record<string, number> {
    return Object.fromEntries([...this.hits.entries()].sort());
  }

  private placeholder(cat: Category, original: string): string {
    const key = `${cat}\u0000${original.toLowerCase()}`;
    this.hits.set(cat, (this.hits.get(cat) ?? 0) + 1);
    const existing = this.seen.get(key);
    if (existing) return existing;
    const n = (this.counts.get(cat) ?? 0) + 1;
    this.counts.set(cat, n);
    const p = this.format(cat, n);
    this.seen.set(key, p);
    return p;
  }

  private format(cat: Category, n: number): string {
    switch (cat) {
      case 'host': return `host-${n}.example.invalid`;
      case 'email': return `user-${n}@example.invalid`;
      case 'ip': return `192.0.2.${Math.min(n, 254)}`;
      case 'ticket': return `EXAMPLE-${n}`;
      case 'secret': return `<secret-${n}>`;
      case 'text': return `<text-${n}>`;
      default: return `${cat}-${n}`;
    }
  }

  /** The whole pass over one string: secrets, known values, then patterns. Pure apart from the placeholder table. */
  scrub(text: string): string {
    let out = text;
    for (const s of [...this.known.secrets].sort((a, b) => b.length - a.length)) {
      out = out.replace(new RegExp(escapeRe(s), 'g'), () => this.placeholder('secret', s));
    }
    for (const re of SECRET_RES) {
      out = out.replace(re, (m) => (/^[a-z_]*_?\*+$/i.test(m) || m.includes('*') ? m : this.placeholder('secret', m)));
    }
    const knownPairs: [Category, string][] = [
      ...this.known.hosts.map((v): [Category, string] => ['host', v]),
      ...this.known.repos.map((v): [Category, string] => ['repo', v]),
      ...this.known.orgs.map((v): [Category, string] => ['org', v]),
      ...this.known.persons.map((v): [Category, string] => ['person', v]),
    ].sort((a, b) => b[1].length - a[1].length);
    for (const [cat, v] of knownPairs) {
      out = out.replace(new RegExp(escapeRe(v), 'gi'), () => this.placeholder(cat, v));
    }
    out = this.scrubPaths(out);
    out = out.replace(EMAIL_RE, (m) => (/@example\.invalid$/i.test(m) ? m : this.placeholder('email', m)));
    out = out.replace(URL_HOST_RE, (m, pre: string, host: string, port: string) => (SAFE_HOST.test(host) ? m : `${pre}${this.placeholder('host', host)}${port}`));
    for (const re of HOME_RES) out = out.replace(re, (_m, pre: string, name: string) => `${pre}${this.placeholder('person', name)}`);
    out = out.replace(IPV4_RE, (m) => (m.startsWith('192.0.2.') || m === '127.0.0.1' ? m : this.placeholder('ip', m)));
    out = out.replace(TICKET_RE, (m, key: string) => (TICKET_DENY.has(key) ? m : this.placeholder('ticket', m)));
    return out;
  }

  /** Absolute paths: the known machine roots first (literal, exact with spaces), then any other absolute path by shape. */
  private scrubPaths(text: string): string {
    const roots = (this.known.roots ?? []).map(rootRegex).filter((x): x is { re: RegExp; len: number } => x !== null);
    roots.sort((a, b) => b.len - a.len);
    const apply = (src: string, re: RegExp, literal: boolean): string => {
      let res = '';
      let last = 0;
      for (const m of src.matchAll(re)) {
        const start = m.index!;
        if (start < last) continue;
        if (literal) {
          if (/[A-Za-z0-9_-]/.test(src[start + m[0].length] ?? '')) continue;
        } else {
          const prev = src[start - 1];
          if (prev !== undefined && (src.startsWith('\\\\', start) ? prev === '\\' : PATH_PREV_RE.test(prev))) continue;
        }
        const end = extendPath(src, start + m[0].length);
        res += src.slice(last, start) + this.placeholder('path', src.slice(start, end).replace(/\//g, '\\'));
        last = end;
      }
      return res + src.slice(last);
    };
    let out = text;
    for (const r of roots) out = apply(out, r.re, true);
    return apply(out, PATH_START_RE, false);
  }

  /** For an MCP `tools/call` answer: the text payload is ticket, page or project content, never kept. Structure
   * (the JSON keys, ids, types, booleans) stays; every free string becomes a stable placeholder, project keys
   * become `EXAMPLEn`. Non-JSON text becomes one placeholder. */
  scrubToolText(text: string): string {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return this.placeholder('text', text);
    }
    const KEEP = new Set(['type', 'id', 'isError', 'status', 'limit', 'total', 'start', 'size']);
    const walk = (v: unknown, key?: string): unknown => {
      if (typeof v === 'string') {
        if (key && KEEP.has(key)) return v;
        if (key === 'key' || key === 'projectKey') return this.placeholder('ticket', v).replace('EXAMPLE-', 'EXAMPLE');
        return this.placeholder('text', v);
      }
      if (Array.isArray(v)) return v.map((x) => walk(x, key));
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
      return v;
    };
    return JSON.stringify(walk(parsed));
  }
}

/** Classes still present in finished text; counts only, never the values. Empty means clean. */
export function findLeaks(text: string, known: KnownValues): Record<string, number> {
  const leaks: Record<string, number> = {};
  const bump = (k: string, n: number): void => {
    if (n > 0) leaks[k] = (leaks[k] ?? 0) + n;
  };
  const lower = text.toLowerCase();
  const escaped = (s: string): string => JSON.stringify(s).slice(1, -1).toLowerCase();
  const count = (needle: string): number => (needle ? lower.split(needle.toLowerCase()).length - 1 : 0);
  for (const [cat, list] of Object.entries(known) as [string, string[] | undefined][]) {
    for (const v of list ?? []) {
      if (v.length < 2) continue;
      bump(cat, count(v) + (escaped(v) !== v.toLowerCase() ? count(escaped(v)) : 0));
    }
  }
  bump('email', (text.match(EMAIL_RE) ?? []).filter((m) => !/@example\.invalid$/i.test(m)).length);
  bump('host', [...text.matchAll(URL_HOST_RE)].filter((m) => !SAFE_HOST.test(m[2]!)).length);
  for (const re of SECRET_RES) bump('secret', [...text.matchAll(re)].filter((m) => !m[0].includes('*')).length);
  bump('ticket', [...text.matchAll(TICKET_RE)].filter((m) => !TICKET_DENY.has(m[1]!)).length);
  for (const m of text.matchAll(PATH_START_RE)) {
    const prev = text[m.index! - 1];
    if (prev === undefined || !PATH_PREV_RE.test(prev)) bump('path', 1);
  }
  for (const re of HOME_RES) bump('path', [...text.matchAll(re)].filter((m) => !/^(?:person-\d+|user|example)$/i.test(m[2]!)).length);
  return leaks;
}
