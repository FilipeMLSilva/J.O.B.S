'use strict';
// Test-only probe for scripts/e2e/probes/chat-switch.mjs (never shipped): the chat-switch lab probes P1-P5 of
// the design notes section 6. Logs to <bridge>/../pcs.jsonl.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const LOG = process.env.E2E_BRIDGE_DIR ? path.join(path.dirname(process.env.E2E_BRIDGE_DIR), 'pcs.jsonl') : null;
const log = (o) => { try { if (LOG) fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...o }) + '\n'); } catch {} };

class Provider {
  constructor() { this._em = new vscode.EventEmitter(); this.onDidChangeLanguageModelChatInformation = this._em.event; }
  async provideLanguageModelChatInformation() {
    return [{ id: 'pcs-model', name: 'PCS model', family: 'pcs', version: '1.0.0', tooltip: 'probe', maxInputTokens: 100000, maxOutputTokens: 4000, capabilities: { toolCalling: true, imageInput: false }, isUserSelectable: true }];
  }
  async provideLanguageModelChatResponse(model, messages, options, progress) { progress.report(new vscode.LanguageModelTextPart('PCS-MODEL-ANS')); }
  async provideTokenCount(model, text) { return Math.ceil(String(text).length / 4); }
}

const describeToken = (tok) => {
  const sr = tok && tok.sessionResource;
  return { tokenType: typeof tok, tokenKeys: tok ? Object.keys(tok) : null, hasSessionResource: !!sr, isUri: sr instanceof vscode.Uri, uri: sr ? sr.toString() : null, scheme: sr && sr.scheme, requestId: tok && tok.requestId };
};

// A JSON argument may carry {$uri: "..."} wherever a real vscode.Uri is needed.
const revive = (v) => (v && typeof v === 'object' ? (typeof v.$uri === 'string' ? vscode.Uri.parse(v.$uri) : Array.isArray(v) ? v.map(revive) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, revive(x)]))) : v);

function tabs() {
  return vscode.window.tabGroups.all.map((g) => ({
    viewColumn: g.viewColumn, isActive: g.isActive,
    tabs: g.tabs.map((t) => ({ label: t.label, isActive: t.isActive, isPinned: t.isPinned, isPreview: t.isPreview, ctor: t.input && t.input.constructor && t.input.constructor.name, hasInput: !!t.input, tag: Object.prototype.toString.call(t.input), protoCtor: t.input && Object.getPrototypeOf(t.input) && Object.getPrototypeOf(t.input).constructor && Object.getPrototypeOf(t.input).constructor.name, inputKeys: t.input ? Object.keys(t.input) : null, isText: t.input instanceof vscode.TabInputText, isWebview: t.input instanceof vscode.TabInputWebview, isCustom: t.input instanceof vscode.TabInputCustom, isOther: !(t.input instanceof vscode.TabInputText || t.input instanceof vscode.TabInputWebview || t.input instanceof vscode.TabInputCustom || t.input instanceof vscode.TabInputNotebook || t.input instanceof vscode.TabInputTextDiff) })),
  }));
}

exports.activate = function (context) {
  context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider('pcs', new Provider()));
  let n = 0;
  context.subscriptions.push(vscode.chat.createChatParticipant('pcs.chat', async (req, ctx, stream, token) => {
    n++;
    const d = describeToken(req.toolInvocationToken);
    log({ who: 'participant', n, prompt: req.prompt, history: ctx.history.length, activePanel: vscode.chat.activeChatPanelSessionResource ? vscode.chat.activeChatPanelSessionResource.toString() : null, activePanelApiPresent: 'activeChatPanelSessionResource' in vscode.chat, ...d, reqKeys: Object.keys(req), reqSessionResource: req.sessionResource ? req.sessionResource.toString() : null });
    let toolSaw = null;
    if (/TOOL/.test(req.prompt)) {
      const r = await vscode.lm.invokeTool('pcs_ctx', { toolInvocationToken: req.toolInvocationToken, input: {} }, token);
      toolSaw = r.content.map((c) => c.value).join('');
    }
    const hm = /HANDOFF (\S+)/.exec(req.prompt);
    if (hm) {
      // Stands in for the model's first turn: the agent calls the J.O.B.S handoff tool, which is where J.O.B.S learns the chat's session Uri.
      try { const r = await vscode.lm.invokeTool('jobs_handoffContext', { toolInvocationToken: req.toolInvocationToken, input: { id: hm[1] } }, token); toolSaw = 'handoff:' + r.content.map((c) => c.value).join('').slice(0, 60).replace(/\s+/g, ' '); } catch (e) { toolSaw = 'handoff-error:' + String((e && e.message) || e).slice(0, 80); }
    }
    stream.markdown(`PCS-REPLY n=${n} history=${ctx.history.length}${toolSaw ? ' tool=' + toolSaw : ''}`);
    return {};
  }));
  context.subscriptions.push(vscode.lm.registerTool('pcs_ctx', {
    prepareInvocation: () => ({ invocationMessage: 'Reading the session' }),
    invoke: async (opts) => { const d = describeToken(opts.toolInvocationToken); log({ who: 'tool', ...d }); return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(d.uri || 'NO-URI')]); },
  }));

  const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));
  reg('pcs.tabs', tabs);
  reg('pcs.exec', async (cmd, args) => { try { return { ok: true, value: await vscode.commands.executeCommand(cmd, ...(revive(args) || [])) }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });
  reg('pcs.cmds', async (re) => (await vscode.commands.getCommands(true)).filter((c) => new RegExp(re, 'i').test(c)));
  reg('pcs.activePanel', () => ({ apiPresent: 'activeChatPanelSessionResource' in vscode.chat, value: vscode.chat.activeChatPanelSessionResource ? vscode.chat.activeChatPanelSessionResource.toString() : null }));
  reg('pcs.log', () => { try { return fs.readFileSync(LOG, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } });
  reg('pcs.ext', () => vscode.extensions.all.filter((e) => /copilot|chat/i.test(e.id)).map((e) => ({ id: e.id, active: e.isActive, builtin: e.packageJSON && e.packageJSON.isBuiltin })));
  log({ who: 'ext', event: 'activated', version: vscode.version });
};
