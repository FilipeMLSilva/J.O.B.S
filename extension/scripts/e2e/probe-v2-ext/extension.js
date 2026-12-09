'use strict';
// Test-only probe for probe-v2-chat.mjs (never shipped). Logs to <bridge>/../pv2.jsonl.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const LOG = process.env.E2E_BRIDGE_DIR ? path.join(path.dirname(process.env.E2E_BRIDGE_DIR), 'pv2.jsonl') : null;
const log = (o) => { try { if (LOG) fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...o }) + '\n'); } catch {} };
const flat = (c) => (Array.isArray(c) ? c : [c]);
function parts(m) { return flat(m.content); }
function textOf(m) { return parts(m).map((p) => (p && typeof p.value === 'string' ? p.value : '')).join(''); }

class Provider {
  constructor() { this._em = new vscode.EventEmitter(); this.onDidChangeLanguageModelChatInformation = this._em.event; }
  async provideLanguageModelChatInformation() {
    return [{ id: 'pv2-model', name: 'PV2 model', family: 'pv2', version: '1.0.0', tooltip: 'probe', maxInputTokens: 100000, maxOutputTokens: 4000, capabilities: { toolCalling: true, imageInput: false }, isUserSelectable: true }];
  }
  async provideLanguageModelChatResponse(model, messages, options, progress) {
    const all = messages.map(textOf).join('\n');
    const tools = (options.tools || []).map((t) => t.name);
    const last = [...messages].reverse().find((m) => m.role === 1);
    const lastText = last ? textOf(last) : '';
    const hasResult = messages.some((m) => parts(m).some((p) => p && p.callId && p.content));
    const wants = /CALLTOOL/.test(all);
    const tool = (options.tools || []).find((t) => /handoffContext/i.test(t.name));
    log({ who: 'model', tools, nTools: tools.length, hasResult, wants, toolFound: tool && tool.name, lastText: lastText.slice(-300), len: all.length,
      saw: { agentInstr: /PV2-AGENT-INSTR/.test(all), brief: /PV2-HANDOFF-BRIEF/.test(all), jobsReply: /PV2-JOBS-REPLY/.test(all), firstUser: /PV2-FIRST/.test(all) } });
    if (wants && tool && !hasResult) {
      progress.report(new vscode.LanguageModelToolCallPart('call1', tool.name, { handoff: 'Review - PR-12' }));
      return;
    }
    const resultText = messages.flatMap(parts).filter((p) => p && p.callId && Array.isArray(p.content)).map((p) => p.content.map((c) => c.value || '').join('')).join('|');
    progress.report(new vscode.LanguageModelTextPart(`PV2-MODEL-ANS tools=${tools.length} toolResult=[${resultText.slice(0, 120)}] saw agentInstr=${/PV2-AGENT-INSTR/.test(all)} brief=${/PV2-HANDOFF-BRIEF/.test(all)} jobsReply=${/PV2-JOBS-REPLY/.test(all)}`));
  }
  async provideTokenCount(model, text) { return Math.ceil((typeof text === 'string' ? text : textOf(text)).length / 4); }
}

function hist(h) {
  return h.map((t) => ({ k: t.response ? 'resp' : 'req', participant: t.participant, text: t.response ? t.response.map((p) => (p.value && p.value.value) || '').join('').slice(0, 80) : (t.prompt || '').slice(0, 80) }));
}

exports.activate = function (context) {
  context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider('pv2', new Provider()));
  let n = 0;
  for (const id of ['pv2.sticky', 'pv2.plain']) {
    const p = vscode.chat.createChatParticipant(id, async (req, ctx, stream, token) => {
      n++;
      const enabled = [...(req.tools || new Map()).entries()].filter(([, on]) => on).map(([t]) => (typeof t === 'string' ? t : t.name));
      const mi = req.modeInstructions2 || null;
      log({ who: 'participant', id, enabledTools: enabled, nTools: enabled.length, allTools: (req.tools ? req.tools.size : null), toolsKind: typeof req.tools, toolKeys: req.tools ? [...req.tools.entries()].slice(0, 40).map(([k, v]) => (typeof k === 'string' ? k : k.name) + '=' + v) : null, keys: Object.keys(req), modeInstrContent: mi ? JSON.stringify(mi).slice(0, 500) : (req.modeInstructions ? String(req.modeInstructions).slice(0, 300) : null), prompt: req.prompt, command: req.command, modeInstr: req.modeInstructions2 ? 'yes' : (req.modeInstructions ? 'yes' : 'no'), toolRefs: (req.toolReferences || []).map((t) => t.name), history: hist(ctx.history) });
      if (id === 'pv2.plain' && /LOOP/.test(req.prompt)) {
        const instr = mi && (mi.content || mi.text) || '';
        const msgs = [vscode.LanguageModelChatMessage.User((instr ? instr + ' ' : '') + req.prompt)];
        const toolInfos = vscode.lm.tools.filter((t) => enabled.includes(t.name));
        for (let i = 0; i < 4; i++) {
          const resp = await req.model.sendRequest(msgs, { tools: toolInfos.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) }, token);
          const calls = []; let text = '';
          for await (const part of resp.stream) { if (part instanceof vscode.LanguageModelTextPart) text += part.value; else if (part instanceof vscode.LanguageModelToolCallPart) calls.push(part); }
          if (text) stream.markdown(text);
          if (!calls.length) break;
          msgs.push(vscode.LanguageModelChatMessage.Assistant(calls));
          const results = [];
          for (const c of calls) { const r = await vscode.lm.invokeTool(c.name, { input: c.input, toolInvocationToken: req.toolInvocationToken }, token); results.push(new vscode.LanguageModelToolResultPart(c.callId, r.content)); }
          msgs.push(vscode.LanguageModelChatMessage.User(results));
        }
        return { metadata: { handoffId: 'h-pv2' } };
      }
      stream.markdown(`PV2-JOBS-REPLY ${id} n=${n} history=${ctx.history.length} - first line of the opener`);
      return { metadata: { handoffId: 'h-pv2' } };
    });
    context.subscriptions.push(p);
  }

  context.subscriptions.push(vscode.commands.registerCommand('pv2.diag', async (file) => { const uri = vscode.Uri.file(file); const doc = await vscode.workspace.openTextDocument(uri); await vscode.window.showTextDocument(doc); await new Promise((r) => setTimeout(r, 4000)); return { lang: doc.languageId, diags: vscode.languages.getDiagnostics(uri).map((d) => ({ line: d.range.start.line, col: d.range.start.character, msg: d.message, sev: d.severity })) }; }));
  context.subscriptions.push(vscode.commands.registerCommand('pv2.tools', () => vscode.lm.tools.map((t) => ({ name: t.name, tags: t.tags, ref: t.fullReferenceName }))));
  context.subscriptions.push(vscode.lm.registerTool('pv2_handoffContext', {
    prepareInvocation: () => ({ invocationMessage: 'Loading the handoff' }),
    invoke: async (opts) => { log({ who: 'tool', input: opts.input }); return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart('PV2-HANDOFF-BRIEF reviewer PR-12 report=ok diff=3 files')]); },
  }));
  log({ who: 'ext', event: 'activated', version: vscode.version });
};
