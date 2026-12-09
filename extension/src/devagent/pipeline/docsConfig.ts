//

import { promises as fsp } from 'node:fs';
import { join } from 'node:path';

export interface RepoDocsConfig {
  /** Globs (`src/**`, `lib/*.ts`) of the sources to document; none: every documentable source. */
  include?: string[];
  /** Globs of the sources left out (generated code, vendored folders, fixtures). */
  exclude?: string[];
  /** How many sources one run documents (model requests); none: `docs.maxFiles`. */
  maxFilesPerRun?: number;
  updatedAt?: number;
}

/** One armed run lasts this long: pressed today, run today. */
export const ARM_MS = 12 * 60 * 60 * 1000;

const MAX_GLOBS = 50;
const repoKey = (repo: string): string => repo.trim().toLowerCase();

/** A glob as a regular expression: `**` any path, `*` within a segment, `?` one character; a glob with no `/` matches the file name anywhere. */
export function globRe(glob: string): RegExp {
  const g = glob.trim().replace(/^\.\//, '');
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === '*' && g[i + 1] === '*') {
      re += g[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += g[i + 2] === '/' ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(g.includes('/') ? `^${re}$` : `(^|/)${re}$`);
}

/** Whether a source is in the full documentation's scope. */
export function inDocsScope(file: string, cfg: RepoDocsConfig | undefined): boolean {
  const f = file.replace(/\\/g, '/').replace(/^\.\//, '');
  if (cfg?.include?.length && !cfg.include.some((g) => globRe(g).test(f))) return false;
  return !cfg?.exclude?.some((g) => globRe(g).test(f));
}

/** A setting change from the chat, checked: globs as a short list of plain strings, a positive whole number of files. Returns the problem, or the clean patch. */
export function checkDocsPatch(patch: Record<string, unknown>): { ok: true; value: RepoDocsConfig } | { ok: false; error: string } {
  const out: RepoDocsConfig = {};
  for (const k of ['include', 'exclude'] as const) {
    if (patch[k] === undefined) continue;
    const v = patch[k];
    if (!Array.isArray(v) || v.some((g) => typeof g !== 'string' || !g.trim() || g.length > 200) || v.length > MAX_GLOBS) return { ok: false, error: `${k} must be a list of at most ${MAX_GLOBS} globs (text, like "src/**")` };
    out[k] = (v as string[]).map((g) => g.trim());
  }
  if (patch.maxFilesPerRun !== undefined) {
    const n = patch.maxFilesPerRun;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 500) return { ok: false, error: 'maxFilesPerRun must be a whole number from 1 to 500' };
    out.maxFilesPerRun = n;
  }
  return { ok: true, value: out };
}

async function readJson<T>(file: string): Promise<Record<string, T>> {
  try {
    const v = JSON.parse(await fsp.readFile(file, 'utf8')) as { repos?: Record<string, T> };
    return v.repos && typeof v.repos === 'object' ? v.repos : {};
  } catch {
    return {};
  }
}

async function writeJson(file: string, repos: Record<string, unknown>): Promise<void> {
  await fsp.mkdir(join(file, '..'), { recursive: true });
  await fsp.writeFile(file, `${JSON.stringify({ version: 1, repos }, null, 2)}\n`, 'utf8');
}

export class DocsConfigStore {
  private readonly file: string;
  constructor(storagePath: string) {
    this.file = join(storagePath, 'docs-config.json');
  }
  async get(repo: string): Promise<RepoDocsConfig | undefined> {
    return (await readJson<RepoDocsConfig>(this.file))[repoKey(repo)];
  }
  /** Merges the patch (a list replaces the list; `null` for a field clears it). */
  async set(repo: string, patch: RepoDocsConfig & { clear?: (keyof RepoDocsConfig)[] }, now = Date.now()): Promise<RepoDocsConfig> {
    const all = await readJson<RepoDocsConfig>(this.file);
    const { clear, ...rest } = patch;
    const next: RepoDocsConfig = { ...(all[repoKey(repo)] ?? {}), ...rest, updatedAt: now };
    for (const k of clear ?? []) delete next[k];
    all[repoKey(repo)] = next;
    await writeJson(this.file, all);
    return next;
  }
}

export class FullDocsArming {
  private readonly file: string;
  constructor(storagePath: string) {
    this.file = join(storagePath, 'docs-armed.json');
  }
  /** The person pressed "Run full documentation" for this repository. */
  async arm(repo: string, now = Date.now()): Promise<void> {
    const all = await readJson<{ at: number }>(this.file);
    all[repoKey(repo)] = { at: now };
    await writeJson(this.file, all);
  }
  async armed(repo: string, now = Date.now()): Promise<boolean> {
    const at = (await readJson<{ at: number }>(this.file))[repoKey(repo)]?.at;
    return typeof at === 'number' && now - at >= 0 && now - at < ARM_MS;
  }
  /** One press, one run: the run that uses it takes it. */
  async consume(repo: string): Promise<void> {
    const all = await readJson<{ at: number }>(this.file);
    if (!(repoKey(repo) in all)) return;
    delete all[repoKey(repo)];
    await writeJson(this.file, all);
  }
}
