#!/usr/bin/env node
// Runs the loopback Jira REST stand-in (lib/jiraRest.mjs) on its own, for a person trying `jobs jira ...` by hand:
//   node sandbox/servers/jira-rest.mjs     prints {"url":"http://127.0.0.1:<port>","pat":"sbx-jira-token"} and serves until killed
// The scenario environment the runner gives it applies here too (JOBS_SANDBOX_TICKET, JOBS_SANDBOX_MODEL, JOBS_SANDBOX_STATE, JIRA_REST_*).
import { startJiraRest } from '../lib/jiraRest.mjs';

const server = await startJiraRest(process.env, { port: Number(process.env.PORT ?? 0) });
console.log(JSON.stringify({ url: server.url, pat: server.pat }));
process.on('SIGTERM', () => void server.close().then(() => process.exit(0)));
