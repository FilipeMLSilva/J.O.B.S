// The ports of a criterion's proof (criterionProof.ts) in this window: the ticket's run records, a CI run read from GitHub (the shared `gh api`
// reader), and a file's SHA-256. `vscode`-free.

import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import type { GhApiPort } from '../../inbox/ghApi.js';
import type { CiRun, ProofPorts } from './criterionProof.js';
import { readJournal, runJournal } from './runJournal.js';

/** A CI run's API path from its page: an Actions run (`/owner/repo/actions/runs/<id>`, a job under it too) or a check run (`/owner/repo/runs/<id>`). */
export function ciPath(url: string): { host: string; path: string; actions: boolean } | undefined {
  const m = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/(actions\/runs|runs)\/(\d+)/.exec(url.trim());
  if (!m) return undefined;
  const actions = m[4] === 'actions/runs';
  return { host: m[1]!, path: `repos/${m[2]}/${m[3]}/${actions ? 'actions/runs' : 'check-runs'}/${m[5]}`, actions };
}

export async function readCiRun(url: string, api: (host: string) => GhApiPort | undefined): Promise<CiRun | { error: string }> {
  const at = ciPath(url);
  if (!at) return { error: 'not the address of an Actions run or a check run' };
  const port = api(at.host);
  if (!port) return { error: `GitHub (${at.host}) cannot be read in this window` };
  try {
    const b = (await port.get(at.path)).body as Record<string, unknown>;
    const str = (k: string): string => (typeof b[k] === 'string' ? (b[k] as string) : '');
    return { conclusion: str('conclusion'), name: str('name') || str('display_title'), headSha: str('head_sha'), url: str('html_url') || url, completedAt: str(at.actions ? 'updated_at' : 'completed_at') };
  } catch (err) {
    return { error: err instanceof Error ? err.message.slice(0, 200) : String(err) };
  }
}

export function nodeProofPorts(api?: (host: string) => GhApiPort | undefined): ProofPorts {
  return {
    journals: (key) =>
      (runJournal()?.list(key) ?? []).flatMap((path) => {
        try {
          return [{ path, read: readJournal(path) }];
        } catch {
          return [];
        }
      }),
    ...(api ? { ci: (url: string) => readCiRun(url, api) } : {}),
    file: async (path) => {
      try {
        const s = await stat(path);
        if (!s.isFile()) return undefined;
        return { sha256: createHash('sha256').update(await readFile(path)).digest('hex'), bytes: s.size };
      } catch {
        return undefined;
      }
    },
    now: Date.now,
  };
}
