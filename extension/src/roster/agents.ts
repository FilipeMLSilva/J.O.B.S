// The agents J.O.B.S can offer for a repo. Pure and `vscode`-free.
//
// - J.O.B.S's defaults, always offered: three for their stacks (the earlier tool's), and J.O.B.S Dev for any stack, the agent of a repo
//   no other agent fits.
// - The person's own agents, read from `~/.copilot/agents/*.agent.md` and tagged "yours". J.O.B.S's own Dev and PO agents
//   and the mirrors it writes are not the person's, so they are not listed.

export interface AgentFsPort {
  /** File names in a folder; an empty list when the folder does not exist. */
  readdir(dir: string): string[];
  /** A file's text; `undefined` when it cannot be read. */
  readFile(file: string): string | undefined;
}

export interface UserAgent {
  /** The file stem: what the map stores and what Hardline matches. */
  name: string;
  file: string;
  description: string;
}

/**
 */
export const FALLBACK_AGENT = 'dev';

/**
 * The three stack defaults J.O.B.S used to ship as names. They had no agent file; a repo mapped to one (or attributed to one by the sidecar's
 * stack scan) now falls back to J.O.B.S Dev.
 */
export const RETIRED_STACK_DEFAULTS: readonly string[] = ['nextjs-backend', 'aws-iac', 'react-native-ios'];

export const DEFAULT_AGENT_INFO: readonly { name: string; description: string; label?: string }[] = [
  { name: FALLBACK_AGENT, label: 'J.O.B.S Dev', description: 'the general developer agent, for any stack; set when no other agent is compatible with the repo' },
];

/** How an agent is named on the page: J.O.B.S Dev by its title, the others by their name. */
export function agentLabel(name: string): string {
  return DEFAULT_AGENT_INFO.find((d) => d.name === name)?.label ?? name;
}

/** The J.O.B.S Dev and PO agents, by exact file name. Never the person's. */
export const JOBS_AGENT_FILES: readonly string[] = ['jobs-dev.agent.md', 'jobs-po.agent.md'];
export const MIRROR_MARK = '<!-- jobs:mirror -->';

export function agentStem(file: string): string {
  if (file.endsWith('.agent.md')) return file.slice(0, -'.agent.md'.length);
  if (file.endsWith('.md')) return file.slice(0, -'.md'.length);
  return file;
}

/** `description:` from the front matter, or an empty string. */
export function frontMatterDescription(text: string): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return '';
  const line = /^description:\s*(.*)$/m.exec(m[1]!);
  return line ? line[1]!.trim().replace(/^["']|["']$/g, '') : '';
}

/** The person's own agents in `dir` (`~/.copilot/agents`), sorted by name. */
export function listUserAgents(fs: AgentFsPort, dir: string, join: (...p: string[]) => string): UserAgent[] {
  const out: UserAgent[] = [];
  for (const file of fs.readdir(dir)) {
    if (!file.endsWith('.agent.md') && !file.endsWith('.md')) continue;
    if (JOBS_AGENT_FILES.includes(file)) continue;
    const text = fs.readFile(join(dir, file));
    if (text === undefined) continue;
    if (file.startsWith('jobs-user-') && text.includes(MIRROR_MARK)) continue;
    out.push({ name: agentStem(file), file, description: frontMatterDescription(text) });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
