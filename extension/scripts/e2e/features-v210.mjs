//
import fs from 'node:fs';
import path from 'node:path';
import { sleep, waitFor } from './rig.mjs';
import { cleanLayout } from './ui.mjs';
import { openCockpit, cockpitSid, clickUntil } from './cockpit-ui.mjs';

const shotTo = (f, rig, dir, name, label) => f.shot(rig, path.join(dir, name), label);
const tabsNow = (rig) => rig.wbEval("[...document.querySelectorAll('.tabs-container .tab')].map((t) => t.getAttribute('aria-label') || t.textContent.trim()).join(' | ')");
const settingsJson = (rig) => (fs.existsSync(rig.settingsFile()) ? JSON.parse(fs.readFileSync(rig.settingsFile(), 'utf8').replace(/^﻿/, '') || '{}') : {});

/** The cockpit frame with the Configuration sheet open. */
export async function openSheet(rig) {
  let sid = await openCockpit(rig, { clean: false });
  if (!(await rig.eval(sid, "!!document.querySelector('.sheet')"))) {
    await clickUntil(() => rig.clickIn(sid, '.cog'), () => rig.eval(sid, "!!document.querySelector('.sheet')"));
    sid = await cockpitSid(rig);
  }
  return sid;
}

/** The frame of a menu page (Settings, Setup, Agents, Mechanism) by what only it has. */
export const pageFrame = (rig, pred, ms = 40000) => rig.findWebview(pred, ms);
const crumbOf = (rig, sid) => rig.eval(sid, "(() => { const c = document.querySelector('.pg-crumb'); return c ? c.innerText.replace(/\\s+/g, ' ').trim() : ''; })()");

export async function runV210(ctx, { screensDir = 'screens' } = {}) {
  const { rig, w, report } = ctx;
  await cleanLayout(rig, { keepSidebar: false });
  await openCockpit(rig, { clean: false });
  await sleep(4000);

  // ------------------------------------------------------------------------------------------------------------ Y01
  await report.feature('Y01', 'The Configuration sheet: seven rows, pills, Commands opens the palette on J.O.B.S (2.1.0, 2.2.0)', async (f) => {
    const sid = await openSheet(rig);
    const rows = await rig.eval(sid, "[...document.querySelectorAll('.sheet .cfgi')].map((r) => ({ id: r.dataset.data, name: r.querySelector('b').textContent.trim(), what: r.querySelector('small').textContent.trim(), pill: (r.querySelector('.pill') || {}).textContent || '' }))");
    f.check(rows.map((r) => r.name).join('|') === 'Settings|Setup|Configure in chat|Agents|Mechanism|Expose|Commands|About', 'eight rows in order (2.5.x added Configure in chat): Settings, Setup, Configure in chat, Agents, Mechanism, Expose, then Commands and About under a line', rows.map((r) => r.name).join('|'));
    f.check(!rows.some((r) => r.name === 'Home'), 'no Home row (2.2.0 cut Home; its place is Commands)');
    const settings = rows.find((r) => r.name === 'Settings');
    f.check(/^\d+ changed$/.test(settings?.pill ?? ''), 'Settings carries the blue "n changed" pill', settings?.pill);
    const expose = rows.find((r) => r.name === 'Expose');
    f.check(!expose?.pill, 'Expose has no pill while the mechanism is not exposed', expose?.pill);
    f.check(new RegExp(`^Version ${ctx.pkg.version.replaceAll('.', '\\.')}$`).test(rows.find((r) => r.name === 'About')?.what ?? ''), 'About says the version (the package own)', rows.find((r) => r.name === 'About')?.what);
    f.check(await rig.eval(sid, "!!document.querySelector('.sheet .hr') && (document.querySelector('.crumb .here') || {}).textContent === 'Configuration'"), 'the crumb says "<- Queue / Configuration" and a line sits above Commands');
    await shotTo(f, rig, screensDir, 'y01-sheet.png', 'the Configuration sheet');
    f.step('Commands: the command palette, filtered to J.O.B.S');
    await clickUntil(() => rig.clickIn(sid, '.sheet [data-data="commands"]'), () => rig.quickInputOpen(), { tries: 3, settle: 5000 });
    await sleep(900);
    const q = await rig.wbEval("(() => { const i = document.querySelector('.quick-input-box input'); return i ? i.value : null; })()");
    const st = await rig.quickInputState();
    f.check(typeof q === 'string' && /^>\s*J\.O\.B\.S: ?$/.test(q), 'the palette opens with ">J.O.B.S: " typed in it', String(q));
    const offenders = (st?.rows ?? []).filter((r) => !/J\.O\.B\.S/.test(`${r.label} ${r.desc ?? ''}`));
    f.check((st?.rows?.length ?? 0) >= 10 && offenders.length === 0, 'every listed command is a J.O.B.S command, and there are many', `${st?.rows?.length} rows; not J.O.B.S: ${offenders.map((r) => r.label).join(' | ')}`);
    await shotTo(f, rig, screensDir, 'y01-commands.png', 'Commands: the palette filtered to J.O.B.S');
    await rig.escape().catch(() => {});
    await sleep(500);
  });

  // ------------------------------------------------------------------------------------------------------------ Y02
  await report.feature('Y02', 'Settings: the bar, seven sections, search, the board id as a number, the chat target (2.1.0)', async (f) => {
    await cleanLayout(rig, { keepSidebar: false });
    await rig.bridge('jobs.openSettings').catch(() => {});
    const sid = await pageFrame(rig, "!!document.querySelector('#settings')");
    f.check(/(Queue|Back)\s*\/\s*Settings/.test(await crumbOf(rig, sid)), 'the bar says "<- Back / Settings" (it said Queue before 2.2)', await crumbOf(rig, sid));
    const idx = await rig.eval(sid, "[...document.querySelectorAll('.pg-body > nav a, .pg-body > aside a, .pg-idx a, .pg-index a, nav.pg-side a')].map((a) => a.textContent.trim()).filter(Boolean)");
    const groups = await rig.eval(sid, "[...document.querySelectorAll('section.pg-sec')].map((s) => (s.querySelector('h2, h3, .pg-lbl, .pg-st') || s).textContent.trim().replace(/\\s+/g, ' ').slice(0, 40))");
    f.ev(`index: ${JSON.stringify(idx)}; sections: ${JSON.stringify(groups)}`);
    f.check(['Connections', 'Jira board', 'Confluence', 'PO mode', 'Checks per repo', 'Budget', 'AWS', 'Notifications', 'Cockpit', 'Setup and Mechanism'].every((g, n) => groups[n]?.startsWith(g)) && groups.length === 10, 'the Settings page has ten sections in order (2.5.1 moved Models, Pipeline & autonomy and Advanced to the Agents and Mechanism pages): Connections, Jira board, Confluence, PO mode, Checks per repo, Budget, AWS, Notifications, Cockpit, Setup and Mechanism', JSON.stringify(groups));
    f.check(await rig.eval(sid, "!!document.getElementById('changed-n') && !!document.getElementById('filter')"), 'a "n changed" chip and a search box are in the bar');
    f.step('jobs.chat.switchTarget says Chat view by default (fix 14)');
    // /M3: the Pipeline group's keys left the Settings page (screenOf): the row is on the Mechanism page or the Agents screen now; read it wherever it is drawn
    const targetPred = "!!document.querySelector('.setting[data-key=\"jobs.chat.switchTarget\"]')";
    let target = null;
    for (const cmd of ['jobs.openMechanism', 'jobs.openAgents']) {
      await rig.bridge(cmd).catch(() => {});
      const s3 = await pageFrame(rig, targetPred, 15000).catch(() => undefined);
      if (!s3) continue;
      target = await rig.eval(s3, "(() => { const r = document.querySelector('.setting[data-key=\"jobs.chat.switchTarget\"]'); if (!r) return null; return { on: [...r.querySelectorAll('.pg-seg button.on, .pg-seg [aria-pressed=\"true\"]')].map((b) => b.textContent.trim()), txt: r.innerText.replace(/\s+/g, ' ').slice(0, 200) }; })()");
      break;
    }
    f.check(!!target && target.on.some((t) => /Chat view/i.test(t)), '"Where an item\'s chat opens when you click it" (now on the Mechanism or Agents page) shows "Chat view" selected', JSON.stringify(target));
    f.step('jobs.jira.boardId is a number with minus and plus (0 = the first Scrum board)');
    const board = await rig.eval(sid, "(() => { const r = document.querySelector('.setting[data-key=\"jobs.jira.boardId\"]'); if (!r) return null; const i = r.querySelector('input[type=number]'); return { has: !!r.querySelector('.pg-step'), value: i ? i.value : null }; })()");
    f.check(!!board?.has && board.value === '0', 'jobs.jira.boardId is a stepper that reads 0', JSON.stringify(board));
    await rig.eval(sid, "document.querySelector('.setting[data-key=\"jobs.jira.boardId\"]').scrollIntoView({ block: 'center' }); true");
    await sleep(400);
    await clickUntil(() => rig.clickIn(sid, '.setting[data-key="jobs.jira.boardId"] [data-step="1"]'), async () => (settingsJson(rig)['jobs.jira.boardId'] ?? 0) === 1, { tries: 3, settle: 5000 });
    f.check(settingsJson(rig)['jobs.jira.boardId'] === 1, 'plus saved it: settings.json holds jobs.jira.boardId = 1', JSON.stringify(settingsJson(rig)['jobs.jira.boardId']));
    f.check(await waitFor(() => rig.eval(sid, "(() => { const c = document.getElementById('changed-n'); const r = document.querySelector('.setting[data-key=\"jobs.jira.boardId\"]'); return !!r && r.dataset.changed === '1'; })()"), 'the row says Changed', 8000, 300).catch(() => false), 'the row is marked changed');
    await clickUntil(() => rig.clickIn(sid, '.setting[data-key="jobs.jira.boardId"] [data-step="-1"]'), async () => (settingsJson(rig)['jobs.jira.boardId'] ?? 0) === 0, { tries: 3, settle: 5000 });
    f.step('Search finds a setting by its words or key');
    await rig.eval(sid, "(() => { const e = document.getElementById('filter'); e.focus(); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(e, 'boardId'); e.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
    await sleep(600);
    const visible = await rig.eval(sid, "[...document.querySelectorAll('.setting')].filter((s) => s.offsetParent !== null).map((s) => s.dataset.key)");
    f.check(visible.length >= 1 && visible.length <= 3 && visible.includes('jobs.jira.boardId'), 'searching "boardId" leaves that setting visible and the rest hidden', JSON.stringify(visible));
    await shotTo(f, rig, screensDir, 'y02-settings-search.png', 'Settings searched');
    await rig.eval(sid, "(() => { const e = document.getElementById('filter'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(e, ''); e.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
  });

  // ------------------------------------------------------------------------------------------------------------ Y03
  await report.feature('Y03', 'The warm card: n of 8 questions skipped; a switch asks once and saves; Turn all off (2.1.0, 2.0.1 fix 11 and 42)', async (f) => {
    // The warm autonomy card lives on the Agents screen; the Settings page no longer has the switches
    await cleanLayout(rig, { keepSidebar: false });
    await rig.bridge('jobs.openAgents').catch(() => {});
    const sid = await pageFrame(rig, "!!document.querySelector('#autonomy') && !!document.querySelector('#settings')");
    await rig.eval(sid, "document.getElementById('autonomy').scrollIntoView({ block: 'start' }); true");
    const card = await rig.eval(sid, "(() => { const c = document.getElementById('autonomy'); return { n: document.getElementById('warn-n').textContent, txt: c.innerText.replace(/\\s+/g, ' '), keys: [...c.querySelectorAll('.setting')].map((s) => s.dataset.key) }; })()");
    f.check(card.keys.length === 8, 'the card holds EIGHT switches', card.keys.join(', '));
    f.check(card.keys.map((k) => k.replace('jobs.autonomous.skip.', '')).join(',') === 'planning,validation,docs,commitPush,pr,reviews,decisions,openOnClick', 'they are Planning, Validation, Documentation, Commit & Push, Pull request, Reviews, Development questions and Chat on a click', card.keys.join(', '));
    f.check(card.n === '0' && /0 of 8 questions skipped/i.test(card.txt), 'nothing is on by default: "0 of 8 questions skipped"', card.txt.slice(0, 160));
    f.check(/accountable/i.test(card.txt) && /Turn all off/.test(card.txt), 'the card says you are accountable and has Turn all off');
    await shotTo(f, rig, screensDir, 'y03-warm-card.png', 'the warm card');
    f.step('turn Planning on: the accountable warning is asked once, then it saves');
    rig.addRule(/Turn on autonomous mode/i, /I am accountable/i, { once: true });
    const sw = (k) => `.setting[data-key="jobs.autonomous.skip.${k}"] .pg-tgl`;
    await clickUntil(() => rig.clickIn(sid, sw('planning')), async () => settingsJson(rig)['jobs.autonomous.skip.planning'] === true, { tries: 3, settle: 9000 });
    f.check(settingsJson(rig)['jobs.autonomous.skip.planning'] === true, 'settings.json holds jobs.autonomous.skip.planning: true after the warning was accepted', String(settingsJson(rig)['jobs.autonomous.skip.planning']));
    await sleep(1200);
    f.check((await rig.eval(sid, "document.getElementById('warn-n').textContent")) === '1', 'the card counts "1 of 8"', await rig.eval(sid, "document.getElementById('warn-n').textContent"));
    f.check(await rig.eval(sid, "!!document.querySelector('.pg-saved, #saved-chip:not([hidden])')"), 'a "Saved" check shows', '');
    f.step('turn Validation on (no second warning in the same "on" period)');
    const d0 = (rig.dialogLog ?? []).length;
    await clickUntil(() => rig.clickIn(sid, sw('validation')), async () => settingsJson(rig)['jobs.autonomous.skip.validation'] === true, { tries: 3, settle: 9000 });
    f.check(settingsJson(rig)['jobs.autonomous.skip.validation'] === true && (rig.dialogLog ?? []).length === d0, 'it saved without a second warning', `dialogs ${d0} -> ${(rig.dialogLog ?? []).length}`);
    f.step('Turn all off');
    await clickUntil(() => rig.clickIn(sid, '#autonomy [data-all-off]'), async () => settingsJson(rig)['jobs.autonomous.skip.planning'] !== true && settingsJson(rig)['jobs.autonomous.skip.validation'] !== true, { tries: 3, settle: 9000 });
    const s = settingsJson(rig);
    f.check(['planning', 'validation'].every((k) => s[`jobs.autonomous.skip.${k}`] !== true), 'Turn all off switched them off in settings.json', JSON.stringify(Object.fromEntries(Object.entries(s).filter(([k]) => /autonomous/.test(k)))));
    f.check((await waitFor(() => rig.eval(sid, "document.getElementById('warn-n').textContent === '0'"), 'the card to say 0', 8000, 300).catch(() => false)), 'the card counts "0 of 8" again');
  });

  // ------------------------------------------------------------------------------------------------------------ Y04
  await report.feature('Y04', 'The chip says "Autonomous n of 8"; only all eight is "Autonomous on" (2.1.0)', async (f) => {
    const sid = await pageFrame(rig, "!!document.querySelector('#autonomy') && !!document.querySelector('#settings')");
    const sw = (k) => `.setting[data-key="jobs.autonomous.skip.${k}"] .pg-tgl`;
    const keys = ['planning', 'validation', 'docs', 'commitPush', 'pr', 'reviews', 'decisions', 'openOnClick'];
    const on = (k) => settingsJson(rig)[`jobs.autonomous.skip.${k}`] === true;
    // The chip is redrawn a moment after the settings change: read it until it says what is expected (or give the last reading back).
    const chip = async (want) => {
      await openCockpit(rig, { clean: false });
      let last = '';
      await waitFor(async () => {
        last = (await rig.eval(await cockpitSid(rig), "(document.querySelector('[data-act=\"autonomous\"]') || {}).innerText || ''")).replace(/\s+/g, ' ').trim();
        return want.test(last) ? true : null;
      }, 'the chip', 20000, 700).catch(() => undefined);
      return last;
    };
    const turn = async (k) => {
      const s = await pageFrame(rig, "!!document.querySelector('#autonomy') && !!document.querySelector('#settings')");
      rig.addRule(/Turn on autonomous mode/i, /I am accountable/i, { once: true });
      await rig.eval(s, `document.querySelector('${sw(k)}').scrollIntoView({ block: 'center' }); true`);
      await clickUntil(() => rig.clickIn(s, sw(k)), async () => on(k), { tries: 3, settle: 9000 });
    };
    // Settings and the cockpit are two editor tabs of the same group: show the page, flip, show the cockpit.
    await rig.bridge('jobs.openAgents').catch(() => {});
    await turn('planning');
    await rig.bridge('jobs.openAgents').catch(() => {});
    await turn('validation');
    let c = await chip(/Autonomous 2 of 8/);
    f.check(/Autonomous 2 of 8/.test(c), 'with Planning and Validation on the chip says "Autonomous 2 of 8"', c);
    await shotTo(f, rig, screensDir, 'y04-chip-2of7.png', 'the chip: 2 of 8');
    for (const k of ['docs', 'commitPush', 'pr']) {
      await rig.bridge('jobs.openAgents').catch(() => {});
      await turn(k);
    }
    c = await chip(/Autonomous 5 of 8/);
    f.check(/Autonomous 5 of 8/.test(c) && !/Autonomous on/.test(c), 'the five pipeline switches on, the other two off: "Autonomous 5 of 8", NOT "Autonomous on"', c);
    await rig.bridge('workbench.action.focusStatusBar').catch(() => {});
    const bar5 = await rig.wbEval("[...document.querySelectorAll('.statusbar-item')].map((e) => e.textContent.trim()).filter((t) => /AUTONOMOUS/i.test(t)).join('|')");
    // Cut the AUTONOMOUS status-bar item (the cockpit's chip is the one place that says it): its check is gone; the chip checks above and below stay.
    for (const k of ['reviews', 'decisions', 'openOnClick']) {
      await rig.bridge('jobs.openAgents').catch(() => {});
      await turn(k);
    }
    c = await chip(/Autonomous on/);
    f.check(/Autonomous on/.test(c), 'all seven on: the chip says "Autonomous on"', c);
    const bar7 = await waitFor(async () => {
      const t = await rig.wbEval("[...document.querySelectorAll('.statusbar-item')].map((e) => e.textContent.trim()).filter((t) => /AUTONOMOUS/i.test(t)).join('|')");
      return t || null;
    }, 'the AUTONOMOUS status-bar item', 15000, 500).catch(() => '');
    // (all seven: the chip check below says "Autonomous on")
    await shotTo(f, rig, screensDir, 'y04-chip-on.png', 'the chip: Autonomous on');
    f.step('put everything back (Turn all off)');
    await rig.bridge('jobs.openAgents').catch(() => {});
    const s2 = await pageFrame(rig, "!!document.querySelector('#autonomy') && !!document.querySelector('#settings')");
    await clickUntil(() => rig.clickIn(s2, '#autonomy [data-all-off]'), async () => !keys.some(on), { tries: 3, settle: 9000 });
    c = await chip(/Autonomous off/);
    f.check(/Autonomous off/.test(c), 'after Turn all off the chip says "Autonomous off"', c);
    void sid;
  });

  // ------------------------------------------------------------------------------------------------------------ Y05
  await report.feature('Y05', 'The Setup Wizard: four segments, the warm "Let the agent set it up" card, Do it by hand and back (2.1.0)', async (f) => {
    await cleanLayout(rig, { keepSidebar: false });
    await rig.bridge('jobs.openWizard').catch(() => {});
    const sid = await pageFrame(rig, "!!document.querySelector('.wz-segs')");
    f.check(/(Queue|Back)\s*\/\s*Setup/.test(await crumbOf(rig, sid)), 'the bar says "<- Back / Setup"', await crumbOf(rig, sid));
    const segs = await rig.eval(sid, "[...document.querySelectorAll('.wz-segs .wz-seg')].map((e) => e.innerText.replace(/\\s+/g, ' ').trim())");
    f.check(segs.length === 4 && /Scan/.test(segs[0]) && /Copilot probe/.test(segs[1]) && /Hand over/.test(segs[2]) && /Verify/.test(segs[3]), 'four segments: Scan, Copilot probe, Hand over, Verify', JSON.stringify(segs));
    await waitFor(async () => /Found|Missing/.test(await rig.text(sid)), 'the scan rows (Found / Missing)', 90000, 1000).catch(() => undefined);
    const text = await rig.text(sid);
    f.check(/Scan/.test(text) && /Found|Missing/.test(text) && /Set up J\.O\.B\.S/.test(text), 'step 1 (Scan) renders as rows with Found / Missing pills under the header "Set up J.O.B.S"', text.replace(/\s+/g, ' ').slice(0, 200));
    f.check(/Do it by hand/.test(text), '"Do it by hand" is offered');
    // Step 3 (the warm "Let the agent set J.O.B.S up for you?" card) is reached only after the Copilot probe passes, which needs a real signed-in Copilot: manual only (HUMAN-CHECKLIST 40, Setup wizard).
    f.ev(`step 3 warm card present now: ${/Let the agent set J\.O\.B\.S up/i.test(text)} (manual only otherwise)`);
    await shotTo(f, rig, screensDir, 'y05-wizard.png', 'the Setup Wizard');
    f.step('Do it by hand shows the old steps as rows; Back to guided setup returns');
    await clickUntil(() => rig.clickIn(sid, '[data-control="manualMode"]'), () => rig.eval(sid, "!!document.querySelector('[data-control=\"guidedMode\"]')"), { tries: 3, settle: 6000 });
    const manual = await rig.text(sid);
    f.check(/Back to guided setup/.test(manual) && /old step by step path/i.test(manual), 'by hand: the old step by step path, with "Back to guided setup"', manual.replace(/\s+/g, ' ').slice(0, 200));
    await clickUntil(() => rig.clickIn(sid, '[data-control="guidedMode"]'), () => rig.eval(sid, "!!document.querySelector('[data-control=\"manualMode\"]')"), { tries: 3, settle: 6000 });
    f.check(await rig.eval(sid, "!document.querySelector('[data-control=\"guidedMode\"]')"), 'Back to guided setup returns to the guided view');

    f.step('the keyboard alone: Tab reaches every control in order and shows where it is, Enter and Space press it');
    const LIVE = "[...document.querySelectorAll('button,input,select,textarea,a[href],[tabindex]')].filter((e) => !e.disabled && e.tabIndex >= 0 && e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden')";
    const NAME = "((e) => (e.dataset.control || e.dataset.act || e.id || '') + '|' + (e.getAttribute('aria-label') || e.innerText || e.name || '').replace(/\\s+/g, ' ').trim().slice(0, 40))";
    const idle = async () => (await new Promise((r) => setTimeout(r, 800)), await waitFor(() => rig.eval(sid, "!document.querySelector('[data-control=\"cancelBusy\"]')"), 'the scan to end', 60000));
    await idle();
    // nothing of the page is under the pointer: it rests on the page's own empty edge (outside the page, the page still thinks the mouse is on the last button)
    const edge = await rig.frameBox(sid);
    await rig.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(edge.x + 4), y: Math.round(edge.y + edge.h / 2), button: 'none', buttons: 0 }, rig.wb);
    const all = await rig.eval(sid, `${LIVE}.map(${NAME})`);
    await rig.eval(sid, `(${LIVE}[0]?.focus({ focusVisible: true }), true)`);
    const walked = [];
    const bare = [];
    for (let i = 0; i < all.length; i++) {
      const at = await rig.eval(sid, `(() => { const e = document.activeElement; if (!e || e === document.body || !document.hasFocus()) return null; const look = () => { const c = getComputedStyle(e); return [c.outlineStyle, c.outlineWidth, c.boxShadow, c.backgroundColor, c.color].join(); }; const a = look(); e.style.transition = 'none'; e.blur(); const b = look(); e.focus({ focusVisible: true }); return { n: ${NAME}(e), ring: a !== b }; })()`);
      if (!at) break;
      walked.push(at.n);
      if (!at.ring) bare.push(at.n);
      await rig.press('Tab', 'Tab', 9);
      await new Promise((r) => setTimeout(r, 120));
    }
    f.check(all.length > 1 && JSON.stringify(walked) === JSON.stringify(all), 'Tab reaches every control, in the order they are read', `${walked.length} of ${all.length}: ${all.filter((n) => !walked.includes(n)).join(', ') || 'none missed'}`);
    f.check(!bare.length, 'the control with the focus can be seen', bare.join(', ') || 'each looks different with the focus on it');
    await rig.eval(sid, "(document.querySelector('[data-control=\"manualMode\"]').focus(), true)");
    await rig.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, rig.wb); // a button is pressed by the character
    await rig.key('keyUp', 'Enter', 'Enter', 0, 13);
    f.check(await waitFor(() => rig.eval(sid, "!!document.querySelector('[data-control=\"guidedMode\"]')"), 'the steps by hand', 8000).catch(() => false), 'Enter presses "Do it by hand"');
    await rig.eval(sid, "(document.querySelector('[data-control=\"guidedMode\"]')?.focus(), true)");
    await rig.press(' ', 'Space', 32);
    f.check(await waitFor(() => rig.eval(sid, "!!document.querySelector('[data-control=\"manualMode\"]')"), 'the guided view', 8000).catch(() => false), 'Space presses "Back to guided setup"');
    await idle();
    await rig.eval(sid, "(document.querySelector('[data-step=\"scan\"] [data-control=\"goTo\"]')?.focus(), true)");
    await rig.press(' ', 'Space', 32);
    const key = await waitFor(() => rig.eval(sid, "(() => { const b = document.querySelector('[data-control=\"scan\"]'); if (!b || b.disabled || !b.getClientRects().length) return ''; b.focus(); return document.activeElement === b ? b.dataset.key : ''; })()"), 'the Scan step, open', 8000).catch(() => '');
    await rig.press(' ', 'Space', 32);
    await idle();
    f.check(key && (await waitFor(() => rig.eval(sid, `document.activeElement?.dataset.key === ${JSON.stringify(key)}`), 'the focus to come back', 8000).catch(() => false)), 'after "Detect again" the focus is back on it, not at the top of the page', key);
  });

  // ------------------------------------------------------------------------------------------------------------ Y06
  await report.feature('Y06', 'Agents and Mechanism: the same bar and crumb, rows, a search that filters (2.1.0)', async (f) => {
    for (const [cmd, name, pred] of [['jobs.openAgents', 'Agents', "!!document.querySelector('.pg-crumb') && /Agents/.test((document.querySelector('.pg-crumb .pg-here') || {}).textContent || '')"], ['jobs.openMechanism', 'Mechanism', "!!document.querySelector('.pg-crumb') && /Mechanism/.test((document.querySelector('.pg-crumb .pg-here') || {}).textContent || '')"]]) {
      await cleanLayout(rig, { keepSidebar: false });
      await rig.bridge(cmd).catch(() => {});
      const sid = await pageFrame(rig, pred);
      f.check(new RegExp(`(Queue|Back)\\s*/\\s*${name}`).test(await crumbOf(rig, sid)), `${name}: the bar says "<- Back / ${name}"`, await crumbOf(rig, sid));
      const body = await rig.text(sid);
      f.check(name === 'Agents' ? /repos/i.test(body) && /agent/i.test(body) : /Dev mode/.test(body) && /Research/.test(body), `${name} draws its content in the cockpit's panels`, body.replace(/\s+/g, ' ').slice(0, 120));
      const box = await rig.eval(sid, "!!document.querySelector('input')");
      f.check(box, `${name} has a search box in its bar`);
      await shotTo(f, rig, screensDir, `y06-${name.toLowerCase()}.png`, `the ${name} page`);
    }
  });

  // ------------------------------------------------------------------------------------------------------------ Y07
  await report.feature('Y07', 'The publisher is the new publisher: what is installed is filipemlsilva.jobs (2.1.0)', async (f) => {
    const extJson = path.join(w.ext, 'extensions.json');
    const list = fs.existsSync(extJson) ? JSON.parse(fs.readFileSync(extJson, 'utf8')) : [];
    const ids = list.map((e) => e.identifier?.id ?? '');
    f.check(ids.includes('filipemlsilva.jobs'), 'the profile\'s extensions list holds filipemlsilva.jobs', ids.join(', '));
    f.check(!ids.some((i) => /undefined_publisher/.test(i)), 'nothing is installed as undefined_publisher.jobs', ids.join(', '));
    const dirs = fs.readdirSync(w.ext).filter((d) => /jobs/.test(d));
    f.check(dirs.some((d) => d.startsWith(`filipemlsilva.jobs-${ctx.pkg.version}`)), `the extension folder is filipemlsilva.jobs-${ctx.pkg.version}`, dirs.join(', '));
    const gs = path.join(w.data, 'User', 'globalStorage');
    const stores = fs.existsSync(gs) ? fs.readdirSync(gs) : [];
    f.check(stores.includes('filipemlsilva.jobs') && !stores.includes('undefined_publisher.jobs'), 'its global storage is globalStorage/filipemlsilva.jobs (and no old folder on a machine that never had 2.0.1: no handover, no message)', stores.join(', '));
    const toasts = (await rig.seen('toasts', 0)).map((t) => t.msg);
    f.check(!toasts.some((m) => /previous install|copied over/i.test(m)), 'no "data from the previous install was copied" message on a machine that never had 2.0.1', toasts.join(' | ').slice(0, 200));
    const sid = await openCockpit(rig, { clean: true });
    const rows = await rig.eval(sid, "[...document.querySelectorAll('.list .row')].map((r) => r.textContent.replace(/\s+/g, ' '))");
    f.check(!rows.some((r) => /Old install/.test(r)), 'and no "Old install" row in Needs you', rows.join(' | ').slice(0, 200));
  });

  await report.feature('Y08', 'A command that runs is counted for "Learned preferences", and nothing but its name is kept (the wrapped registerCommand)', async (f) => {
    const file = path.join(w.data, 'User', 'globalStorage', 'filipemlsilva.jobs', 'usage.jsonl');
    const events = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
    const runs = () => events().filter((e) => e.tool === 'jobs.showStatus').length;
    const before = runs();
    await rig.runPalette('J.O.B.S: Show Status');
    const counted = await waitFor(async () => runs() > before, 'the run in usage.jsonl', 15000, 300).then(() => true, () => false);
    f.check(counted && runs() === before + 1, 'one run of the command, one line', `${before} -> ${runs()}`);
    const last = events().filter((e) => e.tool === 'jobs.showStatus').at(-1) ?? {};
    f.check(Object.keys(last).every((k) => ['at', 'tool', 'mode', 'repo', 'kind', 'outcome', 'correction'].includes(k)) && !/[\\/]/.test(String(last.repo ?? '')), 'the line holds a name, a time and a closed list of words; the folder only as a hash', JSON.stringify(last));
    await rig.escape().catch(() => {});
  });
}
