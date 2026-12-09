'use strict';
// Test-only companion for scripts/e2e-vscode.mjs. It is copied into a throwaway folder and loaded with
// --extensionDevelopmentPath; it is never packaged into the J.O.B.S VSIX.
//
// 1. A language-model provider for the vendor `copilot` (what J.O.B.S asks `vscode.lm.selectChatModels` for), listing three
//    models. Its answers come from a script (JSONL: {match, answer, once?, delayMs?}), first matching entry wins, like the
//    sandbox copilot stand-in. Every request is journalled.
// 2. A tiny command bridge: the harness drops req-<id>.json into E2E_BRIDGE_DIR, this runs the command and writes res-<id>.json.
//    The harness uses it only for what the UI cannot carry (commands with arguments, reading a setting, asking `vscode.lm`).
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

const SCRIPT = process.env.E2E_MODEL_SCRIPT;
const JOURNAL = process.env.E2E_MODEL_JOURNAL;
const BRIDGE = process.env.E2E_BRIDGE_DIR;

const MODELS = [
  { id: 'claude-haiku-5.5', name: 'Claude Haiku 5.5', family: 'claude-haiku-5.5' },
  { id: 'claude-haiku-4.5', name: 'Claude Haiku 4.5', family: 'claude-haiku-4.5' },
  { id: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5', family: 'claude-sonnet-5.5' },
];

const journal = (entry) => {
  if (!JOURNAL) return;
  try {
    fs.appendFileSync(JOURNAL, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n');
  } catch {}
};

function loadScript() {
  if (!SCRIPT || !fs.existsSync(SCRIPT)) return [];
  return fs.readFileSync(SCRIPT, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('//')).map((l) => JSON.parse(l));
}
const used = new Map();

function textOf(messages) {
  return messages
    .map((m) => (Array.isArray(m.content) ? m.content : [m.content]).map((p) => (p && typeof p.value === 'string' ? p.value : typeof p === 'string' ? p : '')).join(''))
    .join('\n');
}

class Provider {
  constructor(prefix = '') {
    this.prefix = prefix;
    this._em = new vscode.EventEmitter();
    this.onDidChangeLanguageModelChatInformation = this._em.event;
  }
  async provideLanguageModelChatInformation() {
    return MODELS.map((m) => ({
      id: this.prefix + m.id,
      name: this.prefix ? m.name + ' (E2E)' : m.name,
      family: m.family,
      version: '1.0.0',
      tooltip: 'E2E fake model',
      maxInputTokens: 200000,
      maxOutputTokens: 16000,
      capabilities: { toolCalling: false, imageInput: false },
      isUserSelectable: true,
    }));
  }
  async provideLanguageModelChatResponse(model, messages, options, progress, token) {
    const prompt = textOf(messages);
    const entries = loadScript();
    let hit = -1;
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].once && used.get(i)) continue;
      if (new RegExp(entries[i].match, 'is').test(prompt)) {
        hit = i;
        break;
      }
    }
    if (hit < 0) {
      journal({ who: 'model', model: model.id, matched: -1, promptHead: prompt.slice(0, 200), promptLen: prompt.length, finding: 'unscripted prompt' });
      throw new Error('E2E fake model: no scripted answer matched this prompt');
    }
    used.set(hit, (used.get(hit) || 0) + 1);
    const e = entries[hit];
    journal({ who: 'model', model: model.id, matched: hit, label: e.label || null, promptHead: prompt.slice(0, 200), promptFull: prompt.slice(0, 12000), promptLen: prompt.length, toolMode: options && options.toolMode });
    if (e.delayMs) await new Promise((r) => setTimeout(r, e.delayMs));
    if (e.fail) throw new Error(String(e.fail));
    // a scripted TOOL CALL (the in-depth review's read-only session ends on `jobs_submit`): the entry's `toolCall: { name, input }` is answered as a tool-call part, once per request
    if (e.toolCall) {
      progress.report(new vscode.LanguageModelToolCallPart(`e2e-call-${hit}-${used.get(hit)}`, e.toolCall.name, e.toolCall.input || {}));
      return;
    }
    const answer = typeof e.answer === 'string' ? e.answer : JSON.stringify(e.answer);
    progress.report(new vscode.LanguageModelTextPart(answer));
  }
  async provideTokenCount(model, text) {
    const s = typeof text === 'string' ? text : textOf([text]);
    return Math.ceil(s.length / 4);
  }
}

function startBridge(context) {
  if (!BRIDGE) return;
  fs.mkdirSync(BRIDGE, { recursive: true });
  const busy = new Set();
  const timer = setInterval(async () => {
    let names = [];
    try {
      names = fs.readdirSync(BRIDGE).filter((n) => /^req-.*\.json$/.test(n));
    } catch {
      return;
    }
    for (const n of names) {
      if (busy.has(n)) continue;
      busy.add(n);
      const id = n.slice(4, -5);
      let req;
      try {
        req = JSON.parse(fs.readFileSync(path.join(BRIDGE, n), 'utf8'));
        fs.unlinkSync(path.join(BRIDGE, n));
      } catch (e) {
        busy.delete(n);
        continue;
      }
      void (async () => {
        let res;
        try {
          if (req.cmd === '__config') {
            res = { ok: true, value: vscode.workspace.getConfiguration(req.section || undefined).get(req.key) };
          } else if (req.cmd === '__setConfig') {
            await vscode.workspace.getConfiguration(req.section || undefined).update(req.key, req.value, vscode.ConfigurationTarget.Global);
            res = { ok: true };
          } else if (req.cmd === '__commands') {
            res = { ok: true, value: await vscode.commands.getCommands(true) };
          } else if (req.cmd === '__models') {
            const ms = await vscode.lm.selectChatModels({ vendor: 'copilot' });
            res = { ok: true, value: ms.map((m) => ({ id: m.id, family: m.family, name: m.name, vendor: m.vendor })) };
          } else if (req.cmd === '__tools') {
            res = { ok: true, value: vscode.lm.tools.map((t) => ({ name: t.name, tags: t.tags })) };
          } else if (req.cmd === '__invokeTool') {
            // Call an LM tool the way an agent would (no chat token), to prove it is offered and answers.
            const r = await vscode.lm.invokeTool(req.name, { input: req.input || {}, toolInvocationToken: undefined }, new vscode.CancellationTokenSource().token);
            res = { ok: true, value: r.content.map((p) => (p && typeof p.value === 'string' ? p.value : '')).join('') };
          } else if (req.cmd === '__ask') {
            const ms = await vscode.lm.selectChatModels({ vendor: 'copilot', id: req.model });
            const m = ms[0];
            if (!m) throw new Error('no such model ' + req.model);
            const r = await m.sendRequest([vscode.LanguageModelChatMessage.User(req.prompt)], {}, new vscode.CancellationTokenSource().token);
            let out = '';
            for await (const f of r.text) out += f;
            res = { ok: true, value: out };
          } else {
            const value = await vscode.commands.executeCommand(req.cmd, ...(req.args || []));
            res = { ok: true, value: value === undefined ? null : JSON.parse(JSON.stringify(value)) };
          }
        } catch (e) {
          res = { ok: false, error: String((e && e.message) || e) };
        }
        fs.writeFileSync(path.join(BRIDGE, 'res-' + id + '.json'), JSON.stringify(res));
        busy.delete(n);
      })();
    }
  }, 150);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
}

exports.activate = function activate(context) {
  let ok = true;
  try {
    context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider('copilot', new Provider()));
    // A second vendor, only so the built-in chat's model picker (which hides the copilot vendor while signed out) has a model to
    // select for the @jobs chat tests. J.O.B.S itself asks for the vendor `copilot`.
    context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider('jobs-e2e', new Provider('e2e-')));
  } catch (e) {
    ok = false;
    journal({ who: 'companion', error: 'registerLanguageModelChatProvider failed: ' + ((e && e.message) || e) });
  }
  journal({ who: 'companion', event: 'activated', providerRegistered: ok, vscode: vscode.version });
  startBridge(context);
};
exports.deactivate = function deactivate() {};
