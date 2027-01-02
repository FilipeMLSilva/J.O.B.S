// Production wiring for `J.O.B.S: Promote to ticket` and `J.O.B.S: Re-key
// ticket` (the design notes C11). Builds the real (Node/vscode-backed) ports
// and hands them to the vscode-free AdHocEngine. Never imported by a test,
// same split as live/panel.ts vs live/runEngine.ts.

import { forTicket, projectMap } from '../projects/projects.js';
import * as vscode from 'vscode';
import { OneTicket } from './oneTicket.js';
import { configuredRepo } from '../live/liveSettingsVscode.js';
import { vsCodeBudgetSettings } from '../budget/vscodePorts.js';
import { readContextMaxChars, readGitSettings, readPublishSettings } from '../live/settings.js';
import type { DegradedMonitor } from '../degraded/monitor.js';
import { masterSession } from '../context/register.js';
import { workLedger } from '../cockpit/ledgerHub.js';
import { inboxShared } from '../inbox/panel.js';
import { notifyIncidentReportReady } from '../incident/panel.js';
import { GuardedRunner } from '../live/allowList.js';
import { vsCodeDefaultHost } from '../githubHostVscode.js';
import { GhRepoResolver } from '../live/ticketSource.js';
import type { SidecarManager } from '../sidecarManager.js';
import { NodeCommandRunner } from '../wizard/nodePorts.js';
import { AdHocEngine, type AdHocUi, type PromotionDecision, type SuggestedTicket } from './engine.js';
import { CheckoutRepoResolver, GitWorkspace, LocalGitInspector } from './git.js';
import { ADHOC_METHODS, buildAdHocHandlers } from './handlers.js';
import { GhPullRequests } from './pullRequests.js';
import { intentOfAdhoc, vsCodeWorkDir } from './workRepoVscode.js';
import { PromotionTickets } from './tickets.js';
import { lifecycleNow } from '../jira/lifecycleVscode.js';
import { fromConfirm } from '../viewers/approvals.js';
import { PoHandoff } from '../viewers/handoff.js';
import { PortViewerJira } from '../viewers/jira.js';
import { sidecarModelAsk } from '../viewers/modelAsk.js';
import { sidecarBreakage } from '../viewers/services.js';
import { JiraTicketFinder } from '../viewers/ticketFinder.js';
import { join } from 'node:path';
import { closeOut } from './closeout.js';
import { checkTimeoutMs, ProcessCheckRunner, resolveRepoCommands, runConfiguredChecks } from '../devagent/pipeline/checks.js';
import { docsApprovalTitle, docsForRepo, type DocsCost } from '../devagent/pipeline/docsStep.js';
import { buildDocsClosing } from '../devagent/pipeline/docsWiring.js';
import { docsTicketHooks } from '../devagent/pipeline/docsTicketVscode.js';
import { PipelineGit } from '../devagent/pipeline/gitOps.js';
import { renderCommitMessage } from '../devagent/pipeline/messages.js';
import type { DevAgentUi } from '../devagent/engine.js';
import { jiraWrites } from '../jira/writeFunnel.js';
import { askButtons, askPick, askText, type AskItem } from '../cockpit/pageAskVscode.js';

class VsCodeAdHocUi implements AdHocUi {
  constructor(private readonly context: vscode.ExtensionContext) {}

  askTitle(defaultTitle: string): Promise<string | undefined> {
    return askText('J.O.B.S: Promote to ticket', { prompt: 'What is this work called? It becomes the pull request title.', value: defaultTitle });
  }

  async pickPromotionOption(decision: PromotionDecision): Promise<1 | 2 | 3 | undefined> {
    const items = decision.options.map((option, index) => ({
      label: `${index + 1}. ${option.label}`,
      description: `${Math.round(option.confidence * 100)}%${option.recommended ? ' · recommended' : ''}`,
      value: (index + 1) as 1 | 2 | 3,
    }));
    return askPick('J.O.B.S: Promote to ticket', items, { placeholder: decision.question });
  }

  askTicketKey(purpose: 'link' | 'created' | 'rekey'): Promise<string | undefined> {
    const prompt =
      purpose === 'link'
        ? 'Key of the existing ticket (for example ABC-123)'
        : purpose === 'created'
          ? 'Key of the ticket you just created in Jira (for example ABC-123)'
          : 'The real ticket key to re-key to (for example ABC-123)';
    return askText('', { prompt });
  }

  async pickSuggestion(list: readonly SuggestedTicket[]): Promise<{ key: string } | { other: 'link' | 'create' } | undefined> {
    // The separator between the suggestions and the two other answers is gone (the ask's list has none); the order stays.
    const items: AskItem<{ key: string } | { other: 'link' | 'create' }>[] = [
      ...list.map((t) => ({ label: `${t.key}  ${t.title}`, ...(t.status ? { description: t.status } : {}), ...(t.reason ? { detail: t.reason } : {}), value: { key: t.key } })),
      { label: 'Link to Jira ticket', description: 'you give the key', value: { other: 'link' } },
      { label: 'Create new one', description: 'J.O.B.S creates it in Jira', value: { other: 'create' } },
    ];
    return askPick('J.O.B.S: Promote to ticket', items, {
      placeholder: list.length ? 'Existing tickets that may be this work' : 'No existing ticket matches this work. Link one by key, or create a new one.',
    });
  }

  withProgress<T>(title: string, task: (report: (message: string) => void) => Promise<T>): Promise<T> {
    return Promise.resolve(
      vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: false }, (progress) =>
        task((message) => progress.report({ message })),
      ),
    );
  }

  info(message: string, action?: { label: string; run: () => void }): void {
    void vscode.window.showInformationMessage(message, ...(action ? [action.label] : [])).then((picked) => {
      if (action && picked === action.label) action.run();
    });
  }

  warn(message: string): void {
    void vscode.window.showWarningMessage(message);
  }

  error(message: string): void {
    void vscode.window.showErrorMessage(message);
  }

  incidentReady(reportPath: string): void {
    void notifyIncidentReportReady(this.context, reportPath);
  }

  openUrl(url: string): void {
    void vscode.env.openExternal(vscode.Uri.parse(url));
  }
}

/** Registers `jobs.promoteToTicket` and `jobs.rekeyTicket`, and attaches the
 * sidecar->extension handlers an ad-hoc run calls back into. */
/** What `jobs_adhocCreateTicket` writes (lmtools/core.ts `AdhocTicketInput`). */
export interface AdhocTicket {
  /** Assign it to the person (default yes). */
  assignToMe?: boolean;
  /** Active sprint and In Progress (default yes). */
  startNow?: boolean;
  project?: string;
  title: string;
  story: string;
  why?: string;
  what: string[];
  criteria: string[];
  edgeCases: string[];
}

const oneTicket = new OneTicket();
let ticketMaker: ((adhocId: string, t: AdhocTicket) => Promise<{ key: string; project: string; criteria?: string; jira?: string } | { error: string }>) | undefined;

/**
 * Creates ONE ticket for a Dev chat's ad-hoc work and makes the work that ticket (the cockpit's Promote > "Create new one", from the chat).
 * Undefined until the ad-hoc work is registered in this window.
 */
export function adhocTicketMaker(): typeof ticketMaker {
  const make = ticketMaker;
  return make && ((id, t) => oneTicket.run(id, () => workLedger()?.get(id)?.key, () => make(id, t)));
}

/** What was done in one ad-hoc item (its chat's messages, its branch's commits, files and diff), for a PO draft started from it. Each part best effort. */
export interface AdhocWorkRead {
  title?: string;
  messages: string[];
  commits: string[];
  files: string[];
  diff?: string;
}

let workReader: ((adhocId: string) => Promise<AdhocWorkRead | undefined>) | undefined;

/** Reads an ad-hoc item's work (read-only: the chat's record and git log / diff). Undefined until the ad-hoc work is registered in this window. */
export function adhocWorkReader(): typeof workReader {
  return workReader;
}

export function registerAdHoc(
  context: vscode.ExtensionContext,
  sidecar: SidecarManager,
  getDegraded: () => DegradedMonitor | undefined,
): AdHocEngine {
  const runner = new GuardedRunner(new NodeCommandRunner());
  const firstFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  let workFolder: string | undefined;
  const cwd = (): string | undefined => workFolder ?? firstFolder;
  const workspace = new GitWorkspace(runner, cwd);
  const prs = new GhPullRequests(runner, cwd);
  const inspector = new LocalGitInspector(runner, cwd, (repo) => workspace.defaultBranch(repo));
  const storagePath = context.globalStorageUri.fsPath;
  const trace = (line: string): void => console.log(line);

  /**
   */
  const startInJira = async (key: string): Promise<void> => {
    const ledger = workLedger();
    const say = (line: string): void => ledger?.logRun(key, `[jobs-jira] ${line}`);
    const runId = `adhoc-start-${Date.now().toString(36)}`;
    const jira = inboxShared()?.jira;
    const boardId = Number(vscode.workspace.getConfiguration('jobs').get<number | string>('jira.boardId', 0));
    const sprintWriter = jira ? jiraWrites(jira) : undefined;
    if (jira?.activeSprints && sprintWriter?.moveToSprint && Number.isInteger(boardId) && boardId > 0) {
      try {
        const sprint = (await jira.activeSprints(boardId))[0];
        if (sprint) {
          await sprintWriter.moveToSprint(sprint.id, [key], { runId });
          say(`${key} is in the active sprint ${sprint.name}`);
        } else say(`the board has no active sprint, so ${key} stays where it is`);
      } catch (err) {
        say(`${key} could not be put in the active sprint: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else say(`no board is set (jobs.jira.boardId), so ${key} was not put in a sprint`);
    const life = lifecycleNow();
    if (!life) return say(`Jira is not connected, so ${key} was not moved to In Progress`);
    const out = await life.start(key, runId).catch((err: unknown) => ({ status: 'error' as const, message: err instanceof Error ? err.message : String(err) }));
    say(out.status === 'moved' ? `${key} moved to ${out.transition.name}` : out.message);
  };

  const acceptanceFieldSetting = (): string | undefined => vscode.workspace.getConfiguration('jobs').get<string>('jira.acceptanceCriteriaField');
  const tickets = (): PromotionTickets | undefined => {
    const shared = inboxShared();
    if (!shared) return undefined;
    // The person chose "Create new one": that choice is the approval of the one write (traced as approved, never shown again).
    const approvals = fromConfirm({ confirm: async () => true, trace });
    const handoff = new PoHandoff({ sidecar, storagePath, approvals, jira: new PortViewerJira(shared.jira, acceptanceFieldSetting), trace, breakage: sidecarBreakage(sidecar, storagePath) });
    return new PromotionTickets({
      finder: new JiraTicketFinder(shared.jira),
      ask: sidecarModelAsk(sidecar, { storagePath, budget: () => vsCodeBudgetSettings.read(), maxContextChars: readContextMaxChars }),
      handoff,
      projectKey: () => vscode.workspace.getConfiguration('jobs').get<string>('jira.projectKey', '').trim() || undefined,
      // The diff and the person's messages in the chat too, so the ticket says why the work exists (each best effort).
      facts: async (work) => ({
        subjects: (await inspector.commits(work.repo, work.branch)).map((l) => l.replace(/^[0-9a-f]{4,40}\s+/, '')),
        files: await inspector.diffFiles(work.repo, work.branch),
        diff: await inspector.diffContent(work.repo, work.branch).catch(() => ''),
        intent: await intentOfAdhoc(context, work.adhocId).catch(() => []),
      }),
      trace,
    });
  };

  // A PO draft started from this ad-hoc work reads what was done in it (the same facts Create new one reads), so its suggestions draw on that work.
  workReader = async (adhocId) => {
    const rec = workLedger()?.get(adhocId);
    if (!rec || rec.kind !== 'adhoc') return undefined;
    const repo = rec.promotion?.repo ?? rec.repo;
    const branch = rec.promotion?.branch ?? rec.branch;
    const git = repo && branch && branch !== 'HEAD';
    const [messages, commits, files, diff] = await Promise.all([
      intentOfAdhoc(context, adhocId).catch(() => [] as string[]),
      git ? inspector.commits(repo, branch).then((l) => l.map((c) => c.replace(/^[0-9a-f]{4,40}\s+/, ''))).catch(() => [] as string[]) : Promise.resolve([] as string[]),
      git ? inspector.diffFiles(repo, branch).catch(() => [] as string[]) : Promise.resolve([] as string[]),
      git ? inspector.diffContent(repo, branch).catch(() => '') : Promise.resolve(''),
    ]);
    return { ...(rec.title ? { title: rec.title } : {}), messages, commits, files, ...(diff ? { diff } : {}) };
  };

  // The same hand-off as "Create new one", for a ticket the chat wrote with the person; the chat tool's card is the approval.
  ticketMaker = async (adhocId, t) => {
    const shared = inboxShared();
    if (!shared) return { error: 'Jira is not connected yet, so no ticket was created. Check the Jira settings, then try again.' };
    const project = t.project || vscode.workspace.getConfiguration('jobs').get<string>('jira.projectKey', '').trim().toUpperCase() || projectMap()?.jiraProjectKeys()[0];
    if (!project) return { error: 'No Jira project is known: name project (like ACME), or set jobs.jira.projectKey. No ticket was created.' };
    const approvals = fromConfirm({ confirm: async () => true, trace });
    const handoff = new PoHandoff({ sidecar, storagePath, approvals, jira: new PortViewerJira(shared.jira, acceptanceFieldSetting), trace, breakage: sidecarBreakage(sidecar, storagePath) });
    const made = await forTicket(project, () =>
      handoff.createTicket(project, { title: t.title, story: t.story, criteria: t.criteria, ...(t.why ? { why: t.why } : {}), ...(t.what.length ? { what: t.what } : {}), ...(t.edgeCases.length ? { edgeCases: t.edgeCases } : {}) }, { byPerson: true }),
    );
    if (made.status !== 'created' || !('key' in made)) return { error: 'message' in made ? made.message : 'The ticket was not created.' };
    const ledger = workLedger();
    if (ledger?.get(adhocId)?.kind === 'adhoc') ledger.promote(adhocId, { key: made.key, assignee: inboxShared()?.feedView().board?.me ?? '' });
    masterSession()?.noteAdhocLinked(made.key);
    trace(`[jobs-adhoc] created ${made.key} in ${project} from the chat of ${adhocId}`);
    const criteria = 'criteria' in made && made.criteria ? (made.criteria.in === 'field' ? `in the field ${made.criteria.field}` : `in the description (${made.criteria.why})`) : undefined;
    // The ticket follows the work: assigned to the person, in the active sprint, In Progress (each step said in Activity; a failure never undoes the create)
    const said: string[] = [];
    if (t.assignToMe !== false) {
      try {
        const me = (await shared.jira.myself()).name;
        await jiraWrites(shared.jira).assign!(made.key, me, { runId: `adhoc-assign-${Date.now().toString(36)}` });
        said.push(`assigned to ${me}`);
        ledger?.logRun(made.key, `[jobs-jira] ${made.key} assigned to ${me}`);
      } catch (err) {
        said.push(`not assigned (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    if (t.startNow !== false) {
      await startInJira(made.key);
      said.push('put in the active sprint and moved to In Progress where the board allows (see its Activity)');
    }
    return { key: made.key, project, ...(criteria ? { criteria } : {}), ...(said.length ? { jira: said.join('; ') } : {}) };
  };

  const docsTickets = docsTicketHooks(sidecar, context.globalStorageUri.fsPath, trace);
  const closeout = async (input: { dir: string | undefined; key: string; repo: string; branch: string; base: string }) => {
    const dir = input.dir ?? cwd();
    if (!dir) return { ok: false as const, reason: 'No folder holds the work, so nothing was pushed.' };
    const storagePath = context.globalStorageUri.fsPath;
    const git = new PipelineGit(new NodeCommandRunner(), dir);
    return closeOut(input.key, {
      uncommitted: () => git.statusPaths(),
      checks: async () => {
        const cmds = await resolveRepoCommands({
          repo: input.repo,
          profileDirs: [join(storagePath, 'repos')],
          checksConfig: vscode.workspace.getConfiguration('jobs.checks').get('repos'),
          probe: async () => (await sidecar.request<{ probe?: { buildCommand?: string | null; testCommand?: string | null } }>('route/probe', { repo: input.repo, path: dir })).probe,
        });
        const res = await runConfiguredChecks(cmds, dir, new ProcessCheckRunner(), checkTimeoutMs(), { trace });
        return res.ok ? { ok: true as const, text: res.text } : { ok: false as const, detail: res.failure?.detail ?? res.text };
      },
      changed: () => inspector.diffFiles(input.repo, input.branch),
      docs: (scope) =>
        docsForRepo({
          key: input.key,
          git,
          root: dir,
          docs: buildDocsClosing({ sidecar, storagePath, budget: () => vsCodeBudgetSettings.read(), maxContextChars: readContextMaxChars }),
          ui: {} as DevAgentUi,
          sidecar,
          storagePath,
          commitMessage: renderCommitMessage(readGitSettings().commitMessage, input.key, 'Update docs for the touched files'),
          commit: true,
          trace,
          scope,
          confirm: async (cost: DocsCost) =>
            (await askButtons(
              docsApprovalTitle(cost),
              ['Update docs'],
              { detail: `${cost.files.slice(0, 12).join(', ')}${cost.files.length > 12 ? `, and ${cost.files.length - 12} more` : ''}\n\nThe documentation is part of the change: ${input.key} is pushed and its pull request opens only with it up to date. ${cost.modelRequests} model request(s), ${cost.inputChars.toLocaleString('en-US')} characters. The documents are committed on ${input.branch} on their own.` },
            )) === 'Update docs',
        }),
      suggestDocsTicket: () => docsTickets.suggest([{ repo: input.repo, root: dir }], input.key),
    });
  };

  const engine: AdHocEngine = new AdHocEngine({
    closeout,
    sidecar,
    degraded: getDegraded,
    ui: new VsCodeAdHocUi(context),
    storagePath: context.globalStorageUri.fsPath,
    git: workspace,
    repos: new CheckoutRepoResolver(runner, cwd, new GhRepoResolver(runner, cwd, configuredRepo, vsCodeDefaultHost())),
    prs,
    runner,
    cwd: firstFolder,
    workDir: vsCodeWorkDir(context, runner, (dir) => {
      workFolder = dir;
    }),
    hold: {
      promoted: (p, adhocId) => {
        const ledger = workLedger();
        if (!ledger) return;
        if (!ledger.holdPromotion(p.key, p) && adhocId) {
          // Not linked through onLinked (an older answer): the ad-hoc record becomes the ticket's here.
          ledger.promote(adhocId, { key: p.key, assignee: inboxShared()?.feedView().board?.me ?? '' });
          ledger.holdPromotion(p.key, p);
        }
      },
      starting: (p) => {
        workLedger()?.startPromotion(p.key);
        void startInJira(p.key);
      },
      progress: (key, message) => workLedger()?.noteLine(key, `[jobs-adhoc] ${message}`),
      finished: (key, result) => {
        const ledger = workLedger();
        if (!ledger) return;
        if (result.kind === 'resolved' && result.status === 'verified') {
          ledger.noteLine(key, `[jobs-adhoc] pull request opened as a draft${result.prUrl ? `: ${result.prUrl}` : ''}`);
          ledger.finishRun(key, true);
        } else if (result.kind === 'resolved' || result.kind === 'error') {
          ledger.logRun(key, `[jobs-adhoc] ${result.kind === 'error' ? result.message : `the run ended: ${result.status}`}`);
          ledger.finishRun(key, false);
        } else if (result.kind === 'refused') {
          ledger.logRun(key, `[jobs-adhoc] ${result.reason}`);
          ledger.finishRun(key, false);
        }
      },
    },
    tickets: {
      suggest: async (work) => {
        const port = tickets();
        if (!port) throw new Error('Jira is not connected yet');
        return port.suggest(work);
      },
      create: async (work) => tickets()?.create(work) ?? { error: 'Jira is not connected yet, so no ticket was created. Check the Jira settings, then try again.' },
    },
    budget: () => vsCodeBudgetSettings.read(),
    maxContextChars: readContextMaxChars,
    branchPattern: () => readGitSettings().branchPattern,
    prTitle: () => readPublishSettings().prTitle,
    // Like the pipeline host, an ad-hoc run that opened a pull request is a delivered ticket for the master chat.
    onDelivered: (key) => masterSession()?.store.noteTicket(key, 'delivered (PR opened)'),
    // D3: ad-hoc work linked with a real ticket is a change of work (a strong topic-shift signal).
    onLinked: (key, adhocId) => {
      masterSession()?.noteAdhocLinked(key);
      const ledger = workLedger();
      const named = adhocId ? ledger?.get(adhocId) : undefined;
      const adhoc = named?.kind === 'adhoc' && !named.key ? named : ledger?.activeAdhoc();
      if (ledger && adhoc) ledger.promote(adhoc.id, { key, assignee: inboxShared()?.feedView().board?.me ?? '' });
    },
  });

  const handlers = buildAdHocHandlers({
    git: inspector,
    prs,
    isActive: () => engine.running,
    runId: () => engine.runId,
    progress: (message) => engine.progress(message),
  });
  for (const method of ADHOC_METHODS) {
    sidecar.onSidecarRequest(method, handlers[method]);
  }

  const report = (what: string) => (err: unknown) => {
    console.log(`[jobs-adhoc] ${what} failed — ${err instanceof Error ? err.message : String(err)}`);
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.promoteToTicket', (arg?: { adhocId?: string }) => {
      const adhocId = typeof arg?.adhocId === 'string' ? arg.adhocId : undefined;
      const id = adhocId ?? workLedger()?.activeAdhoc()?.id;
      const promote = (): ReturnType<typeof engine.promote> => engine.promote({ adhocId });
      (id ? oneTicket.run(id, () => undefined, promote) : promote()).then((r) => ('error' in r ? void vscode.window.showInformationMessage(`J.O.B.S: ${r.error}`) : undefined)).catch(report('promote to ticket'));
    }),
    vscode.commands.registerCommand('jobs.rekeyTicket', () => {
      engine.rekey().catch(report('re-key ticket'));
    }),
    vscode.commands.registerCommand('jobs.adhoc.resumePromotion', async (arg?: { key?: string }) => {
      const key = arg?.key?.toUpperCase();
      const p = key ? workLedger()?.promotionOf(key) : undefined;
      if (!key || !p) return { ok: false, message: 'There is no promotion waiting for this ticket.' };
      const out = await engine.resume({ key, ...p });
      return out.kind === 'refused' ? { ok: false, message: out.reason } : { ok: true };
    }),
    vscode.commands.registerCommand('jobs.adhoc.leavePromotion', (arg?: { key?: string }) => {
      const key = arg?.key?.toUpperCase();
      return { ok: !!key && workLedger()?.leavePromotion(key) === true };
    }),
  );
  return engine;
}
