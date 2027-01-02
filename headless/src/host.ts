// E4: the headless host. Spawns `jobs-core serve` and answers the sidecar's
// outbound requests without VS Code:
//   model/request          -> a ModelTransport (E3: the Copilot CLI; a fake in tests)
//   ticket/*, agent/*, git/* -> the same live ports the extension uses (`gh`
//                            behind the allow-list, J.O.B.S's own Jira client)
// Every adapter is imported from extension/src (vscode-free modules); nothing
// is copied. Safety is the extension's too: the sidecar enforces mode lock,
// kill switch, budget, context cap, trace and incident reports; `gh` goes
// through GuardedRunner, which never names `merge`.

import { createGitHubClient } from '../../extension/src/github/factory.js';
import type { GitHubClient } from '../../extension/src/github/client.js';
import { FileBacklogStore } from '../../extension/src/backlog/store.js';
import { syncRecord } from '../../extension/src/backlog/refiner.js';
import { createStartGate } from '../../extension/src/backlog/startGate.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { portFor } from './autonomyPort.js';
import { AUTONOMOUS_SETTING, AUTONOMOUS_WARNING, createApprovalPort } from '../../extension/src/autonomy/approvals.js';
import { InboxEngine, type InboxEngineDeps } from '../../extension/src/inbox/engine.js';
import { GhPrLister, JiraTicketSearch } from '../../extension/src/inbox/sources.js';
import type { InboxSnapshot } from '../../extension/src/inbox/types.js';
import { GuardedRunner } from '../../extension/src/live/allowList.js';
import { createJiraClient } from '../../extension/src/jira/factory.js';
import type { JiraClient } from '../../extension/src/jira/client.js';
import type { JiraPort } from '../../extension/src/jira/types.js';
import { readWizardJiraUrl } from '../../extension/src/jira/wizardUrl.js';
import { TicketLifecycle, FileLifecycleMemory } from '../../extension/src/jira/lifecycle.js';
import { publishLifecycle } from '../../extension/src/jira/lifecycleFeed.js';
import { FileTransitionMemory } from '../../extension/src/viewers/transitions.js';
import { CodingAgentProbe, GhCodingAgent } from '../../extension/src/live/codingAgent.js';
import { GhGitInspector } from '../../extension/src/live/gitInspector.js';
import { LIVE_METHODS } from '../../extension/src/live/handlers.js';
import { SidecarStopCheck, TimerSleeper } from '../../extension/src/live/nodePorts.js';
import type { CodingAgentPort, CommandRunner, GitInspectorPort, TicketSourcePort } from '../../extension/src/live/ports.js';
import { LiveRunEngine, type RunUi } from '../../extension/src/live/runEngine.js';
import { GhRepoResolver, JiraTicketSource } from '../../extension/src/live/ticketSource.js';
import { GhPrDiff } from '../../extension/src/review/ghReview.js';
import type { PrDiffPort } from '../../extension/src/review/ports.js';
import { resolveSidecarCommand } from '../../extension/src/sidecarCommand.js';
import { SidecarManager, SidecarSpawnError, type SidecarManagerOptions } from '../../extension/src/sidecarManager.js';
import { DevAgentEngine, type DevAgentUi, type DevAgentWorkspace, type FileChange } from '../../extension/src/devagent/engine.js';
import { PorcelainStatus } from '../../extension/src/devagent/gitStatus.js';
import { PipelineGit } from '../../extension/src/devagent/pipeline/gitOps.js';
import { buildMultiRepo, repoMapFor } from '../../extension/src/devagent/pipeline/multiRepo.js';
import { makeInstaller } from '../../extension/src/devagent/pipeline/install.js';
import { ProcessCheckRunner, resolveRepoCommands } from '../../extension/src/devagent/pipeline/checks.js';
import { AUTO_ALLOW_SETTING, AUTO_ALLOW_WARNING, DEFAULT_PR_TITLE } from '../../extension/src/devagent/pipeline/publish.js';
import { buildDocsClosing } from '../../extension/src/devagent/pipeline/docsWiring.js';
import { PipelineSession, type PipelineLocalResult } from '../../extension/src/devagent/pipeline/session.js';
import { refusalFor as modeRefusal } from '../../extension/src/lmtools/core.js';
import { NodeCommandRunner } from '../../extension/src/wizard/nodePorts.js';
import { GitRepoFiles } from '../../extension/src/acceptance/wiring.js';
import { GateRegistry } from '../../extension/src/devagent/pipeline/gates.js';
import { discoverCheckouts } from '../../extension/src/devagent/pipeline/repoDiscover.js';
import { gateAsk, pickRepos } from '../../extension/src/devagent/pipeline/repoPick.js';
import { SetupState } from '../../extension/src/devagent/pipeline/setup.js';
import { TerminalApprovals, type ApprovalPort } from './approvals.js';
import type { HeadlessConfig } from './config.js';
import { appendTrace } from './trace.js';
import { ProbeBook } from '../../extension/src/models/roles.js';
import { UsageLog } from '../../extension/src/models/usage.js';
import { RoutedTransportProvider } from './routing.js';
import { setTunableSource } from '../../extension/src/resilience/tunables.js';
import { guardSidecar } from '../../extension/src/resilience/sidecarGuard.js';
import { IncidentReporter } from '../../extension/src/incident/reporter.js';
import { setResilienceSink, sidecarSink, type FlushableSink } from '../../extension/src/resilience/report.js';
import { CopilotCliTransport, FakeModelTransport, type ModelTransport } from './transport.js';

export interface Reporter {
  /** Progress and notices (stderr in the CLI). */
  note(line: string): void;
}

/** Everything a test can replace. Production leaves all of it unset. */
export interface HostOverrides {
  transport?: ModelTransport;
  /** Where an approval question is answered. Production: the terminal (`TerminalApprovals`); it has no auto-yes. */
  approvals?: ApprovalPort;
  runner?: CommandRunner;
  /** A tracker (replaces the Jira client over HTTP). */
  jira?: JiraPort;
  tickets?: TicketSourcePort;
  agent?: CodingAgentPort;
  git?: GitInspectorPort;
  diffs?: PrDiffPort;
  sidecarCommand?: () => { command: string; args: string[]; cwd: string; env?: NodeJS.ProcessEnv };
  /** A stand-in for the sidecar (a test's fake): used instead of spawning the real program. */
  sidecar?: SidecarManager;
  /** The sidecar the windows of this PC share: attach to it, or hold it until one comes. */
  share?: Pick<SidecarManagerOptions, 'lock' | 'socketPath'>;
  /** What the cockpit hides from the lists. */
  filters?: InboxEngineDeps['filters'];
  /** Tokens the person already gave J.O.B.S, read from the keychain of this PC. */
  secrets?: { get(key: string): Promise<string | undefined> };
  /** How long a start waits for the sidecar's own restart after it was killed at start (default 15 s). */
  sidecarRestartWaitMs?: number;
  /** Sleeper for the agent poll wait; production waits for real. */
  reporter?: Reporter;
}

export function transportFor(config: HeadlessConfig, env: NodeJS.ProcessEnv = process.env): ModelTransport {
  if (config.transport === 'fake') return new FakeModelTransport();
  return new CopilotCliTransport({ command: config.copilotCommand, model: config.model, env, cwd: config.workspaceRoot });
}

class HeadlessRunUi implements RunUi {
  incidentReports: string[] = [];
  decisionPending = false;
  constructor(
    private readonly note: (line: string) => void,
    private ticketKey?: string,
  ) {}
  setKey(key: string | undefined): void {
    this.ticketKey = key;
  }
  async askTicketKey(): Promise<string | undefined> {
    return this.ticketKey;
  }
  withProgress<T>(title: string, task: (report: (message: string) => void) => Promise<T>): Promise<T> {
    this.note(title);
    return task((message) => this.note(`  ${message}`));
  }
  info(message: string): void {
    this.note(message);
  }
  warn(message: string): void {
    this.note(`warning: ${message}`);
  }
  error(message: string): void {
    this.note(`error: ${message}`);
  }
  decisionWaiting(): void {
    this.decisionPending = true;
    this.note('A decision is waiting. Answer it in the editor ("J.O.B.S: Waiting on Me"); a headless run never answers one itself.');
  }
  incidentReady(reportPath: string): void {
    this.incidentReports.push(reportPath);
    this.note(`Incident report written: ${reportPath}`);
  }
  openUrl(): void {}
}

export interface HostKit {
  /** `gh` behind the allow-list. */
  gh: CommandRunner;
  /** Plain `git` (the callers keep to the exact shapes they need). */
  git: CommandRunner;
  confirm(title: string, detail: string, approveLabel: string): Promise<boolean>;
  /** J.O.B.S's own Jira client (REST): the board, the tickets, the approved writes. */
  jira: JiraPort;
  repos: GhRepoResolver;
  /** J.O.B.S's own GitHub client (HTTPS): the PRs, `jobs github`. `gh` is only its credential fallback. */
  github: GitHubClient;
}

/** How long a host start waits for the sidecar's own restart after the system killed it at start. */
const SIDECAR_RESTART_WAIT_MS = 15_000;

/** Waits for the sidecar to be ready for at most `ms`. True when it is; false when the time ran out. The timer is always cleared. */
async function waitForReady(sidecar: { ready(): Promise<void> }, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const up = sidecar.ready().then(() => true as const);
  up.catch(() => undefined); // the losing promise: if it fails after the time ran out, nobody is left to hear it
  try {
    return await Promise.race([up, new Promise<false>((r) => (timer = setTimeout(() => r(false), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

export class HeadlessHost {
  readonly sidecar: SidecarManager;
  private readonly rawSidecar: SidecarManager;
  private readonly restartWaitMs: number;
  /** Set when the sidecar was still down after the wait: the initial requests run once it is up, before any other call. */
  private lateInit: Promise<void> | undefined;
  readonly runUi: HeadlessRunUi;
  readonly engine: LiveRunEngine;
  readonly inbox: InboxEngine;
  readonly tickets: TicketSourcePort;
  readonly diffs: PrDiffPort;
  readonly transport: ModelTransport;
  /** What each model role resolved to, and how many requests each made today. */
  readonly modelBook = new ProbeBook();
  readonly modelUsage: UsageLog;
  readonly note: (line: string) => void;
  /** Every retry, alternative route and fallback is reported here (a file under incident-reports/), even when it worked. */
  readonly reports: FlushableSink;
  /** What the Stage H viewers (PRs, tickets, ad-hoc promotion) need from this host: the guarded `gh`, the same terminal
   * approval question every other write asks, J.O.B.S's own Jira client and the repo resolver. */
  readonly kit: HostKit;
  /** The result of the last local developer pipeline run in this process (written, commit, hook rejection...). */
  lastLocal: PipelineLocalResult | undefined;
  private readonly approvals: ApprovalPort;
  private readonly runnerForGit: CommandRunner;
  /** `gh`, behind the allow-list: the pull request lookup and creation. */
  private readonly ghRunner: CommandRunner;
  private readonly repoResolver: GhRepoResolver;
  /** The auto-allow risk warning is printed once per run (per process), not once per ticket. */
  /** Crash reports still being written (they wait for the restarted sidecar), so a process about to exit can wait for them. */
  private readonly pendingIncidents = new Set<Promise<void>>();
  private autoAllowWarned = false;
  private autonomousWarned = false;

  private constructor(
    readonly config: HeadlessConfig,
    overrides: HostOverrides,
    env: NodeJS.ProcessEnv,
  ) {
    this.note = (line) => overrides.reporter?.note(line);
    this.reports = sidecarSink({ request: (m, p) => this.sidecar.request(m, p) }, config.storagePath, (m) => this.note(m), (p) => this.note(`Recovery report written: ${p}`));
    setResilienceSink(this.reports);
    this.transport = overrides.transport ?? transportFor(config, env);
    this.modelUsage = new UsageLog(config.storagePath);
    const rawRunner = overrides.runner ?? new NodeCommandRunner();
    const runner = new GuardedRunner(rawRunner);
    this.runnerForGit = rawRunner;
    this.ghRunner = runner;
    this.approvals = overrides.approvals ?? new TerminalApprovals((line) => process.stderr.write(`${line}
`));
    const cwd = config.workspaceRoot;

    const rawSidecar = overrides.sidecar ?? guardSidecar(new SidecarManager({
      resolveCommand: overrides.sidecarCommand ?? (() => resolveHeadlessSidecar(config)),
      modelProvider: new RoutedTransportProvider({
        transport: this.transport,
        book: this.modelBook,
        usage: this.modelUsage,
        report: this.reports,
        wanted: (role) => config.models[role],
        override: config.model,
        decide: async ({ wanted, tried }) =>
          (await this.approvals.confirm(
            `The development model ${wanted} is not available in Copilot`,
            `Tried: ${tried.join(', ')}.
J.O.B.S does not use a different model for development work without being told to. Approve to use the Copilot CLI's default model for this run; decline to stop.`,
            'Use the default model',
          ))
            ? 'use-pick'
            : 'stop',
        log: (m) => this.note(m),
      }),
      log: (m) => this.note(`[sidecar] ${m.trim()}`),
      ...overrides.share,
    }));
    this.rawSidecar = rawSidecar;
    this.restartWaitMs = overrides.sidecarRestartWaitMs ?? SIDECAR_RESTART_WAIT_MS;
    // A sidecar that came up late is initialised before the first call that follows is served.
    this.sidecar = new Proxy(rawSidecar, {
      get: (target, prop) => {
        if (prop === 'request') return async (method: string, params: unknown) => (this.lateInit && (await this.lateInit), target.request(method, params));
        const v = Reflect.get(target, prop) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    // The same crash report the editor writes (B7), so a crash in a headless run leaves one too.
    const incidents = new IncidentReporter(this.sidecar, config.storagePath, async (p) => this.note(`Incident report written: ${p}`), (m) => this.note(m));
    this.sidecar.onUnexpectedExit(() => {
      const p = incidents.noteSidecarCrash();
      this.pendingIncidents.add(p);
      void p.finally(() => this.pendingIncidents.delete(p));
    });
    this.sidecar.onStateChanged((s) => s === 'ready' && incidents.noteSidecarReady());

    // The Jira token: JOBS_JIRA_PAT, else the variable `jobs.headless.atlassianTokenEnv` names (the old Atlassian one, default
    // JOBS_ATLASSIAN_TOKEN). The address: `jobs.headless.jiraUrl`, JOBS_JIRA_URL, else the one the setup wizard saved.
    const jiraClient: JiraClient | undefined = overrides.jira
      ? undefined
      : createJiraClient({
          env: { ...env, JOBS_JIRA_PAT: env.JOBS_JIRA_PAT ?? env[config.atlassianTokenEnv] },
          url: () => config.jiraUrl ?? env.JOBS_JIRA_URL ?? readWizardJiraUrl(config.storagePath),
          proxySetting: () => env.JOBS_HTTP_PROXY,
          ...(overrides.secrets ? { secrets: overrides.secrets } : {}),
          trace: (line) => this.note(line),
        });
    const jira: JiraPort = overrides.jira ?? jiraClient!;

    const repos = new GhRepoResolver(runner, cwd, config.repo);
    this.repoResolver = repos;
    this.tickets = overrides.tickets ?? new JiraTicketSource(jira, repos);
    this.diffs = overrides.diffs ?? new GhPrDiff(runner, cwd);
    const git = overrides.git ?? new GhGitInspector(runner);
    const agent =
      overrides.agent ??
      new GhCodingAgent(runner, new TimerSleeper(), new SidecarStopCheck(this.sidecar), {
        // J1: nothing is assigned before the host is asked who can be assigned.
        probe: new CodingAgentProbe(runner),
        pollIntervalMs: config.agentPollIntervalSeconds && config.agentPollIntervalSeconds > 0 ? config.agentPollIntervalSeconds * 1000 : undefined,
      });

    this.runUi = new HeadlessRunUi(this.note);
    this.engine = new LiveRunEngine({
      sidecar: this.sidecar,
      degraded: () => undefined,
      ui: this.runUi,
      storagePath: config.storagePath,
      tickets: this.tickets,
      agent,
      git,
      agentMaxWaitMinutes: config.agentMaxWaitMinutes,
      agentPollIntervalSeconds: config.agentPollIntervalSeconds,
      budget: () => config.budget,
      maxContextChars: () => config.contextMaxChars,
      routing: () => ({ repos: config.routingRepos, defaultRepo: config.repo, searchRoots: [path.dirname(cwd)] }),
      localDecisions: () => config.localDecisions,
      codeWrittenBy: () => config.codeWrittenBy,
      // A pipeline run: the writer works on the ticket branch and commits after an approval.
      localDeveloper: async (ticketKey) => {
        await this.runLocalDeveloper(ticketKey);
      },
    });
    for (const method of LIVE_METHODS) this.sidecar.onSidecarRequest(method, this.engine.handlers[method]);

    this.kit = {
      gh: runner,
      git: rawRunner,
      confirm: (title, detail, label) => this.approvals.confirm(title, detail, label),
      jira,
      repos,
      github: createGitHubClient({ runner, cwd, env, ...(overrides.secrets ? { secrets: overrides.secrets } : {}), trace: (line) => this.note(line), proxySetting: () => env.JOBS_HTTP_PROXY }),
    };

    const noTimers = { setTimeout: () => undefined, clearTimeout: () => undefined };
    let last: number | undefined;
    this.inbox = new InboxEngine({
      sidecar: this.sidecar,
      degraded: () => undefined,
      storagePath: config.storagePath,
      repos,
      prs: new GhPrLister(runner, cwd),
      tickets: new JiraTicketSearch(jira),
      ...(overrides.filters ? { filters: overrides.filters } : {}),
      clock: { now: () => Date.now() },
      timers: noTimers,
      state: { lastFetch: () => last, setLastFetch: (ms) => void (last = ms) },
    });
  }

  /** Spawn the sidecar, open the stores a run needs, and pin the mode when the config asks. */
  static async start(config: HeadlessConfig, overrides: HostOverrides = {}, env: NodeJS.ProcessEnv = process.env): Promise<HeadlessHost> {
    const host = new HeadlessHost(config, overrides, env);
    try {
      try {
        await host.sidecar.start();
      } catch (err) {
        // The system can kill a helper the moment it starts (macOS checking a freshly built binary while others start it too). The manager
        // restarts it by itself, as in the editor; the host waits for that restart for a bounded time instead of failing.
        if (!(err instanceof SidecarSpawnError && err.kind === 'killed')) throw err;
        host.note(`the sidecar was killed as it started (${err.problem.signal ?? 'a signal'}); waiting for its restart`);
        if (!(await waitForReady(host.sidecar, host.restartWaitMs))) {
          // Not up yet is not "failed for good": the manager keeps restarting it. The host starts, and the sidecar is set up and used on the next call once it is up.
          host.note(`the sidecar has not restarted yet after ${Math.round(host.restartWaitMs / 1000)} s; it is used on the next call once it is up`);
          host.lateInit = host.sidecar.ready().then(() => host.initSidecar(config));
          host.lateInit.catch((e: unknown) => host.note(`the sidecar did not start: ${e instanceof Error ? e.message : String(e)}`));
        }
      }
      if (!host.lateInit) await host.initSidecar(config);
    } catch (err) {
      host.dispose(); // stop the sidecar's restart loop; a host that did not start must not linger
      throw new Error(`the J.O.B.S sidecar did not start: ${err instanceof Error ? err.message : String(err)}`);
    }
    return host;
  }

  /** The requests that set the sidecar up (they go straight to it: nothing else is served before they are done). */
  private async initSidecar(config: HeadlessConfig): Promise<void> {
    const sc = this.rawSidecar;
    await sc.request('mode/init', { storagePath: config.storagePath });
    await sc.request('decision/init', { storagePath: config.storagePath });
    if (config.tunables) {
      setTunableSource((k) => config.tunables?.[k]);
      await sc.request('tunables/set', { values: config.tunables });
    }
    if (config.exposeHome) {
      const load = await sc.request<{ status?: string; warnings?: unknown[] }>('expose/load', { home: config.exposeHome, enabled: true });
      this.note(`exposed folder: ${load.status ?? 'unknown'}${load.warnings?.length ? ` (${load.warnings.length} warning(s))` : ''}`);
    }
    if (config.mode) {
      const set = await sc.request<{ ok: boolean; message?: string }>('mode/set', { mode: config.mode });
      if (!set.ok) this.note(`mode was not switched to ${config.mode}: ${set.message ?? 'refused'}`);
    }
  }

  /** J5: the local writer on the ticket branch (the same session the editor runs), answered in the terminal. */
  async runLocalDeveloper(ticketKey: string): Promise<PipelineLocalResult> {
    const { config } = this;
    const trace = (line: string): void => {
      this.note(line);
      appendTrace(config.storagePath, line);
    };
    // THE approval port: every question goes through it, and jobs.autonomous is decided only there (autonomy/approvals.ts).
    const gates = new GateRegistry();
    const port = createApprovalPort({
      ask: async (title, detail, label, allowChat) => (allowChat && this.approvals.confirmOrChat ? this.approvals.confirmOrChat(title, detail, label) : this.approvals.confirm(title, detail, label)),
      gates,
      openChat: (gate) => this.approvals.answerInChat?.(gate, gates),
      ...portFor(config),
      allowPushAndPr: () => config.allowPushAndPrWithoutAsking,
      trace,
    });
    const ui: DevAgentUi = port.ui({
      confirm: (title, detail, label) => this.approvals.confirm(title, detail, label),
      info: (m) => this.note(m),
      warn: (m) => this.note(`warning: ${m}`),
      error: (m) => this.note(`error: ${m}`),
    });
    // C1: WHERE this run works is deduced from the ticket (the folder may be a parent of many checkouts), the same step the editor runs.
    const pickRunId = `pick-${ticketKey.toUpperCase()}-${Date.now().toString(36)}`;
    let picked;
    try {
      picked = await pickRepos({
        key: ticketKey,
        discover: () => discoverCheckouts({ folders: [config.workspaceRoot], routing: config.routingRepos, ...(config.repo ? { defaultRepo: config.repo } : {}) }, this.runnerForGit),
        getTicket: (k) => this.tickets.getTicket(k),
        pastRepos: async (k) => Object.keys((await new SetupState(config.storagePath, k).readAll()).branches),
        exists: async (at, rel) => {
          try {
            await fs.promises.access(path.join(at, rel));
            return true;
          } catch {
            return false;
          }
        },
        ask: gateAsk(ui, ticketKey, pickRunId),
        ...(config.repo ? { defaultRepo: config.repo } : {}),
        trace,
      });
    } finally {
      gates.closeRun(pickRunId);
    }
    if (!picked.ok) {
      this.lastLocal = { kind: 'refused', reason: picked.reason };
      return this.lastLocal;
    }
    const chosen = picked;
    const root = chosen.checkouts[0]!.path;
    const repoName = chosen.repoName;
    const routed = chosen.checkouts.length > 1 ? chosen.checkouts.map((c) => ({ name: c.ghName ?? c.name, path: c.path })) : [];
    const workspace: DevAgentWorkspace = {
      root: () => root,
      activeFile: () => undefined,
      read: async (rel) => {
        try {
          return await fs.promises.readFile(path.join(root, rel), 'utf8');
        } catch {
          return undefined;
        }
      },
      // The other checkouts of a multi-repo ticket.
      readIn: async (checkout, rel) => {
        try {
          return await fs.promises.readFile(path.join(checkout, rel), 'utf8');
        } catch {
          return undefined;
        }
      },
      applyAndSave: async (changes: FileChange[]) => {
        for (const c of changes) {
          await fs.promises.mkdir(path.dirname(c.abs), { recursive: true });
          await fs.promises.writeFile(c.abs, c.after, 'utf8');
        }
        return true;
      },
      showDiffs: async () => {},
    };
    // A ticket across several repos (jobs.routing.repos with local paths): the same wiring the editor builds. One repo: undefined.
    const mapOptions = { routing: routed, root, primaryName: repoName ?? chosen.checkouts[0]!.name };
    const repoMap = repoMapFor(mapOptions);
    const engine = new DevAgentEngine({
      repos: () => repoMap,
      sidecar: this.sidecar,
      storagePath: config.storagePath,
      workspace,
      git: new PorcelainStatus(this.runnerForGit, root),
      ui,
      tickets: this.tickets,
      gate: () => modeRefusal({ mode: 'dev' }, { sidecar: this.sidecar, degraded: () => undefined, storagePath: config.storagePath }),
      budget: () => config.budget,
      maxContextChars: () => config.contextMaxChars,
      trace: (line) => this.note(line),
    });
    if (config.autonomous && !this.autonomousWarned) {
      this.autonomousWarned = true;
      this.note(`warning: ${AUTONOMOUS_SETTING} is ON. ${AUTONOMOUS_WARNING}`);
    }
    if (config.allowPushAndPrWithoutAsking && !this.autoAllowWarned) {
      this.autoAllowWarned = true;
      this.note(`warning: ${AUTO_ALLOW_SETTING} is ON. ${AUTO_ALLOW_WARNING}`);
    }
    const multiRepo = buildMultiRepo(
      {
        ...mapOptions,
        runner: this.runnerForGit,
        storagePath: config.storagePath,
        probe: async (repo, repoPath) => (await this.sidecar.request<{ probe?: { buildCommand?: string | null; testCommand?: string | null } }>('route/probe', { repo, path: repoPath })).probe,
      },
      repoMap,
    );
    // Backlog refine-first: a ticket whose refinement left questions open warns first ("Resolve first" / "Start anyway"), through the same port.
    const backlog = new FileBacklogStore(config.storagePath);
    const session = new PipelineSession({
      gates,
      ...(multiRepo ? { repos: multiRepo } : {}),
      // C1 M3: the writer gets candidate files (named in the ticket, ranked by its words) before its first request.
      candidates: { repoFiles: (at: string) => new GitRepoFiles(() => at) },
      startGate: createStartGate({ store: backlog, port, trace, sync: (key) => syncRecord(backlog, this.sidecar, config.storagePath, key) }),
      engine,
      root,
      // This run works in its own worktree (the folder the CLI was started in is never switched).
      ...(config.pipelineWorktrees
        ? {
            worktrees: {
              gitFor: (p: string) => new PipelineGit(this.runnerForGit, p),
              worktreeRoot: () => config.worktreeRoot,
              install: makeInstaller({
                runner: new ProcessCheckRunner(),
                trace,
                commands: (at: string) =>
                  resolveRepoCommands({
                    repo: repoName,
                    checksConfig: config.checksRepos,
                    profileDirs: [path.join(config.storagePath, 'repos')],
                    probe: async () => (await this.sidecar.request<{ probe?: { buildCommand?: string | null; testCommand?: string | null } }>('route/probe', { repo: repoName ?? '', path: at })).probe,
                  }),
              }),
              cleanup: { enabled: () => config.cleanupWorktrees },
            },
          }
        : {}),
      docs: buildDocsClosing({ sidecar: this.sidecar, storagePath: config.storagePath, budget: () => config.budget, maxContextChars: () => config.contextMaxChars }),
      git: new PipelineGit(this.runnerForGit, root),
      tickets: this.tickets,
      sidecar: this.sidecar,
      storagePath: config.storagePath,
      ui,
      settings: () => ({
        commitMessage: config.gitCommitMessage ?? '{TICKET} {headline}',
        branchPattern: config.gitBranchPattern ?? 'feature/{TICKET}-{slug}',
        protectedBranches: config.gitProtectedBranches,
      }),
      trace,
      // After `verified`: push and a pull request, each behind its own approval unless jobs.dev.allowPushAndPrWithoutAsking is on.
      publish: {
        gh: this.ghRunner,
        cwd: root,
        repo: () => (root === config.workspaceRoot ? this.repoResolver : new GhRepoResolver(this.ghRunner, root, repoName)).resolveRepo(),
        approvals: port,
        // The ticket moves to In Review with the PR approval; an unknown transition name is asked once in the terminal.
        lifecycle: publishLifecycle(
          new TicketLifecycle({
            jira: this.kit.jira,
            config: () => ({ transitions: config.jiraTransitions, autoTransitions: false }),
            memory: new FileLifecycleMemory(config.storagePath),
            transitionMemory: new FileTransitionMemory(config.storagePath),
            chooseTransition: async (key, step, available) => {
              for (const t of available) {
                if (await this.approvals.confirm(`Which Jira transition means '${step}' for ${key}? Use '${t.name}'? (asked once; J.O.B.S remembers the answer)`, `Jira offers: ${available.map((a) => a.name).join(', ')}. Nothing is written yet.`, `Use '${t.name}'`)) return t.name;
              }
              return undefined;
            },
            notify: (text) => this.note(text),
            trace: (line) => this.note(line),
          }),
          this.kit.jira,
          (line) => this.note(line),
        ),
        settings: () => ({ prTitle: config.gitPrTitle ?? DEFAULT_PR_TITLE, allowWithoutAsking: config.allowPushAndPrWithoutAsking }),
      },
      // After the commit: the repo's own typecheck and test commands in the checkout, then a checker that reads the
      // checkout (J6). The extra repos of the routing config are readable too; nothing is writable.
      checks: {
        runner: new ProcessCheckRunner(),
        root,
        timeoutMs: config.checkTimeoutSeconds ? config.checkTimeoutSeconds * 1000 : undefined,
        commands: (at) =>
          resolveRepoCommands({
            repo: repoName,
            checksConfig: config.checksRepos,
            profileDirs: [path.join(config.storagePath, 'repos')],
            probe: async () => (await this.sidecar.request<{ probe?: { buildCommand?: string | null; testCommand?: string | null } }>('route/probe', { repo: repoName ?? '', path: at ?? root })).probe,
          }),
        checkout: (at) => ({ cwd: at ?? root, addDirs: (at && path.resolve(at) !== path.resolve(root) ? [] : routed).map((r) => r.path).filter((p): p is string => typeof p === 'string' && path.resolve(p) !== path.resolve(root)) }),
        budget: () => config.budget,
        maxContextChars: () => config.contextMaxChars,
      },
    });
    this.lastLocal = await session.run({ ticketKey });
    return this.lastLocal;
  }

  async inboxSnapshot(): Promise<InboxSnapshot> {
    return this.inbox.refresh({ interactive: true });
  }

  /** Waits for the recovery reports still on their way to the sidecar. A process that is about to exit calls this first. */
  async flushReports(): Promise<void> {
    await Promise.race([Promise.allSettled([...this.pendingIncidents]), new Promise((r) => setTimeout(r, 8000).unref())]);
    await this.reports.flush();
  }

  dispose(): void {
    this.approvals.dispose?.();
    this.sidecar.dispose();
  }
}

function resolveHeadlessSidecar(config: HeadlessConfig): { command: string; args: string[]; cwd: string; env?: NodeJS.ProcessEnv } {
  if (config.sidecar) return { command: config.sidecar, args: ['serve'], cwd: path.dirname(config.sidecar) };
  return resolveSidecarCommand();
}
