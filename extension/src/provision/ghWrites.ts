// The two WRITE argv builders the `likeRepo` copy needs beyond github/gh.ts's B9p set (topics and merge options). They live here, in provision/**, because github/** belongs to the
// start-up work this round; the same functions are listed under "Pending edits" in the handover for a later move into github/gh.ts. Both touch a repository J.O.B.S created (the executor has
// already checked the marker): topics are only ADDED (the list sent is the union), and merge options set only the keys the spec gives. No delete, rename, visibility or transfer. Pure.

import type { MergeOptions } from './spec.js';

const host = (h: string | undefined): string[] => (h ? ['--hostname', h] : []);

/** `PUT repos/<owner>/<name>/topics`: replaces the topic list, so the caller sends the union of what exists and what the spec adds. */
export const provisionTopicsArgs = (h: string | undefined, owner: string, name: string, topics: string[]): string[] => [
  'api', ...host(h), '-X', 'PUT', `repos/${owner}/${name}/topics`, ...topics.flatMap((t) => ['-f', `names[]=${t}`]),
];

const SNAKE: Record<keyof MergeOptions, string> = {
  allowSquashMerge: 'allow_squash_merge',
  allowMergeCommit: 'allow_merge_commit',
  allowRebaseMerge: 'allow_rebase_merge',
  deleteBranchOnMerge: 'delete_branch_on_merge',
};

/** `PATCH repos/<owner>/<name>`: only the merge-option keys present. Nothing else of the repository is touched by this call. */
export const provisionMergeOptionsArgs = (h: string | undefined, owner: string, name: string, m: MergeOptions): string[] => [
  'api', ...host(h), '-X', 'PATCH', `repos/${owner}/${name}`, ...(Object.keys(SNAKE) as (keyof MergeOptions)[]).flatMap((k) => (m[k] === undefined ? [] : ['-F', `${SNAKE[k]}=${m[k] ? 'true' : 'false'}`])),
];
