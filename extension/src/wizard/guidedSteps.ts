// The guided setup's step list. `vscode`-free. The guided wizard shows the four steps (Scan, Copilot probe, Hand over, Verify); once the
// scan has run, the steps the Setup agent runs through are listed inside Hand over as its sub-steps (`GUIDED_ORDER` is the full order, `GUIDED_MAIN`
// the four). Each sub-step's state comes from real state, never from the agent's word, and its check runs by itself when its settings change:
//   done      its settings are saved and its check passed (the same proofs Verify runs), and nothing changed since that check
//   skipped   the person said no: a setting that turns it off (jobs.itsm.enabled, jobs.budget.portal.enabled, jobs.aws.enabled), or a skip
//             recorded through jobsSetupApply (key "skip"), or the step is not available in this window
//   needs     its check failed, or a secret / sign-in it needs is missing
//   pending   anything else (not set up yet, or saved and not checked since)
// Chat permissions is done once `chat.permissions.default` holds a user value (chatPermissionsStep.ts).
// Nested sub-agents is REQUIRED (it cannot be skipped): done once `chat.subagents.allowInvocationsFromSubagents` is on (nestedSubagentsStep.ts).
// Setup is concluded only when every agent step is done or skipped (`stepsLeft` is empty).

import type { StepId } from './types.js';
import { hostOf, readProjects, type ProjectEntry } from '../projects/projects.js';
import { CHAT_PERMISSIONS_SETTING, chatPermissionsLabel } from './chatPermissionsStep.js';
import { NESTED_SUBAGENTS_LABEL, NESTED_SUBAGENTS_SETTING } from './nestedSubagentsStep.js';

export type AgentStepId = 'globalInstructions' | 'github' | 'jira' | 'confluence' | 'projects' | 'itsm' | 'budget' | 'aws' | 'po' | 'mode' | 'memory' | 'chatPermissions' | 'subagents';
/** The guided rows that are not classic steps (no STEP_IDS index): PO mode and Chat permissions and Nested sub-agents. */
export type GuidedOnlyId = 'po' | 'projects' | 'chatPermissions' | 'subagents';
export type GuidedId = StepId | GuidedOnlyId;
export const isGuidedOnly = (id: string): id is GuidedOnlyId => id === 'po' || id === 'projects' || id === 'chatPermissions' || id === 'subagents';

/** The steps the Setup agent runs through, in the order it goes through them. Nested sub-agents is the last one before Verify. */
export const AGENT_STEPS: readonly AgentStepId[] = ['globalInstructions', 'github', 'jira', 'confluence', 'projects', 'itsm', 'budget', 'aws', 'po', 'mode', 'memory', 'chatPermissions', 'subagents'];
/** Every row of the guided wizard, in order. */
export const GUIDED_ORDER: readonly GuidedId[] = ['scan', 'copilot', 'setup', ...AGENT_STEPS, 'verify'];
/** The four steps of the guided wizard (the bar, "Step n of 4", Continue and Back); the agent steps are Hand over's sub-steps. */
export const GUIDED_MAIN: readonly StepId[] = ['scan', 'copilot', 'setup', 'verify'];
export const OPTIONAL_STEPS: ReadonlySet<AgentStepId> = new Set<AgentStepId>(['projects', 'itsm', 'budget', 'aws', 'po']);
/** The steps that can never be skipped (a skip is refused): J.O.B.S does not work without them. */
export const REQUIRED_STEPS: ReadonlySet<AgentStepId> = new Set<AgentStepId>(['subagents']);
/** The steps whose Done needs a passing check. Mode, Memory and Chat permissions are done once their choice is saved. */
export const CHECKED_STEPS: ReadonlySet<AgentStepId> = new Set<AgentStepId>(['globalInstructions', 'github', 'jira', 'confluence', 'itsm', 'budget', 'aws', 'po']);

export const AGENT_STEP_TITLES: Record<AgentStepId, string> = {
  globalInstructions: 'Global instructions',
  github: 'GitHub',
  jira: 'Jira',
  confluence: 'Confluence',
  projects: 'Projects',
  itsm: 'ServiceNow (ITSM)',
  budget: 'Budget portal',
  aws: 'AWS',
  po: 'PO mode',
  mode: 'Mode',
  memory: 'Memory & privacy',
  chatPermissions: 'Chat permissions',
  subagents: NESTED_SUBAGENTS_LABEL,
};

export const isAgentStep = (id: string): id is AgentStepId => (AGENT_STEPS as readonly string[]).includes(id);

/** A step name as the agent or a person may write it ("Global instructions", "ITSM", "servicenow", "PO") to its id. */
export function agentStepOf(name: unknown): AgentStepId | undefined {
  if (typeof name !== 'string') return undefined;
  const t = name.trim().toLowerCase().replace(/[^a-z]/g, '');
  const alias: Record<string, AgentStepId> = { project: 'projects', beta: 'projects', mapping: 'projects', instructions: 'globalInstructions', globalinstructions: 'globalInstructions', servicenow: 'itsm', servicenowitsm: 'itsm', budgetportal: 'budget', pomode: 'po', productowner: 'po', opening: 'mode', openingmode: 'mode', memoryprivacy: 'memory', memoryandprivacy: 'memory', permissions: 'chatPermissions', chatpermission: 'chatPermissions', allowall: 'chatPermissions', nestedsubagents: 'subagents', subagent: 'subagents', nested: 'subagents', allowinvocationsfromsubagents: 'subagents' };
  return alias[t] ?? AGENT_STEPS.find((id) => id.toLowerCase() === t);
}

export type AgentState = 'pending' | 'done' | 'skipped' | 'needs';
export interface AgentStep {
  id: AgentStepId;
  state: AgentState;
  /** One plain sentence: why it is in that state. */
  reason: string;
  optional: boolean;
  /** Saved and ready for its check, which has not run on these settings yet: J.O.B.S runs it by itself (wizardController.ts autoCheck). */
  awaitsCheck?: true;
}

/** The last check of a step, with the fingerprint of its settings when it ran: a change since makes the check stale. */
export interface StepCheck {
  ok: boolean;
  detail: string;
  fp: string;
}

export interface GuidedFacts {
  read(key: string): { value: unknown; userSet: boolean };
  tokens: { jira: boolean; confluence: boolean };
  /** The Jira and Confluence hosts of `jobs.projects` with no token yet (`missingProjectTokens`). */
  projectTokensMissing?: readonly string[];
  /** Absent: this window has no ServiceNow step. */
  itsm?: { signedIn: boolean };
  /** False: this window has no Budget portal / AWS step. */
  budget: boolean;
  aws: boolean;
  skips: ReadonlySet<AgentStepId>;
  checks: Partial<Record<AgentStepId, StepCheck>>;
  /** The mode and the memory choices are saved (their files exist, or were written in this session). Chat permissions is read from `read`. */
  saved: { mode: boolean; memory: boolean };
  /** Why a setting cannot be saved because the installed J.O.B.S does not know it yet (settingsModel.ts notRegisteredText); undefined: it can. */
  notRegistered?: (key: string) => string | undefined;
}

const STEP_KEYS: Record<AgentStepId, readonly string[]> = {
  globalInstructions: [],
  github: ['jobs.repo', 'jobs.github.host'],
  jira: ['jobs.jira.url', 'jobs.jira.projectKey', 'jobs.jira.user'],
  confluence: ['jobs.confluence.url', 'jobs.confluence.spaces', 'jobs.jira.url'],
  projects: ['jobs.projects'],
  itsm: ['jobs.itsm.enabled', 'jobs.servicenow.url', 'jobs.itsm.filter', 'jobs.itsm.filterName'],
  budget: ['jobs.budget.portal.enabled', 'jobs.budget.portal.url', 'jobs.budget.portal.budgetPath', 'jobs.budget.portal.tokenUrl', 'jobs.budget.portal.clientId', 'jobs.budget.portal.loginPath'],
  aws: ['jobs.aws.enabled', 'jobs.aws.profiles', 'jobs.aws.defaultProfile', 'jobs.aws.profile', 'jobs.aws.region'],
  po: ['jobs.po.projects', 'jobs.jira.url'],
  mode: [],
  memory: [],
  chatPermissions: [CHAT_PERMISSIONS_SETTING],
  subagents: [NESTED_SUBAGENTS_SETTING],
};

/** The steps a setting belongs to (a changed `jobs.jira.url` is Jira's, Confluence's and PO mode's): their check runs again by itself. */
export function stepsOfSetting(key: string): AgentStepId[] {
  return AGENT_STEPS.filter((id) => STEP_KEYS[id].includes(key));
}

/** Every setting a step's state is read from (what the wizard panel watches). */
export const STEP_SETTINGS: readonly string[] = [...new Set(AGENT_STEPS.flatMap((id) => STEP_KEYS[id]))];

/** What a step's check depends on: its settings and the secrets it uses. */
export function stepFingerprint(id: AgentStepId, f: GuidedFacts): string {
  const extra = id === 'jira' || id === 'po' ? [f.tokens.jira] : id === 'confluence' ? [f.tokens.confluence, f.tokens.jira] : id === 'itsm' ? [f.itsm?.signedIn ?? false] : id === 'projects' ? [...(f.projectTokensMissing ?? [])] : [];
  return JSON.stringify([...STEP_KEYS[id].map((k) => f.read(k).value ?? null), ...extra]);
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []);

export function agentStepState(id: AgentStepId, f: GuidedFacts): AgentStep {
  const out = (state: AgentState, reason: string): AgentStep => ({ id, state, reason, optional: OPTIONAL_STEPS.has(id) });
  if (f.skips.has(id) && !REQUIRED_STEPS.has(id)) return out('skipped', id === 'memory' ? 'You keep the default choices.' : 'You chose to skip it. You can set it up later in Settings.');
  const checked = (saved: string): AgentStep => {
    const c = f.checks[id];
    const lead = saved ? `${saved} ` : '';
    if (!c || c.fp !== stepFingerprint(id, f)) return { ...out('pending', `${lead}Not checked yet.`), awaitsCheck: true };
    return c.ok ? out('done', `${lead}Check passed: ${c.detail}`) : out('needs', `Check failed: ${c.detail}`);
  };
  const setting = (k: string): unknown => f.read(k).value;
  // A step whose settings the installed J.O.B.S does not know yet cannot be saved (VS Code refuses the write): say the cause.
  const blocked = (id !== 'aws' || f.aws) && f.notRegistered ? STEP_KEYS[id].map((k) => f.notRegistered!(k)).find((m) => m !== undefined) : undefined;
  if (blocked) return out('needs', blocked);
  switch (id) {
    case 'globalInstructions':
    case 'github':
      return checked('');
    case 'jira':
      if (!text(setting('jobs.jira.url'))) return out('pending', 'No Jira address saved yet.');
      if (!f.tokens.jira) return out('needs', "The Jira token is not stored yet: you enter it in VS Code's password box.");
      return checked('Address and token saved.');
    case 'confluence':
      if (!text(setting('jobs.confluence.url'))) return out('pending', 'No Confluence address saved yet.');
      if (!f.tokens.confluence && !f.tokens.jira) return out('needs', "No token is stored: Confluence uses the Jira token (or its own), entered in VS Code's password box.");
      return checked('Address saved.');
    case 'projects': {
      const projects = readProjects(setting('jobs.projects'));
      if (projects.length === 0) return out('pending', 'Not asked yet: the Jira board, GitHub repository and Confluence page links of each project you work on (one on another Jira, like Beta, too). Only the addresses above? Skip it.');
      const missing = f.projectTokensMissing ?? [];
      if (missing.length) return out('needs', `No token yet for ${missing.join(', ')}: entered in VS Code's password box (jobsSetupSecret with that host).`);
      const noKey = projects.filter((p) => p.jiraUrl && p.jiraProjects.length === 0).map((p) => p.name);
      if (noKey.length) return out('needs', `The Jira project of ${noKey.join(', ')} is not known yet: give its key.`);
      return out('done', `${projects.length} project${projects.length === 1 ? '' : 's'}: ${projects.map((p) => `${p.name}${p.jiraProjects.length ? ` (${p.jiraProjects.join(', ')})` : ''}`).join(', ')}.`);
    }
    case 'itsm':
      if (!f.itsm) return out('skipped', 'ServiceNow is not available in this window.');
      if (setting('jobs.itsm.enabled') === false) return out('skipped', "You don't use ITSM.");
      if (!text(setting('jobs.servicenow.url'))) return out('pending', 'No ServiceNow address saved yet.');
      if (!f.itsm.signedIn) return out('needs', "Not signed in yet: run J.O.B.S: Sign in to ServiceNow (it opens ServiceNow in VS Code's browser; you sign in there).");
      return checked('Address saved, signed in.');
    case 'budget':
      if (!f.budget) return out('skipped', 'The budget portal is not available in this window.');
      if (setting('jobs.budget.portal.enabled') === false) return out('skipped', 'You have no developer portal budget.');
      if (!text(setting('jobs.budget.portal.url'))) return out('pending', 'Not asked yet, or no portal address saved.');
      return checked('Portal address saved.');
    case 'aws': {
      if (!f.aws) return out('skipped', 'AWS is not available in this window.');
      const on = f.read('jobs.aws.enabled');
      if (on.userSet && on.value === false) return out('skipped', "You don't use AWS here.");
      if (on.value !== true) return out('pending', 'Not asked yet.');
      return checked('AWS is on.');
    }
    case 'po': {
      const projects = list(setting('jobs.po.projects'));
      if (projects.length === 0) return out('pending', 'No PO projects chosen yet.');
      return checked(`Follows ${projects.join(', ')}.`);
    }
    case 'mode':
      return f.saved.mode ? out('done', 'The mode J.O.B.S opens in is saved.') : out('pending', 'Not chosen yet.');
    case 'memory':
      return f.saved.memory ? out('done', 'Your memory and privacy choices are saved.') : out('pending', 'Not chosen yet: choose them here (Details), or keep the defaults (the agent saves either with key "memory").');
    case 'chatPermissions': {
      const r = f.read(CHAT_PERMISSIONS_SETTING);
      return r.userSet ? out('done', `${chatPermissionsLabel(r.value)} is saved in your user settings for new chats.`) : out('pending', 'Not chosen yet: Allow all (proposed) or Interactive.');
    }
    case 'subagents': {
      const r = f.read(NESTED_SUBAGENTS_SETTING);
      if (r.value === true) return out('done', 'On: J.O.B.S sub-agents can hand work on to other sub-agents.');
      return r.userSet ? out('needs', 'Required, but it is off where J.O.B.S runs (your settings, or a workspace setting, turn it off).') : out('pending', "Required, and off now (VS Code's default): J.O.B.S turns it on in your user settings.");
    }
  }
}

/** The Jira and Confluence hosts of the projects that have no token yet: an instance's own, or the shared one for the primary address. */
export async function missingProjectTokens(projects: readonly ProjectEntry[], has: (id: string) => Promise<boolean>, primary: { jira: string; confluence: string }): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const [kind, url] of projects.flatMap((p) => [['jira', p.jiraUrl] as const, ['confluence', p.confluenceUrl] as const])) {
    const host = hostOf(url);
    if (!host || seen.has(`${kind}@${host}`)) continue;
    seen.add(`${kind}@${host}`);
    const own = kind === 'jira' ? [`jira-token@${host}`] : [`confluence-token@${host}`, `jira-token@${host}`];
    const isPrimary = host === hostOf(primary[kind]) || (kind === 'confluence' && host === hostOf(primary.jira));
    const shared = isPrimary ? (kind === 'jira' ? ['atlassian-token'] : ['confluence-token', 'atlassian-confluence-token', 'atlassian-token']) : [];
    let ok = false;
    for (const id of [...own, ...shared]) if (await has(id)) { ok = true; break; }
    if (!ok) out.push(host);
  }
  return out;
}

export function agentSteps(f: GuidedFacts): AgentStep[] {
  return AGENT_STEPS.map((id) => agentStepState(id, f));
}

/** The steps that keep setup from being concluded: pending or needing the person. */
export function stepsLeft(steps: readonly AgentStep[]): AgentStep[] {
  return steps.filter((s) => s.state === 'pending' || s.state === 'needs');
}

/** Hand over's progress line, "10 of 12 done or skipped". */
export function progressCount(steps: readonly AgentStep[]): string {
  return `${steps.length - stepsLeft(steps).length} of ${steps.length} done or skipped`;
}

const STATE_WORD: Record<AgentState, string> = { pending: 'pending', done: 'done', skipped: 'skipped', needs: 'needs you' };

/** The step list as the Setup agent reads it, in order. */
export function progressText(steps: readonly AgentStep[]): string {
  const left = stepsLeft(steps);
  return [
    'Setup steps, in order (go through them one at a time):',
    ...steps.map((s, i) => `${i + 1}. ${AGENT_STEP_TITLES[s.id]} (step "${s.id}")${s.optional ? ', optional' : REQUIRED_STEPS.has(s.id) ? ', required (never skipped)' : ''}: ${STATE_WORD[s.state]}. ${s.reason}`),
    left.length === 0 ? 'Every step is done or skipped: run jobsSetupVerify (no step) to conclude the setup.' : `Not concluded yet. Still to do: ${left.map((s) => AGENT_STEP_TITLES[s.id]).join(', ')}.`,
  ].join('\n');
}
