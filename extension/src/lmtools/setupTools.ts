// The tools of the J.O.B.S Configuration agent (agents/jobs-configuration.agent.md). `vscode`-free; register.ts wires the ports.
//
// The agent configures J.O.B.S through these four tools, each a thin call to a path the wizard and the Settings page already use:
//   jobsSetupRead    what is set now, and which settings the agent may write (no confirmation: read-only)
//   jobsSetupApply   ONE setting, through the Settings page's own validation (`applyEdit`); the confirmation names the setting and the value
//   jobsSetupSecret  opens VS Code's own password box for a token; the answer is only "stored" or "not stored"
//   jobsSetupVerify  the wizard's proof run, one verdict per item
// The agent may write ANY `jobs.*` setting of the installed J.O.B.S (configRules.ts `writeVerdict`, enforced here in code): never a secret,
// never a value that loosens a floor item, and an autonomy switch only on the person's explicit ask. SETUP_KEYS below is now only the first-run
// guideline's list (what `jobsSetupRead` shows). The other tools of the configurator are in configTools.ts (the catalogue, agent assignment, re-probe).
// A value that looks like a secret is refused and never echoed. A secret never appears in a tool input, a result, a confirmation or a log line.

import { splitPageLink } from '../budget/portalDiscovery.js';
import { applyEdit, notRegisteredText, parseInput, unregisteredText, type SettingDef, type SettingsStore } from '../wizard/settingsModel.js';
import { writeVerdict, placeOf } from './configRules.js';
import { CONFIG_TOOLS } from './configTools.js';
import { setupProject, type ProjectSetupPorts } from './projectTools.js';
import { confluenceHostSecretKey } from '../confluence/credentials.js';
import { jiraHostSecretKey } from '../jira/credentials.js';
import { NOTICE_TOOLS } from './noticeTools.js';
import { sectionTitle, type ConfigPorts } from './configCatalog.js';
import { describeMemorySettings, memorySettingsFrom, type MemorySettings } from '../wizard/memoryStep.js';
import { AWS_PROFILES_SETTING, describeAwsProfiles } from '../aws/profiles.js';
import type { VerifyItem } from '../wizard/setupHub.js';
import { AGENT_STEP_TITLES, AGENT_STEPS, REQUIRED_STEPS, agentStepOf } from '../wizard/guidedSteps.js';
import { NESTED_SUBAGENTS_SETTING, NESTED_SUBAGENTS_WHY, nestedSubagentsCard, nestedSubagentsValueOk } from '../wizard/nestedSubagentsStep.js';
import { CHAT_PERMISSIONS_DEFAULT, CHAT_PERMISSIONS_SETTING, chatPermissionsCard, chatPermissionsChoiceOf, chatPermissionsLabel, type ChatPermissionsChoice } from '../wizard/chatPermissionsStep.js';

/** The first-run guideline's settings (what `jobsSetupRead` lists). NOT the write limit any more: `writeVerdict` is. */
export const SETUP_KEYS: readonly string[] = [
  'jobs.repo',
  'jobs.github.host',
  // The projects, each with its Jira, repositories and Confluence (another instance, like Beta, included). Written by jobsSetupProject.
  'jobs.projects',
  'jobs.jira.url',
  'jobs.jira.projectKey',
  'jobs.jira.user',
  'jobs.jira.acceptanceCriteriaField',
  // Confluence is its own step (J.O.B.S's own client; no connector). Writes (jobs.confluence.allowWrite) stay the person's choice in the wizard or Settings.
  'jobs.confluence.url',
  'jobs.confluence.spaces',
  'jobs.servicenow.url',
  'jobs.servicenow.clientId',
  'jobs.servicenow.tokenUrl',
  'jobs.servicenow.scope',
  // The ITSM step (wizard/itsmStep.ts ITSM_SETTINGS lists the same keys; a test keeps the two in step).
  'jobs.itsm.enabled',
  'jobs.itsm.filter',
  'jobs.itsm.filterName',
  'jobs.itsm.mapping',
  'jobs.itsm.defectIssueType',
  'jobs.itsm.routingRules',
  // The Budget portal step (wizard/budgetStep.ts BUDGET_SETTINGS lists the same keys; a test keeps the two in step).
  'jobs.budget.portal.enabled',
  'jobs.budget.portal.url',
  'jobs.budget.portal.budgetPath',
  'jobs.budget.portal.tokenUrl',
  'jobs.budget.portal.clientId',
  'jobs.budget.portal.loginPath',
  // The AWS step (wizard/awsStep.ts AWS_SETTINGS lists the same keys; a test keeps the two in step). `jobs.aws.cliPath` is not here: which
  // program J.O.B.S runs stays the person's choice in Settings.
  // Several profiles, each an environment (jobs.aws.profiles: name to { profile, region, prod }) and the default one; the single
  // jobs.aws.profile / jobs.aws.region stay as the one-environment fallback.
  'jobs.aws.enabled',
  'jobs.aws.profiles',
  'jobs.aws.defaultProfile',
  'jobs.aws.profile',
  'jobs.aws.region',
  // PO mode (the projects it follows and how it marks refinement). Its autonomy switches are not here: autonomy stays the person's.
  'jobs.po.projects',
  'jobs.po.lifecycle.mode',
  'jobs.po.lifecycle.labels.refineByDevs',
  'jobs.po.lifecycle.labels.poCheck',
  'jobs.po.lifecycle.labels.backlogReady',
  'jobs.po.staleDays',
  // The PO boards (which ones, their stage names, what they leave out, the ITSM groups raised on them)
  'jobs.po.boards',
  'jobs.po.stageMap',
  'jobs.po.hiddenTypes',
  'jobs.po.hiddenLabels',
  'jobs.po.itsm',
  'jobs.prs.ignore',
  'jobs.checks.repos',
  'jobs.models.summarize',
  'jobs.models.light',
  'jobs.models.development',
  'jobs.models.plan',
  // VS Code's own setting for nested sub-agents, REQUIRED by J.O.B.S (the Nested sub-agents step). Only `true` is accepted, and it is written
  // through the wizard at user scope (wizard/nestedSubagentsStep.ts), never through the J.O.B.S settings path.
  NESTED_SUBAGENTS_SETTING,
];

export const SETUP_SECRETS = {
  jira: { id: 'atlassian-token', label: 'Jira access token', description: 'Jira personal access token (also used for Confluence unless you enter a separate one)' },
  // Stored as `jobs.secret.confluence-token`, where J.O.B.S's Confluence client reads it (without one it uses the Jira token).
  confluence: { id: 'confluence-token', label: 'Confluence access token', description: 'Confluence personal access token' },
  servicenow: { id: 'servicenow-client-secret', label: 'ServiceNow OAuth client secret', description: 'ServiceNow OAuth client secret (of the client in jobs.servicenow.clientId)' },
} as const;

type SetupSecretName = keyof typeof SETUP_SECRETS;
const setupSecretName = (v: unknown): SetupSecretName | undefined => (typeof v === 'string' && Object.hasOwn(SETUP_SECRETS, v) ? (v as SetupSecretName) : undefined);

export interface SetupToolDeps {
  defs: readonly SettingDef[];
  store: SettingsStore;
  secrets: { has(id: string): Promise<boolean>; capture(id: string, description: string): Promise<boolean> };
  /** The whole Verify run, or one step's check. A string is the wizard's message (a refusal, or what is still to do); undefined: not open. */
  verify(step?: string): Promise<VerifyItem[] | string | undefined>;
  /** Writes the global instructions file; undefined when the wizard is not open. */
  instructions(): Promise<string | undefined>;
  /** The scan's guideline section: what was found, as plain lines. */
  guideline(): Promise<string>;
  /** Saves the mode J.O.B.S opens in (the wizard's Mode step); undefined when the wizard is not open. */
  setMode?(mode: 'dev' | 'po'): Promise<string | undefined>;
  /** Records that the person declined a setup step; undefined when the wizard is not open. */
  skip?(step: string): Promise<string | undefined>;
  /** The guided step list with each step's state; undefined when the wizard is not open. */
  progress?(): Promise<string | undefined>;
  /** Saves the Chat permissions choice (`chat.permissions.default`, user scope) through the wizard; undefined when it is not open. */
  setChatPermissions?(choice: ChatPermissionsChoice): Promise<string | undefined>;
  /** Turns nested sub-agents on (`chat.subagents.allowInvocationsFromSubagents`, user scope) through the wizard; undefined when it is not open. */
  setNestedSubagents?(): Promise<string | undefined>;
  /** Saves the Memory & privacy choices (the Memory step's own file) and marks the step done; undefined when the wizard is not open. */
  setMemory?(settings: MemorySettings): Promise<string | undefined>;
  /** The Memory & privacy choices now, and whether they were saved; undefined when the wizard is not open. */
  memory?(): Promise<{ settings: MemorySettings; saved: boolean } | undefined>;
  /** "Find my budget" with the budget page's link (the Budget portal step's own path); undefined when the wizard is not open. */
  findBudget?(link: string): Promise<string | undefined>;
  /** The configurator's ports (the Agents screen, the models, the docs); absent: the catalogue and agent tools say they are not available. */
  config?: ConfigPorts;
  /** What the Projects step asks the instances (a board's project, a page's space, gh's hosts). */
  projects?: ProjectSetupPorts;
  trace(line: string): void;
}

export interface SetupToolDef {
  name: string;
  confirmation?: (input: Record<string, unknown>) => { title: string; message: string };
  run(input: Record<string, unknown>, deps: SetupToolDeps): Promise<string>;
}

const SECRET_LOOKING = /(?:ghp_|gho_|github_pat_|ATATT|glpat-|xox[bap]-|sk-[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{20,}\.|-----BEGIN [A-Z ]*KEY-----|[A-Za-z0-9+/=_-]{40,})/;

const looksSecret = (text: string): boolean => SECRET_LOOKING.test(text);

/** The value as the Settings page's editor wants it: text, one entry per line, or JSON. */
function rawOf(value: unknown, def: SettingDef): unknown {
  if (def.editor === 'lines') return Array.isArray(value) ? value.map(String).join('\n') : value;
  if (def.editor === 'json') return typeof value === 'string' ? value : JSON.stringify(value);
  return value;
}

const show = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));
const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
/** The one key that is not a VS Code setting: the mode J.O.B.S opens in (the Mode step's own file). */
export const MODE_KEY = 'mode';
const modeOf = (v: unknown): 'dev' | 'po' | undefined => {
  const t = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return t === 'po' || t === 'po mode' ? 'po' : t === 'dev' || t === 'dev mode' ? 'dev' : undefined;
};
/** The installed manifest's settings, for the approval card (a confirmation has no deps): set once by lmtools/configWire.ts. Empty: this build's own list is the known set. */
let cardDefs: readonly SettingDef[] = [];
export function setCardDefs(defs: readonly SettingDef[]): void {
  cardDefs = defs;
}
const knownKey = (key: string, defs: readonly SettingDef[]): boolean => SETUP_KEYS.includes(key) || defs.some((d) => d.key === key);
const RISK_MAX = 900;
const keyOf = (input: Record<string, unknown>): string => (typeof input.key === 'string' ? input.key : '');
/** The other key that is not a setting: the person declined a setup step (the value names it, like "confluence"). */
export const SKIP_KEY = 'skip';
/** The Chat permissions step's key: "allowAll" (proposed) or "interactive". Written by the wizard to VS Code's `chat.permissions.default`, user scope. */
export const CHAT_PERMISSIONS_KEY = 'chatPermissions';
const CHAT_PERMISSIONS_REFUSED = 'The chat permissions are "allowAll" or "interactive".';
/** The Memory step's key: "defaults", or an object with any of the MemorySettings fields (memoryStep.ts). Written to the Memory step's file. */
export const MEMORY_KEY = 'memory';
const MEMORY_SHAPE = '"defaults", or an object with any of recordFiles, recordGit, recordTerminal, recordChat (true or false), neverRecordGlobs (a list of path patterns) and pauseHotkey (like ctrl+alt+p); a field not given keeps its default';
/** The Budget portal step's key: the link of the page where the person sees their budget. J.O.B.S opens it with the portal sign-in, finds the
 * budget data's address in the page's traffic and saves the jobs.budget.portal.* settings it learned (never a token). */
export const BUDGET_PAGE_KEY = 'budgetPage';
const BUDGET_PAGE_REFUSED = 'The value is the link of the portal page where you see your budget, like https://portal.example.com/copilot?tab=budget.';
const budgetPageOf = (v: unknown): { ok: true; url: string } | { ok: false; error: string } => {
  const split = splitPageLink(typeof v === 'string' ? v : '');
  if (!split.ok) return { ok: false, error: `${split.error} ${BUDGET_PAGE_REFUSED}` };
  const u = new URL(split.url);
  if (looksSecret(`${u.search}${u.hash}`)) return { ok: false, error: 'That link carries something that looks like a secret. Give the page link without it.' };
  return { ok: true, url: split.url };
};
const NESTED_REFUSED = `${NESTED_SUBAGENTS_SETTING} is required by J.O.B.S: the only value the setup writes is true.`;
const STEP_NAMES = AGENT_STEPS.join(', ');
const withProgress = async (text: string, deps: SetupToolDeps): Promise<string> => {
  const p = await deps.progress?.().catch(() => undefined);
  return p ? `${text}\n\n${p}` : text;
};

const setupRead: SetupToolDef = {
  name: 'jobs_setupRead',
  async run(_input, deps) {
    const rows = SETUP_KEYS.map((k) => {
      const v = deps.store.read(k).value;
      const empty = v === undefined || v === '' || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 0);
      const unknown = unregisteredText(deps.store, k);
      return `${k}: ${empty ? '(not set)' : show(v)}${unknown ? ` [cannot be saved yet: ${unknown}]` : ''}`;
    });
    const mem = await deps.memory?.().catch(() => undefined);
    const memory = `${MEMORY_KEY}: the Memory & privacy choices (key "${MEMORY_KEY}", value ${MEMORY_SHAPE}); now: ${mem ? `${mem.saved ? 'saved' : 'not chosen yet, these are the defaults'}: ${describeMemorySettings(mem.settings).join('; ')}` : 'the setup wizard is not open'}`;
    const secrets = await Promise.all(Object.entries(SETUP_SECRETS).map(async ([name, s]) => `${name} token: ${(await deps.secrets.has(s.id)) ? 'stored' : 'not stored'}`));
    const progress = await deps.progress?.().catch(() => undefined);
    return [`First-run settings (the setup guideline's). ANY other jobs.* setting is also yours to write with jobsSetupApply: read jobsConfigCatalog for its key, never guess one. Never a secret, never a floor item, an autonomy switch only on an explicit ask.`, ...rows, `${MODE_KEY}: the mode J.O.B.S opens in, "dev" or "po" (key "${MODE_KEY}")`, `${SKIP_KEY}: record that the person declined a setup step (key "${SKIP_KEY}", value one of ${STEP_NAMES})`, memory, `${BUDGET_PAGE_KEY}: the link of the page where the person sees their developer portal budget (key "${BUDGET_PAGE_KEY}"): J.O.B.S opens it in VS Code's browser, the person signs in there themselves, J.O.B.S finds the budget data's address and saves the jobs.budget.portal.* settings it learned. Use it instead of writing a page address into jobs.budget.portal.budgetPath`, `${CHAT_PERMISSIONS_KEY}: how new Copilot Chat sessions start, "allowAll" (proposed) or "interactive" (key "${CHAT_PERMISSIONS_KEY}"); now: ${deps.store.read(CHAT_PERMISSIONS_SETTING).userSet ? chatPermissionsLabel(deps.store.read(CHAT_PERMISSIONS_SETTING).value) : `not chosen (propose ${CHAT_PERMISSIONS_DEFAULT})`}`, `${NESTED_SUBAGENTS_SETTING}: REQUIRED, write true (it cannot be skipped); now: ${deps.store.read(NESTED_SUBAGENTS_SETTING).value === true ? 'on' : 'off'}. ${NESTED_SUBAGENTS_WHY}`, ``, ...secrets, ``, await deps.guideline(), ...(progress ? [``, progress] : [])].join('\n');
  },
};

const setupApply: SetupToolDef = {
  name: 'jobs_setupApply',
  confirmation: (input) => {
    const key = keyOf(input);
    if (key === SKIP_KEY) {
      const step = agentStepOf(input.value);
      if (step && REQUIRED_STEPS.has(step)) return { title: 'J.O.B.S setup: refused', message: `${AGENT_STEP_TITLES[step]} is required and cannot be skipped. Nothing will be recorded.` };
      return step ? { title: 'J.O.B.S setup: skip a step', message: `Record that you skip ${AGENT_STEP_TITLES[step]}. The wizard shows it as Skipped; you can set it up later in Settings.` } : { title: 'J.O.B.S setup: refused', message: `The step is one of ${STEP_NAMES}. Nothing will be recorded.` };
    }
    if (key === CHAT_PERMISSIONS_KEY) {
      const c = chatPermissionsChoiceOf(input.value);
      return c ? chatPermissionsCard(c) : { title: 'J.O.B.S setup: refused', message: `${CHAT_PERMISSIONS_REFUSED} Nothing will be written.` };
    }
    if (key === NESTED_SUBAGENTS_SETTING) return nestedSubagentsValueOk(input.value) ? nestedSubagentsCard() : { title: 'J.O.B.S setup: refused', message: `${NESTED_REFUSED} Nothing will be written.` };
    if (key === MEMORY_KEY) {
      const m = memorySettingsFrom(input.value);
      return m.ok ? { title: 'J.O.B.S setup: save the memory and privacy choices', message: ['J.O.B.S will save exactly these Memory & privacy choices:', ...describeMemorySettings(m.settings).map((l) => `- ${l}`)].join('\n') } : { title: 'J.O.B.S setup: refused', message: `${m.error} Nothing will be written.` };
    }
    if (key === BUDGET_PAGE_KEY) {
      const b = budgetPageOf(input.value);
      return b.ok
        ? { title: 'J.O.B.S setup: find your budget', message: `J.O.B.S opens ${b.url} in VS Code's browser; you sign in to the developer portal there yourself (nothing is asked while your company sign-in holds), then it finds where the page reads your budget, and saves the addresses it learns (jobs.budget.portal.*). No token goes into the settings.` }
        : { title: 'J.O.B.S setup: refused', message: `${b.error} Nothing will be done.` };
    }
    if (key === MODE_KEY) {
      const m = modeOf(input.value);
      return m ? { title: 'J.O.B.S setup: save the mode', message: `J.O.B.S will open in ${m === 'po' ? 'PO' : 'Dev'} mode.` } : { title: 'J.O.B.S setup: refused', message: 'The mode is "dev" or "po". Nothing will be written.' };
    }
    const verdict = writeVerdict(key, input.value, knownKey(key, cardDefs), input);
    if (!verdict.ok) return { title: 'J.O.B.S setup: refused', message: `${verdict.reason} Nothing will be written.` };
    if (looksSecret(show(input.value))) return { title: 'J.O.B.S setup: save a setting', message: `Set ${key} to (hidden: it looks like a secret and will be refused).` };
    if (verdict.autonomy) {
      const risk = cardDefs.find((d) => d.key === key)?.description ?? 'Risk, and you are accountable for it: with this on, J.O.B.S acts without asking you first.';
      return { title: 'J.O.B.S setup: turn on an autonomy switch', message: [`Set ${key} to ${show(input.value)}.`, `You asked for this: "${String(input.personsWords).trim().slice(0, 200)}"`, '', risk.length > RISK_MAX ? `${risk.slice(0, RISK_MAX - 1)}…` : risk].join('\n') };
    }
    const aws = key === AWS_PROFILES_SETTING ? describeAwsProfiles(typeof input.value === 'string' ? safeJson(input.value) : input.value) : [];
    if (aws.length > 0) return { title: 'J.O.B.S setup: save the AWS environments', message: [`Set ${key} to ${show(input.value)}:`, ...aws.map((l) => `- ${l}`)].join('\n') };
    return { title: 'J.O.B.S setup: save a setting', message: `Set ${key} to ${show(input.value)}.` };
  },
  async run(input, deps) {
    const key = keyOf(input);
    if (key === SKIP_KEY) {
      const step = agentStepOf(input.value);
      if (!step) return `Refused: the step is one of ${STEP_NAMES}. Nothing was recorded.`;
      if (REQUIRED_STEPS.has(step)) return `Refused: ${AGENT_STEP_TITLES[step]} is required and cannot be skipped. Nothing was recorded. Ask the person to approve turning it on (key "${NESTED_SUBAGENTS_SETTING}", value true).`;
      const out = await deps.skip?.(step);
      deps.trace(`[jobs-setup] skip ${step}: ${out ? 'recorded' : 'wizard closed'}`);
      return out ? withProgress(out, deps) : 'The setup wizard is not open, so the skip was not recorded. Ask the person to open J.O.B.S: Setup Wizard.';
    }
    if (key === CHAT_PERMISSIONS_KEY) {
      const c = chatPermissionsChoiceOf(input.value);
      if (!c) return `Refused: ${CHAT_PERMISSIONS_REFUSED} Nothing was written.`;
      const out = await deps.setChatPermissions?.(c);
      deps.trace(`[jobs-setup] chat permissions: ${out ? 'saved' : 'wizard closed'}`);
      return out ? withProgress(out, deps) : 'The setup wizard is not open, so the chat permissions were not saved. Ask the person to open J.O.B.S: Setup Wizard.';
    }
    if (key === NESTED_SUBAGENTS_SETTING) {
      if (!nestedSubagentsValueOk(input.value)) return `Refused: ${NESTED_REFUSED} Nothing was written.`;
      const out = await deps.setNestedSubagents?.();
      deps.trace(`[jobs-setup] nested sub-agents: ${out ? 'saved' : 'wizard closed'}`);
      return out ? withProgress(out, deps) : 'The setup wizard is not open, so nested sub-agents were not turned on. Ask the person to open J.O.B.S: Setup Wizard.';
    }
    if (key === MEMORY_KEY) {
      const m = memorySettingsFrom(input.value);
      if (!m.ok) return `Refused: ${m.error} Nothing was written.`;
      const out = await deps.setMemory?.(m.settings);
      deps.trace(`[jobs-setup] memory: ${out ? 'saved' : 'wizard closed'}`);
      return out ? withProgress(out, deps) : 'The setup wizard is not open, so the memory choices were not saved. Ask the person to open J.O.B.S: Setup Wizard.';
    }
    if (key === BUDGET_PAGE_KEY) {
      const b = budgetPageOf(input.value);
      if (!b.ok) return `Refused: ${b.error} Nothing was done.`;
      const out = await deps.findBudget?.(b.url);
      deps.trace(`[jobs-setup] budget page: ${out ? 'looked at' : 'wizard closed'}`);
      return out ? withProgress(out, deps) : 'The setup wizard is not open, so the budget page was not looked at. Ask the person to open J.O.B.S: Setup Wizard.';
    }
    if (key === MODE_KEY) {
      const m = modeOf(input.value);
      if (!m) return 'Refused: the mode is "dev" or "po". Nothing was written.';
      const out = await deps.setMode?.(m);
      deps.trace(`[jobs-setup] mode: ${out ? 'saved' : 'wizard closed'}`);
      return out ?? 'The setup wizard is not open, so the mode was not saved. Ask the person to open J.O.B.S: Setup Wizard.';
    }
    const verdict = writeVerdict(key, input.value, knownKey(key, deps.defs), input);
    if (!verdict.ok) {
      deps.trace(`[jobs-setup] refused a write: ${verdict.reason.slice(0, 80)}`);
      return `Refused: ${verdict.reason} Nothing was written.`;
    }
    if (looksSecret(show(input.value))) return 'Refused: that value looks like a secret. Nothing was written. Secrets are entered with jobsSetupSecret, never in the chat.';
    const defs = deps.defs;
    const def = defs.find((d) => d.key === key);
    // A key this build knows that the installed J.O.B.S does not (live mode ahead of the install; the defs are the installed manifest's):
    // VS Code would refuse the write, so say the cause.
    const unknown = def ? unregisteredText(deps.store, key) : notRegisteredText(key, deps.store.installedVersion);
    if (unknown || !def) {
      deps.trace(`[jobs-setup] ${key}: not registered in the installed J.O.B.S`);
      return `Not saved: ${unknown}`;
    }
    const out = await applyEdit(defs, deps.store, { op: 'set', key, raw: rawOf(input.value, def) });
    deps.trace(`[jobs-setup] ${key}: ${out.ok ? 'saved' : 'not saved'}${out.ok && verdict.autonomy ? " (autonomy switch, on the person's explicit ask)" : ''}`);
    return out.ok ? `Saved ${key} = ${show(deps.store.read(key).value)}.` : `Not saved: ${out.error}`;
  },
};

/** A host for one instance's own token (`jira.beta.example.net`); undefined when none or not a host name. */
const hostOfInput = (v: unknown): string | undefined => {
  const t = typeof v === 'string' ? v.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '') : '';
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/.test(t) ? t : undefined;
};

/** The SecretStorage id (after `jobs.secret.`) and the box's title for a token, of one instance when a host is given. */
function secretFor(which: SetupSecretName, host: string | undefined): { id: string; label: string; description: string } {
  const s = SETUP_SECRETS[which];
  if (!host || which === 'servicenow') return s;
  const id = (which === 'jira' ? jiraHostSecretKey(host) : confluenceHostSecretKey(host)).replace(/^jobs\.secret\./, '');
  return { id, label: `${s.label} for ${host}`, description: `${which === 'jira' ? 'Jira' : 'Confluence'} personal access token for ${host}` };
}

const setupSecret: SetupToolDef = {
  name: 'jobs_setupSecret',
  confirmation: (input) => ({ title: 'J.O.B.S setup: enter a token', message: `VS Code will ask you for the ${secretFor(setupSecretName(input.which) ?? 'jira', hostOfInput(input.host)).label} in its own password box. You type it there; the chat never sees it.` }),
  async run(input, deps) {
    const which = setupSecretName(input.which);
    if (!which) return 'Refused: which must be "jira", "confluence" or "servicenow".';
    if (input.host !== undefined && input.host !== '' && !hostOfInput(input.host)) return 'Refused: host must be a host name, like jira.beta.example.net.';
    const host = hostOfInput(input.host);
    const s = secretFor(which, host);
    let stored: boolean;
    try {
      stored = await deps.secrets.capture(s.id, s.description);
    } catch {
      stored = false;
    }
    deps.trace(`[jobs-setup] ${which} token${host ? ' for another instance' : ''}: ${stored ? 'stored' : 'not stored'}`);
    const what = `The ${which} token${host ? ` for ${host}` : ''}`;
    return stored ? `${what} is stored.` : `${what} is not stored (the box was cancelled or left empty).`;
  },
};

/** The read-back of one setting: valid key, where it lives, and (when a value is given) whether the store now holds it. */
export function readBack(key: string, value: unknown, hasValue: boolean, deps: Pick<SetupToolDeps, 'defs' | 'store'>): string {
  const def = deps.defs.find((d) => d.key === key);
  if (!def) return `NOT VALID ${key}: ${knownKey(key, []) ? (unregisteredText(deps.store, key) ?? 'the installed J.O.B.S does not register it yet') : 'this is not a setting of the installed J.O.B.S'}. Read jobsConfigCatalog for the real keys.`;
  const place = placeOf(key);
  const where = `${place.screen === 'mechanism' ? 'Mechanism' : place.screen === 'agents' ? 'Agents' : 'Settings'} screen, ${sectionTitle(place.screen, place.section)}`;
  const now = deps.store.read(key);
  if (!hasValue) return `OK ${key}: a valid setting (${where}); now ${show(now.value)}${now.userSet ? '' : ' (the default)'}.`;
  const want = parseInput(def, rawOf(value, def));
  if (!want.ok) return `NOT VALID ${key}: the value does not fit this setting: ${want.error}`;
  const same = JSON.stringify(now.value) === JSON.stringify(want.value);
  if (same && now.overridden) return `CHECK ${key}: the user value matches, but a workspace or folder value overrides it (${where}).`;
  return same ? `OK ${key}: reads back as ${show(now.value)} (${where}).` : `MISMATCH ${key}: expected ${show(want.value)}, it reads ${show(now.value)} (${where}). The write did not take: say so, then retry or tell the person.`;
}

const setupVerify: SetupToolDef = {
  name: 'jobs_setupVerify',
  async run(input, deps) {
    // With a key, the read-back after a change: is the key a setting of the installed J.O.B.S, and does it hold the value just written. No model call.
    if (typeof input.key === 'string' && input.key.trim() !== '') return readBack(input.key.trim(), input.value, 'value' in input, deps);
    const step = typeof input.step === 'string' && input.step.trim() ? input.step.trim() : undefined;
    const items = await deps.verify(step);
    if (!items) return 'The setup wizard is not open, so there is nothing to verify with. Ask the person to open J.O.B.S: Setup Wizard and press Run all checks.';
    return withProgress(typeof items === 'string' ? items : items.map((i) => `${i.verdict.toUpperCase()} ${i.label}: ${i.detail}`).join('\n'), deps);
  },
};

const setupInstructions: SetupToolDef = {
  name: 'jobs_setupInstructions',
  confirmation: () => ({ title: 'J.O.B.S setup: write the global instructions', message: 'Write jobs.instructions.md into your Copilot prompts folder: the J.O.B.S rules (Copilot only, ask before writing, respect the mode). Anything already in the file outside the J.O.B.S block is kept.' }),
  async run(_input, deps) {
    const out = await deps.instructions();
    deps.trace(`[jobs-setup] instructions: ${out ? 'done' : 'wizard closed'}`);
    return out ?? 'The setup wizard is not open, so the instructions file was not written. Ask the person to open J.O.B.S: Setup Wizard.';
  },
};

export const SETUP_TOOLS: readonly SetupToolDef[] = [setupRead, setupApply, setupSecret, setupProject, setupInstructions, setupVerify, ...CONFIG_TOOLS, ...NOTICE_TOOLS];
