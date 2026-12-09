// "Only one set: do not repeat agents from J.O.B.S." The extension ships its agents (package.json `chatAgents`); the setup wizard
// no longer offers to install copies of J.O.B.S Dev and J.O.B.S PO into `~/.copilot/agents` (wizard/installAgents.ts was removed). Copies that
// J.O.B.S installed earlier (the wizard's install, through the sidecar's `agents/install`, and J.O.B.S 1.x's Expose) made each agent show twice.
// ONCE, on activation, each such copy is moved aside to `<file>.<stamp>.bak` in the same folder (VS Code reads only `.agent.md` / `.md` there), so
// nothing the person edited is lost. A file is J.O.B.S's only when its NAME and its CONTENT say so: `jobs-dev.agent.md` / `jobs-po.agent.md`, whose
// front matter names the same J.O.B.S agent and describes it as J.O.B.S's (the header the installer wrote). Any other agent is never touched.
// `vscode`-free: the file system is a port.

export interface RetireFsPort {
  readFile(file: string): string | undefined;
  rename(from: string, to: string): void;
}

/** The files J.O.B.S installed, by name, with the agent each names. */
export const AGENT_COPY_FILES: Readonly<Record<string, string>> = { 'jobs-dev.agent.md': 'J.O.B.S Dev', 'jobs-po.agent.md': 'J.O.B.S PO' };

/** globalState: set once the retirement ran (whatever it found). */
export const RETIRED_KEY = 'jobs.agentCopies.retired';

function frontMatter(text: string): string | undefined {
  return /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
}

const field = (fm: string, key: string): string => (new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(fm)?.[1] ?? '').trim().replace(/^["']|["']$/g, '');

/** Whether this file is one of J.O.B.S's own copies: its name AND its header say so. */
export function isJobsAgentCopy(file: string, text: string): boolean {
  const name = AGENT_COPY_FILES[file];
  if (!name) return false;
  const fm = frontMatter(text);
  if (!fm) return false;
  return field(fm, 'name') === name && /^J\.O\.B\.S\b/.test(field(fm, 'description'));
}

/** `2026-11-17T15-04-05Z` */
export function stampOf(now: number): string {
  return new Date(now).toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-');
}

/** Moves J.O.B.S's own copies in each folder aside. Returns the `.bak` paths written. Never throws: a file that cannot be moved is left as it is. */
export function retireAgentCopies(dirs: readonly string[], fs: RetireFsPort, join: (...p: string[]) => string, now: number, trace: (line: string) => void = () => undefined): string[] {
  const moved: string[] = [];
  for (const dir of dirs) {
    for (const file of Object.keys(AGENT_COPY_FILES)) {
      const path = join(dir, file);
      const text = fs.readFile(path);
      if (text === undefined || !isJobsAgentCopy(file, text)) continue;
      const bak = `${path}.${stampOf(now)}.bak`;
      try {
        fs.rename(path, bak);
        moved.push(bak);
      } catch (err) {
        trace(`[jobs-agents] ${path} could not be moved aside: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return moved;
}

/** The one line said once when something was moved. */
export function retiredMessage(moved: readonly string[]): string {
  return `J.O.B.S ships its own agents now, so its earlier ${moved.length === 1 ? 'copy' : `${moved.length} copies`} in ~/.copilot/agents would show twice in the agent menu. ${moved.length === 1 ? 'It was' : 'They were'} moved aside, not deleted: ${moved.join(', ')}.`;
}
