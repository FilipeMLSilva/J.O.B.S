// The Jira address the setup wizard saved in `<globalStorage>/mcp.json` (env JIRA_URL of the `atlassian` server). It is the
// fallback when `jobs.jira.url` is empty, so a person who already ran the wizard types nothing twice. The token in that file is a
// `${input:...}` reference and is never read here.

import * as fs from 'node:fs';
import * as path from 'node:path';

export function readWizardJiraUrl(storageDir: string): string | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(storageDir, 'mcp.json'), 'utf8')) as { servers?: Record<string, { env?: Record<string, unknown> }> };
    const url = parsed.servers?.atlassian?.env?.JIRA_URL;
    return typeof url === 'string' && url.trim() ? url.trim() : undefined;
  } catch {
    return undefined;
  }
}
