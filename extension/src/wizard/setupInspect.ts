// The inspection half of the AI-driven setup. Deterministic and read-only: it looks at `gh` (hosts and sign-in), the git remotes
// and recent branch names of the open folders, the Jira address and whether it answers (with the Stage J test chain), and the files that
// say Dependabot or Renovate run on a repository. It returns facts (setupProposal.ts turns them into a proposal). Nothing here writes, and
// no step can fail the whole inspection: each is caught and leaves its part of the facts empty. `vscode`-free; every outside thing is a port.

import { detectCheckTools, type ProfileCommands } from '../devagent/pipeline/checkTools.js';
import { isIgnoredDir } from '../knowledge/languages.js';
import { parseProfileCommands } from '../devagent/pipeline/checks.js';
import { testJiraConnection } from '../jira/connection.js';
import type { JiraReadPort } from '../jira/types.js';
import { detectGh, parseAuthStatus } from './ghStatus.js';
import { detectJiraContext, type JiraFor } from './jiraStep.js';
import type { CommandRunner, FsPort } from './ports.js';
import type { FolderFact, JiraFact, RemoteFact, SetupFacts } from './setupProposal.js';

export interface InspectPorts {
  runner: CommandRunner;
  fs: FsPort;
  /** The open workspace folders. */
  folders: () => string[];
  /** The checkouts of the repositories J.O.B.S routes to (`jobs.routing.repos` paths): each is inspected like an open folder. */
  repos?: () => string[];
  /** A `jobs.*` setting's current value (undefined = unset). */
  setting: (key: string) => unknown;
  env: (name: string) => string | undefined;
  /** What the wizard adopted from the person's own Atlassian server (scan step). */
  adopted: () => { jiraUrl?: string; projectKey?: string } | undefined;
  /** A Jira client factory made with the SAVED token; undefined when no token is saved (nothing is asked for here). */
  jiraFor: () => JiraFor | undefined;
  /** M-7: the text of the repo profile (`repos/<owner>__<repo>.md`) for a folder, when there is one; its `lint:` and `test:` lines are proposed first. */
  profileFor?: (folder: string) => Promise<string | undefined>;
}

/** Every routed repository, up to this many. */
const MAX_FOLDERS = 30;
const KEY_RE = /\b([A-Z][A-Z0-9]{1,9})-\d{1,6}\b/g;
/** Things that look like ticket keys and are not. */
const NOT_A_PROJECT = new Set(['UTF', 'ISO', 'SHA', 'HTTP', 'HTTPS', 'TLS', 'SSL', 'RFC', 'CVE', 'GPT', 'AES', 'RSA', 'MD', 'IE', 'ES', 'PR', 'WIP', 'HEAD', 'PEP', 'ECMA', 'ASCII', 'UTC', 'GMT', 'COVID', 'XML', 'JSON']);

const base = (p: string): string => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;

export function parseRemotes(folder: string, text: string): RemoteFact[] {
  const out: RemoteFact[] = [];
  for (const line of text.split(/\r?\n/)) {
    // A partial clone adds its filter after `(fetch)`: `url (fetch) [blob:none]`.
    const m = /^(\S+)\s+(\S+)\s+\(fetch\)(?:\s|$)/.exec(line.trim());
    if (m) out.push({ folder, name: m[1]!, url: m[2]! });
  }
  return out;
}

export function ticketKeysIn(lines: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of lines) {
    const seen = new Set<string>();
    for (const m of line.matchAll(KEY_RE)) {
      const k = m[1]!;
      if (!NOT_A_PROJECT.has(k) && !seen.has(k)) {
        seen.add(k);
        out[k] = (out[k] ?? 0) + 1;
      }
    }
  }
  return out;
}

async function git(runner: CommandRunner, cwd: string, args: string[]): Promise<string> {
  try {
    const r = await runner.run('git', args, { cwd });
    return r.code === 0 ? r.stdout : '';
  } catch {
    return '';
  }
}

async function anyExists(fs: FsPort, root: string, names: string[]): Promise<boolean> {
  for (const n of names) {
    try {
      if (await fs.exists(`${root.replace(/[\\/]+$/, '')}/${n}`)) return true;
    } catch {
      // unreadable: not there
    }
  }
  return false;
}

/** The repository's files (relative), for mapping how it writes its tests; ignored and hidden folders are skipped, at most 20,000. */
async function repoFiles(fs: FsPort, root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string, depth: number): Promise<void> => {
    if (out.length >= 20_000 || depth > 12) return;
    const names = await fs.list!(rel ? `${root}/${rel}` : root).catch(() => [] as string[]);
    for (const n of names) {
      if (out.length >= 20_000) return;
      if ((n.startsWith('.') && n !== '.maestro') || isIgnoredDir(n)) continue;
      const p = rel ? `${rel}/${n}` : n;
      if (/\.[A-Za-z0-9]{1,10}$/.test(n) && !/\.(docc|xcodeproj|xcworkspace)$/.test(n)) out.push(p);
      else await walk(p, depth + 1);
    }
  };
  await walk('', 0);
  return out;
}

async function inspectFolder(ports: InspectPorts, path: string): Promise<{ folder: FolderFact; remotes: RemoteFact[] }> {
  const { runner, fs } = ports;
  const [remoteText, branches, subjects] = await Promise.all([
    git(runner, path, ['remote', '-v']),
    git(runner, path, ['branch', '-a', '--format=%(refname:short)']),
    git(runner, path, ['log', '-n', '60', '--format=%s']),
  ]);
  const lines = [...branches.split(/\r?\n/), ...subjects.split(/\r?\n/)].map((l) => l.trim()).filter(Boolean);
  const [hasDependabot, hasRenovate] = await Promise.all([
    anyExists(fs, path, ['.github/dependabot.yml', '.github/dependabot.yaml']),
    anyExists(fs, path, ['renovate.json', 'renovate.json5', '.renovaterc', '.renovaterc.json', '.github/renovate.json', '.github/renovate.json5']),
  ]);
  const root = path.replace(/[\\/]+$/, '');
  const profileText = await ports.profileFor?.(path).catch(() => undefined);
  const profile: ProfileCommands = profileText ? parseProfileCommands(profileText) : {};
  const checks = await detectCheckTools(
    {
      has: (rel) => fs.exists(`${root}/${rel}`),
      read: (rel) => fs.readFile(`${root}/${rel}`).catch(() => undefined),
      ...(fs.list ? { list: (rel: string) => fs.list!(rel ? `${root}/${rel}` : root), all: () => repoFiles(fs, root) } : {}),
    },
    profile,
  );
  return { folder: { path, name: base(path), hasDependabot, hasRenovate, ticketKeys: ticketKeysIn(lines), checks }, remotes: parseRemotes(path, remoteText) };
}

async function inspectGh(runner: CommandRunner): Promise<SetupFacts['gh']> {
  try {
    const state = await detectGh(runner);
    if (state.kind === 'not-installed') return { kind: 'not-installed', hosts: [] };
    if (state.kind === 'not-signed-in') return { kind: 'not-signed-in', hosts: [] };
    if (state.kind === 'error') return { kind: 'error', hosts: [], message: state.message };
    // detectGh looks at github.com first; every host the account list shows matters for an Enterprise repository.
    const hosts = new Set(state.hosts ?? [state.host]);
    try {
      const all = await runner.run('gh', ['auth', 'status']);
      for (const h of parseAuthStatus(`${all.stdout}\n${all.stderr}`).hosts) if (h.ok) hosts.add(h.host);
    } catch {
      // the first answer stands
    }
    return { kind: 'signed-in', hosts: [...hosts], account: state.account };
  } catch (err) {
    return { kind: 'error', hosts: [], message: err instanceof Error ? err.message : String(err) };
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

async function inspectJira(ports: InspectPorts, candidates: string[]): Promise<JiraFact> {
  const tokenFactory = ports.jiraFor();
  const first = candidates[0];
  if (!first) return { tokenSaved: tokenFactory !== undefined, status: 'not-checked', projects: [], acceptanceFields: [] };
  if (!tokenFactory) return { url: first, tokenSaved: false, status: 'not-checked', projects: [], acceptanceFields: [] };
  try {
    const ctx = await detectJiraContext(tokenFactory, first);
    if (!ctx.note.ok) return { url: ctx.url, tokenSaved: true, status: 'failed', detail: ctx.note.text, projects: [], acceptanceFields: [], ...(ctx.html ? { html: true } : {}) };
    const jira: JiraReadPort = tokenFactory(ctx.url);
    // No project hint: a project this token cannot see would stop the chain before the fields are read.
    const report = await testJiraConnection(jira, '');
    let projects: string[] = [];
    try {
      projects = (await jira.projects()).map((p) => p.key);
    } catch {
      // the connection test already said what it could
    }
    if (!report.ok) {
      const bad = report.steps.find((s) => !s.ok);
      return { url: ctx.url, tokenSaved: true, status: 'failed', detail: bad?.detail ?? 'Jira did not answer.', projects, acceptanceFields: [], ...(report.html ? { html: true } : {}) };
    }
    return { url: ctx.url, tokenSaved: true, status: 'ok', ...(report.user ? { user: report.user } : {}), projects, acceptanceFields: report.acceptanceFields ?? [] };
  } catch (err) {
    return { url: first, tokenSaved: true, status: 'failed', detail: err instanceof Error ? err.message : String(err), projects: [], acceptanceFields: [] };
  }
}

const norm = (p: string): string => p.replace(/[\\/]+$/, '').toLowerCase();

/**
 *the repositories to inspect. The routed checkouts first, then each
 * open folder that is a repository, and the repositories directly inside an open folder that is not one.
 */
export async function repoFolders(ports: Pick<InspectPorts, 'folders' | 'repos' | 'fs'>): Promise<string[]> {
  const out: string[] = [];
  const add = (p: string): void => {
    if (!out.some((x) => norm(x) === norm(p))) out.push(p);
  };
  for (const p of ports.repos?.() ?? []) if (await ports.fs.exists(p).catch(() => false)) add(p);
  for (const f of ports.folders()) {
    const root = f.replace(/[\\/]+$/, '');
    if (await ports.fs.exists(`${root}/.git`).catch(() => false)) {
      add(f);
      continue;
    }
    let inside = 0;
    for (const n of (await ports.fs.list?.(root).catch(() => [] as string[])) ?? []) {
      if (n.startsWith('.') || isIgnoredDir(n)) continue;
      if (await ports.fs.exists(`${root}/${n}/.git`).catch(() => false)) {
        add(`${root}/${n}`);
        inside++;
      }
    }
    // a folder with no repository inside is looked at as it is (its git answers, or nothing is found)
    if (inside === 0) add(f);
  }
  return out;
}

/** Looks at the machine. Never throws; never writes; asks for no secret. */
export async function inspectMachine(ports: InspectPorts): Promise<SetupFacts> {
  const gh = await inspectGh(ports.runner);
  const folders: FolderFact[] = [];
  const remotes: RemoteFact[] = [];
  for (const path of (await repoFolders(ports)).slice(0, MAX_FOLDERS)) {
    try {
      const r = await inspectFolder(ports, path);
      folders.push(r.folder);
      remotes.push(...r.remotes);
    } catch {
      folders.push({ path, name: base(path), hasDependabot: false, hasRenovate: false, ticketKeys: {} });
    }
  }
  const ignore = ports.setting('prs.ignore');
  const settings = {
    repo: str(ports.setting('repo')),
    githubHost: str(ports.setting('github.host')),
    jiraUrl: str(ports.setting('jira.url')),
    jiraProject: str(ports.setting('jira.projectKey')),
    acceptanceField: str(ports.setting('jira.acceptanceCriteriaField')),
    prsIgnore: Array.isArray(ignore) ? ignore.filter((x): x is string => typeof x === 'string') : [],
    ...(ports.setting('checks.repos') !== undefined ? { checksRepos: ports.setting('checks.repos') } : {}),
  };
  const adopted = ports.adopted() ?? {};
  const envJiraUrl = str(ports.env('JOBS_JIRA_URL'));
  // The address to check: the setting, then the variable, then what the person's own server had.
  const urls = [settings.jiraUrl, envJiraUrl, str(adopted.jiraUrl)].filter((u, i, a) => u && a.findIndex((x) => x.replace(/\/+$/, '') === u.replace(/\/+$/, '')) === i);
  const jira = await inspectJira(ports, urls);
  return { gh, remotes, folders, settings, adopted, ...(envJiraUrl ? { envJiraUrl } : {}), jira };
}
