// E2: where the developer agent may write. An edit path is accepted only when it
// is relative, stays inside the workspace root and is not under `.git`.
// Checked twice: by the sidecar when it parses the model's answer, and here
// before anything is applied. No `vscode` import.

import { isAbsolute, posix, relative, resolve, win32 } from 'node:path';

export type PathCheck = { ok: true; rel: string; abs: string } | { ok: false; reason: string };

/** `.git` by any spelling Windows resolves to it: any case, trailing dots or spaces (`.git.`, `.git `), an NTFS stream suffix
 * (`.git::$INDEX_ALLOCATION`) or the 8.3 short name `GIT~1`. Checked on every platform: a checkout can be read on either. */
function isGitDir(part: string): boolean {
  const name = part.split(':')[0]!.replace(/[. ]+$/, '').toLowerCase();
  return name === '.git' || /^git~\d+$/.test(name);
}

export function checkEditPath(root: string, raw: string): PathCheck {
  if (typeof raw !== 'string' || raw.trim() === '' || raw.includes('\0')) return { ok: false, reason: 'an empty or invalid path' };
  const slashed = raw.replace(/\\/g, '/');
  if (isAbsolute(raw) || posix.isAbsolute(slashed) || win32.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) {
    return { ok: false, reason: `${raw} is an absolute path, outside the workspace root` };
  }
  const parts = slashed.split('/');
  if (parts.some((p) => p === '..')) return { ok: false, reason: `${raw} climbs out of the workspace root` };
  if (parts.some(isGitDir)) return { ok: false, reason: `${raw} is inside .git, which the developer agent never touches` };
  const abs = resolve(root, slashed);
  const rel = relative(resolve(root), abs);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return { ok: false, reason: `${raw} resolves outside the workspace root` };
  return { ok: true, rel: rel.split(/[\\/]/).join('/'), abs };
}

/**
 * A plan's path in one comparable form: forward slashes, a leading `./` and doubled slashes gone, `.` and `..` segments collapsed, and
 * case-folded where the file system is (Windows, macOS). A `..` that climbs out of the repository stays as it is (it never matches a repository file).
 */
export function normPlanPath(p: string, platform: string = process.platform): string {
  const out: string[] = [];
  for (const seg of p.trim().replace(/\\/g, '/').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..' && out.length > 0 && out[out.length - 1] !== '..') out.pop();
    else out.push(seg);
  }
  const joined = out.join('/');
  return platform === 'win32' || platform === 'darwin' ? joined.toLowerCase() : joined;
}
