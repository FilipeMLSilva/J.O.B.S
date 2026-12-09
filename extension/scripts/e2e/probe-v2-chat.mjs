// J.O.B.S 2.0 LAB PROBE (not part of the feature suite): where a plain follow-up goes after an @jobs turn, sticky participants,
// extension-contributed agents (chatAgents) and tools. Loads probe-v2-ext as a second development extension. Throwaway profile.
// Usage: node scripts/e2e/probe-v2-chat.mjs [--out <dir>] [--step explore|route|agent]
import fs from 'node:fs';
import path from 'node:path';
import { sleep, waitFor, extRoot, labRoot, here } from './rig.mjs';
import { boot } from './boot.mjs';
import * as W from './worlds.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const step = opt('--step', 'explore');
const out = path.resolve(opt('--out', path.join(extRoot, 'e2e-output', `probe-v2-${Date.now()}`)));
fs.mkdirSync(out, { recursive: true });
const pkg = JSON.parse(fs.readFileSync(path.join(extRoot, 'package.json'), 'utf8'));
const vsix = path.join(labRoot, 'dist', `jobs-${pkg.version}.vsix`);
const PV2 = path.join(here, 'probe-v2-ext');
const results = {};
const log = (...a) => console.log('[probe-v2]', ...a);
const chatText = (rig) => rig.wbEval("(document.querySelector('.interactive-session, .chat-widget') || { innerText: '' }).innerText");

let session;
try { session = await boot({ vsix, overlay: false, screen: 'secondary', log, launchArgs: [`--extensionDevelopmentPath=${PV2}`] }); } catch (e) { console.log('[probe-v2] BOOT FAILED', e.message); process.exit(2); }
const { rig, w } = session;
const pvLog = () => { try { return fs.readFileSync(path.join(path.dirname(w.bridge), 'pv2.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
try {
  W.setModel(w, [...W.MODEL_BASE, { match: '.', answer: 'ok', label: 'any' }]);
  await sleep(4000);
  results.pvLogAtStart = pvLog();
  results.models = (await rig.bridge('__models')).value;
  results.tools = (await rig.bridge('pv2.tools')).value?.filter((t) => /pv2|jobs/.test(t.name));
  const cmds = (await rig.bridge('__commands')).value;
  results.agentCmds = cmds.filter((c) => /chat.*(mode|agent|customAgent)|(mode|agent).*chat/i.test(c));
  await rig.shot(path.join(out, 'start.png')).catch(() => {});
  results.chatDom = (await chatText(rig)).slice(0, 600);
  const PVM = { vendor: 'pv2', id: 'pv2-model' };
  const JM = { vendor: 'copilot', id: 'claude-sonnet-5.5' };
  const inputText = () => rig.wbEval("(document.querySelector('.interactive-input-part .view-lines, .chat-input-container .view-lines') || { innerText: '' }).innerText.replace(/\u00a0/g, ' ')");
  const modeLabel = () => rig.wbEval("(document.querySelector('.chat-input-toolbars .monaco-dropdown-with-primary, .chat-mode-picker-item, .interactive-input-part .action-label[aria-label*=\"Agent\" i], .interactive-input-part .action-label[aria-label*=\"mode\" i]') || { textContent: '' }).textContent");
  const fresh = async () => { await rig.bridge('workbench.action.chat.newChat').catch(() => {}); await sleep(1200); };
  const open = (o) => rig.bridge('workbench.action.chat.open', [o]).then((r) => r, (e) => ({ error: String(e.message || e) }));
  const typeSend = async (t) => { await rig.bridge('workbench.action.chat.focusInput'); await sleep(500); await rig.typeText(t); await sleep(300); await rig.enter(); };
  const settle = async (ms = 6000) => { await sleep(ms); };
  const snap = async (tag) => { await rig.shot(path.join(out, tag + '.png')).catch(() => {}); return { input: await inputText(), chat: (await chatText(rig)).replace(/\s+/g, ' ').slice(0, 900) }; };
  const jlog = (n0) => pvLog().slice(n0);
  const scenario = async (tag, firstQuery, mode, follow, extra = {}) => {
    await fresh();
    const n0 = pvLog().length;
    const r = {};
    r.open1 = await open({ query: firstQuery, ...(mode ? { mode } : {}), modelSelector: extra.model || PVM });
    await settle(5000);
    r.after1 = await snap(tag + '-1');
    await typeSend(follow);
    await settle(7000);
    r.after2 = await snap(tag + '-2');
    r.log = jlog(n0).filter((e) => e.who !== 'ext');
    results[tag] = r;
    log(tag, JSON.stringify({ input1: r.after1.input, parts: r.log.map((e) => `${e.who}:${e.id || ''}`).join(',') }));
  };
  if (step === 'product') {
    await waitFor(async () => (await rig.bridge('__commands')).value.includes('jobs.openHandoff'), 'jobs.openHandoff', 90000, 1000);
    W.setModel(w, [{ match: 'follow-up-marker', answer: 'JOBS-ANSWERED-FOLLOWUP', label: 'followup' }, ...W.MODEL_BASE, { match: '.', answer: 'ok', label: 'any' }]);
    for (const [tag, mode, key] of [['P1-agent', 'agent', 'PR-12'], ['P2-ask', 'ask', 'PR-13']]) {
      await fresh();
      await rig.bridge('workbench.action.chat.open', [{ query: '', isPartialQuery: true, mode, modelSelector: JM }]).catch(() => {});
      const n0 = pvLog().length;
      const r = {};
      r.open = await rig.bridge('jobs.openHandoff', [{ role: 'reviewer', key, goal: `acme/widget-api#${key.slice(3)}`, modelSelector: JM }]);
      await waitFor(async () => /is open in this chat/.test(await chatText(rig)), 'opening reply', 40000, 500).catch((e) => log(e.message));
      await sleep(2000);
      r.after1 = await snap(tag + '-1');
      await typeSend('follow-up-marker continue without Accs');
      await sleep(8000);
      r.after2 = await snap(tag + '-2');
      r.modelJournal = fs.readFileSync(w.modelJournal, 'utf8').split(String.fromCharCode(10)).filter(Boolean).slice(-3).map((l) => { const j = JSON.parse(l); return { label: j.label, head: j.promptHead }; });
      results[tag] = r;
      log(tag, JSON.stringify({ input1: r.after1.input, input2: r.after2.input, answered: /JOBS-ANSWERED-FOLLOWUP/.test(r.after2.chat), copilotSetupMsg: /set up GitHub Copilot/.test(r.after2.chat) }));
    }
  }
  if (step === 'syntax') {
    for (const f of ['pv2-syntax', 'pv2', 'pv2-mixed']) { const r = await rig.bridge('pv2.diag', [path.join(PV2, 'agents', f + '.agent.md')], {}, 60000); results['S-' + f] = r.value ?? r; log('S-' + f, JSON.stringify(r.value ?? r).slice(0, 1500)); }
  }
  if (step === 'mirror') {
    const dir = path.join(w.home, '.jobs', 'agents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'pv2-mirror.agent.md'), `---
name: PV2 Mirror
description: a mirrored user agent augmented by J.O.B.S
tools: ['pv2HandoffContext']
---
<!-- jobs:mirror -->
USER-BODY the person original instructions.
PV2-AGENT-INSTR (added by J.O.B.S in the mirror only) call the J.O.B.S context tool first.
`);
    results.cfgSet = await rig.bridge('__setConfig', [], { section: 'chat', key: 'agentFilesLocations', value: { '~/.jobs/agents': true } });
    await sleep(3000);
    results.cfgGet = await rig.bridge('__config', [], { section: 'chat', key: 'agentFilesLocations' });
    results.homeDiag = await rig.bridge('pv2.diag', [path.join(dir, 'pv2-mirror.agent.md')], {}, 60000);
    log('mirror diag', JSON.stringify(results.homeDiag).slice(0, 600));
    await scenario('M1-mirror-agent', '@pv2n LOOP CALLTOOL Review - PR-12', 'PV2 Mirror', '@pv2n LOOP second turn');
  }
  if (step === 'agent') {
    await scenario('B1-agent-mode', '@pv2n LOOP CALLTOOL Review - PR-12', 'agent', '@pv2n LOOP second turn');
    await scenario('B2-custom-review', '@pv2n LOOP CALLTOOL Review - PR-12', 'PV2 Review', '@pv2n LOOP second turn CALLTOOL');
        await scenario('B4-custom-mixed', '@pv2n LOOP hi', 'PV2 Mixed', '@pv2n LOOP second');
      }
  if (step === 'route') {
    await scenario('R1-sticky-agent', '@pv2s hello one', 'agent', 'plain follow up');
    await scenario('R2-plain-agent', '@pv2n hello one', 'agent', 'plain follow up');
    await scenario('R3-sticky-ask', '@pv2s hello one', 'ask', 'plain follow up');
    await scenario('R4-plain-ask', '@pv2n hello one', 'ask', 'plain follow up');
    await scenario('R5-sticky-edit', '@pv2s hello one', 'edit', 'plain follow up');
  }
} catch (e) {
  results.error = String((e && e.stack) || e);
  log('ERROR', e.message);
} finally {
  results.pvLogEnd = pvLog();
  fs.writeFileSync(path.join(out, 'probe-results.json'), JSON.stringify(results, null, 2));
  await session.shutdown(out);
  console.log('[probe-v2] results in', out);
}
