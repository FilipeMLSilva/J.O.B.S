//
//   Score (per candidate): the repo's name in the title (5), in a label or component (6, exact), in the description (3), in a comment or
//   other research block (3); the full `owner/name` written anywhere (5); a file path the ticket mentions that EXISTS in that checkout
//   (4 each, at most 8); a past ticket of the archive that was worked in that repo (2 each, at most 4); a docs hit under that checkout (2
//   each, at most 4). A single short word as a repo name ("api") only counts in a label/component or as `owner/name`.
//
//   Decide: "named" evidence = a name hit. Winners: named candidates scoring at least MIN_SCORE and at least CO_WINNER_RATIO of the best
//   named one (several winners = a multi-repo run). With no named candidate: those scoring at least MIN_SCORE and within the ratio of the
//   best; more than one of those is a TIE, because circumstantial evidence cannot say "all of them". Winners that are the same repo (two
//   clones, or one name under two owners) are alternatives, not parts of one change: also a tie. A tie asks; nothing clear falls back to the
//   configured repos; a candidate that is not a local checkout is never invented. No `vscode` import, no git.
//
//  a TITLE HINT is a word of a checkout's name no other candidate's name has ("app" of acme-app,
//   "management" of acme-admin) written as a word in the title (2, not a name hit). When the winners were chosen without the title and the
//   title hints at a checkout that did not win, the ticket asks instead of guessing.

export const WEIGHTS = {
  title: 5,
  label: 6,
  description: 3,
  research: 3,
  fullRef: 5,
  path: 4,
  pathCap: 8,
  past: 2,
  pastCap: 4,
  docs: 2,
  docsCap: 4,
  titleHint: 2,
} as const;
/** A candidate needs at least this to win anything. */
export const MIN_SCORE = 3;
/** Co-winners score at least this share of the best. */
export const CO_WINNER_RATIO = 0.7;
const MAX_PATHS = 20;

export interface Checkout {
  /** Absolute path of the checkout. */
  path: string;
  /** What to call it: `owner/name` from the origin remote when there is one, else the folder name. */
  name: string;
  /** Lower-case `owner/name` (the host is ignored) or the lower-case folder name when there is no remote. */
  key: string;
  /** The `[host/]owner/name` argument for `gh --repo`, when the remote could be read. */
  ghName?: string;
  where: 'workspace' | 'child' | 'configured';
  /** The workspace folder IS this checkout. */
  isWorkspace?: boolean;
  /** Named by `jobs.repo` or `jobs.routing.repos`. */
  configured?: boolean;
  /** `jobs.repo` itself. */
  isDefault?: boolean;
}

export interface DeduceTicket {
  key: string;
  title: string;
  description: string;
  labels: string[];
  components?: string[];
}

/** The research blocks, as far as this file needs them. */
export interface EvidenceBlock {
  source: string;
  title?: string;
  text: string;
  ref?: string;
}

export interface DeduceInput {
  ticket: DeduceTicket;
  candidates: Checkout[];
  blocks: EvidenceBlock[];
  /** Repo names (or `owner/name`) the past tickets named by the archive blocks were worked in: one entry per past ticket. */
  pastRepos: { ticket: string; repos: string[] }[];
  /** Does this checkout hold this relative path? */
  exists: (checkoutPath: string, rel: string) => Promise<boolean>;
}

export interface Scored {
  checkout: Checkout;
  score: number;
  /** A name hit: the ticket (or its research) names this repo. */
  named: boolean;
  reasons: string[];
  /** The word of its name the title says, when it is a title hint. */
  titleHint?: string;
  /** The title or a label/component names it. */
  byTitle?: boolean;
}

export type Deduction =
  | { kind: 'single'; chosen: Scored; scored: Scored[]; why: string }
  | { kind: 'multi'; chosen: Scored[]; scored: Scored[]; why: string }
  | { kind: 'ask'; candidates: Scored[]; scored: Scored[]; why: string }
  | { kind: 'fallback'; chosen: Checkout[]; scored: Scored[]; why: string }
  | { kind: 'none'; scored: Scored[]; reason: string };

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The repo part of a checkout's name (`widget-api` of `acme/widget-api`). */
export function repoPart(name: string): string {
  const parts = name.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? name;
}

/** A regex for the repo name: its words in order, joined by one optional separator, not inside a longer word. */
export function nameRegex(repo: string): RegExp | undefined {
  const words = repo
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.length === 0 || words.join('').length < 3) return undefined;
  return new RegExp(`(?<![a-z0-9])${words.map(escapeRe).join('[-_ .]?')}(?![a-z0-9])`, 'i');
}

const isSingleShortWord = (repo: string): boolean => !/[^a-z0-9]/i.test(repo.trim()) && repo.trim().length <= 4;

const nameWords = (name: string): string[] => repoPart(name).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);

/** The words of a checkout's name that no other candidate's name has. */
function distinctWords(c: Checkout, all: readonly Checkout[]): string[] {
  const others = new Set(all.filter((o) => o !== c && !samePathOf(o.path, c.path)).flatMap((o) => nameWords(o.name)));
  return nameWords(c.name).filter((w) => !others.has(w));
}
const samePathOf = (a: string, b: string): boolean => a.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === b.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** Paths a text mentions (`src/a/b.ts` shapes; no URLs, no dates), at most MAX_PATHS, in order of first appearance. */
export function mentionedPaths(text: string): string[] {
  const clean = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ');
  const found: string[] = [];
  for (const m of clean.matchAll(/(?<![\w@.-])(?:\.\/)?((?:[\w@.-]+\/)+[\w@.-]+)(?![\w/])/g)) {
    const p = m[1]!.replace(/[.,;:]+$/, '');
    const parts = p.split('/');
    if (parts.some((s) => s === '' || s === '..' || s === '.')) continue;
    if (parts.every((s) => /^\d+$/.test(s))) continue;
    if (!found.includes(p)) found.push(p);
    if (found.length >= MAX_PATHS) break;
  }
  return found;
}

export async function scoreCandidates(input: DeduceInput): Promise<Scored[]> {
  const { ticket, blocks } = input;
  const title = ticket.title ?? '';
  const description = ticket.description ?? '';
  const tags = [...(ticket.labels ?? []), ...(ticket.components ?? [])].map((t) => String(t).trim()).filter(Boolean);
  const research = blocks.filter((b) => b.source !== 'archive' && b.source !== 'docs');
  const researchText = research.map((b) => `${b.title ?? ''}\n${b.text}`).join('\n');
  const allText = `${title}\n${description}\n${researchText}`;
  const paths = mentionedPaths(allText);
  const docRefs = blocks.filter((b) => b.source === 'docs' && b.ref).map((b) => b.ref!.replace(/\\/g, '/'));
  const out: Scored[] = [];
  for (const c of input.candidates) {
    const reasons: string[] = [];
    let score = 0;
    let named = false;
    const add = (points: number, why: string): void => {
      score += points;
      reasons.push(`${why} (+${points})`);
    };
    const repo = repoPart(c.name);
    const re = nameRegex(repo);
    const short = isSingleShortWord(repo);
    const tagHit = tags.find((t) => norm(t) === norm(repo) || norm(t) === norm(c.name));
    let byTitle = false;
    if (tagHit) {
      named = true;
      byTitle = true;
      add(WEIGHTS.label, `a label or component is "${tagHit}"`);
    }
    if (re && !short) {
      if (re.test(title)) {
        named = true;
        byTitle = true;
        add(WEIGHTS.title, `the title names ${repo}`);
      }
      if (re.test(description)) {
        named = true;
        add(WEIGHTS.description, `the description names ${repo}`);
      }
      if (re.test(researchText)) {
        named = true;
        add(WEIGHTS.research, `a comment or linked item names ${repo}`);
      }
    }
    if (c.name.includes('/') && allText.toLowerCase().includes(c.name.toLowerCase())) {
      named = true;
      add(WEIGHTS.fullRef, `${c.name} is written out`);
    }
    let pathPoints = 0;
    for (const p of paths) {
      if (pathPoints >= WEIGHTS.pathCap) break;
      if (await input.exists(c.path, p).catch(() => false)) {
        pathPoints += WEIGHTS.path;
        add(WEIGHTS.path, `${p} exists here`);
      }
    }
    let past = 0;
    for (const pr of input.pastRepos) {
      if (past >= WEIGHTS.pastCap) break;
      if (pr.repos.some((r) => r.toLowerCase() === c.key || r.toLowerCase() === c.name.toLowerCase() || repoPart(r).toLowerCase() === repo.toLowerCase())) {
        past += WEIGHTS.past;
        add(WEIGHTS.past, `the earlier ticket ${pr.ticket} was worked here`);
      }
    }
    let docs = 0;
    const base = c.path.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
    for (const ref of docRefs) {
      if (docs >= WEIGHTS.docsCap) break;
      const low = ref.toLowerCase();
      if (low.startsWith(`${base}/`) || low.split('/').includes(repo.toLowerCase())) {
        docs += WEIGHTS.docs;
        add(WEIGHTS.docs, `a docs hit is under ${repo}`);
      }
    }
    let titleHint: string | undefined;
    if (!byTitle) {
      titleHint = distinctWords(c, input.candidates).find((w) => new RegExp(`(?<![a-z0-9])${escapeRe(w)}(?![a-z0-9])`, 'i').test(title));
      if (titleHint) add(WEIGHTS.titleHint, `the title says "${titleHint}"`);
    }
    out.push({ checkout: c, score, named, reasons, ...(titleHint ? { titleHint } : {}), ...(byTitle ? { byTitle } : {}) });
  }
  return out.sort((a, b) => b.score - a.score || Number(!!b.checkout.configured) - Number(!!a.checkout.configured) || a.checkout.name.localeCompare(b.checkout.name));
}

const samePath = (a: string, b: string): boolean => a.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === b.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** The configured repos as a fallback: the workspace folder when it IS a checkout, `jobs.repo`, then the routing entries. */
export function fallbackSet(candidates: Checkout[]): Checkout[] {
  const picks: Checkout[] = [];
  const add = (c: Checkout | undefined): void => {
    if (c && !picks.some((p) => samePath(p.path, c.path))) picks.push(c);
  };
  for (const c of candidates) if (c.isWorkspace) add(c);
  for (const c of candidates) if (c.isDefault) add(c);
  for (const c of candidates) if (c.configured) add(c);
  return picks;
}

const sameRepo = (a: Checkout, b: Checkout): boolean => a.key === b.key || repoPart(a.name).toLowerCase() === repoPart(b.name).toLowerCase();

export function decide(scored: Scored[], candidates: Checkout[]): Deduction {
  if (candidates.length === 0) {
    return { kind: 'none', scored, reason: 'No git checkout was found: the workspace folder is not a repository and holds none (looked one and two levels down), and no configured repo has a local checkout.' };
  }
  if (candidates.length === 1) {
    return { kind: 'single', chosen: scored[0] ?? { checkout: candidates[0]!, score: 0, named: false, reasons: [] }, scored, why: `${candidates[0]!.name} is the only checkout` };
  }
  const named = scored.filter((s) => s.named && s.score >= MIN_SCORE);
  const pool = named.length > 0 ? named : scored.filter((s) => s.score >= MIN_SCORE);
  if (pool.length > 0) {
    const top = pool[0]!.score;
    const winners = pool.filter((s) => s.score >= top * CO_WINNER_RATIO);
    const alike = winners.some((a, i) => winners.slice(i + 1).some((b) => sameRepo(a.checkout, b.checkout)));
    const tie = winners.length > 1 && (named.length === 0 || alike);
    if (tie) {
      return {
        kind: 'ask',
        candidates: winners,
        scored,
        why: alike ? 'more than one checkout is the same repository, so they are alternatives, not parts of one change' : 'the evidence is equal between these checkouts and nothing in the ticket names one of them',
      };
    }
    // Chosen without the title while the title points at another checkout: ask, with both.
    const hinted = winners.some((w) => w.byTitle) ? [] : scored.filter((s) => s.titleHint && !winners.includes(s));
    if (hinted.length > 0) {
      return {
        kind: 'ask',
        candidates: [...winners, ...hinted],
        scored,
        why: `${winners.map((w) => w.checkout.name).join(', ')} ${winners.length === 1 ? 'is' : 'are'} named in the ticket, but its title says "${hinted[0]!.titleHint}", which points at ${hinted.map((h) => h.checkout.name).join(', ')}`,
      };
    }
    if (winners.length === 1) return { kind: 'single', chosen: winners[0]!, scored, why: winners[0]!.reasons.join('; ') };
    return { kind: 'multi', chosen: winners, scored, why: `the ticket names ${winners.map((w) => w.checkout.name).join(', ')}` };
  }
  const fb = fallbackSet(candidates);
  if (fb.length > 0) {
    return { kind: 'fallback', chosen: fb, scored, why: `nothing in the ticket points at one checkout, so the configured ${fb.length === 1 ? 'repo' : 'repos'} ${fb.length === 1 ? 'is' : 'are'} used (${fb.map((c) => c.name).join(', ')})` };
  }
  return { kind: 'ask', candidates: scored, scored, why: 'nothing in the ticket points at one checkout and no repo is configured' };
}

export async function deduceRepos(input: DeduceInput): Promise<Deduction> {
  const scored = await scoreCandidates(input);
  return decide(scored, input.candidates);
}

/** The question for a tie: every candidate with its reasons. Data for the person; the answer picks one or more. */
export function askText(candidates: readonly Scored[], ticketKey: string, why: string): { title: string; detail: string; label: string } {
  const lines = candidates.map((c) => `- ${c.checkout.name} (${c.checkout.path}): ${c.reasons.length > 0 ? c.reasons.join('; ') : 'no evidence in the ticket'}`);
  const top = candidates[0]!.checkout.name;
  return {
    title: `Which repository does ${ticketKey} change?`,
    detail: `J.O.B.S could not tell: ${why}.\n\n${lines.join('\n')}\n\n"Use ${top}" works in the first one. Choose "Answer in chat" to pick another, or several (the ticket spans them).`,
    label: `Use ${top}`,
  };
}
