// Cockpit flows in the real window, against the stand-ins (X01-X09). Invented data only.
//   X01 queue rows: priority pills and sort order in Backlog, "Ongoing" for ad-hoc work, no "Development" label
//   X02 hover float, the narrow form, the cog / Configuration, Ctrl K
//   X03 Assign to me, then Start against jiraRest, the Undo toast
//   X04 a row click switches to its chat in place (never moves columns); T11: no chat creates one, a fast double click does not create two
//   X05 a Start run: stage pills along the way, a pipeline question with Yes / Answer in chat / No, answered through jobs_answerGate
//   X06 the Merge panel on a mergeable PR (statuses, Merge disabled when one fails), Merge, then Move to Done with the editable note
import fs from 'node:fs';
import path from 'node:path';
import { sleep, waitFor, journalLines } from './rig.mjs';
import { cleanLayout } from './ui.mjs';
import * as W from './worlds.mjs';
import { TICKET_MODEL } from './features-m3.mjs';
import { selectRowDom, settleLayout, openCockpit, cockpitSid, selectRow, clickUntil, rowsOf, focusText, clickRow, hoverText, setWindowBox, innerWidth, chatTabs, allTabs } from './cockpit-ui.mjs';

const T = (key, summary, status, assignee, extra = {}) => ({ key, summary, status, assignee, sprint: true, issuetype: 'Story', updatedDaysAgo: 1, createdDaysAgo: 10, ...extra });
const ACC = `Move the client to fetch.\n\n## Acceptance Criteria\n- src/client.js no longer requires \`request\`\n- src/client.js uses the built-in fetch\n- the test suite passes\n`;
export const COCKPIT_BOARD = [
  ...W.BOARD_BASE,
  T('ABC-201', 'Backlog: highest priority', 'Backlog', null, { sprint: false, priority: 'Highest' }),
  T('ABC-202', 'Backlog: low priority', 'Backlog', null, { sprint: false, priority: 'Low' }),
  T('ABC-203', 'Backlog: high priority', 'Backlog', null, { sprint: false, priority: 'High' }),
  T('ABC-204', 'Backlog: no priority at all', 'Backlog', null, { sprint: false, priority: null }),
  T('ABC-206', 'Backlog: lowest priority', 'Backlog', null, { sprint: false, priority: 'Lowest' }),
  T('ABC-301', 'Use fetch in the client (the Start target)', 'To Do', null, { description: ACC, priority: 'Medium' }),
];

/** A merge-ready world: PR 20 mine, approved, green, clean (Merge enabled); PR 21 mine, approved but CI red (Merge disabled); PR 22 behind. */
export function mergeWorld(w) {
  const sha = (c) => c.repeat(40);
  const approved = [{ id: 1, user: 'bob-dev', state: 'APPROVED' }];
  const green = [{ name: 'build', status: 'completed', conclusion: 'success' }];
  fs.writeFileSync(
    path.join(w.world, 'viewer-world.json'),
    JSON.stringify(
      {
        me: 'alice-dev',
        repos: {
          'acme/widget-api': {
            prs: {
              '20': { title: '[ABC-110] Trim the cache', author: 'alice-dev', head: sha('a'), headRef: 'feature/ABC-110-trim-cache', createdDaysAgo: 2, requested: [], mergeable: true, mergeableState: 'clean', reviews: approved, checks: green, threads: [{ isResolved: true }], diff: W.DIFF_12 },
              '21': { title: '[ABC-107] Stop a run half way', author: 'alice-dev', head: sha('b'), headRef: 'feature/ABC-107-stop', createdDaysAgo: 3, requested: [], mergeable: true, mergeableState: 'unstable', reviews: approved, checks: [{ name: 'build', status: 'completed', conclusion: 'success' }, { name: 'lint', status: 'completed', conclusion: 'failure' }], threads: [{ isResolved: true }], diff: W.DIFF_12 },
              '22': { title: '[ABC-108] Push that a hook refuses', author: 'alice-dev', head: sha('c'), headRef: 'feature/ABC-108-hook', createdDaysAgo: 4, requested: [], mergeable: true, mergeableState: 'behind', reviews: approved, checks: green, threads: [], diff: W.DIFF_12 },
            },
          },
          'acme/widget-web': { prs: {} },
        },
        compares: {},
      },
      null,
      2,
    ),
  );
}

const journalRows = (w, since = 0) => journalLines(w.journal).slice(since);
const jiraWrites = (rows) => rows.filter((e) => e.who === 'jira-rest' && e.write);
const shotTo = async (f, rig, dir, name, label) => f.shot(rig, path.join(dir, name), label);

export async function runCockpit(ctx, { screensDir = 'screens' } = {}) {
  const { rig, w, report } = ctx;
  W.setBoard(w, COCKPIT_BOARD);
  // Jira offers a way back to To Do (the Undo of Assign to me moves the ticket back when the transition allows it).
  fs.writeFileSync(path.join(w.world, 'jira-world.json'), JSON.stringify({ viewerWrites: true, transitions: { default: [{ id: '1', name: 'To Do' }, { id: '11', name: 'Backlog' }, { id: '21', name: 'In Progress' }, { id: '31', name: 'Done' }] }, search: [{ match: 'text ~', issues: [] }], created: { key: 'ABC-900' } }, null, 2));
  W.setModel(w, [...TICKET_MODEL, ...W.MODEL_BASE, { match: '.', answer: 'ok, noted.', label: 'any' }]);
  await sleep(500);

  // ---------------------------------------------------------------------------------------------------------- X01
  await report.feature('X01', 'Queue rows: Backlog priority pills and sort, Ongoing for ad-hoc work, no "Development"', async (f) => {
    const sid = await openCockpit(rig);
    await rig.eval(sid, "document.querySelector('[data-act=\"refresh\"]') && document.querySelector('[data-act=\"refresh\"]').click()").catch(() => {});
    await waitFor(async () => (await rowsOf(rig, sid)).some((r) => /ABC-201/.test(r.key ?? '')), 'the backlog rows', 60000, 800);
    const rows = await rowsOf(rig, sid);
    f.ev(`rows: ${rows.map((r) => `${r.group}/${r.tone}:${r.key}=${r.pill}`).join(' | ')}`);
    const backlog = rows.filter((r) => r.group === 'backlog');
    const names = ['Highest', 'High', 'Medium', 'Low', 'Lowest'];
    const rank = (r) => (names.includes(r.pill) ? names.indexOf(r.pill) : 99);
    const ranks = backlog.map(rank);
    f.check(ranks.every((x, i) => i === 0 || ranks[i - 1] <= x), 'Backlog rows are sorted by Jira priority, highest first, no priority last', backlog.map((r) => `${r.key}:${r.pill}`).join(', '));
    const by = (k) => rows.find((r) => r.key === k);
    f.check(by('ABC-201')?.pill === 'Highest' && by('ABC-201')?.tone === 'red', 'a Highest ticket shows the pill "Highest" in red', JSON.stringify(by('ABC-201')));
    f.check(by('ABC-203')?.pill === 'High' && by('ABC-203')?.tone === 'yellow', 'High is amber', JSON.stringify(by('ABC-203')));
    f.check(by('ABC-103')?.pill === 'Medium' && by('ABC-103')?.tone === 'green', 'Medium is green (fix 92, 2.0.1: Medium had no colour; the scheme is Critical red, High yellow, Medium green, Low grey)', JSON.stringify(by('ABC-103')));
    f.check(by('ABC-202')?.pill === 'Low' && by('ABC-202')?.tone === 'grey' && by('ABC-206')?.pill === 'Lowest' && by('ABC-206')?.tone === 'grey', 'Low and Lowest are grey', `${by('ABC-202')?.tone} ${by('ABC-206')?.tone}`);
    f.check(by('ABC-204')?.pill === 'Backlog', 'a ticket with no priority keeps the pill "Backlog" and sorts last', JSON.stringify(by('ABC-204')));
    f.check(backlog.findIndex((r) => r.key === 'ABC-204') === backlog.length - 1 || backlog.slice(backlog.findIndex((r) => r.key === 'ABC-204')).every((r) => rank(r) === 99), 'the unprioritised ticket is after every prioritised one', backlog.map((r) => r.key).join(','));
    f.check(!rows.some((r) => /^Development$/i.test(r.pill)), 'no row says "Development"', rows.map((r) => r.pill).join(','));
    // Fix 35: my ticket that J.O.B.S has not started shows "Pending Start" (not the Jira status); "In Progress" is for a ticket whose Dev chat J.O.B.S has; Ongoing is ad-hoc only.
    f.check(rows.filter((r) => r.group === 'running' && /^ABC-/.test(r.key ?? '')).every((r) => r.pill === 'Pending Start'), 'a running ticket of mine that J.O.B.S has not started shows "Pending Start" (fix 35; Ongoing is ad-hoc only)', rows.filter((r) => r.group === 'running').map((r) => `${r.key}:${r.pill}`).join(','));
    await shotTo(f, rig, screensDir, 'x01-queue-priority-pills.png', 'the queue with the Backlog priority pills');

    f.step('an ad-hoc chat: a plain @jobs turn becomes a running row "Ad-Hoc #n" with the pill Ongoing');
    await rig.bridge('workbench.action.chat.newChat').catch(() => {});
    await sleep(800);
    await rig.bridge('workbench.action.chat.open', [{ query: '@jobs what is in the queue today', modelSelector: { vendor: 'copilot', id: 'claude-haiku-5.5' } }]).catch(() => {});
    const adhoc = await waitFor(async () => (await rowsOf(rig, sid)).find((r) => /Ad-Hoc/i.test(r.title ?? '')), 'the ad-hoc row', 60000, 1000).catch(() => undefined);
    f.check(!!adhoc, 'the ad-hoc chat shows up in the queue', adhoc ? JSON.stringify(adhoc) : (await rowsOf(rig, sid)).map((r) => r.key).join(','));
    f.check(adhoc?.group === 'running' && adhoc?.pill === 'Ongoing', 'its pill is "Ongoing" and it sits in Running', JSON.stringify(adhoc));
    if (adhoc && /^chat-/.test(adhoc.key ?? '')) report.bug(`cosmetic: an ad-hoc queue row shows the internal id "${adhoc.key}" in its key column (states.ts: key = r.key ?? r.id); title "${adhoc.title}". Evidence: X01 row JSON.`);
    await shotTo(f, rig, screensDir, 'x01-queue-with-adhoc.png', 'the ad-hoc row');
    await rig.bridge('workbench.action.closeAuxiliaryBar').catch(() => {});
  });

  // ---------------------------------------------------------------------------------------------------------- X02
  await report.feature('X02', 'Hover float, the narrow form, the cog / Configuration, Ctrl K', async (f) => {
    await cleanLayout(rig, { keepSidebar: false });
    let sid = await openCockpit(rig, { clean: false });
    await sleep(800);
    const wide = await innerWidth(rig, sid);
    f.ev(`cockpit width ${wide}px`);
    f.step('hover a row: it widens in place over the Focus pane');
    const before = await rig.eval(sid, "(() => { const r = document.querySelector('.list .row').getBoundingClientRect(); return { w: r.width }; })()");
    await hoverText(rig, sid, '.list .row', /ABC-103/);
    await sleep(400);
    await hoverText(rig, sid, '.list .row', /ABC-103/);
    const floated = await waitFor(() => rig.eval(sid, "(() => { const e = document.querySelector('.rowfloat'); if (!e) return null; const r = e.getBoundingClientRect(); return { w: r.width, txt: e.innerText.replace(/\\s+/g, ' ').slice(0, 80) }; })()"), 'the hover float', 6000, 150).catch(() => undefined);
    f.check(!!floated && floated.w >= before.w, 'a hovered row is repeated as a float at least as wide as the row', JSON.stringify({ before, floated }));
    await shotTo(f, rig, screensDir, 'x02-hover-float.png', 'hover float');
    const off = await rig.frameBox(sid);
    await rig.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: off.x + off.w - 40, y: off.y + off.h - 60, button: 'none', buttons: 0 }, rig.wb);
    await sleep(700);
    f.check(await waitFor(() => rig.eval(sid, '!document.querySelector(".rowfloat")'), 'the float to go', 4000, 200).catch(() => false), 'the float goes when the mouse leaves');

    f.step('Ctrl K: the command box takes focus');
    await rig.eval(sid, "document.activeElement && document.activeElement.blur && document.activeElement.blur(); document.body.focus(); true");
    await rig.clickIn(sid, '.tb-box'); // focus inside the webview
    await rig.key('rawKeyDown', 'k', 'KeyK', 2, 75);
    await rig.key('keyUp', 'k', 'KeyK', 2, 75);
    const focused = await waitFor(() => rig.eval(sid, "document.activeElement && document.activeElement.id === 'cmd'"), 'the command box focus', 5000, 200).catch(() => false);
    f.check(focused, 'Ctrl K focuses the cockpit command box (real key input into the webview)', focused ? '' : `active element: ${await rig.eval(sid, "document.activeElement && (document.activeElement.tagName + '#' + document.activeElement.id)")}`);
    await rig.eval(sid, "document.getElementById('cmd').blur(); true");
    const ran = await rig.bridge('jobs.cockpit.focusCommand').catch((e) => ({ ok: false, error: e.message }));
    const viaCmd = await waitFor(() => rig.eval(sid, "document.activeElement && document.activeElement.id === 'cmd'"), 'focus via the command', 5000, 200).catch(() => false);
    f.check(viaCmd, 'the command jobs.cockpit.focusCommand (what the ctrl+k keybinding runs) focuses the command box too', viaCmd ? '' : `command: ${JSON.stringify(ran)}; active element: ${await rig.eval(sid, "document.activeElement && (document.activeElement.tagName + '#' + document.activeElement.id)")}`);
    await rig.eval(sid, "document.getElementById('cmd').blur(); true");

    // The cog opens the Configuration SHEET in place of the queue AND the focus; the crumb "<- Queue / Configuration" is the way back.
    f.step('the cog opens the Configuration sheet in place of the queue (2.1.0); the crumb goes back');
    const cfg = await clickUntil(() => rig.clickIn(sid, '.cog'), () => rig.eval(sid, "!!document.querySelector('.sheet') && document.body.classList.contains('cfg')"));
    f.check(cfg, 'the cog shows the Configuration sheet (body.cfg, .sheet)');
    const cards = await rig.eval(sid, "[...document.querySelectorAll('.sheet [data-act=\"cfg\"] b')].map((b) => b.textContent.trim())");
    f.check(cards.length >= 7, 'the sheet lists its rows (Settings, Setup, Agents, Mechanism, Expose, Commands, About)', cards.join(', '));
    f.check(await rig.eval(sid, "(document.querySelector('.crumb .here') || {}).textContent === 'Configuration' && !!document.querySelector('.crumb [data-act=\"back\"]')"), 'the top bar shows "<- Queue / Configuration"');
    f.check(await rig.eval(sid, "(() => { const q = document.querySelector('#queue'); return !q || getComputedStyle(q).display === 'none' || q.getBoundingClientRect().width === 0; })()"), 'the sheet REPLACES the queue in place (the queue is not beside it)');
    await shotTo(f, rig, screensDir, 'x02-configuration.png', 'Configuration');
    f.check(await clickUntil(() => rig.clickIn(sid, '.crumb [data-act="back"]'), () => rig.eval(sid, "!document.querySelector('.sheet') && document.querySelectorAll('.list .row').length > 0")), 'the crumb "<- Queue" returns to the queue');
    await clickUntil(() => rig.clickIn(sid, '.cog'), () => rig.eval(sid, "!!document.querySelector('.sheet')"));
    sid = await selectRowDom(rig, /ABC-103/);
    const left = await rig.eval(sid, "!document.querySelector('.sheet')");
    f.check(left, 'a click on a row leaves Configuration for that item', left ? '' : await focusText(rig, sid));
    await rig.bridge('workbench.action.closeAuxiliaryBar').catch(() => {});

    f.step('the narrow form (760 px or less): one column, no float');
    const sz = setWindowBox(rig, { x: 20, y: 20, w: 700, h: 900 });
    f.ev(`window resized: ${JSON.stringify(sz)}`);
    await sleep(2500);
    for (const c of ['workbench.action.closeSidebar', 'workbench.action.closeAuxiliaryBar', 'workbench.action.closePanel']) await rig.bridge(c).catch(() => {});
    await sleep(1500);
    sid = await openCockpit(rig, { clean: false });
    const nw = await innerWidth(rig, sid);
    const narrow = await rig.eval(sid, "(() => ({ queue: getComputedStyle(document.querySelector('#queue')).display, focus: getComputedStyle(document.querySelector('#focus')).display, mq: matchMedia('(max-width: 760px)').matches }))()");
    f.check(nw <= 760 && narrow.mq, 'the cockpit is 760 px or narrower and the narrow media query applies', `${nw}px ${JSON.stringify(narrow)}`);
    f.check((narrow.queue === 'none') !== (narrow.focus === 'none'), 'exactly one column shows at a time (queue or focus)', JSON.stringify(narrow));
    if (narrow.queue === 'none') await rig.clickIn(sid, '.back').catch(() => {});
    await sleep(600);
    await shotTo(f, rig, screensDir, 'x02-narrow-queue.png', 'narrow, the queue');
    await hoverText(rig, sid, '.list .row', /ABC-103/);
    await sleep(500);
    f.check(await rig.eval(sid, '!document.querySelector(".rowfloat")'), 'no hover float in the narrow form');
    f.ev(`narrow cog box: ${JSON.stringify(await rig.eval(sid, "(() => { const c = document.querySelector('.cog'); if (!c) return null; const r = c.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, disp: getComputedStyle(c).display }; })()"))}`);
    await rig.eval(sid, 'window.scrollTo(0, 0); true');
    const cfgN = await clickUntil(() => rig.clickIn(sid, '.cog'), () => rig.eval(sid, "!!document.querySelector('.sheet') && document.body.classList.contains('show-focus')"));
    f.check(cfgN, 'in the narrow form the cog shows Configuration in place of the queue', cfgN ? '' : await rig.eval(sid, "JSON.stringify({ cls: document.body.className, cfg: !!document.querySelector('.sheet'), q: getComputedStyle(document.querySelector('#queue')).display, fo: getComputedStyle(document.querySelector('#focus')).display, cog: (() => { const r = document.querySelector('.cog').getBoundingClientRect(); return [r.x, r.y]; })() })"));
    if (!cfgN) {
      await shotTo(f, rig, screensDir, 'x02-narrow-cog-nothing-visible.png', 'narrow: after the cog click the queue is still shown');
      report.bug('PRODUCT (narrow cockpit, <= 760 px): clicking the cog sets config=true in the panel (the .config page IS in #focus) but the body never gets the show-focus class, so the queue stays and Configuration stays hidden: the cog looks dead. The page script (render.ts) calls showFocusColumn(true) only for select; the view message for act config carries no showFocus. Evidence: X02, body class "cockpit vscode-dark", #queue display flex, #focus display none, screens/x02-narrow-cog-nothing-visible.png.');
      await rig.clickIn(sid, '.cog').catch(() => {});
    }
    if (cfgN) {
      await shotTo(f, rig, screensDir, 'x02-narrow-configuration.png', 'narrow, Configuration');
      f.check(await clickUntil(() => rig.clickIn(sid, '.crumb [data-act="back"]'), () => rig.eval(sid, "!document.body.classList.contains('show-focus') && getComputedStyle(document.querySelector('#queue')).display !== 'none'")), 'the crumb "<- Queue" returns to the queue (narrow)');
    }
    await clickUntil(() => rig.clickText(sid, '.list .row', /ABC-201/), () => rig.eval(sid, "document.body.classList.contains('show-focus')"));
    const shows = await rig.eval(sid, "document.body.classList.contains('show-focus') && getComputedStyle(document.querySelector('#focus')).display !== 'none'");
    f.check(shows, 'a click shows the focus column in place of the queue', '');
    await shotTo(f, rig, screensDir, 'x02-narrow-focus.png', 'narrow, the focus column');
    await rig.bridge('workbench.action.closeAllEditors').catch(() => {});
    await rig.bridge('workbench.action.closeAuxiliaryBar').catch(() => {});
    setWindowBox(rig, { x: 10, y: 10, w: 1800, h: 1060 });
    await sleep(2000);
  });

  // ---------------------------------------------------------------------------------------------------------- X02b
  await report.feature('X02b', 'A real first click on a hovered row (wide form) selects it', async (f) => {
    await rig.bridge('workbench.action.closeAllEditors').catch(() => {});
    await sleep(800);
    let sid = await openCockpit(rig);
    // The narrow step above restores the window; wait for the layout to be wide again before pressing (coordinates move with it).
    await waitFor(async () => ((await innerWidth(rig, (sid = await cockpitSid(rig)))) > 760 ? true : null), 'the wide form', 15000, 500).catch(() => undefined);
    const wide = await innerWidth(rig, sid);
    if (wide <= 760) f.skip('the cockpit is not in the wide form here');
    await rig.eval(sid, "document.getElementById('cmd').blur(); true");
    await hoverText(rig, sid, '.list .row', /ABC-105/);
    let hadFloat = await waitFor(() => rig.eval(sid, "!!document.querySelector('.rowfloat')"), 'the float', 4000, 150).catch(() => false);
    if (!hadFloat) {
      await hoverText(rig, sid, '.list .row', /ABC-105/);
      hadFloat = await waitFor(() => rig.eval(sid, "!!document.querySelector('.rowfloat')"), 'the float', 4000, 150).catch(() => false);
    }
    f.ev(`float present before the press: ${hadFloat}`);
    f.ev(`diagnostics: ${JSON.stringify(await rig.eval(sid, "(() => { const e = [...document.querySelectorAll('.list .row')].find((x) => /ABC-105/.test(x.textContent)); const r = e.getBoundingClientRect(); const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return { iw: innerWidth, ih: innerHeight, rect: [r.x, r.y, r.width, r.height], top: top && (top.className || top.tagName), hover: [...document.querySelectorAll(':hover')].map((h) => h.className || h.tagName).slice(-3) }; })()"))} frame ${JSON.stringify(await rig.frameBox(sid))}`);
    const box = await rig.eval(sid, "(() => { const e = [...document.querySelectorAll('.list .row')].find((x) => /ABC-105/.test(x.textContent)); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
    await rig.eval(sid, "(() => { window.__ev = []; for (const t of ['mousedown','mouseup','click','focusin']) document.addEventListener(t, (e) => window.__ev.push(t + ':' + (e.target.className || e.target.tagName) + (e.target.closest && e.target.closest('.rowfloat') ? '(float)' : '')), true); return true; })()");
    const off = await rig.frameBox(sid);
    for (const type of ['mousePressed', 'mouseReleased']) await rig.cdp.send('Input.dispatchMouseEvent', { type, x: box.x + off.x, y: box.y + off.y, button: 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0 }, rig.wb);
    await sleep(1800);
    sid = await cockpitSid(rig);
    const events = await rig.eval(sid, 'window.__ev || []').catch(() => []);
    const sel = (await rowsOf(rig, sid)).some((r) => r.sel && /ABC-105/.test(r.key));
    f.ev(`events in the page: ${JSON.stringify(events)}`);
    const ok = f.check(sel, 'the FIRST real click on a hovered row selects it', sel ? '' : `not selected; page events: ${JSON.stringify(events)}`);
    // (The float is pointer-events: none, render.ts .rowfloat: a press lands on the row itself. Triage 2026-10-26: this failed in the full run only because the narrow step before it had left the window small; fixed in the rig by restoring the window box on the chosen screen.)
    void ok;
  });
}
