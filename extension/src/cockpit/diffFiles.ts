//

export interface DiffFile {
  /** The file's path after the change (before it, for a deleted file). */
  path: string;
  added: number;
  removed: number;
  /** This file's part of the unified diff, from its `diff --git` line. */
  patch: string;
}

const HEADER = /^diff --git a\/(.+?) b\/(.+)$/;

/** Each file of a unified diff, in order, with its line counts. A binary file counts 0 / 0. */
export function parseDiffFiles(diff: string): DiffFile[] {
  const out: DiffFile[] = [];
  let cur: { path: string; added: number; removed: number; lines: string[]; inHunk: boolean } | undefined;
  const close = (): void => {
    if (cur) out.push({ path: cur.path, added: cur.added, removed: cur.removed, patch: cur.lines.join('\n') });
  };
  for (const line of diff.replace(/\r\n/g, '\n').split('\n')) {
    const h = HEADER.exec(line);
    if (h) {
      close();
      cur = { path: h[2]!, added: 0, removed: 0, lines: [line], inHunk: false };
      continue;
    }
    if (!cur) continue;
    cur.lines.push(line);
    if (line.startsWith('@@')) cur.inHunk = true;
    else if (!cur.inHunk && line.startsWith('+++ ') && line !== '+++ /dev/null') cur.path = line.slice(4).replace(/^b\//, '');
    else if (cur.inHunk && line.startsWith('+')) cur.added++;
    else if (cur.inHunk && line.startsWith('-')) cur.removed++;
  }
  close();
  return out;
}

/** One file of a run's worktree change, as the Diff tab lists it. */
export interface WorktreeFile {
  path: string;
  added: number;
  removed: number;
}

/** `git diff --numstat` lines as files (a binary file counts 0/0). */
export function parseNumstat(out: string): WorktreeFile[] {
  return out
    .split('\n')
    .map((l) => /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(l.trim()))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ path: renamedTo(m[3]!), added: m[1] === '-' ? 0 : Number(m[1]), removed: m[2] === '-' ? 0 : Number(m[2]) }));
}

/** A rename's new path: `src/{a.ts => b.ts}` or `a.ts => b.ts`. */
function renamedTo(p: string): string {
  const b = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(p);
  if (b) return `${b[1]}${b[3]}${b[4]}`.replace(/\/\//g, '/');
  return p.includes(' => ') ? p.split(' => ').pop()! : p;
}
