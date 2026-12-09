// A chat job keeps its terminal, so the guard is at the git level. In the worktree a
// chat job works in, `remote.<name>.pushurl` is set to an address that cannot be reached, in THAT worktree's own config (`git config --worktree`, which needs
// `extensions.worktreeConfig`). A plain `git push` from there then fails, and the work leaves only through J.O.B.S's own push (chatPush.ts), after the
// consent card, with the REAL address read from the shared config. The person's own checkout is never given a config line of its own: the one shared line
// is the switch that gives each linked worktree a config of its own, and it changes nothing for a checkout that has none. `vscode`-free.

import type { CommandRunner } from '../wizard/ports.js';

/** An address git cannot reach: "Unable to find remote helper". Says in its own text why a push failed. */
export const DISABLED_PUSH_URL = 'jobs-push-disabled://pushes-go-through-jobs-pushChatJob';

export type GuardResult = { ok: true; remote: string; /** The worktree was already guarded: nothing was written. */ already: boolean } | { ok: false; reason: string };

const run = async (runner: CommandRunner, cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
  const r = await runner.run('git', args, { cwd });
  return { code: r.code, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
};

const plainRemote = (name: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);

/** Is this the repository's main working tree, not a linked worktree? Compares the git dir with the common dir. */
async function isMainCheckout(runner: CommandRunner, dir: string): Promise<boolean | undefined> {
  const gitDir = await run(runner, dir, ['rev-parse', '--path-format=absolute', '--git-dir']);
  const common = await run(runner, dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (gitDir.code !== 0 || common.code !== 0) return undefined;
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm(gitDir.stdout) === norm(common.stdout);
}

/** Does this worktree's own config carry the disabled push URL for `remote`? */
export async function isPushDisabled(runner: CommandRunner, worktree: string, remote = 'origin'): Promise<boolean> {
  const r = await run(runner, worktree, ['config', '--worktree', '--get-all', `remote.${remote}.pushurl`]);
  return r.code === 0 && r.stdout.split(/\r?\n/).includes(DISABLED_PUSH_URL);
}

/**
 * Disables the push URL of `remote` in this linked worktree. Refuses the main checkout, a folder that is not
 * a git checkout, and a remote that does not exist. Idempotent. Never throws.
 */
export async function guardWorktreePush(runner: CommandRunner, worktree: string, remote = 'origin'): Promise<GuardResult> {
  try {
    if (!plainRemote(remote)) return { ok: false, reason: `'${remote}' is not a plain remote name, so nothing was changed.` };
    const main = await isMainCheckout(runner, worktree);
    if (main === undefined) return { ok: false, reason: `${worktree} is not a git checkout, so nothing was changed.` };
    if (main) return { ok: false, reason: `${worktree} is the main checkout of its repository, which is your own folder: J.O.B.S does not change it. A chat job works in a linked worktree (git worktree add).` };
    const url = await run(runner, worktree, ['config', '--get', `remote.${remote}.url`]);
    if (url.code !== 0 || !url.stdout) return { ok: false, reason: `This repository has no remote named '${remote}', so there is no push to disable.` };
    if (await isPushDisabled(runner, worktree, remote)) return { ok: true, remote, already: true };
    // The switch that gives every linked worktree its own config file. Shared, and harmless to a checkout that has no such file.
    const ext = await run(runner, worktree, ['config', 'extensions.worktreeConfig', 'true']);
    if (ext.code !== 0) return { ok: false, reason: `git would not enable per-worktree config: ${ext.stderr.slice(0, 300)}` };
    const set = await run(runner, worktree, ['config', '--worktree', '--replace-all', `remote.${remote}.pushurl`, DISABLED_PUSH_URL]);
    if (set.code !== 0) return { ok: false, reason: `The push URL could not be disabled in this worktree: ${set.stderr.slice(0, 300)}` };
    if (!(await isPushDisabled(runner, worktree, remote))) return { ok: false, reason: 'The push URL was written but could not be read back, so the worktree is NOT guarded.' };
    return { ok: true, remote, already: false };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The address J.O.B.S really pushes to: the shared config's own `pushurl` when the person set one, else the remote's address with their `insteadOf` rules
 * applied. Never the disabled one (that lives in the worktree's own config, which `--local` does not read).
 */
export async function realPushTarget(runner: CommandRunner, worktree: string, remote = 'origin'): Promise<string | undefined> {
  if (!plainRemote(remote)) return undefined;
  const shared = await run(runner, worktree, ['config', '--local', '--get-all', `remote.${remote}.pushurl`]);
  const first = shared.code === 0 ? shared.stdout.split(/\r?\n/).find((l) => l.trim() !== '' && l.trim() !== DISABLED_PUSH_URL) : undefined;
  if (first) return first.trim();
  const url = await run(runner, worktree, ['ls-remote', '--get-url', remote]);
  const text = url.code === 0 ? url.stdout.split(/\r?\n/)[0]?.trim() : undefined;
  return text && text !== DISABLED_PUSH_URL && text !== remote ? text : undefined;
}
