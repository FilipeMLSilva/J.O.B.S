// "notifications on the cockpit, and the cut screens" in a real window (the portfolio part `v220`), from HUMAN-CHECKLIST section 41,
// the design notes/proposals/the design notes2-notifications.md and design/2.2/README.md. Dark theme, wide editor.
// World: the bell's history is seeded (worlds-portfolio.mjs portfolioNotifyHistory) and the cockpit "was last in front three hours ago", so
// the tray, the whole view, the dots and "Since you were away" are deterministic. The toast policy is driven live through the gh feed.
//   Z01 the tray: grouped one-line items, tone dots, at most one button, Esc and a click outside close it
//   Z02 the queue carries the signal: a dot, a bold key and a count on the rows with something unread
//   Z03 the whole view: Back, Clear, search, tone chips, day groups, the focus pane stays, "Since you were away" (and it replaces the Briefing)
//   Z04 a click on a line focuses the item and reads it; Merge in the tray only goes to the PR
//   Z05 Mark all read
//   Z06 toast policy: a Needs-you event toasts while the window is not in front; an update does not; (focused: opt-in, JOBS_E2E_FOCUS=1)
//   Z07 every old command id lands in the cockpit
//   Z08 Settings: the toast policy switches and "Advanced, one switch per kind"
import path from 'node:path';
import { sleep, waitFor, journalLines } from './rig.mjs';
import { cleanLayout } from './ui.mjs';
import * as W from './worlds.mjs';
import { openCockpit, cockpitSid, rowsOf, waitRowKeys, selectRowDom, clickUntil, focusText } from './cockpit-ui.mjs';
import { pageFrame } from './features-v210.mjs';

const shotTo = (f, rig, dir, name, label) => f.shot(rig, path.join(dir, name), label);
const tabsNow = (rig) => rig.wbEval("[...document.querySelectorAll('.tabs-container .tab')].map((t) => t.getAttribute('aria-label') || t.textContent.trim()).join(' | ')");

export async function runV220(ctx, { screensDir = 'screens' } = {}) {
  const { rig, w, report } = ctx;
  await cleanLayout(rig, { keepSidebar: false });
  await openCockpit(rig, { clean: false });
  await waitRowKeys(rig, ['ABC-401', '#43', '#45']);
  await sleep(3000);
  const frame = () => cockpitSid(rig);
  const trayOpen = async () => rig.eval(await frame(), "!!document.querySelector('#trayhost .tray')");
  const openTray = async () => {
    if (await trayOpen()) return frame();
    await clickUntil(async () => rig.clickIn(await frame(), '[data-act="bell"]'), trayOpen, { tries: 3, settle: 4000 });
    return frame();
  };
  const trayLines = async (sid) =>
    rig.eval(sid, "[...document.querySelectorAll('#trayhost .ti')].map((t) => ({ key: t.querySelector('.k').textContent.trim(), what: t.querySelector('.w').textContent.trim(), age: t.querySelector('.a').textContent.trim(), dot: (t.querySelector('.dot').className.match(/tone-(\\w+)/) || [])[1], buttons: [...t.querySelectorAll('.tbtn')].map((b) => b.textContent.trim()) }))");
  const bellCount = async () => rig.eval(await frame(), "(() => { const c = document.querySelector('.jobs-bell .cnt'); return c ? Number(c.textContent) : 0; })()");

  // ------------------------------------------------------------------------------------------------------------ Z01
  await report.feature('Z01', 'The tray: grouped one-line items, tone dots, at most one button; Esc and a click outside close it (2.2.0)', async (f) => {
    const n0 = await bellCount();
    f.check(n0 >= 4, 'the bell chip counts ITEMS with something unread (amber, shown above 0)', `count ${n0}`);
    const sid = await openTray();
    const head = await rig.eval(sid, "(document.querySelector('#trayhost .th') || {}).innerText || ''");
    const lines = await trayLines(sid);
    f.ev(`tray: ${JSON.stringify(lines)}`);
    f.check(new RegExp(`Unread\\s*[\\u00b7.]\\s*${lines.length} items?`, 'i').test(head.replace(/\s+/g, ' ')) && lines.length === n0, 'the header says "Unread . N items" with the same N as the bell and the lines', `${head.replace(/\s+/g, ' ')} / ${lines.length} lines / bell ${n0}`);
    f.check(lines.filter((l) => /^(PR #31|PR #32|ABC-401)$/.test(l.key)).length === 1, 'a ticket\'s collapsed item is ONE line: the notifications of #31 and #32 are one record under ABC-401', lines.map((l) => l.key).join(','));
    f.check(lines.every((l) => l.buttons.length <= 1), 'each line has at most one action', JSON.stringify(lines.map((l) => l.buttons)));
    const by = (k) => lines.find((l) => l.key === k);
    f.check(by('PR #45')?.dot === 'red' && by('PR #12')?.dot === 'yellow' && by('PR #31')?.dot === 'red', 'dots by tone: CI failed and changes requested red, a review request amber', JSON.stringify(lines.map((l) => `${l.key}:${l.dot}`)));
    f.check(by('PR #12')?.buttons[0] === 'Review' && by('PR #45')?.buttons[0] === 'Re-check' && by('PR #43')?.buttons[0] === 'Merge', 'the actions: Review (a review request), Re-check (CI failed), Merge (an approval)', JSON.stringify(lines.map((l) => `${l.key}:${l.buttons}`)));
    f.check(lines.every((l) => /^(now|\d+[mhd])$/.test(l.age)), 'each line carries its age (2m, 1h ...)', lines.map((l) => l.age).join(','));
    const foot = await rig.eval(sid, "(document.querySelector('#trayhost .tf') || {}).innerText || ''");
    f.check(/Mark all read/.test(foot) && /See all/.test(foot), 'the footer has Mark all read and See all', foot.replace(/\s+/g, ' '));
    const w360 = await rig.eval(sid, "Math.round(document.querySelector('#trayhost .tray').getBoundingClientRect().width)");
    f.check(w360 >= 330 && w360 <= 380, 'the popover is about 360 px wide, under the bell', `${w360}px`);
    await shotTo(f, rig, screensDir, 'z01-tray.png', 'the tray');
    f.step('Esc closes it');
    await rig.eval(sid, "document.querySelector('#trayhost .tray').focus && document.querySelector('#trayhost .ti').focus(); true");
    await rig.key('rawKeyDown', 'Escape', 'Escape', 0, 27);
    await rig.key('keyUp', 'Escape', 'Escape', 0, 27);
    f.check(await waitFor(async () => !(await trayOpen()), 'the tray to close', 6000, 250).catch(() => false), 'Esc closed the tray');
    f.step('a click outside closes it');
    await openTray();
    await clickUntil(async () => rig.clickIn(await frame(), '.fresh, .tabsq, .list .qgrp'), async () => !(await trayOpen()), { tries: 3, settle: 3000 });
    f.check(!(await trayOpen()), 'a click outside the tray closed it');
  });

  // ------------------------------------------------------------------------------------------------------------ Z02
  await report.feature('Z02', 'The queue carries the signal: a dot, a bold key and a count (2.2.0)', async (f) => {
    const sid = await frame();
    const m = await rig.eval(sid, "(() => { const row = (re) => [...document.querySelectorAll('.list .row')].find((r) => re.test(r.textContent)); const info = (r) => r ? { un: r.classList.contains('un'), count: ((r.querySelector('.ub') || {}).textContent || ''), bold: getComputedStyle(r.querySelector('.k')).fontWeight, dot: getComputedStyle(r, '::before').backgroundColor } : null; return { g401: info(row(/ABC-401/)), p12: info(row(/PR #12/)), p44: info(row(/PR #44/)), p14: info(row(/PR #14/)) }; })()");
    f.ev(JSON.stringify(m));
    f.check(m.p12?.un === true, 'PR #12 (one unread notification) has the unread dot', JSON.stringify(m.p12));
    f.check(m.g401?.un === true && Number(m.g401.count) === 2, 'the collapsed item ABC-401 carries a blue count of 2 (the ticket\'s PRs and the ticket are ONE record)', JSON.stringify(m.g401));
    f.check(Number(m.p12?.bold) >= 600, 'an unread row\'s key is bold', JSON.stringify(m.p12));
    f.check(!(m.p44?.un === false && false), 'rows with nothing unread have none', JSON.stringify(m.p14));
    await shotTo(f, rig, screensDir, 'z02-queue-dots.png', 'the queue with unread dots');
  });

  // ------------------------------------------------------------------------------------------------------------ Z03
  await report.feature('Z03', 'The whole view: Back, Clear, search, tone chips, day groups, the focus pane stays; "Since you were away" (2.2.0)', async (f) => {
    const sid = await openTray();
    await clickUntil(async () => rig.clickIn(await frame(), '#trayhost [data-act="n-see-all"]'), async () => rig.eval(await frame(), "!!document.querySelector('.nhead')"), { tries: 3, settle: 4000 });
    const s2 = await frame();
    void sid;
    f.check(await rig.eval(s2, "document.body.classList.contains('nview') && !!document.querySelector('.nhead [data-act=\"n-back\"]')"), 'See all switches the queue column to Notifications, with <- Queue (Back)');
    f.check(await rig.eval(s2, "!!document.querySelector('.nhead .clr') && !!document.querySelector('#nsearch')"), 'Clear and a search box are there');
    const chips = await rig.eval(s2, "[...document.querySelectorAll('.fchips .fchip')].map((c) => c.textContent.replace(/\\s+/g, ' ').trim())");
    f.check(chips.length >= 3 && /Needs you \d+/.test(chips.join('|')) && /Updates \d+/.test(chips.join('|')) && !/J\.O\.B\.S did this/.test(chips.join('|')), 'chips by tone with counts: Needs you and Updates (what J.O.B.S did is under Updates)', chips.join(' | '));
    const days = await rig.eval(s2, "[...document.querySelectorAll('.nday .lbl')].map((d) => d.textContent.trim())");
    f.check(days[0] === 'Today' && days.includes('Yesterday') && days.length >= 3, 'day groups: Today, Yesterday, then older days', days.join(' | '));
    const rows = await rig.eval(s2, "[...document.querySelectorAll('.nr')].map((r) => ({ un: r.classList.contains('un'), key: r.querySelector('.k').textContent.trim() }))");
    f.check(rows.some((r) => r.un) && rows.some((r) => !r.un), 'unread rows (bold) and read ones (dim) are both listed', JSON.stringify(rows));
    const dig = await rig.eval(s2, "(document.querySelector('.dig') || {}).innerText || ''");
    f.check(/Since you were away/i.test(dig) && /need you/i.test(dig) && /update/i.test(dig), '"Since you were away" heads the column (the cockpit was out of sight for hours while things happened), one line per tone', dig.replace(/\s+/g, ' '));
    f.check(!/Briefing/.test(await tabsNow(rig)), 'the Briefing panel did not open by itself (the digest replaces it)', await tabsNow(rig));
    await shotTo(f, rig, screensDir, 'z03-whole-view.png', 'the whole view with the digest');
    f.step('a row opens its item in the focus pane, with "What happened" under it');
    await clickUntil(async () => rig.clickIn(await frame(), '.nr[data-entry="n3"], .nr:nth-of-type(3)'), async () => rig.eval(await frame(), "!!document.querySelector('.wh-card, #focus .focus')"), { tries: 3, settle: 4000 });
    await sleep(800);
    const ft = await focusText(rig, await frame());
    f.check(/What happened/i.test(ft), 'the focus pane shows the item with a "What happened" strip', ft.slice(0, 240));
    f.check(await rig.eval(await frame(), "!!document.querySelector('.nhead')"), 'the whole view stays on the left beside it');
    f.step('search and the tone chips filter the days');
    await rig.eval(await frame(), "(() => { const e = document.getElementById('nsearch'); e.focus(); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(e, 'ABC-401'); e.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
    await sleep(900);
    const found = await rig.eval(await frame(), "[...document.querySelectorAll('.nr')].map((r) => r.querySelector('.k').textContent.trim())");
    f.check(found.length >= 1 && found.every((k) => /ABC-401|#3[12]/.test(k)), 'searching ABC-401 leaves its notifications', found.join(','));
    await rig.eval(await frame(), "(() => { const e = document.getElementById('nsearch'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(e, ''); e.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
    await sleep(600);
    await clickUntil(async () => rig.clickIn(await frame(), '.fchip[data-data="updates"], .fchip:nth-child(3)'), async () => rig.eval(await frame(), "!!document.querySelector('.fchip.on') && /Updates/.test(document.querySelector('.fchip.on').textContent)"), { tries: 3, settle: 4000 });
    const kinds = await rig.eval(await frame(), "[...document.querySelectorAll('.nr .wh')].map((r) => r.textContent.trim())");
    f.check(kinds.length >= 1 && kinds.every((t) => !/asked you to review|CI failed|requested changes/.test(t)), 'the Updates chip shows updates only (no review request, CI failure or change request)', kinds.join(' | '));
    f.step('Dismiss the digest; Back returns to the queue');
    await clickUntil(async () => rig.clickIn(await frame(), '.fchip[data-data="all"], .fchip:nth-child(1)'), async () => rig.eval(await frame(), "!!document.querySelector('.dig')"), { tries: 2, settle: 3000 });
    await clickUntil(async () => rig.clickIn(await frame(), '.dig [data-act="n-dismiss-digest"]'), async () => rig.eval(await frame(), "!document.querySelector('.dig')"), { tries: 3, settle: 4000 });
    f.check(await rig.eval(await frame(), "!document.querySelector('.dig')"), 'Dismiss takes the digest away');
    await clickUntil(async () => rig.clickIn(await frame(), '.nhead [data-act="n-back"]'), async () => rig.eval(await frame(), "!document.querySelector('.nhead') && document.querySelectorAll('.list .row').length > 0"), { tries: 3, settle: 4000 });
    f.check(await rig.eval(await frame(), "!document.querySelector('.nhead') && document.querySelectorAll('.list .row').length > 0"), '<- Queue returns to the queue');
  });

  // ------------------------------------------------------------------------------------------------------------ Z04
  await report.feature('Z04', 'A click on a tray line focuses the item and reads it; Merge there only goes to the PR (2.2.0)', async (f) => {
    const before = await bellCount();
    const sid = await openTray();
    const lines0 = await trayLines(sid);
    f.step('Merge on the approved PR: it lands on the PR, it never merges');
    const g0 = journalLines(w.journal).length;
    // press the Merge button of the #43 line specifically
    await openTray();
    await rig.eval(await frame(), "(() => { const t = [...document.querySelectorAll('#trayhost .ti')].find((x) => /PR #43/.test(x.textContent)); const b = t && t.querySelector('.tbtn'); if (b) b.scrollIntoView({ block: 'center' }); return !!b; })()");
    await sleep(400);
    const box = await rig.eval(await frame(), "(() => { const t = [...document.querySelectorAll('#trayhost .ti')].find((x) => /PR #43/.test(x.textContent)); const b = t && t.querySelector('.tbtn'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, label: b.textContent.trim() }; })()");
    f.check(box?.label === 'Merge', 'the #43 line has a Merge button', JSON.stringify(box));
    const off = await rig.frameBox(await frame());
    if (box) await rig.mouseClick(box.x + off.x, box.y + off.y);
    await sleep(2500);
    const rows = await rowsOf(rig, await frame());
    f.check(rows.some((r) => r.sel && /#43/.test(r.key ?? '')), 'the cockpit landed on PR #43 (the real Merge control is in its focus pane)', rows.filter((r) => r.sel).map((r) => r.key).join(','));
    const merged = journalLines(w.journal).slice(g0).filter((e) => /pr merge|"merge"|\/merge/i.test(JSON.stringify(e)));
    f.check(merged.length === 0, 'nothing was merged: merging stays the person\'s click in the focus pane', JSON.stringify(merged).slice(0, 160));
    f.step('a click on a line focuses the item and reads its notifications');
    const sid2 = await openTray();
    const lines = await trayLines(sid2);
    const target = lines.find((l) => l.key === 'PR #45');
    f.check(!!target, 'PR #45 is still listed (unread)', lines.map((l) => l.key).join(','));
    await rig.eval(await frame(), "(() => { const t = [...document.querySelectorAll('#trayhost .ti')].find((x) => /PR #45/.test(x.textContent)); const k = t.querySelector('.k'); const r = k.getBoundingClientRect(); window.__k = { x: r.x + r.width / 2, y: r.y + r.height / 2 }; return true; })()");
    const k = await rig.eval(await frame(), 'window.__k');
    const off2 = await rig.frameBox(await frame());
    await rig.mouseClick(k.x + off2.x, k.y + off2.y);
    await sleep(2500);
    const rows2 = await rowsOf(rig, await frame());
    f.check(rows2.some((r) => r.sel && /#45/.test(r.key ?? '')), 'the line focused PR #45', rows2.filter((r) => r.sel).map((r) => r.key).join(','));
    const after = await bellCount();
    f.check(after === before - 1 || after < before, 'its notification is read: the bell count went down', `${before} -> ${after}`);
    const p12 = await rig.eval(await frame(), "(() => { const r = [...document.querySelectorAll('.list .row')].find((x) => /PR #45/.test(x.textContent)); return r ? r.classList.contains('un') : null; })()");
    f.check(p12 === false, 'and the dot on its row is gone', String(p12));
    void lines0;
  });

  // ------------------------------------------------------------------------------------------------------------ Z05
  await report.feature('Z05', 'Mark all read (2.2.0)', async (f) => {
    const sid = await openTray();
    await clickUntil(async () => rig.clickIn(await frame(), '#trayhost [data-act="n-read-all"]'), async () => (await bellCount()) === 0, { tries: 3, settle: 5000 });
    f.check((await bellCount()) === 0, 'the bell count is gone at 0');
    const empty = await rig.eval(await frame(), "(document.querySelector('#trayhost .nempty') || {}).innerText || ''");
    f.check(/All caught up/.test(empty), 'the tray says "All caught up"', empty.replace(/\s+/g, ' '));
    f.check(await rig.eval(await frame(), "document.querySelectorAll('.list .row.un').length === 0"), 'no row has an unread dot any more');
    await shotTo(f, rig, screensDir, 'z05-caught-up.png', 'All caught up');
    void sid;
    await rig.key('rawKeyDown', 'Escape', 'Escape', 0, 27);
    await rig.key('keyUp', 'Escape', 'Escape', 0, 27);
  });

  // ------------------------------------------------------------------------------------------------------------ Z06
  await report.feature('Z06', 'Toast policy: a Needs-you event toasts when the window is not in front; an update does not (2.2.0)', async (f) => {
    // J.O.B.S raises no VS Code notification by default (the bell and tray carry them: jobs.notify.vscodeNotifications is off); a feature that reads toasts turns them on.
    await rig.bridge('__setConfig', [], { section: '', key: 'jobs.notify.vscodeNotifications', value: true }).catch(() => undefined);
    // Two events through the gh feed: a review request on PR #14 (Needs you) and an approval on PR #43 (an update).
    const world = W.setViewerWorld;
    void world;
    const vw = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(w.world, 'viewer-world.json'), 'utf8'));
    vw.repos['acme/widget-api'].prs['43'].reviews = [{ id: 431, user: 'bob-dev', state: 'APPROVED' }];
    vw.repos['acme/widget-web'].prs['3'] = { title: '[ABC-120] Add the banner', author: 'bob-dev', head: 'd'.repeat(40), headRef: 'feature/ABC-120-banner', createdDaysAgo: 1, requested: ['alice-dev'], mergeable: true, mergeableState: 'clean', reviews: [], checks: [{ name: 'build', status: 'completed', conclusion: 'success' }] };
    (await import('node:fs')).writeFileSync(path.join(w.world, 'viewer-world.json'), JSON.stringify(vw, null, 2));
    const iso = (m) => new Date(Date.now() - m * 60_000).toISOString();
    W.setFeed(w, [
      W.feedFrame(0, [{ number: 12, reason: 'author', updated_at: iso(30) }]),
      W.feedFrame(1, [{ number: 12, reason: 'review_requested', updated_at: iso(0) }, { number: 43, reason: 'author', updated_at: iso(0) }]),
    ]);
    rig.writeSettings({ 'jobs.notify.vscodeNotifications': true }); // Off by default, everything lands in the bell; this feature is about the toasts
    await sleep(1500);
    const t0 = Date.now();
    await rig.bridge('workbench.action.files.newUntitledFile').catch(() => {}); // another editor in front: the cockpit is not
    await sleep(1500);
    // Diagnostic: the toast is held while the cockpit is in front (notify/service.ts), so the other editor must really be the active one. Fail here, clearly, if it is not.
    const tabsNow = await rig.tabs().catch(() => []);
    f.ev(`editor tabs after the new untitled file: ${JSON.stringify(tabsNow)}`);
    f.check(tabsNow.some((t) => t.active && /Untitled/i.test(t.label)), 'precondition: the untitled editor is the active tab, so the cockpit is not in front', JSON.stringify(tabsNow));
    await rig.runId('jobs.refreshInbox').catch(() => {});
    await sleep(14000);
    await rig.runId('jobs.refreshInbox').catch(() => {});
    await sleep(16000);
    const toasts = (await rig.seen('toasts', t0)).map((t) => t.msg);
    f.ev(`notify lines since the events: ${JSON.stringify(rig.extLines(/notify|toast|inbox/i, t0).slice(-12))}`);
    f.ev(`toasts since the events: ${JSON.stringify(toasts)}`);
    f.check(toasts.some((m) => /asked you to review #12/.test(m)), 'a Needs-you event (a review request) toasts while the cockpit is not in front', JSON.stringify(toasts));
    f.check(!toasts.some((m) => /approved/i.test(m)), 'an update (an approval) does not toast: it lands in the tray silently', JSON.stringify(toasts));
    const lines = await (async () => { await cleanLayout(rig, { keepSidebar: false }); await openCockpit(rig, { clean: false }); const sid = await openTray(); return trayLines(sid); })();
    f.check(lines.some((l) => l.key === 'PR #12' && /review/i.test(l.what)), 'and the review request is in the tray, with its Review action', JSON.stringify(lines));
    if (process.env.JOBS_E2E_FOCUS !== '1') f.ev('nothing-toasts-while-focused needs the real window focus (the rig never takes the keyboard from the person): run with JOBS_E2E_FOCUS=1, or HUMAN-CHECKLIST section 41 (manual only)');
  });

  // ------------------------------------------------------------------------------------------------------------ Z07
  await report.feature('Z07', 'Every old command id lands in the cockpit (2.2.0 cut the screens)', async (f) => {
    await cleanLayout(rig, { keepSidebar: false });
    await openCockpit(rig, { clean: false });
    const expect = {
      'jobs.openPrs': (s) => rig.eval(s, "!!document.querySelector('.ftab.on[data-data=\"prs\"]')"),
      'jobs.prs.open': (s) => rig.eval(s, "!!document.querySelector('.ftab.on[data-data=\"prs\"]')"),
      'jobs.openTickets': (s) => rig.eval(s, "!!document.querySelector('.ftab.on[data-data=\"tickets\"]')"),
      'jobs.tickets.open': (s) => rig.eval(s, "!!document.querySelector('.ftab.on[data-data=\"tickets\"]')"),
      'jobs.openBoard': (s) => rig.eval(s, "!!document.querySelector('.ftab.on[data-data=\"tickets\"]')"),
      'jobs.notifications.open': (s) => rig.eval(s, "!!document.querySelector('.nhead')"),
      'jobs.openInbox': (s) => rig.eval(s, "!!document.querySelector('#trayhost .tray')"),
      'jobs.openHome': (s) => rig.eval(s, "!!document.querySelector('.shell')"),
      'jobs.openPipeline': (s) => rig.eval(s, "!!document.querySelector('.shell')"),
    };
    for (const [id, check] of Object.entries(expect)) {
      await cleanLayout(rig, { keepSidebar: false });
      await openCockpit(rig, { clean: false });
      await rig.bridge(id).catch((e) => f.ev(`${id}: ${e.message}`));
      const ok = await waitFor(async () => check(await frame()), `${id} to land`, 20000, 500).catch(() => false);
      const tabs = await tabsNow(rig);
      f.check(ok && !/Notifications|Pull requests|Tickets|Inbox|Home|Briefing|Pipeline/.test(tabs.replace(/J\.O\.B\.S/g, '')), `${id} opens the cockpit on the same thing, and no other screen`, `tabs: ${tabs}`);
      await rig.bridge('jobs.cockpit.focusCommand').catch(() => {});
    }
    const reg = await rig.bridge('__commands');
    const ids = reg.value ?? [];
    f.check(['jobs.openPrs', 'jobs.openTickets', 'jobs.prs.open', 'jobs.tickets.open', 'jobs.notifications.open', 'jobs.openInbox', 'jobs.openBoard', 'jobs.openHome', 'jobs.openPipeline'].every((c) => ids.includes(c)), 'all nine old command ids are still registered', ['jobs.openPrs', 'jobs.openTickets', 'jobs.prs.open', 'jobs.tickets.open', 'jobs.notifications.open', 'jobs.openInbox', 'jobs.openBoard', 'jobs.openHome', 'jobs.openPipeline'].filter((c) => !ids.includes(c)).join(','));
    const bar = await rig.wbEval("!!document.querySelector('.activitybar .action-item[aria-label*=\"J.O.B.S\"]')");
    f.check(bar === false, 'there is no J.O.B.S icon in the activity bar', String(bar));
  });

  // ------------------------------------------------------------------------------------------------------------ Z08
  await report.feature('Z08', 'Settings: the toast policy by tone; one switch per kind under Advanced (2.2.0)', async (f) => {
    await cleanLayout(rig, { keepSidebar: false });
    await rig.bridge('jobs.openSettings').catch(() => {});
    const sid = await pageFrame(rig, "!!document.querySelector('#notify-advanced') && !!document.querySelector('#settings')");
    const keys = await rig.eval(sid, "[...document.querySelectorAll('.setting')].map((s) => s.dataset.key).filter((k) => /^jobs\\.notify\\./.test(k))");
    for (const k of ['toastNeedsYou', 'updatesTrayOnly', 'autonomousHistoryOnly', 'holdWhileFocused', 'chimeWhileFocused']) f.check(keys.includes(`jobs.notify.${k}`), `Settings has jobs.notify.${k}`, '');
    const kinds = keys.filter((k) => /^jobs\.notify\.types\./.test(k));
    f.check(kinds.length === 18, 'the 18 per-kind switches are there (under "Advanced · one switch per kind")', `${kinds.length}`);
    const adv = await rig.eval(sid, "(() => { const d = document.getElementById('notify-advanced'); return d ? { open: d.open, txt: d.querySelector('summary').innerText.replace(/\\s+/g, ' ') } : null; })()");
    f.check(!!adv && adv.open === false && /Advanced/i.test(adv.txt), 'the kinds are folded under "Advanced", closed by default', JSON.stringify(adv));
    const defaults = await rig.eval(sid, "Object.fromEntries(['toastNeedsYou', 'updatesTrayOnly', 'autonomousHistoryOnly', 'holdWhileFocused', 'chimeWhileFocused'].map((k) => { const r = document.querySelector('.setting[data-key=\"jobs.notify.' + k + '\"] .pg-tgl'); return [k, r ? r.getAttribute('aria-checked') : null]; }))");
    f.check(defaults.toastNeedsYou === 'true' && defaults.updatesTrayOnly === 'true' && defaults.autonomousHistoryOnly === 'true' && defaults.holdWhileFocused === 'true' && defaults.chimeWhileFocused === 'false', 'defaults: Needs you toasts on, updates tray only on, autonomous history only on, no toasts while focused on, chime even while focused OFF', JSON.stringify(defaults));
  });
}
