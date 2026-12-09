// The wizard's step engine (the design notes A5, milestone M1's "step
// engine" requirement). Sequences STEP_IDS, holds the accumulated wizard
// state, and is the one place that calls each step's pure logic against the
// injected ports. Free of `vscode` — wizardPanel.ts is the thin webview
// wiring on top of this, and every test in this directory drives an engine
// built from fakePorts.ts instead.

import { STEP_IDS, type StepId, type ExecMode, type ScanFinding, type DiffResult, type ProofResult } from './types.js';
import type { CommandRunner, FsPort, CopilotChatDetector, CopilotPort, ProbePromptPort, InstructionsConfigPort, McpLauncher, SecretInputPort, HealthAuditPort } from './ports.js';
import { proveHealth } from './healthStep.js';
import { runScan } from './scanStep.js';
import { listCopilotModels, proveCopilot, provePromptShape, type CopilotScanResult } from './copilotStep.js';
import {
  instructionsFilePathFor,
  probeInstructionsLocation,
  planInstructionsWrite,
  writeInstructions,
  verifyInstructionsLoaded,
  type InstructionsSeed,
} from './globalInstructionsStep.js';
import { proveGithub } from './githubStep.js';
import type { GhState } from './ghStatus.js';
import { TOKEN_INPUT_ID } from './atlassianStep.js';
import { detectJiraContext, proveJira, type JiraFor } from './jiraStep.js';
import { detectConfluenceContext, proveConfluenceAt, type ConfluenceFor, type ConfluenceProofOutcome } from '../confluence/wizardStep.js';
import type { ConfluenceReadPort } from '../confluence/types.js';
import { createConfluenceClient } from '../confluence/factory.js';
import { createJiraClient } from '../jira/factory.js';
import type { JiraReadPort } from '../jira/types.js';
import { DEFAULT_CONNECT_OPTIONS, STAGE_TEXT, type AtlassianConnectOptions, type McpTimeouts } from './mcpStages.js';
import { DEFAULT_MODE, writeModeDefault, describeModeRestriction } from './modeStep.js';
import { DEFAULT_MEMORY_SETTINGS, writeMemorySettings, type MemorySettings } from './memoryStep.js';
import { inspectMachine } from './setupInspect.js';
import { proposeSetup, type SetupFacts, type SetupPicker, type SetupProposal } from './setupProposal.js';

export interface WizardPorts {
  runner: CommandRunner;
  fs: FsPort;
  detectCopilotChat: CopilotChatDetector;
  copilot: CopilotPort;
  probePrompt: ProbePromptPort;
  instructionsConfig: InstructionsConfigPort;
  /** No longer used (Jira and Confluence are reached over REST, no connector). Optional so existing callers stand. */
  mcpLauncher?: McpLauncher;
  secrets: SecretInputPort;
  /** D6: the health audit that feeds Verify. Optional so a wizard built
   * without a sidecar (and every pre-D6 test) still works. */
  health?: HealthAuditPort;
  /** The `jobs.atlassian.*` settings (the connect time limits; the controller's watchdog adds them up). Optional: the defaults apply. */
  atlassian?: () => AtlassianConnectOptions;
  /** A Jira client for an address and token (J.O.B.S talks to Jira over REST itself). Optional: the default builds one from the environment's proxy. */
  jira?: (url: string, token: string) => JiraReadPort;
  /** A Confluence REST client for an address and token (`jobs.confluence.*`, the client the editor uses). Optional: the default builds one from the environment's proxy. */
  confluence?: (url: string, token: string) => ConfluenceReadPort;
  /** The AI-driven setup: what the inspection reads from the editor. Optional: without it the inspection sees no folder and no setting. */
  setup?: SetupHostPorts;
}

/** What the setup inspection needs from the editor, and the light model that picks between candidates it found. */
export interface SetupHostPorts {
  folders(): string[];
  /** The routed repositories' checkouts (`jobs.routing.repos` paths). */
  repos?(): string[];
  /** A `jobs.*` setting by its key without the `jobs.` prefix (`repo`, `jira.url`, ...). */
  setting(key: string): unknown;
  env?(name: string): string | undefined;
  picker?: SetupPicker;
  /** Called when the model was needed and could not answer (the resilience rule: a closed, sanitised report). */
  report?(reason: string): Promise<void> | void;
}

/** What a long-running action is given: a cancel signal and a way to say which stage it is in. */
export interface ActionControl {
  signal?: AbortSignal;
  progress(text: string): void;
}

export interface WizardPaths {
  mcpConfigPath: string;
  /** Only used by the scan step's "already adopted?" check — the real
   * write target is probed fresh via `instructionsConfig`. */
  scanInstructionsHintPath: string;
  modeSettingsPath: string;
  memorySettingsPath: string;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

const JIRA_TOKEN_DESCRIPTION = 'Jira personal access token (also used for Confluence unless you enter a separate one)';

/** The Jira client the wizard tests with: made per address, with the token the secret box holds. */
async function jiraFactoryFor(ports: WizardPorts, secrets: SecretInputPort): Promise<JiraFor> {
  const token = await secrets.getSecret(TOKEN_INPUT_ID, JIRA_TOKEN_DESCRIPTION);
  return (url) => (ports.jira ? ports.jira(url, token) : createJiraClient({ env: { ...process.env, JOBS_JIRA_PAT: token }, url: () => url }));
}

/** The Confluence client the wizard tests with: made per address, with the token kept under `tokenId` (Confluence's own, or the Jira one when shared). */
async function confluenceFactoryFor(ports: WizardPorts, secrets: SecretInputPort, tokenId: string): Promise<ConfluenceFor> {
  const token = await secrets.getSecret(tokenId, tokenId === TOKEN_INPUT_ID ? JIRA_TOKEN_DESCRIPTION : 'Confluence personal access token');
  return (url) => (ports.confluence ? ports.confluence(url, token) : createConfluenceClient({ env: { ...process.env, JOBS_CONFLUENCE_PAT: token }, url: () => url }));
}

/** What Verify proves for Jira and Confluence: the saved addresses (else what the steps hold), and which stored token Confluence uses. */
export interface ConnectionTargets {
  jira?: { url: string; projectKey?: string };
  confluence?: { url: string; tokenId: string; spaces?: readonly string[]; jiraUrl?: string };
}

const notSetUp = (stepId: 'jira' | 'confluence', detail: string): ProofResult =>
  stepId === 'jira'
    ? { stepId, proofId: 'jira-list-projects', label: 'Jira', ok: false, detail }
    : { stepId, proofId: 'confluence-list-spaces', label: 'Confluence', ok: false, detail };

export class WizardEngine {
  private index = 0;
  private lastScan: ScanFinding[] = [];
  private instructionsFilePath: string | undefined;
  private instructionsDir: string | undefined;
  private instructionsPlan: DiffResult | undefined;
  private mode: ExecMode = DEFAULT_MODE;
  private memory: MemorySettings = DEFAULT_MEMORY_SETTINGS;
  private proofs = new Map<string, ProofResult>();
  private ghState: GhState | undefined;
  private setupFacts: SetupFacts | undefined;
  private setupProposal: SetupProposal | undefined;

  constructor(
    private readonly ports: WizardPorts,
    private readonly paths: WizardPaths,
  ) {}

  get currentStepId(): StepId {
    return STEP_IDS[this.index]!;
  }

  get currentIndex(): number {
    return this.index;
  }

  goTo(index: number): void {
    this.index = clamp(index, 0, STEP_IDS.length - 1);
  }

  next(): void {
    this.goTo(this.index + 1);
  }

  back(): void {
    this.goTo(this.index - 1);
  }

  // --- Step 1: Scan & adopt ------------------------------------------------

  async scan(): Promise<ScanFinding[]> {
    this.lastScan = await runScan(
      { runner: this.ports.runner, fs: this.ports.fs, detectCopilotChat: this.ports.detectCopilotChat },
      { mcpConfigPath: this.paths.mcpConfigPath, instructionsPath: this.paths.scanInstructionsHintPath },
    );
    return this.lastScan;
  }

  get lastScanResult(): ScanFinding[] {
    return this.lastScan;
  }

  // --- Step 2: Copilot -------------------------------------------------

  async listCopilotModels(): Promise<CopilotScanResult> {
    return listCopilotModels(this.ports.copilot);
  }

  async proveCopilot(): Promise<ProofResult> {
    const result = await proveCopilot(this.ports.copilot);
    this.recordProof(result);
    return result;
  }

  /** A5b: the literal-production-prompt-shape proof, alongside (not folded
   * into) the consent-triggering `proveCopilot` above. Kept out of
   * `verify()`'s 5-proof array deliberately — that array is A5's own pinned
   * breakpoint ("5/5 proofs"), and A5b reports its own "1/1" separately so
   * its result isn't silently absorbed into a count that already means
   * something else. Callers that want both call `proveCopilot()` and this
   * back to back, as `verify()` could be extended to do once A5b's own
   * breakpoint is signed off. */
  async provePromptShape(): Promise<ProofResult> {
    const result = await provePromptShape(this.ports.copilot, this.ports.probePrompt);
    this.recordProof(result);
    return result;
  }

  // --- Step 2b: the AI-driven setup (Stage I) --------------------------------------------------

  /** Looks at the machine (read-only: gh, git, Jira with the SAVED token, never asking for one), then proposes the configuration. The light
   * model is asked only to choose between candidates the inspection found. Nothing is written; the controller asks once before it applies. */
  async proposeSetup(tokenSaved: boolean): Promise<SetupProposal> {
    const host = this.ports.setup;
    let jiraFor: JiraFor | undefined;
    if (tokenSaved) {
      try {
        jiraFor = await jiraFactoryFor(this.ports, this.ports.secrets);
      } catch {
        jiraFor = undefined; // no token after all: Jira is simply not checked
      }
    }
    const adopted = this.lastScan.find((f) => f.id === 'mcp-config')?.atlassian;
    this.setupFacts = await inspectMachine({
      runner: this.ports.runner,
      fs: this.ports.fs,
      folders: () => host?.folders() ?? [],
      ...(host?.repos ? { repos: () => host.repos!() } : {}),
      setting: (key) => host?.setting(key),
      env: (name) => host?.env?.(name) ?? process.env[name],
      adopted: () => (adopted ? { jiraUrl: adopted.jiraUrl, projectKey: adopted.projectKey } : undefined),
      jiraFor: () => jiraFor,
    });
    this.setupProposal = await proposeSetup(this.setupFacts, host?.picker, host?.report ? (reason) => host.report!(reason) : undefined);
    return this.setupProposal;
  }

  get lastSetupProposal(): SetupProposal | undefined {
    return this.setupProposal;
  }

  get lastSetupFacts(): SetupFacts | undefined {
    return this.setupFacts;
  }

  // --- Step 3: Global Copilot instructions ------------------------------

  async planInstructions(seed: InstructionsSeed): Promise<{ dir: string; filePath: string; plan: DiffResult }> {
    const location = await probeInstructionsLocation(this.ports.instructionsConfig);
    const filePath = instructionsFilePathFor(location.dir);
    const plan = await planInstructionsWrite(this.ports.fs, filePath, seed);
    this.instructionsFilePath = filePath;
    this.instructionsDir = location.dir;
    this.instructionsPlan = plan;
    return { dir: location.dir, filePath, plan };
  }

  async approveInstructions(approved: boolean): Promise<{ written: boolean; reason?: string }> {
    if (!this.instructionsFilePath || !this.instructionsPlan) {
      throw new Error('planInstructions() must run before approveInstructions()');
    }
    return writeInstructions(this.ports.fs, this.instructionsFilePath, this.instructionsPlan, approved);
  }

  async proveInstructionsLoaded(): Promise<ProofResult> {
    if (!this.instructionsFilePath || !this.instructionsDir) {
      throw new Error('planInstructions() must run before proveInstructionsLoaded()');
    }
    const result = await verifyInstructionsLoaded(
      this.ports.fs,
      this.ports.instructionsConfig,
      this.instructionsFilePath,
      this.instructionsDir,
    );
    const proof: ProofResult = {
      stepId: 'globalInstructions',
      proofId: 'instructions-loaded',
      label: 'Global instructions',
      ok: result.ok,
      detail: result.detail,
    };
    this.recordProof(proof);
    return proof;
  }

  // --- Step 4: GitHub ----------------------------------------------------

  async proveGithub(repo?: string): Promise<ProofResult> {
    const result = await proveGithub(this.ports.runner, repo, (state) => (this.ghState = state));
    this.recordProof(result);
    return result;
  }

  /** The state `proveGithub` last saw: not installed, not signed in, signed in, or an error. */
  get lastGhState(): GhState | undefined {
    return this.ghState;
  }

  // --- Steps 5 and 6: Jira, Confluence -------------------------------------------
  // Both are reached by J.O.B.S's own REST clients, the ones the editor uses. No connector, no uv, nothing written to mcp.json.

  /** The connect time limits in force now (from the `jobs.atlassian.*` settings), for the controller's watchdog. */
  atlassianTimeouts(): McpTimeouts {
    return (this.ports.atlassian?.() ?? DEFAULT_CONNECT_OPTIONS).timeouts;
  }

  /** Where a tool really is (the shared resolver, past a stale PATH); undefined when this runner cannot say. */
  async resolveTool(name: string): Promise<import('./toolResolver.js').ResolvedTool | undefined> {
    return this.ports.runner.resolve?.(name);
  }

  /** Where Jira really answers: the address as typed, then once more with `/jira`. Asks for no token: call it only when one is stored. */
  async probeJira(jiraUrl: string): Promise<{ url: string; note: { ok: boolean; text: string } }> {
    try {
      const out = await detectJiraContext(await jiraFactoryFor(this.ports, this.ports.secrets), jiraUrl);
      return { url: out.url, note: out.note };
    } catch (err) {
      return { url: jiraUrl.trim(), note: { ok: false, text: `Jira could not be checked: ${err instanceof Error ? err.message : String(err)}` } };
    }
  }

  /** Where Confluence really answers: the address as typed, then with the `/confluence` context path. Call it only when the token is stored. */
  async probeConfluence(confluenceUrl: string, tokenId: string): Promise<{ url: string; note: { ok: boolean; text: string } }> {
    try {
      const out = await detectConfluenceContext(await confluenceFactoryFor(this.ports, this.ports.secrets, tokenId), confluenceUrl);
      return { url: out.note.ok ? out.url : confluenceUrl.trim(), note: out.note };
    } catch (err) {
      return { url: confluenceUrl.trim(), note: { ok: false, text: `Confluence could not be checked: ${err instanceof Error ? err.message : String(err)}` } };
    }
  }

  /** The Jira proof (jira/connection.ts): address and server, token and user, project, fields. */
  /** The PO mode proof: every project PO mode follows is visible to the Jira token. Not recorded as the Jira proof. */
  async provePoProjects(jiraUrl: string, keys: readonly string[]): Promise<ProofResult> {
    const base = { stepId: 'mode', proofId: 'po-projects', label: 'PO mode' } as const;
    try {
      const seen = new Set((await (await jiraFactoryFor(this.ports, this.ports.secrets))(jiraUrl.trim()).projects()).map((p) => p.key.toUpperCase()));
      const missing = keys.filter((k) => !seen.has(k.toUpperCase()));
      return missing.length
        ? { ...base, ok: false, detail: `${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not among the projects your Jira token can see (jobs.po.projects)` }
        : { ...base, ok: true, detail: `follows ${keys.join(', ')}; all visible in Jira` };
    } catch (err) {
      return { ...base, ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  async proveJira(jiraUrl: string, projectKey?: string, ctl?: ActionControl): Promise<ProofResult> {
    ctl?.progress(STAGE_TEXT.jira);
    let proof: ProofResult;
    try {
      proof = await proveJira((await jiraFactoryFor(this.ports, this.ports.secrets))(jiraUrl.trim()), projectKey);
    } catch (err) {
      proof = notSetUp('jira', err instanceof Error ? err.message : String(err));
    }
    this.recordProof(proof);
    return proof;
  }

  /** The Confluence proof (confluence/connection.ts), healing a wrong address: `corrected` is the address that answered instead (the caller saves it). */
  async proveConfluence(target: NonNullable<ConnectionTargets['confluence']>, ctl?: ActionControl): Promise<ConfluenceProofOutcome> {
    ctl?.progress(STAGE_TEXT.confluence);
    let out: ConfluenceProofOutcome;
    try {
      out = await proveConfluenceAt(await confluenceFactoryFor(this.ports, this.ports.secrets, target.tokenId), target.url, target.spaces ?? [], target.jiraUrl ?? '');
    } catch (err) {
      out = { url: target.url, proof: notSetUp('confluence', err instanceof Error ? err.message : String(err)) };
    }
    this.recordProof(out.proof);
    return out;
  }

  /** Both proofs for Verify; a product without a target fails as "not set up yet". */
  private async connectionProofs(targets: ConnectionTargets | undefined, ctl?: ActionControl): Promise<[ProofResult, ProofResult]> {
    const jira = targets?.jira ? await this.proveJira(targets.jira.url, targets.jira.projectKey, ctl) : notSetUp('jira', 'not set up yet');
    const confluence = targets?.confluence ? (await this.proveConfluence(targets.confluence, ctl)).proof : notSetUp('confluence', 'not set up yet');
    return [jira, confluence];
  }

  // --- Mode --------------------------------------------------------

  setMode(mode: ExecMode): void {
    this.mode = mode;
  }

  get currentMode(): ExecMode {
    return this.mode;
  }

  describeModeRestriction(): string {
    return describeModeRestriction(this.mode);
  }

  async persistMode(): Promise<void> {
    await writeModeDefault(this.ports.fs, this.paths.modeSettingsPath, this.mode);
  }

  // --- Memory & privacy --------------------------------------------

  setMemorySettings(settings: MemorySettings): void {
    this.memory = settings;
  }

  get currentMemorySettings(): MemorySettings {
    return this.memory;
  }

  async persistMemorySettings(): Promise<void> {
    await writeMemorySettings(this.ports.fs, this.paths.memorySettingsPath, this.memory);
  }

  // --- Verify --------------------------------------------------------

  private recordProof(proof: ProofResult): void {
    this.proofs.set(proof.proofId, proof);
  }

  /** Re-runs every proof from scratch — "Every connection makes a real call
   * again" (the design notes). Requires the Global instructions step to have
   * been planned first, since Verify proves the *same* file that step wrote.
   * Jira and Confluence are proved at `targets` (the saved settings).
   * Returns exactly the 5 proofs A5's breakpoint counts. */
  async verify(repo?: string, ctl?: ActionControl, targets?: ConnectionTargets): Promise<ProofResult[]> {
    if (!this.instructionsFilePath || !this.instructionsDir) {
      throw new Error('verify() requires planInstructions() to have run first');
    }

    const copilot = await proveCopilot(this.ports.copilot);

    const instructionsResult = await verifyInstructionsLoaded(
      this.ports.fs,
      this.ports.instructionsConfig,
      this.instructionsFilePath,
      this.instructionsDir,
    );
    const instructions: ProofResult = {
      stepId: 'globalInstructions',
      proofId: 'instructions-loaded',
      label: 'Global instructions',
      ok: instructionsResult.ok,
      detail: instructionsResult.detail,
    };

    const github = await proveGithub(this.ports.runner, repo, (state) => (this.ghState = state));

    const [jira, confluence] = await this.connectionProofs(targets, ctl);

    const results = [copilot, instructions, github, jira, confluence];
    for (const result of results) {
      this.recordProof(result);
    }
    return results;
  }

  /** D6: the health audit as one more Verify proof. Kept out of `verify()`'s
   * 5-proof array, same reasoning as `provePromptShape()` above: that array is
   * A5's own pinned count. `undefined` when the wizard has no health port. */
  async proveHealth(): Promise<ProofResult | undefined> {
    if (!this.ports.health) {
      return undefined;
    }
    const result = await proveHealth(this.ports.health);
    this.recordProof(result);
    return result;
  }

  /** What the Verify step shows: the 5 connection proofs, then (when a health
   * port is present) the health audit, which also appears in `lastProofs`. */
  async verifyWithHealth(repo?: string, ctl?: ActionControl, targets?: ConnectionTargets): Promise<ProofResult[]> {
    const proofs = await this.verify(repo, ctl, targets);
    const health = await this.proveHealth();
    return health ? [...proofs, health] : proofs;
  }

  get lastProofs(): ProofResult[] {
    return [...this.proofs.values()];
  }
}
