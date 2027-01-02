// E8: the only chat file that imports `vscode`. Registers the `@jobs` chat participant
// (declared in package.json `contributes.chatParticipants`) and `jobs.openChat`, which the
// sidebar button runs. Never imported by a test.

import { iconFiles } from '../ui/icons.js';
import { getModelServices } from '../models/register.js';
import { fetchChatTemplate } from '../expose/core.js';
import * as vscode from 'vscode';
import { aiStream } from '../pace/ai.js';
import { BriefingEngine, DEFAULT_WINDOW_MS } from '../briefing/engine.js';
import { vsCodeBudgetSettings } from '../budget/vscodePorts.js';
import { creditHook } from '../budget/credits.js';
import type { DegradedMonitor } from '../degraded/monitor.js';
import { getDecideEngine } from '../decide/panel.js';
import { noteToolTrace } from '../learn/hub.js';
import { readContextMaxChars } from '../live/settings.js';
import type { SidecarManager } from '../sidecarManager.js';
import { describeChoice, isAutoModel } from '../modelChoice.js';
import { rememberModel, selectConcreteModel } from '../modelSelection.js';
import { sessionLog } from '../lmtools/session.js';
import { DISPATCH_ONLY_TOOLS } from '../lmtools/core.js';
import { itemSession, masterSession } from '../context/register.js';
import { hashText } from '../context/session.js';
import { sessionUriOf } from '../chats/switch.js';
import { participantTurns } from '../chats/toolChat.js';
import { workLedger } from '../cockpit/ledgerHub.js';
import { captureChat, chatSwitcher } from '../chats/switchVscode.js';
import { identityOfToken, recordHandoffSession } from '../chats/sessionIdentity.js';
import { adhocNames } from '../chats/adhocNamesVscode.js';
import { freshenRegularCheckout } from '../devagent/pipeline/freshenVscode.js';
import { chatTitle } from '../handoff/chat.js';
import { CHAT_PARTICIPANT_ID, followUpsFor, handleChat, summarizeBriefing, type ChatDeps, type ChatModelPart, type ChatModelPort, type ChatTurn, type HistoryTurn } from './core.js';

interface TurnMeta extends Record<string, unknown> {
  command?: string;
  mode?: string;
  /** Item 12: the handoff a dedicated chat is on. Later turns read it back from `ChatContext.history` (lab probe, 1.141: it round-trips). */
  handoffId?: string;
}

function toMessages(turns: ChatTurn[]): vscode.LanguageModelChatMessage[] {
  return turns.map((t) => {
    if (t.role === 'assistant') {
      const parts: (vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart)[] = [];
      if (t.text) parts.push(new vscode.LanguageModelTextPart(t.text));
      for (const c of t.toolCalls ?? []) parts.push(new vscode.LanguageModelToolCallPart(c.callId, c.name, c.input));
      return vscode.LanguageModelChatMessage.Assistant(parts);
    }
    const parts: (vscode.LanguageModelTextPart | vscode.LanguageModelToolResultPart)[] = [];
    if (t.text) parts.push(new vscode.LanguageModelTextPart(t.text));
    for (const r of t.toolResults ?? []) parts.push(new vscode.LanguageModelToolResultPart(r.callId, [new vscode.LanguageModelTextPart(r.text)]));
    return vscode.LanguageModelChatMessage.User(parts);
  });
}

/** F3: this participant's earlier turns of the session as plain text. The host already keeps only @jobs's own turns; the id check is a second guard. */
function toHistory(history: ReadonlyArray<vscode.ChatRequestTurn | vscode.ChatResponseTurn>): HistoryTurn[] {
  const out: HistoryTurn[] = [];
  for (const turn of history) {
    if (turn.participant !== CHAT_PARTICIPANT_ID) continue;
    if (turn instanceof vscode.ChatRequestTurn) {
      out.push({ role: 'user', text: `${turn.command ? `/${turn.command} ` : ''}${turn.prompt}`.trim() });
    } else {
      const text = turn.response.map((p) => (p instanceof vscode.ChatResponseMarkdownPart ? p.value.value : '')).join('');
      const handoffId = (turn.result?.metadata as { handoffId?: unknown } | undefined)?.handoffId;
      out.push({ role: 'assistant', text, ...(typeof handoffId === 'string' ? { handoffId } : {}) });
    }
  }
  return out;
}

function modelPort(model: vscode.LanguageModelChat, token: vscode.CancellationToken): ChatModelPort {
  return {
    auto: isAutoModel(model),
    id: model.id,
    // Absent on a VS Code without `countTokens` (engines ^1.90): countCall then uses chars/4.
    ...(typeof (model as { countTokens?: unknown }).countTokens === 'function' ? { countTokens: (text: string) => Promise.resolve(model.countTokens(text)) } : {}),
    async send(turns, tools) {
      const stream = await aiStream(async () => {
        const response = await model.sendRequest(
          toMessages(turns),
          { tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })), justification: 'J.O.B.S answers your question in Copilot Chat.' },
          token,
        );
        return response.stream;
      });
      return (async function* (): AsyncGenerator<ChatModelPart> {
        for await (const part of stream) {
          if (part instanceof vscode.LanguageModelTextPart) yield { kind: 'text', text: part.value };
          else if (part instanceof vscode.LanguageModelToolCallPart) yield { kind: 'toolCall', callId: part.callId, name: part.name, input: (part.input ?? {}) as Record<string, unknown> };
        }
      })();
    },
  };
}

export function registerChat(context: vscode.ExtensionContext, sidecar: SidecarManager, getDegraded: () => DegradedMonitor | undefined): void {
  const storagePath = context.globalStorageUri.fsPath;
  const briefings = new BriefingEngine(sidecar);

  // The sidebar button. `workbench.action.chat.open` takes a query; `isPartialQuery` leaves it in the
  // box for the person to finish. If this host does not know it, say how to open the chat by hand.
  context.subscriptions.push(
    // Home's chat cards pass the slash command to prefill (`/run `); nothing else is ever sent.
    vscode.commands.registerCommand('jobs.openChat', async (slash?: unknown) => {
      const query = typeof slash === 'string' && /^\/[a-z]+ $/.test(slash) ? `@jobs ${slash}` : '@jobs ';
      try {
        await vscode.commands.executeCommand('workbench.action.chat.open', { query, isPartialQuery: true });
      } catch {
        void vscode.window.showInformationMessage('Open Copilot Chat and type @jobs to talk to J.O.B.S.');
      }
    }),
  );

  if (typeof vscode.chat?.createChatParticipant !== 'function') {
    console.log('[jobs-chat] this host has no chat participant API; @jobs is not registered');
    return;
  }

  const handler: vscode.ChatRequestHandler = async (request, chatContext, stream, token) => {
    const deps: ChatDeps = {
      sidecar,
      degraded: getDegraded,
      storagePath,
      session: sessionLog,
      master: masterSession(), // Stage J: the window's base session (the handoff registry); each chat has its own item session (stage U4).
      itemSession: (key) => itemSession(key),
      openHome: () => void vscode.commands.executeCommand('jobs.openCockpit'), // Home is cut
      budget: () => vsCodeBudgetSettings.read(),
      credits: creditHook,
      maxContextChars: readContextMaxChars,
      probeModels: () => getModelServices()?.probe() ?? Promise.resolve(),
      modelUsageLine: () => getModelServices()?.usage.line() ?? 'Request counts by role are not available.',
      chatTemplate: () => fetchChatTemplate(sidecar), // Expose Mechanism: the active @jobs system prompt.
      trace: (line) => {
        console.log(line);
        noteToolTrace(line); // E6: the local record's usage record.
      },
      tools: () => vscode.lm.tools.filter((t) => t.name.startsWith('jobs_') && !DISPATCH_ONLY_TOOLS.has(t.name)).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
      // Through the registered tool, so the E1 guard (kill switch, degraded, mode lock) and the
      // tool's own confirmation run again; the chat's token shows the call in the chat UI.
      invokeTool: async (name, input) => {
        const result = await vscode.lm.invokeTool(name, { input, toolInvocationToken: request.toolInvocationToken }, token);
        return result.content.map((p) => (p instanceof vscode.LanguageModelTextPart ? p.value : '')).join('');
      },
      waiting: () => {
        try {
          return getDecideEngine(context, sidecar).waitingOnMe.length;
        } catch {
          return undefined;
        }
      },
      briefing: async () => {
        const now = Date.now();
        return summarizeBriefing(await briefings.build(storagePath, now - DEFAULT_WINDOW_MS, now, 0)) || undefined;
      },
    };
    const uri = sessionUriOf(request.toolInvocationToken);
    const chatKey = uri ? hashText(uri).replace(/[^A-Za-z0-9]/g, '') : undefined;
    if (!isAutoModel(request.model)) rememberModel(request.model.id);
    deps.fallbackModel = async () => {
      const chosen = await selectConcreteModel();
      return chosen ? { ...modelPort(chosen.model, token), note: describeChoice(chosen.source, chosen.model.name) } : undefined;
    };
    // W4: the first turn of a plain @jobs chat starts ad-hoc work, so the regular checkout is brought up to date first (`git pull --ff-only`).
    if (!request.command && chatKey && request.prompt.trim() && !workLedger()?.has(`chat-${chatKey}`)) await freshenRegularCheckout();
    participantTurns.begin(uri);
    let out: Awaited<ReturnType<typeof handleChat>>;
    try {
      out = await handleChat(
        { command: request.command, prompt: request.prompt, history: toHistory(chatContext.history), ...(chatKey ? { chatKey } : {}) },
        {
          markdown: (t) => stream.markdown(t),
          button: (b) => stream.button({ command: b.command, title: b.title, arguments: b.arguments }),
          progress: (t) => stream.progress(t),
        },
        deps,
        modelPort(request.model, token),
      );
    } finally {
      participantTurns.end(uri);
    }
    // Stage U4: a plain @jobs chat is ad-hoc work: Running in the cockpit, named after its chat, one stage "Development".
    // A chat already filed under another item (a handoff's own chat, the Setup chat) is that item, not ad-hoc work.
    const filedAs = uri ? chatSwitcher()?.titleOfUri(uri) : undefined;
    if (!out.handoffId && !request.command && chatKey && request.prompt.trim() && (filedAs === undefined || adhocNames(context).isAdhoc(filedAs))) {
      // Named "Ad-Hoc #n" by a persistent counter (never the first prompt); the chat is recorded under that name so a click can switch back to it.
      const name = adhocNames(context).nameFor(chatKey);
      workLedger()?.startAdhoc(`chat-${chatKey}`, name);
      captureChat(name, request.toolInvocationToken);
    }
    // Stage U4: this chat's session, under its title, so a click in the cockpit can switch back to it.
    if (out.handoffId) {
      const h = masterSession()?.store.get().handoffs.find((x) => x.id === out.handoffId);
      if (h) {
        const title = chatTitle(h.role, h.ticket);
        captureChat(title, request.toolInvocationToken, { needExpected: true });
        // This chat is the handoff's own: its session identity goes onto the handoff (chats/sessionIdentity.ts).
        const store = masterSession()?.store;
        if (store && uri && chatSwitcher()?.uriOf(title) === uri) recordHandoffSession(store, h.id, identityOfToken(request.toolInvocationToken));
      }
    }
    return { metadata: { command: out.command, mode: out.mode, ...(out.handoffId ? { handoffId: out.handoffId } : {}) } satisfies TurnMeta };
  };

  const participant = vscode.chat.createChatParticipant(CHAT_PARTICIPANT_ID, handler);
  // the icon follows the theme (a light and a dark one; `currentColor` drew black on a dark theme).
  const icons = iconFiles(context.extensionUri.fsPath, context.globalStorageUri.fsPath);
  participant.iconPath = { light: vscode.Uri.file(icons.light), dark: vscode.Uri.file(icons.dark) };
  participant.followupProvider = {
    provideFollowups(result) {
      const meta = (result.metadata ?? {}) as TurnMeta;
      return followUpsFor(meta.command, meta.mode).map((f) => ({ prompt: '', label: f.label, command: f.command }));
    },
  };
  context.subscriptions.push(participant);
}
