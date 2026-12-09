// J.O.B.S keeps authority over the connector. An Atlassian MCP server the person already had is not J.O.B.S's: its
// SETTINGS (the Jira and Confluence addresses, whether it is Cloud or Data Center, the project filter) are adopted into the
// setup wizard so nothing is typed twice, but its token is never read, and J.O.B.S runs its own pinned connector with its own
// token. The person's server is suppressed under the blanket (denied, not edited) and moved by Hardline. Pure.

export interface AdoptedAtlassian {
  /** The name of the person's server in their mcp.json. */
  server: string;
  jiraUrl?: string;
  confluenceUrl?: string;
  /** A project key (the first of `JIRA_PROJECTS_FILTER`). */
  projectKey?: string;
  deployment?: 'cloud' | 'datacenter';
  /** True when Confluence needs its own token (a separate Confluence token variable was set). */
  separateConfluenceToken?: boolean;
}

interface Entry {
  command?: unknown;
  args?: unknown;
  url?: unknown;
  env?: unknown;
}

const J_TOKEN_REF = '${input:atlassian-token}';

function servers(parsed: unknown): [string, Entry][] {
  if (!parsed || typeof parsed !== 'object') return [];
  const o = parsed as Record<string, unknown>;
  const out: [string, Entry][] = [];
  for (const k of ['servers', 'mcpServers']) {
    const g = o[k];
    if (g && typeof g === 'object' && !Array.isArray(g)) for (const [name, e] of Object.entries(g as Record<string, unknown>)) if (e && typeof e === 'object') out.push([name, e as Entry]);
  }
  return out;
}

function env(e: Entry): Record<string, string> {
  const out: Record<string, string> = {};
  if (e.env && typeof e.env === 'object' && !Array.isArray(e.env)) for (const [k, v] of Object.entries(e.env as Record<string, unknown>)) if (typeof v === 'string') out[k] = v;
  return out;
}

/** The server J.O.B.S's wizard writes: named `atlassian`, `mcp-atlassian`, with its token as the wizard's input reference. */
export function isJobsConnector(name: string, e: Entry): boolean {
  if (name !== 'atlassian') return false;
  const args = Array.isArray(e.args) ? e.args.map(String) : [];
  const token = env(e).JIRA_PERSONAL_TOKEN;
  return args.includes('mcp-atlassian') && token === J_TOKEN_REF;
}

function looksAtlassian(name: string, e: Entry): boolean {
  const hay = [name, String(e.command ?? ''), ...(Array.isArray(e.args) ? e.args.map(String) : []), String(e.url ?? ''), ...Object.keys(env(e)), ...Object.values(env(e))].join(' ').toLowerCase();
  return /atlassian|jira|confluence/.test(hay);
}

/** The person's MCP servers: everything in the files except J.O.B.S's own connector and servers named `jobs...`. */
export function userMcpServerNames(parsedFiles: readonly unknown[]): string[] {
  const names = new Set<string>();
  for (const p of parsedFiles) for (const [name, e] of servers(p)) if (!isJobsConnector(name, e) && !/^jobs([-_.]|$)/i.test(name)) names.add(name);
  return [...names].sort();
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** The settings of the person's own Atlassian server, if they have one. Tokens are never copied. */
export function adoptAtlassian(parsedFiles: readonly unknown[]): AdoptedAtlassian | undefined {
  for (const p of parsedFiles) {
    for (const [name, e] of servers(p)) {
      if (isJobsConnector(name, e) || !looksAtlassian(name, e)) continue;
      const v = env(e);
      const jira = v.JIRA_URL?.trim();
      const conf = v.CONFLUENCE_URL?.trim();
      if (!jira && !conf) continue;
      const host = hostOf(jira ?? conf ?? '');
      const project = v.JIRA_PROJECTS_FILTER?.split(',')[0]?.trim();
      return {
        server: name,
        ...(jira ? { jiraUrl: jira } : {}),
        ...(conf ? { confluenceUrl: conf } : {}),
        ...(project ? { projectKey: project } : {}),
        ...(host ? { deployment: host.endsWith('.atlassian.net') ? ('cloud' as const) : ('datacenter' as const) } : {}),
        ...(v.CONFLUENCE_PERSONAL_TOKEN && v.CONFLUENCE_PERSONAL_TOKEN !== v.JIRA_PERSONAL_TOKEN ? { separateConfluenceToken: true } : {}),
      };
    }
  }
  return undefined;
}

export function adoptedSummary(a: AdoptedAtlassian): string {
  const bits = [a.jiraUrl ? `Jira ${a.jiraUrl}` : '', a.confluenceUrl ? `Confluence ${a.confluenceUrl}` : '', a.deployment === 'cloud' ? 'Cloud' : a.deployment === 'datacenter' ? 'Data Center' : '', a.projectKey ? `project ${a.projectKey}` : ''].filter(Boolean);
  return `your existing "${a.server}" server (${bits.join(', ')}); its token is not copied, J.O.B.S uses its own pinned connector`;
}
