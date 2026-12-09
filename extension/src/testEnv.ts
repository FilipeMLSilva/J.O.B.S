// J19: a test must not pass or fail because of the shell it runs in. Importing this file removes every tracker token
// variable from `process.env` before the importing test runs (so a developer with `JIRA_PERSONAL_TOKEN` exported does
// not change what a connector, a launcher or a headless config test sees). `npm test` also preloads it with
// `--import`, so a test file that forgets the import is still covered; the import keeps a single file runnable on its own.
// A scenario that needs a token sets it itself, after this import.

import '../../scripts/test-rm-guard.mjs'; // refuses a recursive delete outside the scratch temp root (2026-10-21 incident)

/** The tracker token variables J.O.B.S, its connector and its CI workflow read. `JOBS_*TOKEN` names are matched by pattern. */
export const TRACKER_TOKEN_VARS = ['JIRA_PERSONAL_TOKEN', 'CONFLUENCE_PERSONAL_TOKEN', 'JOBS_ATLASSIAN_TOKEN', 'JOBS_CONFLUENCE_TOKEN', 'JOBS_CONFLUENCE_PAT', 'JOBS_CONFLUENCE_EMAIL'] as const;

const JOBS_TOKEN_RE = /^JOBS_.*TOKEN$/i;

/** Removes the tracker token variables from `env`; returns the names it removed. */
export function clearTrackerEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const removed: string[] = [];
  for (const key of Object.keys(env)) {
    if ((TRACKER_TOKEN_VARS as readonly string[]).includes(key) || JOBS_TOKEN_RE.test(key)) {
      delete env[key];
      removed.push(key);
    }
  }
  return removed;
}

/**
 * the same rule for git. A shell may pass git settings through the environment (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n`,
 * `GIT_CONFIG_VALUE_n`): VS Code's chat agent host sets `safe.bareRepository=explicit`, which makes git refuse to run inside a bare
 * repository. The pipeline tests make their own bare repositories (in the temp folder) as the fake `origin` and read them back, so under that
 * shell 30 of them failed and in a plain terminal they passed. For the test process, and the git it starts, that one setting is `all`;
 * every other setting the shell passes is kept. J.O.B.S itself never runs git inside a bare repository.
 */
export function allowTestBareRepos(env: NodeJS.ProcessEnv = process.env): boolean {
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  let changed = false;
  for (let i = 0; i < count; i++) {
    if ((env[`GIT_CONFIG_KEY_${i}`] ?? '').toLowerCase() === 'safe.barerepository' && env[`GIT_CONFIG_VALUE_${i}`] !== 'all') {
      env[`GIT_CONFIG_VALUE_${i}`] = 'all';
      changed = true;
    }
  }
  return changed;
}

clearTrackerEnv();
allowTestBareRepos();
