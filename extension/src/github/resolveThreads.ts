// B7b M4 (intake 18.3): resolving a review thread after J.O.B.S's marked reply on it. `vscode`-free.
//
// Three deterministic pieces:
//   - `replyAllowsResolve`: from the reply text the job produced and the job's explicit flag. A reply that asks a question, disagrees, is unsure, carries no
//     provenance marker, or comes without `resolve: true` never resolves a thread (a missed resolve is a person's click; a wrong one hides an open point).
//   - the grant: the live allow-list (live/allowList.ts) lets the GraphQL `resolveReviewThread` mutation through ONLY for a thread id listed in a `ResolveGrant`,
//     which is made from the threads J.O.B.S itself read for ONE pull request (`resolveMarkedThreads`). A thread of another pull request is refused there.
//   - `resolveMarkedThreads`: reads that PR's threads, and resolves a thread only when its LAST comment is the marked reply, it is not resolved yet and the
//     decision above says yes. The floor `provenance-marker` is met because the resolve carries no text and only follows a marked reply.

import { hasProvenanceMarker } from '../provenance/index.js';
import { stripProvenanceMarker } from '../provenance/marker.js';
import { parseRepoRef } from '../repoRef.js';
import type { CommandRunner } from '../live/ports.js';

/** The one mutation. A resolve carries no text of its own. */
export const RESOLVE_THREAD_MUTATION = 'mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}';

/** The one read of a pull request's threads (the last comment of each, to see that the marked reply is there). Never a mutation. */
export const PR_THREADS_READ_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{id isResolved comments(last:1){nodes{body}}}}}}}';

export const THREAD_ID_RE = /^[A-Za-z0-9_=-]{1,100}$/;

export interface ResolveGrant {
  readonly kind: 'resolve-grant';
  readonly repo: string;
  readonly number: number;
  readonly threadIds: readonly string[];
}

/** A grant for the threads of ONE pull request. Made by `resolveMarkedThreads` from the threads it read. */
export function resolveGrantFor(pr: { repo: string; number: number }, threadIds: readonly string[]): ResolveGrant {
  return Object.freeze({ kind: 'resolve-grant' as const, repo: pr.repo, number: pr.number, threadIds: Object.freeze([...threadIds]) });
}

export function isResolveGrant(x: unknown): x is ResolveGrant {
  return typeof x === 'object' && x !== null && (x as { kind?: unknown }).kind === 'resolve-grant' && Array.isArray((x as { threadIds?: unknown }).threadIds);
}

const QUESTION_WORDS = /\b(could you|can you|would you|do you want|did you mean|what do you think|please (?:clarify|confirm|advise)|let me know)\b/i;
/** Words that always keep a thread open: the reply disagrees, is unsure, or says it was not done. */
const DISAGREE_OR_UNSURE =
  /\b(disagree|do not agree|don'?t agree|not sure|unsure|i'?m not convinced|won'?t fix|will not|not going to|not changed|not changing|no change|left it|left as is|keep(?:ing)? (?:it|this) as|wontfix|out of scope|deferred?|in a follow-?up|as a follow-?up|for now|later)\b/i;
/**
 *words that describe a fix as often as they hedge one. They keep the thread open only when the reply does not report the fix as done.
 */
const HEDGE = /\b(won'?t|wouldn'?t|cannot|can'?t|unable|rather than|instead of|however|follow-?up)\b/i;
/** The reply reports the change as made: it leads with done / fixed / addressed, or names the commit that made it. */
const DONE = /^\s*(done|fixed|addressed|changed|updated|moved|removed|added|renamed|resolved|applied)\b|\b(?:in|by|with) (?:commit )?`?[0-9a-f]{7,40}`?\b/i;

export type ResolveDecision = { ok: true } | { ok: false; why: string };

/** Whether a thread may be resolved after this reply. `resolve` is the job's explicit flag. */
export function replyAllowsResolve(reply: { text: string; resolve?: boolean }): ResolveDecision {
  if (!hasProvenanceMarker(reply.text)) return { ok: false, why: 'the reply carries no "Written by J.O.B.S" marker, so it is not a reply of J.O.B.S' };
  const body = stripProvenanceMarker(reply.text).trim();
  if (!body) return { ok: false, why: 'the reply text is empty' };
  if (reply.resolve !== true) return { ok: false, why: "the job's flag does not say resolve" };
  if (body.includes('?') || QUESTION_WORDS.test(body)) return { ok: false, why: 'the reply asks a question, so the thread waits for the answer' };
  if (DISAGREE_OR_UNSURE.test(body) || (HEDGE.test(body) && !DONE.test(body))) return { ok: false, why: 'the reply disagrees, is unsure or defers, so the thread stays open for the reviewer' };
  return { ok: true };
}

export interface ThreadReply {
  /** The review thread's GraphQL node id. */
  threadId: string;
  /** The text J.O.B.S posted as its reply (with the marker). */
  text: string;
  /** The job's explicit flag: it says this thread may be resolved. */
  resolve: boolean;
}

export interface ResolveDeps {
  /** A runner over the live allow-list: with a grant, the resolve mutation for that grant's threads is allowed. */
  makeRunner: (grant?: ResolveGrant) => CommandRunner;
}

interface ThreadNode {
  id: string;
  isResolved: boolean;
  last: string;
}

function parseThreads(stdout: string): ThreadNode[] | undefined {
  try {
    const nodes = (JSON.parse(stdout) as { data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: Array<{ id?: unknown; isResolved?: unknown; comments?: { nodes?: Array<{ body?: unknown }> } }> } } } } }).data?.repository?.pullRequest?.reviewThreads?.nodes;
    if (!Array.isArray(nodes)) return undefined;
    return nodes.flatMap((n) => (typeof n.id === 'string' && THREAD_ID_RE.test(n.id) ? [{ id: n.id, isResolved: n.isResolved === true, last: typeof n.comments?.nodes?.[0]?.body === 'string' ? n.comments.nodes[0].body : '' }] : []));
  } catch {
    return undefined;
  }
}

const flat = (s: string): string => stripProvenanceMarker(s).replace(/\s+/g, ' ').trim();

/** Resolves the threads whose marked, agreeing reply is their last comment. Returns one plain line per reply. */
export async function resolveMarkedThreads(input: { repo: string; number: number; replies: readonly ThreadReply[] }, deps: ResolveDeps): Promise<string> {
  const ref = parseRepoRef(input.repo);
  if (!ref || !Number.isInteger(input.number) || input.number <= 0) return 'Not resolved: give the pull request as repo (owner/name) and number.';
  const read = await deps.makeRunner().run('gh', ['api', 'graphql', '--hostname', ref.host, '-f', `query=${PR_THREADS_READ_QUERY}`, '-F', `owner=${ref.owner}`, '-F', `name=${ref.repo}`, '-F', `number=${input.number}`]).catch(() => undefined);
  const threads = read && read.code === 0 ? parseThreads(read.stdout) : undefined;
  if (!threads) return `Not resolved: the threads of ${input.repo}#${input.number} could not be read, so none was touched.`;
  const byId = new Map(threads.map((t) => [t.id, t]));
  const grant = resolveGrantFor({ repo: input.repo, number: input.number }, threads.map((t) => t.id));
  const runner = deps.makeRunner(grant);
  const lines: string[] = [];
  for (const r of input.replies) {
    const thread = byId.get(r.threadId);
    if (!thread) {
      lines.push(`${r.threadId}: not a thread of this pull request (${input.repo}#${input.number}), refused.`);
      continue;
    }
    if (thread.isResolved) {
      lines.push(`${r.threadId}: already resolved.`);
      continue;
    }
    const decision = replyAllowsResolve(r);
    if (!decision.ok) {
      lines.push(`${r.threadId}: left open, ${decision.why}.`);
      continue;
    }
    if (!hasProvenanceMarker(thread.last) || !flat(thread.last).includes(flat(r.text))) {
      lines.push(`${r.threadId}: left open, your marked reply is not the last comment of the thread (post it first, or the reviewer wrote after it).`);
      continue;
    }
    try {
      const out = await runner.run('gh', ['api', 'graphql', '--hostname', ref.host, '-f', `query=${RESOLVE_THREAD_MUTATION}`, '-F', `id=${r.threadId}`]);
      lines.push(out.code === 0 ? `${r.threadId}: resolved.` : `${r.threadId}: left open, GitHub did not resolve it (${(out.stderr || 'unknown error').slice(0, 120)}).`);
    } catch (err) {
      lines.push(`${r.threadId}: left open, ${err instanceof Error ? err.message.slice(0, 160) : 'refused'}.`);
    }
  }
  return lines.join('\n');
}
