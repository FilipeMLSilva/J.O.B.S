// `jobs run <behaviour> [args]`: runs one behaviour and exits.
//   jobs run review-draft --repo o/r --pr 12 --ticket ABC-123
//   jobs run run-ticket ABC-123
//   jobs run docs-drift
//   jobs run story-check --ticket ABC-123
// Options before the behaviour: `--config <file.json>`. Settings otherwise come
// from the JOBS_* environment (see config.ts). Notes go to stderr, the answer
// to stdout; the exit code is in behaviours.ts.

import { BEHAVIOURS, isBehaviour, isHumanBehaviour, runBehaviour } from './behaviours.js';
import { loadConfig } from './config.js';
import { HeadlessHost, type HostOverrides } from './host.js';
import { GH_USAGE, isGhVerb, runGh } from './gh.js';
import { CONFLUENCE_USAGE, isConfluenceVerb, runConfluence } from './confluence.js';
import { GITHUB_USAGE, isGithubVerb, runGithub } from './github.js';
import { isJiraVerb, JIRA_USAGE, runJira } from './jira.js';
import { isServiceNowVerb, runServiceNow, SERVICENOW_USAGE } from './servicenow.js';
import { isViewerBehaviour, runViewer, VIEWER_USAGE } from './viewers.js';

const USAGE = `usage: jobs run <behaviour> [args]
behaviours: ${BEHAVIOURS.join(', ')}
  review-draft    --repo owner/name --pr <n> --ticket KEY-1   (prints a draft; posts nothing)
  plan-ticket     [KEY-1]                                      (lists stored plans, or shows one)
  secret-scan     --diff-file <path> | --diff-stdin           (exit 4 when a secret is found)
  docs-search     <query>
  story-check     --ticket KEY-1 | --story <text> | --story-file <path>
  inbox
  archive-search  <query>
  run-ticket      KEY-1                                        (never merges)
  docs-drift                                                   (doc files changed since the last run's index)
  decisions                                                    (lists the decisions waiting on a person)
  answer          <decision-id> <1-3>                          (answers one; "use the local developer agent" then runs it)
${VIEWER_USAGE}
${GITHUB_USAGE}
${GH_USAGE}
${JIRA_USAGE}
${SERVICENOW_USAGE}
${CONFLUENCE_USAGE}
options: --config <file.json>   settings: JSON file or JOBS_* environment variables`;

/** `overrides` lets the dry-run tests replace the model transport and the ports; production passes none. */
export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env, overrides: HostOverrides = {}, out: (s: string) => void = (s) => console.log(s)): Promise<number> {
  let configFile: string | undefined;
  const rest = [...argv];
  const ci = rest.indexOf('--config');
  if (ci >= 0) {
    configFile = rest[ci + 1];
    rest.splice(ci, 2);
  }
  const [verb, name, ...args] = rest;
  if (isGithubVerb(verb)) {
    try {
      const result = await runGithub(name, args, loadConfig({ file: configFile, env }), env);
      out(result.text);
      return result.exitCode;
    } catch (err) {
      console.error(`jobs: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }
  if (isGhVerb(verb)) {
    try {
      const result = await runGh(name, args, loadConfig({ file: configFile, env }), env);
      out(result.text);
      return result.exitCode;
    } catch (err) {
      console.error(`jobs: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }
  if (isJiraVerb(verb)) {
    try {
      const result = await runJira(name, args, loadConfig({ file: configFile, env }), env);
      out(result.text);
      return result.exitCode;
    } catch (err) {
      console.error(`jobs: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }
  if (isServiceNowVerb(verb)) {
    try {
      const result = await runServiceNow(name, args, loadConfig({ file: configFile, env }), env);
      out(result.text);
      return result.exitCode;
    } catch (err) {
      console.error(`jobs: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }
  if (isConfluenceVerb(verb)) {
    try {
      const result = await runConfluence(name, args, loadConfig({ file: configFile, env }), env);
      out(result.text);
      return result.exitCode;
    } catch (err) {
      console.error(`jobs: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }
  if (verb !== 'run' || !name) {
    console.error(USAGE);
    return 1;
  }
  if (!isBehaviour(name) && !isHumanBehaviour(name) && !isViewerBehaviour(name)) {
    console.error(`unknown behaviour '${name}'.\n${USAGE}`);
    return 1;
  }
  // SidecarManager can leave one rejection unobserved when the sidecar cannot be spawned at all
  // (its handshake failure lands on a gate that start() no longer awaits). Report it, do not crash with a stack.
  process.on('unhandledRejection', () => {
    process.exitCode = 1; // the cause was already reported through the host's own error
  });
  let host: HeadlessHost | undefined;
  try {
    const config = loadConfig({ file: configFile, env });
    host = await HeadlessHost.start(config, { reporter: { note: (l) => console.error(l) }, ...overrides }, env);
    const result = isViewerBehaviour(name) ? await runViewer(host, name, args) : await runBehaviour(host, name, args);
    out(result.text);
    return result.exitCode;
  } catch (err) {
    console.error(`jobs: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    await host?.flushReports().catch(() => undefined); // a recovery report still on its way is written before the sidecar goes
    host?.dispose();
  }
}
