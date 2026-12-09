// (W1 promotion, W4 ad-hoc start). Ad-hoc work starts in the regular checkout. When it is PROMOTED to a ticket and developed as
// one, it moves to the ticket's own worktree and follows the pipeline from there:
//
//   transferChanges   the regular checkout's uncommitted work -> the new worktree: tracked changes (staged and not) as ONE binary patch
//                     (`git diff --binary HEAD`, checked with `git apply --check` first, then `git apply --binary`; never --3way, so
//                     nothing is merged), untracked files by copy (a secret-named file stays where it is, and the person is told). A patch
//                     that does not apply on the fresh default branch, or an untracked file that collides, stops the run: "Needs you",
//                     naming the files, and nothing was changed anywhere. The regular checkout is READ only here.
//   clearTransferred  afterwards the person is asked whether to clear those changes in their folder. Nothing is discarded without a yes
//                     (and no approval mode answers it for them). Only the files that were transferred are touched.
//   freshenCheckout   W4: an ad-hoc start through J.O.B.S brings the regular checkout up to date with `git pull --ff-only` when its branch
//                     has an upstream. Never merge, rebase, stash, reset or force: a branch that cannot fast-forward is a stop that names
//                     the files; no network is a warning.
//
// No `vscode` import.

import { promises as fsp } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { NOT_A_REPO_MESSAGE } from './gitMessages.js';
import { isSecretFileName, type GitStep, type WtGit } from './gitOps.js';

const MAX_SHOWN = 20;

export interface TransferFs {
  exists(path: string): Promise<boolean>;
  copy(from: string, to: string): Promise<void>;
  /** Writes the patch to a file `git apply` can read, and returns its path. */
  writePatch(text: string): Promise<string>;
  remove(path: string): Promise<void>;
}

export const nodeTransferFs: TransferFs = {
  exists: async (p) => fsp.access(p).then(() => true, () => false),
  copy: async (from, to) => {
    await fsp.mkdir(dirname(to), { recursive: true });
    await fsp.copyFile(from, to);
  },
  writePatch: async (text) => {
    const file = join(tmpdir(), `jobs-promote-${process.pid}-${Date.now()}.patch`);
    await fsp.writeFile(file, text);
    return file;
  },
  remove: async (p) => {
    await fsp.rm(p, { force: true });
  },
};

export interface Transferred {
  tracked: string[];
  untracked: string[];
  /** Untracked files that look like secrets: left in the regular checkout. */
  leftBehind: string[];
}

export type TransferResult = { ok: true; moved: Transferred; nothing: boolean } | { ok: false; reason: string; files: string[] };

export interface TransferInput {
  /** The regular checkout. Read only. */
  from: WtGit;
  fromRoot: string;
  /** The new worktree. */
  to: WtGit;
  toRoot: string;
  trace: (line: string) => void;
  fs?: TransferFs;
}

const text = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The paths git names when `apply` refuses: `error: patch failed: <path>:<line>` and `error: <path>: patch does not apply`. */
export function conflictFiles(message: string): string[] {
  const found = new Set<string>();
  for (const line of message.split(/\r?\n/)) {
    const a = /^error: patch failed: (.+?):\d+\s*$/.exec(line);
    const b = /^error: (.+?): (?:patch does not apply|already exists in working directory|does not exist in index)\s*$/.exec(line);
    const p = a?.[1] ?? b?.[1];
    if (p) found.add(p);
  }
  return [...found];
}

function stopReason(files: string[], why: string): string {
  const shown = files.slice(0, MAX_SHOWN).join(', ');
  const more = files.length > MAX_SHOWN ? ` and ${files.length - MAX_SHOWN} more` : '';
  return `Your uncommitted work could not be moved onto the fresh default branch in the new worktree: ${why}${files.length > 0 ? ` (${shown}${more})` : ''}. Nothing was changed in your folder or in the worktree, and nothing was stashed, merged or discarded. Settle those files yourself (commit them, or bring your branch up to date), then run the ticket again.`;
}

export async function transferChanges(input: TransferInput): Promise<TransferResult> {
  const fs = input.fs ?? nodeTransferFs;
  const { trace } = input;
  let patchFile: string | undefined;
  try {
    const patch = await input.from.diffBinary();
    const untrackedAll = await input.from.untrackedPaths();
    const leftBehind = untrackedAll.filter((p) => isSecretFileName(p));
    const untracked = untrackedAll.filter((p) => !isSecretFileName(p));
    const tracked: string[] = [];
    for (const m of patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) tracked.push(m[2]!);

    // Preflight everything BEFORE changing anything, so a stop leaves both folders exactly as they were.
    const collisions: string[] = [];
    for (const p of untracked) if (await fs.exists(join(input.toRoot, p))) collisions.push(p);
    if (collisions.length > 0) return { ok: false, files: collisions, reason: stopReason(collisions, 'these new files already exist in the fresh default branch') };
    if (patch.trim() !== '') {
      patchFile = await fs.writePatch(patch.endsWith('\n') ? patch : `${patch}\n`);
      const checked: GitStep = await input.to.applyCheck(patchFile);
      if (!checked.ok) {
        const files = conflictFiles(checked.message);
        return { ok: false, files: files.length > 0 ? files : tracked, reason: stopReason(files.length > 0 ? files : tracked, 'the patch does not apply cleanly') };
      }
      const applied = await input.to.applyPatch(patchFile);
      if (!applied.ok) return { ok: false, files: tracked, reason: stopReason(tracked, `git apply failed: ${applied.message.split(/\r?\n/)[0]}`) };
    }
    for (const p of untracked) await fs.copy(join(input.fromRoot, p), join(input.toRoot, p));
    const nothing = patch.trim() === '' && untracked.length === 0;
    trace(`[jobs-devagent] promotion: moved ${tracked.length} changed and ${untracked.length} new file(s) into the worktree${leftBehind.length > 0 ? `; left ${leftBehind.length} secret-named file(s) where they are` : ''}`);
    return { ok: true, moved: { tracked, untracked, leftBehind }, nothing };
  } catch (err) {
    return { ok: false, files: [], reason: `Your uncommitted work could not be moved: ${text(err)}. Nothing was changed.` };
  } finally {
    if (patchFile) await fs.remove(patchFile).catch(() => undefined);
  }
}

export interface ClearInput {
  from: WtGit;
  fromRoot: string;
  moved: Transferred;
  /** The question; true only on an explicit yes. */
  ask: (title: string, detail: string) => Promise<boolean>;
  trace: (line: string) => void;
  fs?: Pick<TransferFs, 'remove'>;
}

export type ClearResult = { kind: 'cleared'; files: string[] } | { kind: 'kept' } | { kind: 'nothing' } | { kind: 'failed'; message: string };

/** Asks whether to clear the transferred changes in the person's folder; on a yes restores exactly those tracked files to HEAD and deletes
 * exactly those new files. Without a yes nothing is touched. */
export async function clearTransferred(input: ClearInput): Promise<ClearResult> {
  const { moved } = input;
  const all = [...moved.tracked, ...moved.untracked];
  if (all.length === 0) return { kind: 'nothing' };
  const shown = all.slice(0, MAX_SHOWN).join('\n');
  const more = all.length > MAX_SHOWN ? `\n... and ${all.length - MAX_SHOWN} more` : '';
  const yes = await input.ask(
    `J.O.B.S: clear ${all.length} file${all.length === 1 ? '' : 's'} from your folder?`,
    `Your uncommitted work now also sits in the ticket's new worktree. Clearing restores these files in your own folder to their last commit and deletes the new ones; nothing else is touched.\n\nFiles:\n${shown}${more}\n\nKeep, and they stay in both places.`,
  );
  if (!yes) {
    input.trace('[jobs-devagent] promotion: your changes were kept in your folder');
    return { kind: 'kept' };
  }
  try {
    const restoreOk = moved.tracked.length === 0 ? ({ ok: true } as GitStep) : await input.from.restorePaths(moved.tracked);
    if (!restoreOk.ok) return { kind: 'failed', message: restoreOk.message };
    const rm = input.fs?.remove ?? nodeTransferFs.remove;
    for (const p of moved.untracked) await rm(join(input.fromRoot, p));
    input.trace(`[jobs-devagent] promotion: cleared ${all.length} file(s) from your folder (you said yes)`);
    return { kind: 'cleared', files: all };
  } catch (err) {
    return { kind: 'failed', message: text(err) };
  }
}

export type FreshenResult =
  | { ok: true; how: 'pulled' | 'no-upstream' | 'detached' | 'offline' }
  | { ok: false; reason: string; files: string[] };

/** W4: `git pull --ff-only` in the regular checkout when its branch has an upstream. */
export async function freshenCheckout(git: WtGit, trace: (line: string) => void): Promise<FreshenResult> {
  try {
    const state = await git.currentBranch();
    if (state.kind === 'detached') return { ok: true, how: 'detached' };
    if (state.kind === 'notRepo') return { ok: false, reason: NOT_A_REPO_MESSAGE, files: [] };
    const upstream = await git.upstream();
    if (!upstream) {
      trace(`[jobs-devagent] ad-hoc start: ${state.name} has no upstream, so nothing was pulled`);
      return { ok: true, how: 'no-upstream' };
    }
    const pulled = await git.pullFastForward();
    if (pulled.ok) {
      trace(`[jobs-devagent] ad-hoc start: ${state.name} is up to date (git pull --ff-only)`);
      return { ok: true, how: 'pulled' };
    }
    // Why not? No network is a warning; a branch that cannot fast-forward is a stop.
    const reachable = await git.fetchOrigin();
    if (!reachable.ok) {
      trace(`[jobs-devagent] ad-hoc start warning: could not reach origin (${reachable.message.split(/\r?\n/)[0]}); working from local ${state.name}`);
      return { ok: true, how: 'offline' };
    }
    const files = await git.upstreamDiffFiles().catch(() => [] as string[]);
    const shown = files.slice(0, MAX_SHOWN).join(', ');
    return {
      ok: false,
      files,
      reason: `${state.name} could not be brought up to date: it and ${upstream} have diverged, or your uncommitted changes are in the way of a fast-forward.${files.length > 0 ? ` Files that differ: ${shown}${files.length > MAX_SHOWN ? ` and ${files.length - MAX_SHOWN} more` : ''}.` : ''} (${pulled.message.split(/\r?\n/)[0]}) J.O.B.S never merges, rebases, stashes, resets or forces: settle it yourself, then start again.`,
    };
  } catch (err) {
    return { ok: false, files: [], reason: `Bringing the checkout up to date failed: ${text(err)}` };
  }
}
