#!/usr/bin/env node
// Runs the loopback Confluence Data Center REST stand-in (lib/confluenceRest.mjs) on its own, for a person trying `jobs confluence ...` by hand:
//   node sandbox/servers/confluence-dc.mjs     prints {"url":"http://127.0.0.1:<port>","pat":"sbx-confluence-token"} and serves until killed
//   JOBS_CONFLUENCE_URL=<url> JOBS_CONFLUENCE_PAT=<pat> jobs confluence view 100
// The scenario environment applies here too (JOBS_SANDBOX_MODEL for confluence-world.json, JOBS_SANDBOX_JOURNAL, CONFLUENCE_REST_*).
// Synthetic data only. (Unlike servers/jira-dc.mjs this is the REST server, not an MCP one: J.O.B.S has no Confluence MCP path.)
import { startConfluenceRest } from '../lib/confluenceRest.mjs';

const server = await startConfluenceRest(process.env, { port: Number(process.env.PORT ?? 0) });
console.log(JSON.stringify({ url: server.url, pat: server.pat }));
process.on('SIGTERM', () => void server.close().then(() => process.exit(0)));
