// The editor side of "click = focus + its chat" (stage U4): the one ChatSwitcher of this window, `jobs.openItemChat`, and the capture
// hooks the @jobs participant and the J.O.B.S LM tools call. Never imported by a test (needs `vscode`); the logic is switch.ts.
//
//   jobs.openItemChat {role: dev|po|review, key, repo?, number?, goal?, focusOnly?, beside?}
//       A plain call switches to the item's chat if it has one, otherwise creates it once (`jobs.openHandoff`). `focusOnly` never creates.
//   jobs.openItemChat {title}   an item whose chat has its own name (ad-hoc work: `Ad-Hoc #3`, also after a promotion): switch only; such a chat is
//       started by the person in Copilot Chat, so there is nothing to create.

import * as vscode from 'vscode';
import { resilience } from '../resilience/report.js';
import { chatTitle } from '../handoff/chat.js';
import type { HandoffRole } from '../context/types.js';
import { ChatSwitcher, MementoChatStore, type SwitchOutcome } from './switch.js';
import { archivedTitles, archivedUris, newestTitled, readSessions, wrongLinks, type SessionInfo } from './sessionState.js';
import { agentSessionIdOf, noteReplacedChat, readAgentSessionMeta } from './archivedChat.js';
import { backgroundChats, heldBackgroundChats } from './agentHostVscode.js';
import { sessionDataDirOf } from '../budget/chatCredits.js';
import { workLedger } from '../cockpit/ledgerHub.js';
import { notifyService } from '../notify/register.js';
import { MergedReviewArchiver, type SnapEvent, type SnapPr } from './mergedArchive.js';
import { ADHOC_TITLE_RE } from './adhocNames.js';
import { preferSession } from './sessionIdentity.js';
import { adhocNames } from './adhocNamesVscode.js';
import * as nodePath from 'node:path';

let switcher: ChatSwitcher | undefined;

/** The session recorded on the newest handoff whose chat has this title (set by lmtools/register.ts, which has the handoff store). */
let handoffSessionLookup: (title: string) => string | undefined = () => undefined;
export function setHandoffSessionLookup(fn: (title: string) => string | undefined): void {
  handoffSessionLookup = fn;
}
/** The session a title's handoff recorded, if any: switching and archiving use it before the title's own record. */
export function handoffSessionOf(title: string): string | undefined {
  try {
    return handoffSessionLookup(title);
  } catch {
    return undefined;
  }
}

/** `jobs.chat.switchTarget`: the Chat view unless the person chose an editor beside the cockpit (caveat 6). */
export function chatSwitchTarget(): 'chat-view' | 'side-editor' {
  return vscode.workspace.getConfiguration('jobs.chat').get<string>('switchTarget', 'chat-view') === 'side-editor' ? 'side-editor' : 'chat-view';
}

export function chatSwitcher(): ChatSwitcher | undefined {
  return switcher;
}

/** Records the session of the chat a request or a tool call came from, under the chat's title (see `ChatSwitcher.capture` for when it is
 *  refused). True when the chat is now filed under that title. A no-op before registration or without a token. */
export function captureChat(title: string | undefined, token: unknown, opts: { needExpected?: boolean } = {}): boolean {
  if (!switcher || !title) return false;
  try {
    return switcher.capture(title, token, opts);
  } catch (err) {
    console.log(`[jobs-chats] capture failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

// ---- what VS Code knows about the sessions (titles, archived): read-only, see sessionState.ts -----------------------------------------

let sessions: SessionInfo[] | undefined;
let dbPath: string | undefined;

/** The sessions as last read (undefined: not read yet, or not readable here). */
export function sessionsNow(): readonly SessionInfo[] | undefined {
  return sessions;
}

/** The session VS Code knows by this resource, if it does. */
export function sessionOf(uri: string | undefined): SessionInfo | undefined {
  return uri ? sessions?.find((s) => s.resource === uri) : undefined;
}

async function refreshSessions(): Promise<readonly SessionInfo[] | undefined> {
  if (!dbPath) return undefined;
  const read = await readSessions(dbPath);
  if (read) sessions = read;
  return read;
}

/** Ad-hoc work whose chat the person archived without promoting it is put away (it leaves Running). */
function closeArchivedAdhoc(): void {
  const L = workLedger();
  const sw = switcher;
  if (!L || !sw || !sessions) return;
  const archived = archivedUris(sessions);
  for (const r of L.list()) {
    if (r.kind !== 'adhoc' || r.key || r.status === 'done' || r.status === 'failed' || !r.chat) continue;
    const uri = sw.uriOf(r.chat);
    if (uri && archived.has(uri) && L.closeAdhoc(r.id, 'its chat was archived without a promotion to a ticket')) console.log(`[jobs-chats] ${r.chat}: its chat was archived, so the ad-hoc work left Running`);
  }
}

/** a review running in a chat the person archived (stopped, put away) ends: it leaves Running; the next click opens a new chat. */
function closeArchivedReviews(): void {
  const L = workLedger();
  if (!L || !sessions) return;
  const running = L.list().filter((r) => r.kind === 'agent' && r.agent === 'review' && r.status === 'running' && !r.responded);
  const titleOf = (r: (typeof running)[number]): string | undefined => (r.key ? chatTitle('reviewer', r.key) : r.number !== undefined ? chatTitle('reviewer', `PR-${r.number}`) : undefined);
  const gone = archivedTitles(running.map(titleOf).filter((t): t is string => !!t), sessions);
  for (const r of running) {
    const t = titleOf(r);
    if (!t || !gone.has(t)) continue;
    L.finishDispatch(r.id, 'Its chat was archived, so the review stopped. Review in chat opens a new chat.', false);
    console.log(`[jobs-chats] ${t}: its chat was archived, so its review left Running`);
  }
}

const ARCHIVE = 'agentSession.archive';
let mergedArchiver: MergedReviewArchiver | undefined;

/**
 * The feed's new events: a ticket whose review chat J.O.B.S opened is merged (no pull request of it still open): that chat is archived,
 * the review leaves the cockpit, and one notification says so. Never throws.
 */
export function archiveMergedReviews(events: readonly SnapEvent[], prs: readonly SnapPr[]): void {
  const sw = switcher;
  if (!sw) return;
  mergedArchiver ??= new MergedReviewArchiver({
    chatTitle: (key) => chatTitle('reviewer', key),
    chatUri: (title) => switcher?.uriOf(title),
    sessionUri: (_key, title) => preferSession(handoffSessionOf(title), switcher?.uriOf(title)),
    archived: async (uri) => {
      await refreshSessions();
      return sessionOf(uri)?.archived;
    },
    // VS Code's sessions list action, named by resource like its unarchive (`$mid` 25 marks that argument).
    archive: async (uri) => {
      if (!(await vscode.commands.getCommands(true)).includes(ARCHIVE)) return false;
      await vscode.commands.executeCommand(ARCHIVE, { $mid: 25, session: { resource: vscode.Uri.parse(uri) } });
      sessions = sessions?.map((s) => (s.resource === uri ? { ...s, archived: true } : s));
      return true;
    },
    closeReview: (key) => {
      const L = workLedger();
      const r = L?.openReview(key);
      if (!L || !r) return;
      if (r.status === 'running') L.finishDispatch(r.id, 'Merged: the review is over and its chat was archived.', true);
      L.respond(r.id);
    },
    notify: ({ key, chat, archived }) =>
      notifyService()?.raise({
        type: 'merged',
        item: key,
        title: key,
        tone: 'good_news',
        text: archived ? `${key} was merged: its review chat ${chat} was archived.` : `${key} was merged. Its review chat ${chat} could not be archived by J.O.B.S; archive it from the chat list.`,
      }),
    trace: (line) => console.log(line),
  });
  void mergedArchiver.onEvents(events, prs);
}

/** Whether a title is ad-hoc work: `Ad-Hoc #n` until registration wires the renamed names in (2026-10-27). */
let isAdhocTitle: (title: string) => boolean = (t) => ADHOC_TITLE_RE.test(t);

/** Once per window: drop the links the old capture filed under the wrong item (sessionState.ts `wrongLinks`). */
function repairLinks(): void {
  const sw = switcher;
  if (!sw || !sessions) return;
  for (const w of wrongLinks(sw.records(), sessions, isAdhocTitle)) {
    sw.forget(w.title);
    console.log(`[jobs-chats] ${w.title}: its chat link was dropped (${w.why}); the next click opens its own chat`);
  }
}

const ROLE: Record<string, HandoffRole> = { dev: 'dev-writer', po: 'po-refiner', review: 'reviewer' };
const UNARCHIVE = 'agentSession.unarchive';

export function registerChatSwitch(context: vscode.ExtensionContext): ChatSwitcher {
  if (switcher) return switcher;
  // A chat tab is an input that is none of the known TabInput classes (its class name is minified, so it cannot be matched by name); its label is the session title.
  const known = [vscode.TabInputText, vscode.TabInputTextDiff, vscode.TabInputCustom, vscode.TabInputWebview, vscode.TabInputNotebook, vscode.TabInputNotebookDiff, vscode.TabInputTerminal];
  const isChatTab = (t: vscode.Tab): boolean => t.input !== undefined && !known.some((k) => t.input instanceof k);
  const chatLabels = (): string[] => vscode.window.tabGroups.all.flatMap((g) => g.tabs.filter(isChatTab).map((t) => t.label));
  isAdhocTitle = (t) => adhocNames(context).isAdhoc(t);
  switcher = new ChatSwitcher(new MementoChatStore(context.globalState), {
    exec: (command, ...args) => Promise.resolve(vscode.commands.executeCommand(command, ...args)),
    commands: () => Promise.resolve(vscode.commands.getCommands(true)),
    parseUri: (text) => vscode.Uri.parse(text),
    openBeside: async (uri) => void (await vscode.commands.executeCommand('vscode.open', uri as vscode.Uri, { viewColumn: vscode.ViewColumn.Beside })),
    openLink: async (link) => vscode.env.openExternal(vscode.Uri.parse(link)),
    focusOpen: async (uri) => void (await vscode.commands.executeCommand('vscode.open', uri as vscode.Uri)),
    sessionArchived: async (uri) => {
      // An agent-host chat keeps the flag in its own database,
      // which the sessions list did not always show. It is unarchived through the agent host; only when that fails is it treated as archived
      // (a new chat opens and is given its conversation).
      const meta = agentSessionIdOf(uri) ? readAgentSessionMeta(sessionDataDirOf(context.globalStorageUri.fsPath), uri) : undefined;
      if (meta?.archived) return !(await backgroundChats(context).unarchive(uri).catch(() => false));
      await refreshSessions();
      return sessionOf(uri)?.archived;
    },
    replaced: (title, oldUri) => noteReplacedChat(title, oldUri),
    titleSession: async (title, since) => {
      await refreshSessions();
      const s = newestTitled(sessions ?? [], title, since);
      return s ? { uri: s.resource, archived: s.archived } : undefined;
    },
    // VS Code's sessions list action; its argument names the session by resource (`$mid` 25 is VS Code's marker for that argument).
    unarchive: async (uri) => {
      if (!(await vscode.commands.getCommands(true)).includes(UNARCHIVE)) return false;
      await vscode.commands.executeCommand(UNARCHIVE, { $mid: 25, session: { resource: vscode.Uri.parse(uri) } });
      sessions = sessions?.map((s) => (s.resource === uri ? { ...s, archived: false } : s));
      return true;
    },
    tabLabels: chatLabels,
    activateTab: async (label) => {
      for (const g of vscode.window.tabGroups.all) {
        const i = g.tabs.findIndex((t) => t.label === label);
        if (i < 0) continue;
        await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');
        for (let n = 1; n < g.viewColumn; n++) await vscode.commands.executeCommand('workbench.action.focusNextGroup');
        await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', i);
        return true;
      }
      return false;
    },
    currentChatTitle: () => vscode.window.tabGroups.activeTabGroup.activeTab?.label,
    toast: async (message, ...buttons) => vscode.window.showWarningMessage(`J.O.B.S: ${message}`, ...buttons),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    trace: (line) => console.log(line),
    report: (stage, sample) => resilience.report({ kind: 'model_fallback', outcome: 'gave-up', attempts: 1, subject: 'chat-switch', via: 'none', stage, sample }),
  });
  // The workspace's own state database (`<workspaceStorage>/<id>/state.vscdb`, the parent of this extension's workspace storage).
  dbPath = context.storageUri ? nodePath.join(nodePath.dirname(context.storageUri.fsPath), 'state.vscdb') : undefined;
  let repaired = false;
  const tick = (): void =>
    void refreshSessions().then((s) => {
      if (!s) return;
      if (!repaired) {
        repaired = true;
        repairLinks();
      }
      closeArchivedAdhoc();
      closeArchivedReviews();
    }, () => undefined);
  tick();
  const timer = setInterval(tick, 60_000);
  context.subscriptions.push(
    { dispose: () => clearInterval(timer) },
    vscode.window.onDidChangeWindowState((w) => w.focused && tick()),
    // The item's chat is archived (it can be unarchived from the sessions list); its title when it was
    vscode.commands.registerCommand('jobs.archiveItemChat', async (arg?: { title?: string }): Promise<string | undefined> => {
      const t = arg?.title?.trim();
      const uri = t ? handoffSessionOf(t) : undefined;
      if (!t || !uri) return undefined;
      return (await backgroundChats(context).archive(uri).catch(() => false)) ? t : undefined;
    }),
    vscode.commands.registerCommand('jobs.openItemChat', async (arg?: { role?: string; key?: string; repo?: string; number?: number; goal?: string; focusOnly?: boolean; title?: string }): Promise<SwitchOutcome | unknown> => {
      if (typeof arg?.title === 'string' && arg.title.trim()) {
        const t = arg.title.trim();
        const uri = handoffSessionOf(t);
        const shown = await switcher!.focus(t, { focusOnly: true, target: chatSwitchTarget(), ...(uri ? { uri } : {}) });
        if (shown.ok) void heldBackgroundChats()?.handOver(t).catch(() => false);
        return shown;
      }
      const role = ROLE[arg?.role ?? ''];
      const key = arg?.key;
      if (!role || !key) return { ok: false, how: 'none', title: '', message: 'jobs.openItemChat needs a role (dev, po, review) and a key.' };
      const title = chatTitle(role, key);
      const target = chatSwitchTarget();
      const uri = handoffSessionOf(title);
      const out = await switcher!.focus(title, { focusOnly: true, target, ...(uri ? { uri } : {}) });
      // The person opened it from the cockpit: a follow J.O.B.S serves in the background ends, so the chat asks them itself
      if (out.ok) void heldBackgroundChats()?.handOver(title).catch(() => false);
      if (out.ok || arg?.focusOnly) return out;
      // No chat yet: `jobs.openHandoff` creates it once (under the same per-title lock) and the first @jobs turn or tool call records its Uri.
      // A pull request's repo and number make a Review handoff; unless the role asked for is Dev (MY pull request), which stays Dev.
      const review = arg?.repo && arg.number && arg.role !== 'dev';
      return vscode.commands.executeCommand('jobs.openHandoff', review ? { repo: arg.repo, number: arg.number, key } : { role: arg?.role, key, ...(arg?.goal ? { goal: arg.goal } : arg?.repo && arg.number ? { goal: `${arg.repo}#${arg.number}` } : {}) });
    }),
  );
  return switcher;
}
