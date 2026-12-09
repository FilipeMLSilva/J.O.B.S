// Re-check: a re-review after the comments were addressed. J.O.B.S takes the earlier review comments (yours on someone
// else's PR, or others' on yours), reads the commits that landed after each one, and gives each comment a verdict:
// addressed, partly addressed or not addressed, with evidence from the new commits. A DRAFT only: the text is held and
// posting needs the approval port.
//
// The deterministic facts come first and are free: which files the later commits touched, whether the thread got a
// reply, the patch for the commented file. A comment whose file no later commit touched and that got no reply is "not
// addressed" without asking a model. Only the rest is judged by the model (the `recheck` prompt, defined once in
// jobs-expose/prompts), because "really addressed" is a judgement.

import type { BudgetLimits } from '../budget/ports.js';
import { GhCliApi, type GhApiPort } from '../inbox/ghApi.js';
import type { GitHubClient } from '../github/client.js';
import type { CommandRunner } from '../live/ports.js';
import { firstJsonObject, sidecarModelAsk, type ModelAsk } from './modelAsk.js';
import type { AddressedPrescreen } from '../models/prescreen.js';
import { ticketKeyOfPr, type RecheckResult, type Rechecker } from './prActions.js';
import type { PrSource, RepoTarget } from './prSource.js';
import type { CommentVerdict, RecheckDraft, RecheckItem } from './types.js';

function arr(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? (v as Record<string, unknown>[]) : [];
}
function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}
function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}
const login = (v: unknown): string => str(obj(v).login);

/** One earlier comment with what is known about it before any model is asked. */
export interface CommentFacts {
  id: number;
  author: string;
  path: string;
  line: number | null;
  body: string;
  /** The commit the comment was made on. */
  commitId: string;
  replies: { author: string; body: string }[];
  /** True when a commit after `commitId` touched `path`. */
  fileTouched: boolean;
  /** The patch of `path` since `commitId`, cut to a fixed length. */
  patch: string;
}

const PATCH_CHARS = 1800;
const QUOTE_CHARS = 240;
const MAX_COMMENTS = 20;

export function quoteOf(body: string): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  return flat.length > QUOTE_CHARS ? `${flat.slice(0, QUOTE_CHARS)}...` : flat;
}

export interface RecheckReadDeps {
  api: GhApiPort;
  me: string;
}

/** The earlier comments and what changed after each, from `gh api` reads only. */
export async function readCommentFacts(api: GhApiPort, t: RepoTarget, number: number, me: string, headSha: string, prAuthor: string): Promise<{ facts: CommentFacts[]; commitsSince: number }> {
  const inline = arr((await api.get(`repos/${t.slug}/pulls/${number}/comments?per_page=100`)).body);
  const repliesOf = new Map<number, { author: string; body: string }[]>();
  for (const c of inline) {
    const parent = Number(c.in_reply_to_id);
    if (Number.isInteger(parent) && parent > 0) repliesOf.set(parent, [...(repliesOf.get(parent) ?? []), { author: login(c.user), body: str(c.body) }]);
  }
  const mine = prAuthor.toLowerCase() === me.toLowerCase();
  // Yours on someone else's PR; on your own PR, everyone else's. A reply inside a thread is not a comment to re-check.
  const top = inline.filter((c) => !(Number(c.in_reply_to_id) > 0) && (mine ? login(c.user).toLowerCase() !== me.toLowerCase() : login(c.user).toLowerCase() === me.toLowerCase())).slice(0, MAX_COMMENTS);
  const touched = new Map<string, Map<string, string>>();
  const filesSince = async (from: string): Promise<Map<string, string>> => {
    const hit = touched.get(from);
    if (hit) return hit;
    const files = new Map<string, string>();
    if (from && headSha && from !== headSha) {
      const cmp = obj((await api.get(`repos/${t.slug}/compare/${from}...${headSha}`)).body);
      for (const f of arr(cmp.files)) files.set(str(f.filename), str(f.patch));
    }
    touched.set(from, files);
    return files;
  };
  const facts: CommentFacts[] = [];
  for (const c of top) {
    const id = Number(c.id);
    const commitId = str(c.commit_id) || str(c.original_commit_id);
    const files = await filesSince(commitId);
    const path = str(c.path);
    facts.push({
      id,
      author: login(c.user),
      path,
      line: typeof c.line === 'number' ? c.line : typeof c.original_line === 'number' ? c.original_line : null,
      body: str(c.body),
      commitId,
      replies: repliesOf.get(id) ?? [],
      fileTouched: files.has(path),
      patch: (files.get(path) ?? '').slice(0, PATCH_CHARS),
    });
  }
  const commits = arr((await api.get(`repos/${t.slug}/pulls/${number}/commits`)).body);
  const firstSeen = facts.map((f) => commits.findIndex((c) => str(c.sha) === f.commitId)).filter((i) => i >= 0);
  const commitsSince = firstSeen.length > 0 ? commits.length - 1 - Math.min(...firstSeen) : commits.length;
  return { facts, commitsSince };
}

const VERDICTS = new Set<CommentVerdict>(['addressed', 'partly', 'not']);

export function parseVerdicts(text: string): { summary: string; verdicts: Map<number, { verdict: CommentVerdict; evidence: string }> } | undefined {
  const parsed = obj(firstJsonObject(text));
  const items = arr(parsed.items);
  if (items.length === 0) return undefined;
  const verdicts = new Map<number, { verdict: CommentVerdict; evidence: string }>();
  for (const it of items) {
    const raw = str(it.verdict).toLowerCase().replace(/[\s_-]+/g, '');
    const verdict: CommentVerdict | undefined = raw === 'addressed' ? 'addressed' : raw === 'partly' || raw === 'partlyaddressed' ? 'partly' : raw === 'not' || raw === 'notaddressed' ? 'not' : undefined;
    const id = Number(it.id);
    if (verdict && VERDICTS.has(verdict) && Number.isInteger(id)) verdicts.set(id, { verdict, evidence: str(it.evidence).slice(0, 600) });
  }
  return verdicts.size === 0 ? undefined : { summary: str(parsed.summary).slice(0, 600), verdicts };
}

const LABEL: Record<CommentVerdict, string> = { addressed: 'Addressed', partly: 'Partly addressed', not: 'Not addressed' };

export function renderRecheckBody(items: readonly RecheckItem[], summary: string, commitsSince: number, headSha: string): string {
  const counts = (v: CommentVerdict): number => items.filter((i) => i.verdict === v).length;
  const lines = [
    `Re-check of ${items.length} earlier review comment${items.length === 1 ? '' : 's'} against ${commitsSince} later commit${commitsSince === 1 ? '' : 's'} (head ${headSha.slice(0, 7)}).`,
    `Addressed ${counts('addressed')}, partly addressed ${counts('partly')}, not addressed ${counts('not')}.`,
    ...(summary ? ['', summary] : []),
    '',
  ];
  items.forEach((i, n) => {
    lines.push(`${n + 1}. ${i.path ? `\`${i.path}${i.line ? `:${i.line}` : ''}\`` : 'General'}: **${LABEL[i.verdict]}**`);
    lines.push(`   > ${i.quote}`);
    lines.push(`   ${i.evidence}`);
  });
  lines.push('', 'This is a comment, not an approval.');
  return lines.join('\n');
}

export function blocksFor(facts: readonly CommentFacts[]): { comments: string; changes: string } {
  const comments = facts
    .map((f, n) => `[${n + 1}] id=${f.id} ${f.path}${f.line ? `:${f.line}` : ''} by ${f.author}\n${quoteOf(f.body)}${f.replies.length > 0 ? `\nReplies: ${f.replies.map((r) => `${r.author}: ${quoteOf(r.body)}`).join(' | ')}` : ''}`)
    .join('\n\n');
  const changes = facts.map((f, n) => `[${n + 1}] id=${f.id} patch of ${f.path} since the comment:\n${f.patch || '(no later commit touched this file)'}`).join('\n\n');
  return { comments, changes };
}

export function buildRecheckerFor(deps: {
  gh: CommandRunner;
  /** J.O.B.S's own GitHub client; without it the reads go through `gh api`. */
  github?: GitHubClient;
  cwd: string | undefined;
  sidecar: { request<T = unknown>(method: string, params: unknown): Promise<T> };
  storagePath: string;
  source: PrSource;
  budget?: () => BudgetLimits;
  maxContextChars?: () => number | undefined;
  ask?: ModelAsk;
  /** The light-model pre-screen. When it finds every touched comment still open, the development model is not asked. */
  prescreen?: AddressedPrescreen;
}): Rechecker {
  const ask = deps.ask ?? sidecarModelAsk(deps.sidecar, { storagePath: deps.storagePath, ...(deps.budget ? { budget: deps.budget } : {}), ...(deps.maxContextChars ? { maxContextChars: deps.maxContextChars } : {}) });
  return {
    async run({ repo, number }, hooks): Promise<RecheckResult> {
      try {
        const api = deps.github ? deps.github.rest(repo.host) : new GhCliApi(deps.gh, repo.host, deps.cwd);
        const me = obj((await api.get('user')).body).login;
        const pull = await deps.source.pull(repo, number);
        const { facts, commitsSince } = await readCommentFacts(api, repo, number, str(me), pull.headSha, pull.author);
        hooks.onFetched();
        if (facts.length === 0) return { kind: 'nothing', message: 'There are no earlier review comments of yours (or on your PR) to re-check.' };
        hooks.onDiff();
        const needModel = facts.filter((f) => f.fileTouched || f.replies.length > 0);
        const judged = new Map<number, { verdict: CommentVerdict; evidence: string }>();
        let summary = '';
        let prescreened = false;
        if (needModel.length > 0 && deps.prescreen) {
          const { comments, changes } = blocksFor(needModel);
          const pre = await deps.prescreen.run({ prTitle: pull.title, commentsBlock: comments, changesBlock: changes, ids: needModel.map((f) => f.id) });
          // Only a unanimous "not addressed" saves the development request; anything else goes on to the full judgement.
          if (pre && needModel.every((f) => pre.get(f.id)?.verdict === 'not')) {
            for (const f of needModel) judged.set(f.id, { verdict: 'not', evidence: `Pre-screened on the light model: ${pre.get(f.id)!.evidence || 'the later changes do not deal with it.'}` });
            summary = 'Pre-screened on the light model: every comment the later commits touched still looks open. No development-model request was made.';
            prescreened = true;
          }
        }
        if (needModel.length > 0 && !prescreened) {
          const { comments, changes } = blocksFor(needModel);
          const answer = await ask.ask('recheck', { PR_TITLE: pull.title, COMMENTS_BLOCK: comments, CHANGES_BLOCK: changes });
          if (!answer.ok) return answer.status === 'refused' ? { kind: 'refused', reason: answer.message } : { kind: 'error', message: answer.message };
          const parsed = parseVerdicts(answer.text);
          if (!parsed) return { kind: 'error', message: 'The model answered in a way that could not be read, so no verdicts were drafted.' };
          summary = parsed.summary;
          for (const [id, v] of parsed.verdicts) judged.set(id, v);
        }
        const items: RecheckItem[] = facts.map((f) => {
          const v = judged.get(f.id);
          // A comment the model did not answer for is never assumed addressed.
          const verdict: CommentVerdict = v?.verdict ?? 'not';
          const evidence = v?.evidence || (f.fileTouched || f.replies.length > 0 ? 'The model gave no verdict for this comment, so it stays not addressed.' : `No commit after ${f.commitId.slice(0, 7)} touched ${f.path || 'the file'}, and the thread has no reply.`);
          return { id: f.id, author: f.author, path: f.path, line: f.line, quote: quoteOf(f.body), verdict, evidence };
        });
        const ticketKey = ticketKeyOfPr(pull.title, pull.headRef);
        const draft: RecheckDraft = { ...(ticketKey ? { ticketKey } : {}), summary, items, body: renderRecheckBody(items, summary, commitsSince, pull.headSha) };
        return { kind: 'draft', draft };
      } catch (err) {
        return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
