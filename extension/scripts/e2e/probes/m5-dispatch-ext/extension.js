'use strict';
// Test-only probe for scripts/e2e/probes/m5-dispatch.mjs (never shipped): Stage M, M-5 probes (a) auto-submitted open and (b) a long tool call
// with an approval popup, and what typing in the chat does meanwhile. Logs to <bridge>/../m5.jsonl.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const LOG = process.env.E2E_BRIDGE_DIR ? path.join(path.dirname(process.env.E2E_BRIDGE_DIR), 'm5.jsonl') : null;
const log = (o) => { try { if (LOG) fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...o }) + '\n'); } catch {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Provider {
  constructor() { this._em = new vscode.EventEmitter(); this.onDidChangeLanguageModelChatInformation = this._em.event; }
  async provideLanguageModelChatInformation() {
    return [{ id: 'm5-model', name: 'M5 model', family: 'm5', version: '1.0.0', tooltip: 'probe', maxInputTokens: 100000, maxOutputTokens: 4000, capabilities: { toolCalling: true, imageInput: false }, isUserSelectable: true }];
  }
  async provideLanguageModelChatResponse(model, messages, options, progress) { progress.report(new vscode.LanguageModelTextPart('M5-MODEL-ANS')); }
  async provideTokenCount(model, text) { return Math.ceil(String(text).length / 4); }
}

const tabsOf = () => vscode.window.tabGroups.all.map((g) => ({ viewColumn: g.viewColumn, tabs: g.tabs.map((t) => ({ label: t.label, active: t.isActive })) }));
let n = 0;
exports.activate = function (context) {
  context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider('m5', new Provider()));
  context.subscriptions.push(vscode.chat.createChatParticipant('m5.chat', async (req, ctx, stream, token) => {
    const id = ++n;
    log({ who: 'participant', event: 'request', id, prompt: req.prompt, history: ctx.history.length, command: req.command, sessionResource: req.sessionResource ? req.sessionResource.toString() : null });
    let cancelled = false;
    token.onCancellationRequested(() => { cancelled = true; log({ who: 'participant', event: 'cancel-requested', id }); });
    if (/LONG/.test(req.prompt)) {
      stream.progress('m5: long tool starting');
      const t0 = Date.now();
      try {
        const r = await vscode.lm.invokeTool('m5_long', { toolInvocationToken: req.toolInvocationToken, input: { id } }, token);
        log({ who: 'participant', event: 'tool-done', id, ms: Date.now() - t0, result: r.content.map((c) => c.value).join('') });
      } catch (e) {
        log({ who: 'participant', event: 'tool-error', id, ms: Date.now() - t0, error: String((e && e.message) || e) });
      }
    }
    stream.markdown(`M5-REPLY id=${id} history=${ctx.history.length} cancelled=${cancelled}`);
    log({ who: 'participant', event: 'done', id, cancelled });
    return {};
  }));
  context.subscriptions.push(vscode.lm.registerTool('m5_long', {
    prepareInvocation: () => ({ invocationMessage: 'M5 long tool running' }),
    invoke: async (opts, token) => {
      log({ who: 'tool', event: 'start', input: opts.input });
      await sleep(5000);
      log({ who: 'tool', event: 'asking-approval' });
      const choice = await vscode.window.showWarningMessage('M5 probe: approve the long step?', { modal: true, detail: 'M5-APPROVAL' }, 'Allow');
      log({ who: 'tool', event: 'approval-answer', choice: choice || null, cancelledMeanwhile: token.isCancellationRequested });
      await sleep(7000);
      log({ who: 'tool', event: 'end', cancelled: token.isCancellationRequested });
      return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart('M5-TOOL-OK')]);
    },
  }));
  const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));
  reg('m5.tabs', tabsOf);
  reg('m5.exec', async (cmd, args) => { try { return { ok: true, value: await vscode.commands.executeCommand(cmd, ...(args || [])) }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });
  reg('m5.cmds', async (re) => (await vscode.commands.getCommands(true)).filter((c) => new RegExp(re, 'i').test(c)));
  reg('m5.log', () => { try { return fs.readFileSync(LOG, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } });
  reg('m5.ext', () => vscode.extensions.all.filter((e) => /copilot|chat|jobs/i.test(e.id)).map((e) => ({ id: e.id, active: e.isActive })));
  log({ who: 'ext', event: 'activated', version: vscode.version });
};
