// Item 12 LAB PROBE (not part of the feature suite): what a real VS Code does with a programmatic chat.
// Usage: node scripts/e2e/probe-item12.mjs [--out <dir>] [--mode explore|final]
//   explore: records every observation (history titles, naming routes, metadata round trip, second query) as JSON.
//   final:   after the feature is built, opens a handoff chat through jobs.openHandoff and prints the History title.
// Throwaway profile, secondary monitor, never activated, never touches another VS Code window (see rig.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { sleep, waitFor, extRoot, labRoot } from './rig.mjs';
import { boot } from './boot.mjs';
import * as W from './worlds.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const mode = opt('--mode', 'explore');
const out = path.resolve(opt('--out', path.join(extRoot, 'e2e-output', `probe-item12-${Date.now()}`)));
fs.mkdirSync(out, { recursive: true });
const pkg = JSON.parse(fs.readFileSync(path.join(extRoot, 'package.json'), 'utf8'));
const vsix = path.join(labRoot, 'dist', `jobs-${pkg.version}.vsix`);
const MODEL = { vendor: 'copilot', id: 'claude-sonnet-5.5' };
const results = {};
const log = (...a) => console.log('[probe]', ...a);
const chatText = (rig) => rig.wbEval("(document.querySelector('.interactive-session, .chat-widget') || { innerText: '' }).innerText");

/** The Chat History: the Agent Sessions list in the chat view (the sessions with their titles, newest first). */
async function titles(rig, tag) {
  if (!(await rig.wbEval("!!document.querySelector('.agent-sessions-viewer .agent-session-title')"))) {
    await rig.runPalette('Chat Agent Sessions: Show Agent Sessions Sidebar', { exact: false }).catch((e) => log('sessions sidebar', e.message));
    await sleep(2000);
  }
  const rows = await rig.wbEval("[...document.querySelectorAll('.agent-sessions-viewer .agent-session-item .agent-session-title')].map((e) => e.textContent.trim())");
  if (tag) await rig.shot(path.join(out, `history-${tag}.png`)).catch(() => {});
  return rows;
}
const echoCount = async (rig) => ((await chatText(rig)).match(/PROBE-HISTORY/g) || []).length;
const newSession = async (rig) => {
  await rig.bridge('workbench.action.chat.newChat').catch((e) => log('newChat', e.message));
  await sleep(1200);
};
const openQ = (rig, query) => rig.bridge('workbench.action.chat.open', [{ query, modelSelector: MODEL }]);

let session;
try { session = await boot({ vsix, overlay: true, screen: 'secondary', log }); } catch (e) { console.log('[probe] BOOT FAILED', e.message); process.exit(2); }
const { rig, w } = session;
try {
  W.setModel(w, [...W.MODEL_BASE, { match: '.', answer: 'ok', label: 'any' }]);
  const cmds = (await rig.bridge('__commands')).value;
  results.chatRenameCommands = cmds.filter((c) => /chat/i.test(c) && /(rename|title)/i.test(c));
  results.chatSessionCommands = cmds.filter((c) => /chat/i.test(c) && /(session|history|newChat|new$|openSession|delete|archive)/i.test(c));
  log('rename-ish commands', results.chatRenameCommands);
  fs.writeFileSync(path.join(out, 'chat-commands.txt'), cmds.filter((c) => /chat/i.test(c)).sort().join('\n'));

  if (mode === 'final') {
    // The built feature: jobs.openHandoff -> a History row with the exact title, routed to @jobs, loaded from the store, stamped, and a
    // decision made in the chat reaches the master as one short entry.
    await waitFor(async () => (await rig.bridge('__commands')).value.includes('jobs.openHandoff'), 'jobs.openHandoff to be registered', 90000, 1000);
    const master = () => {
      try {
        return JSON.parse(fs.readFileSync(path.join(w.data, 'User', 'globalStorage', 'filipemlsilva.jobs', 'context', 'master.json'), 'utf8'));
      } catch {
        return null;
      }
    };
    const r = await rig.bridge('jobs.openHandoff', [{ role: 'reviewer', key: 'PR-12', goal: 'acme/widget-api#12', modelSelector: MODEL }]);
    results.final_open_return = r;
    await waitFor(async () => /is open in this chat/.test(await chatText(rig)), 'the opening reply', 40000, 500).catch((e) => log(e.message));
    results.final_reply = (await chatText(rig)).replace(/\s+/g, ' ').slice(0, 700);
    results.final_titles_1 = await titles(rig, 'final1');
    log('titles after Review - PR-12', results.final_titles_1);
    // a turn in the chat: a model answer, then a decision
    W.setModel(w, [{ match: 'Which handoff', answer: 'This is the reviewer handoff on PR-12.', label: 'thread question' }, { match: 'I approve', answer: 'Noted.', label: 'thread decision' }, ...W.MODEL_BASE, { match: '.', answer: 'ok' }]);
    await rig.bridge('workbench.action.chat.focusInput');
    await sleep(600);
    await rig.typeText('Which handoff is this?');
    await sleep(400);
    await rig.enter();
    await waitFor(async () => /reviewer handoff on PR-12/.test(await chatText(rig)), 'the answer about the handoff', 60000, 600).catch((e) => log(e.message));
    const ask = (W_m) => W_m; void ask;
    results.final_answer_ok = /reviewer handoff on PR-12/.test(await chatText(rig));
    const modelAsk = fs.readFileSync(w.modelJournal, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.label === 'thread question');
    results.final_model_saw_handoff = !!modelAsk && /HANDOFF_BRIEF/.test(modelAsk.promptFull ?? '') && /dedicated chat of the reviewer handoff PR-12/.test(modelAsk.promptFull ?? '');
    await rig.typeText('I approve this review, go ahead and post it.').catch(() => {});
    await sleep(400);
    await rig.enter();
    await waitFor(async () => /Noted\./.test(await chatText(rig)), 'the decision answer', 60000, 600).catch((e) => log(e.message));
    await sleep(1500);
    const m = master();
    const h = m && m.handoffs.find((x) => x.ticket === 'PR-12');
    results.final_master = { handoff: h && { id: h.id, role: h.role, status: h.status, chat: h.chat, milestone: h.milestone, report: h.report, milestones: h.milestones.map((x) => x.name) }, decisions: m && m.decisions.map((d) => d.text), masterTurnLog: m && m.turnLog.length, handoffCount: m && m.handoffs.length };
    // two more handoffs: Dev and PO on a ticket
    results.final_open_dev = await rig.bridge('jobs.openHandoff', [{ role: 'dev', key: 'ABC-101', modelSelector: MODEL }]);
    await waitFor(async () => /Dev - ABC-101/.test(await chatText(rig)), 'the Dev reply', 40000, 500).catch((e) => log(e.message));
    results.final_open_po = await rig.bridge('jobs.openHandoff', [{ role: 'po', key: 'ABC-101', modelSelector: MODEL }]);
    await waitFor(async () => /PO - ABC-101/.test(await chatText(rig)), 'the PO reply', 40000, 500).catch((e) => log(e.message));
    await sleep(1500);
    results.final_titles = await titles(rig, 'final');
    log('final titles', results.final_titles);
    // reopening an existing handoff by id makes a NEW chat for the SAME handoff (no second entry)
    const m2 = master();
    results.final_handoff_count_after = m2 && m2.handoffs.length;
  } else {
    // (a) a new chat with a query: does it reach History, with what title?
    await newSession(rig);
    const r1 = await openQ(rig, '@jobs PROBE-ECHO alpha first line\nsecond line of the opening prompt');
    results.a_open1 = r1;
    await waitFor(async () => (await echoCount(rig)) >= 1, 'turn 1 echo', 40000, 500).catch((e) => log(e.message));
    await sleep(1500);
    results.a_titles = await titles(rig, 'a');
    log('titles after alpha', results.a_titles);

    // (c) metadata round trip: a second turn typed into the same session, then a third through chat.open (d).
    await rig.bridge('workbench.action.chat.focusInput');
    await sleep(600);
    await rig.typeText('PROBE-ECHO alpha turn two');
    await sleep(500);
    await rig.enter();
    await waitFor(async () => (await echoCount(rig)) >= 2, 'turn 2 echo', 40000, 500).catch((e) => log(e.message));
    results.c_turn2_text = (await chatText(rig)).replace(/\s+/g, ' ').match(/PROBE-HISTORY \[\{.*?\}\] END/g)?.pop() ?? '(none)';
    log('turn2', results.c_turn2_text);
    await openQ(rig, '@jobs PROBE-ECHO alpha turn three via chat.open');
    await waitFor(async () => (await echoCount(rig)) >= 3, 'turn 3 echo', 40000, 500).catch((e) => log(e.message));
    results.d_same_session_echoes = await echoCount(rig);
    results.d_turn3_text = (await chatText(rig)).replace(/\s+/g, ' ').match(/PROBE-HISTORY \[\{.*?\}\] END/g)?.pop() ?? '(none)';
    log('turn3', results.d_turn3_text);
    results.d_titles = await titles(rig, 'd');
    log('titles after turn 3 (still one alpha session?)', results.d_titles);

    // (b) route 1: /rename <title> sent into the session, in three orders
    await newSession(rig);
    await openQ(rig, '@jobs PROBE-ECHO beta opener');
    await waitFor(async () => (await echoCount(rig)) >= 1, 'beta echo', 40000, 500).catch(() => {});
    await openQ(rig, '/rename Review - PR-77').catch((e) => log('rename after', e.message));
    await sleep(3000);
    results.b1_after_response = await titles(rig, 'b1');
    log('route 1 (after the response)', results.b1_after_response);

    await newSession(rig);
    await openQ(rig, '@jobs PROBE-ECHO gamma opener');
    await openQ(rig, '/rename Dev - ABC-78').catch((e) => log('rename immediately', e.message)); // without waiting for the reply
    await sleep(6000);
    results.b1_immediate = await titles(rig, 'b1x');
    log('route 1 (immediately)', results.b1_immediate);

    await newSession(rig);
    await openQ(rig, '/rename PO - ABC-79').catch((e) => log('rename first', e.message)); // an empty session
    await sleep(2500);
    await openQ(rig, '@jobs PROBE-ECHO delta opener');
    await waitFor(async () => (await echoCount(rig)) >= 1, 'delta echo', 40000, 500).catch(() => {});
    await sleep(2000);
    results.b1_first = await titles(rig, 'b1y');
    log('route 1 (rename first, then the opener)', results.b1_first);

    // does a rename survive more turns?
    await openQ(rig, '@jobs PROBE-ECHO delta later turn');
    await waitFor(async () => (await echoCount(rig)) >= 2, 'delta turn 2', 40000, 500).catch(() => {});
    await sleep(2000);
    results.b1_survives = await titles(rig, 'b1z');

    // route 2: the command list (searched above)
    // route 3: the first line of the opening prompt
    await newSession(rig);
    await openQ(rig, '@jobs Review - PR-80 PROBE-ECHO route3 plain');
    await waitFor(async () => (await echoCount(rig)) >= 1, 'route3 echo', 40000, 500).catch(() => {});
    await newSession(rig);
    await openQ(rig, '@jobs /handoff Review - PR-81 PROBE-ECHO');
    await sleep(6000);
    await newSession(rig);
    await openQ(rig, '@jobs PROBE-ECHO\nReview - PR-82');
    await waitFor(async () => (await echoCount(rig)) >= 1, 'route3c echo', 40000, 500).catch(() => {});
    await sleep(2000);
    results.b3_titles = await titles(rig, 'b3');
    log('route 3 (first-line forms: PR-80 plain, PR-81 slash command, PR-82 second line)', results.b3_titles);
  }
} catch (e) {
  results.error = String(e && e.stack || e);
  log('ERROR', e.message);
} finally {
  fs.writeFileSync(path.join(out, 'probe-results.json'), JSON.stringify(results, null, 2));
  await session.shutdown(out);
  console.log('[probe] results in', out);
}
