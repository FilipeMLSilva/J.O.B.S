#!/usr/bin/env node
// The guided setup in a real VS Code window (stand-ins, invented data). NOT part of `verify`; needs a desktop.
// Usage: node scripts/e2e-stage-g.mjs --theme dark|light [--out <dir>]
// Seven flows: Scan, Copilot probe, handover (open once, second click focuses), a setup tool writes its setting, the secret gap, Verify + Fix in chat, Do it by hand.
import '../../scripts/use-data-tmp.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { extRoot, labRoot, sleep, waitFor } from './e2e/rig.mjs';
import { Report } from './e2e/report.mjs';
import { boot } from './e2e/boot.mjs';
import { cleanLayout } from './e2e/ui.mjs';
import { chatTabs } from './e2e/cockpit-ui.mjs';
import { setModel } from './e2e/worlds.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const theme = opt('--theme', 'dark');
const outDir = path.resolve(opt('--out', 'e2e-output/stage-g'));
fs.mkdirSync(outDir, { recursive: true });
const cands = fs.readdirSync(path.join(labRoot, 'dist')).filter((f) => /^jobs-\d+\.\d+\.\d+\.vsix$/.test(f)).sort();
const vsix = path.join(labRoot, 'dist', cands.at(-1));
const report = new Report(path.join(outDir, `report-${theme}`));
const PCS = path.join(extRoot, 'scripts', 'e2e', 'probes', 'chat-switch-ext');
const SECRET = 'pat-E2E-SECRET-7788';
const TITLE = 'Agentic Setup Wizard';
let session;
let code = 0;
try {
  session = await boot({
    vsix, overlay: true, screen: 'primary', report, launchArgs: [`--extensionDevelopmentPath=${PCS}`],
    settings: { 'workbench.colorTheme': theme === 'light' ? 'Default Light Modern' : 'Default Dark Modern' },
  });
  const { rig, w } = session;
  setModel(w, [{ match: 'setup check', answer: 'ok', label: 'wizard: Copilot connect' }]);
  rig.addRule(/J\.O\.B\.S setup|setup agent|Set jobs\./i, /^(allow|continue|yes)/i);
  await sleep(6000);
  const shot = async (f, name, label) => f.shot(rig, `g-${theme}-${name}.png`, label);
  const flat = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();

  await cleanLayout(rig);
  await rig.runPalette('J.O.B.S: Open Setup Wizard');
  let sid = await rig.findWebview("document.querySelector('.wz-rail-item')", 90000);
  const refind = async () => { await rig.runPalette('J.O.B.S: Open Setup Wizard'); sid = await rig.findWebview("document.querySelector('.wz-rail-item')", 30000); };
  const idle = async () => {
    await sleep(500);
    return waitFor(async () => (await rig.eval(sid, "!document.querySelector('.wz-working')")) || null, 'the wizard to be idle', 90000, 300);
  };
  const stepText = () => rig.eval(sid, "(document.querySelector('.wz-step:not([hidden])') || document.body).innerText");
  const ctl = async (name) => rig.clickIn(sid, `.wz-step:not([hidden]) [data-control="${name}"]`);
  const rail = () => rig.eval(sid, "[...document.querySelectorAll('.wz-rail-item')].map(b => b.textContent.trim().replace(/\\s+/g,' '))");
  const cur = () => rig.eval(sid, "(document.querySelector('.wz-step:not([hidden])') || {}).dataset?.step");

  await report.feature('G1', 'The wizard opens on Scan with the scan results (4 guided steps)', async (f) => {
    await idle();
    const r = await rail();
    f.check(r.length === 4 && /Scan/.test(r[0]) && /Copilot probe/.test(r[1]) && /Hand over to the agent/.test(r[2]) && /Verify/.test(r[3]), 'the rail lists the four guided steps', r.join(' / '));
    f.check((await cur()) === 'scan', 'the wizard opens on Scan');
    const t = await stepText();
    f.check(/Copilot Chat|GitHub CLI/.test(t) && !/[{}[\]]|\[object|undefined|NaN/.test(t), 'Scan shows plain findings, no JSON', flat(t).slice(0, 200));
    await shot(f, '1-scan', 'step 1 Scan');
  });

  await report.feature('G2', 'The Copilot probe passes (or shows its fix)', async (f) => {
    await ctl('next');
    await idle();
    f.check((await cur()) === 'copilot', 'Continue goes to the Copilot probe');
    await ctl('copilotTest');
    await idle();
    const t = flat(await stepText());
    f.check(/Copilot: reply in/.test(t) || /did not pass/.test(t), 'the probe shows a verdict', t.slice(0, 220));
    const ok = /Copilot: reply in/.test(t);
    if (!ok) f.ev(`probe did not pass on this rig: ${t.slice(0, 200)}`);
    await shot(f, '2-copilot', 'step 2 Copilot probe');
  });

  await report.feature('G3', '"Set it up in chat" opens the Agentic Setup Wizard chat, auto-submits; a second click focuses', async (f) => {
    await ctl('next');
    await idle();
    if ((await cur()) !== 'setup') await rig.clickIn(sid, '.wz-rail-item[data-arg="2"]').catch(() => {});
    await idle();
    const o = flat(await stepText());
    f.check(/I found \d+ repositor/.test(o) && /Autonomous mode stays off/.test(o) && /Set it up in chat/.test(o), 'the overview is plain language and has the one button', o.slice(0, 260));
    await shot(f, '3-handover', 'step 3 Hand over to the agent');
    await rig.bridge('workbench.action.chat.newChat').catch(() => {});
    await ctl('handoverStart');
    await sleep(6000);
    let tabs = await chatTabs(rig).catch(() => []);
    f.ev(`chat tabs after click 1: ${JSON.stringify(tabs)}`);
    const text1 = flat(await rig.wbEval("(document.querySelector('.interactive-session, .chat-widget') || { innerText: '' }).innerText"));
    f.ev(`chat text after click 1: ${text1.slice(0, 300)}`);
    f.check(tabs.some((t) => t.label === TITLE) || text1.includes('Set up J.O.B.S for me'), 'the chat named "Agentic Setup Wizard" is open or the prompt reached the chat', JSON.stringify(tabs));
    f.check(/Set up J\.O\.B\.S for me/.test(text1) || tabs.some((t) => t.label === TITLE), 'the setup prompt was auto-submitted (visible in the chat)', text1.slice(0, 160));
    const n1 = tabs.filter((t) => t.label === TITLE).length;
    await ctl('handoverStart');
    await sleep(3000);
    tabs = await chatTabs(rig).catch(() => []);
    const n2 = tabs.filter((t) => t.label === TITLE).length;
    const text2 = flat(await rig.wbEval("(document.querySelector('.interactive-session, .chat-widget') || { innerText: '' }).innerText"));
    f.check(n2 === n1, 'the second click made no second chat', `${n1} -> ${n2}`);
    f.check((text2.match(/Set up J\.O\.B\.S for me/g) ?? []).length <= (text1.match(/Set up J\.O\.B\.S for me/g) ?? []).length, 'and did not submit the prompt again');
    f.check(/already open|brought to the front|is open/.test(flat(await stepText())), 'the wizard says the chat was brought to the front', flat(await stepText()).slice(-160));
    f.ev('NOT PROVABLE on this rig: Copilot is signed out, so the Setup agent never runs a turn (no tool calls from the chat itself); the tools are proven by direct invocation in G4/G5.');
    await shot(f, '3b-chat', 'after the handover');
  });

  await report.feature('G4', 'A setup tool invoked directly writes its setting; Settings shows it; an unknown key is refused', async (f) => {
    const tools = (await rig.bridge('__tools')).value ?? [];
    f.check(['jobs_setupRead', 'jobs_setupApply', 'jobs_setupSecret', 'jobs_setupVerify'].every((n) => tools.some((t) => t.name === n)), 'the four setup tools are registered', tools.filter((t) => /setup/.test(t.name)).map((t) => t.name).join(', '));
    const read = (await rig.bridge('__invokeTool', [], { name: 'jobs_setupRead', input: {} }, 60000)).value ?? '';
    f.check(/jobs\.jira\.url/.test(read) && /token: not stored/.test(read), 'jobsSetupRead lists the settings and the token state', flat(read).slice(0, 200));
    const before = (await rig.bridge('__config', [], { section: '', key: 'jobs.jira.url' })).value;
    const applied = await rig.bridge('__invokeTool', [], { name: 'jobs_setupApply', input: { key: 'jobs.jira.url', value: 'https://acme.atlassian.net' } }, 60000);
    f.ev(`apply result: ${JSON.stringify(applied).slice(0, 240)}`);
    const after = (await rig.bridge('__config', [], { section: '', key: 'jobs.jira.url' })).value;
    f.check(after === 'https://acme.atlassian.net', 'the setting holds exactly the written value', `${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    const bad = (await rig.bridge('__invokeTool', [], { name: 'jobs_setupApply', input: { key: 'jobs.autonomous.skip.pr', value: true } }, 60000)).value ?? '';
    const autonomy = (await rig.bridge('__config', [], { section: '', key: 'jobs.autonomous.skip.pr' })).value;
    f.check(/Refused/.test(bad) && autonomy !== true, 'an unknown key (autonomy) is refused and not written', flat(bad));
    await rig.runPalette('J.O.B.S: Settings');
    const ssid = await rig.findWebview("document.body.innerText.includes('jobs.jira.url')", 30000);
    const seen = await waitFor(async () => (await rig.eval(ssid, "[...document.querySelectorAll('input,textarea')].some(i => i.value === 'https://acme.atlassian.net')")) || null, 'the Settings page to show the value', 20000, 400).catch(() => false);
    f.check(seen === true, 'the Settings page shows the value the tool wrote');
    await shot(f, '4-settings', 'Settings shows the written value');
  });

  await report.feature('G5', 'The secret gap opens the secure input; nothing leaks into the chat or the log', async (f) => {
    const p = rig.bridge('__invokeTool', [], { name: 'jobs_setupSecret', input: { which: 'jira' } }, 90000);
    await rig.answerInput(SECRET);
    const res = (await p).value ?? '';
    f.check(/is stored/.test(res) && !res.includes(SECRET), 'the tool answers "stored" and never the value', res);
    const read = (await rig.bridge('__invokeTool', [], { name: 'jobs_setupRead', input: {} }, 60000)).value ?? '';
    f.check(/jira token: stored/.test(read) && !read.includes(SECRET), 'jobsSetupRead reports stored, not the value');
    const chat = await rig.wbEval("(document.querySelector('.interactive-session, .chat-widget') || { innerText: '' }).innerText").catch(() => '');
    const logText = rig.extLog.map((l) => l.text).join('\n');
    const journal = fs.readFileSync(w.modelJournal, 'utf8');
    f.check(!String(chat).includes(SECRET), 'the secret is not in the chat');
    f.check(!logText.includes(SECRET), 'the secret is not in the extension host log');
    f.check(!journal.includes(SECRET), 'the secret is not in the model journal');
  });

  await report.feature('G6', 'Verify shows per-item verdicts; "Fix in chat" focuses the chat with that item', async (f) => {
    await refind();
    for (let i = 0; i < 4 && (await cur()) !== 'verify'; i++) {
      await rig.clickIn(sid, '.wz-rail-item[data-arg="8"]').catch(() => {});
      await sleep(1200);
    }
    f.ev('step now: ' + (await cur()) + ' :: ' + flat(await stepText()).slice(0, 200));
    await ctl('verifyAll');
    await idle();
    const rows = await rig.eval(sid, "[...document.querySelectorAll('.wz-step:not([hidden]) .wz-proof')].map(l => ({c: l.className, t: l.innerText.replace(/\\s+/g,' ').trim()}))");
    f.check(rows.length >= 3, 'one verdict per item', rows.map((r) => r.t).join(' | ').slice(0, 300));
    await shot(f, '5-verify', 'step 4 Verify');
    const fix = await rig.eval(sid, "!!document.querySelector('.wz-step:not([hidden]) [data-control=\"fixInChat\"]')");
    f.check(fix === true || !rows.some((r) => /fail/.test(r.c)), 'a failed item offers Fix in chat', String(fix));
    if (fix) {
      const before = (await chatTabs(rig).catch(() => [])).filter((t) => t.label === TITLE).length;
      await ctl('fixInChat');
      await sleep(4000);
      const after = (await chatTabs(rig).catch(() => [])).filter((t) => t.label === TITLE).length;
      const text = flat(await rig.wbEval("(document.querySelector('.interactive-session, .chat-widget') || { innerText: '' }).innerText"));
      f.check(after === before, 'Fix in chat made no second chat', `${before} -> ${after}`);
      f.check(/This setup check failed/.test(text), 'the item reached the chat as the query', text.slice(-200));
    }
  });

  await report.feature('G7', '"Do it by hand" reaches the old steps', async (f) => {
    for (let i = 0; i < 4 && (await cur()) !== 'setup'; i++) {
      await rig.clickIn(sid, '.wz-rail-item[data-arg="2"]').catch(() => {});
      await sleep(1200);
    }
    await idle();
    await ctl('manualMode');
    await sleep(800);
    const r = await rail();
    f.check(r.length === 9, 'the nine manual steps are reachable', r.join(' / '));
    await rig.clickIn(sid, '.wz-rail-item[data-arg="5"]');
    await sleep(800);
    f.check(/Jira/.test(flat(await stepText())), 'the old Jira step opens');
    f.check(await rig.eval(sid, "!!document.querySelector('[data-control=\"guidedMode\"]')"), 'and there is a way back to the guided setup');
    await shot(f, '6-by-hand', 'manual steps');
  });
} catch (e) {
  code = 2;
  console.error(e);
} finally {
  const file = report.write({ title: `Stage G (${theme})` });
  console.log(`[stage-g] report ${file}`);
  await session?.shutdown(path.join(outDir, `report-${theme}`));
}
console.log(`[stage-g] done (${theme}) exit ${code}`);
process.exit(code);
