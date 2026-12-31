// What a checkout's change is compared with. A clone has no origin/HEAD more often than one would think, and assuming
// `origin/main` there showed every file of a `master` repository as new.

const CONVENTIONAL_DEFAULTS = ['main', 'master', 'develop', 'trunk'];

/** `git` answers the trimmed output, or `undefined` when the command failed. */
export async function baseRef(git: (args: string[]) => Promise<string | undefined>): Promise<string> {
  const head = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (head) return head;
  for (const name of CONVENTIONAL_DEFAULTS) {
    for (const ref of [`origin/${name}`, name]) if ((await git(['rev-parse', '--verify', '--quiet', ref])) !== undefined) return ref;
  }
  return 'origin/main';
}
