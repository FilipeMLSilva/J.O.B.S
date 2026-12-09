// The repository's formatter, run during Development on the CHANGED files only, after the writer's edits are applied and before Self-Review. The formatter's changes are
// part of the change (the D40 write-back revert covers only what the CHECKS write, and Checks run later).
//   - the repo profile's `format:` key names the formatter; `format: none` turns it off;
//   - with no key: `prettier --write` or `eslint --fix` when installed LOCALLY (through `npx --no-install`, so npx never downloads);
//   - a profile formatter goes through the F1a script inspector first: one that touches git, versions or releases (or cannot be read) is REFUSED and never runs.
// Never throws: a refused or failed formatter is a note, and the change stays as the writer wrote it. `vscode`-free.

import type { CheckRunner } from './checks.js';
import { commandRefusal, type InspectEnv } from './scriptInspect.js';

export interface FormatDeps {
  /** The repo profile's raw `format:` value for the repo (`none` included); undefined when there is no key. */
  profileFormat(repo?: string): Promise<string | undefined>;
  runner: CheckRunner;
  /** Is `name` installed in this checkout (`node_modules/.bin/<name>`)? */
  hasLocalBin(cwd: string, name: string): boolean;
  /** The inspector's view of this checkout (production: `fsInspectEnv`). */
  inspect(cwd: string): InspectEnv;
  timeoutMs?: number;
}

export interface FormatRequest {
  cwd: string;
  /** The changed files, relative to `cwd`. Deleted files are not passed. */
  files: string[];
  repo?: string;
}

export interface FormatReport {
  status: 'formatted' | 'none' | 'refused' | 'failed' | 'nothing';
  command?: string;
  /** The files the command was given. */
  files: string[];
  /** One plain line for Development's milestone. */
  note: string;
}

export interface FormatterPort {
  format(req: FormatRequest): Promise<FormatReport>;
}

/** A path safe to put inside double quotes in a shell line. */
const SAFE_PATH = /^[A-Za-z0-9_@+.,:=/\ -]+$/;
const NONE = /^none$/i;

export function createFormatter(deps: FormatDeps): FormatterPort {
  return {
    async format(req) {
      const safe = req.files.filter((f) => SAFE_PATH.test(f) && !f.startsWith('-'));
      const odd = req.files.length - safe.length;
      const oddNote = odd > 0 ? ` ${odd} file(s) with shell characters in the name were left out.` : '';
      if (safe.length === 0) return { status: 'nothing', files: [], note: `No changed file to format.${oddNote}` };
      let given: string | undefined;
      try {
        given = (await deps.profileFormat(req.repo))?.trim();
      } catch {
        given = undefined;
      }
      let base: string;
      if (given !== undefined && given !== '') {
        if (NONE.test(given)) return { status: 'none', files: [], note: 'The formatter is turned off (format: none in the repo profile).' };
        const refusal = commandRefusal(given, deps.inspect(req.cwd));
        if (refusal) return { status: 'refused', command: given, files: [], note: `The formatter "${given.slice(0, 80)}" was refused and did not run: ${refusal}` };
        base = given;
      } else if (deps.hasLocalBin(req.cwd, 'prettier')) base = 'npx --no-install prettier --write --ignore-unknown';
      else if (deps.hasLocalBin(req.cwd, 'eslint')) base = 'npx --no-install eslint --fix';
      else return { status: 'none', files: [], note: `No formatter found (no format: key in the repo profile, and neither prettier nor eslint is installed here).${oddNote}` };
      const line = `${base}${/^npm\s+run\b/i.test(base) ? ' --' : ''} ${safe.map((f) => `"${f}"`).join(' ')}`;
      let run;
      try {
        run = await deps.runner.run(line, req.cwd, deps.timeoutMs ?? 120_000, 4000);
      } catch (err) {
        return { status: 'failed', command: base, files: safe, note: `The formatter could not run (${err instanceof Error ? err.message : String(err)}); the change stays as written.` };
      }
      if (run.code !== 0) {
        const tail = run.output.trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 200);
        return { status: 'failed', command: base, files: safe, note: `The formatter ${run.timedOut ? 'timed out' : 'failed'} (${tail || `exit ${run.code}`}); the change stays as written.${oddNote}` };
      }
      return { status: 'formatted', command: base, files: safe, note: `Formatted ${safe.length} changed file(s) with ${base.replace(/^npx --no-install /, '')}.${oddNote}` };
    },
  };
}
