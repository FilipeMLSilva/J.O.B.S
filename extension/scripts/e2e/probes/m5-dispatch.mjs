// J.O.B.S 2.0 Stage M, M-5 LAB PROBES (a) and (b), in a real window. NOT part of the feature suite. Loads m5-dispatch-ext (a fake model, a
// participant, a long tool; test only) beside the installed VSIX. Usage: node scripts/e2e/probes/m5-dispatch.mjs [--out <dir>] [--screen primary|secondary]
import fs from 'node:fs';
import path from 'node:path';
import { sleep, waitFor, extRoot, labRoot, here } from '../rig.mjs';
import { boot } from '../boot.mjs';
import * as W from '../worlds.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const out = path.resolve(opt('--out', path.join('e2e-output/m5-probe', `run-${Date.now()}`)));
fs.mkdirSync(out, { recursive: true });
const pkg = JSON.parse(fs.readFileSync(path.join(extRoot, 'package.json'), 'utf8'));
const vsix = path.join(labRoot, 'dist', `jobs-${pkg.version}.vsix`);
const EXT = path.join(here, 'probes', 'm5-dispatch-ext');
const R = { probes: {} };
const log = (...a) => console.log('[m5]', ...a);
const MODEL = { vendor: 'm5', id: 'm5-model' };

let session;
try {
  session = await boot({ vsix, overlay: true, screen: opt('--screen', 'primary'), log, launchArgs: [`--extensionDevelopmentPath=${EXT}`] });
} catch (e) {
  console.log('[m5] BOOT FAILED', e.message);
  process.exit(2);
}
const { rig, w } = session;
const call = async (cmd, a = [], ms = 30000) => (await rig.bridge(cmd, a, {}, ms)).value;
const exec = (cmd, a) => call('m5.exec', [cmd, a ?? []], 60000);
const mlog = () => call('m5.log');
const part = async (ev) => (await mlog()).filter((e) => e.who === 'participant' && (!ev || e.event === ev));
const widgets = () =>
  rig.wbEval(
    "[...document.querySelectorAll('.interactive-session, .chat-widget')].map((el) => { const p = el.closest('.part'); return { part: p ? [...p.classList].find((c) => /^(editor|auxiliarybar|sidebar|panel)$/.test(c)) : '?', text: (el.innerText || '').slice(0, 900) }; })",
  );
const shot = (n) => rig.shot(path.join(out, n + '.png')).then(() => n + '.png', () => '(screenshot failed)');
const ev = (id, result, evidence) => {
  R.probes[id] = { result, evidence };
  log(id, result, '|', evidence);
};
const fresh = async () => {
  await exec('workbench.action.chat.newChat');
  await sleep(1500);
};

try {
  W.setModel(w, [...W.MODEL_BASE, { match: '.', answer: 'ok', label: 'any' }]);
  await waitFor(async () => (await call('__commands')).includes('m5.tabs'), 'the probe extension', 60000, 1000);
  R.exts = await call('m5.ext');
  R.vscode = (await mlog()).find((e) => e.who === 'ext')?.version;
  R.chatCommands = (await call('m5.cmds', ['^workbench\\.action\\.chat\\.(open|new|submit|send|queue|stop|cancel)'])).slice(0, 60);
  log('VS Code', R.vscode, JSON.stringify(R.exts));
  await sleep(3000);
  rig.addRule(/M5 probe/, /^allow$/i);

  // ---- (a1) participant route: chat.open {query} auto-submits (isPartialQuery explicit false)
  await fresh();
  let n0 = (await part('request')).length;
  const a1 = await exec('workbench.action.chat.open', [{ query: '@m5 route-participant', isPartialQuery: false, modelSelector: MODEL }]);
  await waitFor(async () => (await part('request')).length > n0, 'participant request (a1)', 30000, 500).catch(() => {});
  await sleep(1500);
  const a1req = (await part('request')).slice(n0);
  R.shotA1 = await shot('a1-participant-open-submit');
  ev('a1 chat.open {query, isPartialQuery:false} in a new chat reaches the participant (auto-submitted)', a1.ok && a1req.length === 1 ? 'PASS' : 'FAIL', `exec=${JSON.stringify(a1)} requests=${JSON.stringify(a1req)} ${R.shotA1}`);

  // ---- (a2) partial query: placed, NOT submitted
  await fresh();
  n0 = (await part('request')).length;
  const a2 = await exec('workbench.action.chat.open', [{ query: '@m5 route-partial', isPartialQuery: true, modelSelector: MODEL }]);
  await sleep(3000);
  const a2req = (await part('request')).slice(n0);
  R.shotA2 = await shot('a2-partial-query-placed');
  ev('a2 isPartialQuery:true places the text and does NOT submit', a2.ok && a2req.length === 0 ? 'PASS' : 'FAIL', `exec=${JSON.stringify(a2)} requests=${a2req.length} widgets=${JSON.stringify(await widgets()).slice(0, 400)} ${R.shotA2}`);

  // ---- (a3) agent route: mode = a J.O.B.S custom agent, the query auto-submitted
  await fresh();
  n0 = (await part('request')).length;
  const a3 = await exec('workbench.action.chat.open', [{ mode: 'J.O.B.S Review', query: 'M5-AGENT-QUERY: run the review', isPartialQuery: false, modelSelector: MODEL }]);
  await sleep(6000);
  const w3 = await widgets();
  R.shotA3 = await shot('a3-agent-mode-open-submit');
  const needsSetup = /set up github copilot|sign in|sign-in/i.test(JSON.stringify(w3));
  const placed = /M5-AGENT-QUERY/.test(JSON.stringify(w3));
  R.a3 = { exec: a3, widgets: w3, participantRequestsDuring: (await part('request')).length - n0 };
  ev('a3 chat.open {mode: "J.O.B.S Review", query} (agent route)', a3.ok ? (placed ? `QUERY SHOWN IN THE TRANSCRIPT (submitted)${needsSetup ? ' but Copilot setup/sign-in blocks the agent turn' : ''}` : `command ok, query not in the transcript${needsSetup ? '; Copilot setup/sign-in shown' : ''}`) : 'FAIL', `exec=${JSON.stringify(a3)} widgets=${JSON.stringify(w3).slice(0, 700)} ${R.shotA3}`);

  // ---- (a4) a second chat.open {query} with no newChat goes into the SAME chat
  n0 = (await part('request')).length;
  await exec('workbench.action.chat.newChat');
  await sleep(1200);
  await exec('workbench.action.chat.open', [{ query: '@m5 first-in-chat', modelSelector: MODEL }]);
  await waitFor(async () => (await part('request')).length > n0, 'a4 first', 30000, 500).catch(() => {});
  await sleep(1500);
  await exec('workbench.action.chat.open', [{ query: '@m5 second-in-same-chat', modelSelector: MODEL }]);
  await sleep(4000);
  const a4 = (await part('request')).slice(n0);
  ev('a4 a second chat.open {query} with no newChat goes into the open chat (history grows), no new session', a4.length === 2 && a4[1].history >= 1 ? 'PASS' : 'FAIL', JSON.stringify(a4.map((r) => ({ prompt: r.prompt, history: r.history, session: r.sessionResource }))));

  // ---- (b) a long tool call with a modal approval during it; typing in the chat meanwhile
  await fresh();
  n0 = (await part('request')).length;
  const t0 = Date.now();
  await exec('workbench.action.chat.open', [{ query: '@m5 LONG tool please', modelSelector: MODEL }]);
  await waitFor(async () => (await part('request')).length > n0, 'b request', 30000, 500);
  await sleep(2000);
  await exec('workbench.action.chat.focusInput');
  await sleep(400);
  await rig.typeText('@m5 typed-while-running');
  await sleep(300);
  await rig.enter();
  R.shotB1 = await shot('b1-typed-while-running');
  await waitFor(async () => (await mlog()).some((e) => e.who === 'tool' && e.event === 'end'), 'the long tool to end', 60000, 500).catch(() => {});
  await sleep(4000);
  const L = (await mlog()).filter((e) => e.t >= t0);
  R.shotB2 = await shot('b2-after-tool');
  R.b = L;
  const answer = L.find((e) => e.event === 'approval-answer');
  ev('b1 a modal approval popup during a long tool call is answered and the tool continues', answer?.choice === 'Allow' && L.some((e) => e.who === 'tool' && e.event === 'end') ? 'PASS' : 'FAIL', JSON.stringify(L.filter((e) => e.who === 'tool')) + ' approver=' + JSON.stringify((rig.dialogLog || []).slice(-3)));
  const reqs = L.filter((e) => e.event === 'request');
  const firstDone = L.find((e) => e.event === 'done' && e.id === reqs[0]?.id);
  const typedReq = reqs.find((r) => /typed-while-running/.test(r.prompt));
  const cancelled = L.some((e) => e.event === 'cancel-requested');
  ev('b2 text typed in the chat while the tool runs', `${cancelled ? 'CANCELS the running request' : 'does NOT cancel the running request'}; ${typedReq ? `the typed text became its own request (id ${typedReq.id}) ${firstDone && typedReq.t < firstDone.t ? 'BEFORE' : 'AFTER'} the first finished` : 'the typed text produced no participant request'}`, JSON.stringify(L.filter((e) => e.who === 'participant')) + ' ' + R.shotB1 + ' ' + R.shotB2);
  R.widgetsEnd = await widgets();
} catch (e) {
  R.error = String((e && e.stack) || e);
  log('ERROR', e.message);
} finally {
  R.mlog = await mlog().catch(() => []);
  fs.writeFileSync(path.join(out, 'm5-probe-results.json'), JSON.stringify(R, null, 2));
  await session.shutdown(out);
  console.log('[m5] results in', out);
}
