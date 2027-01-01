// J5: the VS Code side of the pipeline's local writer. The only file in this folder that imports `vscode`; never
// imported by a test. It builds one `PipelineSession` per run, over the checkout the window has open, and watches the
// opt-in "push and open pull requests without asking" setting.

import { projectMap } from '../../projects/projects.js';
import { NO_CHECKOUT, repoKey, whereToLook } from './repos.js';
import type { ApprovalMeta } from '../../autonomy/approvals.js';
import { backlogStartGate } from '../../backlog/register.js';
import { announceCompletion, announceLane, announceStopped } from '../../notify/register.js';
import { getApprovalPort } from '../../autonomy/register.js';
import { flowIsAtWork, skipState, suspendedReason } from '../../autonomy/state.js';
import { getModelServices } from '../../models/register.js';
import { isAutoModel } from '../../modelChoice.js';
import { FileLaneHistory } from '../conductor/laneHistory.js';
import { deriveThresholds } from '../conductor/lane.js';
import { agentStem, JOBS_AGENT_FILES, MIRROR_MARK } from '../../roster/agents.js';
import { parseMap } from '../../roster/map.js';
import { slotPicks } from '../../flows/lines.js';
import { parseAllPicks, resolveSlots, slotFeed, TESTING_AGENT, validationPick, validationRequest, type ValidationPick } from '../../roster/slots.js';
import { type PlanPort } from './plan.js';
import { createRunnerPlanner, disputeModeInstructions, planModeInstructions } from './planContract.js';
import { createPlannerResolver } from './disputePlanner.js';
import { FilePlanStore } from './planStore.js';
import { ActionRecorder, nodeRecordFile } from '../../runner/record.js';
import { FileItsmLinkStore, ItsmLinks } from '../../itsm/links.js';
import type { SelfReviewAsk, SelfReviewPort } from './selfReview.js';
import { createDisputeChain } from './disputes.js';
import { createRlcdLabeler, createRlcdResolver } from './disputeRlcd.js';
import { createStoryWriter } from './disputeStory.js';
import { poJiraWriter } from '../../po/actions/register.js';
import { vsCodeRlcdSettings } from '../../rlcd/vscodePorts.js';
import { createSelfModeReviewer, selfModeInstructions } from './selfMode.js';
import { createTestValidator, type TestValidatorPort } from './testValidate.js';
import { createDeveloper, type DeveloperPort, type ToolSchemaLookup } from './developer.js';
import { createFormatter, type FormatterPort } from './formatter.js';
import { parseProfileCommands, profileStem } from './checks.js';
import { fsInspectEnv } from './scriptInspect.js';
import { existsSync, readFileSync } from 'node:fs';
import { createTeamWriter } from './team.js';
import type { RunRecorder } from './progress.js';
import { killGate } from '../killGate.js';
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import * as vscode from 'vscode';
import { askButtons, askYes } from '../../cockpit/pageAskVscode.js';
import { creditHook } from '../../budget/credits.js';
import { writerContextParams } from '../engine.js';
import { inboxShared, inboxSources } from '../../inbox/panel.js';
import { parseRepoRef } from '../../repoRef.js';
import { prReviewBlocks } from './prReviews.js';
import { GuardedRunner } from '../../live/allowList.js';
import { vsCodeDefaultHost } from '../../githubHostVscode.js';
import { GhRepoResolver } from '../../live/ticketSource.js';
import { readGitSettings, readPublishSettings } from '../../live/settings.js';
import { noteToolTrace } from '../../learn/hub.js';
import { vsCodeJira } from '../../jira/vscodeJira.js';
import { vsCodeLifecycle, vsCodePublishLifecycle } from '../../jira/lifecycleVscode.js';
import type { SidecarManager } from '../../sidecarManager.js';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import type { DevAgentUi } from '../engine.js';
import type { BudgetLimits } from '../../budget/ports.js';
import { ProcessCheckRunner, resolveRepoCommands } from './checks.js';
import { makeInstaller } from './install.js';
import { pipelineRuns, withTicketClaim } from './runs.js';
import { ledgerUiFor, stoppablePort, stoppableUi } from './ledgerUi.js';
import { clearItemStop, itemStopReason, stopStillApplies, withRunKind } from '../../control/itemStops.js';
import { samePathIn } from './worktree.js';
import { AUTO_ALLOW_ACK_KEY as ACK_KEY, effectiveAutoAllow, onAutoAllowChanged } from './autoAllow.js';
import { PipelineGit } from './gitOps.js';
import { gateRegistry } from './gateHub.js';
import { buildDocsClosing } from './docsWiring.js';
import { docsTicketHooks, repoAt } from './docsTicketVscode.js';
import { DocsConfigStore, FullDocsArming, inDocsScope } from './docsConfig.js';
import { registerFullDocs } from './fullDocsVscode.js';
import { buildMultiRepo } from './multiRepo.js';
import { readRouting } from '../../live/settings.js';
import { masterSession } from '../../context/register.js';
import { workLedger } from '../../cockpit/ledgerHub.js';
import { researchSourcesFor } from '../../research/researchVscode.js';
import { acceptanceRuntime } from '../../acceptance/acceptanceVscode.js';
import { withCriteriaSection } from '../../jira/createIssue.js';
import { jiraWrites } from '../../jira/writeFunnel.js';
import { stripProvenanceMarker } from '../../provenance/marker.js';
import { GitRepoFiles } from '../../acceptance/wiring.js';
import { AUTO_ALLOW_SETTING, AUTO_ALLOW_WARNING, AUTO_ALLOW_WARNING_TITLE } from './publish.js';
import { discoverCheckouts } from './repoDiscover.js';
import { gateAsk, liveWorktreeRepos, pickRepos, type PickResult } from './repoPick.js';
import { SetupState } from './setup.js';
import { PipelineSession, REPLACED_PREFIX, stopNeedsYou, type PipelineLocalResult, type PipelineRunInput, type PipelineSessionDeps, type WriterFn } from './session.js';
import { adoptWork, retargetSetup, unadoptedWork, workLine } from './redirect.js';
import type { Checkout } from './repoDeduce.js';
import { takeovers } from '../../cockpit/takeover.js';
import { FileRunMemory } from './runMemory.js';
import { waitOutRateLimit } from '../../github/http.js';
import { background, clock, SERVICE_NAME } from '../../pace/pace.js';
import { gatedRunner } from './machineGate.js';
import { testingHost } from '../../testing/vscode.js';
import { journaledRunner, resultWords, RunJournal, runJournal, setRunJournal, watchGatesForJournal } from './runJournal.js';
import { watchGatesForDecisions } from './personDecisions.js';
import { withCheckOwner } from './checks.js';
import { flowsDesk } from '../../automations/panel.js';
import { FlowShelf } from '../../flows/shelf.js';

class PipelineUi implements DevAgentUi {
  // The kill switch holds for a run in flight: while it is engaged no question is asked and nothing is applied (devagent/killGate.ts).
  confirm = killGate(
    suspendedReason,
    (message) => void vscode.window.showWarningMessage(message),
    // Asked in the cockpit page when it shows (the same words, the same one yes), else the modal
    async (title: string, detail: string, applyLabel: string, _meta?: ApprovalMeta): Promise<boolean> => askYes(title, detail, applyLabel),
  );
  info(message: string): void {
    void vscode.window.showInformationMessage(message);
  }
  warn(message: string): void {
    void vscode.window.showWarningMessage(message);
  }
  error(message: string): void {
    void vscode.window.showErrorMessage(message);
  }
}

/** The planner on the `plan` role (Opus; the router probes it and falls back to Sonnet with a logged note). Absent while the model
 * services are not up: the session then assembles the plan from the ticket and the criteria. */
function buildPlanner(sidecar: SidecarManager, storagePath: string, agentsDir: string, model?: string): PlanPort | undefined {
  const services = getModelServices();
  if (!services) return undefined;
  return createRunnerPlanner({
    // B8a: the planning call runs through runner.call with the "Plan mode" section of the Planner agent file as its instructions (read per run).
    instructions: async () => planModeInstructions(await readFile(join(agentsDir, 'jobs-planner.agent.md'), 'utf8').catch(() => '')),
    record: (key) => new ActionRecorder(nodeRecordFile, join(storagePath, 'runs', key.toUpperCase().replace(/[^A-Z0-9-]/g, '_')), key, 'planning'),
    killed: () => suspendedReason(),
    ask: async (prompt) => {
      if (suspendedReason() !== undefined) throw new Error('the kill switch is engaged, so nothing was sent to the model');
      const r = await services.provider.requestCompletion({ prompt, modelRole: 'plan', ...(model ? { model, modelSource: 'prompt' } : {}) });
      const probe = services.book.get('plan') ?? services.book.last('plan');
      return {
        text: r.text,
        ...(probe?.resolved ? { model: probe.resolved.id } : {}),
        ...(probe?.status === 'fell-back' ? { note: `the planning model was not available (${probe.reason}), so this plan was written by ${probe.resolved?.id ?? 'another model'}` } : {}),
      };
    },
    scan: async (text) => (await sidecar.request<{ found?: boolean }>('review/scanSecrets', { diff: text })).found === true,
    save: async (key, text) => {
      await mkdir(storagePath, { recursive: true });
      await writeFile(join(storagePath, `plan-${key.toUpperCase()}.md`), text, 'utf8');
    },
    // A ticket with a linked ITSM record is planned with the person's ITSM Routing Rules (jobs.itsm.routingRules, read per run).
    routingRules: (key) => (new ItsmLinks(new FileItsmLinkStore(storagePath)).itsmOf(key) ? vscode.workspace.getConfiguration('jobs').get<string>('itsm.routingRules', '') : undefined),
    trace: (line) => console.log(line),
  });
}

/** Self-Review on the `plan` role, like the planner (Opus; the router falls back to Sonnet and the note says which model reviewed). The routed provider
 * counts the request in usage and credits (and refuses it at a credit cap: the step then says it could not run). Absent while the model services are not up. */
/**
 * B8b M1: what the plan checks accept as an agent or a model. Agents: the person's own agents in `~/.copilot/agents` (the roster; step slots and "Default" are always accepted by the checks).
 * Models: the Copilot models the window lists now (ids and names, never the "Auto" router). Never throws: a list that cannot be read is empty, so the checks fail closed.
 */
export function buildPlanRoster(): NonNullable<PipelineSessionDeps['roster']> {
  return {
    agents: async () => {
      const dir = join(homedir(), '.copilot', 'agents');
      const files = await readdir(dir).catch(() => [] as string[]);
      const out: string[] = [];
      for (const f of files) {
        if (!f.endsWith('.md') || JOBS_AGENT_FILES.includes(f)) continue;
        const text = await readFile(join(dir, f), 'utf8').catch(() => undefined);
        if (text === undefined || (f.startsWith('jobs-user-') && text.includes(MIRROR_MARK))) continue;
        out.push(agentStem(f));
      }
      return out;
    },
    models: async () => {
      const list = await vscode.lm.selectChatModels({ vendor: 'copilot' }).then((l) => l.filter((m) => !isAutoModel(m)), () => [] as vscode.LanguageModelChat[]);
      return [...new Set(list.flatMap((m) => [m.id, m.name]))];
    },
  };
}

export function buildSelfReviewer(sidecar: SidecarManager, agentsDir: string, validation?: () => ValidationPick): SelfReviewPort | undefined {
  const ask = planRoleAsk(sidecar, validation);
  if (!ask) return undefined;
  // B5a: Self mode on the runner; the instructions are the Review agent file's Self mode section (read per run, so an edit to the file takes effect).
  return {
    async review(input) {
      let instructions: string | undefined;
      try {
        instructions = selfModeInstructions(await readFile(join(agentsDir, 'jobs-review.agent.md'), 'utf8'));
      } catch {
        instructions = undefined;
      }
      if (!instructions) return { ok: false, reason: 'the Self mode section of agents/jobs-review.agent.md could not be read' };
      return createSelfModeReviewer(ask, { instructions }).review(input);
    },
  };
}

/** An agent file's instructions: its body, without the front matter. */
const agentBody = (text: string): string => text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();

/**
 */
export function buildTestingAgent(sidecar: SidecarManager, agentsDir: string, slot: () => { agent: string; model: string; modelFrom: string }): NonNullable<PipelineSessionDeps['testingAgent']> | undefined {
  const ask = planRoleAsk(sidecar, () => {
    const s = slot();
    return { ...(s.modelFrom !== 'default' ? { model: s.model } : {}), lines: [] };
  });
  const planner = planRoleAsk(sidecar);
  if (!ask) return undefined;
  return {
    ask,
    instructions: async () => {
      const agent = slot().agent;
      const own = agent === TESTING_AGENT ? undefined : await readFile(join(homedir(), '.copilot', 'agents', `${agent}.agent.md`), 'utf8').catch(() => undefined);
      const text = own ?? (await readFile(join(agentsDir, 'jobs-testing.agent.md'), 'utf8').catch(() => undefined));
      return text ? agentBody(text) : undefined;
    },
    ...(planner
      ? {
          consult: async (question: string, plan: string | undefined) => {
            const role = agentBody(await readFile(join(agentsDir, 'jobs-planner.agent.md'), 'utf8').catch(() => ''));
            const prompt = `${role.slice(0, 4000)}\n\nThe Testing agent of this run asks you ONE question about how to test the change you planned. Answer in at most five sentences, from the plan and what you know of the repository; say "I do not know" rather than guess.\n\n## The question\n${question.slice(0, 1000)}\n\n## The approved plan\n${(plan ?? '(none)').slice(0, 12_000)}`;
            if (await planner.scan(prompt).catch(() => true)) return undefined;
            return (await planner.ask(prompt)).text.trim() || undefined;
          },
        }
      : {}),
  };
}

/** B8a: the Planner's seat in the dispute chain: one call on the `plan` role, ruling against the approved plan with the "Dispute mode" section of the Planner agent file. Absent while the model services are not up (the chain then keeps the undecided stub). */
export function buildPlannerResolver(sidecar: SidecarManager, storagePath: string, agentsDir: string, trace: (line: string) => void): ReturnType<typeof createPlannerResolver> | undefined {
  const ask = planRoleAsk(sidecar);
  if (!ask) return undefined;
  return createPlannerResolver({
    ask: (prompt) => ask.ask(prompt),
    scan: (text) => ask.scan(text),
    instructions: async () => disputeModeInstructions(await readFile(join(agentsDir, 'jobs-planner.agent.md'), 'utf8').catch(() => '')),
    record: (key) => new ActionRecorder(nodeRecordFile, join(storagePath, 'runs', key.toUpperCase().replace(/[^A-Z0-9-]/g, '_')), key, 'planning'),
    killed: () => suspendedReason(),
    trace,
  });
}

/**
 * B8c M1: the Developer slot: ONE call on the `development` role (Sonnet by default), with the Developer agent file as its instructions (the person's agent pick, a roster agent, replaces it)
 * and the sub-plan's model (a probed Copilot model name, pinned for this call) or "Default". Absent while the model services are not up: the engine then keeps the sidecar's writer.
 */
export function buildDeveloper(sidecar: SidecarManager, storagePath: string, agentsDir: string, trace: (line: string) => void): DeveloperPort | undefined {
  const services = getModelServices();
  if (!services) return undefined;
  return createDeveloper({
    ask: async (prompt, meta) => {
      if (suspendedReason() !== undefined) throw new Error('the kill switch is engaged, so nothing was sent to the model');
      const r = await services.provider.requestCompletion({ prompt, modelRole: 'development', ...(meta.model ? { model: meta.model, modelSource: 'prompt' } : {}) });
      const probe = services.book.get('development') ?? services.book.last('development');
      return {
        text: r.text,
        ...(probe?.resolved ? { model: probe.resolved.id } : {}),
        ...(probe?.status === 'fell-back' ? { note: `the development model was not available (${probe.reason}), so ${probe.resolved?.id ?? 'another model'} wrote` } : {}),
      };
    },
    scan: async (text) => (await sidecar.request<{ found?: boolean }>('review/scanSecrets', { diff: text })).found === true,
    killed: () => suspendedReason(),
    // B8d D4: the Rust propose path's guards, kept: the input size cap and the credit cap before every call.
    maxChars: () => writerContextParams(() => vscode.workspace.getConfiguration('jobs').get<number>('context.maxChars')).maxContextChars,
    guard: () => creditHook.guard('development'),
    record: (key) => new ActionRecorder(nodeRecordFile, join(storagePath, 'runs', key.toUpperCase().replace(/[^A-Z0-9-]/g, '_')), key, 'development'),
    instructions: async (agent) => {
      // "Default" and the step slot itself: the Developer agent file. A roster agent the person (or the Planner) picked: that agent's own file in the user's agents folder.
      const custom = agent && agent !== 'Default' && agent !== 'development' && /^[A-Za-z0-9._-]+$/.test(agent) ? join(homedir(), '.copilot', 'agents', `${agent}.agent.md`) : undefined;
      const text = custom && existsSync(custom) ? await readFile(custom, 'utf8').catch(() => '') : await readFile(join(agentsDir, 'jobs-developer.agent.md'), 'utf8').catch(() => '');
      if (custom && !existsSync(custom)) trace(`[jobs-devagent] the picked agent ${agent} has no file in ~/.copilot/agents: the Developer agent file is used`);
      return text.replace(/^---[\s\S]*?\n---\r?\n/, '');
    },
  });
}

/** B8c M1: the input schemas of the contributed tools (package.json `languageModelTools`), for the toolset a Developer call is shown. */
export function manifestToolSchemas(extensionPath: string): ToolSchemaLookup {
  let tools: Map<string, { description?: string; inputSchema?: Record<string, unknown> }> | undefined;
  return (id) => {
    if (!tools) {
      tools = new Map();
      try {
        const pkg = JSON.parse(readFileSync(join(extensionPath, 'package.json'), 'utf8')) as { contributes?: { languageModelTools?: { name: string; modelDescription?: string; inputSchema?: Record<string, unknown> }[] } };
        for (const t of pkg.contributes?.languageModelTools ?? []) tools.set(t.name, { ...(t.modelDescription ? { description: t.modelDescription.slice(0, 400) } : {}), ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}) });
      } catch {
        // no manifest: no schemas shown
      }
    }
    return tools.get(id);
  };
}

/** B8c M5 (11b): the formatter. The repo profile's `format:` key (`repos/<owner>__<repo>.md` in the exposed folders), else prettier or eslint when installed locally; through the F1a inspector. */
export function buildFormatter(profileDirs: () => string[]): FormatterPort {
  return createFormatter({
    profileFormat: async (repo) => {
      const stem = repo ? profileStem(repo) : undefined;
      if (!stem) return undefined;
      for (const dir of profileDirs()) {
        try {
          const f = parseProfileCommands(await readFile(join(dir, `${stem}.md`), 'utf8')).format;
          if (f) return f;
        } catch {
          // no profile in this folder
        }
      }
      return undefined;
    },
    runner: new ProcessCheckRunner(),
    hasLocalBin: (cwd, name) => ['', '.cmd'].some((ext) => existsSync(join(cwd, 'node_modules', '.bin', `${name}${ext}`))),
    inspect: (cwd) => fsInspectEnv(cwd),
  });
}

/** The Tests step's validation, on the same role as Self-Review. */
function buildTestValidator(sidecar: SidecarManager): TestValidatorPort | undefined {
  const ask = planRoleAsk(sidecar);
  return ask ? createTestValidator(ask) : undefined;
}

function planRoleAsk(sidecar: SidecarManager, validation?: () => ValidationPick): SelfReviewAsk | undefined {
  const services = getModelServices();
  if (!services) return undefined;
  return {
    ask: async (prompt) => {
      if (suspendedReason() !== undefined) throw new Error('the kill switch is engaged, so nothing was sent to the model');
      const r = await services.provider.requestCompletion(validationRequest(prompt, validation?.().model));
      const probe = services.book.get('plan') ?? services.book.last('plan');
      return {
        text: r.text,
        ...(probe?.resolved ? { model: probe.resolved.id } : {}),
        ...(probe?.status === 'fell-back' ? { note: `the review model was not available (${probe.reason}), so ${probe.resolved?.id ?? 'another model'} reviewed` } : {}),
      };
    },
    scan: async (text) => (await sidecar.request<{ found?: boolean }>('review/scanSecrets', { diff: text })).found === true,
  };
}

/** The team writer for real runs: Opus (the `plan` role) splits and integrates, Sonnet writers run the items through the session's own
 * writer path. Absent while the model services are not up (the session then keeps its single writer). Every prompt is secret-scanned before it is sent; the
 * provider counts each Opus request per role in the credits ledger, the engine's sidecar counts each Sonnet writer run. */
function buildTeamWriter(sidecar: SidecarManager, repos: ReturnType<typeof buildMultiRepo>, primaryName: string): WriterFn | undefined {
  const services = getModelServices();
  if (!services) return undefined;
  return createTeamWriter({
    ask: async (prompt) => {
      if (suspendedReason() !== undefined) throw new Error('the kill switch is engaged, so nothing was sent to the model');
      if ((await sidecar.request<{ found?: boolean }>('review/scanSecrets', { diff: prompt })).found === true) throw new Error('a probable secret is in the text, so nothing was sent to the model');
      return (await services.provider.requestCompletion({ prompt, modelRole: 'plan' })).text;
    },
    trace: (line) => console.log(line),
    // `count` is NOT wired on purpose: the routed provider already records every request per role (usage + credits), Opus as `plan` and each Sonnet
    // writer run (the engine's model calls come through the same provider) as `development`; a second count here would double it. Called once per repo checkout.
    diffOf: (cwd) => new PipelineGit(new NodeCommandRunner(), cwd).pendingDiff(),
    criteria: async (key) => {
      const rt = acceptanceRuntime();
      return rt ? (await rt.service.criteriaFor(key)).lines : [];
    },
    repos: () => ({ names: repos ? repos.map.entries.map((e) => e.name) : [primaryName], primary: repos ? (repos.map.entries.find((e) => e.primary)?.name ?? primaryName) : primaryName }),
  });
}

/** What a run writes to its ledger row (milestones, worktrees, the pending gate's files, each step's phases). */
function ledgerRecorder(ledger: ReturnType<typeof workLedger>, key: string): RunRecorder | undefined {
  if (!ledger) return undefined;
  return {
    steps: (steps) => ledger.patchRun(key, { steps }),
    worktrees: (worktrees) => ledger.patchRun(key, { worktrees }),
    gateFiles: (gateFiles) => ledger.patchRun(key, { gateFiles }),
    progress: (progress) => ledger.patchRun(key, { progress }),
  };
}

/** Turning `jobs.dev.allowPushAndPrWithoutAsking` on shows a modal warning; a decline puts the setting back to false.
 * The confirmation is remembered per machine, and the pipeline honours the setting only while it is remembered. */
export function watchAutoAllow(context: vscode.ExtensionContext): void {
  const accept = 'I am accountable: allow';
  const ports = {
    acked: () => context.globalState.get<boolean>(ACK_KEY) === true,
    setAcked: (value: boolean) => context.globalState.update(ACK_KEY, value),
    confirm: async () => (await askButtons(AUTO_ALLOW_WARNING_TITLE, [accept], { detail: AUTO_ALLOW_WARNING })) === accept,
    revert: () => vscode.workspace.getConfiguration('jobs.dev').update('allowPushAndPrWithoutAsking', false, vscode.ConfigurationTarget.Global),
  };
  const check = (): void => void onAutoAllowChanged(readPublishSettings().autoAllowSetting, ports);
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(AUTO_ALLOW_SETTING)) check();
    }),
  );
  check();
}

export function createPipelineRunner(
  sidecar: SidecarManager,
  storagePath: string,
  engine: PipelineSessionDeps['engine'],
  context: vscode.ExtensionContext,
  limits: { budget?: () => BudgetLimits; maxContextChars?: () => number | undefined } = {},
): (input: PipelineRunInput) => Promise<PipelineLocalResult> {
  // A repository with no documentation structure is offered a documentation ticket (once per window); that ticket's run documents it all.
  const docsTickets = docsTicketHooks(sidecar, storagePath, (line) => console.log(line));
  // Every run's journal (devagent/pipeline/runJournal.ts): steps, commands, questions and the end, written by J.O.B.S, hash-chained
  if (!runJournal()) {
    setRunJournal(new RunJournal(storagePath));
    context.subscriptions.push({ dispose: watchGatesForJournal(gateRegistry(), () => runJournal()) });
    context.subscriptions.push({ dispose: watchGatesForDecisions(gateRegistry()) }); // The intent-shift record
  }
  registerFullDocs(context, storagePath, docsTickets); // Full documentation settings (a chat) and Run full documentation (the one gate)
  // A run waits by itself when Jira, GitHub or the model says to slow down, and goes on from there. It says so on its own row, and Stop ends the wait.
  const byItself = (input: PipelineRunInput, run: (i: PipelineRunInput) => Promise<PipelineLocalResult>): Promise<PipelineLocalResult> => {
    const key = input.ticketKey.trim();
    return background(
      {
        what: key.toUpperCase(),
        stopped: () => itemStopReason(key, 'dev') !== undefined,
        paused: () => suspendedReason() !== undefined,
        onWait: (w) => {
          const line = w ? `[jobs-pace] ${SERVICE_NAME[w.service]} asked to slow down: ${key.toUpperCase()} waits and goes on by itself at ${clock(w.until)}` : `[jobs-pace] ${key.toUpperCase()} goes on`;
          console.log(line);
          runJournal()?.append(key, 'line', { text: line });
        },
      },
      () => run(input),
    );
  };
  const runOne = async (given: PipelineRunInput): Promise<PipelineLocalResult> => {
    let input = given;
    // The window's folders, else the chat's own folder (a worktree the chat moved to) and the repositories' local paths
    const folders = whereToLook((vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath), input.workFolder, readRouting().repos.map((r) => r.path), existsSync);
    if (folders.length === 0) return { kind: 'refused', reason: NO_CHECKOUT };
    const gh = new GuardedRunner(new NodeCommandRunner());
    const port = getApprovalPort(context);
    const routing = readRouting();
    // The cockpit's ledger follows this run (its stage from the trace lines, an approval as a gate) so the queue can show it.
    const ledger = workLedger();
    const ticket = input.ticketKey.trim();
    ledger?.startRun(ticket, ticket);
    runJournal()?.begin(ticket, `${ticket}-${Date.now().toString(36)}`, { ticket, version: String(context.extension.packageJSON.version ?? ''), workFolder: input.workFolder ?? '', folders: folders.join(', ') });
    const baseUi = port.ui(new PipelineUi());
    // Stop on this run's own row: its questions and approvals are declined without asking; the other runs go on.
    const stopped = (): string | undefined => itemStopReason(ticket, 'dev');
    const ledgerUi = stoppableUi(ledgerUiFor(baseUi, ledger, ticket), stopped);
    const trace = (line: string): void => {
      console.log(line);
      noteToolTrace(line);
      ledger?.noteLine(ticket, line);
      runJournal()?.append(ticket, 'line', { text: line });
    };
    // C1: WHERE this run works is deduced from the ticket (the workspace folder may be a parent of many checkouts), not read from the first folder.
    // A ticket of a project in `jobs.projects` works in that project's repositories (its first one is the default, like `jobs.repo`).
    const projectRepos = projectMap()?.reposOfIssue(ticket) ?? [];
    const jobsRepo = projectRepos[0] || vscode.workspace.getConfiguration('jobs').get<string>('repo') || undefined;
    routing.repos = [...routing.repos, ...projectRepos.filter((r) => !routing.repos.some((e) => repoKey(e.name) === repoKey(r))).map((name) => ({ name }))];
    const pickRunId = `pick-${ticket.toUpperCase()}-${Date.now().toString(36)}`;
    let found: Checkout[] | undefined;
    const discover = async (): Promise<Checkout[]> => (found ??= await discoverCheckouts({ folders, routing: routing.repos, ...(jobsRepo ? { defaultRepo: jobsRepo } : {}) }, new NodeCommandRunner()));
    const gitRunner = new NodeCommandRunner();
    let picked: PickResult;
    try {
      // At run start, J.O.B.S looks for the ticket's work done OUTSIDE the pipeline (a worktree it did not record, with a
      // change in it). Found: one question, adopt it (the run is re-pinned there and resumes from it) or leave it. Nothing made by hand is discarded.
      if (!input.adopted && !input.rewind) {
        const outside = await unadoptedWork(gitRunner, storagePath, ticket, await discover().catch(() => [] as Checkout[]));
        const w = outside[0];
        if (w) {
          trace(`[jobs-devagent] sync: found work of ${ticket.toUpperCase()} done outside the pipeline: ${workLine(w)}`);
          const answer = await gateAsk(ledgerUi, ticket, pickRunId)({
            title: `J.O.B.S: adopt the work of ${ticket.toUpperCase()} done outside the pipeline?`,
            detail: `Found ${workLine(w)}.${outside.length > 1 ? ` Also: ${outside.slice(1).map((x) => workLine(x)).join('; ')}.` : ''}

Adopt it: the run works in ${w.repo}, in that worktree and branch, and resumes from the change (Tests, then Self-Review, Checks, Validation, Docs, Commit & Push and the pull request; Planning first when no plan was approved for it). The local commits are kept and pushed by Commit & Push. Nothing is discarded either way. Decline: the run goes on as it was and leaves that work as it is.`,
            label: 'Adopt it',
            repos: [{ repo: w.repo, files: w.files.slice(0, 20) }],
          });
          const replacedNow = answer.action === 'decline' ? gateRegistry().replacedReason(pickRunId) : undefined;
          if (replacedNow) return { kind: 'uncommitted', reason: `${REPLACED_PREFIX} ${replacedNow}. This run ended; the work goes on in the run that replaced it.`, files: [] };
          if (answer.action === 'approve' || answer.action === 'approve-subset') {
            const adopted = await adoptWork(ticket, w, { storagePath, git: gitRunner, memory: new FileRunMemory(storagePath) });
            trace(`[jobs-devagent] sync: adopted - ${adopted.said.join('; ')}`);
            input = { ...input, ...adopted.input };
          } else {
            await new SetupState(storagePath, ticket).leave(w.path); // asked once: not offered again at every start
            trace(`[jobs-devagent] sync: not adopted; the run goes on as it was and leaves ${w.path} as it is (jobsSyncPipeline adopts it later if wanted)`);
          }
        }
      }
      picked = await pickRepos({
        key: ticket,
        discover,
        getTicket: async (k) => {
          const s = inboxSources();
          if (!s) throw new Error('the ticket source is not ready yet');
          return waitOutRateLimit(() => s.tickets.getTicket(k), { trace, what: `${k} (for the repo choice)` });
        },
        research: { sources: () => researchSourcesFor(sidecar, storagePath, (l) => console.log(l))('dev') },
        pastRepos: async (k) => Object.keys((await new SetupState(storagePath, k).readAll()).branches),
        exists: async (at, rel) => {
          try {
            await access(join(at, rel));
            return true;
          } catch {
            return false;
          }
        },
        ask: gateAsk(ledgerUi, ticket, pickRunId),
        required: () => takeovers()?.pending(ticket)?.repos,
        // A re-plan that named another repository, or work adopted from outside the pipeline, pinned the run there.
        pinned: async () => (await new SetupState(storagePath, ticket).readAll()).repos,
        worked: async () => {
          const { worktrees } = await new SetupState(storagePath, ticket).readAll();
          // Only a worktree that still exists and is on the ticket's own branch.
          return liveWorktreeRepos(worktrees, ticket, {
            exists: (wt) => access(wt).then(() => true, () => false),
            branchOf: async (wt) => {
              const r = await new NodeCommandRunner().run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: wt }).catch(() => undefined);
              return r && r.code === 0 ? r.stdout.trim() : undefined;
            },
          });
        },
        ...(jobsRepo ? { defaultRepo: jobsRepo } : {}),
        trace,
      });
    } finally {
      gateRegistry().closeRun(pickRunId);
    }
    const replacedPick = !picked.ok ? gateRegistry().replacedReason(pickRunId) : undefined;
    if (replacedPick) return { kind: 'uncommitted', reason: `${REPLACED_PREFIX} ${replacedPick}. This run ended; the work goes on in the run that replaced it.`, files: [] };
    if (!picked.ok) {
      if (/^You did not choose\b/.test(picked.reason)) ledger?.finishRun(ticket, false);
      else {
        ledger?.stopped(ticket, picked.reason);
        announceStopped(ticket, picked.reason); // A run that stops in Needs you is announced (run_stopped)
      }
      return { kind: 'refused', reason: picked.reason };
    }
    const chosen = picked;
    const root = chosen.checkouts[0]!.path;
    const repos = buildMultiRepo({
      routing: chosen.checkouts.length > 1 ? chosen.checkouts.map((c) => ({ name: c.ghName ?? c.name, path: c.path })) : [],
      root,
      primaryName: chosen.repoName ?? chosen.checkouts[0]!.name,
      runner: new NodeCommandRunner(),
      storagePath,
      checksConfig: () => vscode.workspace.getConfiguration('jobs.checks').get('repos'),
      probe: async (repo, repoPath) => (await sidecar.request<{ probe?: { buildCommand?: string | null; testCommand?: string | null } }>('route/probe', { repo, path: repoPath })).probe,
    });
    const repoName = chosen.repoName;
    // The run's recorded worktrees follow the pick: another repository's are forgotten (tidied only when empty), the chosen ones filed
    // under the slot the session uses.
    await retargetSetup({
      key: ticket,
      storagePath,
      chosen: chosen.checkouts.map((c) => ({ path: c.path, name: c.name })),
      slotOf: (c) => (repos ? (repos.map.entries.find((e) => samePathIn(e.root, c.path))?.name ?? c.name) : 'this repo'),
      git: gitRunner,
      trace,
    });
    const commandsFor = (at: string) =>
      resolveRepoCommands({
        repo: repoName,
        profileDirs: [join(storagePath, 'repos')],
        checksConfig: vscode.workspace.getConfiguration('jobs.checks').get('repos'),
        probe: async () => (await sidecar.request<{ probe?: { buildCommand?: string | null; testCommand?: string | null } }>('route/probe', { repo: repoName ?? '', path: at })).probe,
      });
    // How the flow that took this ticket wants the work done, read as the run starts
    const recipe = await new FlowShelf(storagePath).recipe(ticket).catch((err: unknown) => (trace(`[jobs-devagent] the flow of this ticket could not be read, so the run goes the way of Development: ${err instanceof Error ? err.message : String(err)}`), undefined));
    const flowPicks = slotPicks(recipe);
    const planner = buildPlanner(sidecar, storagePath, join(context.extensionPath, 'agents'), flowPicks.planning?.model);
    // The Validation slot's model (repo > All > default), resolved when Self-Review first asks (the roster lists below are read by then); a fallback is said once in the run's Activity.
    let validationSaid = false;
    const selfReview = buildSelfReviewer(sidecar, join(context.extensionPath, 'agents'), () => {
      const v = validationPick({ flow: flowPicks, repo: slotRunRepo, all: parseAllPicks(vscode.workspace.getConfiguration('jobs.agents').get('slots')), map: slotMap, agents: slotAgents, models: slotModels });
      if (!validationSaid) {
        validationSaid = true;
        for (const line of v.lines) trace(`[jobs-roster] ${line}`);
      }
      return v;
    });
    // The Testing agent (the `testing` slot: its agent file and model, repo > All > the J.O.B.S default), and the Planner's one answer to it
    const testingSlot = () => resolveSlots({ flow: flowPicks, repo: slotRunRepo, all: parseAllPicks(vscode.workspace.getConfiguration('jobs.agents').get('slots')), map: slotMap, agents: slotAgents, models: slotModels }).testing;
    const testingAgent = buildTestingAgent(sidecar, join(context.extensionPath, 'agents'), testingSlot);
    const plannerResolver = buildPlannerResolver(sidecar, storagePath, join(context.extensionPath, 'agents'), trace);
    const testValidator = buildTestValidator(sidecar);
    const recorder = ledgerRecorder(ledger, ticket);
    const team = buildTeamWriter(sidecar, repos, chosen.repoName ?? chosen.checkouts[0]!.name);
    // M1: the slot resolution (repo override > "All" > J.O.B.S default) feeds the picks port; a fallback is said once, here, in the run's Activity.
    const slotRoster = buildPlanRoster();
    // An unreadable list is `undefined` (cannot be judged: a named pick is accepted), never `[]` (which would judge every pick of the person's gone).
    let slotAgents: string[] | undefined;
    try {
      slotAgents = await slotRoster.agents();
    } catch {
      slotAgents = undefined;
    }
    let slotModels: string[] | undefined;
    try {
      slotModels = await slotRoster.models();
    } catch {
      slotModels = undefined;
    }
    const slotMap = parseMap(existsSync(join(storagePath, 'roster-map.json')) ? readFileSync(join(storagePath, 'roster-map.json'), 'utf8') : undefined).map;
    // The map is keyed by whatever spelling the Agents view used: try every alias of the run's repository (repoName, ghName, name), case-insensitively.
    const slotAliases = [chosen.repoName, chosen.checkouts[0]!.ghName, chosen.checkouts[0]!.name].filter((a): a is string => typeof a === 'string' && a !== '');
    const slotRunRepo = slotAliases.find((a) => Object.keys(slotMap.repos).some((k) => k.trim().toLowerCase() === a.trim().toLowerCase())) ?? slotAliases[0];
    const session = new PipelineSession({
      ...(repos ? { repos } : {}),
      // The window's pending gates (a run that ends closes its own).
      gates: gateRegistry(),
      // The plan (Opus), the autonomy as it is when the run starts (the recorded milestones follow it), and the ledger row the run writes to.
      ...(planner ? { plan: planner } : {}),
      // B8a: the approved plan, structured plus text, is kept per run (the PR review of J.O.B.S work and the chat push read it).
      planStore: new FilePlanStore(storagePath),
      // B8b M1: the roster and the probed model list the plan checks read (agents and models a plan names must be among them, or "Default").
      roster: slotRoster,
      // M1: the person's per-slot picks replace the Planner's agent or model for a sub-plan (roster/slots.ts; the map is the Agents view's roster-map.json, "All" is `jobs.agents.slots`).
      picks: slotFeed({
        flow: flowPicks,
        runRepo: slotRunRepo,
        repos: chosen.checkouts.flatMap((c) => [c.name, ...(c.ghName ? [c.ghName] : [])]),
        all: parseAllPicks(vscode.workspace.getConfiguration('jobs.agents').get('slots')),
        map: slotMap,
        agents: slotAgents,
        models: slotModels,
        trace: (line) => trace(`[jobs-roster] ${line}`),
      }),
      // B8b M4: the direct lane. On unless switched off (`jobs.pipeline.directLane`, set on the 2.5.1 screen); the thresholds come from past runs when there are enough, else the labelled starter values.
      agentsAtOnce: () => vscode.workspace.getConfiguration('jobs.pipeline').get<number>('agentsAtOnce'),
      lane: { enabled: () => vscode.workspace.getConfiguration('jobs.pipeline').get<boolean>('directLane') !== false, thresholds: async () => deriveThresholds(await new FileLaneHistory(storagePath).read(), vscode.workspace.getConfiguration('jobs.pipeline').get('laneThresholds')), record: (run) => new FileLaneHistory(storagePath).add(run) },
      tray: (line) => announceLane(ticket, line),
      // J.O.B.S checks its own change before Validation (the `plan` role, like the planner).
      ...(selfReview ? { selfReview } : {}),
      // B5a: the backstop of Self-Review rounds. `jobs.review.rounds` is not declared in package.json yet (the 2.5.1 screens add it; Needs Opus): unset, the default of 5 stands.
      selfReviewRounds: () => vscode.workspace.getConfiguration('jobs.review').get<number>('rounds'),
      // B6: a disputed finding goes to RLCD first (inert until `review-dispute` clears its data and Wilson gates), then the Planner stub, then the person.
      disputes: createDisputeChain({ rlcd: createRlcdResolver({ sidecar, storagePath, enabled: () => vsCodeRlcdSettings.enabled(), trace }), ...(plannerResolver ? { planner: plannerResolver } : {}) }),
      // The person's tie-break: its label teaches RLCD (even while `jobs.localDecisions.enabled` is off the ledger keeps learning); a follow-up story is written only by the one Jira writer, after the person's yes.
      disputePerson: { label: createRlcdLabeler({ sidecar, storagePath, trace }), createStory: createStoryWriter(poJiraWriter) },
      ...(testValidator ? { testValidator } : {}),
      ...(testingAgent ? { testingAgent } : {}),
      // The repo's testing recipe around the suites, its level at Validation, and the proof kept for the merge (J.O.B.S: Scan testing)
      ...(testingHost() ? { testing: testingHost()!.portFor(chosen.repoName ?? chosen.checkouts[0]!.name) } : {}),
      // The steps its flow has
      ...(recipe ? { recipe: async () => recipe } : {}),
      tell: async (x, key, runId) => flowsDesk()?.tell?.(x, key, runId),
      autonomy: { skips: skipState, loopSendBack: () => flowIsAtWork() || vscode.workspace.getConfiguration('jobs.autonomous').get<boolean>('loopSendBack') === true, askWhenTestsCannotRun: () => !flowIsAtWork() && vscode.workspace.getConfiguration('jobs.tests').get<boolean>('askWhenTheyCannotRun') === true, flow: flowIsAtWork },
      ...(recorder ? { record: recorder } : {}),
      // Opus orchestrates and Sonnet writers develop (headless and the sandbox keep the single writer).
      ...(team ? { writer: team } : {}),
      // what an earlier run of the same ticket text produced (research, plan) is reused by the next one.
      memory: new FileRunMemory(storagePath),
      // a ticket the person took over: its run checks out the previous owner's branch first (Checkout & Pull).
      takeover: { applies: (key) => takeovers()?.pending(key) !== undefined, done: (key) => takeovers()?.done(key), branch: (key) => takeovers()?.pending(key)?.branch },
      // This run works in its OWN worktree; the window's folder is never switched and never needs to be clean.
      worktrees: {
        gitFor: (path) => new PipelineGit(new NodeCommandRunner(), path),
        worktreeRoot: () => vscode.workspace.getConfiguration('jobs.pipeline').get<string>('worktreeRoot') || undefined,
        copyIgnored: () => (vscode.workspace.getConfiguration('jobs.worktree').get<unknown[]>('copyIgnored') ?? []).filter((x): x is string => typeof x === 'string'),
        install: makeInstaller({ runner: journaledRunner(new ProcessCheckRunner(), ticket, () => runJournal()), commands: commandsFor, trace }),
        // W1: ad-hoc work promoted to this ticket moves into its first worktree, once.
        promotion: { applies: async (key) => workLedger()?.promotionPending(key) ?? false, done: (key) => workLedger()?.markTransferred(key) },
        cleanup: {
          enabled: () => vscode.workspace.getConfiguration('jobs.pipeline').get<boolean>('cleanupWorktrees') !== false,
          isOpen: (path) => (vscode.workspace.workspaceFolders ?? []).some((f) => samePathIn(f.uri.fsPath, path)),
        },
      },
      // The checker verifies the SAME criteria the cockpit's Criteria tab shows (one assembly, acceptance/assemble.ts).
      criteria: async (key) => {
        const rt = acceptanceRuntime();
        if (!rt) throw new Error('the acceptance service is not started yet');
        return rt.service.criteriaFor(key);
      },
      // A ticket with no criteria of its own (none written, none confirmed): the summary model proposes them before the plan
      proposeCriteria: async (key) => {
        const rt = acceptanceRuntime();
        if (!rt) return undefined;
        if ((await rt.service.criteriaFor(key)).source !== 'fallback') return undefined;
        const { acc } = await rt.service.acceptance(key, { deduce: true });
        return acc.source === 'deduced' && acc.items.length ? acc.items.map((i) => i.text) : undefined;
      },
      // Approved with the plan: confirmed (the Criteria tab and the checker use them), and written into the description (a fresh read first)
      adoptCriteria: async (key, criteria) => {
        await acceptanceRuntime()?.service.confirm(key).catch(() => undefined);
        const jira = vsCodeJira(context, (line) => console.log(line));
        const raw = (await jira.issue(key, ['description'])) as { fields?: { description?: unknown } };
        const current = typeof raw.fields?.description === 'string' ? stripProvenanceMarker(raw.fields.description) : '';
        if (/^\s*(?:#{1,6}\s*|h[1-6]\.\s*|\*{1,2})?acceptance criteria\s*\*{0,2}:?\s*$/im.test(current)) return `${key} already has an Acceptance Criteria section, so it was left as it is`;
        await jiraWrites(jira).editIssue(key, { description: withCriteriaSection(current, criteria) }, { runId: `criteria-${key.toUpperCase()}-${Date.now().toString(36)}` });
        return `written into the description of ${key} as its Acceptance Criteria section`;
      },
      research: {
        sources: () => researchSourcesFor(sidecar, storagePath, (l) => console.log(l))('dev'),
        ...(chosen.research !== undefined ? { precomputed: chosen.research } : {}),
        // The review comments waiting on the ticket's open pull requests (read-only GitHub reads, every run).
        reviews: async (key) => {
          const gh = inboxShared()?.gh;
          if (!gh) return [];
          const path = (repo: string, n: number, what: string): string | undefined => {
            const ref = parseRepoRef(repo);
            return ref ? `repos/${ref.owner}/${ref.repo}/pulls/${n}/${what}?per_page=100` : undefined;
          };
          const get = async (repo: string, n: number, what: string): Promise<unknown[]> => {
            const p = path(repo, n, what);
            if (!p) return [];
            const r = await gh.api(await gh.hostFor(repo)).get(p);
            return Array.isArray(r.body) ? r.body : [];
          };
          return prReviewBlocks(key, { search: (k) => gh.searchAllHosts(k), me: async (repo) => gh.whoami(await gh.hostFor(repo)), comments: (repo, n) => get(repo, n, 'comments'), reviews: (repo, n) => get(repo, n, 'reviews') }, trace);
        },
      },
      // C1 M3: the writer gets candidate files (named in the ticket, the open editor file, ranked by the ticket's words) before its first request.
      candidates: {
        repoFiles: (at) => new GitRepoFiles(() => at),
        activeFile: (at) => {
          const open = vscode.window.activeTextEditor?.document.uri;
          if (!open || open.scheme !== 'file') return undefined;
          const rel = relative(at, open.fsPath).replace(/\\/g, '/');
          return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : undefined;
        },
      },
      startGate: backlogStartGate(context, sidecar), // backlog refine-first: open ambiguities warn before the pipeline starts
      engine,
      root,
      // R9: docs for the touched files, right before the push (quote and approval first).
      docs: buildDocsClosing({ sidecar, storagePath, ...(limits.budget ? { budget: limits.budget } : {}), ...(limits.maxContextChars ? { maxContextChars: limits.maxContextChars } : {}) }),
      suggestDocsTicket: docsTickets.suggest,
      // The documentation ticket documents every source only when the person pressed
      // Run full documentation for that repository (one run); otherwise its run documents what it touched, like any other ticket.
      docsEstablish: async (key, root) => {
        if (!(await docsTickets.establish(key, root))) return false;
        const repo = await repoAt(root);
        const arming = new FullDocsArming(storagePath);
        if (!(await arming.armed(repo))) {
          console.log(`[jobs-devagent] docs: ${key} is the documentation ticket of ${repo}, but the full documentation runs only from its button (Run full documentation); this run documents what it touched`);
          return false;
        }
        await arming.consume(repo);
        return true;
      },
      docsScope: async (root) => {
        const cfg = await new DocsConfigStore(storagePath).get(await repoAt(root));
        return cfg ? { filter: (f: string) => inDocsScope(f, cfg), ...(cfg.maxFilesPerRun ? { maxFiles: cfg.maxFilesPerRun } : {}) } : undefined;
      },
      git: new PipelineGit(new NodeCommandRunner(), root),
      tickets: {
        // A run waits out Jira's rate limit (up to 2 min) instead of stopping at Research
        getTicket: (key) => {
          const s = inboxSources();
          if (!s) throw new Error('the ticket source is not ready yet');
          return waitOutRateLimit(() => s.tickets.getTicket(key), { trace, what: key });
        },
      },
      sidecar,
      storagePath,
      ui: ledgerUi,
      settings: readGitSettings,
      trace,
      // After `verified`: push and a pull request, each behind its own approval unless the opt-in setting (confirmed) says otherwise.
      publish: {
        gh,
        cwd: root,
        approvals: stoppablePort(port, stopped),
        repo: () => new GhRepoResolver(gh, root, repoName, vsCodeDefaultHost()).resolveRepo(),
        // The ticket moves to In Review with the PR approval (the sentence is part of it).
        lifecycle: (() => {
          const jira = vsCodeJira(context, (line) => console.log(line));
          return vsCodePublishLifecycle(vsCodeLifecycle(context, jira, sidecar), jira);
        })(),
        settings: () => {
          const p = readPublishSettings();
          return { prTitle: p.prTitle, allowWithoutAsking: effectiveAutoAllow(p.autoAllowSetting, context.globalState.get<boolean>(ACK_KEY) === true) };
        },
      },
      // After the commit: the repo's own typecheck and test commands in the checkout, then the checker. There is no
      // CLI here, so the checker gets the changed files in its prompt (no `checkout`): the J6 read-only path is the
      // headless host's.
      checks: {
        // An end-to-end suite, a simulator or an app build takes its turn on this machine (devagent/pipeline/machineGate.ts); the run says what it waits for
        runner: gatedRunner(journaledRunner(new ProcessCheckRunner(), ticket, () => runJournal()), ticket, (command, behind) => trace(`[jobs-devagent] machine: \`${command}\` waits for the machine, busy with ${behind.join('; ')}`), undefined, () => stopped() !== undefined),
        root,
        commands: (at) => commandsFor(at ?? root),
        readFile: async (rel, at) => {
          try {
            return await readFile(join(at ?? root, rel), 'utf8');
          } catch {
            return undefined;
          }
        },
        ...limits,
      },
    });
    let result: PipelineLocalResult;
    try {
      result = await session.run(input);
    } catch (err) {
      ledger?.stopped(ticket, `The run hit an error: ${err instanceof Error ? err.message : String(err)}`);
      announceStopped(ticket, `The run hit an error: ${err instanceof Error ? err.message : String(err)}`); //
      throw err;
    }
    // Its question was replaced (a re-plan, another repository, adopted work): the run that replaced it carries the row on.
    if (result.kind === 'uncommitted' && result.reason.startsWith(REPLACED_PREFIX)) return result;
    // Stopped from its row: Needs you with Resume, whatever the step it ended at said.
    // F1 (B-01): not when the run already delivered: a Stop that came too late never turns a pushed PR into "Nothing was pushed".
    const stoppedBy = stopped();
    if (stoppedBy && stopStillApplies(result.kind)) {
      ledger?.stopped(ticket, `${stoppedBy}. Nothing more was applied, committed or pushed; the work stays in its worktree. Resume runs it again from where it is.`);
      return result;
    }
    const stop = stopNeedsYou(result);
    if (stop) ledger?.stopped(ticket, stop);
    else ledger?.finishRun(ticket, true);
    if (result.kind === 'delivered') {
      // A pull request is a compaction boundary for the master chat (context/compaction.ts, `ticket-delivered`).
      try {
        masterSession()?.store.noteTicket(input.ticketKey.trim(), 'delivered (PR opened)');
      } catch (err) {
        console.log(`[jobs-context] could not note the delivered ticket: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    announceCompletion(input.ticketKey, result); // after the run: a toast cannot be inside it
    return result;
  };
  // Runs may go side by side on different tickets; the same ticket twice is refused. Budget and the kill switch stay global.
  return (input) =>
    withTicketClaim(pipelineRuns, input.ticketKey, () => withRunKind('dev', () => withCheckOwner(input.ticketKey, () => byItself(input, runOne))).then(
      (r) => (runJournal()?.end(input.ticketKey.trim(), { kind: r.kind, text: resultWords(r as unknown as { kind: string } & Record<string, unknown>) }), r),
      (err: unknown) => {
        runJournal()?.end(input.ticketKey.trim(), { kind: 'error', text: err instanceof Error ? err.message : String(err) });
        throw err;
      },
    ).finally(() => clearItemStop(input.ticketKey, 'dev')), (reason) => {
      void vscode.window.showWarningMessage(`J.O.B.S: ${reason}`);
      return { kind: 'refused', reason };
    });
}
