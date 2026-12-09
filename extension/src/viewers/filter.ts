// The viewers' live filter, one pure module for the PRs Viewer, the Ticket Viewer and the headless `--filter` flag.
//
// A tiny deterministic parser (no eval, no Function): plain words (case-insensitive substring), "exact phrases", regex as
// /pattern/flags, `field:value`, and the boolean operators `&&` `||` `!` and parentheses (also `&` `|` and the upper-case
// words AND OR NOT). NOT binds tighter than AND, AND tighter than OR; two terms side by side mean AND. A term that looks like
// a ticket key (ABC-123) matches that key exactly, never ABC-1234. A query that does not parse is reported as an error and
// shows everything (never nothing, never a throw).
//
// Stage 2, never a replacement of stage 1: when a free-text query finds nothing (or the Semantic toggle is on) the filter also
// offers "Did you mean" queries (a typo in a word or a ticket key, a synonym such as e2e = end-to-end) and related items ranked
// by BM25 over titles, labels, components and descriptions, with a synonym table, light stemming, one typo on words of five
// letters or more and trigram similarity for partial words. Deterministic and free: no model call. The index is built once per
// loaded list.

import { tunable } from '../resilience/tunables.js';

export interface FilterItem {
  /** Unique within the list: the ticket key, or `repo#number`. */
  id: string;
  /** The ticket key, when the item has one. */
  key?: string;
  title: string;
  status?: string;
  /** The assignee (ticket) or the author (pull request). */
  person?: string;
  labels?: readonly string[];
  components?: readonly string[];
  /** An excerpt of the description, when it is loaded. */
  description?: string;
  repo?: string;
  branch?: string;
  number?: number;
  /** A ticket's issue type (Story, Bug, Epic). */
  type?: string;
  /** A ticket's project key; derived from the key when absent. */
  project?: string;
  /**
   * A Jira ticket's Team (its name and its id); empty when the ticket has none. Undefined when it is not known (a site with no Team field, a
   * ServiceNow record, an event whose ticket is not on the board): a `team:` pattern then neither hides nor keeps it.
   */
  team?: readonly string[];
}

export interface FilterContext {
  /** Who `me` stands for in `assignee:me`. */
  me?: string;
}

export type Node =
  | { t: 'and' | 'or'; a: Node; b: Node }
  | { t: 'not'; a: Node }
  | { t: 'word'; v: string }
  | { t: 'phrase'; v: string }
  | { t: 'key'; v: string }
  | { t: 'num'; v: number }
  | { t: 'regex'; re: RegExp }
  | { t: 'field'; field: Field; v: string; re?: RegExp };

export type Field = 'key' | 'title' | 'status' | 'person' | 'label' | 'repo' | 'branch' | 'number' | 'project' | 'type' | 'component' | 'team';

export type Parsed = { ok: true; node: Node | undefined; plain: boolean; words: string[] } | { ok: false; error: string };

const FIELD_NAMES: Record<string, Field> = {
  key: 'key',
  ticket: 'key',
  title: 'title',
  summary: 'title',
  status: 'status',
  state: 'status',
  assignee: 'person',
  author: 'person',
  user: 'person',
  who: 'person',
  label: 'label',
  labels: 'label',
  repo: 'repo',
  branch: 'branch',
  number: 'number',
  pr: 'number',
  project: 'project',
  type: 'type',
  issuetype: 'type',
  component: 'component',
  components: 'component',
  team: 'team',
};

const KEY_RE = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;
const MAX_QUERY = 500;
const MAX_REGEX = 200;

// ------------------------------------------------------------------------------------------------------------- lexer

type Tok =
  | { k: 'lp' | 'rp' | 'and' | 'or' | 'not' }
  | { k: 'word'; v: string }
  | { k: 'phrase'; v: string }
  | { k: 'regex'; src: string; flags: string }
  | { k: 'field'; name: string; v: string; regex?: { src: string; flags: string } };

function readQuoted(s: string, i: number): { v: string; end: number } | undefined {
  // s[i] is the opening quote.
  let out = '';
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j]!;
    if (c === '\\' && j + 1 < s.length) {
      out += s[++j];
    } else if (c === '"') return { v: out, end: j + 1 };
    else out += c;
  }
  return undefined;
}

function readRegex(s: string, i: number): { src: string; flags: string; end: number } | undefined {
  // s[i] is the opening slash.
  let inClass = false;
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j]!;
    if (c === '\\') j++;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      let e = j + 1;
      while (e < s.length && /[a-z]/.test(s[e]!)) e++;
      return j > i + 1 ? { src: s.slice(i + 1, j), flags: s.slice(j + 1, e), end: e } : undefined;
    }
  }
  return undefined;
}

const BREAK = /[\s()&|]/;

function lex(s: string): Tok[] | string {
  const out: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (/\s/.test(c)) i++;
    else if (c === '(') (out.push({ k: 'lp' }), i++);
    else if (c === ')') (out.push({ k: 'rp' }), i++);
    else if (c === '&') (out.push({ k: 'and' }), (i += s[i + 1] === '&' ? 2 : 1));
    else if (c === '|') (out.push({ k: 'or' }), (i += s[i + 1] === '|' ? 2 : 1));
    else if (c === '!' ) (out.push({ k: 'not' }), i++);
    else if (c === '"') {
      const q = readQuoted(s, i);
      if (!q) return 'A quote is not closed.';
      out.push({ k: 'phrase', v: q.v });
      i = q.end;
    } else if (c === '/') {
      const r = readRegex(s, i);
      if (r) {
        out.push({ k: 'regex', src: r.src, flags: r.flags });
        i = r.end;
      } else {
        let e = i;
        while (e < s.length && !BREAK.test(s[e]!)) e++;
        out.push({ k: 'word', v: s.slice(i, e) });
        i = e;
      }
    } else {
      let e = i;
      while (e < s.length && !BREAK.test(s[e]!)) {
        if (s[e] === ':' && /^[A-Za-z]+$/.test(s.slice(i, e)) && FIELD_NAMES[s.slice(i, e).toLowerCase()]) break;
        e++;
      }
      const head = s.slice(i, e);
      if (s[e] === ':' && FIELD_NAMES[head.toLowerCase()]) {
        const name = head.toLowerCase();
        let j = e + 1;
        if (s[j] === '"') {
          const q = readQuoted(s, j);
          if (!q) return 'A quote is not closed.';
          out.push({ k: 'field', name, v: q.v });
          i = q.end;
        } else if (s[j] === '/') {
          const r = readRegex(s, j);
          if (r) {
            out.push({ k: 'field', name, v: r.src, regex: { src: r.src, flags: r.flags } });
            i = r.end;
          } else {
            let f = j;
            while (f < s.length && !BREAK.test(s[f]!)) f++;
            out.push({ k: 'field', name, v: s.slice(j, f) });
            i = f;
          }
        } else {
          let f = j;
          while (f < s.length && !BREAK.test(s[f]!)) f++;
          out.push({ k: 'field', name, v: s.slice(j, f) });
          i = f;
        }
      } else {
        if (head === 'AND') out.push({ k: 'and' });
        else if (head === 'OR') out.push({ k: 'or' });
        else if (head === 'NOT') out.push({ k: 'not' });
        else out.push({ k: 'word', v: head });
        i = e;
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------------ parser

function makeRegex(src: string, flags: string): RegExp | string {
  if (src.length > MAX_REGEX) return `The regex /${src.slice(0, 20)}…/ is too long (over ${MAX_REGEX} characters).`;
  const clean = flags.replace(/[gy]/g, '');
  try {
    return new RegExp(src, clean);
  } catch (err) {
    return `Invalid regex /${src}/${flags}: ${err instanceof Error ? err.message.replace(/^Invalid regular expression: /, '').replace(/^\/.*\/[a-z]*: /, '') : String(err)}`;
  }
}

class ParseError extends Error {}

class Parser {
  private p = 0;
  constructor(private readonly toks: Tok[]) {}

  run(): Node | undefined {
    if (this.toks.length === 0) return undefined;
    const n = this.or();
    if (this.p < this.toks.length) throw new ParseError(this.toks[this.p]!.k === 'rp' ? 'A ) has no matching (.' : 'Unexpected term.');
    return n;
  }

  private starts(t: Tok | undefined): boolean {
    return t !== undefined && (t.k === 'word' || t.k === 'phrase' || t.k === 'regex' || t.k === 'field' || t.k === 'lp' || t.k === 'not');
  }

  private or(): Node {
    let a = this.and();
    while (this.toks[this.p]?.k === 'or') {
      this.p++;
      if (!this.starts(this.toks[this.p])) throw new ParseError('Expected a term after ||.');
      a = { t: 'or', a, b: this.and() };
    }
    return a;
  }

  private and(): Node {
    let a = this.not();
    for (;;) {
      const t = this.toks[this.p];
      if (t?.k === 'and') {
        this.p++;
        if (!this.starts(this.toks[this.p])) throw new ParseError('Expected a term after &&.');
        a = { t: 'and', a, b: this.not() };
      } else if (this.starts(t)) a = { t: 'and', a, b: this.not() };
      else return a;
    }
  }

  private not(): Node {
    if (this.toks[this.p]?.k === 'not') {
      this.p++;
      if (!this.starts(this.toks[this.p])) throw new ParseError('Expected a term after !.');
      return { t: 'not', a: this.not() };
    }
    return this.atom();
  }

  private atom(): Node {
    const t = this.toks[this.p];
    if (!t) throw new ParseError('The query ends early.');
    if (t.k === 'and' || t.k === 'or') throw new ParseError(`Expected a term before ${t.k === 'and' ? '&&' : '||'}.`);
    if (t.k === 'rp') throw new ParseError('A ) has no matching (.');
    this.p++;
    if (t.k === 'lp') {
      if (this.toks[this.p]?.k === 'rp') throw new ParseError('Empty parentheses.');
      const n = this.or();
      if (this.toks[this.p]?.k !== 'rp') throw new ParseError('A ( is not closed: add a ).');
      this.p++;
      return n;
    }
    if (t.k === 'word') {
      if (KEY_RE.test(t.v)) return { t: 'key', v: t.v.toUpperCase() };
      if (/^#\d+$/.test(t.v)) return { t: 'num', v: Number(t.v.slice(1)) };
      return { t: 'word', v: t.v };
    }
    if (t.k === 'phrase') return { t: 'phrase', v: t.v };
    if (t.k === 'regex') {
      const re = makeRegex(t.src, t.flags);
      if (typeof re === 'string') throw new ParseError(re);
      return { t: 'regex', re };
    }
    if (t.k === 'field') {
      const field = FIELD_NAMES[t.name]!;
      if (t.regex) {
        const re = makeRegex(t.regex.src, t.regex.flags);
        if (typeof re === 'string') throw new ParseError(re);
        return { t: 'field', field, v: t.v, re };
      }
      return { t: 'field', field, v: t.v };
    }
    throw new ParseError('Unexpected term.');
  }
}

/** Parses a query. An empty query is `{ok: true, node: undefined}`; a bad one is `{ok: false, error}`, never a throw. */
export function parseQuery(text: string): Parsed {
  const s = text.trim();
  if (s.length === 0) return { ok: true, node: undefined, plain: true, words: [] };
  if (s.length > MAX_QUERY) return { ok: false, error: `The filter is too long (over ${MAX_QUERY} characters).` };
  const toks = lex(s);
  if (typeof toks === 'string') return { ok: false, error: toks };
  try {
    const node = new Parser(toks).run();
    const free = (t: Tok): boolean => (t.k === 'word' && !KEY_RE.test(t.v) && !/^#\d+$/.test(t.v)) || t.k === 'phrase';
    return { ok: true, node, plain: toks.every(free), words: toks.filter(free).map((t) => (t as { v: string }).v) };
  } catch (err) {
    if (err instanceof ParseError) return { ok: false, error: err.message };
    throw err;
  }
}

// ----------------------------------------------------------------------------------------------------------- matcher

function lower(s: string | undefined): string {
  return (s ?? '').toLowerCase();
}

/** Every searchable text of an item, one per field (the number as #12). */
function textsOf(item: FilterItem): string[] {
  // The issue type too, so a plain "story", "task" or "bug" finds them
  return [item.key, item.title, item.status, item.person, item.type, ...(item.labels ?? []), item.repo, item.branch, item.number === undefined ? undefined : `#${item.number}`].filter((x): x is string => x !== undefined && x !== '');
}

/** The lower-case text a plain word is looked for in: all the fields, and the bare number. */
export function hayOf(item: FilterItem): string {
  return `${textsOf(item).join('\n')} ${item.number ?? ''}`.toLowerCase();
}

function keyTokenIn(text: string, key: string): boolean {
  const lowered = text.toLowerCase();
  const k = key.toLowerCase();
  for (let from = lowered.indexOf(k); from >= 0; from = lowered.indexOf(k, from + 1)) {
    const before = from === 0 ? '' : lowered[from - 1]!;
    const after = lowered[from + k.length] ?? '';
    if (!/[a-z0-9_-]/.test(before) && !/[a-z0-9_]/.test(after) && !(after === '-' && /\d/.test(lowered[from + k.length + 1] ?? ''))) return true;
  }
  return false;
}

const FIELD_GET: Record<Field, (i: FilterItem) => (string | undefined)[]> = {
  key: (i) => [i.key],
  title: (i) => [i.title],
  status: (i) => [i.status],
  person: (i) => [i.person],
  label: (i) => [...(i.labels ?? [])],
  repo: (i) => [i.repo],
  branch: (i) => [i.branch],
  number: (i) => [i.number === undefined ? undefined : String(i.number)],
  project: (i) => [i.project ?? (i.key && KEY_RE.test(i.key) ? i.key.slice(0, i.key.lastIndexOf('-')) : undefined)],
  type: (i) => [i.type],
  component: (i) => [...(i.components ?? [])],
  team: (i) => [...(i.team ?? [])],
};

function fieldValues(item: FilterItem, f: Field): string[] {
  return FIELD_GET[f](item).filter((x): x is string => !!x);
}

function test(re: RegExp, text: string): boolean {
  re.lastIndex = 0;
  return re.test(text);
}

function evaluate(n: Node, item: FilterItem, ctx: FilterContext): boolean {
  switch (n.t) {
    case 'and':
      return evaluate(n.a, item, ctx) && evaluate(n.b, item, ctx);
    case 'or':
      return evaluate(n.a, item, ctx) || evaluate(n.b, item, ctx);
    case 'not':
      return !evaluate(n.a, item, ctx);
    case 'word':
    case 'phrase':
      return hayOf(item).includes(n.v.toLowerCase());
    case 'key':
      return lower(item.key) === n.v.toLowerCase() || keyTokenIn(item.title, n.v) || keyTokenIn(item.branch ?? '', n.v);
    case 'num':
      return item.number === n.v;
    case 'regex':
      return textsOf(item).some((x) => test(n.re, x));
    case 'field': {
      const values = fieldValues(item, n.field);
      if (n.re) return values.some((v) => test(n.re!, v));
      let want = n.v.toLowerCase();
      if (n.field === 'person' && want === 'me') want = lower(ctx.me) || 'me';
      if (n.field === 'key') return values.some((v) => v.toLowerCase() === want) || (KEY_RE.test(n.v) && keyTokenIn(item.title, n.v));
      if (n.field === 'number') return values.some((v) => v === want.replace(/^#/, ''));
      // A team's id is matched whole (`team:31415` is that team, never every id that contains it); its name as any other value.
      if (n.field === 'team' && /^\d+$/.test(want)) return values.some((v) => v === want);
      if (n.field === 'person' && ctx.me && want === lower(ctx.me)) return values.some((v) => v.toLowerCase() === want);
      // A `*` in a field value is a wildcard over the whole value (`branch:dependabot/*`, `author:*[bot]`).
      if (want.includes('*')) {
        const glob = new RegExp('^' + want.split('*').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
        return values.some((v) => glob.test(v));
      }
      return values.some((v) => v.toLowerCase().includes(want));
    }
  }
}

// ------------------------------------------------------------------------------------------------------ vocabulary

/** Groups of words that mean the same. The first of each group is the canonical form. Replaceable with `setSynonyms` (a tunable). */
export const DEFAULT_SYNONYMS: readonly (readonly string[])[] = [
  ['e2e', 'end-to-end', 'end to end', 'endtoend', 'integration test', 'integration tests'],
  ['pr', 'pull request', 'pull-request', 'merge request'],
  ['test', 'qa', 'spec', 'check'],
  ['bug', 'defect', 'fault', 'fix', 'regression'],
  ['doc', 'documentation', 'readme'],
  ['auth', 'authentication', 'login', 'sign-in', 'signin'],
  ['config', 'configuration', 'settings'],
  ['ui', 'frontend', 'front-end', 'interface'],
  ['perf', 'performance', 'speed'],
  ['dep', 'dependency', 'dependencies'],
  ['refactor', 'cleanup', 'clean-up'],
];

const STOP = new Set(['the', 'a', 'an', 'for', 'of', 'to', 'in', 'on', 'with', 'and', 'or', 'is', 'are', 'it', 'by', 'at', 'from']);

let groups: readonly (readonly string[])[] = DEFAULT_SYNONYMS;
let phrases: [string, string][];
let words = new Map<string, string>();

export function stem(w: string): string {
  let s = w;
  if (s.length > 4 && s.endsWith('ies')) s = `${s.slice(0, -3)}y`;
  else if (s.length > 4 && s.endsWith('ing')) s = s.slice(0, -3);
  else if (s.length > 4 && s.endsWith('ed')) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith('es') && /(s|x|ch|sh)es$/.test(s)) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss')) s = s.slice(0, -1);
  return s;
}

function compile(): void {
  phrases = [];
  words = new Map();
  for (const g of groups) {
    for (const form of g.slice(1)) if (/[\s-]/.test(form)) phrases.push([form.toLowerCase(), g[0]!.toLowerCase()]);
    for (const form of g) if (!/[\s-]/.test(form)) words.set(stem(form.toLowerCase()), stem(g[0]!.toLowerCase()));
  }
  phrases.sort((a, b) => b[0].length - a[0].length);
}
compile();

/** Replace the synonym table (or put the default back with `undefined`). The index of any list is rebuilt on its next use. */
export function setSynonyms(next: readonly (readonly string[])[] | undefined): void {
  groups = next ?? DEFAULT_SYNONYMS;
  compile();
  cache = new WeakMap();
}

/** Lower-case, synonyms folded to one form, stemmed words, stop words dropped. */
export function normalise(text: string): string[] {
  let t = ` ${text.toLowerCase()} `;
  for (const [phrase, canon] of phrases) t = t.split(phrase).join(` ${canon} `);
  const out: string[] = [];
  for (const raw of t.split(/[^a-z0-9]+/)) {
    if (!raw || STOP.has(raw)) continue;
    const s = stem(raw);
    out.push(words.get(s) ?? s);
  }
  return out;
}

/** True when `a` and `b` differ by at most one insertion, deletion, substitution or swap of two neighbours. */
export function editDistanceAtMostOne(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

function trigrams(w: string): Set<string> {
  const p = `  ${w} `;
  const out = new Set<string>();
  for (let i = 0; i + 3 <= p.length; i++) out.add(p.slice(i, i + 3));
  return out;
}

/** The share of `q`'s trigrams that `t` also has: 1 when q is a prefix or a piece of t. */
export function containment(q: string, t: string): number {
  const a = trigrams(q);
  const b = trigrams(t);
  let n = 0;
  for (const g of a) if (b.has(g)) n++;
  return a.size === 0 ? 0 : n / a.size;
}

// -------------------------------------------------------------------------------------------------------- the index

export interface Index {
  n: number;
  /** term -> item index -> weighted count */
  tf: Map<string, Map<number, number>>;
  df: Map<string, number>;
  len: number[];
  avg: number;
  vocab: string[];
}

const W_TITLE = 3;
const W_TAG = 2;
const K1 = 1.4;
const B = 0.6;
let cache = new WeakMap<readonly FilterItem[], Index>();

function fieldsOf(item: FilterItem): [string, number][] {
  return [
    [item.title, W_TITLE],
    [[...(item.labels ?? []), ...(item.components ?? [])].join(' '), W_TAG],
    [item.description ? item.description.slice(0, 600) : '', 1],
    [[item.key, item.status, item.person, item.repo, item.branch].join(' '), 1],
  ];
}

/** The BM25 index of a list. Built once per list (and again when the synonym table changes); a refresh makes a new list, so a new index. */
export function buildIndex(items: readonly FilterItem[]): Index {
  const tf = new Map<string, Map<number, number>>();
  const len: number[] = [];
  items.forEach((item, i) => {
    let total = 0;
    for (const [text, w] of fieldsOf(item)) {
      for (const term of normalise(text)) {
        let m = tf.get(term);
        if (!m) tf.set(term, (m = new Map()));
        m.set(i, (m.get(i) ?? 0) + w);
        total += w;
      }
    }
    len.push(total);
  });
  const df = new Map<string, number>();
  for (const [t, m] of tf) df.set(t, m.size);
  const sum = len.reduce((a, b) => a + b, 0);
  return { n: items.length, tf, df, len, avg: sum > 0 ? sum / len.length : 1, vocab: [...tf.keys()] };
}

function indexOf(items: readonly FilterItem[]): Index {
  const hit = cache.get(items);
  if (hit && hit.n === items.length) return hit;
  const built = buildIndex(items);
  cache.set(items, built);
  return built;
}

/** For one query term: the index terms it stands for and how sure we are (exact 1, one typo 0.8, a piece of a longer word 0.7). */
function expand(q: string, idx: Index): Map<string, number> {
  const out = new Map<string, number>();
  if (idx.tf.has(q)) out.set(q, 1);
  if (q.length >= 4) {
    for (const t of idx.vocab) {
      if (out.has(t)) continue;
      if (q.length >= 5 && t.length >= 5 && editDistanceAtMostOne(q, t)) out.set(t, 0.8);
      else if (t.length >= q.length && containment(q, t) >= 0.85) out.set(t, 0.7);
    }
  }
  return out;
}

/**
 * Relevance 0..1 per item index for the query terms; items matching none are absent. Each term is scored with BM25 and
 * scaled so the best item for that term is 1; the terms are averaged weighted by their idf, so a rare term counts for more
 * than a common one and a term nothing in the list has counts the most (it drags every item down).
 */
export function relevance(idx: Index, terms: string[]): Map<number, number> {
  const unseen = Math.log(1 + (idx.n + 0.5) / 0.5);
  const sums = new Map<number, number>();
  let weights = 0;
  for (const q of terms) {
    const scores = new Map<number, number>();
    let weight = 0;
    for (const [t, sure] of expand(q, idx)) {
      const idf = Math.log(1 + (idx.n - (idx.df.get(t) ?? 0) + 0.5) / ((idx.df.get(t) ?? 0) + 0.5));
      weight = Math.max(weight, idf);
      for (const [i, f] of idx.tf.get(t) ?? []) {
        const s = sure * idf * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * idx.len[i]!) / idx.avg)));
        if (s > (scores.get(i) ?? 0)) scores.set(i, s);
      }
    }
    weights += weight || unseen;
    const top = Math.max(...scores.values());
    for (const [i, s] of scores) sums.set(i, (sums.get(i) ?? 0) + (weight * s) / top);
  }
  const out = new Map<number, number>();
  for (const [i, v] of sums) out.set(i, v / weights);
  return out;
}

// ------------------------------------------------------------------------------------------------------------- public

export interface Suggestion {
  /** A query that finds something. A click applies it. */
  query: string;
  why: string;
}

export interface FilterResult {
  /** The ids that match exactly, in the list's own order. */
  ids: string[];
  total: number;
  /** Set when the query does not parse: every item is then shown. */
  error?: string;
  /** `all` for no filter, `exact` for the parsed query, `related` when related items are listed (nothing matched exactly, or the toggle is on). */
  mode: 'all' | 'exact' | 'related';
  /** Related items by relevance (0..1), best first. Never repeats an exact hit. Only a free-text query has them. */
  related: { id: string; relevance: number }[];
  /** "Did you mean": corrected queries, each checked to find something. Only when nothing matched exactly, or the toggle is on. */
  suggestions: Suggestion[];
  /** Everything to show: the exact hits, then the related ones. */
  shown: string[];
}

export interface FilterOptions extends FilterContext {
  /** The Semantic toggle: related items and suggestions are offered even when there are exact hits. */
  semantic?: boolean;
  /** Internal: used while checking a suggestion, so it does not suggest in turn. */
  plainOnly?: boolean;
}

/** The cut-off for "related", as a share of a perfect match. The tunable `filter.semantic.minRelevancePct`. */
export function minRelevance(): number {
  return tunable('filter.semantic.minRelevancePct') / 100;
}

const KEYISH = /^([A-Za-z][A-Za-z0-9]*)-([A-Za-z0-9]*[0-9][A-Za-z0-9]*|[OoIl]+)$/;
const MAX_SUGGESTIONS = 5;

function vocabulary(items: readonly FilterItem[]): { keys: string[]; terms: string[] } {
  const keys = new Set<string>();
  const terms = new Set<string>();
  for (const i of items) {
    if (i.key) keys.add(i.key);
    // A pull request has no key of its own; the ticket keys in its title and branch count.
    for (const m of `${i.title} ${i.branch ?? ''}`.matchAll(/\b[A-Za-z][A-Za-z0-9]*-\d+\b/g)) keys.add(m[0].toUpperCase());
    for (const text of [i.title, ...(i.labels ?? []), i.status ?? '', i.person ?? '']) for (const w of text.toLowerCase().split(/[^a-z0-9-]+/)) if (w.length >= 3) terms.add(w);
  }
  return { keys: [...keys], terms: [...terms] };
}

/** `query` with the first (case-insensitive) `from` replaced by `to`. */
function swap(query: string, from: string, to: string): string {
  const at = query.toLowerCase().indexOf(from.toLowerCase());
  return at < 0 ? query : `${query.slice(0, at)}${to}${query.slice(at + from.length)}`;
}

function didYouMean(items: readonly FilterItem[], query: string, queryWords: string[], ctx: FilterContext): Suggestion[] {
  const out: Suggestion[] = [];
  const seen = new Set<string>([query.trim().toLowerCase()]);
  const add = (q: string, why: string): void => {
    const k = q.trim().toLowerCase();
    if (seen.has(k) || out.length >= MAX_SUGGESTIONS) return;
    seen.add(k);
    if (filterItems(items, q, { ...ctx, plainOnly: true }).ids.length > 0) out.push({ query: q, why });
  };
  const vocab = vocabulary(items);
  const fixes: string[] = [];
  let changed = false;
  for (const w of queryWords) {
    const km = KEYISH.exec(w);
    if (km) {
      const upper = w.toUpperCase();
      if (vocab.keys.some((k) => k.toUpperCase() === upper)) {
        fixes.push(w);
        continue;
      }
      const digits = `${km[1]}-${km[2]!.replace(/[Oo]/g, '0').replace(/[Il]/g, '1')}`.toUpperCase();
      const near = vocab.keys.filter((k) => k.toUpperCase() === digits || editDistanceAtMostOne(k.toUpperCase(), upper));
      for (const c of near) add(swap(query, w, c), `${w} looks like the key ${c}`);
      fixes.push(near[0] ?? w);
      if (near[0]) changed = true;
      continue;
    }
    const lw = w.toLowerCase();
    if (vocab.terms.some((t) => t.includes(lw))) {
      fixes.push(w);
      continue;
    }
    let best: string | undefined;
    if (lw.length >= 5) best = vocab.terms.find((t) => t.length >= 5 && editDistanceAtMostOne(lw, t));
    if (best) {
      fixes.push(best);
      changed = true;
      add(swap(query, w, best), `${w} looks like ${best}`);
      continue;
    }
    // A synonym the loaded items actually use: e2e -> end-to-end.
    const folded = normalise(lw)[0];
    const group = groups.find((g) => g.some((f) => f.toLowerCase() === lw) || (folded !== undefined && stem(g[0]!.toLowerCase()) === folded));
    const alt = group?.find((f) => f.toLowerCase() !== lw && items.some((i) => hayOf(i).includes(f.toLowerCase())));
    if (alt) {
      add(swap(query, w, alt), `${w} can also be written ${alt}`);
      fixes.push(alt);
      changed = true;
    } else fixes.push(w);
  }
  if (changed && fixes.length > 1) add(fixes.join(' '), 'every word corrected');
  return out;
}

/**
 * The two-stage filter. Stage 1 is the exact search and is always first. Stage 2, only when stage 1 found nothing or the
 * toggle is on, offers "Did you mean" queries (typos in words and keys, synonyms) and related items ranked by BM25 relevance.
 * A query with an operator, a field or a regex never goes to stage 2; neither does a pure ticket key (but a key one slip
 * away from a real one is still suggested).
 */
export function filterItems(items: readonly FilterItem[], query: string, ctx: FilterOptions = {}): FilterResult {
  const total = items.length;
  const everything = items.map((i) => i.id);
  const base = { total, related: [] as FilterResult['related'], suggestions: [] as Suggestion[] };
  const parsed = parseQuery(query);
  if (!parsed.ok) return { ...base, ids: everything, error: parsed.error, mode: 'all', shown: everything };
  if (!parsed.node) return { ...base, ids: everything, mode: 'all', shown: everything };
  const node = parsed.node;
  const ids = items.filter((i) => evaluate(node, i, ctx)).map((i) => i.id);
  const result: FilterResult = { ...base, ids, mode: 'exact', shown: ids };
  if (ctx.plainOnly || (ids.length > 0 && !ctx.semantic)) return result;
  const lone = node.t === 'key' ? [node.v] : [];
  if (parsed.plain && parsed.words.length > 0) {
    result.suggestions = didYouMean(items, query, parsed.words, ctx);
    const terms = normalise(parsed.words.join(' '));
    if (terms.length > 0) {
      const rel = relevance(indexOf(items), terms);
      const min = minRelevance();
      const hit = new Set(ids);
      result.related = [...rel]
        .map(([i, r]) => ({ id: items[i]!.id, relevance: Math.min(1, r) }))
        .filter((r) => r.relevance >= min && !hit.has(r.id))
        .sort((a, b) => b.relevance - a.relevance);
    }
  } else if (ids.length === 0 && lone.length > 0) result.suggestions = didYouMean(items, query, lone, ctx);
  if (result.related.length > 0) {
    result.mode = 'related';
    result.shown = [...ids, ...result.related.map((r) => r.id)];
  }
  return result;
}

/** "3 of 12", or "12" for no filter. */
export function countLabel(r: Pick<FilterResult, 'shown' | 'total' | 'mode'>): string {
  return r.mode === 'all' ? `${r.total}` : `${r.shown.length} of ${r.total}`;
}

/** The line above related items. */
export const RELATED_LABEL = 'No exact matches: showing related (semantic)';
export const RELATED_LABEL_ALSO = 'Also related (semantic)';

// ---------------------------------------------------------------------------------------------------------- adapters

export function prFilterItem(row: { repo: string; number: number; title: string; author: string; headRef: string; labels?: readonly string[]; review?: string; ci?: string; draft?: boolean }): FilterItem {
  const status = [row.draft ? 'draft' : 'open', row.review ?? '', row.ci ? `ci ${row.ci}` : ''].filter(Boolean).join(' ');
  return { id: `${row.repo}#${row.number}`, title: row.title, status, person: row.author, labels: row.labels ?? [], repo: row.repo, branch: row.headRef, number: row.number };
}

/** `team` is the ticket's Jira Team; `null` when the site has a Team field and the ticket has no team; absent when that is not known. */
export function ticketFilterItem(t: { key: string; summary: string; status: string; assignee: string | null; labels?: readonly string[]; components?: readonly string[]; description?: string; type?: string; team?: { id: string; name: string } | null }): FilterItem {
  const team = t.team === undefined ? undefined : t.team === null ? [] : [...new Set([t.team.name, t.team.id])];
  return { id: t.key, key: t.key, title: t.summary, status: t.status, person: t.assignee ?? 'unassigned', labels: t.labels ?? [], ...(t.components ? { components: t.components } : {}), ...(t.description ? { description: t.description } : {}), ...(t.type ? { type: t.type } : {}), ...(team ? { team } : {}) };
}

// ------------------------------------------------------------------------------------------------------ ignore patterns

export interface IgnoreMatcher {
  /** Patterns that do not parse, with why. They ignore nothing (an ignore list never hides everything by mistake). */
  errors: { pattern: string; error: string }[];
  /** True when any pattern matches the item. */
  matches(item: FilterItem): boolean;
}

/** The query names this field somewhere (a `team:` pattern, also under `!`, `&&` or `||`). */
export function usesField(n: Node, field: Field): boolean {
  switch (n.t) {
    case 'and':
    case 'or':
      return usesField(n.a, field) || usesField(n.b, field);
    case 'not':
      return usesField(n.a, field);
    case 'field':
      return n.field === field;
    default:
      return false;
  }
}

/**
 * `jobs.prs.ignore` / `jobs.tickets.ignore`: each entry is one live-filter query (exact words, "phrases", /regex/i, `||`, `&&`, `!`)
 * with the field prefixes (`author:`, `branch:`, `title:`, `label:`, `repo:`, and for tickets `project:`, `type:`, `component:`,
 * `team:`, `status:`, `summary:`). An item is ignored when ANY entry matches it. Exact matching only: no related items, no suggestions.
 * Whether an item may be hidden at all (approvals and J.O.B.S runs never are) is decided by the caller, `partitionIgnored`.
 * A pattern that names `team:` (`!team:Fixture` hides every other team's ticket and every ticket with no team) applies only to an item
 * whose team is known: it hides no ServiceNow record, and on a site with no Team field it hides nothing at all (never everything).
 */
export function ignoreMatcher(patterns: readonly string[], ctx: FilterContext = {}): IgnoreMatcher {
  const errors: IgnoreMatcher['errors'] = [];
  const nodes: { node: Node; team: boolean }[] = [];
  for (const raw of patterns) {
    const pattern = raw.trim();
    if (!pattern) continue;
    const parsed = parseQuery(pattern);
    if (!parsed.ok) errors.push({ pattern, error: parsed.error });
    else if (parsed.node) nodes.push({ node: parsed.node, team: usesField(parsed.node, 'team') });
  }
  return { errors, matches: (item) => nodes.some((n) => !(n.team && item.team === undefined) && evaluate(n.node, item, ctx)) };
}

/** Splits items into the ones to show and the ignored ones. `exempt` items (a pending approval, a run J.O.B.S started) always stay. */
export function partitionIgnored<T>(items: readonly T[], toFilterItem: (t: T) => FilterItem, matcher: IgnoreMatcher, exempt: (t: T) => boolean = () => false): { kept: T[]; ignored: T[] } {
  const kept: T[] = [];
  const ignored: T[] = [];
  for (const t of items) (exempt(t) || !matcher.matches(toFilterItem(t)) ? kept : ignored).push(t);
  return { kept, ignored };
}
