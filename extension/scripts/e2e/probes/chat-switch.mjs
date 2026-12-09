// J.O.B.S 2.0 LAB PROBES P1-P5 of the design notes section 6 (P6 needs the work machine) plus the worktree command survey,
// in a real window. NOT part of the feature suite. Loads chat-switch-ext (a fake model, a participant, a tool; test only) beside the companion.
// Usage: node scripts/e2e/probes/chat-switch.mjs [--out <dir>] [--screen primary|secondary]
import fs from 'node:fs';
import path from 'node:path';
import { sleep, waitFor, extRoot, labRoot, here } from '../rig.mjs';
import { boot } from '../boot.mjs';
import * as W from '../worlds.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const out = path.resolve(opt('--out', path.join(extRoot, 'e2e-output', `probe-chat-switch-${Date.now()}`)));
fs.mkdirSync(out, { recursive: true });
const pkg = JSON.parse(fs.readFileSync(path.join(extRoot, 'package.json'), 'utf8'));
const vsix = path.join(labRoot, 'dist', `jobs-${pkg.version}.vsix`);
const PCS = path.join(here, 'probes', 'chat-switch-ext');
const R = { probes: {} };
const log = (...a) => console.log('[chat-switch]', ...a);
const MODEL = { vendor: 'pcs', id: 'pcs-model' };

let session;
try {
  session = await boot({ vsix, overlay: true, screen: opt('--screen', 'primary'), log, launchArgs: [`--extensionDevelopmentPath=${PCS}`] });
} catch (e) {
  console.log('[chat-switch] BOOT FAILED', e.message);
  process.exit(2);
}
const { rig, w } = session;
const call = async (cmd, a = [], ms = 30000) => (await rig.bridge(cmd, a, {}, ms)).value;
const tabs = () => call('pcs.tabs');
const chatTabs = async () => (await tabs()).flatMap((g) => g.tabs.filter((t) => t.isOther).map((t) => ({ ...t, viewColumn: g.viewColumn, groupActive: g.isActive })));
const exec = (cmd, a) => call('pcs.exec', [cmd, a ?? []], 60000);
const pcsLog = () => call('pcs.log');
// Where the transcript with PCS-REPLY is rendered: the part (editor / auxiliarybar / sidebar / panel) each chat widget sits in.
const widgets = () =>
  rig.wbEval(
    "[...document.querySelectorAll('.interactive-session, .chat-widget')].map((el) => { const p = el.closest('.part'); return { part: p ? [...p.classList].find((c) => /^(editor|auxiliarybar|sidebar|panel)$/.test(c)) : '?', hasReply: /PCS-REPLY/.test(el.innerText || ''), visible: el.offsetParent !== null }; })",
  );
const shot = (n) => rig.shot(path.join(out, n + '.png')).then(() => n + '.png', () => '(screenshot failed)');
const ev = (id, result, evidence) => {
  R.probes[id] = { result, evidence };
  log(id, result, '|', evidence);
};
const fresh = async () => {
  await exec('workbench.action.chat.newChat');
  await sleep(1200);
};
const closeAll = async () => {
  await exec('workbench.action.closeAllEditors');
  await sleep(500);
};
const participantCount = async () => (await pcsLog()).filter((e) => e.who === 'participant').length;
const sendOpener = async (text) => {
  const n0 = await participantCount();
  await exec('workbench.action.chat.open', [{ query: text, modelSelector: MODEL }]);
  await waitFor(async () => (await participantCount()) > n0, 'the participant request', 30000, 500);
  await sleep(2500);
  return (await pcsLog()).filter((e) => e.who === 'participant').pop();
};

try {
  W.setModel(w, [...W.MODEL_BASE, { match: '.', answer: 'ok', label: 'any' }]);
  await waitFor(async () => (await call('__commands')).includes('pcs.tabs'), 'the probe extension', 60000, 1000);
  R.exts = await call('pcs.ext');
  R.vscode = (await pcsLog()).find((e) => e.who === 'ext')?.version;
  log('VS Code', R.vscode);
  await sleep(3000);

  // ---- worktree survey (also lists the chat commands)
  const all = await call('__commands');
  R.worktreeCommands = all.filter((c) => /worktree/i.test(c));
  R.chatSessionCommands = all.filter((c) => /chat.*(session|openIn|open$|newChat|rename|history|move)|agentSessions/i.test(c)).slice(0, 150);
  log('worktree commands:', JSON.stringify(R.worktreeCommands));

  // ---- the first chat, in the VIEW
  await fresh();
  const first = await sendOpener('@pcs one TOOL');
  R.first = first;
  const uri = first?.uri;
  R.sessionUri = uri;
  R.widgetsAfterFirst = await widgets();
  R.shotFirst = await shot('p0-chat-in-view');

  // ---- P2: the token
  ev('P2a participant token', first && first.isUri && first.scheme ? 'PASS' : 'FAIL', `toolInvocationToken.sessionResource isUri=${first?.isUri}, scheme=${first?.scheme}, uri=${uri}, token keys=${JSON.stringify(first?.tokenKeys)}`);
  const toolRec = (await pcsLog()).find((e) => e.who === 'tool');
  ev('P2b tool token (participant-driven invokeTool, NOT a model-chosen tool call)', toolRec?.isUri && toolRec.uri === uri ? 'PASS (plumbing only)' : 'FAIL', `tool saw ${toolRec?.uri}; the Copilot agent calling the tool needs a signed-in Copilot: not run`);
  const panelInfo = await call('pcs.activePanel');
  const panel = panelInfo?.value;
  R.activePanelWhileInView = panelInfo;
  ev('P2c equals the chat panel session (proposed activeChatPanelSessionResource)', panel === uri ? 'PASS' : `NOT AVAILABLE/DIFF (api present=${panelInfo?.apiPresent}, value=${panel})`, `panel=${panel} token=${uri}; at request time: ${first?.activePanel} (api present=${first?.activePanelApiPresent})`);

  // ---- P1: open beside, second call focuses, chat currently in the view
  const t0 = await chatTabs();
  const r1 = await exec('workbench.action.chat.openSessionInNewEditorGroup', [{ resource: { $uri: uri } }]);
  await sleep(2500);
  const t1 = await chatTabs();
  const w1 = await widgets();
  const s1 = await shot('p1-after-first-open-beside');
  const r2 = await exec('workbench.action.chat.openSessionInNewEditorGroup', [{ resource: { $uri: uri } }]);
  await sleep(2000);
  const t2 = await chatTabs();
  const w2 = await widgets();
  // focus the first group, then call again: it must reveal in the other group, not add a tab
  await exec('workbench.action.focusFirstEditorGroup');
  await sleep(500);
  const r3 = await exec('workbench.action.chat.openSessionInNewEditorGroup', [{ resource: { $uri: uri } }]);
  await sleep(2000);
  const t3 = await chatTabs();
  const g3 = (await tabs()).map((g) => ({ col: g.viewColumn, active: g.isActive, n: g.tabs.length }));
  R.P1 = { before: t0, r1, after1: t1, widgets1: w1, r2, after2: t2, widgets2: w2, r3, after3: t3, groups3: g3 };
  const beside = t1.length === 1 && t1[0].viewColumn >= 2;
  ev('P1a opens beside (chat was in the view)', r1.ok && beside ? 'PASS' : 'FAIL', `r1=${JSON.stringify(r1)} chat tabs=${JSON.stringify(t1.map((t) => ({ label: t.label, col: t.viewColumn, ctor: t.ctor })))}; widgets=${JSON.stringify(w1)}; ${s1}`);
  ev('P1b second call: no second tab (and does it focus in place?)', r2.ok && t2.length === 1 ? (t2[0].viewColumn === t1[0].viewColumn ? 'PASS' : 'PASS (one tab) but it MOVED to a new side group: column ' + t1[0].viewColumn + ' -> ' + t2[0].viewColumn) : 'FAIL', `r2=${JSON.stringify(r2)} chat tabs=${t2.length}; in group ${t2[0]?.viewColumn} groupActive=${t2[0]?.groupActive}`);
  ev('P1c third call from another group still one tab', r3.ok && t3.length === 1 ? 'PASS' : 'FAIL', `chat tabs=${t3.length}; groups=${JSON.stringify(g3)}; chat column after call 1/2/3 = ${t1[0]?.viewColumn}/${t2[0]?.viewColumn}/${t3[0]?.viewColumn}`);
  ev('P1d the view no longer shows the chat once the editor opened (the move path)', w1.some((x) => /auxiliarybar|sidebar|panel/.test(x.part) && x.hasReply) ? 'view STILL shows the chat' : 'PASS', JSON.stringify(w1));

  // ---- P1e: the other route (rank 2): vscode.open on the session Uri when the chat is already open
  const col = async () => (await chatTabs()).map((t) => `${t.label}@${t.viewColumn}${t.groupActive ? '*' : ''}`);
  const o1 = await exec('vscode.open', [{ $uri: uri }]);
  await sleep(2000);
  const e1 = await col();
  const o2 = await exec('vscode.open', [{ $uri: uri }]);
  await sleep(1500);
  const e2 = await col();
  R.P1e = { o1, e1, o2, e2 };
  ev('P1e vscode.open(sessionUri) while already open: reveals in place, no second tab', o1.ok && o2.ok && e1.length === 1 && e2.length === 1 ? 'PASS' : 'FAIL', `o1=${JSON.stringify(o1)} tabs=${JSON.stringify(e1)}; o2=${JSON.stringify(o2)} tabs=${JSON.stringify(e2)}`);
  R.P1.cols = { after1: t1.map((t) => t.viewColumn), after2: t2.map((t) => t.viewColumn), after3: t3.map((t) => t.viewColumn) };

  // ---- P5: tab label (before and after a rename)
  const labelBefore = t3[0]?.label;
  ev('P5a tab label and input class of a chat editor', t3[0] ? 'PASS' : 'FAIL', `label=${JSON.stringify(labelBefore)}, input ctor=${t3[0]?.ctor}, tag=${t3[0]?.tag}, protoCtor=${t3[0]?.protoCtor}, input keys=${JSON.stringify(t3[0]?.inputKeys)}, isText/isWebview/isCustom=${t3[0]?.isText}/${t3[0]?.isWebview}/${t3[0]?.isCustom}`);
  R.renameCommands = all.filter((c) => /rename/i.test(c) && /chat|session/i.test(c));
  await exec('workbench.action.chat.focusInput');
  await sleep(600);
  await rig.typeText('/rename Review - ABC-1');
  await sleep(400);
  await rig.enter();
  await sleep(3500);
  const t4 = await chatTabs();
  R.shotRename = await shot('p5-after-rename');
  ev('P5b renamed chat editor label in tabGroups', t4[0] && /Review - ABC-1/.test(t4[0].label) ? 'PASS' : t4[0]?.label === labelBefore ? 'NO CHANGE (rename not applied)' : 'CHANGED (see evidence)', `before=${JSON.stringify(labelBefore)} after=${JSON.stringify(t4[0]?.label)}; rename commands: ${JSON.stringify(R.renameCommands)}; ${R.shotRename}`);

  // ---- P4: two-step into the view; is an editor left behind?
  await exec('workbench.action.focusFirstEditorGroup');
  await sleep(400);
  const q1 = await exec('workbench.action.chat.openSessionInEditorGroup', [{ resource: { $uri: uri } }]);
  await sleep(2000);
  const q2 = await exec('workbench.action.chat.openInSidebar');
  await sleep(3000);
  const t5 = await chatTabs();
  const w5 = await widgets();
  const p5 = (await call('pcs.activePanel'))?.value;
  R.shotP4 = await shot('p4-after-openInSidebar');
  R.P4 = { q1, q2, tabs: t5, widgets: w5, panel: p5 };
  ev('P4 openSessionInEditorGroup + openInSidebar: in the view, no editor left', q1.ok && q2.ok && t5.length === 0 && w5.some((x) => /auxiliarybar|sidebar|panel/.test(x.part) && x.hasReply) ? 'PASS' : 'FAIL', `chat tabs=${t5.length}, widgets=${JSON.stringify(w5)}, panel=${p5 === uri ? 'same Uri' : p5}; q1=${JSON.stringify(q1)} q2=${JSON.stringify(q2)}; ${R.shotP4}`);

  // ---- P3: reload
  await exec('workbench.action.chat.openSessionInNewEditorGroup', [{ resource: { $uri: uri } }]);
  await sleep(2000);
  R.preReloadTabs = await chatTabs();
  fs.writeFileSync(path.join(out, 'session-uri.txt'), uri);
  await rig.bridge('workbench.action.reloadWindow', [], {}, 5000).catch(() => {});
  await sleep(6000);
  await waitFor(async () => {
    try {
      return (await call('__commands', [], 8000)).includes('pcs.tabs');
    } catch {
      return false;
    }
  }, 'the bridge after reload', 120000, 2000);
  await rig.installObservers().catch(() => {});
  await sleep(4000);
  const postTabs = await chatTabs();
  R.postReloadRestoredTabs = postTabs;
  await closeAll();
  const rr = await exec('workbench.action.chat.openSessionInNewEditorGroup', [{ resource: { $uri: uri } }]);
  await sleep(3500);
  const t6 = await chatTabs();
  const w6 = await widgets();
  R.shotP3 = await shot('p3-after-reload-open');
  R.P3 = { restoredTabs: postTabs, rr, tabs: t6, widgets: w6 };
  ev('P3 the Uri survives a window reload (opens the old transcript, not an empty chat)', rr.ok && t6.length === 1 && w6.some((x) => x.hasReply) ? 'PASS' : 'FAIL', `rr=${JSON.stringify(rr)} chat tabs=${t6.length} label=${JSON.stringify(t6[0]?.label)}, transcript has PCS-REPLY=${w6.some((x) => x.hasReply)}; ${R.shotP3}`);
} catch (e) {
  R.error = String((e && e.stack) || e);
  log('ERROR', e.message);
} finally {
  R.pcsLog = await pcsLog().catch(() => []);
  fs.writeFileSync(path.join(out, 'chat-switch-results.json'), JSON.stringify(R, null, 2));
  await session.shutdown(out);
  console.log('[chat-switch] results in', out);
}
