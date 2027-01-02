// E7: the only automations file that imports `vscode`. Wires the engine to the
// editor: the quick-pick UI, the approval popup, the notices, the timer, the
// two commands and the inbox-driven events. Never imported by a test.

import { criteriaForReview } from '../acceptance/acceptanceVscode.js';
import * as vscode from 'vscode';
import { suspendedReason } from '../autonomy/state.js';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { vsCodeBudgetSettings } from '../budget/vscodePorts.js';
import { getBudgetHub } from '../budget/hub.js';
import type { DegradedMonitor } from '../degraded/monitor.js';
import { inboxFilters, inboxShared, inboxSources } from '../inbox/panel.js';
import { notifyIncidentReportReady } from '../incident/panel.js';
import { GuardedRunner } from '../live/allowList.js';
import { readContextMaxChars } from '../live/settings.js';
import type { LmToolDeps } from '../lmtools/core.js';
import { NoPoster, quietReviewUi } from '../lmtools/review.js';
import { ReviewEngine } from '../review/engine.js';
import { GhPrDiff, GhReviewPoster } from '../review/ghReview.js';
import type { SidecarManager } from '../sidecarManager.js';
import { NodeCommandRunner } from '../wizard/nodePorts.js';
import { JobsExecutor, JobsGuard, SidecarIncident } from './adapters.js';
import { AutomationEngine, TICK_MS } from './engine.js';
import { InboxEventWatcher } from './events.js';
import type { InboxSnapshot } from '../inbox/types.js';
import { acceptanceRuntime } from '../acceptance/acceptanceVscode.js';
import { LEASE_HEARTBEAT_MS } from '../devagent/pipeline/runLease.js';
import { actOf, NOT_YET } from '../flows/act.js';
import type { FlowsDesk } from '../flows/pageHost.js';
import { wireBackground } from '../flows/backgroundVscode.js';
import { eventKey, FlowRunner } from '../flows/runner.js';
import { flowWrites } from '../flows/writePorts.js';
import { engineReviewDrafter } from '../viewers/reviewDrafter.js';
import { thereOf, writeOf } from '../flows/writes.js';
import type { StepDef } from '../flows/types.js';
import { RunStore } from '../flows/runs.js';
import { FlowShelf } from '../flows/shelf.js';
import { settledOf, type WorkPort } from '../flows/act.js';
import type { Facts } from '../flows/facts.js';
import type { Given } from '../flows/state.js';
import { stepDef } from '../flows/steps.js';
import type { Recipe } from './model.js';
import { ticketKeyOfPr } from '../viewers/prActions.js';
import type { ActionDef } from './actions.js';
import { FileStore } from './fileStore.js';
import { AutomationManager, type AutomationUi, type PickItem } from './manager.js';
import { FileOutput } from './outputs.js';
import type { ApprovalRequest, AutomationPorts } from './ports.js';
import { reviewResearchFor } from '../research/researchVscode.js';
import { askButtons, askPick, askText } from '../cockpit/pageAskVscode.js';

const EVENT_POLL_MS = 15 * 60_000;

/** The approval popup. A writing behaviour never runs without an explicit "Approve" here, whatever started it. */
export async function askApproval(req: ApprovalRequest): Promise<boolean> {
  const how = { schedule: 'on its schedule', 'catch-up': 'as a catch-up of a missed run', event: 'because of an event', manual: 'because you chose Run now' }[req.reason];
  const choice = await askButtons(`J.O.B.S Automations wants to run "${req.recipeName}" ${how}.`, ['Approve'], {
    detail: `${req.label}\n\nThis behaviour writes. It will not run unless you approve it now.`,
  });
  return choice === 'Approve';
}

function vsCodeUi(context: vscode.ExtensionContext, recipesPath: string): AutomationUi {
  return {
    pick: <T>(title: string, items: PickItem<T>[]): Promise<T | undefined> => askPick(title, items),
    input: (title, opts) => askText(title, { ...(opts.value ? { value: opts.value } : {}), ...(opts.placeHolder ? { placeholder: opts.placeHolder } : {}), ...(opts.validate ? { validate: opts.validate } : {}) }),
    async confirm(message, action) {
      return (await askButtons(message, [action])) === action;
    },
    info: (m) => void vscode.window.showInformationMessage(m),
    warn: (m) => void vscode.window.showWarningMessage(m),
    async saveText(suggestedName, content) {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri;
      const defaultUri = root ? vscode.Uri.joinPath(root, '.github', 'workflows', suggestedName) : vscode.Uri.file(path.join(context.globalStorageUri.fsPath, suggestedName));
      const target = await vscode.window.showSaveDialog({ defaultUri, filters: { 'GitHub workflow': ['yml', 'yaml'] }, title: 'Save the GitHub workflow' });
      if (!target) return undefined;
      await fs.mkdir(path.dirname(target.fsPath), { recursive: true });
      await fs.writeFile(target.fsPath, content, 'utf8');
      return target.fsPath;
    },
    async openRecipesFile() {
      await vscode.window.showTextDocument(vscode.Uri.file(recipesPath));
    },
    async showText(_title, markdown) {
      const doc = await vscode.workspace.openTextDocument({ content: markdown, language: 'markdown' });
      await vscode.window.showTextDocument(doc, { preview: true });
    },
  };
}

let desk: FlowsDesk | undefined;
/** The flows as this window runs them, for the cockpit's page. */
export const flowsDesk = (): FlowsDesk | undefined => desk;

/** What only the cockpit can do for a flow: the functions behind its buttons, and what its queue knows. */
export interface FlowsCockpit {
  work: WorkPort;
  facts(about: Given): Facts | undefined;
  /** Why this work does not begin yet: as many tickets are under way as the person allows. */
  place(work: string, about: Given): string | undefined;
}
let cockpit: FlowsCockpit | undefined;
export const flowsWorkWith = (c: FlowsCockpit): void => void (cockpit = c);
const STARTING = 'J.O.B.S is still starting';

export function registerAutomations(
  context: vscode.ExtensionContext,
  sidecar: SidecarManager,
  getDegraded: () => DegradedMonitor | undefined,
): AutomationEngine {
  const storagePath = context.globalStorageUri.fsPath;
  const store = new FileStore(storagePath);
  const workspaceRoot = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const sources = () => {
    const s = inboxSources();
    if (!s) throw new Error('the inbox is not ready yet');
    return s;
  };
  const lm: LmToolDeps = {
    sidecar,
    degraded: getDegraded,
    storagePath,
    workspaceRoot,
    budget: () => vsCodeBudgetSettings.read(),
    maxContextChars: readContextMaxChars,
    reviewDraft: (target) =>
      new ReviewEngine({
        sidecar,
        degraded: getDegraded,
        criteria: criteriaForReview,
        ui: quietReviewUi,
        storagePath,
        tickets: sources().tickets,
        diffs: new GhPrDiff(new GuardedRunner(new NodeCommandRunner()), workspaceRoot()),
        poster: new NoPoster(),
        budget: () => vsCodeBudgetSettings.read(),
        maxContextChars: readContextMaxChars,
        // The same review research as the Review dispatch.
        research: reviewResearchFor(sidecar, storagePath, (l) => console.log(l)),
      }).review(target),
    inboxRefresh: () => sources().inbox.refresh({ interactive: false }),
    trace: (line) => console.log(line),
  };
  const now = () => Date.now();
  const notice = {
    info: (m: string) => void vscode.window.showInformationMessage(m),
    warn: (m: string) => void vscode.window.showWarningMessage(m),
    error: (m: string) => void vscode.window.showErrorMessage(m),
  };
  let n = 0;
  const ports: AutomationPorts = {
    now,
    store,
    approval: { request: askApproval },
    executor: new JobsExecutor({ lm, sidecar, now, runCommand: (c) => Promise.resolve(vscode.commands.executeCommand(c)) }),
    guard: new JobsGuard({ sidecar, storagePath, degraded: getDegraded, budget: () => vsCodeBudgetSettings.read() }),
    output: new FileOutput(store.dataDir, now, notice),
    notice,
    incident: new SidecarIncident(sidecar, storagePath, (p) => void notifyIncidentReportReady(context, p)),
    timer: {
      every(ms, fn) {
        const t = setInterval(fn, ms);
        return () => clearInterval(t);
      },
    },
    newRunId: () => `auto-${now().toString(36)}-${++n}`,
  };
  const engine = new AutomationEngine(ports);

  // The flows, beside the recipes: same clock, same events, same functions.
  let seen: InboxSnapshot | undefined;
  const reviewDraft = lm.reviewDraft;
  const ticketOf = async (pr: string): Promise<string | undefined> => {
    const at = seen ?? (await sources().inbox.refresh({ interactive: false }));
    const row = at.result?.groups.flatMap((g) => g.prs).find((x) => `${x.repo}#${x.number}` === pr);
    return row && ticketKeyOfPr(row.title, '');
  };
  const work: WorkPort = {
    begin: async (...a) => cockpit?.work.begin(...a) ?? { ok: false, why: STARTING },
    stands: async (...a) => cockpit?.work.stands(...a),
  };
  const step = actOf({
    reads: ports.executor,
    tell: ports.output,
    review: (t) => reviewDraft(t),
    ticketOf,
    work,
    write: (def, values, at) => writeOf(writes)(def, values, at),
    checkTicket: (key) => {
      const a = acceptanceRuntime();
      if (!a) throw new Error('J.O.B.S is still starting.');
      return a.doubleCheck(key);
    },
  });
  const shelf = new FlowShelf(storagePath, now, NOT_YET);
  // what a flow writes has its own file and its own guard; nothing in this folder writes
  const writes = flowWrites({
    drafter: () => {
      const gh = new GuardedRunner(new NodeCommandRunner());
      return engineReviewDrafter({ sidecar, degraded: getDegraded, storagePath, tickets: sources().tickets, diffs: new GhPrDiff(gh, workspaceRoot()), poster: new GhReviewPoster(gh, workspaceRoot()) });
    },
    jira: () => inboxShared()?.jira,
    cwd: workspaceRoot,
    ticketOf,
    madeMine: async (ticket) => {
      for (const f of await shelf.all()) await store.claim(eventKey('on.ticket-assigned', f.id, ticket));
    },
  });
  const runs = new RunStore(storagePath, `${process.pid}-${now().toString(36)}`, now);
  const hold = async (def: StepDef): Promise<string | undefined> => (await ports.guard.killSwitch()) ?? ports.guard.degraded() ?? (def.spends ? await ports.guard.budget({ costsModelCall: true } as ActionDef) : undefined);
  const flows = new FlowRunner({
    catalogue: stepDef,
    shelf,
    runs,
    claim: (key) => store.claim(key),
    act: step,
    there: thereOf(writes),
    settled: settledOf({ work }),
    facts: async (about) => cockpit?.facts(about),
    hold: async (def, about) => (await hold(def)) ?? (def.outside && def.id !== 'do.flow' && !cockpit ? `${STARTING}.` : cockpit?.place(def.id, about)),
    now,
    beat: (fn) => ports.timer.every(LEASE_HEARTBEAT_MS, fn),
    notice: (text) => notice.warn(`J.O.B.S: ${text}`),
    log: (line) => console.log(`[jobs-flows] ${line}`),
    paused: () => suspendedReason() !== undefined,
  });
  desk = { old: engine, shelf, runs, runner: flows, notYet: NOT_YET, tell: async (x, key, run) => void (await ports.output.deliver({ id: 'development', name: `Your flow, ${key}`, output: { type: x.use === 'tell.inbox' ? 'inbox' : 'notification' } } as Recipe, { text: `${key}: ${x.text}` }, run)), cost: (def) => ((k) => (k ? getBudgetHub()?.estimate(k, '').text : undefined))(({ 'do.review-draft': 'review', 'review.read': 'review', 'dev.research': 'start', 'refine.research': 'refine', 'do.address': 'address', 'do.fix': 'checks' } as const)[def.id as 'do.fix']), tryOut: { read: (def, values, flow) => step(def, values, { run: 'try', step: 'try', flow, about: {} }), hold, now } };
  const manager = new AutomationManager({ engine, ui: vsCodeUi(context, store.recipesPath), now, recentRuns: (l) => store.recentRuns(l) });

  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.automations', () => {
      manager.open().catch((err: unknown) => notice.error(`J.O.B.S: Automations failed. ${err instanceof Error ? err.message : String(err)}`));
    }),
    vscode.commands.registerCommand('jobs.exportAutomationWorkflow', () => {
      manager.exportWorkflow().catch((err: unknown) => notice.error(`J.O.B.S: the export failed. ${err instanceof Error ? err.message : String(err)}`));
    }),
    { dispose: () => engine.stop() },
  );

  // PR-opened and ticket-assigned events come from the inbox, polled only while an active recipe listens.
  const watcher = new InboxEventWatcher();
  const poll = setInterval(() => {
    void (async () => {
      const wants = engine.list().some((r) => !r.paused && r.trigger.type === 'event' && r.trigger.event !== 'editorOpened') || (await flows.listens());
      if (!wants) return;
      const snapshot = await sources().inbox.refresh({ interactive: false });
      const fresh = watcher.observe(snapshot);
      seen = snapshot;
      const title = new Map(snapshot.result?.groups.flatMap((g) => [...g.prs.map((x) => [`${x.repo}#${x.number}`, x.title] as const), ...g.tickets.map((x) => [x.key, x.summary] as const)]));
      for (const pr of fresh.prs) await flows.onEvent({ use: 'on.pr-opened', given: { pr, title: title.get(pr) ?? '' } });
      for (const ticket of fresh.tickets) await flows.onEvent({ use: 'on.ticket-assigned', given: { ticket, title: title.get(ticket) ?? '' } });
      for (const key of fresh.prs) await engine.onEvent('prOpened', key);
      for (const key of fresh.tickets) await engine.onEvent('ticketAssigned', key);
    })().catch((err: unknown) => console.log(`[jobs-automations] event poll failed - ${err instanceof Error ? err.message : String(err)}`));
  }, EVENT_POLL_MS);
  context.subscriptions.push({ dispose: () => clearInterval(poll) });
  const look = (): void => void flows.tick().catch((err: unknown) => console.log(`[jobs-flows] ${err instanceof Error ? err.message : String(err)}`));

  // In the editor, recipes run only while VS Code is open: start the clock now. The first tick is the catch-up.
  if (vscode.workspace.getConfiguration('jobs.automations').get<boolean>('enabled', true)) {
    look();
    void flows.onEvent({ use: 'on.editor-opened' }).catch((err: unknown) => console.log(`[jobs-flows] ${err instanceof Error ? err.message : String(err)}`));
    const stopLooking = ports.timer.every(TICK_MS, look);
    context.subscriptions.push({ dispose: stopLooking });
    desk.changed = wireBackground(context, shelf, inboxFilters, (line) => console.log(`[jobs-flows] ${line}`));
    engine.start().catch((err: unknown) => notice.error(`J.O.B.S: Automations could not start. ${err instanceof Error ? err.message : String(err)}`));
  }
  return engine;
}
