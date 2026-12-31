// An E2E suite may say how to run only some scenarios (`scope` in jobs.checks.repos). The scenarios are chosen from the change, never
// guessed: the feature files it touches, the features tagged with the ticket's key, and the tags a configured map gives the changed paths. Nothing found:
// the suite runs whole, as configured. The file reads come through a port (`scopePorts` is the real one). No `vscode`.

import { promises as fsp } from 'node:fs';
import { join } from 'node:path';

export interface E2eScope {
  /** The command that runs some scenarios: `{tags}` becomes the tags (`@A @B`), `{files}` the feature files (space separated). */
  command: string;
  /** Changed-path globs to tags: `{ "src/containers/booking/**": ["@booking"] }`. */
  map?: Record<string, string[]>;
  /** How several tags are joined in `{tags}` (default a space). */
  join?: string;
}

/** A glob (`**` any folders, `*` within one name, `?` one character) as a regular expression over `/` paths. */
export function globRegex(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += glob[i + 2] === '/' ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** The tags written above a `Feature:` or `Scenario:` line of a Gherkin file. */
export function featureTags(text: string): string[] {
  const tags = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith('@')) for (const tag of t.split(/\s+/)) if (/^@[\w.:-]+$/.test(tag)) tags.add(tag);
  }
  return [...tags];
}

/** A feature file as one word of the command line: quoted when it has a space, undefined when its name holds a character a shell reads as its own. */
export function shellWord(rel: string): string | undefined {
  if (!/^[\p{L}\p{N}\p{M}_./@+,=~ -]+$/u.test(rel) || rel.startsWith('-')) return undefined;
  return rel.includes(' ') ? `"${rel}"` : rel;
}

export interface ScopePorts {
  /** The repository's `*.feature` files (repo-relative). */
  features(): Promise<string[]>;
  read(rel: string): Promise<string | undefined>;
}

/** What a scoped run targets, and the command, or undefined when the change gives it nothing to target (then the whole suite runs). */
export async function scopedE2e(scope: E2eScope | undefined, changed: readonly string[], ticketKey: string | undefined, ports: ScopePorts): Promise<{ command: string; tags: string[]; files: string[]; why: string } | undefined> {
  if (!scope?.command?.trim()) return undefined;
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^[^:]+: /, '');
  const paths = changed.map(norm);
  const tags = new Set<string>();
  const files = new Set<string>();
  const why: string[] = [];
  for (const f of paths.filter((p) => p.endsWith('.feature'))) files.add(f);
  if (files.size) why.push(`${files.size} feature file(s) the change touches`);
  for (const [glob, given] of Object.entries(scope.map ?? {})) {
    const re = globRegex(glob);
    if (paths.some((p) => re.test(p))) for (const t of given) tags.add(t.startsWith('@') ? t : `@${t}`);
  }
  if (tags.size) why.push(`the tags jobs.checks.repos maps the changed paths to`);
  if (ticketKey) {
    const want = `@${ticketKey.toUpperCase()}`;
    for (const f of await ports.features().catch(() => [] as string[])) {
      const text = await ports.read(f).catch(() => undefined);
      if (text && featureTags(text).some((t) => t.toUpperCase() === want)) {
        tags.add(want);
        why.push(`the features tagged ${want}`);
        break;
      }
    }
  }
  if (!tags.size && !files.size) return undefined;
  if (files.size && !/\{files\}/.test(scope.command) && /\{tags\}/.test(scope.command)) {
    // a command that takes tags only: the touched features' own tags
    for (const f of files) for (const t of featureTags((await ports.read(f).catch(() => undefined)) ?? '')) tags.add(t);
  }
  const words = [...files].map(shellWord);
  if (/\{files\}/.test(scope.command) && words.some((w) => w === undefined)) return undefined; // the command goes through a shell: such a name is never put in it, the suite runs whole
  const command = scope.command.replace(/\s+/g, ' ').trim().replace(/\{tags\}/g, () => [...tags].join(scope.join ?? ' ')).replace(/\{files\}/g, () => words.join(' ')).trim();
  return { command, tags: [...tags], files: [...files], why: why.join(', ') };
}

/** The feature files of a checkout (git's list, through the caller's git: checks.ts owns starting processes) and their text. */
export function scopePorts(root: string, git: (cwd: string, args: string[]) => { ok: boolean; out: string }): ScopePorts {
  return {
    features: async () => {
      const r = git(root, ['ls-files', '--', '*.feature']);
      return r.ok ? r.out.split(/\r?\n/).filter(Boolean) : [];
    },
    read: (rel) => fsp.readFile(join(root, rel), 'utf8').catch(() => undefined),
  };
}
