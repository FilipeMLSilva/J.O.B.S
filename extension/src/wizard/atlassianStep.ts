// Step 5 — Jira & Confluence (the design notes A5). JIRA is read and written by J.O.B.S's own REST client (jira/, proved in
// wizard/jiraStep.ts); CONFLUENCE stays on the pinned `uvx mcp-atlassian` connector this file writes the config for. The token is
// referenced as `${input:atlassian-token}`, a VS Code input variable the editor itself resolves and passes to the spawned server's
// environment; the same secret is also the Jira client's token. The entry keeps JIRA_URL / JIRA_PERSONAL_TOKEN so the saved address
// stays readable (the Jira client's fallback address) and the connector starts as before.
// RETIRED from the wizard. Confluence is proved by J.O.B.S's own client too (confluence/wizardStep.ts), nothing is written to mcp.json, and an
// old `atlassian` entry is migrated out (legacyConnector.ts). What is left here is library code (the ids, the entry shape, the MCP calls) that the
// migration, the contracts recorder and their tests still use.

import type { FsPort, McpConnection, McpLauncher, SecretInputPort } from './ports.js';
import { DEFAULT_CONNECT_OPTIONS, SESSION_CONNECTOR_STATE, TimedMcpConnection, type AtlassianConnectOptions, type ConnectorState } from './mcpStages.js';
import type { ProofResult } from './types.js';
import { MCP_CLIENT_INFO } from '../version.js';

export const MCP_SERVER_NAME = 'atlassian';
export const TOKEN_INPUT_ID = 'atlassian-token';
/** Data Center runs Jira and Confluence as separate apps with separate personal access tokens. */
export const CONFLUENCE_TOKEN_INPUT_ID = 'atlassian-confluence-token';
const JIRA_TOKEN_DESCRIPTION = 'Jira personal access token (also used for Confluence unless you enter a separate one)';
const CONFLUENCE_TOKEN_DESCRIPTION = 'Confluence personal access token';

export interface AtlassianConfig {
  jiraUrl: string;
  confluenceUrl: string;
  /** `same`: Confluence uses the Jira token (default; Cloud). `separate`: its own token (Data Center). */
  confluenceToken?: 'same' | 'separate';
  /** Optional Jira project key the Jira proof must be able to see. Never written to mcp.json. */
  projectKey?: string;
}

interface McpServerEntry {
  type: 'stdio';
  command: string;
  args: string[];
  env: Record<string, string>;
}

interface McpInputEntry {
  id: string;
  type: 'promptString';
  description: string;
  password: boolean;
}

interface McpJson {
  servers?: Record<string, McpServerEntry>;
  inputs?: McpInputEntry[];
  [key: string]: unknown;
}

/** The entry the wizard proposes, matching the mock's shown JSON exactly:
 * `uvx mcp-atlassian`, site URLs, and a token that is never a literal —
 * always the `${input:...}` reference. */
export function buildMcpServerEntry(config: AtlassianConfig, uvxPath?: string): McpServerEntry {
  return {
    type: 'stdio',
    // The absolute path when one was resolved (VS Code's own MCP launch has the same stale PATH), else `uvx`.
    command: uvxPath && uvxPath.length > 0 ? uvxPath : 'uvx',
    args: ['mcp-atlassian'],
    env: {
      JIRA_URL: config.jiraUrl,
      CONFLUENCE_URL: config.confluenceUrl,
      JIRA_PERSONAL_TOKEN: `\${input:${TOKEN_INPUT_ID}}`,
      // mcp-atlassian registers no confluence_* tools without this one (Server/Data Center).
      CONFLUENCE_PERSONAL_TOKEN: `\${input:${config.confluenceToken === 'separate' ? CONFLUENCE_TOKEN_INPUT_ID : TOKEN_INPUT_ID}}`,
    },
  };
}

function buildTokenInput(id: string = TOKEN_INPUT_ID): McpInputEntry {
  return {
    id,
    type: 'promptString',
    description: id === CONFLUENCE_TOKEN_INPUT_ID ? CONFLUENCE_TOKEN_DESCRIPTION : JIRA_TOKEN_DESCRIPTION,
    password: true,
  };
}

/** The env vars least-privilege allows: site URLs plus one token reference,
 * and the token must be a VS Code input reference, never a literal secret
 * baked into the config file. Anything else is flagged as excess. */
const ALLOWED_ENV_KEYS = new Set(['JIRA_URL', 'CONFLUENCE_URL', 'JIRA_PERSONAL_TOKEN', 'CONFLUENCE_PERSONAL_TOKEN']);

export interface LeastPrivilegeResult {
  ok: boolean;
  issues: string[];
}

export function checkLeastPrivilege(entry: McpServerEntry): LeastPrivilegeResult {
  const issues: string[] = [];
  for (const [key, value] of Object.entries(entry.env)) {
    if (!ALLOWED_ENV_KEYS.has(key)) {
      issues.push(`unexpected env var '${key}' — not on the least-privilege allow-list`);
      continue;
    }
    if (key.endsWith('_TOKEN') && !value.startsWith('${input:')) {
      issues.push(`'${key}' is a literal value, not a \${input:...} reference — a secret must never be written to mcp.json`);
    }
  }
  return { ok: issues.length === 0, issues };
}

/** Merge the Atlassian server entry into an existing mcp.json, preserving
 * every other server and input untouched (scan/adopt's "adopt, don't
 * overwrite" rule applies here too). */
export function mergeMcpConfig(existing: string | undefined, entry: McpServerEntry): McpJson {
  let parsed: McpJson = {};
  if (existing && existing.trim().length > 0) {
    try {
      parsed = JSON.parse(existing) as McpJson;
    } catch {
      parsed = {};
    }
  }
  const servers = { ...(parsed.servers ?? {}) };
  servers[MCP_SERVER_NAME] = entry;

  const inputs = [...(parsed.inputs ?? [])];
  if (!inputs.some((i) => i.id === TOKEN_INPUT_ID)) {
    inputs.push(buildTokenInput());
  }
  if (entry.env.CONFLUENCE_PERSONAL_TOKEN?.includes(CONFLUENCE_TOKEN_INPUT_ID) && !inputs.some((i) => i.id === CONFLUENCE_TOKEN_INPUT_ID)) {
    inputs.push(buildTokenInput(CONFLUENCE_TOKEN_INPUT_ID));
  }

  return { ...parsed, servers, inputs };
}

export async function writeMcpConfig(fs: FsPort, mcpConfigPath: string, config: AtlassianConfig, uvxPath?: string): Promise<McpJson> {
  const exists = await fs.exists(mcpConfigPath);
  const existing = exists ? await fs.readFile(mcpConfigPath) : undefined;
  const merged = mergeMcpConfig(existing, buildMcpServerEntry(config, uvxPath));
  await fs.mkdirp(dirnameOf(mcpConfigPath));
  await fs.writeFile(mcpConfigPath, JSON.stringify(merged, null, 2) + '\n');
  return merged;
}

export const MCP_PROTOCOL_VERSION = '2024-11-05';

/** Connect to the pinned MCP server for the two live proofs. The secret is resolved only for this in-memory
 * connection's environment, never written anywhere by wizard code. The returned connection has a time limit on
 * every stage (see mcpStages.ts) and kills its child on close. `indexUrl` reaches uvx as `UV_INDEX_URL`. */
export async function connectAtlassianMcp(
  launcher: McpLauncher,
  secrets: SecretInputPort,
  config: AtlassianConfig,
  options: AtlassianConnectOptions = DEFAULT_CONNECT_OPTIONS,
  state: ConnectorState = SESSION_CONNECTOR_STATE,
): Promise<McpConnection> {
  const token = await secrets.getSecret(TOKEN_INPUT_ID, JIRA_TOKEN_DESCRIPTION);
  const confluenceToken = config.confluenceToken === 'separate' ? await secrets.getSecret(CONFLUENCE_TOKEN_INPUT_ID, CONFLUENCE_TOKEN_DESCRIPTION) : token;
  const inner = await launcher.launch({
    JIRA_URL: config.jiraUrl,
    CONFLUENCE_URL: config.confluenceUrl,
    JIRA_PERSONAL_TOKEN: token,
    CONFLUENCE_PERSONAL_TOKEN: confluenceToken,
    ...(options.indexUrl ? { UV_INDEX_URL: options.indexUrl } : {}),
  });
  return new TimedMcpConnection(inner, options.timeouts, state);
}

/** The MCP handshake: `initialize`, then the `initialized` notification. */
export async function initializeMcp(connection: McpConnection): Promise<void> {
  await connection.call('initialize', {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { ...MCP_CLIENT_INFO },
  });
  connection.notify?.('notifications/initialized', {});
}

/** On macOS an editor started from the Dock or Spotlight does not load the shell profile. */
export function dockLaunchNote(platform: string = process.platform): string {
  return platform === 'darwin'
    ? ' On macOS, VS Code opened from the Dock does not load your shell profile (~/.zshrc): enter the token in the wizard rather than relying on an exported variable, or start VS Code from a terminal with `code`.'
    : '';
}

/** The sentence for the connector when its Confluence tools did not register: names the variables and the product's own token. */
export function missingToolsMessage(product: 'Confluence', platform: string = process.platform, listed = 0): string {
  const [prefix, url, token] = ['confluence_', 'CONFLUENCE_URL', 'CONFLUENCE_PERSONAL_TOKEN'];
  const needed = REQUIRED_TOOLS[product].join(' or ');
  // J17: some tools listed but not the one the work needs is still "not connected", and says which tool is missing.
  const what = listed > 0 ? `the connector listed ${listed} ${prefix}* tool(s) but not ${needed}` : `the connector registered no ${prefix}* tools (it must list ${needed})`;
  return (
    `${product} did not connect: ${what}. It only offers them when both ${url} and ${token} are set, ` +
    `and on Data Center ${product} needs its own personal access token (created in ${product}, under your profile).` +
    dockLaunchNote(platform)
  );
}

/** A call failure as one sentence that names the product and its token or address (J11). */
export function explainProofError(product: 'Jira' | 'Confluence', message: string, platform: string = process.platform): string {
  const token = product === 'Jira' ? 'JIRA_PERSONAL_TOKEN' : 'CONFLUENCE_PERSONAL_TOKEN';
  const url = product === 'Jira' ? 'JIRA_URL' : 'CONFLUENCE_URL';
  // J18: a connector timeout already says what it is; the words below would turn it into a credentials or address failure.
  if (/jobs\.atlassian\.\w+TimeoutSeconds/.test(message)) return message;
  if (/401|403|unauthori[sz]ed|forbidden|authenticat/i.test(message)) {
    return `${product} refused the token (${token}): ${message} Check that it is a ${product} personal access token that has not expired.${dockLaunchNote(platform)}`;
  }
  if (/not available|fetcher|not configured|no client/i.test(message)) {
    return `${product} is not configured in the connector: ${url} or ${token} is missing or empty. ${message}${dockLaunchNote(platform)}`;
  }
  if (/404|not found|ECONNREFUSED|ENOTFOUND|getaddrinfo|timed? ?out/i.test(message)) {
    return `${product} could not be reached at ${url}: ${message} Check the address, including any context path, and the VPN.`;
  }
  return message;
}

/** J17: the tool the work needs. A server that lists other tools (or none) is not "connected". Only Confluence is left on the connector. */
export const REQUIRED_TOOLS = { Confluence: ['confluence_get_page', 'confluence_search'] } as const;

export interface ToolCounts {
  confluence: number;
  /** `confluence_get_page` or `confluence_search` is listed. */
  confluenceReady: boolean;
}

/** MCP `tools/list`, counted. Undefined when the server cannot list (the proofs then speak for themselves). */
export async function countAtlassianTools(connection: McpConnection): Promise<ToolCounts | undefined> {
  try {
    const result = await connection.call<{ tools?: { name?: unknown }[] }>('tools/list', {});
    if (!Array.isArray(result?.tools)) return undefined;
    const names = result.tools.map((t) => String(t?.name ?? ''));
    return {
      confluence: names.filter((n) => n.startsWith('confluence_')).length,
      confluenceReady: REQUIRED_TOOLS.Confluence.some((t) => names.includes(t)),
    };
  } catch {
    return undefined;
  }
}

interface ToolResult {
  content?: { type?: string; text?: string }[];
  isError?: boolean;
}

/** `tools/call` for one tool; a server-reported tool error (`isError`) becomes a thrown Error with its text. */
export async function callTool(connection: McpConnection, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await connection.call<ToolResult>('tools/call', { name, arguments: args });
  const text = (result?.content ?? []).map((c) => c.text ?? '').join(' ');
  if (result?.isError) throw new Error(text.trim() || `${name} failed`);
  return text;
}

export async function proveConfluenceSpaces(connection: McpConnection): Promise<ProofResult> {
  const base = { stepId: 'confluence', proofId: 'confluence-list-spaces', label: 'Confluence' } as const;
  try {
    // One recent page: proves the URL, the token and the read permission, without listing anything large.
    await callTool(connection, 'confluence_search', { query: 'type = page order by lastmodified desc', limit: 1 });
    return { ...base, ok: true, detail: 'search works ✓' };
  } catch (err) {
    return { ...base, ok: false, detail: explainProofError('Confluence', err instanceof Error ? err.message : String(err)) };
  }
}

function dirnameOf(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return idx === -1 ? '.' : filePath.slice(0, idx);
}
