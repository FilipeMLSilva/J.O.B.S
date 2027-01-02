// 2.6.0 Flow mode in the real window (X11), against the stand-ins. Invented data only. What a person would see and do, in order: the button is locked and
// says why; the seventh switch opens it and the cockpit offers it once; in Flow a ready ticket is taken without a click and its line moves; a pull request
// is merged only by the person's click; a lane opens and closes; the widths hold; Dev is one click away.
import fs from 'node:fs';
import path from 'node:path';
import { sleep, waitFor, journalLines } from './rig.mjs';
import { cleanLayout } from './ui.mjs';
import * as W from './worlds.mjs';
import { storageDir, TICKET_MODEL } from './features-m3.mjs';
import { mergeWorld } from './features-cockpit.mjs';
import { openCockpit, cockpitSid, clickUntil, askAny, askClick, setWindowBox, innerWidth } from './cockpit-ui.mjs';

const GATES = ['planning', 'validation', 'docs', 'commitPush', 'pr', 'reviews', 'decisions', 'openOnClick'];
const READY = { key: 'ABC-401', summary: 'Use fetch in the client', status: 'To Do', assignee: 'alice-dev', sprint: true, issuetype: 'Story', priority: 'High', updatedDaysAgo: 1, createdDaysAgo: 10, description: 'Move the client to fetch.\n\n## Acceptance Criteria\n- src/client.js no longer requires `request`\n- src/client.js uses the built-in fetch\n- the test suite passes\n' };
// two more that are ready: the three places are taken, and the second of them goes first only because the person ran it by hand
const LATER = { ...READY, key: 'ABC-402', summary: 'Show the version in the footer', priority: 'Medium' };
const LAST = { ...READY, key: 'ABC-403', summary: 'Sort the list by date', priority: 'Low' };
const switches = (on) => Object.fromEntries(GATES.map((g) => [`jobs.autonomous.skip.${g}`, on]));

export async function runFlow(ctx, { screensDir = 'screens' } = {}) {
  const { rig, w, report, outDir } = ctx;
  await report.feature('X11', 'Flow mode: locked until the eight switches are on, then ready tickets run by themselves and only a click merges', async (f) => {
    const shot = (name, label) => f.shot(rig, path.join(screensDir, name), label);
    const ev = async (js) => rig.eval(await cockpitSid(rig), js);
    const text = (sel) => ev(`(document.querySelector(${JSON.stringify(sel)}) || {}).innerText || ''`);
    const sees = (js, what, ms = 20000) => waitFor(async () => ((await ev(js).catch(() => false)) ? true : null), what, ms, 300).catch(() => false);
    const click = async (sel) => rig.clickIn(await cockpitSid(rig), sel);
    const mark = journalLines(w.journal).length;
    const writes = () => journalLines(w.journal).slice(mark).filter((e) => e.write);

    W.setBoard(w, [...W.BOARD_BASE, READY, LATER, LAST]);
    mergeWorld(w);
    // GitHub answers how far each branch is behind: without it a merge is rightly refused
    const vw = path.join(w.world, 'viewer-world.json');
    fs.writeFileSync(vw, JSON.stringify({ ...JSON.parse(fs.readFileSync(vw, 'utf8')), behindBy: { ['a'.repeat(40)]: 0, ['b'.repeat(40)]: 0, ['c'.repeat(40)]: 0 } }));
    // the agent's own choice of repository: the ticket names a file both have, and the answer names the one whose package uses it
    const pick = { match: 'You make one decision J.O.B.S would otherwise ask the developer', answer: JSON.stringify({ pick: ['ghe.example.test/acme/widget-api'], human: false, why: 'src/client.js and its package.json are there' }), label: 'decide-choice' };
    W.setModel(w, [pick, ...TICKET_MODEL, ...W.MODEL_BASE, { match: '.', answer: 'ok, noted.', label: 'any' }]);
    await rig.putSettings({ ...switches(false), 'jobs.flow.atOnce': 3 });
    await cleanLayout(rig, { keepSidebar: false });
    await openCockpit(rig, { clean: false });

    f.step('with a switch off the Flow button is there, locked, and names what is missing');
    const btn = '.segmode button[data-data="flow"]';
    f.check(await sees(`!!document.querySelector('${btn}')`, 'the Flow button'), 'the third mode button is there');
    const locked = JSON.parse(await ev(`(() => { const b = document.querySelector('${btn}'); return JSON.stringify({ off: b.disabled, tip: b.title }); })()`));
    f.check(locked.off && /Commit & Push/.test(locked.tip) && /Planning/.test(locked.tip), 'it is locked and its tip names the switches that are off', JSON.stringify(locked));
    await shot('x11-locked.png', 'Flow is locked');

    f.step('the seventh switch opens it: the cockpit offers it once');
    rig.approverPaused = true;
    await rig.putSettings(switches(true));
    await askClick(rig, await askAny(rig, /accountable/i, 30000), /I am accountable/i);
    rig.approverPaused = false;
    f.check(await sees(`!!document.querySelector('.fl-offer')`, 'the offer'), 'the offer says what Flow is and when it stops', (await text('.fl-offer')).replace(/\s+/g, ' ').slice(0, 300));
    f.check(!(await ev(`document.querySelector('${btn}').disabled`)), 'the button is open');
    await shot('x11-offer.png', 'the offer in Dev');

    f.step('Switch to Flow: no Start anywhere, the ready ticket is taken by itself');
    f.check(await clickUntil(() => click('.fl-offer [data-data="flow"]'), () => ev(`!!document.querySelector('.fl')`), { tries: 3, settle: 6000 }), 'one click and the Flow page is there');
    f.check(await ev(`document.querySelector('${btn}').classList.contains('on')`), 'the Flow button is the one that is lit');
    f.check(!(await ev(`[...document.querySelectorAll('.fl button')].some((b) => /^start/i.test(b.textContent.trim()))`)), 'the page has no Start button');
    const at = () => ev(`(() => { const l = document.querySelector('.lane[data-t="ABC-401"]'); return l ? l.getAttribute('aria-label') : ''; })()`);
    f.check(await sees(`!!document.querySelector('.lane[data-t="ABC-401"]')`, 'the lane of ABC-401', 90000), 'ABC-401 has its line, and nobody clicked', await at());
    await shot('x11-flow.png', 'Flow with a ticket under way');
    f.step('by hand: a ticket is offered only the flows it meets, and what was run by hand goes before the others');
    const menuOn = (key) => clickUntil(
      () => ev(`(() => { const e = document.querySelector('[data-t="${key}"]'); if (!e) return; const r = e.getBoundingClientRect(); e.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 30, clientY: r.top + 10 })); })()`),
      () => ev(`!!document.querySelector('.cm [data-data="run|${key}"]')`), { tries: 3, settle: 4000 });
    f.check((await menuOn('ABC-401')) && (await ev(`document.querySelector('.cm [data-data="run|ABC-401"]').disabled`)), 'one that is being worked on meets the conditions of no flow');
    f.check((await menuOn('ABC-403')) && !(await ev(`document.querySelector('.cm [data-data="run|ABC-403"]').disabled`)), 'the last of the ready ones can be run');
    f.check(await clickUntil(() => click('.cm [data-data="run|ABC-403"]'), () => ev(`!!document.querySelector('.cm [data-act="flows-run-on"]')`), { tries: 1, settle: 6000 }), 'the flows it meets are listed', (await text('.cm')).replace(/\s+/g, ' '));
    f.check((await ev(`[...document.querySelectorAll('.cm .mi')].map((b) => b.dataset.data).join(' ')`)) === 'development|ABC-403', 'and only those: Development');
    await shot('x11-by-hand.png', 'the flows a ticket meets');
    await click('.cm [data-data="development|ABC-403"]');
    f.check(await sees(`/has ABC-403/.test((document.querySelector('.tst') || {}).innerText || '')`, 'the words that it was taken', 10000), 'it says the flow has it', (await text('.tst')).replace(/\s+/g, ' '));
    f.check(await sees(`!!document.querySelector('.lane[data-t="ABC-403"]')`, 'the line of ABC-403', 15000), 'it has its line while it waits', await ev(`document.querySelector('.lane[data-t="ABC-403"]')?.getAttribute('aria-label') || ''`));
    const line = (key) => ev(`document.querySelector('.lane[data-t="${key}"]')?.getAttribute('aria-label') || ''`).catch(() => '');
    const began = {};
    let most = 0;
    const look = async () => {
      for (const k of ['ABC-402', 'ABC-403']) { const l = await line(k); if (l && !/Waits for its turn/.test(l)) began[k] ??= Date.now(); }
      most = Math.max(most, await ev(`document.querySelectorAll('.lane.tone-blue').length`).catch(() => 0));
    };
    const seen = new Set();
    const end = Date.now() + ((await at().catch(() => '')) ? 300000 : 0); // nothing began: there is nothing to follow
    while (Date.now() < end) {
      await look();
      const l = await at().catch(() => '');
      if (l && !seen.has(l)) { seen.add(l); f.ev(`${new Date().toISOString().slice(11, 19)} ${l}`); }
      if (/\. (Reviewers|Merge):/.test(l) || (await ev(`!!document.querySelector('.fl-ask')`).catch(() => false))) break;
      await sleep(1000);
    }
    await shot('x11-moved.png', 'where the ticket got to by itself');
    f.check(seen.size > 1, 'the line moved by itself', [...seen].join(' | '));
    f.ev(`asks: ${(await text('.fl-ask')).replace(/\s+/g, ' ').slice(0, 500) || 'nothing'}`);
    f.ev(`page: ${(await text('.fl')).replace(/\s+/g, ' ').slice(0, 1500)}`);
    f.check(!(await ev(`!!document.querySelector('.fl-ask, .askcard')`)), 'nothing stopped it to ask something it can settle itself');

    f.check(!began['ABC-403'] && !began['ABC-402'] && most <= 3, 'while the three places are taken neither of the ready ones began', `${JSON.stringify(began)}, at work at most: ${most}`);
    await rig.putSettings({ 'jobs.flow.atOnce': 4 });
    f.check(await waitFor(async () => (await look(), began['ABC-403'] ?? null), 'ABC-403 begins', 90000, 1000).catch(() => false), 'one more place: the one run by hand began', await line('ABC-403'));
    for (let n = 0; n < 10; n++) { await look(); await sleep(1000); }
    f.check(!began['ABC-402'], 'and the other ready one, of a higher priority, still waits', JSON.stringify(began));

    f.step('a pull request waits for the click: nothing was merged before it');
    f.check(await sees(`!!document.querySelector('.fl-merge [data-act="flow-merge"]')`, 'the merge card', 60000), 'PR #20 is offered to merge', (await text('.fl-merge')).replace(/\s+/g, ' '));
    const merged = () => journalLines(w.journal).slice(mark).filter((e) => e.merge === true);
    f.check(merged().length === 0, 'nothing was merged without the person', JSON.stringify(merged().slice(0, 2)));
    f.check(await clickUntil(() => click('.fl-merge [data-act="flow-merge"]'), async () => merged().length > 0, { tries: 2, settle: 15000 }), 'the click merged it', `${merged().length} merge(s); card: ${(await text('.fl-merge')).replace(/\s+/g, ' ')}`);
    f.check(merged().length <= 1, 'and only once', `${merged().length}`);

    f.step('a line opens its pane, Escape closes it, See everything goes to the ticket and back');
    f.check(await clickUntil(() => click('.lane[data-t="ABC-401"]'), () => ev(`!!document.querySelector('.fl-pane')`), { tries: 3, settle: 4000 }), 'the pane opens', (await text('.fl-pane')).replace(/\s+/g, ' ').slice(0, 300));
    await shot('x11-pane.png', 'the pane of a line');
    f.check(await clickUntil(() => click('.fl-pane [data-act="flow-all"]'), () => ev(`!!document.querySelector('.fl-crumb')`), { tries: 3, settle: 4000 }), 'See everything shows the whole ticket');
    await shot('x11-everything.png', 'everything about the ticket');
    f.check(await clickUntil(() => click('.fl-crumb [data-act="flow-all"]'), () => ev(`!!document.querySelector('.fl')`), { tries: 3, settle: 4000 }), 'the way back returns to Flow');

    f.step('the flows page: a ready-made flow is tried, agreed to and on; an edit waits beside it');
    const node = (id) => `.nd[data-n="${id}"]`;
    const pageText = async () => (await text('.fx')).replace(/\s+/g, ' ');
    f.check(await clickUntil(() => click('.fxtabs [data-act="flows-open"]'), () => ev(`!!document.querySelector('.fx [data-act="flows-pick"][data-data="development"]')`), { tries: 3, settle: 4000 }), 'one click and the flows are there', (await pageText()).slice(0, 400));
    await shot('x11-flows.png', 'the flows');
    await clickUntil(() => click('.top [data-act="flows-new"]'), () => ev(`!!document.querySelector('[data-act="flows-start-with"]')`), { tries: 3, settle: 4000 });
    await shot('x11-flows-new.png', 'a new flow');
    f.check(await clickUntil(() => click('[data-act="flows-start-with"][data-data="morning-list"]'), () => ev(`!!document.querySelector('${node('myWork')}')`), { tries: 3, settle: 4000 }), 'a ready-made one is drawn');
    f.check(await clickUntil(() => click('[data-act="flows-try"]'), () => ev(`document.querySelectorAll('.nd.mk').length === 3`), { tries: 2, settle: 15000 }), 'Try it marks every block');
    await click(node('myWork'));
    f.check(await sees(`!!document.querySelector('.sd .gave')`, 'what the block gave'), 'a block shows what it read', (await text('.sd')).replace(/\s+/g, ' ').slice(0, 260));
    await shot('x11-flows-try.png', 'a flow after Try it');
    await clickUntil(() => click('.bar [data-act="flows-on"]'), () => ev(`!!document.querySelector('[data-act="flows-agree"]')`), { tries: 2, settle: 5000 });
    await shot('x11-flows-consent.png', 'what it may do');
    f.check(await clickUntil(() => click('[data-act="flows-agree"]'), () => ev(`!!document.querySelector('.bar .pg-tgl.on[data-act="flows-on"]')`), { tries: 2, settle: 6000 }), 'agreed: it is on');
    await click(node('time'));
    await sees(`!!document.querySelector('.sd input[type="time"]')`, 'the time box');
    await ev(`(() => { const i = document.querySelector('.sd input[type="time"]'); i.value = '08:15'; i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    f.check(await sees(`/You changed it/.test((document.querySelector('.pp') || {}).innerText || '')`, 'the note that it changed'), 'a change of a flow that is on waits for the person');
    await shot('x11-flows-changed.png', 'an edit of a flow that is on');
    f.check(await clickUntil(() => click('[data-act="flows-add"][data-data^="time|"]'), () => ev(`!!document.querySelector('.pk')`), { tries: 2, settle: 5000 }), 'the plus shows the blocks there are');
    await shot('x11-flows-pick.png', 'the blocks there are');
    await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(600);

    f.step('a basic flow keeps its steps; a copy is yours to change');
    const list = () => clickUntil(() => click('[data-act="flows-home"]'), () => ev(`!!document.querySelector('[data-act="flows-pick"][data-data="development"]')`), { tries: 3, settle: 4000 });
    await list();
    f.check(await clickUntil(() => click('[data-act="flows-pick"][data-data="development"]'), () => ev(`document.querySelectorAll('.nd').length === 12`), { tries: 3, settle: 4000 }), 'its start and eleven steps are drawn', (await text('.bar')).replace(/\s+/g, ' '));
    await shot('x11-dev.png', 'the development, as it ships');
    await click(node('docs'));
    f.check(await sees(`!!document.querySelector('.sd')`, 'the panel of Docs') && !(await ev(`!!document.querySelector('.sd [data-act="flows-del"]')`)), 'a basic step cannot be deleted', (await text('.sd')).replace(/\s+/g, ' ').slice(0, 260));
    await shot('x11-dev-step.png', 'a step of the development');
    f.check(await clickUntil(() => click('.bar [data-act="flows-dup"]'), () => ev(`!!document.querySelector('.bar input.nmi')`), { tries: 1, settle: 6000 }), 'Make a copy opens one with a name of its own');
    await click(node('docs'));
    f.check(await clickUntil(() => click('.sd [data-act="flows-del"]'), () => ev(`!document.querySelector('${node('docs')}')`), { tries: 2, settle: 5000 }), 'in the copy Docs goes out');
    await clickUntil(() => click('.bar [data-act="flows-on"]'), () => ev(`!!document.querySelector('[data-act="flows-agree"]')`), { tries: 2, settle: 5000 });
    f.check(/documentation was not looked at/i.test(await text('.sd')), 'switching it on says what is left out', (await text('.sd')).replace(/\s+/g, ' ').slice(0, 500));
    await shot('x11-dev-consent.png', 'what the copy may do');

    f.step('Learn by doing goes on when the step is done');
    await list();
    f.check(!/cannot be read/.test(await text('.fx')), 'every line of the list is a flow: no file of J.O.B.S its own is shown as one', (await text('.fx')).replace(/\s+/g, ' ').slice(0, 400));
    await clickUntil(() => click('.top [data-act="flows-new"]'), () => ev(`!!document.querySelector('[data-act="flows-tour"]')`), { tries: 2, settle: 4000 });
    f.check(await clickUntil(() => click('[data-act="flows-tour"]'), () => ev(`/1 of 4/.test((document.querySelector('.pp') || {}).innerText || '')`), { tries: 1, settle: 6000 }), 'the first step is shown');
    await shot('x11-tour.png', 'Learn by doing');
    f.check(await clickUntil(() => click('[data-act="flows-try"]'), () => ev(`/2 of 4/.test((document.querySelector('.pp') || {}).innerText || '')`), { tries: 1, settle: 15000 }), 'Try it was pressed: the second one comes');
    await click('[data-act="flows-tour-end"]');

    f.step('beside a chat: nothing of the flows page is pushed out');
    await list();
    for (const [name, width] of [['beside', 1100], ['middle', 800], ['narrow', 560]]) {
      setWindowBox(rig, { w: width, h: 950 });
      await sleep(1500);
      const cut = await ev(`[...document.querySelectorAll('body *')].filter((e) => { const r = e.getBoundingClientRect(); const p = e.parentElement.getBoundingClientRect(); return r.width && r.right > innerWidth + 1 && p.right <= innerWidth + 1; }).slice(0, 4).map((e) => e.className || e.tagName).join(', ')`);
      f.check(!cut, `nothing is cut at the right (${name})`, cut);
      await shot(`x11-flows-${name}.png`, `the flows page, ${name}`);
    }
    setWindowBox(rig, { w: 1500, h: 950 });
    await sleep(1200);
    await clickUntil(() => click('.fxtabs [data-act="flows-close"]'), () => ev(`!!document.querySelector('.fl')`), { tries: 2, settle: 4000 });

    f.step('the widths: nothing runs sideways');
    for (const [width, name] of [[1500, 'wide'], [800, 'middle'], [480, 'narrow']]) {
      setWindowBox(rig, { w: width, h: 950 });
      await sleep(1500);
      const over = await ev(`(() => { const e = document.querySelector('.focuspane') || document.scrollingElement; return e.scrollWidth - e.clientWidth; })()`);
      f.check(over <= 1, `${name} (${await innerWidth(rig, await cockpitSid(rig))} px): nothing runs sideways`, `${over} px`);
      await shot(`x11-${name}.png`, `Flow, ${name}`);
    }
    setWindowBox(rig, { w: 1500, h: 950 });
    await sleep(1000);

    f.step('Ask J.O.B.S Flow: the chat where a flow is made in words');
    await click('[data-act="flows-chat"]');
    const chat = () => rig.wbEval("(document.querySelector('.interactive-session, .chat-widget') || { innerText: '' }).innerText");
    f.check(await waitFor(async () => (/work on my J\.O\.B\.S flows/.test(await chat().catch(() => '')) ? true : null), 'the chat of the flow agent', 30000, 500).catch(() => false), 'one click and the chat is there, with the request in it', (await chat().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300));
    await shot('x11-chat.png', 'the flow agent beside the page');
    // VS Code asks before it closes while a chat is still answering: the answer is waited for, so that the last step can close the window
    await waitFor(() => rig.wbEval("!document.querySelector('.interactive-session .codicon-stop-circle, .chat-widget .codicon-stop-circle')"), 'the chat to answer', 40000, 500).catch(() => undefined);
    await sleep(1500);

    f.step('back to Dev in one click; the switch stays where the person put it');
    f.check(await clickUntil(() => click('.segmode button[data-data="dev"]'), () => ev(`!document.querySelector('.fl') && document.querySelectorAll('.list .row').length > 0`), { tries: 3, settle: 6000 }), 'Dev shows the list again');
    f.check(!(await ev(`!!document.querySelector('.fl-offer')`)), 'the offer does not come back');
    fs.writeFileSync(path.join(outDir, 'x11-journal.json'), JSON.stringify(writes(), null, 1));
    await rig.putSettings(switches(false));

    f.step('VS Code closes: the flow that is on goes on without it');
    const flowsDir = path.join(storageDir(w), 'flows');
    f.check(fs.existsSync(path.join(flowsDir, 'background.config')), 'the process was prepared when the flow went on');
    const logged = () => { try { return fs.readFileSync(path.join(flowsDir, 'background.log'), 'utf8'); } catch { return ''; } };
    f.check(!/the flows go on here/.test(logged()), 'while the window was open it stood back', logged().slice(0, 300));
    await rig.cdp.send('Browser.close').catch(() => undefined); // a browser that closes does not always answer: the rig ends the call
    f.check(await waitFor(() => (rig.exited ? true : null), 'the window closes', 30000, 300).catch(() => false), 'the window closed');
    await waitFor(() => /the flows go on here/.test(logged()), 'the background process takes over', 140000, 1000).catch(() => undefined);
    f.check(/the flows go on here/.test(logged()), 'it took over after the window was closed', logged().slice(0, 600) || 'no log');
    fs.rmSync(path.join(flowsDir, 'background.config'), { force: true }); // the switch goes off: it ends by itself
    await waitFor(() => /ended: /.test(logged()), 'the background process ends', 45000, 1000).catch(() => undefined);
    f.check(/ended: it was switched off/.test(logged()), 'and it ends when the switch goes off', logged().slice(-300));
  });
}
