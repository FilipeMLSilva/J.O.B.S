// The ONE place a test learns "this is the exposed source copy". The exposed copy (scripts/stage-source.mjs) leaves some lab-only files
// out and writes `SOURCE-NOTES.md` at its root; the lab has no such file. A skip that exists for a missing lab-only file asks that, and nothing else:
// `existsSync(file) ? false : reason` would also skip in the lab when the file is lost, and a green run would prove nothing about it.
// `labOnly.test.ts` fails in the lab when any file listed here is missing, and when a test skips on a file check instead of using this.

import * as fs from 'node:fs';
import * as path from 'node:path';

/** The JOBS tree root (the lab, or the exposed copy). */
export const TREE_ROOT = path.resolve(__dirname, '..', '..');

/** True only in the exposed source copy. */
export const EXPOSED_COPY = fs.existsSync(path.join(TREE_ROOT, 'SOURCE-NOTES.md'));

/** Every lab-only file a test reads or runs, with why the exposed copy leaves it out. */
export const LAB_ONLY = {
  sandboxJiraRest: { rel: 'sandbox/lib/jiraRest.mjs', why: 'the sandbox (its Jira REST stand-in)' },
  sandboxJiraDc: { rel: 'sandbox/servers/jira-dc.mjs', why: 'the sandbox stand-in connector' },
  guardVectors: { rel: 'guard-fixtures/secret-vectors.json', why: 'guard-fixtures (its planted secrets cannot pass the package scan)' },
  humanChecklist: { rel: 'HUMAN-CHECKLIST.md', why: 'the lab checklist' },
  todo230: { rel: 'TODO-2.3.0.md', why: 'the lab TODO file' },
} as const;

export type LabOnlyId = keyof typeof LAB_ONLY;

/** Absolute path of a lab-only file. */
export function labOnlyPath(id: LabOnlyId): string {
  return path.join(TREE_ROOT, ...LAB_ONLY[id].rel.split('/'));
}

/** The `skip` option for a test that needs a lab-only file: a reason in the exposed copy, `false` in the lab (where a missing file FAILS the test). */
export function exposedSkip(id: LabOnlyId): string | false {
  return EXPOSED_COPY ? `${LAB_ONLY[id].why} is not in the exposed source copy (left out by design, SOURCE-NOTES.md)` : false;
}
