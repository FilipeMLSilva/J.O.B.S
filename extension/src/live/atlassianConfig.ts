// Reads back what the setup wizard wrote (`<globalStorage>/mcp.json`, see
// wizard/atlassianStep.ts) so a live run can connect to the same pinned
// Atlassian MCP server. Only the two site URLs are read; the token is never
// in that file (it is a `${input:...}` reference) and is asked for
// separately by the secret port when the connection is opened.

import type { FsPort } from '../wizard/ports.js';
import type { AtlassianConfig } from '../wizard/atlassianStep.js';
import { CONFLUENCE_TOKEN_INPUT_ID, MCP_SERVER_NAME } from '../wizard/atlassianStep.js';

export async function loadAtlassianConfig(fs: FsPort, mcpConfigPath: string): Promise<AtlassianConfig> {
  if (!(await fs.exists(mcpConfigPath))) {
    throw new Error('the Atlassian connection is not set up yet — run "J.O.B.S: Open Setup Wizard" first');
  }
  let parsed: { servers?: Record<string, { env?: Record<string, string> }> };
  try {
    parsed = JSON.parse(await fs.readFile(mcpConfigPath));
  } catch {
    throw new Error('the saved Atlassian connection (mcp.json) is not readable — re-run the setup wizard');
  }
  const env = parsed.servers?.[MCP_SERVER_NAME]?.env;
  const jiraUrl = env?.JIRA_URL;
  const confluenceUrl = env?.CONFLUENCE_URL;
  if (!jiraUrl) {
    throw new Error('the saved Atlassian connection has no Jira URL — re-run the setup wizard');
  }
  const separate = env?.CONFLUENCE_PERSONAL_TOKEN?.includes(CONFLUENCE_TOKEN_INPUT_ID) === true;
  return { jiraUrl, confluenceUrl: confluenceUrl ?? '', confluenceToken: separate ? 'separate' : 'same' };
}
