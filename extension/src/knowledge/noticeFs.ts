// The repository readers for the "I notice" scan, over node:fs. `vscode`-free; used by lmtools/configWire.ts and by the tests (the fixture repositories).
// The walk mirrors wizard/setupInspect.ts `repoFiles` (ignored and hidden folders skipped, `.maestro` kept, at most 20,000 files).

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isIgnoredDir } from './languages.js';
import type { NoticeReaders } from './notice.js';

const MAX_FILES = 20_000;
const MAX_DEPTH = 12;

/** Every file of the repository, relative with `/` separators. */
export function repoFilesOf(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string, depth: number): void => {
    if (out.length >= MAX_FILES || depth > MAX_DEPTH) return;
    let names: fs.Dirent[] = [];
    try {
      names = fs.readdirSync(rel ? path.join(root, rel) : root, { withFileTypes: true });
    } catch {
      return;
    }
    for (const n of names) {
      if (out.length >= MAX_FILES) return;
      if ((n.name.startsWith('.') && n.name !== '.maestro') || isIgnoredDir(n.name)) continue;
      const p = rel ? `${rel}/${n.name}` : n.name;
      if (n.isDirectory() && !/\.(docc|xcodeproj|xcworkspace)$/.test(n.name)) walk(p, depth + 1);
      else if (/\.[A-Za-z0-9]{1,10}$/.test(n.name)) out.push(p);
    }
  };
  walk('', 0);
  return out;
}

/** The readers over one checkout folder. */
export function fsReaders(root: string): NoticeReaders {
  const at = (rel: string): string => (rel === '' ? root : path.join(root, rel));
  return {
    has: async (rel) => fs.existsSync(at(rel)),
    read: async (rel) => {
      try {
        return fs.readFileSync(at(rel), 'utf8');
      } catch {
        return undefined;
      }
    },
    list: async (rel) => {
      try {
        return fs.readdirSync(at(rel));
      } catch {
        return [];
      }
    },
  };
}
