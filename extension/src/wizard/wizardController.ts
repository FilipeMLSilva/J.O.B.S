// The wizard's brain between the page and the engine (A5 wizard UI). `vscode`-free:
// it takes the engine, a secret vault, an fs seam and a small host (links,
// terminal, settings) so every rule below is unit-tested without an editor.
//
// The page speaks only in these messages, none of which can carry a secret out:
//   page -> host   ready | draft | control | confirm | cancel
//   host -> page   view (finished markup, nothing else)
//
// Rules this file enforces, on top of the engine's own:
//  - A control that writes (instructions file, the Jira / Confluence / ITSM / portal settings, mode and memory settings)
//    never writes when clicked. It builds a preview (path plus exactly what will be
//    written) and waits. Only a `confirm` naming that preview, once, with the
//    fields unchanged since, writes. Anything else writes nothing.
//  - The access token is typed into VS Code's own password box on the host side and
//    kept in SecretStorage, under the very keys the editor's Jira and Confluence clients
//    read (jira/credentials.ts, confluence/credentials.ts). The page learns only "saved" or "not saved".

import { readProjects } from '../projects/projects.js';
import { missingProjectTokens } from './guidedSteps.js';
import { randomUUID } from 'node:crypto';
import { STEP_IDS, stepIdOf, type ExecMode, type ProofResult, type StepId } from './types.js';
import type { FsPort, SecretVaultPort } from './ports.js';
import { adoptedCount } from './scanStep.js';
import { adoptedSummary } from '../roster/atlassian.js';
import { unregisteredText, writeErrorText, type SettingsStore } from './settingsModel.js';
import { WizardEngine, type ActionControl, type WizardPaths } from './engine.js';
import { CancelledError, DEFAULT_MCP_TIMEOUTS } from './mcpStages.js';
import { INSTRUCTIONS_FILENAME } from './globalInstructionsStep.js';
import { describeGh, GH_LOGIN_COMMAND } from './ghStatus.js';
import { installCommand } from './toolResolver.js';
import { TOKEN_INPUT_ID } from './atlassianStep.js';
import { CONFLUENCE_SECRET_KEY, LEGACY_WIZARD_CONFLUENCE_SECRET_KEY } from '../confluence/credentials.js';
import type { ConfluenceProofOutcome } from '../confluence/wizardStep.js';
import { migrateLegacyConnector, migrationText } from './legacyConnector.js';
import { BUDGET_CLIENT_ID_SETTING, BUDGET_ENABLED_SETTING, BUDGET_LOGIN_PATH_SETTING, BUDGET_PATH_SETTING, BUDGET_QUESTION, BUDGET_TOKEN_URL_SETTING, BUDGET_URL_SETTING, budgetChoiceFrom, budgetLinkFrom, discoveryLines, discoverySettings, type BudgetChoice, type BudgetWizardPort } from './budgetStep.js';
import { budgetPathIsPage, splitPageLink } from '../budget/portalDiscovery.js';
import { AWS_DEFAULT_FIELD, AWS_ENABLED_SETTING, AWS_PROFILE_SETTING, AWS_QUESTION, AWS_REGION_SETTING, AWS_ROW_FIELD, awsChoiceFrom, awsMappingFrom, awsRowErrors, awsRowsFor, proposedDefaultEnv, proposedProfile, savedAwsEnvsText, type AwsStepState, type AwsWizardPort } from './awsStep.js';
import { AWS_DEFAULT_PROFILE_SETTING, AWS_PROFILES_SETTING, awsAccountMismatch, awsEnvsFrom, guessAwsProd } from '../aws/profiles.js';
import { ssoLoginCommand, validateAwsProfile, validateAwsRegion } from '../aws/readOnly.js';
import { AWS_INSTALL_URL, type AwsIdentity } from '../aws/cli.js';
import { DEFAULT_MEMORY_SETTINGS, describeMemorySettings, memorySettingsFrom, type MemorySettings } from './memoryStep.js';
import { draftFill, pickedValue, planWrites } from './setupProposal.js';
import { verifyPassed } from './methods.js';
import {
  CONTROL_BY_ID,
  DEFAULT_DRAFTS,
  SKIPPABLE,
  buildWizardView,
  nextForFailure,
  parseGlobs,
  plain,
  proofToResult,
  suggestConfluenceUrl,
  validateGlobs,
  validateHotkey,
  validatePreferences,
  validateProjectKey,
  JIRA_PROJECT_KEY_SETTING,
  JIRA_URL_SETTING,
  CONFLUENCE_URL_SETTING,
  CONFLUENCE_SPACES_SETTING,
  CONFLUENCE_ALLOW_WRITE_SETTING,
  parseSpaces,
  validateSpaces,
  storedProjectKey,
  validateRepo,
  validateUrl,
  GUIDED_IDS,
  STEP_TITLES,
  type Drafts,
  type PreviewSnapshot,
  type ResultLine,
  type SetupView,
  type VerifyRow,
  type WizardSnapshot,
  type WizardView,
} from './wizardModel.js';
import { renderWizardBody } from './wizardRender.js';
import { deduceMapping, formatMapping, ITSM_ENABLED_SETTING, ITSM_MAPPING_SETTING, ITSM_ROUTING_RULES_SETTING, mappingFromSetting, mappingSetting, parseMapping, SNOW_URL_SETTING, type ItsmWizardPort } from './itsmStep.js';
import { buildOverview, fixPrompt, handOver, remainingPrompt, setupPrompt, stepPrompt, type HandoverOutcome, type HandoverPorts } from './handover.js';
import type { VerifyItem } from './setupHub.js';
import { AGENT_STEP_TITLES, AGENT_STEPS, CHECKED_STEPS, REQUIRED_STEPS, agentStepOf, agentSteps, GUIDED_MAIN, GUIDED_ORDER, isAgentStep, stepsOfSetting, isGuidedOnly, progressText, stepFingerprint, stepsLeft, type AgentStep, type AgentStepId, type GuidedFacts, type GuidedId, type GuidedOnlyId, type StepCheck } from './guidedSteps.js';
import { applyChatPermissions, chatPermissionsChoiceOf, type ChatPermissionsChoice } from './chatPermissionsStep.js';
import { applyNestedSubagents, proveNestedSubagents } from './nestedSubagentsStep.js';
import { NoticeCards, type NoticeCardsPorts } from './noticeCards.js';

/** The Jira projects PO mode follows. */
const PO_PROJECTS_SETTING = 'jobs.po.projects';

// The vault keeps a token under `jobs.secret.<id>` (vscodePorts.ts), so these ids ARE the keys the editor's clients read: the Jira token is
// `jobs.secret.atlassian-token` (JIRA_PAT_SECRET_KEY), Confluence's own `jobs.secret.confluence-token` (CONFLUENCE_SECRET_KEY). "Same token as Jira"
// stores nothing for Confluence: its credential chain falls back to the Jira token (confluence/credentials.ts).
export const TOKEN_ID = TOKEN_INPUT_ID;
export const CONFLUENCE_TOKEN_ID = CONFLUENCE_SECRET_KEY.replace(/^jobs\.secret\./, '');
/** Where wizards up to 2.4.2 kept a separate Confluence token. Still read (the chain does too); cleared with the new one. */
export const LEGACY_CONFLUENCE_TOKEN_ID = LEGACY_WIZARD_CONFLUENCE_SECRET_KEY.replace(/^jobs\.secret\./, '');
const TOKEN_DESCRIPTION = 'Jira personal access token (also used for Confluence unless you enter a separate one)';
const CONFLUENCE_TOKEN_DESCRIPTION = 'Confluence personal access token';

const LINKS = {
  githubInstall: 'https://cli.github.com/',
} as const;

export interface WizardHost {
  /** Delivers finished markup to the page. */
  post(message: { type: 'view'; html: string }): void;
  openLink(url: string): void;
  runInTerminal(name: string, command: string): void;
  installCopilotChat(): Promise<void>;
  openSettings(): void;
}

export interface WizardControllerOptions {
  engine: WizardEngine;
  vault: SecretVaultPort;
  fs: FsPort;
  paths: WizardPaths;
  host: WizardHost;
  /** The `jobs.*` settings store: keeps the Jira project key after the session, and pre-fills it. Optional so existing callers stand. */
  settings?: SettingsStore;
  /** Tests only: the longest any action may hold the page, in ms. Default: the connect stages added up plus a margin. */
  watchdogMs?: number;
  /** Fires when Verify passes: setup is marked completed. */
  onSetupCompleted?: () => void;
  /** Show the guided steps (the production panel does). Absent: the classic nine, as before. */
  guided?: boolean;
  /** How "Set it up in chat" and "Fix in chat" reach the Setup agent's chat. Absent: the button says the chat is not available. */
  chat?: HandoverPorts;
  /** B2c: the ITSM step's sign-in and test read. Absent (a host without ServiceNow): the step says it is not available and Verify does not check it. */
  itsm?: ItsmWizardPort;
  /** The Budget portal step's sign-in and test read. Absent: the step says it is not available and Verify does not check it. */
  budget?: BudgetWizardPort;
  /** The AWS step's look for the AWS CLI and its proof of a profile. Absent: the step says it is not available and Verify does not check it. */
  aws?: AwsWizardPort;
  /** After the setup is applied, the validation environments are scanned (J.O.B.S: Scan testing). Absent: not offered. */
  scanTesting?: () => void;
  /** M7: the "I notice" cards on the Setup screen (the roster's repositories and the per-repository memory, the modal, the store, the configurator chat). Absent: no cards. */
  notices?: NoticeCardsPorts;
}

interface PendingPreview {
  snapshot: PreviewSnapshot;
  /** What the fields said when the preview was built. A change cancels the preview. */
  fingerprint: string;
  apply: () => Promise<ResultLine[]>;
  /** Steps to mark finished once the write has happened. */
  finishes?: StepId;
}

const DRAFT_KEYS = Object.keys(DEFAULT_DRAFTS) as (keyof Drafts)[];

/** The longest the machine inspection may hold the page (gh, git and one Jira round trip). */
const SETUP_MAX_MS = 60_000;

function plainError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/must run before|to have run first/.test(message)) return 'An earlier step on this page has to be finished first.';
  return message;
}

export class WizardController {
  private readonly o: WizardControllerOptions;
  private drafts: Drafts = { ...DEFAULT_DRAFTS };
  private errors: Record<string, string> = {};
  private results: Partial<Record<StepId, ResultLine[]>> = {};
  private skipped = new Set<StepId>();
  private finished = new Set<StepId>();
  private pending: PendingPreview | undefined;
  private busy: { step: StepId; text: string } | undefined;
  private abort: AbortController | undefined;
  private tokenSaved = false;
  private confluenceTokenSaved = false;
  /** The Jira and Confluence hosts of `jobs.projects` that have no token yet. */
  private projectTokensMissing: string[] = [];
  /** Which vault id holds Confluence's own token (the current one, or the one older wizards used); undefined: none, the Jira token is used. */
  private confluenceTokenId: string | undefined;
  private modeRestriction: string | undefined;
  private copilotModels: string[] | undefined;
  private verifyRows: VerifyRow[] | undefined;
  private setupComplete = false;
  private planned = false;
  private started = false;
  private guided: boolean | undefined;
  private handoverChat: HandoverOutcome['how'] | undefined;
  /** B2c: the ITSM step. */
  private itsmState: { signedIn: boolean; test?: { ok: boolean; text: string }; groups: string[] } = { signedIn: false, groups: [] };
  /** The Budget portal step: the answer to its question, and the last test read. */
  private budgetState: { choice: BudgetChoice; test?: { ok: boolean; text: string }; details?: boolean } = { choice: 'ask' };
  /** The AWS step: the answer to its question, the CLI found, and the last proof. */
  private awsState: AwsStepState = { choice: 'ask' };
  /** guided: the steps the person declined (recorded through the Setup agent's skip), the last check of each step, and whether the mode
   * and memory files exist. The guided view derives every agent step's state from these and the settings (guidedSteps.ts). */
  private agentSkips = new Set<AgentStepId>();
  private checks: Partial<Record<AgentStepId, StepCheck>> = {};
  private savedFiles = { mode: false, memory: false };
  /** guided: the open row when it is not one of STEP_IDS (PO mode). */
  private guidedOpen: GuidedOnlyId | undefined;
  /** guided: the automatic sub-step checks. The steps waiting for one (and those to check even when their state does not ask), the run
   * going through them, the sub-step being checked, the fingerprints last seen (a change since starts a step's check by itself), and each
   * step's last result with the settings it ran on (jobsSetupVerify reuses a fresh one). */
  private autoQueue = new Set<AgentStepId>();
  private autoForced = new Set<AgentStepId>();
  private autoDrain: Promise<void> | undefined;
  private checking: AgentStepId | undefined;
  private seenFp: Partial<Record<AgentStepId, string>> | undefined;
  private lastProof: Partial<Record<AgentStepId, { proof: ProofResult; fp: string }>> = {};
  private idleWaiters: (() => void)[] = [];
  /** M7: the "I notice" cards. Scanned when the page is ready and on Detect again; the acts are handled in `onNotice`. */
  private readonly noticeCards: NoticeCards | undefined;

  constructor(options: WizardControllerOptions) {
    this.o = options;
    this.guided = options.guided;
    this.noticeCards = options.notices ? new NoticeCards(options.notices) : undefined;
    const saved = options.settings ? storedProjectKey(options.settings.read(JIRA_PROJECT_KEY_SETTING).value) : '';
    if (saved) this.drafts = { ...this.drafts, projectKey: saved };
    if (options.settings) {
      const text = (k: string): string => {
        const v = options.settings!.read(k).value;
        return typeof v === 'string' ? v.trim() : '';
      };
      const saved = mappingFromSetting(options.settings.read(ITSM_MAPPING_SETTING).value);
      this.drafts = {
        ...this.drafts,
        itsmUrl: text(SNOW_URL_SETTING),
        itsmMapping: formatMapping(Object.entries(saved).map(([group, v]) => ({ group, project: v.project ?? '', repos: v.repos ?? [], deduced: false }))),
        itsmRoutingRules: text(ITSM_ROUTING_RULES_SETTING),
        // What the Jira, Confluence and Budget portal steps saved before.
        jiraUrl: text(JIRA_URL_SETTING),
        confluenceUrl: text(CONFLUENCE_URL_SETTING),
        confluenceSpaces: this.savedSpaces().join(', '),
        budgetUrl: text(BUDGET_URL_SETTING),
        budgetPath: text(BUDGET_PATH_SETTING),
        budgetTokenUrl: text(BUDGET_TOKEN_URL_SETTING),
        budgetClientId: text(BUDGET_CLIENT_ID_SETTING),
        budgetLoginPath: text(BUDGET_LOGIN_PATH_SETTING) || DEFAULT_DRAFTS.budgetLoginPath,
        budgetLink: budgetLinkFrom(text(BUDGET_URL_SETTING), text(BUDGET_LOGIN_PATH_SETTING)),
        awsProfile: text(AWS_PROFILE_SETTING),
        awsRegion: text(AWS_REGION_SETTING),
        repo: this.drafts.repo || text('jobs.repo'),
      };
      this.budgetState = { choice: budgetChoiceFrom(options.settings.read(BUDGET_ENABLED_SETTING).value, options.settings.read(BUDGET_URL_SETTING).value) };
      this.awsState = { choice: awsChoiceFrom(options.settings.read(AWS_ENABLED_SETTING)) };
    }
    if (options.settings?.read(CONFLUENCE_ALLOW_WRITE_SETTING).value === true) this.drafts = { ...this.drafts, confluenceAllowWrite: true }; // the Settings page may already allow it: the wizard does not turn it off unasked
  }

  // --- Views -----------------------------------------------------------------

  snapshot(): WizardSnapshot {
    const { engine, paths } = this.o;
    return {
      currentIndex: engine.currentIndex,
      scan: engine.lastScanResult,
      proofs: engine.lastProofs,
      skipped: [...this.skipped],
      finished: [...this.finished],
      results: this.results,
      drafts: this.drafts,
      errors: this.errors,
      preview: this.pending?.snapshot,
      setup: this.setupView(),
      tokenSaved: this.tokenSaved,
      confluenceTokenSaved: this.confluenceTokenSaved,
      busy: this.busy,
      modeRestriction: this.modeRestriction,
      copilotModels: this.copilotModels,
      verifyRows: this.verifyRows,
      setupComplete: this.setupComplete,
      ...(this.noticeCards ? { notices: this.noticeCards.state() } : {}),
      ...(this.o.itsm ? { itsm: this.itsmState } : {}),
      ...(this.o.budget ? { budget: this.budgetState } : {}),
      ...(this.o.aws ? { aws: this.awsState } : {}),
      ...(this.guided === undefined ? {} : { guided: this.guided }),
      ...(this.guided === true ? { handover: { overview: this.overview(), ...(this.handoverChat ? { chat: this.handoverChat } : {}) }, agentSteps: this.agentSteps(), ...(this.guidedOpen ? { guidedOpen: this.guidedOpen } : {}), ...(this.checking ? { checking: this.checking } : {}) } : {}),
      paths: { mcpConfig: paths.mcpConfigPath, modeSettings: paths.modeSettingsPath, memorySettings: paths.memorySettingsPath },
    };
  }

  /** The Setup proposal step as the page shows it; absent until the machine was looked at. */
  private setupView(): SetupView | undefined {
    const p = this.o.engine.lastSetupProposal;
    const f = this.o.engine.lastSetupFacts;
    if (!p || !f) return undefined;
    return {
      summary: p.summary,
      rows: p.choices.map((c) => ({ label: c.label, value: pickedValue(p, c.id) ?? '', reason: c.picked >= 0 ? c.candidates[c.picked]!.reason : '', by: c.by })),
      ignore: p.ignore.map((i) => ({ label: i.label, pattern: i.pattern, evidence: i.evidence })),
      notes: p.notes,
      ...(p.degraded ? { degraded: p.degraded } : {}),
      writes: planWrites(p, f.settings, { ignore: this.drafts.setupIgnore }).length,
    };
  }

  /** The plain-language list of what the agent will configure, from the scan and the proposal. Empty until the machine was looked at. */
  private overview(): string[] {
    const { engine } = this.o;
    if (!engine.lastSetupProposal || !engine.lastSetupFacts) return [];
    return buildOverview(engine.lastScanResult, this.copilotModels, engine.lastSetupProposal, engine.lastSetupFacts);
  }

  /** The scan's findings as the guideline section the Setup agent reads. */
  guideline(): string {
    const o = this.overview();
    const itsm = this.itsmGuideline();
    return ['What the setup scan found:', ...(o.length ? o.map((l) => `- ${l}`) : ['- (the machine was not looked at yet)']), ...this.confluenceGuideline(), ...itsm, ...this.budgetGuideline(), ...this.awsGuideline(), ...this.poGuideline()].join('\n');
  }

  /** The Setup agent's view of the Confluence step: the address saved, or the one proposed from Jira. No secret is in it. */
  private confluenceGuideline(): string[] {
    const saved = this.savedText(CONFLUENCE_URL_SETTING);
    const jira = this.savedText(JIRA_URL_SETTING) || this.drafts.jiraUrl.trim();
    const proposed = this.drafts.confluenceUrl.trim() || suggestConfluenceUrl(jira);
    return [
      'Confluence:',
      saved ? `- address saved: ${saved}` : proposed ? `- no address saved; propose ${proposed} (from the Jira address or the old connector) and save it as jobs.confluence.url once the person agrees` : '- no address yet: ask for it (with any context path, such as /confluence)',
      `- token: ${this.confluenceTokenSaved ? 'its own Confluence token is stored' : 'none of its own; the Jira token is used (ask for a separate one only on a server where Confluence refuses the Jira token)'}`,
    ];
  }

  /** The Setup agent's view of PO mode: what it follows now, and a proposal from the Jira project when it follows nothing. */
  private poGuideline(): string[] {
    const raw = this.o.settings?.read(PO_PROJECTS_SETTING).value;
    const projects = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
    const jiraKey = this.jiraTarget().projectKey;
    const mode = this.o.settings?.read('jobs.po.lifecycle.mode').value;
    return [
      'PO mode (refining and creating user stories):',
      projects.length
        ? `- follows the Jira projects: ${projects.join(', ')}`
        : `- follows no Jira project yet: ask whether the person also works as a product owner; if yes, ask which projects${jiraKey ? ` (propose ${jiraKey}, the Jira project of this setup)` : ''}`,
      `- refinement is marked with ${mode === 'statuses' ? 'Jira statuses' : 'labels'} (jobs.po.lifecycle.mode)`,
      `- opens in: ${this.drafts.mode === 'po' ? 'PO' : 'Dev'} mode (key "mode")`,
    ];
  }

  /** The Setup agent's mode: the Mode step's own write (the agent's tool card was the approval). */
  async setModeForAgent(mode: 'dev' | 'po'): Promise<string> {
    this.drafts.mode = mode;
    this.o.engine.setMode(mode);
    await this.o.engine.persistMode();
    this.finished.add('mode');
    this.render();
    return `Saved. J.O.B.S will open in ${mode === 'po' ? 'PO' : 'Dev'} mode.`;
  }

  /** The Setup agent's Memory & privacy choices: the Memory step's own write (the agent's tool card, which showed them, was the approval). */
  async setMemoryForAgent(settings: MemorySettings): Promise<string> {
    const { engine } = this.o;
    engine.setMemorySettings(settings);
    await engine.persistMemorySettings();
    this.drafts = {
      ...this.drafts,
      recordFiles: settings.recordFiles,
      recordGit: settings.recordGit,
      recordTerminal: settings.recordTerminal,
      recordChat: settings.recordChat,
      neverRecordGlobs: settings.neverRecordGlobs.join('\n'),
      pauseHotkey: settings.pauseHotkey,
    };
    this.agentSkips.delete('memory');
    this.skipped.delete('memory');
    this.finished.add('memory');
    this.render();
    return ['Saved your memory and privacy choices:', ...describeMemorySettings(settings).map((l) => `- ${l}`)].join('\n');
  }

  /** The Memory & privacy choices as the Setup agent reads them: the saved file's when there is one, else the wizard's (the defaults). */
  async memoryForAgent(): Promise<{ settings: MemorySettings; saved: boolean }> {
    const path = this.o.paths.memorySettingsPath;
    if (await this.o.fs.exists(path).catch(() => false)) {
      const parsed = await this.o.fs.readFile(path).then((t) => memorySettingsFrom(JSON.parse(t) as unknown)).catch(() => undefined);
      if (parsed?.ok) return { settings: parsed.settings, saved: true };
    }
    return { settings: this.o.engine.currentMemorySettings, saved: this.finished.has('memory') };
  }

  /** Verify's PO mode row: each project PO mode follows must be visible to the Jira token. No row when it follows none (not a PO). */
  private async provePo(): Promise<ProofResult | undefined> {
    const raw = this.o.settings?.read(PO_PROJECTS_SETTING).value;
    const projects = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
    if (!projects.length) return undefined;
    const url = this.jiraTarget().url;
    if (!url || !this.tokenSaved) return { stepId: 'mode', proofId: 'po-projects', label: 'PO mode', ok: false, detail: 'Jira is not set up yet, so the PO projects cannot be checked' };
    return this.o.engine.provePoProjects(url, projects);
  }

  /** The Setup agent's view of the Budget portal step. */
  private budgetGuideline(): string[] {
    if (!this.o.budget) return [];
    const c = this.budgetState.choice;
    return [
      'Budget portal (developer portal budget):',
      c === 'no'
        ? '- the person has no developer portal budget (jobs.budget.portal.enabled is false): skip it'
        : c === 'yes'
          ? `- set up: ${this.savedText(BUDGET_URL_SETTING) || '(address not saved yet)'}; to find the budget data, ask for the link of the page where the person sees their budget and apply it with jobsSetupApply key "budgetPage" (J.O.B.S opens it, signs in and saves the addresses it finds). A page link is never a reason to skip`
          : `- not asked yet: ask "${BUDGET_QUESTION}"; after a yes, ask for the link of the page where the person sees their budget (jobsSetupApply key "budgetPage")`,
    ];
  }

  /** The Setup agent's view of the AWS step: the answer, the CLI and the profiles the wizard found (names only, no secret). */
  private awsGuideline(): string[] {
    if (!this.o.aws) return [];
    const c = this.awsState.choice;
    const d = this.awsState.detected;
    const lines = [
      'AWS (read only, through the person\'s own AWS CLI):',
      c === 'no'
        ? "- the person does not use AWS here (jobs.aws.enabled is false): skip it"
        : c === 'yes'
          ? (() => {
              const envs = savedAwsEnvsText(this.o.settings?.read(AWS_PROFILES_SETTING).value, this.o.settings?.read(AWS_DEFAULT_PROFILE_SETTING).value);
              return envs ? `- on, environments (jobs.aws.profiles): ${envs}` : `- on: profile ${this.savedText(AWS_PROFILE_SETTING) || '(default credentials)'}, region ${this.savedText(AWS_REGION_SETTING) || "(the profile's own)"}`;
            })()
          : `- not asked yet: ask "${AWS_QUESTION}"`,
    ];
    if (d && !d.installed) lines.push('- the AWS CLI is not installed: tell the person to install version 2 (https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) or to say they do not use AWS');
    else if (d?.problem) lines.push(`- the AWS CLI cannot be used: ${d.problem}`);
    else if (d) lines.push(d.profiles.length ? `- the profiles on this machine: ${d.profiles.join(', ')}. Ask which ones J.O.B.S may use, the environment name of each (like non-prod or prod) and which is production; propose ${d.profiles.filter((p) => guessAwsProd(p)).join(', ') || 'none'} as prod from the names` : '- no profile is configured on this machine (the person runs aws configure sso in a terminal)');
    else lines.push('- the profiles were not looked at yet: ask the person which profile (aws configure list-profiles lists them)');
    if (this.awsState.ssoExpired) lines.push(`- the SSO sign-in has expired: the person runs ${ssoLoginCommand((this.awsState.ssoProfile ?? this.drafts.awsProfile).trim() || undefined)} in a terminal`);
    return lines;
  }

  /** The Setup agent's instructions tool: the same plan and write as the Global instructions step (the agent's tool card was the approval). */
  async writeInstructionsForAgent(): Promise<string> {
    const { engine } = this.o;
    const { filePath, plan } = await engine.planInstructions({ userPreferences: this.drafts.preferences });
    this.planned = true;
    // Its check runs by itself after (the file is no setting, so no change event starts it).
    if (plan.unchanged) {
      void this.autoCheck(['globalInstructions'], true);
      return `${INSTRUCTIONS_FILENAME} is already up to date at ${filePath}.`;
    }
    const written = await engine.approveInstructions(true);
    void this.autoCheck(['globalInstructions'], true);
    return written.written ? `Wrote ${INSTRUCTIONS_FILENAME} at ${filePath}.` : `Nothing was written: ${written.reason ?? 'no change needed'}.`;
  }

  /** The Verify tool of the Setup agent: the same proof run as the Verify step, one verdict per item. */
  async verifyForAgent(): Promise<VerifyItem[]> {
    await this.autoDrain;
    if (!this.busy) {
      this.goToStep('verify');
      await this.run('verify', 'Running every check again', (ctl) => this.doVerify('all', ctl));
    }
    return (this.verifyRows ?? []).map((r) => ({ label: r.label, verdict: r.tone, detail: r.detail }));
  }

  /** The Setup agent's jobsSetupVerify. With a `step`, that one step's check (the same proof Verify runs for it); without, the whole run,
   * which in the guided setup waits until every step is done or skipped (a string says what is still to do). */
  async verifyStepForAgent(step?: string): Promise<VerifyItem[] | string> {
    if (step !== undefined && step !== '') {
      const id = agentStepOf(step);
      if (!id) return `Refused: "${step}" is not a setup step. The steps are: ${GUIDED_ORDER.filter(isAgentStep).join(', ')}.`;
      if (id === 'mode' || id === 'memory' || id === 'chatPermissions') return `${AGENT_STEP_TITLES[id]} has no check: it is done once its choice is saved.`;
      // A check that ran by itself on these very settings is the answer; one still running is waited for.
      await this.autoDrain;
      await this.refreshTokens();
      const recent = this.lastProof[id];
      // Only a PASS is reused. A failure is always
      // checked again, since a sign-in changes no setting and so never changes the fingerprint.
      if (recent && recent.proof.ok && recent.fp === stepFingerprint(id, this.facts()) && !this.agentSkips.has(id)) return [{ label: recent.proof.label, verdict: 'pass', detail: plain(recent.proof.detail) }];
      if (this.busy) return 'The wizard is busy with another check. Try again in a moment.';
      const p = await this.checkStepNow(id);
      return p ? [{ label: p.label, verdict: p.ok ? 'pass' : 'fail', detail: plain(p.detail) }] : `${AGENT_STEP_TITLES[id]}: nothing to check (it is off or not set up).`;
    }
    const left = this.guided === true ? stepsLeft(this.agentSteps()) : [];
    if (left.length > 0) return `Not concluded yet, so the final Verify did not run. Still to do: ${left.map((l) => AGENT_STEP_TITLES[l.id]).join(', ')}. Go through them in order (check each with jobsSetupVerify and its step), or record a skip with jobsSetupApply key "skip" when the person declines one.`;
    return this.verifyForAgent();
  }

  /** Chat permissions: the person's choice (the agent's card, or this page's button), written to `chat.permissions.default` at user scope. */
  async setChatPermissions(choice: ChatPermissionsChoice): Promise<string> {
    const settings = this.o.settings;
    if (!settings) return 'The chat permissions could not be saved here: open J.O.B.S: Setup Wizard in VS Code.';
    const out = await applyChatPermissions(settings, choice);
    this.agentSkips.delete('chatPermissions');
    this.render();
    return out;
  }

  /** Nested sub-agents (required): `chat.subagents.allowInvocationsFromSubagents` written on at user scope (this page's button, or the agent's card). */
  async setNestedSubagents(): Promise<string> {
    const settings = this.o.settings;
    if (!settings) return 'Nested sub-agents could not be turned on here: open J.O.B.S: Setup Wizard in VS Code.';
    const out = await applyNestedSubagents(settings);
    if (this.verifyRows) this.verifyRows = this.verifyRows.map((r) => (r.fixControl?.control === 'subagentsOn' ? { ...r, ...rowOf(proveNestedSubagents(settings)) } : r));
    this.render();
    return out;
  }

  /** The Setup agent's skip: the person declined a step. Recorded for this wizard session; checking the step again clears it. */
  skipForAgent(name: string): string {
    const id = agentStepOf(name);
    if (!id) return `Refused: "${name}" is not a setup step. The steps are: ${GUIDED_ORDER.filter(isAgentStep).join(', ')}. Nothing was recorded.`;
    if (REQUIRED_STEPS.has(id)) return `Refused: ${AGENT_STEP_TITLES[id]} is required and cannot be skipped. Nothing was recorded.`;
    this.agentSkips.add(id);
    if (!isGuidedOnly(id)) this.skipped.add(id);
    this.render();
    return `Recorded: ${AGENT_STEP_TITLES[id]} is skipped.`;
  }

  /** The guided step list, in order, with each step's state, as the Setup agent reads it. */
  progressForAgent(): string {
    return progressText(this.agentSteps());
  }

  /** Something changed outside the page (a setting, a token, a sign-in): read it again and redraw. Each sub-step whose settings, secret
   * or sign-in changed (`changedKeys`: the settings the panel saw change) and is ready for its check gets it by itself (`autoCheck`). */
  async refreshFromOutside(changedKeys: readonly string[] = []): Promise<void> {
    await this.refreshTokens();
    const signedIn = await this.o.itsm?.signedIn().catch(() => false);
    if (signedIn !== undefined) this.itsmState = { ...this.itsmState, signedIn };
    if (this.o.settings) {
      const budget = budgetChoiceFrom(this.o.settings.read(BUDGET_ENABLED_SETTING).value, this.o.settings.read(BUDGET_URL_SETTING).value);
      if (budget !== 'ask') this.budgetState = { ...this.budgetState, choice: budget };
      const aws = awsChoiceFrom(this.o.settings.read(AWS_ENABLED_SETTING));
      if (aws !== 'ask') this.awsState = { ...this.awsState, choice: aws };
    }
    await this.refreshSavedFiles();
    const changed = new Set<AgentStepId>([...this.changedSteps(), ...changedKeys.flatMap(stepsOfSetting)]);
    this.safeRender();
    await this.autoCheck(changed);
  }

  /** The steps whose settings, secrets or sign-in changed since J.O.B.S last looked. The first look only takes note. */
  private changedSteps(): AgentStepId[] {
    const f = this.facts();
    const now: Partial<Record<AgentStepId, string>> = {};
    for (const id of AGENT_STEPS) now[id] = stepFingerprint(id, f);
    const before = this.seenFp;
    this.seenFp = now;
    return before ? AGENT_STEPS.filter((id) => before[id] !== now[id]) : [];
  }

  /** guided: J.O.B.S runs a sub-step's check by itself (the same proof as "Check this step" and jobsSetupVerify) once its settings
   * changed and it is ready for it, so no one has to press anything. One check at a time, a step at most once in the queue; a step whose
   * settings change during its check is checked again after. `force`: check it even when its state does not ask (the instructions file). */
  private autoCheck(ids: Iterable<AgentStepId>, force = false): Promise<void> {
    if (this.guided !== true) return Promise.resolve();
    for (const id of ids) {
      if (!CHECKED_STEPS.has(id)) continue;
      this.autoQueue.add(id);
      if (force) this.autoForced.add(id);
    }
    if (!this.autoDrain && this.autoQueue.size > 0) {
      this.autoDrain = this.drainChecks().finally(() => {
        this.autoDrain = undefined;
      });
    }
    return this.autoDrain ?? Promise.resolve();
  }

  private async drainChecks(): Promise<void> {
    for (;;) {
      while (this.busy) await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
      const id = AGENT_STEPS.find((x) => this.autoQueue.has(x));
      if (!id) return;
      this.autoQueue.delete(id);
      const forced = this.autoForced.delete(id);
      await this.refreshTokens();
      const step = this.agentSteps().find((x) => x.id === id);
      if (this.guided !== true || !step || !(step.awaitsCheck || (forced && step.state !== 'skipped'))) continue;
      const fp = stepFingerprint(id, this.facts());
      await this.checkStepNow(id);
      if (stepFingerprint(id, this.facts()) !== fp) this.autoQueue.add(id);
    }
  }

  private async refreshSavedFiles(): Promise<void> {
    const exists = (p: string): Promise<boolean> => this.o.fs.exists(p).catch(() => false);
    this.savedFiles = { mode: await exists(this.o.paths.modeSettingsPath), memory: await exists(this.o.paths.memorySettingsPath) };
  }

  private facts(): GuidedFacts {
    const settings = this.o.settings;
    const skips = new Set<AgentStepId>(this.agentSkips);
    for (const id of this.skipped) if (isAgentStep(id)) skips.add(id);
    return {
      read: (key) => {
        const r = settings?.read(key);
        return { value: r?.value, userSet: r?.userSet ?? false };
      },
      tokens: { jira: this.tokenSaved, confluence: this.confluenceTokenSaved },
      projectTokensMissing: this.projectTokensMissing,
      ...(this.o.itsm ? { itsm: { signedIn: this.itsmState.signedIn } } : {}),
      budget: this.o.budget !== undefined,
      aws: this.o.aws !== undefined,
      skips,
      checks: this.checks,
      saved: { mode: this.finished.has('mode') || this.savedFiles.mode, memory: this.finished.has('memory') || this.savedFiles.memory },
      ...(settings ? { notRegistered: (key: string) => unregisteredText(settings, key) } : {}),
    };
  }

  private agentSteps(): AgentStep[] {
    return agentSteps(this.facts());
  }

  /** Keeps a check's verdict for its guided step, with the settings it ran with (`fp`, taken when it started; a later change makes it stale). */
  private recordCheck(p: ProofResult, fp?: string): void {
    const id: string = p.proofId === 'po-projects' ? 'po' : p.stepId;
    if (!isAgentStep(id)) return;
    const ran = fp ?? stepFingerprint(id, this.facts());
    this.checks = { ...this.checks, [id]: { ok: p.ok, detail: plain(p.detail), fp: ran } };
    this.lastProof = { ...this.lastProof, [id]: { proof: p, fp: ran } };
  }

  /** One step's check, the same proof Verify runs for it. Checking a step clears a skip recorded for it. */
  private async proveStep(id: AgentStepId, ctl?: ActionControl): Promise<ProofResult | undefined> {
    const { engine } = this.o;
    switch (id) {
      case 'globalInstructions':
        await this.ensurePlan();
        return engine.proveInstructionsLoaded();
      case 'github':
        return engine.proveGithub(this.drafts.repo.trim() || this.savedText('jobs.repo') || undefined);
      case 'jira':
        return this.verifyJira(ctl);
      case 'confluence':
        return this.proveConfluenceHealing(this.savedText(CONFLUENCE_URL_SETTING) || this.drafts.confluenceUrl.trim(), ctl);
      case 'itsm':
        return this.proveItsm();
      case 'budget': {
        const b = await this.proveBudget();
        return b && !('skipped' in b) ? b : undefined;
      }
      case 'aws':
        return this.proveAws();
      case 'po':
        return this.provePo();
      case 'subagents':
        return this.o.settings ? proveNestedSubagents(this.o.settings) : undefined;
      default:
        return undefined;
    }
  }

  private async checkStepNow(id: AgentStepId): Promise<ProofResult | undefined> {
    this.agentSkips.delete(id);
    if (!isGuidedOnly(id)) this.skipped.delete(id);
    let proof: ProofResult | undefined;
    this.checking = id;
    try {
      await this.run(isGuidedOnly(id) ? 'verify' : id, `Checking ${AGENT_STEP_TITLES[id]}`, async (ctl) => {
        await this.refreshTokens();
        const fp = stepFingerprint(id, this.facts());
        try {
          proof = await this.proveStep(id, ctl);
        } catch (err) {
          proof = { stepId: isGuidedOnly(id) ? 'mode' : id, proofId: id === 'po' ? 'po-projects' : id, label: AGENT_STEP_TITLES[id], ok: false, detail: plainError(err) };
        }
        if (proof) this.recordCheck(proof, fp);
      });
    } finally {
      this.checking = undefined;
    }
    this.safeRender();
    return proof;
  }

  private goToStep(id: StepId): void {
    this.guidedOpen = undefined;
    this.o.engine.goTo(STEP_IDS.indexOf(id));
  }

  /** Guided steps are indexes into STEP_IDS (PO mode, the one guided-only row, is `guidedOpen`). */
  private guidedIndexes(): number[] {
    return GUIDED_IDS.map((id) => STEP_IDS.indexOf(id));
  }

  private guidedAt(): GuidedId {
    return this.guidedOpen ?? this.currentStep();
  }

  private guidedOpenAt(id: GuidedId): void {
    if (isGuidedOnly(id)) this.guidedOpen = id;
    else this.goToStep(id);
  }

  /** Continue and Back walk the four steps; from a Hand over sub-step they go from Hand over. */
  private guidedMove(dir: 1 | -1): void {
    const here = this.guidedAt();
    const at = GUIDED_MAIN.indexOf(isAgentStep(here) ? 'setup' : (here as StepId));
    const target = GUIDED_MAIN[at + dir];
    if (at >= 0 && target !== undefined) this.guidedOpenAt(target);
  }

  view(): WizardView {
    return buildWizardView(this.snapshot());
  }

  html(): string {
    return renderWizardBody(this.view());
  }

  private render(): void {
    this.o.host.post({ type: 'view', html: this.html() });
  }

  // --- Messages --------------------------------------------------------------

  async handle(message: unknown): Promise<void> {
    if (!message || typeof message !== 'object') return;
    const msg = message as Record<string, unknown>;
    switch (msg.type) {
      case 'ready':
        await this.onReady();
        return;
      case 'draft':
        this.takeValues(msg.values);
        if (msg.validate === true) {
          this.validateAll();
          this.render();
        }
        return;
      case 'control':
        if (typeof msg.control === 'string') {
          this.takeValues(msg.values);
          await this.onControl(msg.control, typeof msg.arg === 'string' ? msg.arg : undefined);
        }
        return;
      case 'confirm':
        if (typeof msg.previewId === 'string') await this.onConfirm(msg.previewId);
        return;
      case 'cancel':
        if (typeof msg.previewId === 'string' && this.pending?.snapshot.id === msg.previewId) {
          const step = this.pending.snapshot.step;
          this.pending = undefined;
          this.results[step] = [{ tone: 'info', text: 'Nothing was written.' }];
          this.render();
        }
        return;
      default:
        return;
    }
  }

  private async onReady(): Promise<void> {
    if (this.started) {
      this.render();
      return;
    }
    this.started = true;
    await this.refreshTokens();
    await this.refreshSavedFiles();
    if (this.confluenceTokenSaved) this.drafts = { ...this.drafts, confluenceToken: 'separate' };
    this.itsmState = { ...this.itsmState, signedIn: (await this.o.itsm?.signedIn().catch(() => false)) ?? false };
    this.changedSteps(); // What the automatic checks compare a later change with
    await this.run('scan', 'Looking at what is already on this machine', () => this.doScan());
    await this.rescanNotices();
  }

  /** M7: look at the repositories again (the same scan the chat tools make) and redraw. Never throws. */
  private async rescanNotices(): Promise<void> {
    if (!this.noticeCards) return;
    await this.noticeCards.rescan().catch(() => undefined);
    this.safeRender();
  }

  /** M7: one press on an "I notice" card. The page is redrawn after it, whatever the answer was. */
  private async onNotice(control: string, arg: string | undefined): Promise<void> {
    if (!this.noticeCards) return;
    try {
      await this.noticeCards.handle(control, arg);
    } catch (err) {
      console.log(`[jobs-notice] ${control} failed: ${plainError(err)}`);
    }
    this.safeRender();
  }

  private takeValues(values: unknown): void {
    if (!values || typeof values !== 'object') return;
    const v = values as Record<string, unknown>;
    const before = this.fingerprint();
    const next: Record<string, unknown> = { ...this.drafts };
    for (const key of DRAFT_KEYS) {
      if (!(key in v)) continue;
      const sent = v[key];
      const current = this.drafts[key];
      if (typeof current === 'boolean') {
        if (typeof sent === 'boolean') next[key] = sent;
      } else if (typeof sent === 'string' && sent.length <= 8000) {
        next[key] = key === 'mode' ? (sent === 'po' ? 'po' : 'dev') : sent;
      }
    }
    this.drafts = next as unknown as Drafts;
    this.takeAwsRows(v);
    if (this.fingerprint() !== before) {
      // Any edit after a preview makes the preview stale: it is dropped, not rewritten.
      if (this.pending && this.pending.fingerprint !== this.fingerprint()) this.pending = undefined;
      this.errors = {};
    }
  }

  private fingerprint(): string {
    return JSON.stringify(this.awsState.rows ? [this.drafts, this.awsState.rows, this.awsState.defaultEnv] : this.drafts);
  }

  /** The AWS step's profile rows (`awsRow.<i>.<field>`) and the default environment, as the page sent them. */
  private takeAwsRows(v: Record<string, unknown>): void {
    const rows = this.awsState.rows;
    if (!rows) return;
    let changed = false;
    const next = rows.map((r) => ({ ...r }));
    for (const [name, sent] of Object.entries(v)) {
      const m = AWS_ROW_FIELD.exec(name);
      const row = m ? next[Number(m[1])] : undefined;
      if (!m || !row) continue;
      const f = m[2] as 'use' | 'env' | 'region' | 'prod';
      if ((f === 'use' || f === 'prod') && typeof sent === 'boolean') row[f] = sent;
      else if ((f === 'env' || f === 'region') && typeof sent === 'string' && sent.length <= 200) row[f] = sent;
      else continue;
      changed = true;
    }
    const chosen = typeof v[AWS_DEFAULT_FIELD] === 'string' ? (v[AWS_DEFAULT_FIELD] as string) : this.awsState.defaultEnv;
    const defaultEnv = proposedDefaultEnv(next, chosen);
    if (changed || defaultEnv !== this.awsState.defaultEnv) this.awsState = { ...this.awsState, rows: next, defaultEnv };
  }

  private validateAll(): void {
    const d = this.drafts;
    const e: Record<string, string> = {};
    const set = (k: string, m: string | undefined) => {
      if (m) e[k] = m;
    };
    set('preferences', validatePreferences(d.preferences));
    set('repo', validateRepo(d.repo));
    // The Jira and Confluence fields only complain once the person has started on them.
    if (d.jiraUrl.trim() || d.projectKey.trim()) {
      set('jiraUrl', validateUrl(d.jiraUrl, 'Jira site'));
      set('projectKey', validateProjectKey(d.projectKey));
    }
    if (d.confluenceUrl.trim()) set('confluenceUrl', validateUrl(d.confluenceUrl, 'Confluence site'));
    set('confluenceSpaces', validateSpaces(d.confluenceSpaces));
    // The portal fields only complain once the person has started on them.
    if (d.budgetUrl.trim()) set('budgetUrl', validateUrl(d.budgetUrl, 'developer portal'));
    if (d.budgetTokenUrl.trim()) set('budgetTokenUrl', validateUrl(d.budgetTokenUrl, 'token endpoint'));
    set('awsProfile', validateAwsProfile(d.awsProfile));
    set('awsRegion', validateAwsRegion(d.awsRegion));
    if (this.awsState.rows) for (const [k, m] of Object.entries(awsRowErrors(this.awsState.rows))) if (k !== 'awsRows') set(k, m);
    // The ITSM fields only complain once the person has started on them.
    if (d.itsmUrl.trim()) set('itsmUrl', validateUrl(d.itsmUrl, 'ServiceNow instance'));
    if (d.itsmMapping.trim()) {
      const m = parseMapping(d.itsmMapping);
      if (!m.ok) set('itsmMapping', m.error);
    }
    set('neverRecordGlobs', validateGlobs(d.neverRecordGlobs));
    set('pauseHotkey', validateHotkey(d.pauseHotkey));
    this.errors = e;
  }

  // --- Running an action ---------------------------------------------------------

  /** Every action goes through here, and every outcome leaves it with the page usable again: done, an error, a
   * cancel, or no answer at all. `busy` is cleared in a `finally`, and the work is raced against Cancel and a
   * watchdog, so even work that ignores its signal and never settles cannot leave the page greyed out. */
  private async run(step: StepId, text: string, work: (ctl: ActionControl) => Promise<ResultLine[] | void>, longest: number = this.watchdogMs()): Promise<void> {
    const maxMs = this.o.watchdogMs !== undefined ? Math.min(longest, this.o.watchdogMs) : longest; // a test's watchdog bounds every action
    const abort = new AbortController();
    this.abort = abort;
    this.busy = { step, text };
    this.safeRender();
    const CANCELLED = Symbol('cancelled');
    const TOO_LONG = Symbol('too long');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const ctl: ActionControl = {
        signal: abort.signal,
        progress: (t) => {
          if (this.busy && this.abort === abort) {
            this.busy = { ...this.busy, text: t };
            this.safeRender();
          }
        },
      };
      const cancelled = new Promise<typeof CANCELLED>((resolve) => abort.signal.addEventListener('abort', () => resolve(CANCELLED), { once: true }));
      const watchdog = new Promise<typeof TOO_LONG>((resolve) => {
        timer = setTimeout(() => resolve(TOO_LONG), maxMs);
      });
      const working = work(ctl);
      working.catch(() => undefined); // a late failure after Cancel or the watchdog is dropped, not unhandled
      const outcome = await Promise.race([working, cancelled, watchdog]);
      if (outcome === CANCELLED) {
        this.results[step] = [{ tone: 'info', text: 'Cancelled. Anything that was running has been stopped.', next: 'Press the button again when you are ready.' }];
      } else if (outcome === TOO_LONG) {
        abort.abort();
        this.results[step] = [{ tone: 'fail', text: `That took longer than ${Math.round(maxMs / 1000)} seconds and was stopped.`, next: nextForFailure(step) }];
      } else if (outcome) {
        this.results[step] = outcome;
      }
    } catch (err) {
      this.results[step] = err instanceof CancelledError
        ? [{ tone: 'info', text: 'Cancelled. Anything that was running has been stopped.', next: 'Press the button again when you are ready.' }]
        : [{ tone: 'fail', text: `That did not work. ${plainError(err)}`, next: nextForFailure(step) }];
    } finally {
      if (timer) clearTimeout(timer);
      this.busy = undefined;
      if (this.abort === abort) this.abort = undefined;
      for (const wake of this.idleWaiters.splice(0)) wake();
    }
    this.safeRender();
  }

  /** The longest any one action may hold the page: the connect stages added up, plus a margin. */
  private watchdogMs(): number {
    if (this.o.watchdogMs !== undefined) return this.o.watchdogMs;
    const t = (this.o.engine.atlassianTimeouts?.() ?? DEFAULT_MCP_TIMEOUTS);
    return t.downloadMs + t.initializeMs + 2 * t.callMs + 30_000;
  }

  /** Render, but never let a failing post leave the caller (and so `busy`) in an unfinished state. */
  private safeRender(): void {
    try {
      this.render();
    } catch {
      /* the page is gone; nothing to update */
    }
  }

  /** Cancel whatever is running: kills the connector child and re-enables the page. */
  private cancelBusy(): void {
    this.abort?.abort();
  }

  /** `gh auth login` in a terminal: by the absolute path when gh is found past a stale PATH, so the terminal does not say "command not found". */
  private async ghLoginCommand(): Promise<string> {
    const found = await this.o.engine.resolveTool('gh');
    if (!found?.path || found.via === 'process-path') return GH_LOGIN_COMMAND;
    return process.platform === 'win32' ? `& '${found.path}' auth login` : `'${found.path}' auth login`;
  }

  private currentStep(): StepId {
    return this.o.engine.currentStepId;
  }

  private fail(step: StepId, text: string): ResultLine[] {
    return [{ tone: 'fail', text, next: nextForFailure(step) }];
  }

  private async onControl(control: string, arg: string | undefined): Promise<void> {
    if (control === 'cancelBusy') {
      this.cancelBusy();
      return;
    }
    if (NoticeCards.owns(control)) {
      await this.onNotice(control, arg);
      return;
    }
    const def = CONTROL_BY_ID.get(control);
    if (!def || this.busy) return;
    const { engine } = this.o;

    // Controls that write are never run from a click. They only open a preview.
    if (def.writes) {
      await this.openPreview(control);
      return;
    }

    switch (control) {
      // Navigation.
      case 'next':
        if (this.guided === true) {
          if (this.guidedAt() === 'copilot' && !engine.lastProofs.some((p) => p.proofId === 'copilot-test-request' && p.ok)) {
            this.results.copilot = this.fail('copilot', 'Copilot has to answer before the agent can set anything up.');
            this.render();
            return;
          }
          this.guidedMove(1);
        } else engine.next();
        this.render();
        await this.enterStep();
        return;
      case 'back':
        if (this.guided === true) this.guidedMove(-1);
        else engine.back();
        this.render();
        return;
      case 'goTo': {
        // The page sends an index; a step id (a retired one such as "atlassian" too) is accepted from anything that names a step.
        if (this.guided === true && arg !== undefined && isGuidedOnly(arg)) {
          this.guidedOpen = arg;
          this.render();
          return;
        }
        const named = arg !== undefined && !/^\d+$/.test(arg) ? stepIdOf(arg) : undefined;
        const n = named ? STEP_IDS.indexOf(named) : Number(arg);
        if (Number.isInteger(n) && n >= 0 && n < STEP_IDS.length && (this.guided !== true || this.guidedIndexes().includes(n))) {
          this.guidedOpen = undefined;
          engine.goTo(n);
        }
        this.render();
        await this.enterStep();
        return;
      }
      case 'skip': {
        const step = this.currentStep();
        if (SKIPPABLE.includes(step)) {
          this.skipped.add(step);
          this.pending = undefined;
          engine.next();
        }
        this.render();
        await this.enterStep();
        return;
      }
      case 'openSettings':
        this.o.host.openSettings();
        return;

      // The guided setup.
      case 'manualMode':
        this.guided = false;
        this.guidedOpen = undefined;
        this.render();
        return;
      case 'guidedMode':
        this.guided = true;
        this.goToStep('setup');
        this.render();
        await this.enterStep();
        return;
      case 'handoverStart': {
        // Once any step is settled (a setup done before, or part of one), the chat gets only what is left, and it is always sent,
        // into the open setup chat too: a second click is a request to go on, never only a focus.
        // The step checks live in this window only: after a reload a step that was done reads as pending. Each pending step's check runs first
        // (no skip is cleared), so the chat gets what is really left, not the whole setup again.
        // Only for a setup begun before (some step already settled): a first setup goes straight to the chat, which runs every step anyway.
        const before = this.agentSteps();
        // (A step skipped by its default, such as ITSM off, says nothing about an earlier setup: only a step Done does.)
        const begun = before.some((x) => x.state === 'done');
        const stale = begun ? before.filter((x) => x.state === 'pending') : [];
        if (stale.length > 0) {
          await this.run('verify', 'Looking at which setup steps are already done', async (ctl) => {
            await this.refreshTokens();
            for (const x of stale) {
              const proof = await this.proveStep(x.id, ctl).catch(() => undefined);
              if (proof) this.recordCheck(proof);
            }
          });
        }
        const steps = this.agentSteps();
        const settled = steps.filter((s) => s.state === 'done' || s.state === 'skipped');
        if (!begun) {
          await this.toChat(setupPrompt(this.overview()), false);
          return;
        }
        const left = stepsLeft(steps).map((s) => ({ id: s.id, title: AGENT_STEP_TITLES[s.id], state: s.state, reason: s.reason }));
        await this.toChat(remainingPrompt(left, settled.map((s) => ({ title: AGENT_STEP_TITLES[s.id], state: s.state }))), true);
        return;
      }
      case 'fixInChat': {
        const row = (this.verifyRows ?? [])[Number(arg)];
        if (row) await this.toChat(fixPrompt(row), true);
        return;
      }
      // One guided step: its check now, or into the Setup chat.
      case 'stepCheck': {
        const id = agentStepOf(arg);
        if (id) await this.checkStepNow(id);
        return;
      }
      case 'subagentsOn':
        await this.setNestedSubagents();
        return;
      case 'chatPermsAllowAll':
      case 'chatPermsInteractive': {
        const choice = chatPermissionsChoiceOf(control === 'chatPermsAllowAll' ? 'allowAll' : 'interactive');
        if (choice) await this.setChatPermissions(choice);
        return;
      }
      case 'stepInChat': {
        const step = this.agentSteps().find((x) => x.id === agentStepOf(arg));
        if (step) await this.toChat(stepPrompt({ id: step.id, title: AGENT_STEP_TITLES[step.id], state: step.state, reason: step.reason }), true);
        return;
      }

      // Scan.
      case 'scan':
        await this.run(this.currentStep(), 'Looking at what is already on this machine', () => this.doScan());
        await this.rescanNotices(); // Detect again also looks at the repositories, so new cards appear
        return;

      // Copilot.
      case 'copilotModels':
        await this.run('copilot', 'Asking Copilot which models it offers', async () => {
          const found = await engine.listCopilotModels();
          this.copilotModels = found.models;
          return [
            found.modelCount > 0
              ? { tone: 'ok', text: `Copilot offers ${found.modelCount} model${found.modelCount === 1 ? '' : 's'}.` }
              : { tone: 'warn', text: 'Copilot offers no models yet.', next: 'Sign in to GitHub Copilot Chat, then press Detect again.' },
          ];
        });
        return;
      case 'copilotTest':
        await this.run('copilot', 'Sending Copilot a short test message', async () => [proofToResult(await engine.proveCopilot())]);
        return;
      case 'copilotShape':
        await this.run('copilot', 'Testing the request J.O.B.S really sends', async () => [proofToResult(await engine.provePromptShape())]);
        return;
      case 'copilotInstall':
        await this.run('copilot', 'Asking VS Code to install Copilot Chat', async () => {
          await this.o.host.installCopilotChat();
          return [{ tone: 'info', text: 'VS Code was asked to install GitHub Copilot Chat.', next: 'When it has finished and you are signed in, press Detect again.' }];
        });
        return;

      // Setup proposal (Stage I).
      case 'setupInspect':
        await this.run('setup', 'Looking at your repositories, GitHub and Jira', () => this.doSetupInspect(), SETUP_MAX_MS);
        return;
      case 'setupPreview':
        await this.openPreview(control);
        return;

      // Global instructions.
      case 'instructionsPreview':
        await this.openPreview(control);
        return;
      case 'instructionsCheck':
        await this.run('globalInstructions', 'Checking that Copilot loads the file', async () => {
          await this.ensurePlan();
          return [proofToResult(await engine.proveInstructionsLoaded())];
        });
        return;

      // GitHub.
      case 'githubCheck': {
        const bad = validateRepo(this.drafts.repo);
        if (bad) {
          this.errors = { repo: bad };
          this.render();
          return;
        }
        await this.run('github', 'Checking GitHub through gh', async () => {
          const proof = await engine.proveGithub(this.drafts.repo.trim() || this.savedText('jobs.repo') || undefined);
          const state = engine.lastGhState;
          switch (state?.kind) {
            case 'not-installed':
              return [{ tone: 'fail', text: 'The GitHub CLI (gh) is not installed.', next: `Install it with: ${state.installCommand}. Then press Detect again.` }];
            case 'not-signed-in':
              return [{ tone: 'fail', text: `gh is installed but ${state.reason}.`, next: `Press Sign in with gh (it runs ${state.command} in a terminal), then press Connect.` }];
            case 'error':
              return [{ tone: 'fail', text: `gh could not check the sign-in. ${plain(state.message)}`, next: 'Fix what it says, then press Connect again.' }];
            default:
              return [proofToResult(proof)];
          }
        });
        return;
      }
      case 'githubInstall':
        this.o.host.openLink(LINKS.githubInstall);
        this.results.github = [{ tone: 'info', text: `Opened the gh install page in your browser. To install from a terminal instead: ${installCommand('gh')}`, next: 'When it has finished, press Detect again. No restart of VS Code is needed.' }];
        this.render();
        return;
      case 'githubSignIn':
        this.o.host.runInTerminal('J.O.B.S: GitHub sign-in', await this.ghLoginCommand());
        this.results.github = [{ tone: 'info', text: `Opened a terminal running ${GH_LOGIN_COMMAND}.`, next: 'Finish signing in there, then press Connect.' }];
        this.render();
        return;

      // Jira.
      case 'tokenEnter':
        await this.run('jira', 'Waiting for your Jira token', async () => {
          const saved = await this.o.vault.capture(TOKEN_ID, TOKEN_DESCRIPTION);
          this.tokenSaved = await this.o.vault.has(TOKEN_ID);
          return saved
            ? [{ tone: 'ok', text: 'Token saved in VS Code secret storage. It is not shown here and not written to any file.' }]
            : [{ tone: 'info', text: 'No token was entered.' }];
        });
        return;
      case 'tokenClear':
        await this.run('jira', 'Removing the saved token', async () => {
          await this.o.vault.clear(TOKEN_ID);
          this.tokenSaved = false;
          return [{ tone: 'info', text: 'The saved token was removed.' }];
        });
        return;
      case 'jiraPreview':
        await this.openPreview(control);
        return;
      case 'jiraTest':
        await this.jiraTest();
        return;

      // Confluence.
      case 'confluenceTokenEnter':
        await this.run('confluence', 'Waiting for your Confluence token', async () => {
          const saved = await this.o.vault.capture(CONFLUENCE_TOKEN_ID, CONFLUENCE_TOKEN_DESCRIPTION);
          await this.refreshTokens();
          return saved
            ? [{ tone: 'ok', text: 'Confluence token saved in VS Code secret storage. It is not shown here and not written to any file.' }]
            : [{ tone: 'info', text: 'No Confluence token was entered.' }];
        });
        return;
      case 'confluenceTokenClear':
        await this.run('confluence', 'Removing the saved Confluence token', async () => {
          await this.clearConfluenceToken();
          return [{ tone: 'info', text: 'The saved Confluence token was removed. Confluence now uses the Jira token.' }];
        });
        return;
      case 'confluencePreview':
        await this.openPreview(control);
        return;
      case 'confluenceTest':
        await this.confluenceTest();
        return;

      // ServiceNow (ITSM).
      case 'itsmNoUse':
        this.skipped.add('itsm');
        this.pending = undefined;
        if (this.o.settings) await this.o.settings.write(ITSM_ENABLED_SETTING, false);
        this.results.itsm = [{ tone: 'info', text: 'ITSM is off. J.O.B.S shows no ITSM section.', next: 'To use it later, turn on "ITSM: I use ServiceNow ITSM" in Settings, or come back to this step.' }];
        engine.next();
        this.render();
        await this.enterStep();
        return;
      case 'itsmPreview':
        this.skipped.delete('itsm');
        await this.openPreview(control);
        return;
      case 'itsmSignIn':
        await this.itsmSignIn();
        return;
      case 'itsmForget':
        await this.run('itsm', 'Signing out of ServiceNow', async () => {
          await this.o.itsm?.forget();
          this.itsmState = { ...this.itsmState, signedIn: false };
          return [{ tone: 'info', text: 'Signed out of ServiceNow: the session is forgotten.' }];
        });
        return;
      case 'itsmTest':
        await this.itsmTest();
        return;

      // Budget portal.
      case 'budgetYes':
        this.skipped.delete('budget');
        this.budgetState = { ...this.budgetState, choice: 'yes' };
        this.results.budget = [{ tone: 'info', text: 'Paste the link of the page where you see your budget, then press Find my budget.' }];
        this.render();
        return;
      case 'budgetNoUse':
        this.skipped.add('budget');
        this.pending = this.pending?.snapshot.step === 'budget' ? undefined : this.pending;
        this.budgetState = { choice: 'no' };
        if (this.o.settings) await this.o.settings.write(BUDGET_ENABLED_SETTING, false);
        this.results.budget = [{ tone: 'info', text: 'The budget portal is off. J.O.B.S shows no budget bar.', next: 'To use it later, turn on "Developer portal: I have a portal budget" in Settings, or come back to this step.' }];
        engine.next();
        this.render();
        await this.enterStep();
        return;
      case 'budgetPreview':
        this.skipped.delete('budget');
        await this.openPreview(control);
        return;
      case 'budgetSignIn':
        await this.budgetSignIn();
        return;
      case 'budgetTest':
        await this.budgetTest();
        return;
      case 'budgetFind':
        await this.budgetFind(this.drafts.budgetLink);
        return;
      case 'budgetDetails':
        this.budgetState = { ...this.budgetState, details: !this.budgetState.details };
        this.render();
        return;

      // AWS.
      case 'awsYes':
        this.skipped.delete('aws');
        this.awsState = { ...this.awsState, choice: 'yes' };
        await this.awsDetect();
        return;
      case 'awsNoUse': {
        // A setting the installed J.O.B.S does not know yet cannot be written: say so, and stay on the step.
        const unknown = this.o.settings ? unregisteredText(this.o.settings, AWS_ENABLED_SETTING) : undefined;
        if (unknown) {
          this.results.aws = [{ tone: 'fail', text: unknown }];
          this.render();
          return;
        }
        this.skipped.add('aws');
        this.pending = this.pending?.snapshot.step === 'aws' ? undefined : this.pending;
        this.awsState = { choice: 'no' };
        if (this.o.settings) await this.o.settings.write(AWS_ENABLED_SETTING, false);
        this.results.aws = [{ tone: 'info', text: 'AWS is off. The J.O.B.S AWS tools say it is not set up.', next: 'To use it later, turn on "AWS: I use AWS from my work here" in Settings, or come back to this step.' }];
        engine.next();
        this.render();
        await this.enterStep();
        return;
      }
      case 'awsDetect':
        this.skipped.delete('aws');
        await this.awsDetect();
        return;
      case 'awsInstall':
        this.o.host.openLink(AWS_INSTALL_URL);
        this.results.aws = [{ tone: 'info', text: 'Opened the AWS CLI install page in your browser. Install version 2.', next: 'When it has finished, press Detect again. No restart of VS Code is needed.' }];
        this.render();
        return;
      case 'awsSsoLogin': {
        const profile = (this.awsState.ssoProfile ?? this.drafts.awsProfile).trim();
        if (validateAwsProfile(profile)) return;
        const command = this.awsLoginCommand(profile || undefined);
        this.o.host.runInTerminal('J.O.B.S: AWS sign-in', command);
        this.results.aws = [{ tone: 'info', text: `Opened a terminal running ${ssoLoginCommand(profile || undefined)}.`, next: 'Finish signing in there (your browser opens), then press Connect.' }];
        this.render();
        return;
      }
      case 'awsTest':
        await this.awsTest();
        return;
      case 'awsPreview':
        this.skipped.delete('aws');
        await this.openPreview(control);
        return;

      // Mode.
      case 'modeSet': {
        const mode: ExecMode = this.drafts.mode;
        engine.setMode(mode);
        this.modeRestriction = undefined;
        this.pending = this.pending?.snapshot.step === 'mode' ? undefined : this.pending;
        this.results.mode = [];
        this.render();
        return;
      }
      case 'modeRestriction':
        engine.setMode(this.drafts.mode);
        this.modeRestriction = engine.describeModeRestriction();
        this.render();
        return;
      case 'modePreview':
        await this.openPreview(control);
        return;

      // Memory.
      case 'memoryPreview':
        await this.openPreview(control);
        return;

      // Verify.
      case 'verifyAll': {
        const left = this.guided === true ? stepsLeft(this.agentSteps()) : [];
        if (left.length > 0) {
          this.results.verify = [{ tone: 'warn', text: `Not yet: setup is concluded when every step is Done or Skipped. Still to do: ${left.map((l) => AGENT_STEP_TITLES[l.id]).join(', ')}.` }];
          this.render();
          return;
        }
        await this.run('verify', 'Running every check again', (ctl) => this.doVerify('all', ctl));
        return;
      }
      case 'verifyConnections':
        await this.run('verify', 'Checking the connections', (ctl) => this.doVerify('connections', ctl));
        return;
      case 'verifyHealth':
        await this.run('verify', 'Checking health', (ctl) => this.doVerify('health', ctl));
        return;
      default:
        return;
    }
  }

  /** Open (or focus) the Setup chat. The first click sends the setup prompt once; a later click only focuses; Fix in chat sends the item. */
  private async toChat(query: string, resend: boolean): Promise<void> {
    if (!this.o.chat) {
      this.results.setup = [{ tone: 'warn', text: 'The chat is not available in this window. Use Do it by hand.' }];
      this.render();
      return;
    }
    const out = await handOver(this.o.chat, query, resend);
    this.handoverChat = out.how;
    this.render();
  }

  // --- Setup proposal (Stage I) ----------------------------------------------------------------

  /** Reaching the step looks at the machine once, by itself: the person pressed Continue, not a second button. */
  private async enterStep(): Promise<void> {
    // An empty Confluence address is proposed from the Jira one (`https://site.example.test/jira` suggests `https://site.example.test/confluence`).
    if (this.currentStep() === 'confluence' && !this.drafts.confluenceUrl.trim()) {
      const proposed = suggestConfluenceUrl(this.savedText(JIRA_URL_SETTING) || this.drafts.jiraUrl);
      if (proposed) {
        this.drafts = { ...this.drafts, confluenceUrl: proposed };
        this.render();
      }
    }
    // An AWS step already answered "yes" (a saved setting) looks for the CLI and its profiles by itself.
    if (this.currentStep() === 'aws' && this.o.aws && this.awsState.choice === 'yes' && !this.awsState.detected && !this.busy) await this.awsDetect();
    if (this.currentStep() === 'setup' && !this.skipped.has('setup') && !this.o.engine.lastSetupProposal && !this.busy) {
      await this.run('setup', 'Looking at your repositories, GitHub and Jira', () => this.doSetupInspect(), SETUP_MAX_MS);
    }
  }

  /** Inspect, propose, and pre-fill the empty fields of the later steps with what was found. Writes nothing. */
  private async doSetupInspect(): Promise<ResultLine[]> {
    this.pending = this.pending?.snapshot.step === 'setup' ? undefined : this.pending;
    // The AWS CLI and its profiles are looked for alongside (names only), so the Setup agent can offer the profiles.
    const aws = this.o.aws && !this.awsState.detected ? this.o.aws.detect().catch(() => undefined) : undefined;
    const proposal = await this.o.engine.proposeSetup(this.tokenSaved);
    const detected = await aws;
    if (detected) this.awsState = { ...this.awsState, detected };
    this.drafts = { ...this.drafts, ...draftFill(proposal, this.drafts) };
    const lines: ResultLine[] = [];
    if (proposal.degraded) lines.push({ tone: 'warn', text: `The model could not choose between candidates, so the first of each was kept. ${plain(proposal.degraded)}` });
    lines.push({ tone: 'info', text: 'Nothing has been saved. The later steps are already filled in with what was found; change anything there.', next: 'Press Show the proposal to see exactly what would be saved, then confirm once.' });
    return lines;
  }

  private async previewSetup(): Promise<ResultLine[]> {
    const { engine, settings } = { engine: this.o.engine, settings: this.o.settings };
    const proposal = engine.lastSetupProposal;
    const facts = engine.lastSetupFacts;
    if (!proposal || !facts) return this.fail('setup', 'The machine has not been looked at yet.');
    if (!settings) return this.fail('setup', 'The settings could not be reached from here, so nothing can be saved.');
    const writes = planWrites(proposal, facts.settings, { ignore: this.drafts.setupIgnore });
    if (writes.length === 0) {
      this.finished.add('setup');
      return [{ tone: 'ok', text: 'Everything proposed is already set. Nothing needs to be saved.' }];
    }
    this.setPending({
      snapshot: {
        id: randomUUID(),
        step: 'setup',
        title: 'Save the proposed setup',
        where: 'Your VS Code user settings (the J.O.B.S section). No file is written and no token is involved.',
        rows: writes.map((w) => ({ label: w.label, value: w.display })),
        note: 'Only the values below are saved. Change any of them later in the J.O.B.S settings; the steps after this one are already filled in with the same values.',
        confirmLabel: 'Apply this setup',
      },
      apply: async () => {
        for (const w of writes) await settings.write(w.key, w.value);
        this.finished.add('setup');
        // With the checks saved, each repository's validation environment is planned (the E2E it can run, the tools this machine has)
        const scanning = writes.some((w) => w.key === 'jobs.checks.repos') && this.o.scanTesting !== undefined;
        if (scanning) this.o.scanTesting!();
        return [{ tone: 'ok', text: `Saved ${writes.length} setting${writes.length === 1 ? '' : 's'}.${scanning ? ' J.O.B.S now plans how each repository is validated end to end (its report opens).' : ''}`, next: 'Continue to the next step.' }];
      },
    });
    return [{ tone: 'info', text: 'Review what would be saved above. Nothing is saved until you press Apply this setup.' }];
  }

  // --- Scan ------------------------------------------------------------------------

  private async doScan(): Promise<ResultLine[]> {
    const findings = await this.o.engine.scan();
    this.finished.add('scan');
    const { adopted, total } = adoptedCount(findings);
    const lines: ResultLine[] = [{ tone: 'ok', text: `${adopted} of ${total} things are already set up on this machine and will be adopted.` }];
    // The settings of the person's own Atlassian server fill the empty fields; its token is never read.
    const mine = findings.find((f) => f.id === 'mcp-config')?.atlassian;
    if (mine) {
      const d = this.drafts;
      this.drafts = {
        ...d,
        jiraUrl: d.jiraUrl.trim() ? d.jiraUrl : (mine.jiraUrl ?? d.jiraUrl),
        confluenceUrl: d.confluenceUrl.trim() ? d.confluenceUrl : (mine.confluenceUrl ?? d.confluenceUrl),
        projectKey: d.projectKey.trim() ? d.projectKey : (mine.projectKey ?? d.projectKey),
        confluenceToken: mine.separateConfluenceToken ? 'separate' : d.confluenceToken,
      };
      lines.push({ tone: 'info', text: `Adopted the settings of ${adoptedSummary(mine)}.` });
    }
    return lines;
  }

  // --- Previews and the confirm gate ----------------------------------------------

  private async openPreview(control: string): Promise<void> {
    this.validateAll();
    const step = CONTROL_BY_ID.get(control)!.step as StepId;
    const stepFields: Record<string, string[]> = {
      globalInstructions: ['preferences'],
      jira: ['jiraUrl', 'projectKey'],
      confluence: ['confluenceUrl', 'confluenceSpaces'],
      itsm: ['itsmUrl', 'itsmMapping'],
      budget: ['budgetUrl', 'budgetPath', 'budgetTokenUrl', 'budgetLoginPath'],
      aws: ['awsProfile', 'awsRegion'],
      memory: ['neverRecordGlobs', 'pauseHotkey'],
    };
    // The address of the step being saved is required here, not optional.
    const required = (key: keyof Drafts, message: string | undefined): void => {
      if (message) this.errors = { ...this.errors, [key]: message };
    };
    if (step === 'jira') {
      required('jiraUrl', validateUrl(this.drafts.jiraUrl, 'Jira site'));
      required('projectKey', validateProjectKey(this.drafts.projectKey));
    }
    if (step === 'confluence') {
      if (!this.drafts.confluenceUrl.trim()) this.drafts = { ...this.drafts, confluenceUrl: suggestConfluenceUrl(this.savedText(JIRA_URL_SETTING) || this.drafts.jiraUrl) };
      required('confluenceUrl', validateUrl(this.drafts.confluenceUrl, 'Confluence site'));
    }
    if (step === 'itsm') required('itsmUrl', validateUrl(this.drafts.itsmUrl, 'ServiceNow instance'));
    if (step === 'budget') {
      required('budgetUrl', validateUrl(this.drafts.budgetUrl, 'developer portal'));
      if (!this.drafts.budgetPath.trim()) required('budgetPath', 'Enter the path that answers your budget, like /api/budget.');
    }
    if ((stepFields[step] ?? []).some((k) => this.errors[k])) {
      this.pending = undefined;
      this.results[step] = this.fail(step, 'Some fields need fixing before anything can be previewed.');
      this.render();
      return;
    }
    this.pending = undefined;
    await this.run(step, 'Preparing what would be written', async () => {
      switch (control) {
        case 'setupPreview':
        case 'setupWrite':
          return this.previewSetup();
        case 'instructionsPreview':
        case 'instructionsWrite':
          return this.previewInstructions();
        case 'jiraPreview':
        case 'jiraWrite':
          return this.previewJira();
        case 'confluencePreview':
        case 'confluenceWrite':
          return this.previewConfluence();
        case 'budgetPreview':
        case 'budgetWrite':
          return this.previewBudget();
        case 'awsPreview':
        case 'awsWrite':
          return this.previewAws();
        case 'itsmPreview':
        case 'itsmWrite':
          return this.previewItsm();
        case 'modePreview':
        case 'modeWrite':
          return this.previewMode();
        case 'memoryPreview':
        case 'memoryWrite':
          return this.previewMemory();
        default:
          return [];
      }
    });
  }

  private setPending(p: Omit<PendingPreview, 'fingerprint'>): void {
    this.pending = { ...p, fingerprint: this.fingerprint() };
  }

  private async ensurePlan(): Promise<void> {
    if (this.planned) return;
    await this.o.engine.planInstructions({ userPreferences: this.drafts.preferences });
    this.planned = true;
  }

  private async previewInstructions(): Promise<ResultLine[]> {
    const { engine } = this.o;
    const { filePath, plan } = await engine.planInstructions({ userPreferences: this.drafts.preferences });
    this.planned = true;
    if (plan.unchanged) {
      this.finished.add('globalInstructions');
      return [{ tone: 'ok', text: `${INSTRUCTIONS_FILENAME} is already up to date. Nothing needs to be written.`, next: 'Press Check that Copilot loads it.' }];
    }
    this.setPending({
      snapshot: {
        id: randomUUID(),
        step: 'globalInstructions',
        title: `Write the ${INSTRUCTIONS_FILENAME} file for Copilot Chat`,
        where: filePath,
        changes: plan.lines,
        text: plan.finalContent,
        note: 'Anything already in this file outside the J.O.B.S block is kept exactly as it is.',
        confirmLabel: 'Write this file',
      },
      apply: async () => {
        const written = await engine.approveInstructions(true);
        return written.written
          ? [{ tone: 'ok', text: `Wrote ${INSTRUCTIONS_FILENAME}.`, next: 'Press Check that Copilot loads it.' }]
          : [{ tone: 'info', text: `Nothing was written: ${written.reason ?? 'no change needed'}.` }];
      },
    });
    return [{ tone: 'info', text: 'Review the file above. Nothing is written until you press Write this file.' }];
  }

  // --- Jira and Confluence (two steps, J.O.B.S's own REST clients, nothing written to mcp.json) --------------------------

  /** Reads which tokens are stored now (the Setup agent or a command may have stored one since). */
  private async refreshTokens(): Promise<void> {
    const has = (id: string): Promise<boolean> => this.o.vault.has(id).catch(() => false);
    this.tokenSaved = await has(TOKEN_ID);
    this.confluenceTokenId = (await has(CONFLUENCE_TOKEN_ID)) ? CONFLUENCE_TOKEN_ID : (await has(LEGACY_CONFLUENCE_TOKEN_ID)) ? LEGACY_CONFLUENCE_TOKEN_ID : undefined;
    this.confluenceTokenSaved = this.confluenceTokenId !== undefined;
    this.projectTokensMissing = await missingProjectTokens(readProjects(this.o.settings?.read('jobs.projects').value), (id) => has(id), {
      jira: String(this.o.settings?.read('jobs.jira.url').value ?? ''),
      confluence: String(this.o.settings?.read('jobs.confluence.url').value ?? ''),
    });
  }

  private async clearConfluenceToken(): Promise<void> {
    await this.o.vault.clear(CONFLUENCE_TOKEN_ID);
    await this.o.vault.clear(LEGACY_CONFLUENCE_TOKEN_ID).catch(() => undefined);
    this.confluenceTokenId = undefined;
    this.confluenceTokenSaved = false;
  }

  /** The token Confluence is proved with, in the order its credential chain reads them: its own, else the Jira one. Undefined: none stored. */
  private confluenceTokenFor(): string | undefined {
    return this.confluenceTokenId ?? (this.tokenSaved ? TOKEN_ID : undefined);
  }

  private missingConfluenceToken(): string {
    return this.drafts.confluenceToken === 'separate'
      ? 'No Confluence token is saved yet. Press Enter Confluence token, or choose Same token as Jira.'
      : 'No token is saved yet: Confluence uses the Jira token. Enter it in the Jira step, or choose A separate Confluence token.';
  }

  private savedSpaces(): string[] {
    const v = this.o.settings?.read(CONFLUENCE_SPACES_SETTING).value;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()) : [];
  }

  /** The Jira address and project Verify proves: the saved settings, else what the step holds. */
  private jiraTarget(): { url: string; projectKey?: string } {
    const url = this.savedText(JIRA_URL_SETTING) || this.drafts.jiraUrl.trim();
    const projectKey = storedProjectKey(this.savedText(JIRA_PROJECT_KEY_SETTING)) || storedProjectKey(this.drafts.projectKey) || undefined;
    return { url, ...(projectKey ? { projectKey } : {}) };
  }

  /** Moves the retired connector (mcp.json `atlassian`) into the settings and removes it; the separate-token choice it had is kept. */
  private async migrateLegacy(): Promise<string | undefined> {
    const m = await migrateLegacyConnector(this.o.fs, this.o.paths.mcpConfigPath, this.o.settings);
    if (m.connector?.separateConfluenceToken && !this.confluenceTokenSaved) this.drafts = { ...this.drafts, confluenceToken: 'separate' };
    for (const line of m.moved) {
      const [key, value] = line.split(' = ');
      if (key === JIRA_URL_SETTING && !this.drafts.jiraUrl.trim()) this.drafts = { ...this.drafts, jiraUrl: value ?? '' };
      if (key === CONFLUENCE_URL_SETTING && !this.drafts.confluenceUrl.trim()) this.drafts = { ...this.drafts, confluenceUrl: value ?? '' };
    }
    return migrationText(m);
  }

  private async previewJira(): Promise<ResultLine[]> {
    const { settings, engine } = this.o;
    if (!settings) return this.fail('jira', 'This window cannot save settings.');
    const d = this.drafts;
    // Data Center often keeps Jira under /jira: the address is asked once (only with a saved token: nothing is asked for here).
    const probed = this.tokenSaved ? await engine.probeJira(d.jiraUrl.trim()) : undefined;
    const url = probed?.note.ok ? probed.url : d.jiraUrl.trim().replace(/\/+$/, '');
    const projectKey = storedProjectKey(d.projectKey);
    this.setPending({
      snapshot: {
        id: randomUUID(),
        step: 'jira',
        title: 'Save the Jira settings',
        where: 'VS Code user settings (jobs.jira.url, jobs.jira.projectKey)',
        rows: [
          { label: 'Jira address', value: url },
          { label: 'Jira project', value: projectKey ? `${projectKey} (checked on connection, and the default Jira project)` : 'not set' },
          { label: 'Jira token', value: this.tokenSaved ? 'saved in VS Code secret storage' : 'not saved yet (press Enter Jira token)' },
        ],
        note: 'The token is never written to a file or a setting: it stays in VS Code secret storage, where J.O.B.S\'s Jira client reads it. Nothing else is installed: J.O.B.S talks to Jira itself. An old Jira & Confluence connector entry in J.O.B.S\'s mcp.json is removed (its addresses are kept).',
        confirmLabel: 'Save the Jira settings',
      },
      apply: async () => {
        await settings.write(JIRA_URL_SETTING, url);
        if (projectKey) await settings.write(JIRA_PROJECT_KEY_SETTING, projectKey); // an empty key leaves a saved one alone (Settings clears it)
        this.drafts = { ...this.drafts, jiraUrl: url };
        const moved = await this.migrateLegacy();
        return [
          { tone: 'ok', text: 'Saved the Jira settings.', next: this.tokenSaved ? 'Press Connect to prove it works.' : 'Enter your Jira token, then press Connect.' },
          ...(moved ? [{ tone: 'info' as const, text: moved }] : []),
        ];
      },
    });
    return [...(probed ? [{ tone: probed.note.ok ? 'info' : 'warn', text: probed.note.text } as ResultLine] : []), { tone: 'info', text: 'Review the settings above. Nothing is saved until you press Save the Jira settings.' }];
  }

  private async jiraTest(): Promise<void> {
    const bad = validateUrl(this.drafts.jiraUrl, 'Jira site') ?? validateProjectKey(this.drafts.projectKey);
    if (bad || !this.tokenSaved) {
      if (bad) this.errors = { ...this.errors, [validateUrl(this.drafts.jiraUrl, 'Jira site') ? 'jiraUrl' : 'projectKey']: bad };
      this.results.jira = this.fail('jira', bad ? 'Some fields need fixing first.' : 'No Jira token is saved yet.');
      this.render();
      return;
    }
    await this.run('jira', 'Connecting to Jira', async (ctl) => [proofToResult(await this.o.engine.proveJira(this.drafts.jiraUrl.trim(), storedProjectKey(this.drafts.projectKey) || undefined, ctl))]);
  }

  private async previewConfluence(): Promise<ResultLine[]> {
    const { settings, engine } = this.o;
    if (!settings) return this.fail('confluence', 'This window cannot save settings.');
    const d = this.drafts;
    const tokenId = d.confluenceToken === 'separate' ? this.confluenceTokenId : this.tokenSaved ? TOKEN_ID : undefined;
    // Data Center often keeps Confluence under /confluence: the address is asked once (only with a saved token: nothing is asked for here).
    const probed = tokenId ? await engine.probeConfluence(d.confluenceUrl.trim(), tokenId) : undefined;
    const url = probed?.note.ok ? probed.url : d.confluenceUrl.trim().replace(/\/+$/, '');
    const spaces = parseSpaces(d.confluenceSpaces);
    const dropSeparate = d.confluenceToken === 'same' && this.confluenceTokenSaved;
    this.setPending({
      snapshot: {
        id: randomUUID(),
        step: 'confluence',
        title: 'Save the Confluence settings',
        where: 'VS Code user settings (jobs.confluence.url, jobs.confluence.spaces, jobs.confluence.allowWrite)',
        rows: [
          { label: 'Confluence address', value: url },
          {
            label: 'Confluence token',
            value: d.confluenceToken === 'separate'
              ? this.confluenceTokenSaved ? 'its own token, saved in VS Code secret storage' : 'its own token, not saved yet (press Enter Confluence token)'
              : `the Jira token${dropSeparate ? ' (the separate Confluence token saved earlier is removed)' : ''}`,
          },
          { label: 'Spaces to check', value: spaces.length ? spaces.join(', ') : 'none' },
          { label: 'Confluence writes', value: d.confluenceAllowWrite ? 'allowed (create, update, comment; never delete)' : 'off (J.O.B.S only reads Confluence)' },
        ],
        note: 'No token is written to a file or a setting: it stays in VS Code secret storage, where J.O.B.S\'s Confluence client reads it. Nothing else is installed: J.O.B.S talks to Confluence itself. An old Jira & Confluence connector entry in J.O.B.S\'s mcp.json is removed (its addresses are kept).',
        confirmLabel: 'Save the Confluence settings',
      },
      apply: async () => {
        await settings.write(CONFLUENCE_URL_SETTING, url);
        await settings.write(CONFLUENCE_SPACES_SETTING, spaces.length ? spaces : undefined);
        await settings.write(CONFLUENCE_ALLOW_WRITE_SETTING, d.confluenceAllowWrite ? true : undefined);
        if (dropSeparate) await this.clearConfluenceToken();
        this.drafts = { ...this.drafts, confluenceUrl: url };
        const moved = await this.migrateLegacy();
        const ready = this.confluenceTokenFor() !== undefined;
        return [
          { tone: 'ok', text: 'Saved the Confluence settings.', next: ready ? 'Press Connect to prove it works.' : this.missingConfluenceToken() },
          ...(moved ? [{ tone: 'info' as const, text: moved }] : []),
        ];
      },
    });
    return [...(probed ? [{ tone: probed.note.ok ? 'info' : 'warn', text: probed.note.text } as ResultLine] : []), { tone: 'info', text: 'Review the settings above. Nothing is saved until you press Save the Confluence settings.' }];
  }

  /** The Confluence proof at `url`, healing a wrong address: one that answers with its context path is saved and said in the detail. */
  private async proveConfluenceHealing(url: string, ctl?: ActionControl): Promise<ProofResult> {
    const tokenId = this.confluenceTokenFor();
    if (!tokenId) return { stepId: 'confluence', proofId: 'confluence-list-spaces', label: 'Confluence', ok: false, detail: this.missingConfluenceToken() };
    const spaces = this.savedSpaces().length ? this.savedSpaces() : parseSpaces(this.drafts.confluenceSpaces);
    const out = await this.o.engine.proveConfluence({ url, tokenId, spaces, jiraUrl: this.savedText(JIRA_URL_SETTING) || this.drafts.jiraUrl.trim() }, ctl);
    return this.healConfluence(out, url);
  }

  private async healConfluence(out: ConfluenceProofOutcome, given: string): Promise<ProofResult> {
    if (!out.corrected) return out.proof;
    let saved = false;
    if (this.o.settings) {
      try {
        await this.o.settings.write(CONFLUENCE_URL_SETTING, out.corrected);
        saved = true;
      } catch {
        saved = false;
      }
    }
    this.drafts = { ...this.drafts, confluenceUrl: out.corrected };
    const was = given.trim().replace(/\/+$/, '');
    const said = was ? `Confluence answers at ${out.corrected}, not at ${was}.` : `No Confluence address was set; Confluence answers at ${out.corrected} (worked out from the Jira address).`;
    return { ...out.proof, detail: `${said}${saved ? ' The corrected address is saved.' : ' Save it in the Confluence step.'} ${out.proof.detail}` };
  }

  private async confluenceTest(): Promise<void> {
    const url = this.drafts.confluenceUrl.trim();
    const bad = url ? validateUrl(url, 'Confluence site') : undefined;
    if (bad) {
      this.errors = { ...this.errors, confluenceUrl: bad };
      this.results.confluence = this.fail('confluence', 'Some fields need fixing first.');
      this.render();
      return;
    }
    await this.run('confluence', 'Connecting to Confluence', async (ctl) => [proofToResult(await this.proveConfluenceHealing(url, ctl))]);
  }

  // --- ServiceNow (ITSM) --------------------------------------------------------------

  private savedText(key: string): string {
    const v = this.o.settings?.read(key).value;
    return typeof v === 'string' ? v.trim() : '';
  }

  /** The Setup agent's view of the ITSM step: what is stored, the groups and the deduced mapping. No secret is in it. */
  private itsmGuideline(): string[] {
    if (!this.o.itsm) return [];
    const lines = ['ITSM (ServiceNow):', `- sign-in: ${this.itsmState.signedIn ? 'signed in (a session is kept)' : 'not signed in (the person runs "J.O.B.S: Sign in to ServiceNow": it opens ServiceNow in VS Code\'s browser and the person signs in there; never ask for a username, PIN or code in chat)'}`];
    if (this.itsmState.groups.length > 0) lines.push(`- the person's assignment groups: ${this.itsmState.groups.join(', ')}`);
    if (this.drafts.itsmMapping.trim()) lines.push(`- mapping (group = project = repos):`, ...this.drafts.itsmMapping.split('\n').map((l) => `  ${l}`));
    return lines;
  }

  /** The projects and repos already configured: what a group can be mapped to. */
  private knownTargets(): { projects: string[]; repos: string[] } {
    const projects = [storedProjectKey(this.drafts.projectKey) || storedProjectKey(this.savedText(JIRA_PROJECT_KEY_SETTING))].filter(Boolean);
    const repos = [this.drafts.repo.trim() || this.savedText('jobs.repo')].filter(Boolean);
    const checks = this.o.settings?.read('jobs.checks.repos').value;
    if (checks && typeof checks === 'object' && !Array.isArray(checks)) for (const r of Object.keys(checks)) if (!repos.includes(r)) repos.push(r);
    return { projects, repos };
  }

  /** Signs in: ServiceNow opens in VS Code's browser and the person signs in there. The address must be saved first: the client reads it from the settings. */
  private async itsmSignIn(): Promise<void> {
    this.skipped.delete('itsm');
    if (!this.o.itsm) {
      this.results.itsm = [{ tone: 'warn', text: 'ServiceNow is not available in this window.' }];
      this.render();
      return;
    }
    if (!this.savedText(SNOW_URL_SETTING)) {
      this.results.itsm = [{ tone: 'fail', text: 'The ServiceNow address is not saved yet, and the sign-in goes to the saved address.', next: 'Fill in the address, press Show what will be saved and save it. Then sign in.' }];
      this.render();
      return;
    }
    await this.run('itsm', "Signing in: sign in to ServiceNow in the tab of VS Code's browser that opens; J.O.B.S continues by itself once you are in", async () => {
      const r = await this.o.itsm!.signIn();
      this.itsmState = { ...this.itsmState, signedIn: await this.o.itsm!.signedIn().catch(() => this.itsmState.signedIn) };
      return r.ok ? [{ tone: 'ok', text: r.text }, { tone: 'info', text: 'Press Test read to see your records.' }] : [{ tone: 'fail', text: r.text, next: nextForFailure('itsm') }];
    }, 6 * 60_000);
  }

  /** One read as the ITSM section does it; the groups it finds fill in the mapping where they can be worked out. */
  private async itsmTest(): Promise<void> {
    this.skipped.delete('itsm');
    if (!this.o.itsm) {
      this.results.itsm = [{ tone: 'warn', text: 'ServiceNow is not available in this window.' }];
      this.render();
      return;
    }
    await this.run('itsm', 'Reading your ITSM records', async () => {
      const r = await this.o.itsm!.testRead();
      this.itsmState = { ...this.itsmState, test: { ok: r.ok, text: r.text }, groups: r.groups ?? [] };
      if (!r.ok) return [{ tone: 'fail', text: r.text, next: nextForFailure('itsm') }];
      const lines: ResultLine[] = [{ tone: 'ok', text: r.text }];
      const groups = r.groups ?? [];
      if (groups.length > 0 && !this.drafts.itsmMapping.trim()) {
        const { projects, repos } = this.knownTargets();
        const rows = deduceMapping(groups, projects, repos, mappingFromSetting(this.o.settings?.read(ITSM_MAPPING_SETTING).value));
        this.drafts = { ...this.drafts, itsmMapping: formatMapping(rows) };
        const worked = rows.filter((x) => x.deduced).length;
        lines.push({ tone: worked === rows.length ? 'ok' : 'info', text: `Mapping: ${worked} of ${rows.length} group${rows.length === 1 ? '' : 's'} worked out from what is configured.`, ...(worked < rows.length ? { next: 'Complete the lines with an empty project or repository, then show what will be saved.' } : {}) });
      }
      return lines;
    }, 3 * 60_000);
  }

  private async previewItsm(): Promise<ResultLine[]> {
    const { settings } = this.o;
    if (!settings) return this.fail('itsm', 'This window cannot save settings.');
    const d = this.drafts;
    const mapping = parseMapping(d.itsmMapping);
    if (!mapping.ok) {
      this.errors = { ...this.errors, itsmMapping: mapping.error };
      return this.fail('itsm', 'The mapping needs fixing before anything can be saved.');
    }
    this.setPending({
      snapshot: {
        id: randomUUID(),
        step: 'itsm',
        title: 'Save the ServiceNow (ITSM) settings',
        where: 'VS Code user settings (jobs.servicenow.*, jobs.itsm.*)',
        rows: [
          { label: 'ServiceNow address', value: d.itsmUrl.trim() },
          { label: 'ITSM', value: 'on' },
          ...(mapping.rows.length > 0 ? mapping.rows.map((r) => ({ label: `Group ${r.group}`, value: `${r.project || '(no project)'} / ${r.repos.join(', ') || '(no repository)'}` })) : [{ label: 'Mapping', value: 'none yet' }]),
          { label: 'Routing Rules', value: d.itsmRoutingRules.trim() ? `${d.itsmRoutingRules.trim().split('\n').length} line(s), ${d.itsmRoutingRules.trim().length} characters` : 'none' },
        ],
        note: 'No sign-in is here: you sign in in VS Code\'s browser, and J.O.B.S keeps only the session (VS Code secret storage). Your records are found as whoever is signed in.',
        confirmLabel: 'Save the ITSM settings',
      },
      apply: async () => {
        await settings.write(SNOW_URL_SETTING, d.itsmUrl.trim());
        await settings.write(ITSM_ENABLED_SETTING, true);
        await settings.write(ITSM_MAPPING_SETTING, mappingSetting(mapping.rows));
        await settings.write(ITSM_ROUTING_RULES_SETTING, d.itsmRoutingRules.trim());
        if (this.itsmState.test?.ok) this.finished.add('itsm');
        return [{ tone: 'ok', text: 'Saved the ServiceNow settings.' }, ...(this.itsmState.test?.ok ? [] : [{ tone: 'info' as const, text: 'Sign in and press Test read to finish this step.' }])];
      },
    });
    return [{ tone: 'info', text: 'Review the settings above. Nothing is saved until you confirm.' }];
  }

  /** Verify's ITSM row: a real read, when this host has ITSM, it is on, and the step was not skipped. */
  private async proveItsm(): Promise<ProofResult | undefined> {
    if (!this.o.itsm || this.skipped.has('itsm')) return undefined;
    const enabled = this.o.settings?.read(ITSM_ENABLED_SETTING).value;
    if (enabled === false) return undefined;
    if (!this.savedText(SNOW_URL_SETTING)) return { stepId: 'itsm', proofId: 'itsm', label: 'ServiceNow (ITSM)', ok: false, detail: 'not set up yet' };
    const r = await this.o.itsm.testRead().catch((err: unknown) => ({ ok: false, text: err instanceof Error ? err.message : String(err) }));
    this.itsmState = { ...this.itsmState, test: { ok: r.ok, text: r.text } };
    return { stepId: 'itsm', proofId: 'itsm', label: 'ServiceNow (ITSM)', ok: r.ok, detail: r.text };
  }

  // --- Budget portal ----------------------------------------------------------------

  /** Signs in to the portal (the existing command: the portal opens in VS Code's browser, the person signs in there). The address must be saved first: the sign-in opens the saved portal. */
  private async budgetSignIn(): Promise<void> {
    this.skipped.delete('budget');
    if (!this.o.budget) {
      this.results.budget = [{ tone: 'warn', text: 'The budget is not available in this window.' }];
      this.render();
      return;
    }
    if (!this.savedText(BUDGET_URL_SETTING)) {
      this.results.budget = [{ tone: 'fail', text: 'The portal address is not saved yet, and the sign-in opens the saved portal.', next: 'Fill in the settings, press Show what will be saved and save them. Then sign in.' }];
      this.render();
      return;
    }
    await this.run('budget', "Signing in to the developer portal: sign in in the tab of VS Code's browser that opens; J.O.B.S continues by itself once you are in", async () => {
      await this.o.budget!.signIn();
      return [{ tone: 'info', text: 'The sign-in has finished.', next: 'Press Test read to read your budget.' }];
    }, 6 * 60_000);
  }

  /** "Find my budget": the page link is opened with the sign-in, its traffic shows the budget data's address; what was learned is saved
   * (never a token), then the budget is read the way the cockpit reads it. Not found: it says so, keeps what was learned and opens Details. */
  private async budgetFind(link: string): Promise<void> {
    this.skipped.delete('budget');
    this.agentSkips.delete('budget');
    const port = this.o.budget;
    if (!port?.discover) {
      this.results.budget = [{ tone: 'warn', text: 'Find my budget is not available in this window. Enter the addresses under Details.' }];
      this.render();
      return;
    }
    const split = splitPageLink(link);
    if (!split.ok) {
      this.errors = { ...this.errors, budgetLink: split.error };
      this.results.budget = [{ tone: 'fail', text: split.error }];
      this.render();
      return;
    }
    this.budgetState = { ...this.budgetState, choice: 'yes' };
    this.drafts = { ...this.drafts, budgetLink: split.url };
    await this.run('budget', "Opening your budget page in VS Code's browser: sign in there if it asks; J.O.B.S then finds your budget by itself", async (ctl) => {
      const report = await port.discover!(split.url);
      const settings = this.o.settings;
      const writes = discoverySettings(report);
      if (settings) for (const [key, value] of writes) await settings.write(key, value);
      const learned = new Map(writes);
      const draft = (key: string): string | undefined => (typeof learned.get(key) === 'string' ? (learned.get(key) as string) : undefined);
      this.drafts = {
        ...this.drafts,
        budgetUrl: draft(BUDGET_URL_SETTING) ?? this.drafts.budgetUrl,
        budgetLoginPath: draft(BUDGET_LOGIN_PATH_SETTING) ?? this.drafts.budgetLoginPath,
        budgetPath: draft(BUDGET_PATH_SETTING) ?? this.drafts.budgetPath,
        budgetTokenUrl: draft(BUDGET_TOKEN_URL_SETTING) ?? this.drafts.budgetTokenUrl,
        budgetClientId: draft(BUDGET_CLIENT_ID_SETTING) ?? this.drafts.budgetClientId,
      };
      const lines = discoveryLines(report, settings !== undefined);
      if (!report.found) {
        if (report.signedIn) this.budgetState = { ...this.budgetState, details: true };
        return lines;
      }
      if (!settings) return lines;
      ctl.progress('Reading your budget the way the cockpit will');
      const r = await this.readBudget();
      if (r.ok) this.finished.add('budget');
      return [...lines, r.ok ? { tone: 'ok', text: `Checked: ${r.text}` } : { tone: 'fail', text: `The check read failed: ${r.text}`, next: nextForFailure('budget') }];
    }, 6 * 60_000);
  }

  /** The Setup agent's budgetPage: the same "Find my budget", with its lines as the answer. */
  async findBudgetForAgent(link: string): Promise<string> {
    if (!this.o.budget) return 'The budget is not available in this window.';
    if (this.busy) return 'The wizard is busy with another check. Try again in a moment.';
    await this.budgetFind(link);
    return (this.results.budget ?? []).map((l) => `${l.tone === 'fail' ? 'FAILED: ' : ''}${plain(l.text)}${l.next ? ` Next: ${plain(l.next)}` : ''}`).join('\n');
  }

  /** One read of the portal, as the cockpit's bar does it. */
  private async budgetTest(): Promise<void> {
    this.skipped.delete('budget');
    if (!this.o.budget) {
      this.results.budget = [{ tone: 'warn', text: 'The budget is not available in this window.' }];
      this.render();
      return;
    }
    await this.run('budget', 'Reading your budget from the developer portal', async () => {
      const r = await this.readBudget();
      if (r.ok && this.savedText(BUDGET_URL_SETTING)) this.finished.add('budget');
      return r.ok ? [{ tone: 'ok', text: r.text }] : [{ tone: 'fail', text: r.text, next: nextForFailure('budget') }];
    }, 3 * 60_000);
  }

  private async readBudget(): Promise<{ ok: boolean; text: string }> {
    const r = await this.o.budget!.testRead().catch((err: unknown) => ({ ok: false, text: err instanceof Error ? err.message : String(err) }));
    this.budgetState = { ...this.budgetState, test: { ok: r.ok, text: r.text } };
    return r;
  }

  private async previewBudget(): Promise<ResultLine[]> {
    const { settings } = this.o;
    if (!settings) return this.fail('budget', 'This window cannot save settings.');
    const d = this.drafts;
    const values: [string, string, string][] = [
      ['Portal address', BUDGET_URL_SETTING, d.budgetUrl.trim().replace(/\/+$/, '')],
      ['Budget endpoint', BUDGET_PATH_SETTING, d.budgetPath.trim()],
      ['Token endpoint', BUDGET_TOKEN_URL_SETTING, d.budgetTokenUrl.trim()],
      ['Client id', BUDGET_CLIENT_ID_SETTING, d.budgetClientId.trim()],
      ['Sign-in page', BUDGET_LOGIN_PATH_SETTING, d.budgetLoginPath.trim() || '/'],
    ];
    this.setPending({
      snapshot: {
        id: randomUUID(),
        step: 'budget',
        title: 'Save the developer portal settings',
        where: 'VS Code user settings (jobs.budget.portal.*)',
        rows: [...values.map(([label, , value]) => ({ label, value: value || '(not set)' })), { label: 'Budget portal', value: 'on' }],
        note: "No secret is here: the portal sign-in is kept in VS Code secret storage when you sign in, and when it ends the portal page opens again in VS Code's browser for you to sign in.",
        confirmLabel: 'Save the portal settings',
      },
      apply: async () => {
        for (const [, key, value] of values) await settings.write(key, value || undefined);
        await settings.write(BUDGET_ENABLED_SETTING, true);
        this.budgetState = { ...this.budgetState, choice: 'yes' };
        if (this.budgetState.test?.ok) this.finished.add('budget');
        return [{ tone: 'ok', text: 'Saved the developer portal settings.' }, ...(this.budgetState.test?.ok ? [] : [{ tone: 'info' as const, text: 'Sign in and press Test read to finish this step.' }])];
      },
    });
    return [{ tone: 'info', text: 'Review the settings above. Nothing is saved until you confirm.' }];
  }

  /** Verify's Budget portal row: skipped when the person has no portal budget (or never set one up), else a real read. */
  private async proveBudget(): Promise<ProofResult | { skipped: string } | undefined> {
    if (!this.o.budget) return undefined;
    const enabled = this.o.settings?.read(BUDGET_ENABLED_SETTING).value;
    if (this.budgetState.choice === 'no' || enabled === false) return { skipped: 'Skipped: you have no developer portal budget. Not checked.' };
    if (this.skipped.has('budget')) return { skipped: 'Skipped. Not checked.' };
    const url = this.savedText(BUDGET_URL_SETTING);
    if (!url && this.budgetState.choice !== 'yes') return { skipped: 'Skipped: no developer portal is set up. Not checked.' };
    const base = { stepId: 'budget', proofId: 'budget-portal', label: 'Budget portal' } as const;
    if (!url) return { ...base, ok: false, detail: 'not set up yet: the portal address is not saved (jobs.budget.portal.url)' };
    // A page address saved as the budget endpoint (or none at all) is said plainly, with the way out, instead of a failed read.
    const budgetPath = this.savedText(BUDGET_PATH_SETTING);
    const findIt = 'Press Find my budget with the link of the page where you see your budget (in the Setup chat: jobsSetupApply key "budgetPage").';
    if (!budgetPath) return { ...base, ok: false, detail: `the budget endpoint is not known yet (jobs.budget.portal.budgetPath). ${findIt}` };
    if (budgetPathIsPage(budgetPath, this.savedText(BUDGET_LOGIN_PATH_SETTING) || '/', url)) return { ...base, ok: false, detail: `the budget endpoint ${budgetPath} is the web page you open in a browser, not the budget data behind it. ${findIt}` };
    const r = await this.readBudget();
    return { ...base, ok: r.ok, detail: r.text };
  }

  // --- AWS ---------------------------------------------------------------------------------------------------------

  /** Looks for the AWS CLI (version 2) and its profiles: one row per profile, or a profile proposed when it has none. Reads names only. */
  private async awsDetect(): Promise<void> {
    if (!this.o.aws) {
      this.results.aws = [{ tone: 'warn', text: 'AWS is not available in this window.' }];
      this.render();
      return;
    }
    await this.run('aws', 'Looking for the AWS CLI and your profiles', async () => {
      const found = await this.o.aws!.detect();
      this.awsState = { ...this.awsState, detected: found };
      if (!found.installed) return [{ tone: 'fail', text: 'The AWS CLI is not installed (or not found on this machine).', next: "Press Install the AWS CLI (version 2), then Detect again. Or press I don't use AWS." }];
      if (found.problem) return [{ tone: 'fail', text: found.problem, next: 'Install the AWS CLI version 2, then press Detect again.' }];
      if (found.profiles.length > 0) {
        const read = (k: string): unknown => this.o.settings?.read(k).value;
        const rows = awsRowsFor(found.profiles, { profiles: read(AWS_PROFILES_SETTING), profile: read(AWS_PROFILE_SETTING), region: read(AWS_REGION_SETTING) });
        const saved = read(AWS_DEFAULT_PROFILE_SETTING);
        this.awsState = { ...this.awsState, rows, defaultEnv: proposedDefaultEnv(rows, this.awsState.defaultEnv ?? (typeof saved === 'string' ? saved : undefined)) };
      } else {
        const profile = proposedProfile(this.drafts.awsProfile, found.profiles);
        if (profile !== this.drafts.awsProfile) this.drafts = { ...this.drafts, awsProfile: profile };
        this.awsState = { ...this.awsState, rows: undefined, defaultEnv: undefined };
      }
      const n = found.profiles.length;
      return [
        {
          tone: 'info',
          text: `Found ${found.version ?? 'the AWS CLI'}${n ? ` and ${n} profile${n === 1 ? '' : 's'}` : ', no profile yet'}.`,
          next: n
            ? 'Tick each profile J.O.B.S may use, name its environment (like non-prod or prod), give a region if you like, tick Prod for production, pick the default, press Connect to prove them, then Show what will be saved.'
            : 'Pick the profile (and a region if you like), press Connect to prove it, then Show what will be saved.',
        },
      ];
    }, 60_000);
  }

  /** The included rows, checked; a string says what to fix. */
  private awsRowsReady(): string | undefined {
    const rows = this.awsState.rows ?? [];
    const bad = awsRowErrors(rows);
    const { awsRows, ...fields } = bad;
    this.errors = { ...this.errors, ...fields };
    if (awsRows) return awsRows;
    return Object.keys(fields).length ? 'Some fields need fixing first.' : undefined;
  }

  /** Proves the profile as typed (or, with rows, every included profile): one `sts get-caller-identity` each. An expired SSO sign-in offers
   * `aws sso login` in a terminal. */
  private async awsTest(): Promise<void> {
    this.skipped.delete('aws');
    if (!this.o.aws) {
      this.results.aws = [{ tone: 'warn', text: 'AWS is not available in this window.' }];
      this.render();
      return;
    }
    if (this.awsState.rows) {
      const bad = this.awsRowsReady();
      if (bad) {
        this.results.aws = this.fail('aws', bad);
        this.render();
        return;
      }
      await this.run('aws', 'Asking AWS who you are in each profile (sts get-caller-identity)', async () => {
        const r = await this.proveAwsRows((this.awsState.rows ?? []).filter((x) => x.use).map((x) => ({ env: x.env.trim(), profile: x.profile, region: x.region.trim(), ...(x.account ? { account: x.account } : {}) })));
        const mapping = awsMappingFrom(this.awsState.rows ?? []);
        if (r.ok && this.o.settings?.read(AWS_ENABLED_SETTING).value === true && JSON.stringify(this.o.settings.read(AWS_PROFILES_SETTING).value ?? {}) === JSON.stringify(mapping)) this.finished.add('aws');
        const lines: ResultLine[] = r.lines.map((l) => ({ tone: l.ok ? 'ok' : 'fail', text: l.text }));
        return [...lines, r.ok ? { tone: 'info', text: 'Every included profile answered.', next: 'Press Show what will be saved to keep these environments.' } : { tone: 'fail', text: 'Not every included profile answered (in the AWS account its environment expects, when one is set).', next: this.awsState.ssoExpired ? 'Press Sign in with aws sso login, finish in the browser, then press Connect again.' : nextForFailure('aws') }];
      }, 120_000);
      return;
    }
    const bad = { awsProfile: validateAwsProfile(this.drafts.awsProfile), awsRegion: validateAwsRegion(this.drafts.awsRegion) };
    if (bad.awsProfile || bad.awsRegion) {
      this.errors = { ...this.errors, ...(bad.awsProfile ? { awsProfile: bad.awsProfile } : {}), ...(bad.awsRegion ? { awsRegion: bad.awsRegion } : {}) };
      this.results.aws = this.fail('aws', 'Some fields need fixing first.');
      this.render();
      return;
    }
    await this.run('aws', 'Asking AWS who you are (sts get-caller-identity)', async () => {
      const r = await this.proveAwsWith(this.drafts.awsProfile.trim(), this.drafts.awsRegion.trim());
      if (r.ok && this.o.settings?.read(AWS_ENABLED_SETTING).value === true && this.savedText(AWS_PROFILE_SETTING) === this.drafts.awsProfile.trim()) this.finished.add('aws');
      if (r.ok) return [{ tone: 'ok', text: r.text, next: 'Press Show what will be saved to keep this profile.' }];
      return [{ tone: 'fail', text: r.text, next: this.awsState.ssoExpired ? 'Press Sign in with aws sso login, finish in the browser, then press Connect again.' : nextForFailure('aws') }];
    }, 90_000);
  }

  private async proveAwsWith(profile: string, region: string): Promise<{ ok: boolean; text: string }> {
    const r = await this.o.aws!.whoAmI(profile, region).catch((err: unknown) => ({ ok: false, text: err instanceof Error ? err.message : String(err), kind: undefined }));
    const expired = !r.ok && r.kind === 'sso-expired';
    this.awsState = { ...this.awsState, test: { ok: r.ok, text: r.text }, ssoExpired: expired, ...(expired ? { ssoProfile: profile } : { ssoProfile: undefined }) };
    return r;
  }

  /** Proves each environment's profile (together); every one must answer, in the account it expects when `jobs.aws.profiles` names one.
   * The first expired SSO sign-in is the one the button signs in. */
  private async proveAwsRows(envs: readonly { env: string; profile: string; region: string; account?: string; accountProblem?: string }[]): Promise<{ ok: boolean; lines: { ok: boolean; text: string }[] }> {
    const ids = await Promise.all(envs.map((e) => this.o.aws!.whoAmI(e.profile, e.region).catch((err: unknown): AwsIdentity => ({ ok: false, text: err instanceof Error ? err.message : String(err) }))));
    const proofs: NonNullable<AwsStepState['proofs']> = { ...(this.awsState.proofs ?? {}) };
    const lines = envs.map((e, i) => {
      const id = ids[i]!;
      const wrong = awsAccountMismatch({ name: e.env, profile: e.profile, prod: false, ...(e.account ? { account: e.account } : {}), ...(e.accountProblem ? { accountProblem: e.accountProblem } : {}) }, id.ok ? id.account : undefined);
      const ok = id.ok && !wrong;
      proofs[e.profile] = { ok, text: id.text, region: e.region };
      return { ok, text: `${e.env}: ${id.text}${wrong ? ` Wrong AWS account: ${wrong}` : ''}` };
    });
    const expired = envs.find((_e, i) => !ids[i]!.ok && ids[i]!.kind === 'sso-expired');
    const ok = envs.length > 0 && lines.every((x) => x.ok);
    this.awsState = { ...this.awsState, proofs, test: { ok, text: lines.map((l) => l.text).join(' ') }, ssoExpired: !!expired, ssoProfile: expired?.profile };
    return { ok, lines };
  }

  /** `aws sso login`, by the absolute path when the person set one in `jobs.aws.cliPath` (the terminal may not have it on PATH). */
  private awsLoginCommand(profile: string | undefined): string {
    const base = ssoLoginCommand(profile);
    const cli = this.savedText('jobs.aws.cliPath');
    if (!cli || cli === 'aws' || !/[\\/]/.test(cli) || cli.includes("'")) return base;
    return base.replace(/^aws/, process.platform === 'win32' ? `& '${cli}'` : `'${cli}'`);
  }

  private async previewAws(): Promise<ResultLine[]> {
    const { settings } = this.o;
    if (!settings) return this.fail('aws', 'This window cannot save settings.');
    const rows = this.awsState.rows;
    const keys = rows ? [AWS_ENABLED_SETTING, AWS_PROFILES_SETTING, AWS_DEFAULT_PROFILE_SETTING] : [AWS_ENABLED_SETTING, AWS_PROFILE_SETTING, AWS_REGION_SETTING];
    // A setting the installed J.O.B.S does not know yet: VS Code would refuse the write, so say the cause before anything is shown.
    const unknown = keys.map((k) => unregisteredText(settings, k)).find((m) => m !== undefined);
    if (unknown) return this.fail('aws', unknown);
    const note = 'No key or secret is here: the AWS CLI signs in with your profiles, as it does in your terminal. Every chat may read AWS (describe, list, get, logs); a change runs only through jobsAwsWrite, on the allow-list first and then checked by the Planner in development, and a change in a Prod environment always comes to you.';
    if (rows) {
      const bad = this.awsRowsReady();
      if (bad) return this.fail('aws', bad);
      const mapping = awsMappingFrom(rows);
      const defaultEnv = proposedDefaultEnv(rows, this.awsState.defaultEnv);
      const proved = rows.filter((r) => r.use).every((r) => this.awsState.proofs?.[r.profile]?.ok === true && this.awsState.proofs[r.profile]!.region === r.region.trim());
      const legacy = [AWS_PROFILE_SETTING, AWS_REGION_SETTING].filter((k) => settings.read(k).userSet);
      this.setPending({
        snapshot: {
          id: randomUUID(),
          step: 'aws',
          title: 'Save the AWS environments',
          where: `VS Code user settings (${keys.join(', ')}${legacy.length ? `; ${legacy.join(' and ')} cleared: superseded` : ''})`,
          rows: [
            { label: 'AWS', value: 'on' },
            ...Object.entries(mapping).map(([env, e]) => ({ label: `Environment ${env}`, value: `profile ${e.profile}, region ${e.region ?? "the profile's own"}${e.account ? `, account ${e.account}` : ''}${e.prod ? ', PROD: every change goes to you' : ''}` })),
            { label: 'Default environment', value: defaultEnv },
          ],
          note,
          confirmLabel: 'Save the AWS settings',
        },
        apply: async () => {
          try {
            await settings.write(AWS_ENABLED_SETTING, true);
            await settings.write(AWS_PROFILES_SETTING, mapping);
            await settings.write(AWS_DEFAULT_PROFILE_SETTING, defaultEnv);
            for (const k of legacy) await settings.write(k, undefined);
          } catch (err) {
            return this.fail('aws', writeErrorText(err, AWS_PROFILES_SETTING, settings.installedVersion));
          }
          this.awsState = { ...this.awsState, choice: 'yes', defaultEnv };
          if (proved) this.finished.add('aws');
          return [{ tone: 'ok', text: `Saved ${Object.keys(mapping).length} AWS environment${Object.keys(mapping).length === 1 ? '' : 's'}.` }, ...(proved ? [] : [{ tone: 'info' as const, text: 'Press Connect to prove every profile and finish this step.' }])];
        },
      });
      return [{ tone: 'info', text: 'Review the settings above. Nothing is saved until you confirm.' }];
    }
    const profile = this.drafts.awsProfile.trim();
    const region = this.drafts.awsRegion.trim();
    const proved = this.awsState.test?.ok === true;
    this.setPending({
      snapshot: {
        id: randomUUID(),
        step: 'aws',
        title: 'Save the AWS settings',
        where: 'VS Code user settings (jobs.aws.enabled, jobs.aws.profile, jobs.aws.region)',
        rows: [
          { label: 'AWS', value: 'on' },
          { label: 'Profile', value: profile || 'the default credentials' },
          { label: 'Region', value: region || "the profile's own" },
        ],
        note,
        confirmLabel: 'Save the AWS settings',
      },
      apply: async () => {
        try {
          await settings.write(AWS_ENABLED_SETTING, true);
          await settings.write(AWS_PROFILE_SETTING, profile || undefined);
          await settings.write(AWS_REGION_SETTING, region || undefined);
        } catch (err) {
          return this.fail('aws', writeErrorText(err, AWS_PROFILE_SETTING, settings.installedVersion));
        }
        this.awsState = { ...this.awsState, choice: 'yes' };
        if (proved) this.finished.add('aws');
        return [{ tone: 'ok', text: 'Saved the AWS settings.' }, ...(proved ? [] : [{ tone: 'info' as const, text: 'Press Connect to prove the profile and finish this step.' }])];
      },
    });
    return [{ tone: 'info', text: 'Review the settings above. Nothing is saved until you confirm.' }];
  }

  /** Verify's AWS row: only when AWS is on (jobs.aws.enabled), a real `sts get-caller-identity` with each saved environment's profile (every
   * one of jobs.aws.profiles must answer), else the older single profile and region. */
  private async proveAws(): Promise<ProofResult | undefined> {
    if (!this.o.aws || this.o.settings?.read(AWS_ENABLED_SETTING).value !== true) return undefined;
    const envs = awsEnvsFrom({ profiles: this.o.settings.read(AWS_PROFILES_SETTING).value }).filter((e) => e.profile);
    if (envs.length > 0) {
      const r = await this.proveAwsRows(envs.map((e) => ({ env: e.name, profile: e.profile!, region: e.region ?? '', ...(e.account ? { account: e.account } : {}), ...(e.accountProblem ? { accountProblem: e.accountProblem } : {}) })));
      return { stepId: 'aws', proofId: 'aws-identity', label: 'AWS', ok: r.ok, detail: r.lines.map((l) => l.text).join(' ') };
    }
    const r = await this.proveAwsWith(this.savedText(AWS_PROFILE_SETTING), this.savedText(AWS_REGION_SETTING));
    return { stepId: 'aws', proofId: 'aws-identity', label: 'AWS', ok: r.ok, detail: r.text };
  }

  private async previewMode(): Promise<ResultLine[]> {
    const { engine, paths } = this.o;
    const mode = this.drafts.mode;
    this.setPending({
      snapshot: {
        id: randomUUID(),
        step: 'mode',
        title: 'Save the mode J.O.B.S opens in',
        where: paths.modeSettingsPath,
        rows: [{ label: 'Opens in', value: mode === 'po' ? 'PO mode' : 'Dev mode' }],
        confirmLabel: 'Save this choice',
      },
      apply: async () => {
        engine.setMode(mode);
        await engine.persistMode();
        this.finished.add('mode');
        return [{ tone: 'ok', text: `Saved. J.O.B.S will open in ${mode === 'po' ? 'PO' : 'Dev'} mode.` }];
      },
    });
    return [{ tone: 'info', text: 'Review the choice above. Nothing is saved until you confirm.' }];
  }

  private async previewMemory(): Promise<ResultLine[]> {
    const { engine, paths } = this.o;
    const settings = this.memoryFromDrafts();
    engine.setMemorySettings(settings);
    this.setPending({
      snapshot: {
        id: randomUUID(),
        step: 'memory',
        title: 'Save what J.O.B.S may remember',
        where: paths.memorySettingsPath,
        rows: [
          { label: 'Files I work on', value: settings.recordFiles ? 'remembered' : 'not remembered' },
          { label: 'Git activity', value: settings.recordGit ? 'remembered' : 'not remembered' },
          { label: 'Terminal commands', value: settings.recordTerminal ? 'remembered' : 'not remembered' },
          { label: 'Chat prompts', value: settings.recordChat ? 'remembered' : 'not remembered' },
          { label: 'Never recorded', value: settings.neverRecordGlobs.join('   ') || 'nothing excluded' },
          { label: 'Pause shortcut', value: settings.pauseHotkey },
        ],
        confirmLabel: 'Save these choices',
      },
      apply: async () => {
        await engine.persistMemorySettings();
        this.finished.add('memory');
        return [{ tone: 'ok', text: 'Saved your memory and privacy choices.' }];
      },
    });
    return [{ tone: 'info', text: 'Review the choices above. Nothing is saved until you confirm.' }];
  }

  private memoryFromDrafts(): MemorySettings {
    const d = this.drafts;
    return {
      recordFiles: d.recordFiles,
      recordGit: d.recordGit,
      recordTerminal: d.recordTerminal,
      recordChat: d.recordChat,
      neverRecordGlobs: parseGlobs(d.neverRecordGlobs),
      pauseHotkey: d.pauseHotkey.trim() || DEFAULT_MEMORY_SETTINGS.pauseHotkey,
    };
  }

  private async onConfirm(previewId: string): Promise<void> {
    const pending = this.pending;
    if (!pending || this.busy || pending.snapshot.id !== previewId) {
      // Unknown, already used, cancelled or dropped: nothing is written.
      this.results[this.currentStep()] = [{ tone: 'info', text: 'Nothing was written. That preview is no longer valid.', next: 'Press Show what will be written again.' }];
      this.render();
      return;
    }
    if (pending.fingerprint !== this.fingerprint()) {
      this.pending = undefined;
      this.results[pending.snapshot.step] = [{ tone: 'warn', text: 'The fields changed after the preview, so nothing was written.', next: 'Show what will be written again.' }];
      this.render();
      return;
    }
    this.pending = undefined; // single use: a second confirm finds nothing.
    await this.run(pending.snapshot.step, 'Writing', pending.apply);
  }

  // --- Verify ------------------------------------------------------------------------

  /** Verify's Jira row: the saved address (else the step's), with the saved Jira token. */
  private async verifyJira(ctl?: ActionControl): Promise<ProofResult> {
    const t = this.jiraTarget();
    if (!t.url) return { stepId: 'jira', proofId: 'jira-list-projects', label: 'Jira', ok: false, detail: 'not set up yet: no Jira address is saved (jobs.jira.url)' };
    if (!this.tokenSaved) return { stepId: 'jira', proofId: 'jira-list-projects', label: 'Jira', ok: false, detail: 'not set up yet: no Jira token is saved' };
    return this.o.engine.proveJira(t.url, t.projectKey, ctl);
  }

  private async doVerify(scope: 'all' | 'connections' | 'health', ctl?: ActionControl): Promise<ResultLine[]> {
    const { engine } = this.o;
    const ran: ProofResult[] = [];
    const rows: VerifyRow[] = [];
    const notes: ResultLine[] = [];
    const add = (p: ProofResult): void => {
      ran.push(p);
      this.recordCheck(p);
      rows.push({ label: p.label, tone: !p.ok ? 'fail' : /warnings:/.test(p.detail) ? 'warn' : 'pass', detail: plain(p.detail), fixStep: p.ok ? undefined : p.stepId });
    };
    const skipRow = (id: StepId, detail = 'Skipped. Not checked.'): void => void rows.push({ label: stepLabel(id), tone: 'warn', detail, fixStep: id });
    const skipped = (id: StepId) => this.skipped.has(id);

    if (scope !== 'health') {
      await this.refreshTokens();
      // The retired connector's addresses go into the settings and its entry leaves mcp.json, before anything is proved.
      const moved = await this.migrateLegacy();
      if (moved) notes.push({ tone: 'info', text: moved });
      await this.ensurePlan();
      // In the step order: Copilot, Global instructions, GitHub, Jira, Confluence, ServiceNow (ITSM), Budget portal, AWS; then Health.
      if (skipped('copilot')) skipRow('copilot');
      else add(await engine.proveCopilot());
      if (skipped('globalInstructions')) skipRow('globalInstructions');
      else add(await engine.proveInstructionsLoaded());
      if (skipped('github')) skipRow('github');
      else add(await engine.proveGithub(this.drafts.repo.trim() || this.savedText('jobs.repo') || undefined));
      if (skipped('jira')) skipRow('jira');
      else add(await this.verifyJira(ctl));
      if (skipped('confluence')) skipRow('confluence');
      else add(await this.proveConfluenceHealing(this.savedText(CONFLUENCE_URL_SETTING) || this.drafts.confluenceUrl.trim(), ctl));
      if (skipped('itsm')) skipRow('itsm');
      else {
        const itsm = await this.proveItsm();
        if (itsm) add(itsm);
      }
      const budget = await this.proveBudget();
      if (budget && 'skipped' in budget) skipRow('budget', budget.skipped);
      else if (budget) add(budget);
      // AWS, only when it is on.
      const aws = await this.proveAws();
      if (aws) add(aws);
      // PO mode, after the connections: its projects must be visible to the Jira token.
      const po = await this.provePo();
      if (po) add(po);
      // Nested sub-agents is required: the row fails while it is off, with its one-click fix.
      if (this.o.settings) {
        const nested = proveNestedSubagents(this.o.settings);
        add(nested);
        const row = rows[rows.length - 1]!;
        rows[rows.length - 1] = { ...row, fixStep: undefined, ...(nested.ok ? {} : { fixControl: { control: 'subagentsOn', label: 'Turn it on' } }) };
      }
    }
    if (scope !== 'connections') {
      const health = await engine.proveHealth();
      if (health) add(health);
    }
    this.verifyRows = rows;

    const passed = ran.length > 0 && verifyPassed(ran);
    const failing = rows.filter((r) => r.tone === 'fail').length;
    // The guided setup is concluded only when every step is done or skipped.
    const left = this.guided === true ? stepsLeft(this.agentSteps()) : [];
    if (passed && scope === 'all' && left.length > 0) {
      this.setupComplete = false;
      return [...notes, { tone: 'warn', text: `Every check that ran passed, but setup is not concluded. Still to do: ${left.map((l) => AGENT_STEP_TITLES[l.id]).join(', ')}.` }];
    }
    if (passed && scope === 'all') {
      this.setupComplete = true;
      this.o.onSetupCompleted?.();
      return [...notes, { tone: 'ok', text: 'Every check passed. Setup is complete.' }];
    }
    if (passed) {
      return [...notes, { tone: 'ok', text: 'Every check that ran passed. Run all checks to finish setup.' }];
    }
    this.setupComplete = false;
    return [
      ...notes,
      {
        tone: 'fail',
        text: ran.length === 0 ? 'No check could run.' : `${failing} check${failing === 1 ? '' : 's'} did not pass.`,
        next: nextForFailure('verify'),
      },
    ];
  }
}

function stepLabel(id: StepId): string {
  return STEP_TITLES[id];
}

/** A convenience for the production panel: suggest the Confluence address as the Jira one is typed. */
export { suggestConfluenceUrl };

/** A proof as a Verify row (the same mapping `doVerify` uses). */
function rowOf(p: ProofResult): Pick<VerifyRow, 'tone' | 'detail'> {
  return { tone: !p.ok ? 'fail' : /warnings:/.test(p.detail) ? 'warn' : 'pass', detail: plain(p.detail) };
}
