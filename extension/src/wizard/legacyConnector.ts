// The retired Jira & Confluence connector. Up to 2.4.2 the wizard wrote an `atlassian` server (`uvx mcp-atlassian`) into J.O.B.S's own
// mcp.json (`<globalStorage>/mcp.json`). J.O.B.S now talks to Jira and Confluence with its own REST clients, so that entry is moved out:
//   1. MIGRATE: its JIRA_URL and CONFLUENCE_URL become `jobs.jira.url` / `jobs.confluence.url` when those settings are empty (never overwritten);
//   2. REMOVE: the `atlassian` server, and its token inputs when no other server refers to them. Every other server, input and key is kept.
//      When nothing is left the file holds `{"servers":{},"inputs":[]}`.
// The token was never in that file (only `${input:...}` references), and the stored tokens are already where the clients read them. Pure over the
// fs port and the settings store; called by the Jira and Confluence steps' saves and by Verify.

import type { FsPort } from './ports.js';
import type { SettingsStore } from './settingsModel.js';
import { parseJsonc } from '../roster/jsonc.js';
import { CONFLUENCE_TOKEN_INPUT_ID, MCP_SERVER_NAME, TOKEN_INPUT_ID } from './atlassianStep.js';

export const JIRA_URL_SETTING = 'jobs.jira.url';
export const CONFLUENCE_URL_SETTING = 'jobs.confluence.url';

export interface LegacyConnector {
  jiraUrl?: string;
  confluenceUrl?: string;
  /** Confluence had its own token input (Data Center). */
  separateConfluenceToken: boolean;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined);

async function load(fs: FsPort, path: string): Promise<Json | undefined> {
  try {
    if (!(await fs.exists(path))) return undefined;
    return obj(parseJsonc(await fs.readFile(path)));
  } catch {
    return undefined; // unreadable: left alone
  }
}

/** The retired connector's settings, or undefined when the file has no `atlassian` server. */
export async function readLegacyConnector(fs: FsPort, path: string): Promise<LegacyConnector | undefined> {
  const entry = obj(obj((await load(fs, path))?.servers)?.[MCP_SERVER_NAME]);
  if (!entry) return undefined;
  const env = obj(entry.env) ?? {};
  const text = (k: string): string | undefined => (typeof env[k] === 'string' && (env[k] as string).trim() ? (env[k] as string).trim() : undefined);
  const jiraUrl = text('JIRA_URL');
  const confluenceUrl = text('CONFLUENCE_URL');
  return { ...(jiraUrl ? { jiraUrl } : {}), ...(confluenceUrl ? { confluenceUrl } : {}), separateConfluenceToken: text('CONFLUENCE_PERSONAL_TOKEN')?.includes(CONFLUENCE_TOKEN_INPUT_ID) === true };
}

/** Removes the `atlassian` server (and its now-unused token inputs). True when something was removed. */
export async function removeLegacyConnector(fs: FsPort, path: string): Promise<boolean> {
  const parsed = await load(fs, path);
  const servers = obj(parsed?.servers);
  if (!parsed || !servers || !(MCP_SERVER_NAME in servers)) return false;
  const rest: Json = { ...servers };
  delete rest[MCP_SERVER_NAME];
  const stillUsed = JSON.stringify(rest);
  const inputs = Array.isArray(parsed.inputs) ? parsed.inputs : [];
  const keptInputs = inputs.filter((i) => {
    const id = obj(i)?.id;
    return !(id === TOKEN_INPUT_ID || id === CONFLUENCE_TOKEN_INPUT_ID) || stillUsed.includes(`\${input:${String(id)}}`);
  });
  await fs.writeFile(path, JSON.stringify({ ...parsed, servers: rest, inputs: keptInputs }, null, 2) + '\n');
  return true;
}

export interface LegacyMigration {
  /** The settings that were filled from the connector, as `key = value` lines. */
  moved: string[];
  removed: boolean;
  /** What the connector said about Confluence's token, when there was one. */
  connector?: LegacyConnector;
}

/**
 * Moves the connector's addresses into the empty settings, then removes the entry. Without a settings store nothing is touched (the addresses
 * would be lost). Never throws: a failure leaves the file as it was.
 */
export async function migrateLegacyConnector(fs: FsPort, path: string, settings: SettingsStore | undefined): Promise<LegacyMigration> {
  try {
    const connector = await readLegacyConnector(fs, path);
    if (!connector || !settings) return { moved: [], removed: false, ...(connector ? { connector } : {}) };
    const moved: string[] = [];
    const empty = (key: string): boolean => {
      const v = settings.read(key).value;
      return typeof v !== 'string' || v.trim() === '';
    };
    if (connector.jiraUrl && empty(JIRA_URL_SETTING)) {
      await settings.write(JIRA_URL_SETTING, connector.jiraUrl);
      moved.push(`${JIRA_URL_SETTING} = ${connector.jiraUrl}`);
    }
    if (connector.confluenceUrl && empty(CONFLUENCE_URL_SETTING)) {
      await settings.write(CONFLUENCE_URL_SETTING, connector.confluenceUrl);
      moved.push(`${CONFLUENCE_URL_SETTING} = ${connector.confluenceUrl}`);
    }
    const removed = await removeLegacyConnector(fs, path);
    return { moved, removed, connector };
  } catch {
    return { moved: [], removed: false };
  }
}

/** One plain sentence for what a migration did, or undefined when it did nothing. */
export function migrationText(m: LegacyMigration): string | undefined {
  if (!m.removed) return undefined;
  return `The old Jira & Confluence connector (uvx) was removed from J.O.B.S's mcp.json; J.O.B.S talks to both itself now.${m.moved.length ? ` Its addresses were kept in the settings: ${m.moved.join(', ')}.` : ''}`;
}
