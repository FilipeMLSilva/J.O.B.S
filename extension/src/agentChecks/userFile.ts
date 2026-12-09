// fall-fix F3 #19: where a person's agent file is. The roster lists an agent by the stem of `<name>.agent.md` OR a plain `<name>.md` (roster/agents.ts), so the checks look for both. `vscode`-free.

import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** `<dir>/<name>.agent.md` when it exists, else `<dir>/<name>.md`; undefined for a name that is not a plain file stem. The `.md` path is returned even when absent (the caller checks). */
export function userFileFor(userDir: string, name: string, exists: (p: string) => boolean = existsSync): string | undefined {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return undefined;
  const a = join(userDir, `${name}.agent.md`);
  return exists(a) ? a : join(userDir, `${name}.md`);
}
