// Citations are VERIFIED, deterministically, before anything is shown. The model synthesises findings from gathered blocks; it never fetches.
// Then this verifier (pure code, NO model) checks every citation against reality:
//   - a file:line exists in the research checkout at the research commit and the quoted text is in those lines (secrets masked on both sides);
//   - a commit sha exists in the repository;
//   - a ticket key resolves through Jira (a quote must be in text that is not injection-suspect);
//   - a Confluence page id resolves (a quote must be in its text);
//   - what the PO wrote is really in the PO's ticket text;
//   - "found nowhere" is searched again, in the places named.
// A finding with any citation that does not verify, or without the minimum evidence its kind needs, is DROPPED from the panel and counted as `unsupported`
// (never shown as fact). Nothing here reaches the network except the same read-only ports the sources use. No `vscode` import.

import { promises as fsp, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { detectInjection } from '../injection.js';
import { maskSecrets } from '../../record/masking.js';
import type { OpenedRepo } from './codeAccess.js';
import { resolveCitedPath, ticketBody, type ResearchEnv } from './sourceKit.js';
import type { Citation, Finding, PoTicketText } from './types.js';

export type Verdict = { ok: true } | { ok: false; why: string };

/** What the verifier asks of the world. Every method is a read. */
export interface VerifyEnv {
  repos: readonly OpenedRepo[];
  po: PoTicketText;
  /** The cited file's text, or undefined when there is no such file inside the checkout. */
  readFile(repo: OpenedRepo, path: string): Promise<string | undefined>;
  commitSubject(sha: string): Promise<string | undefined>;
  /** A ticket's text, split into what may be quoted and what is injection-suspect (a comment that tries to give orders). Undefined when it does not resolve. */
  ticket(key: string): Promise<{ trusted: string; suspect: string } | undefined>;
  page(id: string): Promise<string | undefined>;
  /** True when `term` really is nowhere in the places named. */
  absent(term: string, places: readonly ('code' | 'docs' | 'confluence')[]): Promise<boolean>;
}

export const norm = (s: string): string =>
  s
    .replace(/^\s*\d+:\s?/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/** The quote is in `text` (whitespace and case do not matter; line-number prefixes the blocks carry are ignored; secrets are masked on both sides). */
export function quoteIn(quote: string, text: string): boolean {
  const q = norm(maskSecrets(quote));
  return q.length >= 3 && norm(maskSecrets(text)).includes(q);
}

const MAX_SPAN = 80;

export async function verifyCitation(c: Citation, env: VerifyEnv): Promise<Verdict> {
  const bad = (why: string): Verdict => ({ ok: false, why });
  switch (c.kind) {
    case 'code': {
      if (!Number.isInteger(c.line) || c.line < 1) return bad(`line ${String(c.line)} is not a line number`);
      const end = c.endLine ?? c.line;
      if (!Number.isInteger(end) || end < c.line || end - c.line > MAX_SPAN) return bad(`lines ${c.line}-${String(end)} are not a short range`);
      const at = resolveCitedPath(env.repos, c.path);
      if (!at) return bad(`${c.path} is not a path inside the checkout`);
      const text = await env.readFile(at.repo, at.path);
      if (text === undefined) return bad(`${c.path} does not exist at the research commit`);
      const lines = text.split(/\r?\n/);
      if (c.line > lines.length) return bad(`${c.path} has ${lines.length} lines, not ${c.line}`);
      const span = lines.slice(c.line - 1, Math.min(end, lines.length)).join('\n');
      return quoteIn(c.quote, span) ? { ok: true } : bad(`the quote is not in ${c.path}:${c.line}-${end}`);
    }
    case 'commit': {
      if (!/^[0-9a-f]{7,40}$/.test(c.sha)) return bad(`"${String(c.sha).slice(0, 12)}" is not a commit id`);
      const subject = await env.commitSubject(c.sha);
      if (subject === undefined) return bad(`commit ${c.sha.slice(0, 10)} does not exist`);
      return c.quote === undefined || quoteIn(c.quote, subject) ? { ok: true } : bad(`the quote is not in the subject of commit ${c.sha.slice(0, 10)}`);
    }
    case 'ticket': {
      if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(c.key)) return bad(`"${String(c.key).slice(0, 20)}" is not a ticket key`);
      const t = await env.ticket(c.key);
      if (!t) return bad(`${c.key} does not resolve in Jira`);
      if (c.quote === undefined) return { ok: true };
      if (quoteIn(c.quote, t.trusted)) return { ok: true };
      return quoteIn(c.quote, t.suspect) ? bad(`the quote from ${c.key} is text that tries to give orders; it is data, not evidence`) : bad(`the quote is not in ${c.key}`);
    }
    case 'page': {
      if (!/^\d{1,12}$/.test(c.id)) return bad(`"${String(c.id).slice(0, 20)}" is not a page id`);
      const text = await env.page(c.id);
      if (text === undefined) return bad(`page ${c.id} does not resolve in Confluence`);
      return c.quote === undefined || quoteIn(c.quote, text) ? { ok: true } : bad(`the quote is not on page ${c.id}`);
    }
    case 'po-text': {
      const all = [env.po.title, ticketBody(env.po)].join('\n');
      return quoteIn(c.quote, all) ? { ok: true } : bad('that is not what the ticket says');
    }
    case 'absence': {
      if (typeof c.term !== 'string' || c.term.trim().length < 3) return bad('no term to look for');
      const places = (c.searched ?? []).filter((p): p is 'code' | 'docs' | 'confluence' => p === 'code' || p === 'docs' || p === 'confluence');
      if (places.length === 0) return bad('no place was named for the search');
      return (await env.absent(c.term, places)) ? { ok: true } : bad(`"${c.term}" IS found in ${places.join(', ')}`);
    }
    default:
      return bad('unknown citation');
  }
}

const isPo = (c: Citation): boolean => c.kind === 'po-text';

/** What each kind needs at minimum, so a finding cannot stand on a citation that says nothing about its claim. */
export function structureProblem(f: Pick<Finding, 'kind' | 'evidence'>): string | undefined {
  const ev = f.evidence;
  if (ev.length === 0) return 'no evidence';
  const others = ev.filter((c) => !isPo(c));
  switch (f.kind) {
    case 'contradiction':
      return ev.some(isPo) && others.length > 0 ? undefined : 'a contradiction needs what the ticket says and what the source says';
    case 'sources-disagree': {
      const kinds = new Set(others.map((c) => (c.kind === 'code' ? `code:${c.path}` : c.kind === 'page' ? `page:${c.id}` : c.kind === 'ticket' ? `ticket:${c.key}` : c.kind)));
      return kinds.size >= 2 ? undefined : 'sources that disagree need two different sources';
    }
    case 'duplicate':
      return ev.some((c) => c.kind === 'ticket') ? undefined : 'a duplicate needs the other ticket';
    case 'untestable-ac':
      return ev.some(isPo) ? undefined : 'an untestable criterion must quote the criterion';
    case 'unknown-term':
      return ev.some((c) => c.kind === 'absence') ? undefined : 'an unknown term needs the search that found nothing';
    case 'unsupported-claim':
      return ev.some(isPo) && others.length > 0 ? undefined : 'an unsupported claim needs the claim and what the sources say';
    default:
      return others.length > 0 ? undefined : 'this needs a source, not only the ticket';
  }
}

/** True when every citation verifies and the evidence has the shape its kind needs. `why` names the first thing that failed. */
export async function verifyFinding(f: Pick<Finding, 'kind' | 'evidence'>, env: VerifyEnv): Promise<Verdict> {
  const shape = structureProblem(f);
  if (shape) return { ok: false, why: shape };
  for (const c of f.evidence) {
    const v = await verifyCitation(c, env);
    if (!v.ok) return v;
  }
  return { ok: true };
}

// ------------------------------------------------------------------------------------------------------------------ the real environment

/** The words a term may be written as in code and docs: `Gift Card` -> `gift[ _-]?card` (matches `giftCard`, `gift_card`, `gift-card`). */
export function termPattern(term: string): string | undefined {
  const words = term
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
  if (words.length === 0 || words.join('').length < 3) return undefined;
  return words.join('[ _-]?');
}

async function readInside(repo: OpenedRepo, path: string): Promise<string | undefined> {
  try {
    const root = realpathSync.native(resolve(repo.root));
    const abs = join(root, path);
    const real = realpathSync.native(abs);
    const rel = relative(root, real);
    if (rel.startsWith('..') || isAbsolute(rel)) return undefined; // a link that leaves the checkout is not evidence
    const st = await fsp.stat(real);
    if (!st.isFile() || st.size > 2_000_000) return undefined;
    return await fsp.readFile(real, 'utf8');
  } catch {
    return undefined;
  }
}

/** The verifier's view of a research run: the same read-only ports the sources used. */
export function verifyEnvFor(env: ResearchEnv): VerifyEnv {
  const tickets = new Map<string, Promise<{ trusted: string; suspect: string } | undefined>>();
  return {
    repos: env.repos,
    po: env.ticket,
    readFile: readInside,
    async commitSubject(sha) {
      for (const r of env.repos) {
        const info = await r.git.commitInfo(sha);
        if (info) return info.subject;
      }
      return undefined;
    },
    ticket(key) {
      let p = tickets.get(key);
      if (!p) {
        p = (async () => {
          if (!env.jira) return undefined;
          let raw;
          try {
            raw = await env.jira.issue(key, ['summary', 'description', 'comment']);
          } catch {
            return undefined;
          }
          const f = (raw['fields'] ?? {}) as Record<string, unknown>;
          let trusted = `${typeof f['summary'] === 'string' ? f['summary'] : ''}\n${typeof f['description'] === 'string' ? f['description'] : ''}`;
          let suspect = '';
          // Comments: the same two sources the research read (`researchContext`), split by the injection detector.
          try {
            const ctx = await env.jira.researchContext(key, { maxComments: 20 });
            for (const c of ctx.comments) {
              if (detectInjection(c.body).length > 0) suspect += `\n${c.body}`;
              else trusted += `\n${c.body}`;
            }
          } catch {
            // comments are optional evidence
          }
          // A suspect summary or description is not trusted either.
          if (detectInjection(trusted).length > 0) {
            suspect += `\n${trusted}`;
            trusted = '';
          }
          return { trusted, suspect };
        })();
        tickets.set(key, p);
      }
      return p;
    },
    async page(id) {
      if (!env.confluence || !env.confluence.hasToken()) return undefined;
      try {
        const p = await env.confluence.reader.view(id, 'markdown');
        return `${p.title}\n${p.body}`;
      } catch {
        return undefined;
      }
    },
    async absent(term, places) {
      const pattern = termPattern(term);
      if (!pattern) return false;
      if (places.includes('code') || places.includes('docs')) {
        for (const r of env.repos) {
          try {
            if ((await r.git.grep(['grep', '-n', '-I', '-i', '-E', '-e', pattern])).trim().length > 0) return false;
          } catch {
            return false; // a search that could not run proves nothing: not "absent"
          }
        }
      }
      if (places.includes('confluence')) {
        if (!env.confluence || !env.confluence.hasToken()) return false;
        try {
          const hits = await env.confluence.reader.search({ query: term, limit: 5 });
          for (const h of hits) {
            const p = await env.confluence.reader.view(h.id, 'markdown');
            if (new RegExp(pattern, 'i').test(`${p.title}\n${p.body}`)) return false;
          }
        } catch {
          return false;
        }
      }
      return true;
    },
  };
}
