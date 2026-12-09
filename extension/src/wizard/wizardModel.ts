// The setup wizard's view model (A5 wizard UI). Everything here is `vscode`-free
// and display-ready: the controller turns the engine's state into a `WizardSnapshot`,
// `buildWizardView` turns that into plain-language `StepView`s, and
// wizardRender.ts turns those into HTML. No internal field name or raw JSON ever
// reaches a view; the page is words, fields and buttons.

import type { NoticesState } from './noticeCards.js';
import { STEP_IDS, type ExecMode, type ProofResult, type ScanFinding, type StepId } from './types.js';
import { repoProblem } from '../repoRef.js';
import { confluenceFromJira } from '../confluence/wizardStep.js';
import { BUDGET_QUESTION, type BudgetChoice } from './budgetStep.js';
import { AWS_DEFAULT_FIELD, AWS_QUESTION, awsRowField, type AwsStepState } from './awsStep.js';
import type { OrbState } from '../ui/theme.js';
import { AGENT_STEP_TITLES, AGENT_STEPS, CHECKED_STEPS, GUIDED_MAIN, GUIDED_ORDER, isAgentStep, isGuidedOnly, OPTIONAL_STEPS, progressCount, REQUIRED_STEPS, stepsLeft, type AgentState, type AgentStep, type AgentStepId, type GuidedId, type GuidedOnlyId } from './guidedSteps.js';
import { ALLOW_ALL_MEANS, INTERACTIVE_MEANS, JOBS_SAFETY } from './chatPermissionsStep.js';
import { NESTED_SUBAGENTS_WHY } from './nestedSubagentsStep.js';
import { MEMORY_HOTKEY } from './memoryStep.js';

// --- Controls: every button the page can have -------------------------------

/** Every control id. A control may reach engine methods (`engine`), or only the
 * host (links, terminal, the password box) or navigation. `writes` marks the
 * ones that put something on disk: those never run from a plain click, they only
 * run from the confirm message that answers a preview. */
export interface ControlDef {
  id: string;
  step: StepId | 'nav';
  label: string;
  /** Engine methods this control can reach (the wizard's step methods). */
  engine: readonly string[];
  writes?: boolean;
}

export const CONTROLS = [
  { id: 'scan', step: 'scan', label: 'Detect again', engine: ['scan'] },
  { id: 'copilotModels', step: 'copilot', label: 'Detect again', engine: ['listCopilotModels'] },
  { id: 'copilotTest', step: 'copilot', label: 'Connect', engine: ['proveCopilot'] },
  { id: 'copilotShape', step: 'copilot', label: 'Test the real request', engine: ['provePromptShape'] },
  { id: 'copilotInstall', step: 'copilot', label: 'Install Copilot Chat', engine: [] },
  { id: 'setupInspect', step: 'setup', label: 'Look again', engine: ['proposeSetup'] },
  { id: 'setupPreview', step: 'setup', label: 'Show the proposal', engine: [] },
  { id: 'setupWrite', step: 'setup', label: 'Apply this setup', engine: [], writes: true },
  { id: 'instructionsPreview', step: 'globalInstructions', label: 'Show what will be written', engine: ['planInstructions'] },
  { id: 'instructionsWrite', step: 'globalInstructions', label: 'Write this file', engine: ['approveInstructions'], writes: true },
  { id: 'instructionsCheck', step: 'globalInstructions', label: 'Check that Copilot loads it', engine: ['proveInstructionsLoaded'] },
  { id: 'githubCheck', step: 'github', label: 'Connect', engine: ['proveGithub'] },
  { id: 'githubSignIn', step: 'github', label: 'Sign in with gh', engine: [] },
  { id: 'githubInstall', step: 'github', label: 'Install gh', engine: [] },
  // Jira and Confluence are two steps, each proved by J.O.B.S's own REST client (no connector, no uv). Their settings go to the VS Code settings, the tokens to secret storage.
  { id: 'tokenEnter', step: 'jira', label: 'Enter Jira token', engine: [] },
  { id: 'tokenClear', step: 'jira', label: 'Remove saved token', engine: [] },
  { id: 'jiraPreview', step: 'jira', label: 'Show what will be saved', engine: ['probeJira'] },
  { id: 'jiraWrite', step: 'jira', label: 'Save the Jira settings', engine: [], writes: true },
  { id: 'jiraTest', step: 'jira', label: 'Connect', engine: ['proveJira'] },
  { id: 'confluenceTokenEnter', step: 'confluence', label: 'Enter Confluence token', engine: [] },
  { id: 'confluenceTokenClear', step: 'confluence', label: 'Remove Confluence token', engine: [] },
  { id: 'confluencePreview', step: 'confluence', label: 'Show what will be saved', engine: ['probeConfluence'] },
  { id: 'confluenceWrite', step: 'confluence', label: 'Save the Confluence settings', engine: [], writes: true },
  { id: 'confluenceTest', step: 'confluence', label: 'Connect', engine: ['proveConfluence'] },
  // The ITSM step. the sign-in opens ServiceNow in VS Code's browser and the person signs in there; the test read shows the count of records.
  { id: 'itsmSignIn', step: 'itsm', label: 'Sign in', engine: [] },
  { id: 'itsmForget', step: 'itsm', label: 'Sign out', engine: [] },
  { id: 'itsmTest', step: 'itsm', label: 'Test read', engine: [] },
  { id: 'itsmPreview', step: 'itsm', label: 'Show what will be saved', engine: [] },
  { id: 'itsmWrite', step: 'itsm', label: 'Save the ITSM settings', engine: [], writes: true },
  { id: 'itsmNoUse', step: 'itsm', label: "I don't use ITSM", engine: [] },
  // The Budget portal step asks first; "I don't have one" turns the portal off (no budget bar). The sign-in and the read run the budget commands.
  { id: 'budgetYes', step: 'budget', label: 'Yes, set it up', engine: [] },
  { id: 'budgetNoUse', step: 'budget', label: "I don't have one", engine: [] },
  { id: 'budgetSignIn', step: 'budget', label: 'Sign in', engine: [] },
  { id: 'budgetTest', step: 'budget', label: 'Test read', engine: [] },
  { id: 'budgetPreview', step: 'budget', label: 'Show what will be saved', engine: [] },
  { id: 'budgetWrite', step: 'budget', label: 'Save the portal settings', engine: [], writes: true },
  // "Find my budget": the page link is enough; J.O.B.S opens it, signs in and finds the budget data in the page's traffic. Details shows the addresses.
  { id: 'budgetFind', step: 'budget', label: 'Find my budget', engine: [] },
  { id: 'budgetDetails', step: 'budget', label: 'Details', engine: [] },
  // The AWS step asks first; "I don't use AWS" turns the AWS tools off. Yes looks for the AWS CLI and its profiles, then proves one (sts get-caller-identity).
  { id: 'awsYes', step: 'aws', label: 'Yes, set it up', engine: [] },
  { id: 'awsNoUse', step: 'aws', label: "I don't use AWS", engine: [] },
  { id: 'awsDetect', step: 'aws', label: 'Detect again', engine: [] },
  { id: 'awsInstall', step: 'aws', label: 'Install the AWS CLI', engine: [] },
  { id: 'awsSsoLogin', step: 'aws', label: 'Sign in with aws sso login', engine: [] },
  { id: 'awsTest', step: 'aws', label: 'Connect', engine: [] },
  { id: 'awsPreview', step: 'aws', label: 'Show what will be saved', engine: [] },
  { id: 'awsWrite', step: 'aws', label: 'Save the AWS settings', engine: [], writes: true },
  { id: 'modeSet', step: 'mode', label: 'Choose mode', engine: ['setMode'] },
  { id: 'modeRestriction', step: 'mode', label: 'What this mode cannot do', engine: ['describeModeRestriction'] },
  { id: 'modePreview', step: 'mode', label: 'Show what will be written', engine: [] },
  { id: 'modeWrite', step: 'mode', label: 'Save this choice', engine: ['persistMode'], writes: true },
  { id: 'memoryPreview', step: 'memory', label: 'Show what will be written', engine: ['setMemorySettings'] },
  { id: 'memoryWrite', step: 'memory', label: 'Save these choices', engine: ['persistMemorySettings'], writes: true },
  { id: 'verifyAll', step: 'verify', label: 'Run all checks', engine: ['verifyWithHealth'] },
  { id: 'verifyConnections', step: 'verify', label: 'Check connections only', engine: ['verify', 'provePoProjects'] },
  { id: 'verifyHealth', step: 'verify', label: 'Check health only', engine: ['proveHealth'] },
  // The guided setup (scan, Copilot probe, hand over to the agent, verify). The old steps stay behind "Do it by hand".
  { id: 'handoverStart', step: 'setup', label: 'Set it up in chat', engine: [] },
  { id: 'manualMode', step: 'nav', label: 'Do it by hand', engine: [] },
  { id: 'guidedMode', step: 'nav', label: 'Back to guided setup', engine: [] },
  { id: 'fixInChat', step: 'verify', label: 'Fix in chat', engine: [] },
  // Each step the agent runs through: check it now (the same check Verify runs), or send it to the Setup chat.
  { id: 'stepCheck', step: 'nav', label: 'Check this step', engine: [] },
  { id: 'stepInChat', step: 'nav', label: 'Do it in chat', engine: [] },
  // Chat permissions: the person's own click is the confirmation; Interactive is one click away.
  { id: 'chatPermsAllowAll', step: 'nav', label: 'Use Allow all', engine: [] },
  { id: 'chatPermsInteractive', step: 'nav', label: 'Use Interactive instead', engine: [] },
  // Nested sub-agents (required): the person's click is the confirmation; it writes the user setting on.
  { id: 'subagentsOn', step: 'nav', label: 'Turn it on', engine: [] },
  { id: 'skip', step: 'nav', label: 'Skip this step', engine: ['next'] },
  { id: 'next', step: 'nav', label: 'Continue', engine: ['next'] },
  { id: 'back', step: 'nav', label: 'Back', engine: ['back'] },
  { id: 'goTo', step: 'nav', label: 'Go to step', engine: ['goTo'] },
  { id: 'openSettings', step: 'nav', label: 'Open Settings', engine: [] },
  { id: 'cancelBusy', step: 'nav', label: 'Cancel', engine: [] },
] as const satisfies readonly ControlDef[];

export type ControlId = (typeof CONTROLS)[number]['id'];

export const CONTROL_BY_ID: ReadonlyMap<string, ControlDef> = new Map(CONTROLS.map((c) => [c.id, c]));

export const SKIPPABLE: readonly StepId[] = ['copilot', 'setup', 'globalInstructions', 'github', 'jira', 'confluence', 'budget', 'aws', 'mode', 'memory'];

// --- Words -------------------------------------------------------------------

export const STEP_TITLES: Record<StepId, string> = {
  scan: 'Scan',
  copilot: 'Copilot',
  setup: 'Setup proposal',
  globalInstructions: 'Global instructions',
  github: 'GitHub',
  jira: 'Jira',
  confluence: 'Confluence',
  itsm: 'ServiceNow (ITSM)',
  budget: 'Budget portal',
  aws: 'AWS',
  mode: 'Mode',
  memory: 'Memory & privacy',
  verify: 'Verify',
};

const WILL_DO: Record<StepId, string[]> = {
  scan: ['Look at what is already on this machine (Copilot Chat, the gh tool, an existing Jira connection, an existing instructions file) and adopt it. Nothing is changed in this step.'],
  copilot: ['Ask Copilot for its list of models, then send one short test message. The first test is also where VS Code asks, once, whether J.O.B.S may use Copilot. Nothing is written.'],
  setup: [
    'Look at this machine without changing it: which GitHub hosts gh is signed in to, the git remotes of the open folder, the Jira address and whether it answers, and the project keys named in your branches.',
    'Then propose the whole configuration at once: the repository, the GitHub host, the Jira address and project, and pull requests worth hiding. The model only chooses between things that were found; it never makes up a value. You confirm once, and nothing is saved before that.',
  ],
  globalInstructions: [
    'Prepare one instructions file that Copilot Chat reads in every project: your own preferences plus the J.O.B.S rules (Copilot only, ask before writing, respect the mode).',
    'If you already have such a file it is kept as it is and only the J.O.B.S block is added. You see the exact result and choose whether to write it.',
  ],
  github: ['Check that the gh tool is signed in and can see your repository. J.O.B.S never holds a GitHub token itself. Nothing is written.'],
  jira: [
    'Save the address of your Jira site (and, if you like, your project) in the J.O.B.S settings. Your personal access token goes to VS Code secret storage, never to a file, a setting or a log.',
    'J.O.B.S talks to Jira itself: nothing else is installed. Connect once to prove it works. You see the exact settings before anything is saved.',
  ],
  confluence: [
    'Save the address of your Confluence site, including any context path such as /confluence, in the J.O.B.S settings. On Atlassian Cloud the Jira token serves both; on your own servers (Data Center) Confluence has its own token, kept in VS Code secret storage.',
    'J.O.B.S talks to Confluence itself: nothing else is installed. Connect once to prove it works; an address that only answers with its context path is corrected for you. You see the exact settings before anything is saved.',
  ],
  itsm: [
    "Save the address of your ServiceNow instance, then press Sign in: J.O.B.S opens ServiceNow in a tab of VS Code's browser and you sign in there yourself (company sign-in, YubiKey). J.O.B.S continues by itself once you are in; it types nothing and keeps no username or PIN, only the session, until this PC shuts down.",
    'Then read your ITSM records once (you see how many), and map each assignment group of yours to a Jira project and repositories. Groups that can be worked out are filled in; you are asked once for the rest. You see everything before it is saved.',
    "If you do not use ITSM, press I don't use ITSM. You can set it up later in Settings or from Configure J.O.B.S.",
  ],
  budget: [
    `${BUDGET_QUESTION} The company developer portal shows what your Copilot budget has left; with it, the J.O.B.S cockpit shows a budget bar.`,
    "If you have one: paste the link of the portal page where you see your budget and press Find my budget. J.O.B.S opens that page in a tab of VS Code's browser, you sign in there yourself (while your company sign-in still holds, nothing is asked), and J.O.B.S finds where the page reads your budget and saves it, then reads it once to prove it works. The addresses can also be entered by hand under Details. If you don't, press I don't have one: no budget bar is shown, and you can set it up later in Settings.",
  ],
  aws: [
    `${AWS_QUESTION} With it, J.O.B.S chats can read AWS through your own AWS CLI: describe, list and get operations, and CloudWatch logs. Only J.O.B.S Dev may change AWS, and each change is checked first by the Planner against the ticket's approved plan (you decide when it is unsure).`,
    "If you do: J.O.B.S looks for the AWS CLI and your profiles; you tick the ones it may use, name each one's environment (like non-prod or prod) with its region, tick Prod for production (a change there always comes to you), pick the default, and Connect proves each with one read of who you are. No key is asked for: the CLI signs in with your profiles. If you don't, press I don't use AWS; you can set it up later in Settings.",
  ],
  mode: ['Choose which mode J.O.B.S opens in. Dev is for maintenance and development. PO is for refining and creating user stories.'],
  memory: ['Choose what J.O.B.S may remember about your work, and what it must never record. You see the exact settings before they are saved.'],
  verify: ['Run every check again from scratch, with real calls, and show one result per check. When none fails, setup is marked complete.'],
};

/** Engine text, softened for a person: no dashes-as-separators, no markdown ticks. */
export function plain(text: string): string {
  return text.replace(/\s+[—·]\s+/g, '. ').replace(/`/g, '').replace(/\s+/g, ' ').trim();
}

const NEXT_FOR_FAILURE: Record<StepId, string> = {
  scan: 'Press Detect again.',
  copilot: 'Install or sign in to GitHub Copilot Chat, then press Connect again.',
  setup: 'Open your project folder, then press Look again.',
  globalInstructions: 'Show what will be written, write the file, then check again.',
  github: 'Use Sign in with gh, then press Connect again.',
  jira: 'Check the address and enter your Jira token again, then press Connect.',
  confluence: 'Check the address (with any context path such as /confluence) and the token, then press Connect.',
  itsm: "Check the address, press Sign in and sign in again in VS Code's browser, then press Test read.",
  budget: 'Press Find my budget with the link of your budget page (or check the addresses under Details), then press Test read.',
  aws: 'Check the profile (sign in again with aws sso login when it uses SSO), then press Connect.',
  mode: 'Choose a mode and save it.',
  memory: 'Fix the highlighted fields and save again.',
  verify: 'Open the step named on the failing row and fix it there.',
};

// --- Validation (also runs on the host; the page only shows the message) -----

export function validateUrl(value: string, what: string): string | undefined {
  const v = value.trim();
  if (v.length === 0) return `Enter the address of your ${what}.`;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return `That is not a web address. Example: https://yourcompany.atlassian.net`;
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) return 'The address must start with https://';
  if (u.username || u.password) return 'Leave the user name and password out of the address. The token is entered separately.';
  return undefined;
}

/** The `jobs.*` setting that keeps the wizard's optional Jira project key. */
export const JIRA_PROJECT_KEY_SETTING = 'jobs.jira.projectKey';
/** The `jobs.*` settings the wizard's Jira step saves besides the project key. */
export const JIRA_URL_SETTING = 'jobs.jira.url';
/** The `jobs.*` settings the wizard's Confluence step saves: the address that answered, the spaces to check, and whether J.O.B.S may write (default off). */
export const CONFLUENCE_URL_SETTING = 'jobs.confluence.url';
export const CONFLUENCE_SPACES_SETTING = 'jobs.confluence.spaces';
export const CONFLUENCE_ALLOW_WRITE_SETTING = 'jobs.confluence.allowWrite';

/** Space keys as typed (commas or spaces between them), upper-cased and without repeats. */
export function parseSpaces(value: string): string[] {
  return [...new Set(value.split(/[\s,;]+/).map((v) => v.trim()).filter(Boolean))];
}

export function validateSpaces(value: string): string | undefined {
  return parseSpaces(value).every((k) => /^~?[A-Za-z0-9_-]{1,255}$/.test(k)) ? undefined : 'Space keys are letters and digits, like ENG. Separate them with commas.';
}

/** A stored project key as a usable default: trimmed, upper-cased, and only if it is a valid key; else ''. */
export function storedProjectKey(value: unknown): string {
  const v = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return /^[A-Z][A-Z0-9_]{1,19}$/.test(v) ? v : '';
}

export function validateProjectKey(value: string): string | undefined {
  const v = value.trim();
  if (v.length === 0) return undefined;
  return /^[A-Z][A-Z0-9_]{1,9}$/.test(v) ? undefined : 'A Jira project key is 2 to 10 capital letters or digits, like ABC.';
}

export function validateRepo(value: string): string | undefined {
  const v = value.trim();
  if (v.length === 0) return undefined;
  return repoProblem(v);
}

export function validatePreferences(value: string): string | undefined {
  return value.length > 4000 ? 'Keep your preferences under 4000 characters.' : undefined;
}

export function validateGlobs(value: string): string | undefined {
  const lines = parseGlobs(value);
  if (lines.some((l) => l.length > 200)) return 'Each pattern must be under 200 characters.';
  if (lines.length > 100) return 'Use at most 100 patterns.';
  return undefined;
}

export function validateHotkey(value: string): string | undefined {
  return MEMORY_HOTKEY.test(value.trim())
    ? undefined
    : 'Write a shortcut like ctrl+alt+p.';
}

export function parseGlobs(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/** A Confluence address suggested from the Jira one: Atlassian Cloud keeps it under /wiki, and 2.4.3 a Jira under /jira suggests /confluence beside it. */
export function suggestConfluenceUrl(jiraUrl: string): string {
  return confluenceFromJira(jiraUrl);
}

// --- Snapshot and view -------------------------------------------------------

export interface Drafts {
  preferences: string;
  repo: string;
  jiraUrl: string;
  confluenceUrl: string;
  /** `same`: Confluence uses the Jira token. `separate`: its own (Data Center). */
  confluenceToken: 'same' | 'separate';
  /** `jobs.confluence.allowWrite`: may J.O.B.S create pages, update pages and add comments in Confluence. No by default. */
  confluenceAllowWrite: boolean;
  /** `jobs.confluence.spaces`, as typed: space keys separated by commas. */
  confluenceSpaces: string;
  projectKey: string;
  /** The ITSM step. */
  itsmUrl: string;
  /** One line per assignment group: `Group = PROJECT = owner/repo, owner/repo`. */
  itsmMapping: string;
  /** The ITSM Routing Rules (`jobs.itsm.routingRules`): optional plain text the Planner follows for ServiceNow tickets. */
  itsmRoutingRules: string;
  /** The Budget portal step (`jobs.budget.portal.*`). */
  budgetUrl: string;
  budgetPath: string;
  budgetTokenUrl: string;
  budgetClientId: string;
  budgetLoginPath: string;
  /** The link of the page where the person sees their budget ("Find my budget"). */
  budgetLink: string;
  /** The AWS step (`jobs.aws.profile`, `jobs.aws.region`). */
  awsProfile: string;
  awsRegion: string;
  mode: ExecMode;
  /** Apply the Dependabot / Renovate ignore suggestions with the rest of the proposal. */
  setupIgnore: boolean;
  recordFiles: boolean;
  recordGit: boolean;
  recordTerminal: boolean;
  recordChat: boolean;
  neverRecordGlobs: string;
  pauseHotkey: string;
}

export type Tone = 'ok' | 'warn' | 'fail' | 'info';
export interface ResultLine {
  tone: Tone;
  text: string;
  /** What to do next, in a sentence. */
  next?: string;
}

/** The Setup proposal step as the page shows it (Stage I). Display data only: the controller makes it from a `SetupProposal`. */
export interface SetupView {
  summary: string;
  rows: { label: string; value: string; reason: string; by: string }[];
  ignore: { label: string; pattern: string; evidence: string }[];
  notes: { tone: Tone; text: string }[];
  degraded?: string;
  /** How many settings a confirm would save (0 = everything proposed is already set). */
  writes: number;
}

export interface PreviewSnapshot {
  id: string;
  step: StepId;
  title: string;
  where: string;
  rows?: { label: string; value: string }[];
  /** A diff of an existing file: lines starting with + or -. */
  changes?: string[];
  /** The whole text that would be written, for a text file. */
  text?: string;
  note?: string;
  confirmLabel: string;
}

export interface VerifyRow {
  label: string;
  tone: 'pass' | 'warn' | 'fail';
  detail: string;
  fixStep?: StepId;
  /** A row fixed by one click on this page (Nested sub-agents: Turn it on). */
  fixControl?: { control: ControlId; label: string };
}

export interface WizardSnapshot {
  /** The "I notice" cards (noticeCards.ts `NoticeCards.state()`). */
  notices?: NoticesState;
  currentIndex: number;
  scan: ScanFinding[];
  proofs: ProofResult[];
  skipped: StepId[];
  /** Steps whose own work is finished: scan ran, mode and memory saved, and so on. */
  finished: StepId[];
  results: Partial<Record<StepId, ResultLine[]>>;
  drafts: Drafts;
  errors: Record<string, string>;
  preview?: PreviewSnapshot;
  /** The setup proposal, once the machine was looked at. */
  setup?: SetupView;
  tokenSaved: boolean;
  /** A separate Confluence token is saved (only asked for when the choice is `separate`). */
  confluenceTokenSaved: boolean;
  busy?: { step: StepId; text: string };
  modeRestriction?: string;
  copilotModels?: string[];
  verifyRows?: VerifyRow[];
  setupComplete: boolean;
  /** True = the guided steps (every step, see guidedSteps.ts); false = the old manual steps (with a way back); absent = the classic nine, no switch. */
  guided?: boolean;
  /** What the agent will configure (plain sentences from the scan) and what the last click on "Set it up in chat" did. */
  handover?: { overview: string[]; chat?: 'opened' | 'focused' | 'sent' | 'fallback' };
  /** The guided view's steps the agent runs through, each with its state derived from real state (guidedSteps.ts). */
  agentSteps?: AgentStep[];
  /** The guided row open when it is not one of STEP_IDS (PO mode, Chat permissions). */
  guidedOpen?: GuidedOnlyId;
  /** The Hand over sub-step whose check is running (by a click, the agent, or by itself after its settings changed). */
  checking?: AgentStepId;
  /** The ITSM step's state (absent when this host has no ITSM step port). */
  itsm?: { signedIn: boolean; test?: { ok: boolean; text: string }; groups: string[] };
  /** The Budget portal step's state (absent when this host has no budget port): the answer to its question and the last test read. */
  budget?: { choice: BudgetChoice; test?: { ok: boolean; text: string }; details?: boolean };
  /** The AWS step's state (absent when this host has no AWS port): the answer to its question, the CLI found, the last proof. */
  aws?: AwsStepState;
  /** Where each file goes, for the "where" lines. */
  paths: { mcpConfig: string; modeSettings: string; memorySettings: string };
}

export type StepStatus = 'done' | 'current' | 'needs' | 'skipped' | 'todo';

export const STATUS_LABEL: Record<StepStatus, string> = {
  done: 'Done',
  current: 'Now',
  needs: 'Needs you',
  skipped: 'Skipped',
  todo: 'Later',
};

export interface FieldView {
  name: string;
  label: string;
  kind: 'text' | 'textarea' | 'radio' | 'checkbox';
  value: string | boolean;
  hint?: string;
  error?: string;
  options?: { value: string; label: string; checked: boolean }[];
  disabled?: boolean;
}

export interface ActionView {
  control: ControlId;
  label: string;
  kind: 'primary' | 'secondary' | 'quiet';
  disabled?: boolean;
  /** The button that Enter triggers inside this step's form. */
  primary?: boolean;
  /** Sent with the control (data-arg). */
  arg?: string;
}

export interface StepView {
  id: GuidedId;
  number: number;
  /** The step's place in STEP_IDS (what `goTo` takes); differs from `number - 1` in the guided view. */
  stepIndex: number;
  title: string;
  status: StepStatus;
  active: boolean;
  found: { tone: Tone; text: string }[];
  willDo: string[];
  fields: FieldView[];
  actions: ActionView[];
  results: ResultLine[];
  preview?: PreviewSnapshot;
  proofs?: VerifyRow[];
  canSkip: boolean;
  canBack: boolean;
  canContinue: boolean;
  busy: boolean;
  /** guided: an optional step (says "Optional"). */
  optional?: boolean;
  /** guided: the pill's word when it is not the status's own (an agent step not started says "Pending"). */
  pill?: string;
  /** guided: the collapsed row's line (an agent step's reason). */
  summary?: string;
  /** guided: a step that can never be skipped (says "Required"). */
  required?: boolean;
  /** guided: Hand over's sub-steps (the steps the agent runs through), listed once the scan has run. */
  subSteps?: StepView[];
  /** guided: Hand over still asks its one-click question (the chat was not opened yet). */
  ask?: boolean;
}

export interface WizardView {
  steps: StepView[];
  orb: { state: OrbState; label: string };
  headline: string;
  busyText?: string;
  complete: boolean;
  /** The guided view is showing. */
  guided: boolean;
  /** The person chose the manual steps and may go back to the guided ones. */
  canGoGuided: boolean;
  /** The "I notice" cards and the not-recognised lines (noticeCards.ts). Absent: the host has no repositories to look at. */
  notices?: NoticesState;
}

/** The steps of the guided setup that are classic steps too (every step; PO mode is the one guided-only row). The `setup` slot is the handover. */
export const GUIDED_IDS: readonly StepId[] = GUIDED_ORDER.filter((id): id is StepId => !isGuidedOnly(id));
export const GUIDED_TITLES: Partial<Record<StepId, string>> = { copilot: 'Copilot probe', setup: 'Hand over' }; // the design's name for the step (it was "Hand over to the agent")

const proofOf = (s: WizardSnapshot, proofId: string): ProofResult | undefined => s.proofs.find((p) => p.proofId === proofId);

function stepFinished(s: WizardSnapshot, id: StepId): boolean {
  switch (id) {
    case 'scan':
      return s.scan.length > 0;
    case 'copilot':
      return proofOf(s, 'copilot-test-request')?.ok === true;
    case 'setup':
      return s.guided === true ? s.handover?.chat !== undefined && s.handover.chat !== 'fallback' : s.finished.includes('setup');
    case 'globalInstructions':
      return proofOf(s, 'instructions-loaded')?.ok === true;
    case 'github':
      return proofOf(s, 'github')?.ok === true;
    case 'jira':
      return proofOf(s, 'jira-list-projects')?.ok === true;
    case 'confluence':
      return proofOf(s, 'confluence-list-spaces')?.ok === true;
    case 'budget':
      return s.finished.includes('budget') || proofOf(s, 'budget-portal')?.ok === true;
    case 'aws':
      return s.finished.includes('aws') || proofOf(s, 'aws-identity')?.ok === true;
    case 'verify':
      return s.setupComplete;
    default:
      return s.finished.includes(id);
  }
}

function stepNeedsYou(s: WizardSnapshot, id: StepId): boolean {
  if (s.preview?.step === id) return true;
  if ((s.results[id] ?? []).some((r) => r.tone === 'fail')) return true;
  if (id === 'verify') return (s.verifyRows ?? []).some((r) => r.tone === 'fail');
  const own = s.proofs.filter((p) => p.stepId === id);
  return own.some((p) => !p.ok);
}

export function statusOf(s: WizardSnapshot, id: StepId): StepStatus {
  if (s.skipped.includes(id)) return 'skipped';
  if (stepFinished(s, id)) return 'done';
  if (stepNeedsYou(s, id)) return 'needs';
  return STEP_IDS[s.currentIndex] === id ? 'current' : 'todo';
}

function finding(s: WizardSnapshot, id: string): { tone: Tone; text: string } | undefined {
  const f = s.scan.find((x) => x.id === id);
  if (!f) return undefined;
  return { tone: f.ok ? 'ok' : 'warn', text: `${f.label}: ${plain(f.detail)}` };
}

function found(s: WizardSnapshot, id: StepId): { tone: Tone; text: string }[] {
  const pick = (...ids: string[]) => ids.map((i) => finding(s, i)).filter((x): x is { tone: Tone; text: string } => x !== undefined);
  switch (id) {
    case 'scan':
      return s.scan.length > 0 ? s.scan.map((f) => ({ tone: (f.ok ? 'ok' : 'warn') as Tone, text: `${f.label}: ${plain(f.detail)}` })) : [{ tone: 'info', text: 'Not scanned yet.' }];
    case 'copilot': {
      const out = pick('copilot-chat');
      if (s.copilotModels) {
        out.push(
          s.copilotModels.length > 0
            ? { tone: 'ok', text: `${s.copilotModels.length} model${s.copilotModels.length === 1 ? '' : 's'} available: ${s.copilotModels.join(', ')}` }
            : { tone: 'warn', text: 'Copilot lists no models yet. Sign in to Copilot Chat, then Detect again.' },
        );
      }
      return out;
    }
    case 'setup': {
      if (s.guided === true) {
        const o = s.handover?.overview ?? [];
        return o.length > 0 ? o.map((text) => ({ tone: 'info' as Tone, text })) : [{ tone: 'info', text: 'Looking at your repositories, GitHub and Jira. This takes a moment.' }];
      }
      const v = s.setup;
      if (!v) return [{ tone: 'info', text: 'Not looked at yet. It starts when you reach this step.' }];
      const rows = v.rows.map((r) => ({ tone: (r.value ? 'ok' : 'warn') as Tone, text: r.value ? `${r.label}: ${plain(r.value)} (${plain(r.reason)}${r.by === 'model' ? ', chosen by the model from what was found' : ''})` : `${r.label}: nothing found. The step that needs it asks.` }));
      const ignore = v.ignore.map((i) => ({ tone: 'info' as Tone, text: `Can hide ${i.label} pull requests: ${plain(i.evidence)}` }));
      return [{ tone: 'info', text: plain(v.summary) }, ...rows, ...ignore, ...v.notes.map((n) => ({ tone: n.tone, text: plain(n.text) })), ...(v.degraded ? [{ tone: 'warn' as Tone, text: `The model could not help, so the first candidate was kept: ${plain(v.degraded)}` }] : [])];
    }
    case 'globalInstructions':
      return pick('instructions');
    case 'github':
      return pick('gh');
    case 'jira': {
      const out = s.scan.some((f) => f.id === 'mcp-config' && f.adopted) ? pick('mcp-config') : [];
      out.push(s.tokenSaved ? { tone: 'ok', text: 'Jira token: saved in VS Code secret storage' } : { tone: 'warn', text: 'Jira token: not saved yet' });
      return out;
    }
    case 'confluence': {
      if (s.drafts.confluenceToken === 'separate') {
        return [s.confluenceTokenSaved ? { tone: 'ok', text: 'Confluence token: saved in VS Code secret storage' } : { tone: 'warn', text: 'Confluence token: not saved yet' }];
      }
      return [s.tokenSaved ? { tone: 'ok', text: 'Confluence token: the Jira token is used (saved in VS Code secret storage)' } : { tone: 'warn', text: 'Confluence token: the Jira token is used, and it is not saved yet (Jira step)' }];
    }
    case 'itsm': {
      if (!s.itsm) return [{ tone: 'warn', text: 'ServiceNow is not available in this window.' }];
      const out: { tone: Tone; text: string }[] = [s.itsm.signedIn ? { tone: 'ok', text: 'Sign-in: signed in (J.O.B.S keeps the session in VS Code secret storage until this PC shuts down)' } : { tone: 'warn', text: "Sign-in: not signed in yet. Press Sign in and sign in in the tab of VS Code's browser that opens." }];
      if (s.itsm.test) out.push({ tone: s.itsm.test.ok ? 'ok' : 'warn', text: `Test read: ${plain(s.itsm.test.text)}` });
      if (s.itsm.groups.length > 0) out.push({ tone: 'info', text: `Your assignment groups: ${s.itsm.groups.join(', ')}` });
      return out;
    }
    case 'budget': {
      if (!s.budget) return [{ tone: 'warn', text: 'The budget is not available in this window.' }];
      const out: { tone: Tone; text: string }[] = [];
      if (s.budget.choice === 'ask') out.push({ tone: 'info', text: BUDGET_QUESTION });
      if (s.budget.choice === 'no') out.push({ tone: 'info', text: 'You said you have no developer portal budget: no budget bar is shown. Press Yes, set it up to change that.' });
      if (s.budget.test) out.push({ tone: s.budget.test.ok ? 'ok' : 'warn', text: `Test read: ${plain(s.budget.test.text)}` });
      return out;
    }
    case 'aws': {
      if (!s.aws) return [{ tone: 'warn', text: 'AWS is not available in this window.' }];
      const out: { tone: Tone; text: string }[] = [];
      if (s.aws.choice === 'ask') out.push({ tone: 'info', text: AWS_QUESTION });
      if (s.aws.choice === 'no') out.push({ tone: 'info', text: "You said you don't use AWS here: the AWS chat tools stay off. Press Yes, set it up to change that." });
      const d = s.aws.detected;
      if (s.aws.choice === 'yes' && d) {
        if (!d.installed) out.push({ tone: 'warn', text: 'The AWS CLI is not installed (or not found on this machine). Install version 2, then press Detect again.' });
        else if (d.problem) out.push({ tone: 'warn', text: plain(d.problem) });
        else {
          out.push({ tone: 'ok', text: `AWS CLI: ${d.version ?? 'installed'}` });
          out.push(d.profiles.length > 0 ? { tone: 'ok', text: `Profiles on this machine: ${d.profiles.join(', ')}` } : { tone: 'warn', text: 'No profile is configured yet. Run aws configure sso in a terminal and press Detect again, or leave the profile empty to use the default credentials.' });
        }
      }
      // With one row per profile, each included profile's own proof.
      const proved = (s.aws.rows ?? []).filter((r) => r.use && s.aws!.proofs?.[r.profile]);
      if (proved.length > 0) for (const r of proved) out.push({ tone: s.aws.proofs![r.profile]!.ok ? 'ok' : 'warn', text: `${r.env.trim() || r.profile}: ${plain(s.aws.proofs![r.profile]!.text)}` });
      else if (s.aws.test) out.push({ tone: s.aws.test.ok ? 'ok' : 'warn', text: `Connection: ${plain(s.aws.test.text)}` });
      return out;
    }
    case 'mode':
      return [{ tone: 'info', text: `Opens in ${s.drafts.mode === 'po' ? 'PO' : 'Dev'} mode unless you choose otherwise.` }];
    case 'memory':
      return [{ tone: 'info', text: 'Nothing is recorded outside these choices. The defaults are shown below.' }];
    case 'verify':
      return (s.verifyRows ?? []).length === 0 ? [{ tone: 'info', text: 'Nothing has been checked yet. Run all checks to see one result per check.' }] : [];
  }
}

function fieldsFor(s: WizardSnapshot, id: StepId): FieldView[] {
  const d = s.drafts;
  const e = s.errors;
  const err = (name: string) => (e[name] !== undefined ? { error: e[name] } : {});
  switch (id) {
    case 'globalInstructions':
      return [
        {
          name: 'preferences',
          label: 'Your standing preferences (optional)',
          kind: 'textarea',
          value: d.preferences,
          hint: 'Written into the file above the J.O.B.S rules, in your own words. For example: answer briefly, prefer TypeScript.',
          ...err('preferences'),
        },
      ];
    case 'setup':
      return (s.setup?.ignore.length ?? 0) > 0
        ? [{ name: 'setupIgnore', label: 'Hide Dependabot / Renovate pull requests', kind: 'checkbox', value: d.setupIgnore, hint: 'Found in this repository. They would raise no toast and not count in Needs you. You can change this later in Settings.' }]
        : [];
    case 'github':
      return [{ name: 'repo', label: 'Repository to check (optional)', kind: 'text', value: d.repo, hint: 'owner/name. Leave empty to use the repository open in this window.', ...err('repo') }];
    case 'jira':
      return [
        { name: 'jiraUrl', label: 'Jira address', kind: 'text', value: d.jiraUrl, hint: 'For example https://yourcompany.atlassian.net, or https://example.com/jira on your own servers.', ...err('jiraUrl') },
        { name: 'projectKey', label: 'Jira project (optional)', kind: 'text', value: d.projectKey, hint: 'The key, like ABC. The connection check then confirms your token can see it.', ...err('projectKey') },
      ];
    case 'confluence':
      return [
        { name: 'confluenceUrl', label: 'Confluence address', kind: 'text', value: d.confluenceUrl, hint: 'Include the context path, like https://example.com/confluence. On Atlassian Cloud this is your Jira address followed by /wiki.', ...err('confluenceUrl') },
        {
          name: 'confluenceToken',
          label: 'Confluence access token',
          kind: 'radio',
          value: d.confluenceToken,
          hint: 'Jira and Confluence on your own servers (Data Center) are separate apps, each with its own personal access token. On Atlassian Cloud one token serves both.',
          options: [
            { value: 'same', label: 'Same token as Jira', checked: d.confluenceToken === 'same' },
            { value: 'separate', label: 'A separate Confluence token', checked: d.confluenceToken === 'separate' },
          ],
        },
        { name: 'confluenceSpaces', label: 'Spaces to check (optional)', kind: 'text', value: d.confluenceSpaces, hint: 'Space keys, like ENG, DOCS. The connection check then confirms your token can see them; PO mode looks in them.', ...err('confluenceSpaces') },
        { name: 'confluenceAllowWrite', label: 'Let J.O.B.S write to Confluence', kind: 'checkbox', value: d.confluenceAllowWrite, hint: 'Off: J.O.B.S only reads Confluence. On: it may create pages, update pages and add comments (never delete), each marked "Written by J.O.B.S". You can change this later in Settings.' },
      ];
    case 'itsm':
      return [
        { name: 'itsmUrl', label: 'ServiceNow address', kind: 'text', value: d.itsmUrl, hint: 'For example https://yourcompany.service-now.com', ...err('itsmUrl') },
        { name: 'itsmMapping', label: 'Assignment group, Jira project, repositories', kind: 'textarea', value: d.itsmMapping, hint: 'One line per group: Group = ABC = owner/repo, owner/other. Filled in from what J.O.B.S could work out; change or complete it. A group you leave out is asked about when its first ticket is triaged.', ...err('itsmMapping') },
        { name: 'itsmRoutingRules', label: 'Routing Rules (optional)', kind: 'textarea', value: d.itsmRoutingRules, hint: 'Plain-text rules the Planner follows for ServiceNow tickets: which group gets what, when to route and when to resolve, how comments and work notes are worded. Your guidance, never mixed with ticket text. Leave it empty to skip.' },
      ];
    case 'budget': {
      if (s.budget?.choice !== 'yes') return [];
      const link: FieldView = { name: 'budgetLink', label: 'Your budget page link', kind: 'text', value: d.budgetLink, hint: "The link of the portal page where you see your budget, copied from the browser's address bar, like https://portal.example.com/copilot?tab=budget.", ...err('budgetLink') };
      if (!s.budget.details) return [link];
      return [
        link,
        { name: 'budgetUrl', label: 'Developer portal address', kind: 'text', value: d.budgetUrl, hint: 'The origin of the portal that shows your Copilot budget, like https://portal.example.com.', ...err('budgetUrl') },
        { name: 'budgetPath', label: 'Budget endpoint', kind: 'text', value: d.budgetPath, hint: 'The path on that address that answers your budget as data.', ...err('budgetPath') },
        { name: 'budgetTokenUrl', label: 'Token endpoint', kind: 'text', value: d.budgetTokenUrl, hint: "The company sign-in's token address, used to renew the portal's sign-in.", ...err('budgetTokenUrl') },
        { name: 'budgetClientId', label: 'Client id', kind: 'text', value: d.budgetClientId, hint: "The portal's public client id. Not a secret." },
        { name: 'budgetLoginPath', label: 'Sign-in page', kind: 'text', value: d.budgetLoginPath, hint: 'The path of the portal page J.O.B.S opens to sign in, like /copilot?tab=budget.', ...err('budgetLoginPath') },
      ];
    }
    case 'aws': {
      const found = s.aws?.detected;
      if (s.aws?.choice !== 'yes' || !found?.installed || found.problem) return [];
      // One row per profile found: include it, its environment name, its region, Prod; then the default environment.
      if (s.aws.rows && s.aws.rows.length > 0) {
        const rows = s.aws.rows.flatMap((r, i): FieldView[] => [
          { name: awsRowField(i, 'use'), label: `Use ${r.profile}`, kind: 'checkbox', value: r.use },
          ...(r.use
            ? [
                { name: awsRowField(i, 'env'), label: `${r.profile}: environment name`, kind: 'text', value: r.env, hint: 'How chats name it, like non-prod or prod.', ...err(awsRowField(i, 'env')) } satisfies FieldView,
                { name: awsRowField(i, 'region'), label: `${r.profile}: region (optional)`, kind: 'text', value: r.region, hint: "Like eu-central-1. Empty: the profile's own region.", ...err(awsRowField(i, 'region')) } satisfies FieldView,
                { name: awsRowField(i, 'prod'), label: `${r.profile} is production (every change there comes to you, even when the checks approve)`, kind: 'checkbox', value: r.prod } satisfies FieldView,
              ]
            : []),
        ]);
        const envs = s.aws.rows.filter((r) => r.use && r.env.trim());
        const def: FieldView[] = envs.length > 1 ? [{ name: AWS_DEFAULT_FIELD, label: 'Default environment', kind: 'radio', value: s.aws.defaultEnv ?? '', hint: 'The one a chat uses when it names none.', options: envs.map((r) => ({ value: r.env.trim(), label: `${r.env.trim()}${r.prod ? ' (prod)' : ''}`, checked: s.aws!.defaultEnv === r.env.trim() })) }] : [];
        return [...rows, ...def];
      }
      const options = [...new Set([...found.profiles, d.awsProfile.trim()].filter(Boolean))];
      const profile: FieldView =
        found.profiles.length > 0
          ? { name: 'awsProfile', label: 'AWS profile', kind: 'radio', value: d.awsProfile, hint: 'The profiles your AWS CLI knows (aws configure list-profiles). J.O.B.S reads AWS with the one you pick.', options: options.map((p) => ({ value: p, label: p, checked: d.awsProfile === p })), ...err('awsProfile') }
          : { name: 'awsProfile', label: 'AWS profile (optional)', kind: 'text', value: d.awsProfile, hint: 'Empty: the default credentials of your AWS CLI.', ...err('awsProfile') };
      return [profile, { name: 'awsRegion', label: 'AWS region (optional)', kind: 'text', value: d.awsRegion, hint: "Like eu-west-1. Empty: the profile's own region.", ...err('awsRegion') }];
    }
    case 'mode':
      return [
        {
          name: 'mode',
          label: 'Mode J.O.B.S opens in',
          kind: 'radio',
          value: d.mode,
          options: [
            { value: 'dev', label: 'Dev: maintenance and development', checked: d.mode === 'dev' },
            { value: 'po', label: 'PO: user story refinement and creation', checked: d.mode === 'po' },
          ],
        },
      ];
    case 'memory':
      return [
        { name: 'recordFiles', label: 'Remember which files I work on', kind: 'checkbox', value: d.recordFiles },
        { name: 'recordGit', label: 'Remember git activity (branches, commits)', kind: 'checkbox', value: d.recordGit },
        { name: 'recordTerminal', label: 'Remember terminal commands', kind: 'checkbox', value: d.recordTerminal },
        { name: 'recordChat', label: 'Remember my chat prompts', kind: 'checkbox', value: d.recordChat },
        { name: 'neverRecordGlobs', label: 'Never record these paths', kind: 'textarea', value: d.neverRecordGlobs, hint: 'One pattern per line.', ...err('neverRecordGlobs') },
        { name: 'pauseHotkey', label: 'Shortcut to pause recording', kind: 'text', value: d.pauseHotkey, ...err('pauseHotkey') },
      ];
    default:
      return [];
  }
}

function actionsFor(s: WizardSnapshot, id: StepId): ActionView[] {
  const missing = (findingId: string) => s.scan.some((f) => f.id === findingId && !f.ok);
  const a = (control: ControlId, kind: ActionView['kind'], extra: Partial<ActionView> = {}): ActionView => ({
    control,
    label: CONTROL_BY_ID.get(control)!.label,
    kind,
    ...extra,
  });
  switch (id) {
    case 'scan':
      return [a('scan', 'secondary', { primary: true })];
    case 'copilot':
      return [
        ...(missing('copilot-chat') ? [a('copilotInstall', 'primary')] : []),
        a('copilotModels', 'secondary'),
        a('copilotTest', missing('copilot-chat') ? 'secondary' : 'primary', { primary: true }),
        a('copilotShape', 'quiet'),
      ];
    case 'setup':
      if (s.guided === true) return [a('handoverStart', 'primary', { primary: true, ...((s.handover?.overview.length ?? 0) === 0 ? { disabled: true } : {}) }), a('manualMode', 'quiet')];
      return [a('setupInspect', 'secondary'), a('setupPreview', 'primary', { primary: true, ...(s.setup ? {} : { disabled: true }) })];
    case 'globalInstructions':
      return [a('instructionsPreview', 'primary', { primary: true }), a('instructionsCheck', 'secondary')];
    case 'github':
      return [
        ...(missing('gh') ? [a('githubInstall', 'primary')] : [a('githubSignIn', 'secondary')]),
        a('scan', 'quiet'),
        a('githubCheck', missing('gh') ? 'secondary' : 'primary', { primary: true }),
      ];
    case 'jira':
      return [a('tokenEnter', s.tokenSaved ? 'secondary' : 'primary'), ...(s.tokenSaved ? [a('tokenClear', 'quiet')] : []), a('jiraPreview', 'primary', { primary: true }), a('jiraTest', 'secondary')];
    case 'confluence':
      return [
        ...(s.drafts.confluenceToken === 'separate' ? [a('confluenceTokenEnter', s.confluenceTokenSaved ? 'secondary' : 'primary'), ...(s.confluenceTokenSaved ? [a('confluenceTokenClear', 'quiet')] : [])] : []),
        a('confluencePreview', 'primary', { primary: true }),
        a('confluenceTest', 'secondary'),
      ];
    case 'itsm':
      return [
        a('itsmSignIn', s.itsm?.signedIn ? 'secondary' : 'primary'),
        a('itsmTest', 'secondary'),
        a('itsmPreview', 'primary', { primary: true }),
        ...(s.itsm?.signedIn ? [a('itsmForget', 'quiet')] : []),
        a('itsmNoUse', 'quiet'),
      ];
    case 'budget':
      if (s.budget?.choice !== 'yes') return [a('budgetYes', 'primary', { primary: true }), a('budgetNoUse', 'secondary')];
      // The page link and Find my budget first; the addresses, the sign-in and the save stay one click away under Details.
      if (!s.budget.details) return [a('budgetFind', 'primary', { primary: true }), a('budgetTest', 'secondary'), a('budgetDetails', 'quiet'), a('budgetNoUse', 'quiet')];
      return [a('budgetFind', 'secondary'), a('budgetSignIn', 'secondary'), a('budgetTest', 'secondary'), a('budgetPreview', 'primary', { primary: true }), a('budgetDetails', 'quiet', { label: 'Hide details' }), a('budgetNoUse', 'quiet')];
    case 'aws': {
      if (s.aws?.choice !== 'yes') return [a('awsYes', 'primary', { primary: true }), a('awsNoUse', 'secondary')];
      const found = s.aws.detected;
      if (!found) return [a('awsDetect', 'primary', { primary: true }), a('awsNoUse', 'quiet')];
      if (!found.installed || found.problem) return [a('awsInstall', 'primary'), a('awsDetect', 'secondary', { primary: true }), a('awsNoUse', 'quiet')];
      return [...(s.aws.ssoExpired ? [a('awsSsoLogin', 'secondary')] : []), a('awsTest', 'secondary'), a('awsPreview', 'primary', { primary: true }), a('awsDetect', 'quiet'), a('awsNoUse', 'quiet')];
    }
    case 'mode':
      return [a('modeRestriction', 'quiet'), a('modePreview', 'primary', { primary: true })];
    case 'memory':
      return [a('memoryPreview', 'primary', { primary: true })];
    case 'verify':
      return [a('verifyAll', 'primary', { primary: true }), a('verifyConnections', 'quiet'), a('verifyHealth', 'quiet'), a('openSettings', 'secondary')];
    default:
      return [];
  }
}

function resultsFor(s: WizardSnapshot, id: StepId): ResultLine[] {
  const out = [...(s.results[id] ?? [])];
  if (id === 'mode' && s.modeRestriction) out.push({ tone: 'info', text: s.modeRestriction });
  return out;
}

const HANDOVER_WILL_DO = [
  'The J.O.B.S Configuration agent opens in a chat named Agentic Setup Wizard and configures everything listed above, one setting at a time. You approve each setting it saves.',
  'It asks you only for what the scan could not find, one question at a time. Your access token is entered in the VS Code password box and never goes through the chat.',
  'When it is done it runs the checks. The last step shows the result for every item.',
];

/** What each step the agent runs through covers, and when it is done. */
const AGENT_WILL_DO: Record<AgentStepId, string> = {
  globalInstructions: 'The agent writes the J.O.B.S rules into the instructions file Copilot Chat reads in every project (you approve it). Done when Copilot loads it.',
  github: 'The agent sets the repository and the GitHub host. Done when gh is signed in and sees the repository.',
  jira: "The agent saves your Jira address and project; you enter the token in VS Code's password box. Done when J.O.B.S reaches Jira with it.",
  confluence: 'The agent saves your Confluence address (and the spaces to look in); the Jira token is used unless Confluence has its own. Done when J.O.B.S reaches Confluence.',
  projects: "Optional. For each project you work on, the agent asks for three links: the Jira board, the GitHub repository and a Confluence page. A project may be on another Jira, GitHub and Confluence (like Beta next to Alpha): J.O.B.S then sends each ticket to its own Jira, works in its own repositories and reads its own Confluence. You enter each new address's token in VS Code's password box. Done when every project's Jira project is known and every address has its token.",
  itsm: "Optional. The agent asks whether you use ServiceNow ITSM; if you do, it saves the instance and you sign in in VS Code's browser. Done when J.O.B.S reads your ITSM records.",
  budget: 'Optional. The agent asks whether you have a developer portal budget; if you do, it asks for the link of the page where you see it, and J.O.B.S opens that page, signs in and finds the budget data. Done when J.O.B.S reads what is left.',
  aws: 'Optional. The agent asks whether you use AWS here; if you do, it maps each profile you use to an environment (which one is prod) and the default. Done when AWS answers who you are in every one (read only).',
  po: 'Optional. The agent asks whether you also refine or create user stories; if you do, it sets the Jira projects PO mode follows. Done when your Jira token sees them.',
  mode: 'The agent asks which mode J.O.B.S opens in, Dev or PO, and saves it.',
  memory: 'Choose what J.O.B.S may remember about your work here on this page (Show what will be written, then save), or tell the agent you keep the defaults.',
  chatPermissions: `How new Copilot Chat sessions start, saved in your user settings. Proposed: ${ALLOW_ALL_MEANS} Or ${INTERACTIVE_MEANS} ${JOBS_SAFETY} Confirm here or in the chat; you can change it per chat at any time.`,
  subagents: `Required. ${NESTED_SUBAGENTS_WHY} Turn it on here, or approve the agent's card: it is saved in your user settings.`,
};

const AGENT_STATUS: Record<AgentState, StepStatus> = { pending: 'todo', done: 'done', skipped: 'skipped', needs: 'needs' };

/** The agent steps of a snapshot, in order; a step it has none for (an older fixture) is pending. */
function agentStepsOf(s: WizardSnapshot): AgentStep[] {
  return AGENT_STEPS.map((id) => s.agentSteps?.find((a) => a.id === id) ?? { id, state: 'pending' as const, reason: '', optional: OPTIONAL_STEPS.has(id) });
}

/** A step the agent runs through: its state from real state, its reason, and "Do it in chat" / "Check this step". Memory keeps its own fields. */
function agentView(base: StepView, a: AgentStep, s: WizardSnapshot): StepView {
  const memory = a.id === 'memory';
  const own: ActionView[] = [];
  if (a.id === 'chatPermissions' && a.state !== 'skipped') {
    own.push({ control: 'chatPermsAllowAll', label: 'Use Allow all', kind: a.state === 'done' ? 'secondary' : 'primary', arg: 'allowAll' });
    own.push({ control: 'chatPermsInteractive', label: 'Use Interactive instead', kind: 'secondary', arg: 'interactive' });
  }
  if (a.id === 'subagents' && a.state !== 'done') own.push({ control: 'subagentsOn', label: 'Turn it on', kind: 'primary' });
  if (a.state !== 'skipped') {
    if (a.state !== 'done') own.push({ control: 'stepInChat', label: a.state === 'needs' ? 'Fix in chat' : 'Do it in chat', kind: a.state === 'needs' ? 'primary' : 'secondary', arg: a.id });
    if (CHECKED_STEPS.has(a.id)) own.push({ control: 'stepCheck', label: 'Check this step', kind: 'secondary', arg: a.id });
  }
  const checking = s.checking === a.id;
  return {
    ...base,
    title: AGENT_STEP_TITLES[a.id],
    status: AGENT_STATUS[a.state],
    ...(checking ? { pill: 'Checking' } : a.state === 'pending' ? { pill: 'Pending' } : {}),
    optional: a.optional,
    ...(REQUIRED_STEPS.has(a.id) ? { required: true } : {}),
    busy: base.busy || checking,
    summary: a.reason,
    found: a.reason ? [{ tone: 'info', text: a.reason }] : [],
    willDo: [AGENT_WILL_DO[a.id]],
    fields: memory ? base.fields : [],
    actions: [...(memory ? base.actions : []), ...own.map((x) => (s.busy ? { ...x, disabled: true } : x))],
    preview: memory ? base.preview : undefined,
  };
}

/** The guided steps, taken from the classic views so the status, the busy mark and the previews stay one thing. the four steps
 * (Scan, Copilot probe, Hand over, Verify); once the scan has run, the steps the agent runs through are Hand over's sub-steps, each with its
 * state, reason and actions. Hand over is done when every sub-step is done or skipped; Verify waits until then. */
function guidedSteps(classic: StepView[], s: WizardSnapshot): StepView[] {
  const act = (control: ControlId, kind: ActionView['kind'], extra: Partial<ActionView> = {}): ActionView => ({ control, label: CONTROL_BY_ID.get(control)!.label, kind, ...extra });
  const agent = agentStepsOf(s);
  const left = stepsLeft(agent);
  const open: GuidedId = s.guidedOpen ?? STEP_IDS[s.currentIndex]!;
  const last = GUIDED_MAIN.length - 1;
  const listed = s.scan.length > 0;
  const subSteps = listed
    ? AGENT_STEPS.map((id, k) => {
        const c = isGuidedOnly(id) ? undefined : classic.find((x) => x.id === id);
        const base: StepView = c
          ? { ...c, number: k + 1, active: open === id, canSkip: false, canBack: false, canContinue: false }
          : { id, number: k + 1, stepIndex: -1, title: AGENT_STEP_TITLES[id], status: 'todo', active: open === id, found: [], willDo: [], fields: [], actions: [], results: [], canSkip: false, canBack: false, canContinue: false, busy: false };
        return agentView(base, agent.find((a) => a.id === id) ?? { id, state: 'pending', reason: '', optional: OPTIONAL_STEPS.has(id) }, s);
      })
    : undefined;
  return GUIDED_MAIN.map((id, i) => {
    const c = classic.find((x) => x.id === id)!;
    const base: StepView = { ...c, number: i + 1, title: GUIDED_TITLES[id] ?? c.title, active: open === id, canSkip: false, canBack: i > 0, canContinue: i < last };
    switch (id) {
      case 'copilot':
        return { ...base, canContinue: proofOf(s, 'copilot-test-request')?.ok === true, actions: [...base.actions, ...(s.busy ? [] : [act('manualMode', 'quiet')])] };
      case 'setup': {
        const chat = s.handover?.chat;
        const handedOver = chat !== undefined && chat !== 'fallback';
        const results: ResultLine[] = [
          ...base.results,
          ...(chat === 'opened' ? [{ tone: 'ok' as Tone, text: 'The Agentic Setup Wizard chat is open and the setup has started.' }] : []),
          ...(chat === 'focused' ? [{ tone: 'ok' as Tone, text: 'The Agentic Setup Wizard chat was already open, so it was brought to the front.' }] : []),
          ...(chat === 'sent' ? [{ tone: 'ok' as Tone, text: 'Sent to the open Agentic Setup Wizard chat.' }] : []),
          ...(chat === 'fallback' ? [{ tone: 'warn' as Tone, text: 'The chat could not be opened. The message is on your clipboard: paste it into a new chat with the J.O.B.S Configuration agent, or use Do it by hand.' }] : []),
        ];
        const view: StepView = { ...base, active: open === 'setup' || isAgentStep(open), willDo: HANDOVER_WILL_DO, fields: [], results, actions: base.actions.map((x) => (s.busy ? { ...x, disabled: true } : x)) };
        if (!subSteps) {
          const names = AGENT_STEPS.map((x) => AGENT_STEP_TITLES[x]).join(', ');
          return { ...view, ask: !handedOver, summary: `${AGENT_STEPS.length} setup steps, listed here after the scan`, willDo: [...HANDOVER_WILL_DO, `After the scan, the ${AGENT_STEPS.length} steps the agent runs through are listed here, each checked as it is finished: ${names}.`] };
        }
        const status: StepStatus = left.length === 0 ? 'done' : base.status === 'needs' || subSteps.some((x) => x.status === 'needs') ? 'needs' : view.active ? 'current' : 'todo';
        return {
          ...view,
          status,
          ...(status !== 'done' && status !== 'needs' && handedOver ? { pill: 'In progress' } : {}),
          ask: !handedOver && left.length > 0,
          summary: progressCount(agent),
          subSteps,
          busy: base.busy || subSteps.some((x) => x.busy),
        };
      }
      case 'verify': {
        const blocked = left.length > 0;
        const found: StepView['found'] = blocked
          ? [{ tone: 'info', text: 'Setup is concluded when every step of Hand over is Done or Skipped. Still to do:' }, ...left.map((l) => ({ tone: 'info' as Tone, text: `${AGENT_STEP_TITLES[l.id]}: ${l.state === 'needs' ? 'needs you. ' : ''}${l.reason || 'pending.'}` }))]
          : base.found;
        return {
          ...base,
          found,
          busy: base.busy && s.checking === undefined,
          ...(blocked && !s.setupComplete ? { summary: `${left.length} step${left.length === 1 ? '' : 's'} left` } : {}),
          canContinue: false,
          actions: [act('verifyAll', 'primary', { primary: true, ...(s.busy || blocked ? { disabled: true } : {}) }), act('openSettings', 'secondary', s.busy ? { disabled: true } : {})],
        };
      }
      default:
        return base;
    }
  });
}

export function buildWizardView(s: WizardSnapshot): WizardView {
  const busy = s.busy;
  const classic: StepView[] = STEP_IDS.map((id, index) => ({
    id,
    number: index + 1,
    stepIndex: index,
    title: STEP_TITLES[id],
    status: statusOf(s, id),
    active: index === s.currentIndex,
    found: found(s, id),
    willDo: WILL_DO[id],
    fields: fieldsFor(s, id),
    actions: actionsFor(s, id).map((x) => (busy ? { ...x, disabled: true } : x)),
    results: resultsFor(s, id),
    preview: s.preview?.step === id ? s.preview : undefined,
    proofs: id === 'verify' ? s.verifyRows : undefined,
    canSkip: SKIPPABLE.includes(id),
    canBack: index > 0,
    canContinue: index < STEP_IDS.length - 1,
    busy: busy?.step === id,
  }));
  const steps = s.guided === true ? guidedSteps(classic, s) : classic;
  // A sub-step that needs you is named before the Hand over step that holds it.
  const needs = steps.flatMap((x) => (x.subSteps ? [...x.subSteps, x] : [x])).filter((x) => x.status === 'needs');
  const failing = (s.verifyRows ?? []).some((r) => r.tone === 'fail');
  let orb: WizardView['orb'];
  let headline: string;
  if (busy) {
    orb = { state: 'working', label: 'Working' };
    headline = busy.text;
  } else if (s.setupComplete) {
    orb = { state: 'idle', label: 'Setup complete' };
    headline = 'Setup is complete.';
  } else if (failing) {
    orb = { state: 'degraded', label: 'A check failed' };
    headline = 'A check did not pass. The failing row says what to do.';
  } else if (needs.length > 0) {
    orb = { state: 'needs-decision', label: 'Needs you' };
    headline = `${needs[0]!.title} needs you.`;
  } else if (s.guided === true && s.handover?.chat !== undefined && s.handover.chat !== 'fallback' && stepsLeft(agentStepsOf(s)).length > 0) {
    orb = { state: 'idle', label: 'In progress' };
    headline = `Still to do: ${stepsLeft(agentStepsOf(s)).map((l) => AGENT_STEP_TITLES[l.id]).join(', ')}.`;
  } else {
    orb = { state: 'idle', label: 'Ready' };
    headline = 'Anything already on this machine is adopted. Nothing is copied off it.';
  }
  return { steps, orb, headline, busyText: busy?.text, complete: s.setupComplete, guided: s.guided === true, canGoGuided: s.guided === false, ...(s.notices ? { notices: s.notices } : {}) };
}

export function proofToResult(p: ProofResult): ResultLine {
  return p.ok
    ? { tone: 'ok', text: `${p.label}: ${plain(p.detail)}` }
    : { tone: 'fail', text: `${p.label} did not pass. ${plain(p.detail)}`, next: NEXT_FOR_FAILURE[p.stepId] };
}

export function nextForFailure(id: StepId): string {
  return NEXT_FOR_FAILURE[id];
}

export const DEFAULT_DRAFTS: Drafts = {
  preferences: '',
  repo: '',
  jiraUrl: '',
  confluenceUrl: '',
  confluenceToken: 'same',
  confluenceAllowWrite: false,
  confluenceSpaces: '',
  projectKey: '',
  itsmUrl: '',
  itsmMapping: '',
  itsmRoutingRules: '',
  budgetUrl: '',
  budgetPath: '',
  budgetTokenUrl: '',
  budgetClientId: '',
  budgetLoginPath: '/',
  budgetLink: '',
  awsProfile: '',
  awsRegion: '',
  mode: 'dev',
  setupIgnore: true,
  recordFiles: true,
  recordGit: true,
  recordTerminal: true,
  recordChat: true,
  neverRecordGlobs: '**/.env\n**/secrets/**\n**/node_modules/**',
  pauseHotkey: 'ctrl+alt+p',
};
