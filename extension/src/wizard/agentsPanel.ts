// The Agents screen in the editor (`jobs.openAgents`). Wiring only: the page is agentsScreen.ts (the Settings page code with its own groups), the
// messages are answered by agentsCore.ts, the ordinary rows by settingsCore.ts.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { uiOptionsFor } from '../ui/assets.js';
import { navCommand } from '../ui/chrome.js';
import { currentMode } from '../mode/statusBar.js';
import { listUserAgents } from '../roster/agents.js';
import { parseMap, serializeMap, type RosterMap } from '../roster/map.js';
import { handleSettingsMessage } from './settingsCore.js';
import { probeCopilotModels } from './modelChoices.js';
import { VsCodeCopilotPort } from './vscodePorts.js';
import { renderRow, type SettingsExtras } from './settingsHtml.js';
import { buildDefs } from './settingsModel.js';
import { VsCodeSettingsStore } from './settingsPanel.js';
import { newAgentFlow } from '../roster/scaffoldVscode.js';
import { agentsBodyHtml, agentsScreenDefs, buildAgentsHtml, laneRowHtml } from './agentsScreen.js';
import { agentsMapChanged, onAgentChecksChanged, onAgentsMapChanged } from './agentsRedraw.js';
import { agentChecksDeps } from '../agentChecks/hub.js';
import { checkLinesFor, sameCheckLines, type CheckLines } from '../agentChecks/screen.js';
import { handleAgentsMessageSafely, handleAgentsReprobeSafely, inputOf, LANE_KEY, openNewAgent, SLOTS_KEY, type AgentsAnswer, type AgentsPorts, type AgentsState, type NewAgentDeps } from './agentsCore.js';

let activePanel: vscode.WebviewPanel | undefined;

/** What roster/register.ts gives the screen: the routing repos for "New agent", and the roster refresh (map filled, retired defaults migrated) to run as the screen opens. */
export interface AgentsHooks {
  repos(): string[];
  /** Never throws (roster/refresh.ts). */
  refresh(): Promise<void>;
}

/** The refresh is given this long before the screen draws without it (a sidecar that is not up must not hold the screen). */
const REFRESH_WAIT_MS = 4000;

export async function openAgentsPanel(context: vscode.ExtensionContext, hooks: AgentsHooks, section?: string): Promise<void> {
  // `section` (e.g. "autonomy": the Autonomous chip) scrolls the page to that part once it is shown, as the Settings page does.
  const reveal = (p: vscode.WebviewPanel): void => {
    if (section) setTimeout(() => void p.webview.postMessage({ type: 'reveal', id: section }), 150);
  };
  if (activePanel) {
    activePanel.reveal();
    reveal(activePanel);
    return;
  }
  const refreshed = hooks.refresh(); // starts now; the model probe below runs meanwhile
  const defs = buildDefs(context.extension.packageJSON?.contributes?.configuration);
  const store = new VsCodeSettingsStore();
  const mapFile = path.join(context.globalStorageUri.fsPath, 'roster-map.json');
  const agentsDir = path.join(os.homedir(), '.copilot', 'agents');
  const extras: SettingsExtras = {};
  const port = new VsCodeCopilotPort();
  extras.copilotModels = await probeCopilotModels(port);
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([refreshed, new Promise<void>((resolve) => { timer = setTimeout(resolve, REFRESH_WAIT_MS); })]);
  if (timer) clearTimeout(timer);
  const raced = activePanel as vscode.WebviewPanel | undefined; // another open finished while this probe ran
  if (raced) {
    raced.reveal();
    reveal(raced);
    return;
  }
  const readMap = (): RosterMap => parseMap(fs.existsSync(mapFile) ? fs.readFileSync(mapFile, 'utf8') : undefined).map;
  // The amber check lines per step row. Computed asynchronously (the store file is read), kept here, and read by `inputOf` through `ports.checkLines`.
  let checkLines: CheckLines = {};
  const ports: AgentsPorts = {
    checkLines: () => checkLines,
    store,
    readMap,
    writeMap: (m) => {
      fs.mkdirSync(path.dirname(mapFile), { recursive: true });
      fs.writeFileSync(mapFile, serializeMap(m));
      agentsMapChanged(); // F4: the roster manager hears it too (an own agent picked here is integrated: the blanket mirror syncs)
    },
    userAgents: () =>
      listUserAgents(
        { readdir: (d) => { try { return fs.readdirSync(d); } catch { return []; } }, readFile: (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return undefined; } } },
        agentsDir,
        (...p) => path.join(...p),
      ).map((a) => a.name),
    mode: () => currentMode() ?? 'dev',
    extras,
  };
  const state: AgentsState = { pending: new Set() };
  const panel = vscode.window.createWebviewPanel('jobs.agentsScreen', 'J.O.B.S: Agents', vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
  panel.webview.html = buildAgentsHtml(defs, store, uiOptionsFor(panel.webview), extras, inputOf(ports, state));
  reveal(panel);
  let disposed = false;
  // Reads the check results for the steps' resolved (agent, model) and redraws the agents section only when a line changed. Never throws.
  const refreshChecks = async (): Promise<void> => {
    try {
      const next = await checkLinesFor({ mode: ports.mode(), all: store.read(SLOTS_KEY).value, map: readMap() }, agentChecksDeps());
      if (disposed || sameCheckLines(next, checkLines)) return;
      checkLines = next;
      void panel.webview.postMessage({ type: 'section', id: 'agents-body', html: agentsBodyHtml(inputOf(ports, state)) });
    } catch {
      // the check lines are a hint: a failed read draws nothing new
    }
  };
  void refreshChecks();
  const newAgentDeps: NewAgentDeps = { repos: hooks.repos, flow: newAgentFlow };
  const send = (answers: readonly AgentsAnswer[]): void => {
    for (const a of answers) {
      if (a.type === 'newAgent') void openNewAgent(a.slot, newAgentDeps).catch((err: unknown) => console.log(`[jobs-scaffold] New agent failed: ${err instanceof Error ? err.message : String(err)}`));
      else void panel.webview.postMessage(a);
    }
  };
  panel.webview.onDidReceiveMessage(async (message: unknown) => {
    const nav = navCommand(message);
    if (nav) {
      void vscode.commands.executeCommand(nav.command, nav.arg);
      return;
    }
    const type = (message as { type?: unknown } | null)?.type;
    if (type === 'reprobe') return send(await handleAgentsReprobeSafely(ports, state, () => probeCopilotModels(port)));
    if (type === 'slot' || type === 'lane' || type === 'newAgent') {
      send(await handleAgentsMessageSafely(ports, state, message));
      if (type === 'slot') void refreshChecks(); // a new pick is a new key: read the lines again
      return;
    }
    const answer = await handleSettingsMessage(agentsScreenDefs(defs), store, message, extras);
    if (answer) void panel.webview.postMessage(answer);
  });
  const watch = vscode.workspace.onDidChangeConfiguration(async (e) => {
    for (const d of agentsScreenDefs(defs)) if (e.affectsConfiguration(d.key)) void panel.webview.postMessage({ type: 'row', key: d.key, html: renderRow(d, store.read(d.key), undefined, extras) });
    if (e.affectsConfiguration(LANE_KEY)) void panel.webview.postMessage({ type: 'row', key: LANE_KEY, html: laneRowHtml(inputOf(ports, state)) });
    if (e.affectsConfiguration(SLOTS_KEY)) {
      void panel.webview.postMessage({ type: 'section', id: 'agents-body', html: agentsBodyHtml(inputOf(ports, state)) });
      void refreshChecks();
    }
  });
  // M6 item 4: a chat-made per-repo assignment writes the map file; redraw the agents section (the screen's own clicks already re-render).
  const mapWatch = onAgentsMapChanged(() => void panel.webview.postMessage({ type: 'section', id: 'agents-body', html: agentsBodyHtml(inputOf(ports, state)) }));
  // A chat-made assignment changes the resolved (agent, model) and so the key; a `jobs_checkAgent` run (or a baseline refresh) stored new results: read the lines again, redraw when one changed.
  const checksWatch = onAgentChecksChanged(() => void refreshChecks());
  const checksMapWatch = onAgentsMapChanged(() => void refreshChecks());
  const modelsWatch = vscode.lm.onDidChangeChatModels(() => {
    void handleAgentsReprobeSafely(ports, state, () => probeCopilotModels(port)).then(send);
  });
  panel.onDidDispose(() => {
    watch.dispose();
    modelsWatch.dispose();
    mapWatch();
    checksWatch();
    checksMapWatch();
    disposed = true;
    activePanel = undefined;
  });
  activePanel = panel;
}

/** One call from roster/register.ts: the `jobs.openAgents` command (an optional `{ section }` argument scrolls to that part). */
export function registerAgentsScreen(context: vscode.ExtensionContext, hooks: AgentsHooks): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.openAgents', (arg?: { section?: string }) => void openAgentsPanel(context, hooks, typeof arg?.section === 'string' ? arg.section : undefined).catch((err: unknown) => void vscode.window.showWarningMessage(`J.O.B.S: Agents failed: ${err instanceof Error ? err.message : String(err)}`))),
  );
}
