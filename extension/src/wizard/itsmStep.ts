// The wizard's ITSM step (mandatory like Jira, Confluence and GitHub; skipped only by "I don't use ITSM"). `vscode`-free.
//
// It collects: the instance address, the sign-in (J.O.B.S opens the instance in VS Code's browser, the person signs in there themselves;
// nothing is typed for them and no username or PIN is kept), a test read (the count of
// records in scope), and the mapping assignment group > Jira project > repos: deduced from the groups the person belongs to where possible,
// asked once where not, and saved (`jobs.itsm.mapping`). The settings it saves are listed in ITSM_SETTINGS (they are in the setup catalog too:
// lmtools/setupTools.ts SETUP_KEYS, and the Setup agent's guideline).

import { validateProjectKey } from './wizardModel.js';
import { repoProblem } from '../repoRef.js';

/** The settings the step writes, and the Setup agent may write (lmtools/setupTools.ts reads this list). */
export const ITSM_SETTINGS = [
  'jobs.servicenow.url',
  'jobs.itsm.enabled',
  'jobs.itsm.filter',
  'jobs.itsm.filterName',
  'jobs.itsm.mapping',
  'jobs.itsm.defectIssueType',
  // Optional plain text the Planner follows for ServiceNow tickets (itsm/routingRules.ts).
  'jobs.itsm.routingRules',
] as const;

export const ITSM_ENABLED_SETTING = 'jobs.itsm.enabled';
export const ITSM_MAPPING_SETTING = 'jobs.itsm.mapping';
export const ITSM_ROUTING_RULES_SETTING = 'jobs.itsm.routingRules';
export const SNOW_URL_SETTING = 'jobs.servicenow.url';

export interface ItsmTestRead {
  ok: boolean;
  /** One sentence for the page: the count of records, or why not. */
  text: string;
  count?: number;
  /** The assignment groups the person belongs to (names). */
  groups?: string[];
}

/** What the step needs of the host (wizardPanel.ts wires it to the ServiceNow client; a test passes a fake). */
export interface ItsmWizardPort {
  /** A ServiceNow session is kept (signed in). */
  signedIn(): Promise<boolean>;
  /** Opens the instance in VS Code's browser; the person signs in there and J.O.B.S keeps the session once they are in. */
  signIn(): Promise<{ ok: boolean; text: string }>;
  /** Signs out: forgets the session. */
  forget(): Promise<void>;
  /** One read as the ITSM section does it: the count of records in scope and the person's groups. */
  testRead(): Promise<ItsmTestRead>;
}

export interface MappingEntry {
  group: string;
  project: string;
  repos: string[];
  /** True when it was worked out from what is configured, false when the person said it. */
  deduced: boolean;
}

const words = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4);

/**
 * The mapping worked out from what is already known: the person's groups, the Jira projects and the repos configured.
 * - A project: the only one configured; else the one whose key equals a word of the group name.
 * - Repos: those whose name (after the owner) contains a word of the group name; else, with a single repo configured, that one.
 * A group nothing matches is left with an empty project and no repos: the step asks for it once.
 */
export function deduceMapping(groups: readonly string[], projects: readonly string[], repos: readonly string[], saved: Record<string, { project?: string; repos?: string[] }> = {}): MappingEntry[] {
  return groups.map((group) => {
    const s = saved[group];
    if (s && (s.project || (s.repos?.length ?? 0) > 0)) return { group, project: s.project ?? '', repos: s.repos ?? [], deduced: false };
    const gw = words(group);
    const project = projects.length === 1 ? projects[0]! : (projects.find((p) => gw.includes(p.toLowerCase())) ?? '');
    const byName = repos.filter((r) => gw.some((w) => (r.split('/').pop() ?? r).toLowerCase().includes(w)));
    const mapped = byName.length > 0 ? byName : repos.length === 1 ? [repos[0]!] : [];
    return { group, project, repos: mapped, deduced: project !== '' || mapped.length > 0 };
  });
}

/** One line per group: `Group = PROJECT = owner/repo, owner/repo`. */
export function formatMapping(rows: readonly MappingEntry[]): string {
  return rows.map((r) => `${r.group} = ${r.project} = ${r.repos.join(', ')}`).join('\n');
}

export type ParsedMapping = { ok: true; rows: MappingEntry[] } | { ok: false; error: string };

/** The lines back into entries, each checked: a project key like ABC (or empty) and repos like owner/name. Empty lines are skipped. */
export function parseMapping(text: string): ParsedMapping {
  const rows: MappingEntry[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const parts = line.split('=').map((p) => p.trim());
    if (parts.length < 2 || !parts[0]) return { ok: false, error: `Line ${i + 1}: write it as  Group = PROJECT = owner/repo, owner/repo` };
    const [group, project = '', repoText = ''] = parts as [string, string?, string?];
    const keyProblem = validateProjectKey(project);
    if (keyProblem) return { ok: false, error: `Line ${i + 1}: ${keyProblem}` };
    const repos = repoText.split(',').map((r) => r.trim()).filter(Boolean);
    const bad = repos.map((r) => ({ r, p: repoProblem(r) })).find((x) => x.p);
    if (bad) return { ok: false, error: `Line ${i + 1}: ${bad.p}` };
    if (!project && repos.length === 0) return { ok: false, error: `Line ${i + 1}: give a Jira project, a repository, or both for "${group}".` };
    if (rows.some((r) => r.group.toLowerCase() === group.toLowerCase())) return { ok: false, error: `Line ${i + 1}: "${group}" is already mapped above.` };
    rows.push({ group, project, repos, deduced: false });
  }
  return { ok: true, rows };
}

/** The `jobs.itsm.mapping` value: group name to { project, repos }. */
export function mappingSetting(rows: readonly MappingEntry[]): Record<string, { project: string; repos: string[] }> {
  return Object.fromEntries(rows.map((r) => [r.group, { project: r.project, repos: r.repos }]));
}

/** The saved setting back as entries (not deduced: the person said or confirmed them). */
export function mappingFromSetting(value: unknown): Record<string, { project?: string; repos?: string[] }> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, { project?: string; repos?: string[] }> = {};
  for (const [group, v] of Object.entries(value as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue;
    const o = v as { project?: unknown; repos?: unknown };
    out[group] = { ...(typeof o.project === 'string' ? { project: o.project } : {}), ...(Array.isArray(o.repos) ? { repos: o.repos.filter((r): r is string => typeof r === 'string') } : {}) };
  }
  return out;
}
