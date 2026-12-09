// The Projects step of the setup. The person pastes, per project, a Jira board (or ticket) link, the GitHub repository link(s) and a
// Confluence page link; `jobs_setupProject` turns them into one `jobs.projects` entry (projects/projects.ts `projectFromLinks`), saves it
// (merged into an entry of the same project), fills what the links did not say from the instance itself (a board's project, a page's space),
// and says what is still needed: a token for a Jira or Confluence address that has none yet (`jobs_setupSecret` with that host), and `gh` signed
// in to a GitHub host it does not know. `vscode`-free; register.ts wires the ports. A token never passes through here.

import { applyEdit, notRegisteredText, unregisteredText } from '../wizard/settingsModel.js';
import { hostOf, projectAddressChanges, projectFromLinks, projectToSetting, readProjects, upsertProject, type ProjectEntry } from '../projects/projects.js';
import { parseRepoRef } from '../repoRef.js';
import type { SetupToolDef, SetupToolDeps } from './setupTools.js';

export const PROJECTS_SETTING = 'jobs.projects';

/** What the Projects step asks the instances (each best effort: a failure leaves that part to the person). */
export interface ProjectSetupPorts {
  /** The project keys a board shows, on the instance of `jiraUrl` (needs its token). */
  boardProjects(jiraUrl: string, board: number): Promise<string[]>;
  /** The space of a Confluence page (a page address), on its instance (needs its token). */
  spaceOfPage(pageLink: string): Promise<string | undefined>;
  /** The GitHub hosts `gh` is signed in to. */
  ghHosts(): Promise<string[]>;
}

/** The saved `jobs.projects`, for the approval card (a confirmation has no deps): set once by lmtools/configWire.ts. Unset: the card cannot compare. */
let cardProjects: (() => unknown) | undefined;
export function setCardProjects(read: (() => unknown) | undefined): void {
  cardProjects = read;
}
/** One line per address the call would move on an existing project ("replaces <old> with <new>"), read from the saved list. */
export function replacesLines(input: Record<string, unknown>, saved: unknown): string[] {
  const { entry } = entryOf(input);
  return projectAddressChanges(readProjects(saved), entry).map((c) => `The project "${c.project}" is already saved: this replaces its ${c.what} address ${c.old} with ${c.next}.`);
}

const str = (input: Record<string, unknown>, k: string): string => (typeof input[k] === 'string' ? (input[k] as string).trim() : '');
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()) : typeof v === 'string' && v.trim() ? v.split(/[\s,]+/).filter(Boolean) : []);

/** The entry the links (and any key or space the person named) make, before anything is asked of the instances. */
export function entryOf(input: Record<string, unknown>): { entry: ProjectEntry; missing: string[]; pageLink?: string } {
  const parsed = projectFromLinks({ name: str(input, 'name'), jira: str(input, 'jira'), github: strs(input.github), confluence: str(input, 'confluence') });
  const entry = { ...parsed.entry };
  const keys = strs(input.projectKey).map((k) => k.toUpperCase()).filter((k) => /^[A-Z][A-Z0-9_]{1,19}$/.test(k));
  if (keys.length) entry.jiraProjects = [...new Set([...entry.jiraProjects, ...keys])];
  const spaces = strs(input.space);
  if (spaces.length) entry.confluenceSpaces = [...new Set([...entry.confluenceSpaces, ...spaces])];
  if (!str(input, 'name') && keys[0] && !parsed.entry.jiraProjects.length) entry.name = keys[0];
  const missing = parsed.missing.filter((m) => !(keys.length && /project key/.test(m)) && !(spaces.length && /Confluence space/.test(m)));
  return { entry, missing, ...(parsed.confluencePage ? { pageLink: str(input, 'confluence') } : {}) };
}

function describe(e: ProjectEntry): string[] {
  return [
    `Name: ${e.name || '(none)'}`,
    `Jira: ${e.jiraUrl || '(the Jira address)'}${e.jiraProjects.length ? `, project ${e.jiraProjects.join(', ')}` : ', project not known yet'}${e.board ? `, board ${e.board}` : ''}`,
    `Repositories: ${e.repos.join(', ') || '(none)'}`,
    `Confluence: ${e.confluenceUrl || '(the Confluence address)'}${e.confluenceSpaces.length ? `, space ${e.confluenceSpaces.join(', ')}` : ''}`,
  ];
}

async function save(deps: SetupToolDeps, list: ProjectEntry[]): Promise<string | undefined> {
  const def = deps.defs.find((d) => d.key === PROJECTS_SETTING);
  const unknown = def ? unregisteredText(deps.store, PROJECTS_SETTING) : notRegisteredText(PROJECTS_SETTING, deps.store.installedVersion);
  if (unknown || !def) return `Not saved: ${unknown ?? 'the installed J.O.B.S does not know jobs.projects yet'}`;
  const value = list.map(projectToSetting);
  const out = await applyEdit(deps.defs, deps.store, { op: 'set', key: PROJECTS_SETTING, raw: def.editor === 'json' ? JSON.stringify(value) : value });
  return out.ok ? undefined : `Not saved: ${out.error}`;
}

/** The token a host would use: its own, or the shared one when it is the primary address. */
async function tokenFor(deps: SetupToolDeps, kind: 'jira' | 'confluence', host: string): Promise<boolean> {
  const primary = hostOf(String(deps.store.read(kind === 'jira' ? 'jobs.jira.url' : 'jobs.confluence.url').value ?? ''));
  const own = kind === 'jira' ? [`jira-token@${host}`] : [`confluence-token@${host}`, `jira-token@${host}`];
  const shared = host === primary || !primary ? (kind === 'jira' ? ['atlassian-token'] : ['confluence-token', 'atlassian-token']) : [];
  for (const id of [...own, ...shared]) if (await deps.secrets.has(id).catch(() => false)) return true;
  return false;
}

const safe = (read: () => unknown): unknown => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

export const setupProject: SetupToolDef = {
    name: 'jobs_setupProject',
    confirmation: (input) => {
      const { entry, missing } = entryOf(input);
      if (!entry.jiraUrl && entry.repos.length === 0) return { title: 'J.O.B.S setup: refused', message: 'A project needs at least its Jira board link or its GitHub repository link. Nothing will be saved.' };
      const replaces = cardProjects ? replacesLines(input, safe(cardProjects)) : [];
      return { title: 'J.O.B.S setup: save a project', message: ['J.O.B.S will save this project in jobs.projects (merged into the entry of the same project, if there is one):', ...describe(entry).map((l) => `- ${l}`), ...(replaces.length ? ['', ...replaces] : []), ...(missing.length ? ['', `Not in the links: ${missing.join('; ')}. J.O.B.S asks the instance once it has its token.`] : [])].join('\n') };
    },
    async run(input, deps) {
      const { entry, missing, pageLink } = entryOf(input);
      if (!entry.jiraUrl && entry.repos.length === 0) return 'Refused: a project needs at least its Jira board link or its GitHub repository link. Nothing was saved.';
      const replaces = replacesLines(input, deps.store.read(PROJECTS_SETTING).value);
      let list = upsertProject(readProjects(deps.store.read(PROJECTS_SETTING).value), entry);
      const notSaved = await save(deps, list);
      if (notSaved) return notSaved;
      const lines = [`Saved the project "${entry.name}" in jobs.projects:`, ...describe(entry).map((l) => `- ${l}`), ...replaces];
      const p = deps.projects;
      // What the links did not say, asked of the instance now that the entry routes there (best effort: a missing token is said below).
      let filled = { ...entry };
      if (!filled.jiraProjects.length && filled.board && p) {
        const keys = await p.boardProjects(filled.jiraUrl, filled.board).catch(() => [] as string[]);
        if (keys.length) filled = { ...filled, jiraProjects: keys, name: input.name ? filled.name : filled.name || keys[0]! };
      }
      if (!filled.confluenceSpaces.length && pageLink && p) {
        const space = await p.spaceOfPage(pageLink).catch(() => undefined);
        if (space) filled = { ...filled, confluenceSpaces: [space] };
      }
      if (filled !== entry && (filled.jiraProjects.length !== entry.jiraProjects.length || filled.confluenceSpaces.length !== entry.confluenceSpaces.length)) {
        list = upsertProject(readProjects(deps.store.read(PROJECTS_SETTING).value), filled);
        const again = await save(deps, list);
        if (!again) lines.push(`Read from the instance: ${filled.jiraProjects.length !== entry.jiraProjects.length ? `project ${filled.jiraProjects.join(', ')} (from board ${filled.board})` : ''}${filled.confluenceSpaces.length !== entry.confluenceSpaces.length ? ` space ${filled.confluenceSpaces.join(', ')} (from the page)` : ''}.`.replace(': ,', ':'));
      }
      const still = missing.filter((m) => !(filled.jiraProjects.length && /project key/.test(m)) && !(filled.confluenceSpaces.length && /Confluence space/.test(m)));
      const todo: string[] = [];
      const jiraHost = hostOf(filled.jiraUrl);
      if (jiraHost && !(await tokenFor(deps, 'jira', jiraHost))) todo.push(`No Jira token for ${jiraHost} yet: call jobsSetupSecret with which "jira" and host "${jiraHost}" (VS Code's password box asks the person), then call jobsSetupProject again with the same links to fill what is missing.`);
      const wikiHost = hostOf(filled.confluenceUrl);
      if (wikiHost && !(await tokenFor(deps, 'confluence', wikiHost))) todo.push(`No Confluence token for ${wikiHost} yet: call jobsSetupSecret with which "confluence" and host "${wikiHost}".`);
      const known = p ? await p.ghHosts().catch(() => [] as string[]) : [];
      for (const host of [...new Set(filled.repos.map((r) => parseRepoRef(r)?.host).filter((h): h is string => !!h))]) {
        if (p && !known.includes(host)) todo.push(`gh is not signed in to ${host}: the person runs \`gh auth login --hostname ${host}\` in a terminal.`);
      }
      if (still.length) todo.push(`Still not known: ${still.join('; ')}. Ask the person, then call jobsSetupProject again with projectKey or space.`);
      deps.trace(`[jobs-setup] project ${entry.name}: saved; ${todo.length} thing(s) left`);
      return [...lines, '', todo.length ? 'Still to do:' : 'Nothing else is needed for this project.', ...todo.map((t) => `- ${t}`)].join('\n');
    },
};
