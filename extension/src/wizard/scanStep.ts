// Step 1 — Scan & adopt (the design notes A5, mock step "Scan": "Anything
// already set up is adopted, so you only fill in what's missing"). Pure
// logic over the ports in ports.ts; nothing here spawns a process or opens
// a file directly.

import type { CommandRunner, FsPort, CopilotChatDetector } from './ports.js';
import type { ScanFinding } from './types.js';
import { installCommand } from './toolResolver.js';
import { adoptAtlassian, adoptedSummary } from '../roster/atlassian.js';
import { parseJsonc } from '../roster/jsonc.js';

export interface ScanConfig {
  mcpConfigPath: string;
  instructionsPath: string;
}

export interface ScanPorts {
  runner: CommandRunner;
  fs: FsPort;
  detectCopilotChat: CopilotChatDetector;
}

async function versionOf(runner: CommandRunner, command: string, args: string[]): Promise<string | undefined> {
  try {
    const result = await runner.run(command, args);
    if (result.code !== 0) {
      return undefined;
    }
    return result.stdout.trim().split('\n')[0]?.trim();
  } catch {
    return undefined;
  }
}

async function scanCopilotChat(ports: ScanPorts): Promise<ScanFinding> {
  const installed = await ports.detectCopilotChat();
  return {
    id: 'copilot-chat',
    label: 'Copilot Chat',
    ok: installed,
    detail: installed ? 'signed in' : 'not found — install the GitHub Copilot Chat extension',
    adopted: installed,
  };
}

async function scanTool(ports: ScanPorts, id: 'gh', label: string): Promise<ScanFinding> {
  const resolved = await ports.runner.resolve?.(id);
  const version = resolved && !resolved.path ? undefined : await versionOf(ports.runner, id, ['--version']);
  const where = resolved?.path ? ` (${resolved.path})` : '';
  const missing = `not found. Install it: ${installCommand('gh')}, then press Detect again`;
  return {
    id,
    label,
    ok: version !== undefined,
    detail: version !== undefined ? `${version}${where}` : missing,
    adopted: version !== undefined,
  };
}

/** J.O.B.S reaches Jira and Confluence itself, so nothing is required here. The finding only tells about the retired connector in
 * J.O.B.S's own mcp.json (its addresses are adopted; the entry is removed when the Jira or Confluence step is saved or the checks run), or
 * adopts the settings of an Atlassian server of the person's own. */
async function scanMcpConfig(ports: ScanPorts, config: ScanConfig): Promise<ScanFinding> {
  const none: ScanFinding = { id: 'mcp-config', label: 'Old Jira & Confluence connector', ok: true, detail: 'none · not needed, J.O.B.S talks to Jira and Confluence itself (no uv)', adopted: false };
  if (!(await ports.fs.exists(config.mcpConfigPath))) return none;
  let parsed: { servers?: Record<string, { args?: unknown; env?: Record<string, unknown> }> } | undefined;
  try {
    parsed = parseJsonc(await ports.fs.readFile(config.mcpConfigPath)) as typeof parsed;
  } catch {
    return none;
  }
  const jobs = Object.entries(parsed?.servers ?? {}).find(([name, e]) => name === 'atlassian' && e && typeof e === 'object');
  if (jobs) {
    const env = jobs[1].env ?? {};
    const text = (k: string): string | undefined => (typeof env[k] === 'string' && (env[k] as string).trim() ? (env[k] as string).trim() : undefined);
    const jiraUrl = text('JIRA_URL');
    const confluenceUrl = text('CONFLUENCE_URL');
    const separate = text('CONFLUENCE_PERSONAL_TOKEN')?.includes('atlassian-confluence-token') === true;
    return {
      id: 'mcp-config',
      label: 'Old Jira & Confluence connector',
      ok: true,
      detail: `found in mcp.json · its addresses are adopted${jiraUrl || confluenceUrl ? ` (${[jiraUrl, confluenceUrl].filter(Boolean).join(', ')})` : ''}; it is removed when you save the Jira or Confluence step or run the checks`,
      adopted: true,
      atlassian: { server: jobs[0], ...(jiraUrl ? { jiraUrl } : {}), ...(confluenceUrl ? { confluenceUrl } : {}), ...(separate ? { separateConfluenceToken: true } : {}) },
    };
  }
  const mine = adoptAtlassian([parsed]);
  if (!mine) return none;
  return { id: 'mcp-config', label: 'Your Atlassian MCP server', ok: true, detail: `settings adopted from ${adoptedSummary(mine)}`, adopted: true, atlassian: mine };
}

async function scanInstructions(ports: ScanPorts, config: ScanConfig): Promise<ScanFinding> {
  const exists = await ports.fs.exists(config.instructionsPath);
  return {
    id: 'instructions',
    label: 'JOBS global instructions',
    ok: exists,
    detail: exists ? 'found · adopted' : 'none yet · created in the Global instructions step',
    adopted: exists,
  };
}

/** Runs every scan check and returns the report the "Scan" step shows,
 * in the same order as the mock's Scan step body. */
export async function runScan(ports: ScanPorts, config: ScanConfig): Promise<ScanFinding[]> {
  return [
    await scanCopilotChat(ports),
    await scanTool(ports, 'gh', 'GitHub CLI (gh)'),
    await scanMcpConfig(ports, config),
    await scanInstructions(ports, config),
  ];
}

export function adoptedCount(findings: ScanFinding[]): { adopted: number; total: number } {
  return { adopted: findings.filter((f) => f.adopted).length, total: findings.length };
}
