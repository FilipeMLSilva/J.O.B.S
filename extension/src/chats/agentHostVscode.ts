// The VS Code side of the background chats (chats/agentHost.ts): where the agent host listens (its registry entry on disk, owner-only),
// the J.O.B.S tools it serves (its own manifest, run through `vscode.lm.invokeTool`, so every tool keeps its own checks and confirmations), the
// synced agents' plugin when no chat shows it, and the bell when a background session waits for the person.

import { offered } from './agents.js';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { noteTurn, readTurns } from '../budget/turnLog.js';
import { workLedger } from '../cockpit/ledgerHub.js';
import { notifyService } from '../notify/register.js';
import { noteReplacedChat } from './archivedChat.js';
import { settledApprovals } from './switch.js';
import { approvalsOf, BackgroundChats, connectAhp, parseEntry, type PluginRef, type ToolDecl } from './agentHost.js';

let chats: BackgroundChats | undefined;

/** `jobs.dispatch.background` (default on): a dispatched job runs in its chat without opening it. Off: the Chat view route (the chat opens). */
export const backgroundDispatchOn = (): boolean => vscode.workspace.getConfiguration('jobs.dispatch').get<boolean>('background', true) !== false;

const alive = (pid: number | undefined): boolean => {
  if (pid === undefined) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** VS Code's user data folder (`.../Code`), from this extension's global storage (`.../Code/User/globalStorage/<id>`). */
const userDataOf = (context: vscode.ExtensionContext): string => path.resolve(context.globalStorageUri.fsPath, '..', '..', '..');

/** The background chats, only when this window already holds some (never starts the connection). */
export const heldBackgroundChats = (): BackgroundChats | undefined => chats;

export function backgroundChats(context: vscode.ExtensionContext): BackgroundChats {
  if (chats) return chats;
  const userData = userDataOf(context);
  const manifest = ((context.extension.packageJSON as { contributes?: { languageModelTools?: { name: string; toolReferenceName?: string; displayName?: string; modelDescription?: string; inputSchema?: Record<string, unknown> }[] } }).contributes?.languageModelTools ?? []).filter((t) => t.name.startsWith('jobs_'));
  const byRef = new Map(manifest.map((t) => [t.toolReferenceName ?? t.name, t.name]));
  const decls: ToolDecl[] = manifest.map((t) => ({ name: t.toolReferenceName ?? t.name, ...(t.displayName ? { title: t.displayName } : {}), description: t.modelDescription ?? t.displayName ?? t.name, inputSchema: t.inputSchema ?? { type: 'object', properties: {} } }));
  chats = new BackgroundChats({
    connect: async () => {
      const dir = path.join(userData, 'agent-host', 'local-endpoint', 'entries');
      const names = await fs.readdir(dir).catch(() => [] as string[]);
      for (const n of names.filter((x) => x.endsWith('.json'))) {
        const ep = parseEntry(await fs.readFile(path.join(dir, n), 'utf8').catch(() => ''));
        if (ep && alive(ep.pid)) return connectAhp(ep);
      }
      throw new Error('no agent host is running for this VS Code');
    },
    tools: () => {
      const cfg = vscode.workspace.getConfiguration('jobs');
      return offered(decls, { aws: cfg.get<boolean>('aws.enabled', false), itsm: cfg.get<boolean>('itsm.enabled', true) && !!cfg.get<string>('servicenow.url', '').trim() });
    },
    replaced: (title, oldUri) => noteReplacedChat(title, oldUri),
    // The chats J.O.B.S opens start on Allow all unless `jobs.dispatch.chatApprovals` says otherwise
    approvalsSettled: settledApprovals(context.globalState),
    approvals: () => approvalsOf(vscode.workspace.getConfiguration('jobs.dispatch').get<string>('chatApprovals', 'allowAll')),
    invoke: async (name, input, signal) => {
      const id = byRef.get(name);
      if (!id) return { ok: false, text: `${name} is not a J.O.B.S tool.` };
      const cts = new vscode.CancellationTokenSource();
      signal?.addEventListener('abort', () => cts.cancel(), { once: true });
      try {
        const r = await vscode.lm.invokeTool(id, { input, toolInvocationToken: undefined }, cts.token);
        return { ok: true, text: r.content.map((p) => (p instanceof vscode.LanguageModelTextPart ? p.value : '')).filter(Boolean).join('\n') };
      } catch (err) {
        return { ok: false, text: err instanceof Error ? err.message : String(err) };
      } finally {
        cts.dispose();
      }
    },
    // Only when no chat of this window shows the plugin: the synced folder whose J.O.B.S agents were written last.
    pluginRef: async (): Promise<PluginRef | undefined> => {
      const root = path.join(userData, 'agentPlugins');
      let best: { at: number; suffix: string; nonce: string } | undefined;
      for (const d of await fs.readdir(root).catch(() => [] as string[])) {
        const m = /^vscode-synced-customization-(agent-host-copilotcli-\d+)$/.exec(d);
        if (!m) continue;
        for (const nonce of await fs.readdir(path.join(root, d)).catch(() => [] as string[])) {
          const st = await fs.stat(path.join(root, d, nonce, 'agents', 'jobs-dev.agent.md')).catch(() => undefined);
          if (st && (!best || st.mtimeMs > best.at)) best = { at: st.mtimeMs, suffix: m[1]!, nonce };
        }
      }
      return best ? { type: 'plugin', id: `vscode-synced-customization:/${best.suffix}`, uri: `vscode-synced-customization:/${best.suffix}`, name: 'VS Code Synced Data', nonce: best.nonce, enablement: [{ kind: 'global', enabled: true }] } : undefined;
    },
    // The window's folder; with none, a J.O.B.S folder of its own (the pipeline finds the repository itself, jobs.routing.repos).
    workingDirectory: async (title) => {
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
      if (folder) return folder.toString();
      const dir = path.join(os.homedir(), '.copilot', 'jobs', 'chats', title.replace(/[^A-Za-z0-9._-]+/g, '-').toLowerCase());
      await fs.mkdir(dir, { recursive: true }).catch(() => undefined);
      return vscode.Uri.file(dir).toString();
    },
    clientInfo: { name: 'J.O.B.S', version: String((context.extension.packageJSON as { version?: string }).version ?? '0') },
    adoptable: (title) => workLedger()?.list().some((r) => r.chat === title && (r.status === 'running' || r.status === 'waiting')) === true,
    needsInput: (title) =>
      void notifyService()?.raise({ type: 'followup', tone: 'needs_you', item: title, title, text: `${title} is waiting for you in its chat (a question or a confirmation).`, target: { command: 'jobs.openItemChat', args: { title }, kind: 'pipeline', item: title } }),
    trace: (line) => console.log(line),
    turnLog: { note: (line) => noteTurn(context.globalStorageUri.fsPath, line), read: () => readTurns(context.globalStorageUri.fsPath) },
  });
  context.subscriptions.push({ dispose: () => (chats?.dispose(), (chats = undefined)) });
  // After a reload, the chats the earlier window served get J.O.B.S back as their client (once the work list is loaded)
  const later = setTimeout(() => void chats?.readopt(), 4_000);
  context.subscriptions.push({ dispose: () => clearTimeout(later) });
  return chats;
}
