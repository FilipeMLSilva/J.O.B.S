// The editor side of the session runner: `SessionModelPort` over `vscode.lm` `LanguageModelChat.sendRequest` with tools (the same call chat/register.ts
// makes for `@jobs`), and `SessionToolPort` over `vscode.lm.invokeTool` (so the tool's own guards run again). NOT wired to anything in B4: B5 wires the in-depth review
// to it. The loop itself, its limits and its refusals are runner/session.ts, tested with a scripted model; this file only translates and is checked by tsc.

import * as vscode from 'vscode';
import { aiTurn } from '../pace/ai.js';
import type { SessionModelPort, SessionToolPort, SessionTurn, TranscriptItem } from './session.js';

function toMessages(instructions: string, transcript: readonly TranscriptItem[]): vscode.LanguageModelChatMessage[] {
  const out: vscode.LanguageModelChatMessage[] = [];
  // The instructions come first, as a user turn (the `vscode.lm` API has no system role).
  out.push(vscode.LanguageModelChatMessage.User(instructions));
  let i = 0;
  while (i < transcript.length) {
    const t = transcript[i]!;
    if (t.role === 'user') out.push(vscode.LanguageModelChatMessage.User(t.text));
    else if (t.role === 'assistant') {
      // an assistant turn is followed by the tool answers to ITS calls: rebuild the call parts from them
      const answers: TranscriptItem[] = [];
      while (transcript[i + 1]?.role === 'tool') answers.push(transcript[++i]!);
      const parts: (vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart)[] = [];
      if (t.text) parts.push(new vscode.LanguageModelTextPart(t.text));
      for (const a of answers) parts.push(new vscode.LanguageModelToolCallPart(a.callId ?? '', a.toolName ?? '', (a.toolInput ?? {}) as object));
      out.push(vscode.LanguageModelChatMessage.Assistant(parts.length > 0 ? parts : ''));
      if (answers.length > 0) out.push(vscode.LanguageModelChatMessage.User(answers.map((a) => new vscode.LanguageModelToolResultPart(a.callId ?? '', [new vscode.LanguageModelTextPart(a.text)]))));
    }
    i += 1;
  }
  return out;
}

export function lmSessionModel(model: vscode.LanguageModelChat, token: vscode.CancellationToken, justification: string): SessionModelPort {
  return {
    async send({ instructions, transcript, tools }): Promise<SessionTurn> {
      return aiTurn(async () => {
        const response = await model.sendRequest(
          toMessages(instructions, transcript),
          { tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })), justification },
          token,
        );
        let text = '';
        const toolCalls: SessionTurn['toolCalls'] = [];
        for await (const part of response.stream) {
          if (part instanceof vscode.LanguageModelTextPart) text += part.value;
          else if (part instanceof vscode.LanguageModelToolCallPart) toolCalls.push({ callId: part.callId, name: part.name, input: part.input ?? {} });
        }
        return { text, toolCalls, model: model.id };
      });
    },
  };
}

export function lmSessionTools(token: vscode.CancellationToken, invocationToken?: vscode.ChatParticipantToolToken): SessionToolPort {
  return {
    describe: (name) => {
      const t = vscode.lm.tools.find((x) => x.name === name);
      return t ? { description: t.description, ...(t.inputSchema ? { inputSchema: t.inputSchema as Record<string, unknown> } : {}) } : undefined;
    },
    async invoke(name, input) {
      const r = await vscode.lm.invokeTool(name, { input: (input ?? {}) as object, toolInvocationToken: invocationToken }, token);
      return r.content.map((p) => (p instanceof vscode.LanguageModelTextPart ? p.value : '')).join('');
    },
  };
}
