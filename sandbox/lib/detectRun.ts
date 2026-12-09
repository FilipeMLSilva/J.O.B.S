// The sandbox's way to run the REAL Jira context-path detection (extension/src/wizard/jiraStep.ts) headlessly, S23:
//   jobs-entry.mjs --config <file> detect-context --jira-url <url> [--fresh]
// It builds the real Jira REST client for each address tried (loopback HTTP to the Jira stand-in), asks for the token through
// a counting port, writes the address that answered to mcp.json with the wizard's own writer, and prints one JSON line.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadConfig } from '../../headless/src/config.js';
import { createJiraClient } from '../../extension/src/jira/factory.js';
import { detectJiraContext } from '../../extension/src/wizard/jiraStep.js';
import { CONFLUENCE_TOKEN_INPUT_ID, writeMcpConfig } from '../../extension/src/wizard/atlassianStep.js';
import { NodeFsPort } from '../../extension/src/wizard/nodePorts.js';

function option(args: string[], name: string): string {
  const i = args.indexOf(name);
  const value = i >= 0 ? args[i + 1] : undefined;
  if (!value) throw new Error(`detect-context needs ${name} <url>`);
  return value;
}

export async function runDetectContext(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const rest = [...argv];
  const ci = rest.indexOf('--config');
  const configFile = ci >= 0 ? rest[ci + 1] : undefined;
  if (ci >= 0) rest.splice(ci, 2);
  const args = rest.slice(1); // after `detect-context`
  const given = { jiraUrl: option(args, '--jira-url'), confluenceUrl: 'https://confluence.example.test' };

  const config = loadConfig({ file: configFile, env });
  // The headless host's own env reading (JOBS_ATLASSIAN_TOKEN, JOBS_CONFLUENCE_TOKEN), without starting its sidecar.
  const inner = {
    getSecret: async (id: string): Promise<string> => {
      const value = id === CONFLUENCE_TOKEN_INPUT_ID ? env.JOBS_CONFLUENCE_TOKEN : env[config.atlassianTokenEnv];
      if (!value) throw new Error(`no token in the environment for ${id}`);
      return value;
    },
  };
  let tokenRequests = 0;
  // One request per id for the whole detection, as the wizard engine does; the counter shows it.
  const asked = new Map<string, Promise<string>>();
  const secrets = {
    getSecret: (id: string): Promise<string> => {
      if (!asked.has(id)) {
        tokenRequests += 1;
        asked.set(id, inner.getSecret(id));
      }
      return asked.get(id)!;
    },
  };
  // `--fresh`: a first wizard run, with no mcp.json yet, so the file written below is the detection's own doing.
  const mcpPath = path.join(config.storagePath, 'mcp.json');
  if (args.includes('--fresh')) fs.rmSync(mcpPath, { force: true });
  const token = await secrets.getSecret('atlassian-token');
  const outcome = await detectJiraContext((url) => createJiraClient({ env: { ...env, JOBS_JIRA_PAT: token }, url: () => url }), given.jiraUrl);
  await writeMcpConfig(new NodeFsPort(), mcpPath, { ...given, jiraUrl: outcome.url });
  console.log(JSON.stringify({ answered: outcome.note.ok ? outcome.url : undefined, tried: outcome.tried, written: { jiraUrl: outcome.url }, notes: [outcome.note.text], problems: outcome.note.ok ? 0 : 1, tokenRequests }));
  return outcome.note.ok ? 0 : 1;
}
