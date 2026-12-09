// The `vscode` side of the master session: builds the store and the session, hands the chat its port, keeps the status bar
// readout (item 9) and registers the compaction commands. Never imported by a test.

import * as vscode from 'vscode';
import { creditsSummary } from '../budget/index.js';
import { fetchPromptTemplate } from './prompts.js';
import type { SidecarManager } from '../sidecarManager.js';
import { getDecideEngine } from '../decide/panel.js';
import { isAutonomous, skipState } from '../autonomy/state.js';
import { AUTONOMY_SWITCHES, SKIP_LABEL } from '../autonomy/perGate.js';
import { readContextMaxChars } from '../live/settings.js';
import { selectConcreteModel } from '../modelSelection.js';
import { countOrEstimate, resolveCapTokens } from './cap.js';
import { nodeStatePort, nodeTranscripts } from './nodePort.js';
import { composeSession } from './compose.js';
import { sidecarRoleAsk } from '../models/ask.js';
import { vsCodeBudgetSettings } from '../budget/vscodePorts.js';
import { sidecarLearnPort } from './learnPort.js';
import { COMPACTION_TRIGGERS, type CompactionTrigger } from './types.js';
import type { ContextReadout } from './indicator.js';
import { tunable } from '../resilience/tunables.js';
import { contributeReload } from '../live/reloadVscode.js';
import { MasterSession, type CreditsReadout, type SessionDeps } from './session.js';
import { MasterStore } from './store.js';
import { contextReadout, ItemSessions } from './itemSessions.js';

export { contextReadout };
import type { Compactor } from './compaction.js';
import { resolveCompactor } from './chatCommands.js';
import { CONTEXT_TEMPLATE_ID } from './template.js';

let session: MasterSession | undefined;

const isTrigger = (v: unknown): v is CompactionTrigger => typeof v === 'string' && (COMPACTION_TRIGGERS as readonly string[]).includes(v);
const triggerOf = (arg: unknown): CompactionTrigger | undefined => (arg && typeof arg === 'object' && isTrigger((arg as { trigger?: unknown }).trigger) ? (arg as { trigger: CompactionTrigger }).trigger : undefined);

function registerContextCommands(context: vscode.ExtensionContext, s: MasterSession, compactor: Compactor, byChat: ReadonlyMap<string, Compactor>): void {
  const tell = (markdown: string): void => void vscode.window.showInformationMessage(markdown.replace(/[*_`#]/g, '').slice(0, 400));
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.context.compact', async (arg?: unknown) => {
      const c = resolveCompactor(compactor, byChat, arg);
      if (!c.ok) return tell(c.message);
      const trigger = triggerOf(arg);
      const r = trigger ? await c.compactor.accept(trigger) : await c.compactor.manual();
      tell(r.markdown);
      refreshStatusBar?.();
    }),
    vscode.commands.registerCommand('jobs.context.decline', async (arg?: unknown) => {
      const c = resolveCompactor(compactor, byChat, arg);
      if (!c.ok) return tell(c.message);
      const trigger = triggerOf(arg);
      if (trigger) await c.compactor.decline(trigger);
      tell(trigger === 'topic-shift' ? 'Staying in this chat. I will not ask again about a new topic in this session.' : trigger ? 'Not compacting. I will not ask again for this reason in this session.' : 'Nothing to decline.');
      refreshStatusBar?.();
    }),
    vscode.commands.registerCommand('jobs.context.undoCompaction', async (arg?: unknown) => {
      const c = resolveCompactor(compactor, byChat, arg);
      if (!c.ok) return tell(c.message);
      const r = await c.compactor.undo();
      tell(r.markdown);
      refreshStatusBar?.();
    }),
    vscode.commands.registerCommand('jobs.context.show', () => vscode.commands.executeCommand('jobs.openChat', '/context ')),
  );
  void s;
}

let refreshStatusBar: (() => void) | undefined;

/** Item 9, after M-3: there is no status bar item any more (the cockpit's top bar reads the chat). This keeps the cap fresh
 * for the cockpit and Home: refreshed on a timer, on a turn end and when the model list or the context settings change. */
function registerContextStatusBar(context: vscode.ExtensionContext, s: MasterSession): void {
  // The meter describes the chat that last took a turn (the one the cockpit's top bar reads), not the window's base session.
  const current = (): MasterSession => activeSession() ?? s;
  const refresh = (): void => void current().refreshCap().then(undefined, undefined);
  refreshStatusBar = refresh;
  refresh();
  // The model list or `jobs.chat.model` changed, so the cap's model is looked up again before the meter is drawn.
  contributeReload({
    contextBar: {
      refresh: () => {
        lmCache = undefined;
        refresh();
      },
    },
  });
  const timer = setInterval(refresh, 15_000);
  context.subscriptions.push(
    { dispose: () => clearInterval(timer) },
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('jobs.context') || e.affectsConfiguration('jobs.budget')) refresh();
    }),
  );
}

/** The one master session of this window, once `registerContext` has run. */
export function masterSession(): MasterSession | undefined {
  return session;
}

let lmCache: { at: number; model: vscode.LanguageModelChat | undefined } | undefined;
async function currentModel(): Promise<vscode.LanguageModelChat | undefined> {
  if (lmCache && Date.now() - lmCache.at < 60_000) return lmCache.model;
  let model: vscode.LanguageModelChat | undefined;
  try {
    model = (await selectConcreteModel())?.model;
  } catch {
    model = undefined;
  }
  lmCache = { at: Date.now(), model };
  return model;
}

/** The real token count (`LanguageModelChat.countTokens`); chars/4 only when it is missing (engines ^1.90) or throws. */
async function countTokens(text: string): Promise<number> {
  return countOrEstimate(await currentModel(), text);
}

/** min(the model's `maxInputTokens`, `jobs.context.maxTokens`); 0 for the setting means the model's limit alone. */
async function capTokens(): Promise<number | undefined> {
  return resolveCapTokens(vscode.workspace.getConfiguration('jobs.context').get<number>('maxTokens', 100000), (await currentModel())?.maxInputTokens);
}

function credits(): CreditsReadout | undefined {
  try {
    return creditsSummary();
  } catch {
    return undefined;
  }
}

const itemSessions = new ItemSessions<MasterSession>(() => refreshStatusBar?.()); // the meter follows the chat that now takes the turn

/**
 * Stage U4: the session of ONE item's chat (a `Dev - ABC-1` chat, a `Review - PR-12` chat, an ad-hoc chat). The master chat is retired:
 * every chat runs the same mechanism (state, rolling summary, compaction, the survival template, learning, the decision log), each in its
 * OWN state file, scoped to its item. The handoff registry (which handoffs exist) stays in the window's base session.
 */
export function itemSession(key: string): MasterSession | undefined {
  return itemSessions.get(key);
}

/** The session of the chat that last took a turn, else the window's base session: what the top bar's context readout describes. */
export function activeSession(): MasterSession | undefined {
  return itemSessions.active(session);
}

export function registerContext(context: vscode.ExtensionContext, sidecar: SidecarManager): MasterSession {
  if (session) return session;
  const storagePath = context.globalStorageUri.fsPath;
  const store = new MasterStore(nodeStatePort(storagePath));
  const sessionDeps = (st: MasterStore, chatKey?: string): SessionDeps => ({
    store: st,
    ...(chatKey ? { chatKey } : {}),
    now: () => Date.now(),
    template: () => fetchPromptTemplate(sidecar, CONTEXT_TEMPLATE_ID),
    credits,
    capTokens,
    countTokens,
    running: async () => (await sidecar.request<{ runningCount?: number }>('control/status', {})).runningCount ?? 0,
    autonomous: () => isAutonomous(),
    trusted: () => {
      const sk = skipState();
      return { on: AUTONOMY_SWITCHES.filter((g) => sk[g]).map((g) => SKIP_LABEL[g]), off: AUTONOMY_SWITCHES.filter((g) => !sk[g]).map((g) => SKIP_LABEL[g]) };
    },
    pending: () => {
      try {
        return getDecideEngine(context, sidecar).waitingOnMe.map((p) => ({ id: p.id, kind: p.kind, text: `${p.ticketId}: ${p.payload.question}`.slice(0, 200), at: p.raisedAt }));
      } catch {
        return undefined;
      }
    },
    trace: (line) => console.log(line),
    onTurnEnd: () => refreshStatusBar?.(), // Stage L: the meter follows the turn, not only the 15 s timer
  });
  session = new MasterSession(sessionDeps(store));
  const cfg = (section: string, key: string, dflt: boolean): boolean => vscode.workspace.getConfiguration(section).get<boolean>(key, dflt);
  const composePorts = {
    ask: sidecarRoleAsk(sidecar, { storagePath, budget: () => vsCodeBudgetSettings.read(), maxContextChars: readContextMaxChars }),
    learn: sidecarLearnPort(sidecar, {
      storagePath,
      enabled: () => cfg('jobs.learn', 'enabled', true),
      repo: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      now: () => Date.now(),
      log: (m) => console.log(m),
    }),
    prefs: { propose: () => cfg('jobs.context', 'proposeCompaction', true), auto: () => cfg('jobs.context', 'autoCompact', true) },
    transcripts: nodeTranscripts(storagePath),
    templates: async () => {
      const [brief, report] = await Promise.all([fetchPromptTemplate(sidecar, 'handoff-brief'), fetchPromptTemplate(sidecar, 'handoff-report')]);
      return brief && report ? { brief, report } : undefined;
    },
  };
  const compactor = composeSession(session, composePorts);
  // each item chat keeps its OWN compactor under its key (item sessions live as long as the window: there is no dispose); the buttons it draws carry that key
  const compactors = new Map<string, Compactor>();
  itemSessions.setFactory((key) => {
    const sess = new MasterSession(sessionDeps(new MasterStore(nodeStatePort(storagePath, key)), key));
    compactors.set(key, composeSession(sess, composePorts));
    sess.activate(String(Date.now()));
    return sess;
  });
  session.activate(String(Date.now()));
  registerContextCommands(context, session, compactor, compactors);
  registerContextStatusBar(context, session);
  return session;
}
