// A run's uncommitted edit is not a fact. The docs index re-reads the working tree when a markdown file changes, so a
// doc a run (or anyone) changed but did not commit was searchable seconds later, and the next run's research and repo pick took it as the
// truth. Research now leaves out docs hits from files git reports as modified or untracked in their own repository; the git check itself is
// handed in by the host (live/gitUncommitted.ts), since research never runs a process. No `vscode` import.

import { isAbsolute, join } from 'node:path';

/** The hits whose file is committed as it is; `dropped` lists the files left out. */
export async function committedOnly<T extends { file: string }>(hits: readonly T[], root: string, uncommitted: (abs: string) => Promise<boolean>): Promise<{ kept: T[]; dropped: string[] }> {
  const verdict = new Map<string, Promise<boolean>>();
  const of = (file: string): Promise<boolean> => {
    if (!verdict.has(file)) verdict.set(file, uncommitted(isAbsolute(file) ? file : join(root, file)).catch(() => false));
    return verdict.get(file)!;
  };
  const flags = await Promise.all(hits.map((h) => of(h.file)));
  const kept = hits.filter((_, i) => !flags[i]);
  const dropped = [...new Set(hits.filter((_, i) => flags[i]).map((h) => h.file))];
  return { kept, dropped };
}
