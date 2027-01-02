// The PO cockpit in the real window, against the design frames. Invented data only (scripts/e2e/po-world.mjs): projects SHOP, BILL, OPS, MOB, DATA,
// WEB; people A. Lovelace, G. Hopper, K. Johnson. The window reads the fake Jira through its own client, so the tracker, the Overview's counts and the focus panel
// are the product's real reads. Captures: Overview, a developer question, a change by someone, a researching item, the bell tray, wide and narrow, per theme.
import fs from 'node:fs';
import path from 'node:path';
import { sleep, waitFor } from './rig.mjs';
import { BOARD_COLUMNS, columnOfStatus } from './po-world.mjs';
import { cockpitSid, openCockpit, setWindowBox, unreadableText } from './cockpit-ui.mjs';
import { seedNotifyHistory } from './worlds-portfolio.mjs';

const storage = (w) => path.join(w.data, 'User', 'globalStorage', 'filipemlsilva.jobs');

/** Before launch: the mode is PO, two agents are running for the PO (the Running group), and the bell holds PO entries (and one Dev entry, which must not show). */
export function seedPo(w, now = Date.now()) {
  const dir = storage(w);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'mode.json'), JSON.stringify({ mode: 'po' }));
  const agent = (id, key, title, agent, ago) => ({ id, kind: 'agent', agent, key, title, status: 'running', startedAt: now - ago, updatedAt: now - ago });
  fs.writeFileSync(path.join(dir, 'cockpit-work.json'), JSON.stringify({ version: 1, records: [agent('po-research-47', 'SHOP-47', 'Postcode check before payment', 'refine', 2 * 60_000), agent('po-draft-22', 'BILL-22', 'Late fee wording', 'write', 4 * 60_000)] }));
  const m = (n) => now - n * 60_000;
  const e = (id, minutesAgo, type, tone, text, item, extra = {}) => ({ id, at: m(minutesAgo), lastAt: m(minutesAgo), type, types: [type], tone, text, lines: [text], lineAts: [m(minutesAgo)], count: 1, item, title: text, actions: [], read: false, mode: 'po', ...extra });
  // What the model stand-in answers to "Propose <section>" (the companion's scripted `copilot` provider reads this file; first match wins).
  fs.mkdirSync(path.dirname(w.modelScript), { recursive: true });
  const say = (match, answer) => JSON.stringify({ match, answer });
  fs.writeFileSync(
    w.modelScript,
    [
      say('Improve the person.s WHAT', { suggestion: 'Keep a guest basket for 7 days after the guest leaves checkout; on day 8 it is emptied.' }),
      say('Improve the person.s WHY', { suggestion: 'A guest who leaves checkout loses the basket and starts again, which costs finished orders.' }),
      say('Write the ticket TITLE', { title: 'Keep a guest basket for 7 days' }),
      say('List 2 to 5 edge cases', { edgeCases: [{ text: 'A guest signs in: the basket merges into the account basket.', leaning: 'settled' }, { text: 'An item is no longer on sale after day 3: it is not said what the guest sees.', leaning: 'inconclusive' }] }),
      say('acceptance criteria as one Given', { accs: ['Given a guest with items, when they leave and return within 7 days, then the basket is the same.', 'Given day 8, when the guest returns, then the basket is empty.', 'Given a guest who signs in, then the account basket is kept.'] }),
      say('Choose the PRIORITY', { priority: 'High', reason: 'Lost baskets cost finished orders every day.' }),
      // The research run's ONE model call (the fixed rules, e.g. the in-flight duplicate, decide the findings; the model adds none, so the run is complete)
      say('You check a product owner.s ticket against what the code', { findings: [] }),
    ].join('\n') + '\n',
  );
  seedNotifyHistory(w, [
    e('p1', 9, 'mentioned', 'needs_you', 'G. Hopper asks: Round each line, or only the total?', 'BILL-14'),
    e('p2', 2, 'status_changed', 'needs_you', 'QA moved SHOP-41 to Pending.', 'SHOP-41'),
    e('p3', 32, 'new_comment', 'needs_you', 'Two new comments on SHOP-38.', 'SHOP-38'),
    e('p4', 60, 'status_changed', 'needs_you', 'G. Hopper edited the description of SHOP-33.', 'SHOP-33'),
    e('p5', 120, 'status_changed', 'needs_you', 'K. Johnson set the priority of MOB-7 to High.', 'MOB-7'),
    { ...e('d1', 3, 'review_requested', 'needs_you', 'bob-dev asked you to review #12 (a Dev notification).', 'ghe.example.test/acme/widget-api#12'), mode: undefined },
  ]);
}

const pageEval = (rig, expr) => cockpitSid(rig).then((sid) => rig.eval(sid, expr));
const rows = (rig) => pageEval(rig, String.raw`[...document.querySelectorAll('.list .row')].filter((r) => r.getClientRects().length > 0).map((r) => ({ id: r.dataset.id, text: r.innerText.replace(/\s+/g, ' ').trim() }))`);

/** The five stage counts a project's board must show, from the invented world itself (the same cut the watcher makes: no epics, Done only when recent). */
const stageCounts = (world, project) => {
  const seen = new Set();
  const n = [0, 0, 0, 0, 0];
  for (const i of [...world.world.mine, ...world.world.watching, ...world.world.board]) {
    if (!i || seen.has(i.key) || !i.key.startsWith(`${project}-`) || i.fields.issuetype.name === 'Epic') continue;
    seen.add(i.key);
    if (i.fields.status.statusCategory.key === 'done' && Date.parse(i.fields.updated) < Date.now() - 14 * 86_400_000) continue;
    n[BOARD_COLUMNS.indexOf(columnOfStatus(i.fields.status.name))] += 1;
  }
  return n;
};

export async function runPo({ rig, w, report, outDir, theme, tag, world }) {
  const shot = async (name) => {
    await rig.bridge('notifications.clearAll').catch(() => {});
    await sleep(500);
    const f = path.join(outDir, `po-${tag}-${theme}-${name}.png`);
    await rig.shot(f);
    console.log(`[po] ${f}`);
    for (const x of await cockpitSid(rig).then((sid) => unreadableText(rig, sid)).catch(() => [])) hidden.push(`${name}: ${x}`);
    return f;
  };
  /** what a picture showed and a person could not read (P14 says it) */
  const hidden = [];
  const clickRow = async (re) => {
    const sid = await cockpitSid(rig);
    await rig.clickText(sid, '.list .row', re);
    await sleep(1800);
  };
  const back = async () => {
    const sid = await cockpitSid(rig);
    await rig.eval(sid, "document.querySelector('[data-act=back]')?.click(); true").catch(() => {});
    await sleep(900);
  };
  /** back out of a ticket or a board until the Boards home shows */
  const toHome = async () => {
    for (let n = 0; n < 4; n++) {
      if (await pageEval(rig, "!!document.querySelector('.focus[data-view=boards]')").catch(() => false)) return;
      await pageEval(rig, "(document.querySelector('[data-act=po-watch][data-data=home]') || document.querySelector('[data-act=back]'))?.click(); true").catch(() => {});
      await sleep(1000);
    }
  };
  const noWrites = () => world.calls.filter((c) => /WRITE ATTEMPT/.test(c));
  /** The home is the watched boards: a card per board (its five stage tiles). */
  const homeBoards = () => pageEval(rig, String.raw`[...document.querySelectorAll('.card.wboard')].map((c) => ({ id: c.dataset.board, name: (c.querySelector('.wb-name b') || {}).textContent, tiles: [...c.querySelectorAll('.tile .num')].map((n) => n.textContent), text: c.innerText.replace(/\s+/g, ' ').trim() }))`);
  const boardsRead = async () => { const b = await homeBoards(); return b.length === 6 && b.every((x) => x.tiles.length === 5 && x.tiles.every((t) => /^\d+$/.test(t))); };
  /** every tracker row in the DOM, visible or not (the tracker column is hidden in PO mode, but it still runs and feeds the sidecars and the bell: 2.5.2 sec 16) */
  const trackerAll = () => pageEval(rig, String.raw`[...document.querySelectorAll('.queue .list .row')].map((r) => ({ id: r.dataset.id, text: (r.textContent || '').replace(/\s+/g, ' ').trim() }))`);
  /** open a watched board from the home: its card opens on a double-click (Enter) */
  const openBoardCard = async (name) => {
    const sid = await cockpitSid(rig);
    const ok = await rig.eval(sid, `(() => { const c = [...document.querySelectorAll('.card.wboard')].find((x) => ${JSON.stringify(name)} === (x.querySelector('.wb-name b') || {}).textContent.replace(/ board$/, '')); if (!c) return false; c.scrollIntoView({ block: 'center' }); c.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true; })()`);
    await sleep(2500);
    return ok;
  };

  await report.feature('P01', 'PO cockpit, wide: tracker, Overview, focus panels, bell tray (2.3.0 S1)', async (f) => {
    setWindowBox(rig, { x: 10, y: 10, w: 1500, h: 1080 });
    await sleep(2500);
    for (const c of ['workbench.action.closeSidebar', 'workbench.action.closeAuxiliaryBar', 'workbench.action.closePanel']) await rig.bridge(c).catch(() => {});
    let sid = await openCockpit(rig, { clean: true });
    await waitFor(async () => (await trackerAll()).length >= 8, 'the PO tracker rows', 90000, 1000);
    await waitFor(boardsRead, 'six watched-board cards, each read', 120000, 1000);
    await sleep(1200);
    sid = await cockpitSid(rig);
    const mode = await rig.eval(sid, "document.querySelector('.segmode .on')?.textContent");
    f.check(mode === 'PO', 'the mode toggle shows PO', String(mode));
    const list = await trackerAll();
    f.ev(JSON.stringify(list.map((r) => r.text)));
    console.log('[po-debug] tracker', JSON.stringify(list.map((r) => r.text.slice(0, 70))));
    const heads = await rig.eval(sid, "[...document.querySelectorAll('.queue .grp')].map((g) => g.textContent.replace(/\\s+/g, ' ').trim())");
    f.check(heads.length === 3 && /^Needs you/i.test(heads[0]) && /^Running/i.test(heads[1]) && /^Watching/i.test(heads[2]), 'groups: Needs you, Running, Watching', heads.join(' | '));
    f.check(list.some((r) => /SHOP-47.*Researching/.test(r.text)) && list.some((r) => /BILL-22.*Drafting/.test(r.text)), 'Running holds the researching and the drafting agent (the tracker)', '');
    const chips = await pageEval(rig, "[...document.querySelectorAll('.focus[data-view=boards] .fchip')].map((c) => c.textContent.replace(/\\s+/g, ' ').trim())");
    f.check(chips.some((t) => /SHOP-47.*Researching/.test(t)) && chips.some((t) => /BILL-22.*Drafting/.test(t)), 'the Boards home shows the running agents as chips', chips.join(' | '));
    f.check(!list.some((r) => /Review.*#12|widget-api/.test(r.text)), 'a Dev entry or PR is not in the PO tracker', '');
    const cards = await homeBoards();
    const want = ['SHOP', 'BILL', 'MOB', 'OPS', 'DATA', 'WEB'].map((k) => `${k} board:${stageCounts(world, k).join('/')}`);
    const got = cards.map((c) => `${c.name}:${c.tiles.join('/')}`);
    f.check(cards.length === 6 && want.every((w) => got.includes(w)), 'the home has one card per watched board (each project main board) with its five stage counts, as the invented world holds them', `want ${want.join(' ')} | got ${got.join(' ')}`);
    await shot('overview-wide');
    sid = await cockpitSid(rig);
    await rig.eval(sid, "document.querySelector('[data-act=bell]').click(); true");
    await sleep(1500);
    const tray = await rig.eval(await cockpitSid(rig), "[...document.querySelectorAll('#trayhost .ti')].map((t) => t.innerText.replace(/\\s+/g, ' ').trim())");
    f.check(tray.length === 5 && tray.every((l) => !/#12/.test(l)) && ['BILL-14', 'SHOP-41', 'SHOP-38', 'SHOP-33', 'MOB-7'].every((k) => tray.some((l) => l.includes(k))), 'the tray over the Overview shows the five PO entries only (the Dev one is held)', tray.join(' | '));
    await shot('tray-wide');
    f.step('a click on a tray line opens that ticket\'s focus panel');
    await rig.eval(await cockpitSid(rig), "[...document.querySelectorAll('#trayhost .ti')].find((t) => /BILL-14/.test(t.textContent))?.click(); true");
    await sleep(2000);
    const opened = await rig.eval(await cockpitSid(rig), "document.querySelector('.focus[data-view=focus] .crumb .here')?.textContent");
    f.check(opened === 'BILL-14', 'the tray line opened BILL-14', String(opened));
    await shot('notify-focus-wide');

    sid = await cockpitSid(rig);
    const reply = await rig.eval(sid, "(() => { const d = document.querySelector('.decision'); return d ? { text: d.innerText.replace(/\\s+/g, ' '), small: [...d.querySelectorAll('.act.small')].length, rows: d.querySelectorAll('.row-actions').length, radios: [...d.querySelectorAll('input.dpick')].map((r) => ({ label: r.dataset.label, checked: r.checked, off: r.disabled })), apply: [...d.querySelectorAll('button.act[data-act=choice-apply]')].map((b) => b.textContent.trim()), buttons: [...d.querySelectorAll('button')].map((b) => b.textContent.trim()), boxes: d.querySelectorAll('textarea, input[type=text]').length } : null; })()");
    // The quick-reply box and its Send are gone: a reply is a radio ("Post the drafted answer" / "Reply: <suggestion>", drawn only when research drafted one: BILL-14 has none yet), thumbs and Leave it are options too, and ONE Apply posts the pick; own words go through the chat
    f.check(reply && /Developer question/i.test(reply.text) && /open it in chat/i.test(reply.text) && ['Thumbs up', 'Thumbs down', 'Leave it'].every((l) => reply.radios.some((r) => r.label === l)) && reply.apply.join('|') === 'Apply' && !reply.buttons.some((t) => /^Send/.test(t)) && reply.boxes === 0, 'a developer question: the decision card has the reply as radio options and ONE Apply (no Send button, no reply box)', JSON.stringify(reply)?.slice(0, 260));
    f.check(reply?.radios.filter((r) => r.checked).length === 1, 'exactly one option starts picked (the recommended one)', JSON.stringify(reply?.radios));
    f.check(reply?.rows === 1, 'one row-actions row in the decision card (the Apply row)', String(reply?.rows));
    await shot('focus-reply-wide');

    await toHome();
    await openBoardCard('SHOP');
    await clickRow(/SHOP-33/);
    sid = await cockpitSid(rig);
    const change = await rig.eval(sid, "document.querySelector('.decision')?.innerText.replace(/\\s+/g, ' ')");
    f.check(/Changed by someone/i.test(change ?? '') && /What the agent found/i.test(change ?? '') && /Approve/.test(change ?? '') && /Disapprove/.test(change ?? ''), 'a change by someone: the agent\'s reading, then Approve / Disapprove', change?.slice(0, 160));
    await shot('focus-change-wide');

    await toHome();
    await rig.clickText(await cockpitSid(rig), '.focus[data-view=boards] .fchip', /SHOP-47/);
    await sleep(1800);
    sid = await cockpitSid(rig);
    const run = await rig.eval(sid, "({ phases: document.querySelectorAll('.phases .phase:not([data-dor-line])').length, open: [...document.querySelectorAll('aside.wb-side [data-dor-line]')].map((x) => x.getAttribute('data-dor-line')), side: !!document.querySelector('aside.wb-side'), text: document.querySelector('.decision')?.innerText.replace(/\\s+/g, ' ') })");
    f.check(/Researching/i.test(run.text ?? ''), 'a researching item: its card says Researching, Answer now and Stop are there', (run.text ?? '').slice(0, 160));
    // Sec 8: what was counted here were the Ready-to-develop lines (the places a run reads are drawn from a live run's snapshot: P09 catches one). That list is now the What's left panel and lists only what is left.
    f.check(run.side && run.open.length === 1 && run.open[0] === 'research' && run.phases === 0, 'the What is left panel beside the researching card lists only the open check (research), nothing that holds', JSON.stringify({ open: run.open, phases: run.phases }));
    // Answer now and Stop are radio options (label.dopt > input.dpick[data-label]) with one Apply, no longer buttons
    f.check(await rig.eval(sid, "(() => { const r = [...document.querySelectorAll('.decision input.dpick')].filter((x) => x.dataset.label === 'Answer now' || x.dataset.label === 'Stop'); const labels = r.map((x) => x.dataset.label).sort().join(); return r.length === 2 && labels === 'Answer now,Stop' && r.every((x) => !x.disabled && !!x.closest('label.dopt')) && [...document.querySelectorAll('.decision button.act[data-act=choice-apply]')].length === 1 && ![...document.querySelectorAll('.decision button')].some((x) => /^(Answer now|Stop)$/.test(x.textContent.trim())); })()"), 'Answer now and Stop are live radio options with one Apply (S5 builds the engine behind them)', '');
    await shot('focus-agent-wide');

    f.check(noWrites().length === 0, 'nothing was written to Jira by looking', noWrites().join(','));
  });

  await report.feature('P02', 'PO cockpit, narrow: tracker alone, then the focus panel over it (2.3.0 S1)', async (f) => {
    setWindowBox(rig, { x: 10, y: 10, w: 700, h: 1000 });
    await sleep(2500);
    for (const c of ['workbench.action.closeSidebar', 'workbench.action.closeAuxiliaryBar', 'workbench.action.closePanel']) await rig.bridge(c).catch(() => {});
    await sleep(1500);
    let sid = await openCockpit(rig, { clean: false });
    await toHome();
    await waitFor(boardsRead, 'six watched-board cards, each read', 120000, 1000);
    // Sec 1.10: the tracker column is not drawn in PO mode, so the narrow window shows the Boards home; a ticket is reached from its board card
    await shot('tracker-narrow');
    await openBoardCard('BILL');
    await waitFor(() => pageEval(rig, "!!document.querySelector('.focus[data-view=watch-board] .bcard[data-card=\"BILL-14\"]')"), 'the BILL board with BILL-14', 40000, 500);
    await pageEval(rig, "(() => { const c = document.querySelector('.bcard[data-card=\"BILL-14\"]'); c.scrollIntoView({ block: 'center' }); c.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true; })()");
    await sleep(2500);
    await shot('focus-reply-narrow');
    sid = await cockpitSid(rig);
    await rig.eval(sid, "document.querySelector('[data-act=back]')?.click(); true").catch(() => {});
    await sleep(900);
    await rig.eval(await cockpitSid(rig), "document.querySelector('[data-act=bell]').click(); true");
    await sleep(1500);
    await shot('tray-narrow');
    f.check(noWrites().length === 0, 'nothing was written to Jira', noWrites().join(','));
  });

  // ---- Create, one ticket, in the real window ---------------------------------------------------------------------------------------
  const press = async (re, sel = '#focus button') => {
    const sid = await cockpitSid(rig);
    await rig.clickText(sid, sel, re);
    await sleep(1300);
  };
  /** New ticket from the Boards home: wait for the button to be drawn, click it, wait for the paste box; if the click landed on a page that was still redrawing, click again (state waits, never a fixed delay). */
  const openPasteBox = async (what = 'the paste box') => {
    for (let n = 0; n < 4; n++) {
      await waitFor(() => view("[...document.querySelectorAll('#focus button')].some((b) => /^New ticket$/.test(b.textContent.trim()) && !b.disabled)"), 'the New ticket button', 30000, 300);
      await press(/^New ticket$/);
      const ok = await waitFor(() => view("!!document.querySelector('.focus[data-view=batch-source]')"), what, 8000, 300).then(() => true, () => false);
      if (ok) return;
    }
    throw new Error(`${what} did not open after four clicks on New ticket`);
  };
  const clickDom = async (selector) => {
    const sid = await cockpitSid(rig);
    const ok = await rig.eval(sid, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el || el.disabled) return false; el.scrollIntoView({ block: 'center' }); el.click(); return true; })()`);
    await sleep(1300);
    return ok;
  };
  const typeInto = async (field, text) => {
    const sid = await cockpitSid(rig);
    await rig.eval(sid, `(() => { const el = document.querySelector('[data-po-field="${field}"]'); el.focus(); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(900);
    await rig.eval(sid, `(() => { const el = document.querySelector('[data-po-field="${field}"]'); el.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); return true; })()`);
    await sleep(2000);
  };
  const view = (expr) => cockpitSid(rig).then((sid) => rig.eval(sid, expr));
  const scrollFocus = (to) => view(`(() => { const f = document.querySelector('#focus'); f.scrollTop = ${to === 'end' ? 'f.scrollHeight' : 0}; return f.scrollTop; })()`).then(() => sleep(500));
  /** A question J.O.B.S asks in the page is an ask card (pageAsk.ts: .askcard[data-ask], answers data-act=ask): its text, or null when none shows within `ms` */
  const askCard = async (ms = 20000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const t = await view("(() => { const c = document.querySelector('.askcard[data-ask]'); return c ? c.innerText.replace(/\\s+/g, ' ') : null; })()");
      if (t) return t;
      await sleep(300);
    }
    return null;
  };
  /** answer the open ask card: the button whose text or value matches `re` (the first non-Cancel button when `re` is omitted) */
  const answerAsk = (re) =>
    view(`(() => { const re = ${re ? re.toString() : 'null'}; const bs = [...document.querySelectorAll('.askcard [data-act=ask]')].filter((b) => !/^(cancel|done|tick)$/.test(b.dataset.data || '')); const b = bs.find((x) => !re || re.test(x.textContent) || re.test(x.dataset.value || '')); if (!b) return false; b.click(); return true; })()`).then((ok) => sleep(1500).then(() => ok));
  const WHAT = 'Guests who leave checkout keep their basket for 7 days; on day 8 it is emptied.';
  const WHY = 'A guest who leaves checkout loses the basket and starts again, which costs us finished orders.';
  const wideBox = async () => {
    setWindowBox(rig, { x: 10, y: 10, w: 1500, h: 1080 });
    await sleep(2500);
    for (const c of ['workbench.action.closeSidebar', 'workbench.action.closeAuxiliaryBar', 'workbench.action.closePanel']) await rig.bridge(c).catch(() => {});
    await sleep(1200);
  };
  const toOverview = async () => {
    await rig.eval(await cockpitSid(rig), "document.querySelector('[data-act=back]')?.click(); true").catch(() => {});
    await sleep(1000);
  };

  await report.feature('P03', 'Create one ticket in the real window: New ticket, the template, Confirm, Propose, the pickers, Create, the ticket (2.3.0 S2)', async (f) => {
    await wideBox();
    let sid = await openCockpit(rig, { clean: false });
    await toHome();
    await waitFor(boardsRead, 'six watched-board cards, each read', 120000, 1000);
    const before = world.writes.length;
    f.check(before === 0, 'no write has reached the fake Jira yet', String(before));

    f.step('Boards home: New ticket opens the paste box; the text is the What; Draft, then "Draft it" opens "Ticket #1" (2.5.4 sec 8: one Draft button)');
    await openPasteBox('the paste box');
    await typeInto('batch-source', WHAT);
    await press(/^Draft$/, '#focus button');
    await waitFor(() => view("[...document.querySelectorAll('#focus button')].some((b) => /^Draft it$/.test(b.textContent.trim()))"), 'the card that says what Draft will make', 40000, 700);
    const said = await view("document.querySelector('.focus[data-view=batch-source]').innerText.replace(/\\s+/g, ' ')");
    f.check(/Draft it/.test(said) && !/Draft \d+ tickets/.test(said), 'Draft read one sentence as ONE ticket and offers "Draft it" (nothing drafted yet)', said.slice(0, 200));
    f.check(world.writes.length === 0 && (await trackerAll()).every((r) => !/Ticket #1/.test(r.text)), 'nothing is drafted or written before the next click', String(world.writes.length));
    await press(/^Draft it$/);
    await waitFor(() => view("!!document.querySelector('.focus[data-view=create]')"), 'the Create view', 20000, 500);
    const sidePanel = await view("(() => { const a = document.querySelector('aside.wb-side.cleft'); return a ? { status: a.querySelector('.csum').innerText.replace(/\\s+/g, ' ').trim(), rows: [...a.querySelectorAll('.hrow[data-help]')].map((r) => r.dataset.help), acts: [...a.querySelectorAll('.cleft-acts button')].map((b) => b.textContent.trim()) } : null; })()");
    const wasWhat = await view("document.querySelector('[data-po-field=what]').value");
    f.check(wasWhat === WHAT, 'the pasted text is the draft\'s What, in the person\'s own words', wasWhat);
    const first = await view(String.raw`(() => ({
      open: document.querySelectorAll('details.tgroup[open]').length,
      propose: [...document.querySelectorAll('#focus details.tgroup > summary button')].map((b) => b.textContent.trim()).filter((t) => /^Suggest$/.test(t)),
      card: (document.querySelector('.decision') || {}).innerText.replace(/\s+/g, ' '),
      cards: document.querySelectorAll('.decision').length,
      stages: [...document.querySelectorAll('.bar .stage')].map((s) => s.textContent.trim() + (s.classList.contains('current') ? '*' : '')),
      confirmDisabled: !!([...document.querySelectorAll('#focus button')].find((b) => /^Confirm what and why$/.test(b.textContent.trim())) || {}).disabled,
      head: (document.querySelector('.fk') || {}).innerText.replace(/\s+/g, ' '),
    }))()`);
    f.ev(JSON.stringify(first));
    f.check(first.open === 6 && first.propose.length === 6, 'six template sections, all open, each with its own Suggest', JSON.stringify(first.propose));
    // Only Title, What, Why and the Priority are required; Acceptance criteria and Edge cases are listed as Optional and are not counted (4 things left, not 6)
    const pills = await view("Object.fromEntries([...document.querySelectorAll('aside.wb-side.cleft .hrow[data-help]')].map((r) => [r.dataset.help, (r.querySelector('.pill') || {}).textContent?.trim() ?? '']))");
    f.check(!!sidePanel && sidePanel.rows.join(',') === 'title,what,why,accs,edgeCases,classification' && /^4 things left before you can create/.test(sidePanel.status), 'the What\'s left side panel (aside.wb-side) lists the six sections, Title first, and says 4 things are left (the required ones)', JSON.stringify(sidePanel));
    f.check(pills.accs === 'Optional' && pills.edgeCases === 'Optional' && pills.title !== 'Optional' && pills.what !== 'Optional' && pills.why !== 'Optional' && pills.classification !== 'Optional', 'Acceptance criteria and Edge cases are Optional (not counted); Title, What, Why and Details are required', JSON.stringify(pills));
    f.check(!!sidePanel && sidePanel.acts.some((t) => /^Fill the gaps/.test(t)), 'the panel offers Fill the gaps', JSON.stringify(sidePanel?.acts));
    const hdr = await view("[...document.querySelectorAll('#focus .fbtns button')].map((b) => ({ t: b.textContent.trim(), off: !!b.disabled, tip: b.title }))");
    // Create ticket is not in the header at all; it leads the What's left panel once Title, What, Why and a priority are set (create/render.ts createButton, renderWhatsLeft)
    f.check(!hdr.some((b) => /^Create ticket$/.test(b.t)) && (await view("!document.querySelector('#focus [data-act=po-draft][data-data=create]')")), 'while the draft is not ready there is no Create ticket button anywhere (not in the header, not in the panel)', JSON.stringify(hdr.map((b) => b.t)));
    f.check(!hdr.some((b) => /Create in Jira|Split into/.test(b.t)), 'no old Create in Jira / Split button (2.5.4 sec 8)', JSON.stringify(hdr.map((b) => b.t)));
    f.check(/Confirm the intent/i.test(first.card) && first.cards === 1, 'one decision card: Confirm the intent', first.card.slice(0, 100));
    f.check(first.confirmDisabled, 'Confirm what and why waits for the person\'s words', '');
    f.check(first.stages.join(' ') === 'Title* What Why Acceptance criteria Edge cases Details Research Create', 'the Create bar follows the page and is on Title (eight steps: Research before Create)', first.stages.join(' '));
    f.check(/Ticket #1/.test(first.head), 'the draft is Ticket #1', first.head);
    // the tracker column is hidden in PO mode but still runs: its DOM rows are read
    const tracker = await trackerAll();
    f.check(tracker.some((r) => /Ticket #1/.test(r.text) && /Decide/.test(r.text)), 'the (hidden) tracker has Ticket #1 in Needs you with Decide', JSON.stringify(tracker.filter((r) => /Ticket #1/.test(r.text)).map((r) => r.text)));
    await shot('create-new-wide');
    await scrollFocus('end');
    await shot('create-new-wide-end');
    await scrollFocus('top');

    f.step('the person writes What and Why (saved as typed); a Propose gives a SUGGESTION beside the text, not in it');
    await typeInto('what', WHAT);
    await typeInto('why', WHY);
    // a redraw must not move what the person is reading: scroll a little, make the page draw again, and the offset must be where it was
    await view("(() => { const f = document.querySelector('#focus'); f.scrollTop = 160; return f.scrollTop; })()");
    await sleep(300);
    const s0 = await view("document.querySelector('#focus').scrollTop");
    await view("(() => { const el = document.querySelector('[data-po-field=why]'); el.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); return true; })()");
    await sleep(2000);
    const s1 = await view("document.querySelector('#focus').scrollTop");
    f.check(s0 > 0 && Math.abs(s1 - s0) <= 2, 'a redraw keeps the scroll position', `${s0} -> ${s1}`);
    await scrollFocus('top');
    await shot('create-intent-wide');
    await clickDom('[data-act=po-draft][data-data=propose][data-id=what]');
    await waitFor(() => view("!!document.querySelector('.decision.tone-blue') && /suggestion/i.test(document.querySelector('#focus').innerText)"), 'a suggestion beside What', 40000, 700);
    const sug = await view(`({ field: document.querySelector('[data-po-field=what]').value, text: [...document.querySelectorAll('.decision.tone-blue .note')].map((n) => n.innerText).join(' ') })`);
    f.check(sug.field === WHAT, 'the field still holds the person\'s own words', sug.field);
    f.check(/guest basket for 7 days after the guest leaves/.test(sug.text), 'the suggestion is shown beside it', sug.text);
    await shot('create-suggestion-wide');
    await clickDom('[data-act=po-draft][data-data=dismiss][data-id=what]');
    const kept = await view("document.querySelector('[data-po-field=what]').value");
    f.check(kept === WHAT, 'dismissing it changes nothing', kept);

    // Confirm what and why starts Fill the gaps by itself: title, edge cases, acceptance criteria and priority are asked for at once
    f.step('Confirm what and why: the sections collapse, Fill the gaps starts by itself (all four at once), the bar moves on, the panel lists what is left');
    await press(/^Confirm what and why$/);
    await waitFor(() => view("/Filled [0-9]+ of [0-9]+/.test((document.querySelector('aside.wb-side') || {}).innerText || '')"), 'Fill the gaps to end by itself after the Confirm', 90000, 700);
    const conf = await view(String.raw`(() => ({
      what: document.querySelector('[data-key=po-sec-what]').hasAttribute('open'),
      title: document.querySelector('[data-key=po-sec-title]').hasAttribute('open'),
      stages: [...document.querySelectorAll('.bar .stage')].map((s) => s.textContent.trim() + (s.classList.contains('current') ? '*' : '')).join(' '),
      gaps: [...document.querySelectorAll('aside.wb-side.cleft .hrow[data-help]')].map((r) => r.dataset.help),
      status: ((document.querySelector('aside.wb-side .csum') || {}).innerText || '').replace(/\s+/g, ' ').trim(),
      filled: ((document.querySelector('aside.wb-side .msg') || {}).innerText || '').replace(/\s+/g, ' ').trim(),
      checks: [...document.querySelectorAll('aside.wb-side [data-dor-line]')].map((x) => x.getAttribute('data-dor-line')),
    }))()`);
    await shot('create-confirmed-wide');
    f.check(!conf.what && conf.title && /^Title What Why Acceptance criteria Edge cases Details Research\* Create$/.test(conf.stages), 'What and Why are collapsed and Done; the bar has moved past Title, the sections Fill the gaps wrote, to Research', JSON.stringify(conf));
    f.check(/^Filled 4 of 4: check each, then keep it or change it\.$/.test(conf.filled), 'Fill the gaps started by itself and wrote all four open sections (title, edge cases, acceptance criteria, priority)', conf.filled);
    f.check(conf.gaps.length === 0 && /^Ready to create/.test(conf.status) && conf.checks.includes('research'), 'the What\'s left panel lists only what is left: no section is left, the panel says Ready to create, and the open check (research) is the one line left', JSON.stringify({ gaps: conf.gaps, status: conf.status, checks: conf.checks }));

    f.step('Suggest Title, Edge cases, Acceptance criteria, Details (the model stand-in answers)');
    for (const name of ['title', 'edgeCases', 'accs']) {
      await clickDom(`[data-act=po-draft][data-data=propose][data-id=${name}]`);
      await waitFor(() => view(`!document.querySelector('.busy')`), `${name} proposal`, 40000, 700).catch(() => {});
      await sleep(1500);
    }
    await clickDom('[data-act=po-draft][data-data=propose][data-id=classification]');
    await sleep(2500);
    await clickDom('[data-act=po-draft][data-data=edge-mark][data-id="1:settled"]');
    await clickDom('[data-act=po-draft][data-data=edge-mark][data-id="2:inconclusive"]');
    const mid = await view(String.raw`(() => ({
      title: document.querySelector('[data-po-field=title]').value,
      edge: [...document.querySelectorAll('[data-key=po-sec-edgeCases] .rows li')].map((l) => ((l.querySelector('.rt') || {}).textContent || '').replace(/\s+/g, ' ').trim() + ' => ' + ((l.querySelector('.segmark button.on') || {}).textContent || '').trim()),
      refine: /Refine by Devs/.test(document.querySelector('[data-key=po-sec-edgeCases] summary').textContent),
      accs: document.querySelectorAll('[data-key=po-sec-accs] .rows li').length,
      priority: ((document.querySelector('[data-key=po-sec-classification] [data-id=priority]') || {}).textContent || '').replace(/\s+/g, ' ').trim(),
    }))()`);
    f.ev(JSON.stringify(mid));
    f.check(mid.title === 'Keep a guest basket for 7 days', 'the title is slug-safe (the model\'s apostrophe is gone)', mid.title);
    // textContent, not innerText: a section that is Complete is a closed <details>, and innerText of hidden content is empty (this check once passed on two empty rows).
    f.check(mid.edge.length === 2 && /=> Settled$/.test(mid.edge[0]) && /=> Inconclusive$/.test(mid.edge[1]) && mid.edge.every((t) => t.length > 20) && mid.refine, 'two edge cases: the first Settled, the second Inconclusive, and the section says Refine by Devs', mid.edge.join(' | ')); 
    f.check(mid.accs === 3, 'three ACCs', String(mid.accs));
    f.check(/High/.test(mid.priority) && !/Inferred/.test(mid.priority), 'Priority is High, with no origin tag (2.5.4)', mid.priority);

    f.step('Classification: Epic / Labels / Components from this project, with None and New');
    await clickDom('[data-act=po-draft][data-data=pick-open][data-id=epic]');
    const epicMenu = await view("[...document.querySelectorAll('.menu .mi')].map((m) => m.innerText.replace(/\\s+/g, ' ').trim())");
    f.check(epicMenu.includes('None') && epicMenu.some((x) => /SHOP-9 Guest checkout/.test(x)) && epicMenu.some((x) => /New epic/.test(x)), 'the Epic list: None, this project\'s epics, New epic...', epicMenu.join(' | '));
    await clickDom('[data-act=po-draft][data-data=pick-epic][data-id=SHOP-9]');
    await clickDom('[data-act=po-draft][data-data=pick-open][data-id=labels]');
    await clickDom('[data-act=po-draft][data-data=pick-labels][data-id=refunds]');
    await clickDom('[data-act=po-draft][data-data=pick-labels][data-id=gift]');
    await clickDom('[data-act=po-draft][data-data=pick-open][data-id=labels]');
    await clickDom('[data-act=po-draft][data-data=pick-open][data-id=components]');
    await clickDom('[data-act=po-draft][data-data=pick-components][data-id=Basket]');
    await clickDom('[data-act=po-draft][data-data=pick-open][data-id=components]');
    await clickDom('[data-act=po-draft][data-data=pick-open][data-id=epic]');
    await sleep(800);
    await scrollFocus('end');
    await shot('create-review-epic-wide');
    await clickDom('[data-act=po-draft][data-data=pick-open][data-id=epic]');
    await clickDom('[data-act=po-draft][data-data=pick-open][data-id=labels]');
    await scrollFocus('end');
    await shot('create-review-labels-wide');
    await clickDom('[data-act=po-draft][data-data=pick-open][data-id=labels]');
    await scrollFocus('top');
    // "Ready needs no card any more" (create/render.ts renderCard): the line under the header says what is written, the header's Create ticket is the act
    const ready = await view(String.raw`(() => ({ card: (document.querySelector('.startnote') || {}).innerText.replace(/\s+/g, ' '), cards: document.querySelectorAll('.decision').length, stages: [...document.querySelectorAll('.bar .stage')].map((s) => s.textContent.trim() + (s.classList.contains('current') ? '*' : '')).join(' '), buttons: [...document.querySelectorAll('#focus .fbtns button')].map((b) => b.textContent.trim() + (b.disabled ? ' (off)' : '')), panel: (document.querySelector('aside.wb-side .csum') || {}).innerText, lead: [...document.querySelectorAll('aside.wb-side .cleft-lead button')].map((b) => b.textContent.trim() + (b.disabled ? ' (off)' : '')), headerCreate: [...document.querySelectorAll('#focus .fbtns button')].some((b) => /^Create ticket/.test(b.textContent.trim())) }))()`);
    f.ev(JSON.stringify(ready));
    f.check(/ready to create/i.test(ready.card) && /goes to the backlog/i.test(ready.card) && /Nothing is written to Jira before the click/.test(ready.card), 'the line under the header says Ready to create, that it goes to the backlog, and that nothing is written before the click', ready.card.slice(0, 160));
    f.check(/refine-by-devs/.test(ready.card) && /SHOP-9/.test(ready.card), 'the line names the refine-by-devs label (an edge case is inconclusive) and the epic', ready.card);
    // Create ticket sits on the What's left panel (leading it), not in the header
    f.check(ready.buttons.join('|') === 'Open in chat|Save draft|Discard draft' && !ready.headerCreate, 'header buttons: Open in chat, Save draft, Discard draft (Create ticket is not in the header)', ready.buttons.join('|'));
    f.check(ready.lead[0] === 'Create ticket', 'Create ticket leads the What\'s left panel (aside.wb-side .cleft-lead), enabled', ready.lead.join('|'));
    f.check(/Ready to create/.test(ready.panel ?? ''), 'the What\'s left panel says Ready to create', String(ready.panel));
    f.check(world.writes.length === 0, 'NOTHING has reached Jira before the click', String(world.writes.length));
    await shot('create-review-wide');

    // Consent for ONE Create is the header click itself (create/view.ts: `consented('createDraft', ..., false)`, "the same confirmation as before": the line under
    // the header names what is written). Cards asked in the page (askcard) are for what the click does not name: a new epic or component, Discard.
    f.step('Create ticket: ONE write, after the click, then the ticket takes the draft\'s place');
    f.check((await view("document.querySelectorAll('.askcard').length")) === 0, 'no ask card is open before the click', '');
    await press(/^Create ticket$/, 'aside.wb-side .cleft-lead button');
    {
      const askc = await view("(() => { const c = document.querySelector('.askcard[data-ask]'); return c ? c.innerText.replace(/\\s+/g, ' ') : null; })()");
      f.ev(`ask card after the click: ${askc}`);
      if (askc) {
        f.check(world.writes.length === 0 && /Keep a guest basket for 7 days/.test(askc), 'an ask card names what is written and NOTHING was written yet', askc.slice(0, 200));
        await clickDom('.askcard [data-act=ask][data-data=yes]');
      }
    }
    await waitFor(() => view("!!document.querySelector('.focus[data-view=focus]')"), 'the created ticket\'s focus', 30000, 700);
    await sleep(2500);
    f.check(world.writes.length === 1, 'exactly ONE write reached the fake Jira', JSON.stringify(world.writes.map((w) => `${w.method} ${w.path}`)));
    const w0 = world.writes[0] ?? { body: { fields: {} } };
    const fl = w0.body.fields ?? {};
    f.check(w0.method === 'POST' && /\/issue$/.test(w0.path), 'it is a POST to /issue (a create)', `${w0.method} ${w0.path}`);
    f.check(/Written by J\.O\.B\.S/.test(String(fl.description)), 'the provenance marker is on the description', String(fl.description).slice(-80));
    f.check(fl.summary === 'Keep a guest basket for 7 days' && fl.project?.key === 'SHOP' && fl.priority?.name === 'High', 'summary, project and priority', JSON.stringify({ s: fl.summary, p: fl.project, pr: fl.priority }));
    f.check(JSON.stringify(fl.labels) === JSON.stringify(['refunds', 'gift', 'refine-by-devs']) && JSON.stringify(fl.components) === JSON.stringify([{ name: 'Basket' }]), 'labels (with refine-by-devs) and component', JSON.stringify({ l: fl.labels, c: fl.components }));
    f.check(fl.customfield_10014 === 'SHOP-9' && /Given a guest with items/.test(String(fl.customfield_10200)), 'the epic link and the criteria in the Acceptance Criteria field', JSON.stringify({ e: fl.customfield_10014, ac: String(fl.customfield_10200).slice(0, 60) }));
    f.check(!JSON.stringify(fl).includes('sprint'), 'always to the backlog: no sprint', '');
    f.check(noWrites().length === 0, 'no other write was attempted', noWrites().join(','));
    const created = await view(String.raw`(() => ({
      crumb: (document.querySelector('.crumb .here') || {}).textContent,
      tabs: [...document.querySelectorAll('.tabs .tab')].map((t) => t.textContent.replace(/\s+/g, ' ').trim()),
      title: (document.querySelector('.ft') || {}).textContent,
    }))()`);
    f.ev(JSON.stringify(created));
    f.check(/^SHOP-30\d$/.test(created.crumb ?? ''), 'the focus is the new ticket', String(created.crumb));
    f.check(['What', 'Why', 'Edge cases', 'ACCs', 'Classification', 'Activity', 'Decisions', 'Evidence'].every((t) => created.tabs.some((x) => x.startsWith(t))), 'its tabs: What, Why, Edge cases, ACCs, Classification, Activity, Decisions, Evidence', created.tabs.join(' | '));
    await shot('created-what-wide');
    await clickDom('[data-act=po-tab][data-data=class]');
    await shot('created-class-wide');
    await clickDom('[data-act=po-tab][data-data=edge]');
    const edge = await view("[...document.querySelectorAll('.tabbody .rows li')].map((l) => l.innerText.replace(/\\s+/g, ' ').trim())");
    f.check(edge.length === 2 && /Settled$/.test(edge[0]) && !/Inconclusive/.test(edge[0]) && /Inconclusive$/.test(edge[1]), 'the Edge cases tab shows what Create wrote, with Settled / Inconclusive', edge.join(' | '));
    f.check(!edge.some((t) => /Written by|inconclusive: the developers|\\\(/.test(t)), 'no provenance footer and no stored mark text is shown as content', edge.join(' | '));
    await clickDom('[data-act=po-tab][data-data=why]');
    const why = await view("document.querySelector('.tabbody').innerText.replace(/\\s+/g, ' ')");
    f.check(/You validated it/.test(why) && /Typed by you/.test(why), 'the Why tab says the person validated it and how (typed)', why.slice(0, 120));
    await shot('created-why-wide');
    f.check(world.writes.length === 1, 'still exactly one write after looking at the ticket', String(world.writes.length));
    const tr2 = await rows(rig);
    f.check(!tr2.some((r) => /Ticket #1/.test(r.text)), 'Ticket #1 is gone from the tracker (it is the ticket now)', JSON.stringify(tr2.map((r) => r.text.slice(0, 40))));
  });

  await report.feature('P04', 'Create, narrow: the template and a picker open in a 700 px window (2.3.0 S2)', async (f) => {
    setWindowBox(rig, { x: 10, y: 10, w: 700, h: 1000 });
    await sleep(2500);
    for (const c of ['workbench.action.closeSidebar', 'workbench.action.closeAuxiliaryBar', 'workbench.action.closePanel']) await rig.bridge(c).catch(() => {});
    await sleep(1500);
    await openCockpit(rig, { clean: false });
    await toHome();
    await waitFor(boardsRead, 'six watched-board cards, each read', 120000, 1000);
    const writes4 = world.writes.length;
    // the same door as the wide walk: New ticket, paste the What, Draft, Draft it
    await openPasteBox('the paste box');
    await typeInto('batch-source', WHAT);
    await press(/^Draft$/, '#focus button');
    await waitFor(() => view("[...document.querySelectorAll('#focus button')].some((b) => /^Draft it$/.test(b.textContent.trim()))"), 'the card that says what Draft will make', 40000, 700);
    await shot('draft-says-narrow');
    await press(/^Draft it$/);
    await waitFor(() => view("!!document.querySelector('.focus[data-view=create]')"), 'the Create view', 20000, 500);
    await shot('create-new-narrow');
    await typeInto('what', WHAT);
    await typeInto('why', WHY);
    await press(/^Confirm what and why$/);
    await clickDom('[data-act=po-draft][data-data=propose][data-id=title]');
    await sleep(2500);
    await clickDom('[data-act=po-draft][data-data=pick-open][data-id=priority]');
    await scrollFocus('end');
    await shot('create-review-narrow');
    const overflow = await view("document.documentElement.scrollWidth > document.documentElement.clientWidth + 2");
    f.check(!overflow, 'nothing overflows the narrow window sideways', String(overflow));
    f.check(world.writes.length === writes4, 'the narrow run wrote nothing (a draft and its Confirm and Suggest are not Jira writes)', `${writes4} -> ${world.writes.length}`);
  });
  // ---- Batch, in the real window -----------------------------------------------------------------------------------------------------
  const QA_LIST = [
    'Checkout button does nothing on Safari 17',
    'Discount code accepted twice',
    'Basket empties after login on Android app',
    'Price shows 0,00 for bundle items',
    'Order email missing VAT line',
    'Address autocomplete freezes the page',
    'Search returns sold-out items first',
    'Footer link "Returns" 404',
    'Gift card balance not updated after refund',
    'Slow product page on 3G (8 s)',
    'Typo in shipping banner',
    'Checkout button does nothing on safari 17',
  ].join('\n');
  const batchIds = () => view("[...document.querySelectorAll('.brow')].map((d) => d.getAttribute('data-key').replace('po-brow-', ''))");
  const rowsOfBatch = () => view(String.raw`[...document.querySelectorAll('.brow > summary')].map((s) => s.textContent.replace(/\s+/g, ' ').trim())`);

  await report.feature('P05', 'Batch in the real window: New batch, Split, the type for all, grouped gaps, Shared by all, review, Create selected with one refused, one ticket followed (2.3.0 S3)', async (f) => {
    await wideBox();
    await openCockpit(rig, { clean: false });
    await toHome();
    await waitFor(boardsRead, 'six watched-board cards, each read', 120000, 1000);
    const writes0 = world.writes.length;

    f.step('Boards home: New ticket takes a pasted list; ONE Draft button says what it will make (2.5.4 sec 8: no New batch, no Split button)');
    await openPasteBox('the source box');
    const src = await view(`({ area: !!document.querySelector('[data-po-field=batch-source]'), buttons: [...document.querySelectorAll('#focus button')].map((b) => b.textContent.trim()) })`);
    f.check(src.area && src.buttons.includes('Draft') && !src.buttons.some((t) => /^Split into tickets|^Draft it$|^Draft \d+ tickets$/.test(t)), 'the source box: the list and ONE Draft button (nothing to choose before it is read)', JSON.stringify(src));
    await typeInto('bf:src:label', 'QA report, sprint 14');
    await typeInto('bf:src:from', 'K. Johnson');
    await typeInto('batch-source', QA_LIST);
    await shot('batch-source-wide');
    await press(/^Draft$/, '#focus button');
    await waitFor(() => view("[...document.querySelectorAll('#focus button')].some((b) => /^Draft \\d+ tickets$/.test(b.textContent.trim()))"), 'the card that says "Draft N tickets"', 40000, 700);
    const says = await view("({ text: document.querySelector('.focus[data-view=batch-source]').innerText.replace(/\\s+/g, ' '), buttons: [...document.querySelectorAll('#focus button')].map((b) => b.textContent.trim()) })");
    f.check(says.buttons.some((t) => /^Draft 12 tickets$/.test(t)) && says.buttons.includes('Keep as one') && /This looks like 12 tickets/.test(says.text), 'Draft read the list: "This looks like 12 tickets", with "Draft 12 tickets" and "Keep as one" (the repeat is merged on the split)', JSON.stringify(says.buttons));
    f.check(world.writes.length === writes0 && (await trackerAll()).every((r) => !/Batch #/.test(r.text)), 'nothing is drafted or written before the next click', '');
    await press(/^Draft 12 tickets$/);
    await waitFor(() => view("!!document.querySelector('.focus[data-view=batch]')"), 'the batch view', 30000, 700);
    await sleep(1500);

    f.step('Draft N tickets: 12 lines become Ticket #n drafts; the repeat is merged; the type is asked once, for all');
    const split = await view(String.raw`(() => ({
      head: (document.querySelector('.fk') || {}).textContent.replace(/\s+/g, ' '),
      title: (document.querySelector('.ft') || {}).textContent,
      card: (document.querySelector('.decision') || {}).textContent.replace(/\s+/g, ' '),
      cards: document.querySelectorAll('.focus[data-view=batch] .decision').length,
      sum: (document.querySelector('.bsum') || {}).textContent,
      drafts: (document.querySelector('.bdrafts .ctitle') || {}).textContent,
      stages: [...document.querySelectorAll('.bar .stage')].map((s) => s.textContent.trim() + (s.classList.contains('current') ? '*' : '')).join(' '),
      chips: [...document.querySelectorAll('.decision .row-actions button')].map((b) => b.textContent.trim()).join('/'),
      panel: (document.querySelector('aside.wb-side .csum') || {}).textContent,
      createBtn: [...document.querySelectorAll('#focus .fbtns button')].map((b) => b.textContent.trim() + (b.disabled ? ' (off)' : '')).join('|'),
    }))()`);
    f.ev(JSON.stringify(split));
    f.check(/Batch #\d+/.test(split.head) && /12 tickets/.test(split.head) && /QA report, sprint 14 from K\. Johnson/i.test(split.head) && /Batch · QA report, sprint 14/.test(split.title), 'the header: the batch number, 12 tickets, the source and who it is from', split.head);
    f.check(split.cards === 1 && /Needs you · Type/.test(split.card) && /What type are these 11 tickets/.test(split.card), 'ONE question card: the type for all (the repeat is not a ticket to type)', split.card.slice(0, 120));
    f.check(split.chips === 'Story/Defect/Task/Open in chat', 'the type options are the card\'s answers', split.chips);
    f.check(/Drafts · 12 lines/.test(split.drafts) && /11 with a gap/.test(split.sum) && /1 merged/.test(split.sum), 'the compact summary counts all 12 lines: 11 with a gap, 1 merged', `${split.drafts} / ${split.sum}`);
    f.check(/^Source Split Standardise Gaps Review & create/.test(split.stages.replace(/\*/g, '')), 'the five steps follow the batch', split.stages);
    f.check(/^\d+ things? left before you can create/.test(split.panel ?? '') && /^Create tickets \(0\) \(off\)/.test(split.createBtn.split('|')[0]), 'the What is left panel says what is left before Create; the header Create tickets (0) waits', `${split.panel} / ${split.createBtn}`);
    const split2 = await rowsOfBatch();
    f.check(split2.length === 12 && split2.filter((t) => /Merged into Ticket #\d+/.test(t)).length === 1, 'twelve collapsed rows; the repeat says "Merged into Ticket #n"', split2.slice(-2).join(' || '));
    const tracker = await trackerAll();
    f.check(tracker.some((r) => /Batch #\d+/.test(r.text) && /\(12\)/.test(r.text)), 'the (hidden) tracker has ONE batch row "Batch #n (12)"', JSON.stringify(tracker.filter((r) => /Batch/.test(r.text)).map((r) => r.text)));
    const kids = await view("document.querySelectorAll('.queue .list .row.kid').length");
    f.check(kids === 5 && (await view("!!document.querySelector('.queue .list .kidmore')")), 'it expands into its Ticket #n rows, five shown, then "N more"', String(kids));
    await shot('batch-split-wide');

    f.step('the type for all, then ONE question for the tickets it applies to, asked once');
    await press(/^Defect$/);
    await sleep(1500);
    // a possible existing ticket was found by the read-only search: a Gap with the default "new"
    const maybe = await view("(document.querySelector('.decision') || {}).textContent.replace(/\\s+/g, ' ')");
    f.check(/Maybe SHOP-44|SHOP-44/.test(maybe) && /Create a new ticket/.test(maybe), 'Maybe SHOP-44 (found by a read-only search) is a question with the default "new ticket"', maybe.slice(0, 160));
    await press(/^Create a new ticket$/);
    const where = await view(String.raw`(() => ({ card: (document.querySelector('.decision') || {}).textContent.replace(/\s+/g, ' '), boxes: document.querySelectorAll('.decision input[data-pick]').length, checked: document.querySelectorAll('.decision input[data-pick]:checked').length }))()`);
    f.check(/Needs you · Where/.test(where.card) && /Applies to 11 items/.test(where.card) && where.boxes === 11 && where.checked === 11, 'Where is asked ONCE with "Applies to 11 items" and a checkbox per ticket', where.card.slice(0, 120));
    await shot('batch-gaps-wide');
    const ANS = { where: 'shop-web, checkout flow', steps: 'Open the page, do the thing, look at the result', expected: 'It works', actual: 'It does not' };
    for (const [g, text] of Object.entries(ANS)) {
      await typeInto(`gap-${g}`, text);
      await press(/^Apply to the ticked$/);
      await sleep(600);
    }
    await waitFor(() => view("/Ready to create/.test((document.querySelector('.startnote') || {}).textContent || '')"), 'Ready to create', 30000, 700);
    const ready = await view(String.raw`(() => ({ line: (document.querySelector('.startnote') || {}).textContent.replace(/\s+/g, ' '), cards: document.querySelectorAll('.focus[data-view=batch] .decision').length, buttons: [...document.querySelectorAll('#focus .fbtns button')].map((b) => b.textContent.trim() + (b.disabled ? ' (off)' : '')), panel: (document.querySelector('aside.wb-side .csum') || {}).textContent, stages: [...document.querySelectorAll('.bar .stage')].map((s) => s.textContent.trim() + (s.classList.contains('current') ? '*' : '')).join(' ') }))()`);
    f.ev(JSON.stringify(ready));
    f.check(/Ready to create 11 defects in SHOP/.test(ready.line) && /not to a sprint/.test(ready.line) && /One write at a time/.test(ready.line) && /A batch holds at most 25/.test(ready.line) && /Nothing is written to Jira before the click/.test(ready.line), 'the line under the header: Ready to create 11 defects, to the backlog, one write at a time, the cap, nothing before the click', ready.line.slice(0, 200));
    f.check(ready.cards === 0 && ready.buttons.join('|') === 'Create tickets (11)|Open in chat|Save|Discard batch' && /^Ready to create 11 tickets/.test(ready.panel ?? ''), 'no question card is left; the header Create tickets (11) is on; the panel says Ready to create 11 tickets', JSON.stringify(ready.buttons));
    f.check(world.writes.length === writes0, 'NOTHING has reached Jira before the click', String(world.writes.length - writes0));

    f.step('Shared by all (in the What\'s left panel): Epic, Labels, Components set once; the batch label is said');
    await clickDom('.bshared [data-act=po-batch][data-data=pick-open][data-id=epic]');
    await clickDom('.bshared [data-act=po-batch][data-data=pick-epic][data-id=SHOP-9]');
    await clickDom('.bshared [data-act=po-batch][data-data=pick-open][data-id=labels]');
    await clickDom('.bshared [data-act=po-batch][data-data=adding][data-id=label]');
    await typeInto('batch-new-label', 'qa-sprint-14');
    await clickDom('[data-act=po-batch][data-data=new-label]');
    await clickDom('.bshared [data-act=po-batch][data-data=pick-open][data-id=labels]');
    await clickDom('.bshared [data-act=po-batch][data-data=adding][data-id=label]');
    await typeInto('batch-new-label', 'defect');
    await clickDom('[data-act=po-batch][data-data=new-label]');
    await clickDom('.bshared [data-act=po-batch][data-data=pick-open][data-id=components]');
    await clickDom('.bshared [data-act=po-batch][data-data=pick-components][data-id=Checkout]');
    await clickDom('.bshared [data-act=po-batch][data-data=pick-open][data-id=components]');
    const shared = await view(String.raw`(() => { const c = document.querySelector('.bshared'); return { text: c.textContent.replace(/\s+/g, ' '), pickOne: !!c.querySelector('.pick.one') }; })()`);
    const cols = await view(String.raw`(() => { const a = document.querySelector('aside.wb-side').getBoundingClientRect(); const m = document.querySelector('.cmain').getBoundingClientRect(); return { beside: a.right <= m.left + 2 && a.top < m.bottom, stacked: a.bottom <= m.top + 2, aside: Math.round(a.width), main: Math.round(m.width) }; })()`);
    // What's left (with Shared by all) is the page's side panel: BESIDE the question and the drafts in a wide window (and above them below 900 px)
    f.check(cols.beside && !cols.stacked && cols.main > cols.aside, 'wide window: the What\'s left panel (with Shared by all) sits beside the drafts, the drafts keep the larger column', JSON.stringify(cols));
    f.check(/Shared by all 11/.test(shared.text) && /SHOP-9/.test(shared.text) && /qa-sprint-14/.test(shared.text) && /defect/.test(shared.text) && /Checkout/.test(shared.text) && /The label batch-\d+ is added to every ticket/.test(shared.text), 'Shared by all 11: the epic, two labels, the component, and the batch label said', shared.text.slice(0, 200));

    f.step('review: open one row (one at a time), drop a line, tick three, open one (the Defect template)');
    const ids = await batchIds();
    await clickDom(`details[data-key="po-brow-${ids[10]}"] > summary`);
    await clickDom(`[data-act=po-batch][data-data=drop][data-id="${ids[10]}"]`);
    await clickDom('[data-act=po-batch][data-data=tick-all]');
    await clickDom('[data-act=po-batch][data-data=tick-all]');
    for (const id of [ids[0], ids[1], ids[3]]) await clickDom(`[data-act=po-batch][data-data=tick][data-id="${id}"]`);
    await clickDom(`details[data-key="po-brow-${ids[4]}"] > summary`);
    await scrollFocus('top');
    const rev = await view(String.raw`(() => ({
      selected: [...document.querySelectorAll('.brow > summary input[type=checkbox]:checked')].length,
      createSel: ([...document.querySelectorAll('#focus .fbtns button')].find((b) => /^Create tickets/.test(b.textContent.trim())) || {}).textContent,
      expanded: [...document.querySelectorAll('.brow[open]')].map((d) => d.getAttribute('data-key')),
      labels: [...document.querySelectorAll('.brow[open] details.tgroup .gt')].map((l) => l.textContent.trim()).join(','),
      states: [...document.querySelectorAll('.brow > summary .pill')].map((p) => p.textContent.trim()).join(','),
    }))()`);
    f.ev(JSON.stringify(rev));
    f.check(rev.selected === 3 && /Create tickets \(3\)/.test(rev.createSel), 'three ticked: Create tickets (3)', JSON.stringify(rev));
    f.check(rev.expanded.length === 1 && rev.expanded[0] === `po-brow-${ids[4]}` && /Where/.test(rev.labels) && /Steps/.test(rev.labels) && /Expected/.test(rev.labels) && /Actual/.test(rev.labels) && /Severity/.test(rev.labels), 'ONE row is open (the earlier one closed) and shows the Defect page\'s own sections: Where, Steps, Expected, Actual, Environment, Severity', rev.labels);
    f.check(/Dropped/.test(rev.states) && /Duplicate/.test(rev.states) && (rev.states.match(/Ready/g) || []).length === 10, 'rows: ten Ready, one Duplicate, one Dropped', rev.states);
    await shot('batch-review-wide');
    await view("document.querySelector('.brow[open]').scrollIntoView({ block: 'start' }); true");
    await sleep(600);
    await shot('batch-review-row-wide');
    await scrollFocus('top');
    await scrollFocus('end');
    await shot('batch-review-wide-end');
    await scrollFocus('top');

    f.step('Create tickets (3): one write at a time after the click; Jira refuses the second, the others go on; a partial result');
    world.refuse.summaryIncludes = 'Discount code';
    const attemptsBefore = world.attempts.length;
    await press(/^Create tickets \(3\)$/, '#focus .fbtns button');
    await waitFor(() => view("document.body.textContent.includes('Created (2)')"), 'the partial result', 60000, 1000);
    await sleep(1500);
    const tried = world.attempts.slice(attemptsBefore);
    f.check(tried.length === 3 && tried[0] === 'Checkout button does nothing on Safari 17' && tried[1] === 'Discount code accepted twice' && tried[2] === 'Price shows 0 00 for bundle items', 'three attempts, in order, one each (the refused one was not retried)', JSON.stringify(tried));
    const made = world.writes.slice(writes0);
    f.check(made.length === 2, 'exactly two creates reached the fake Jira (the third was refused)', String(made.length));
    f.check(made.every((w) => w.method === 'POST' && /\/issue$/.test(w.path) && /Written by J\.O\.B\.S/.test(String(w.body.fields.description)) && w.body.fields.labels.some((l) => /^batch-\d+$/.test(l)) && w.body.fields.labels.includes('qa-sprint-14') && w.body.fields.issuetype.name === 'Defect' && w.body.fields.customfield_10014 === 'SHOP-9'), 'each create: the marker, the batch-n label, the shared labels and epic, the type', JSON.stringify(made.map((w) => w.body.fields.labels)));
    f.check(made.length === 2 && made.every((w) => { const d = String(w.body.fields.description).replace(/\\(.)/g, '$1'); return /Steps to reproduce/.test(d) && d.includes(ANS.steps) && d.includes(ANS.where) && d.includes(ANS.expected) && d.includes(ANS.actual); }), 'each description carries the Defect template with the answers in their own sections', String((made[0] || { body: { fields: {} } }).body.fields.description).replace(/\n/g, ' | ').slice(0, 300));
    f.check(made.length === 2 && JSON.stringify(made[0].body.fields.components) === JSON.stringify([{ name: 'Checkout' }]), 'the shared component is on each ticket', '');
    f.check(noWrites().length === 0, 'no other write was attempted (nothing linked, closed or marked duplicate)', noWrites().join(','));
    const part = await view(String.raw`(() => ({
      card: (document.querySelector('.decision') || {}).textContent.replace(/\s+/g, ' '),
      created: [...document.querySelectorAll('.bdrafts ul.rows li.tone-green')].map((l) => l.textContent.replace(/\s+/g, ' ').trim()),
      refusedRow: ([...document.querySelectorAll('.brow > summary')].find((s) => /Refused/.test(s.textContent)) || {}).textContent,
    }))()`);
    f.ev(JSON.stringify(part));
    f.check(part.created.length === 2 && /SHOP-30\d/.test(part.created[0]), 'the created ones moved to Created, with their keys', JSON.stringify(part.created));
    f.check(/Needs you · Jira refused 1 ticket/.test(part.card) && /Retry/.test(part.card) && /Severity is not available/.test(part.card), 'the card is Retry for the refused one, with Jira\'s reason', part.card.slice(0, 200));
    f.check(/Refused/.test(part.refusedRow || '') && /Jira refused/.test(part.refusedRow || ''), 'the refused row says why', String(part.refusedRow));
    await shot('batch-partial-wide');
    const kidsNow = await view("[...document.querySelectorAll('.queue .list .row.kid')].map((k) => k.textContent.replace(/\\s+/g, ' ').trim())");
    f.check(kidsNow.length >= 5 && kidsNow.some((k) => /Created/.test(k)), 'the tracker\'s batch row follows: its tickets show Created / Ready / Refused', JSON.stringify(kidsNow));

    f.step('one ticket of the batch is followed on its own (uncollapsed), from its row in the (hidden) tracker: the tracker still runs, 2.5.2 sec 16');
    const refusedId = ids[1];
    await rig.eval(await cockpitSid(rig), `[...document.querySelectorAll('.queue .list .row.kid')].find((k) => k.dataset.id === 'running:${refusedId}')?.click(); true`);
    await sleep(2000);
    const one = await view(String.raw`(() => ({ crumb: (document.querySelector('.crumb') || {}).textContent.replace(/\s+/g, ' '), card: (document.querySelector('.decision') || {}).textContent.replace(/\s+/g, ' '), head: (document.querySelector('.fk') || {}).textContent.replace(/\s+/g, ' '), fields: [...document.querySelectorAll('#focus .lbl')].map((l) => l.textContent.trim()).join(',') }))()`);
    f.check(/Batch #\d+/.test(one.crumb) && new RegExp(`/${refusedId}$`).test(one.crumb), 'the crumb: Batch / Ticket (followed on its own)', one.crumb);
    // Steps to reproduce is one row per step in the Defect page's own Steps section (create/render.ts stepsSection), not a text field
    const steps = await view("[...document.querySelectorAll('[data-key=po-sec-steps] .rows li .rt')].map((x) => x.textContent.trim()).join(' | ')");
    f.check(steps === ANS.steps, 'the followed ticket shows the Steps the person gave for all, as its step row in the Steps section', String(steps));
    f.check(/Retry/.test(one.card) && /Retry “Discount code accepted twice” on its own/.test(one.card), 'its own decision: Retry this one', one.card.slice(0, 120));
    f.check(/in Batch #\d+ · line 2 of QA report, sprint 14/.test(one.head), 'the header says which line of the report it is', one.head);
    await shot('batch-ticket-wide');
    f.check(world.writes.length - writes0 === 2, 'looking at a ticket wrote nothing', String(world.writes.length - writes0));
  });

  await report.feature('P06', 'Batch, narrow: the review with a row open, the partial result and a followed ticket in a 700 px window (2.3.0 S3)', async (f) => {
    setWindowBox(rig, { x: 10, y: 10, w: 700, h: 1000 });
    await sleep(2500);
    for (const c of ['workbench.action.closeSidebar', 'workbench.action.closeAuxiliaryBar', 'workbench.action.closePanel']) await rig.bridge(c).catch(() => {});
    await sleep(1500);
    await openCockpit(rig, { clean: false });
    await toHome();
    await waitFor(boardsRead, 'six watched-board cards, each read', 120000, 1000);
    // the batch is on the home's "Needs you, on no watched board" list (a visible row); the hidden tracker row is the fallback
    const opened = await view(String.raw`(() => { const el = [...document.querySelectorAll('[data-act=select]')].find((x) => x.getClientRects().length > 0 && /Batch #\d+/.test(x.textContent)); if (!el) return false; el.click(); return true; })()`);
    f.ev(`opened from a visible home row: ${opened}`);
    if (!opened) await view("(() => { const k = [...document.querySelectorAll('.queue .list .row')].find((x) => /Batch #\d+/.test(x.textContent)); if (k) k.click(); return !!k; })()");
    await sleep(2200);
    await waitFor(() => view("!!document.querySelector('.focus[data-view=batch]')"), 'the batch view', 20000, 500);
    await clickDom('.brow:not([open]) > summary');
    await scrollFocus('top');
    await shot('batch-review-narrow');
    const overflow = await view("document.documentElement.scrollWidth > document.documentElement.clientWidth + 2");
    f.check(!overflow, 'nothing overflows the narrow window sideways', String(overflow));
    const stacked = await view("(() => { const a = document.querySelector('aside.wb-side'), m = document.querySelector('.cmain'); if (!a || !m) return false; return a.getBoundingClientRect().bottom <= m.getBoundingClientRect().top + 2; })()");
    f.check(stacked, 'the What is left panel (with Shared by all) sits above the drafts in a narrow pane (below 900 px; render.ts:483)', String(stacked));
    await scrollFocus('end');
    await shot('batch-review-narrow-end');
    await scrollFocus('top');
    const kid = await view("(() => { const k = [...document.querySelectorAll('.queue .list .row.kid')].find((x) => /Ready/.test(x.textContent)); if (!k) return false; k.click(); return true; })()");
    await sleep(2000);
    f.check(kid && (await view("!!document.querySelector('.focus[data-view=batch-ticket]')")), 'a ticket is followed from the narrow tracker', String(kid));
    await shot('batch-ticket-narrow');
    f.check(!(await view("document.documentElement.scrollWidth > document.documentElement.clientWidth + 2")), 'the followed ticket does not overflow either', '');
    f.check(noWrites().length === 0, 'nothing was written by looking', noWrites().join(','));
  });

  // ---- the Board ---------------------------------------------------------------------------------------------------------------------------------
  const boardView = String.raw`(() => {
    const txt = (e) => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
    const cols = [...document.querySelectorAll('.bar.bgrid5 .stage > span')].map(txt);
    const lanes = [...document.querySelectorAll('details.tgroup[data-lane] > summary')].map(txt);
    const where = (key) => { const c = document.querySelector('[data-card="' + key + '"]'); return c ? (c.closest('[data-col]') || {}).dataset?.col : undefined; };
    const card = (key) => txt(document.querySelector('[data-card="' + key + '"]'));
    return { cols, lanes, where: { 'SHOP-58': where('SHOP-58'), 'SHOP-57': where('SHOP-57'), 'SHOP-44': where('SHOP-44'), 'SHOP-35': where('SHOP-35'), 'SHOP-66': where('SHOP-66') }, c58: card('SHOP-58'), c57: card('SHOP-57'), c44: card('SHOP-44'), c35: card('SHOP-35'), c66: card('SHOP-66'), foot: txt(document.querySelector('.focus[data-view=board] > p.muted')), hasSeg: !!document.querySelector('.pg-seg'), project: txt(document.querySelector('[data-data=project-menu]')) };
  })()`;
  const ctxMenu = (key) => view(`(() => { const c = document.querySelector('[data-card="${key}"]'); c.scrollIntoView({ block: 'center' }); c.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); return true; })()`).then(() => sleep(2200)).then(() => view(`(() => { const m = document.querySelector('[data-board-menu]'); if (m) m.scrollIntoView({ block: 'nearest' }); return true; })()`)).then(() => sleep(500));
  const esc = () => view(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); true`).then(() => sleep(900));

  const wbBoard = String.raw`(() => {
    const txt = (e) => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
    const cols = [...document.querySelectorAll('.focus[data-view=watch-board] .bcol')].map((c) => ({ stage: c.dataset.stage, title: c.dataset.title, n: c.querySelectorAll('.bcard').length }));
    const chip = {}; const stageOf = {};
    for (const c of document.querySelectorAll('.focus[data-view=watch-board] .bcard')) { chip[c.dataset.card] = c.dataset.chip || ''; stageOf[c.dataset.card] = c.closest('.bcol')?.dataset.stage; }
    return { cols, chip, stageOf, pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 2, text: txt(document.querySelector('.focus[data-view=watch-board]')) };
  })()`;
  const openSho = async () => {
    await toHome();
    await openBoardCard('SHOP');
    await waitFor(() => view("!!document.querySelector('.focus[data-view=watch-board] .bcard')"), 'the board cards', 40000, 500);
    await sleep(2000);
  };
  const wbMenu = async (key) => {
    await view(`(() => { const c = document.querySelector('.bcard[data-card="${key}"]'); c.scrollIntoView({ block: 'center' }); return true; })()`);
    await sleep(700);
    await view(`(() => { const c = document.querySelector('.bcard[data-card="${key}"]'); const r = c.getBoundingClientRect(); c.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + 10 })); return true; })()`);
    await sleep(900);
    return view(String.raw`(() => { const m = document.querySelector('.wmenu'); return m ? { items: [...m.querySelectorAll('.mi')].map((x) => x.textContent.trim()), foot: (m.querySelector('.wm-f') || {}).textContent || '' } : null; })()`);
  };

  await report.feature('P07', 'Board in the real window: open a watched board, columns and cards, a card menu (staged, nothing written until Apply), a move, a story moved back (2.3.0 S4, 2.5.2 boards)', async (f) => {
    await wideBox();
    await openCockpit(rig, { clean: false });
    await toHome();
    await waitFor(boardsRead, 'six watched-board cards, each read', 120000, 1000);
    const writes0 = world.writes.length;
    f.step('Boards home: the SHOP board card opens the board (double-click; 2.5.2 sec 1.4 removed the Open board button)');
    await openSho();
    const b = await view(wbBoard);
    f.ev(JSON.stringify(b));
    const want = stageCounts(world, 'SHOP');
    f.check(['backlog', 'ready', 'progress', 'review', 'done'].every((s, i) => b.cols[i]?.stage === s), 'the five stages in order: Backlog, Ready, In Progress, In Review, Done', JSON.stringify(b.cols));
    f.check(['backlog', 'ready', 'progress', 'review', 'done'].every((s, i) => b.cols.filter((c) => c.stage === s).reduce((n, c) => n + c.n, 0) === want[i]), 'each stage holds the cards the board card said (the invented world: ' + want.join('/') + ')', JSON.stringify(b.cols));
    f.check(!b.pageOverflow, 'the page does not scroll sideways', '');
    // The PO check chip shows only where a PO check label is configured (off by default: watch.ts chipOf), and the chip word for backlog-ready is "Ready"
    f.check(b.chip['SHOP-58'] === 'refine' && b.chip['SHOP-44'] === '' && b.chip['SHOP-35'] === 'ready' && b.chip['SHOP-20'] === 'ready' && b.chip['SHOP-57'] === '', 'the lifecycle chips follow the labels: SHOP-58 Refine by Devs, SHOP-35 and SHOP-20 Ready, SHOP-44 (po-check) and SHOP-57 none: the PO check chip is off by default', JSON.stringify([b.chip['SHOP-58'], b.chip['SHOP-44'], b.chip['SHOP-35'], b.chip['SHOP-57']]));
    const chipWords = await view(String.raw`Object.fromEntries(['SHOP-58', 'SHOP-35', 'SHOP-44'].map((k) => [k, [...document.querySelectorAll('.bcard[data-card="' + k + '"] .pill')].map((p) => p.textContent.trim()).find((t) => /^(Refine by Devs|PO check|Ready)$/.test(t)) ?? '']))`);
    f.check(chipWords['SHOP-58'] === 'Refine by Devs' && chipWords['SHOP-35'] === 'Ready' && chipWords['SHOP-44'] === '', 'the chip words are Refine by Devs and Ready (it was Backlog ready); a po-check card draws no chip', JSON.stringify(chipWords));
    await view("(document.querySelector('[data-act=po-watch][data-data=swim][data-id=epic]') || document.body).click(); true");
    await sleep(1500);
    const lanes = await view(wbBoard);
    f.check(/SHOP-9/.test(lanes.text) && /SHOP-5/.test(lanes.text) && /No epic/.test(lanes.text), 'swimlanes by epic: SHOP-9, SHOP-5 and No epic', lanes.text.slice(0, 160));
    await shot('board-wide');

    f.step('a card menu (right-click): Open, Open in Jira, the lifecycle marks and Flag; staged in Pending changes, nothing reaches Jira until Apply');
    const m = await wbMenu('SHOP-57');
    f.ev(JSON.stringify(m));
    f.check(!!m && ['Open', 'Open in Jira', 'Mark refined', 'Tag Refine by Devs', 'Flag', 'Mark as Ready'].every((l) => m.items.some((i) => i.startsWith(l))) && m.items.includes('Close as done') && m.items.includes('Close as duplicate of...'), 'the menu has Open, Open in Jira, Mark refined, Mark as Ready (an untagged backlog card), Tag Refine by Devs, Flag, and the Close group', JSON.stringify(m?.items));
    f.check(!!m && /Staged in Pending changes/.test(m.foot) && /nothing reaches Jira until Apply/.test(m.foot), 'the menu says it: staged in Pending changes, nothing reaches Jira until Apply', m?.foot ?? '');
    await shot('board-menu-wide');
    await esc();
    f.check(!(await view("!!document.querySelector('.wmenu')")), 'Esc closes the menu', '');
    // The lifecycle is Refine by Devs, Refined (no tag), Ready; PO check is off by default. Mark refined on a card tagged Refine by Devs takes the tag off.
    f.step('Mark refined on a card tagged Refine by Devs (SHOP-58): staged first, ONE label write only after Apply (the tag stays unless the person says the developers refined it)');
    await wbMenu('SHOP-58');
    await view("([...document.querySelectorAll('.wmenu .mi')].find((x) => /^Mark refined/.test(x.textContent.trim())) || document.body).click(); true");
    await sleep(2500);
    f.check(world.writes.length === writes0, 'staged: NOTHING has reached Jira yet', String(world.writes.length - writes0));
    const tray = await view("(document.querySelector('[data-pending]') || {}).textContent || ''");
    f.check(/Pending changes/.test(tray) && /SHOP-58/.test(tray) && /Apply/.test(tray), 'the Pending changes tray lists the change with SHOP-58 and Apply', tray.replace(/\s+/g, ' ').slice(0, 160));
    await shot('board-staged-wide');
    await clickDom('[data-act=po-pending][data-data=apply]');
    await waitFor(async () => world.writes.length > writes0, 'the label write after Apply', 30000, 700);
    await sleep(1500);
    const wrote = world.writes.slice(writes0);
    const wl = wrote[0]?.body?.update?.labels ?? [];
    f.check(wrote.length === 1 && wrote[0].method === 'PUT' && /SHOP-58$/.test(wrote[0].path) && wl.length === 1 && wl[0].remove === 'backlog-ready' && !wl.some((l) => l.add || l.remove === 'refine-by-devs'), 'exactly one write reached Jira, after Apply: a label update on SHOP-58 that only takes backlog-ready off (the Refine by Devs tag stays: it is removed ONLY when the person says the developers refined it; no po-check is added, the PO check label is off by default)', JSON.stringify(wrote.map((x) => [x.method, x.path, x.body])));
    // Close as done / Close as duplicate of... are on the watched board's card menu again (restored). The menu, the guard's own sentence on a card in flight, the consent
    // card before any write, the single-flight card: all asserted here. The refusal while a mass action is queued needs the pacer's gap: it is P11.
    f.step('R1: the card menu has a Close group (last): Close as done, Close as duplicate of..., and says Close asks first; a card in flight has both off with the guard\'s sentence');
    const closeMenu = (key) => wbMenu(key).then(() => view(String.raw`(() => { const m = document.querySelector('.wmenu'); if (!m) return null; const caps = [...m.querySelectorAll('.wm-cap')].map((x) => x.textContent.trim()); const it = (d) => { const b = m.querySelector('[data-data="' + d + '"]'); return b ? { label: b.textContent.trim(), off: b.disabled || b.getAttribute('aria-disabled') === 'true', tip: b.title } : null; }; return { caps, done: it('close-done'), dup: it('close-dup'), why: [...m.querySelectorAll('.why')].map((x) => x.textContent.trim()), foots: [...m.querySelectorAll('.wm-f')].map((x) => x.textContent.trim()), items: [...m.querySelectorAll('.mi')].map((x) => x.textContent.trim()) }; })()`));
    const free = await closeMenu('SHOP-57');
    f.ev(JSON.stringify(free));
    f.check(!!free && free.caps.at(-1) === 'Close' && free.caps.indexOf('Flag') >= 0 && free.caps.indexOf('Flag') < free.caps.indexOf('Close'), 'R1: the Close group is the last group of the card menu, after Flag', JSON.stringify(free?.caps));
    f.check(!!free?.done && !!free?.dup && free.done.label === 'Close as done' && free.dup.label === 'Close as duplicate of...' && free.items.indexOf('Close as done') < free.items.indexOf('Close as duplicate of...'), 'R1: the items are Close as done, then Close as duplicate of...', JSON.stringify(free?.items));
    f.check(!!free && !free.done.off && !free.dup.off && free.why.length === 0 && free.foots.some((t) => /Close asks you first, then writes to Jira at once/.test(t)), 'R1: for a ticket nobody works on both are on, and the foot says Close asks you first, then writes to Jira at once', JSON.stringify(free?.foots));
    await esc();
    const flightKey = await view("(() => { const c = document.querySelector('.focus[data-view=watch-board] .bcard[data-inflight]'); return c ? c.dataset.card : null; })()");
    f.check(!!flightKey, 'R1: the invented board has a card whose status says work is in flight (its card carries the guard sentence)', String(flightKey));
    if (flightKey) {
      const sentence = await view(`document.querySelector('.bcard[data-card="${flightKey}"]').dataset.inflight`);
      const fm = await closeMenu(flightKey);
      f.ev(JSON.stringify(fm));
      f.check(!!fm?.done && !!fm?.dup && fm.done.off && fm.dup.off && /^Work is in flight: it is .+\. It cannot be closed while someone is on it\.$/.test(sentence) && fm.why.length >= 1 && fm.why.every((t) => t === sentence) && fm.done.tip === sentence && fm.dup.tip === sentence, 'R1: on a card in flight (' + flightKey + ') Close as done and Close as duplicate are off, with the guard\'s own sentence under them and as their tooltip', JSON.stringify({ sentence, fm }));
      await esc();
    }
    f.step('R1: Close as done asks FIRST on a consent card that names the ticket and the write; no yes, nothing written; a second click does not open a second card (C-02)');
    const wClose = world.writes.length;
    await closeMenu('SHOP-57');
    await view("(document.querySelector('.wmenu [data-data=\"close-done\"]') || document.body).click(); true");
    const dcard = await askCard(20000);
    f.ev(`close-done consent card: ${dcard}`);
    f.check(!!dcard && /SHOP-57/.test(dcard) && /close/i.test(dcard) && /done/i.test(dcard), 'R1: the consent card names SHOP-57 and says it is closed as done', String(dcard).slice(0, 260));
    f.check(world.writes.length === wClose, 'R1: NOTHING reaches Jira while the consent card waits', String(world.writes.length - wClose));
    await closeMenu('SHOP-57');
    await view("(document.querySelector('.wmenu [data-data=\"close-done\"]') || document.body).click(); true");
    await sleep(1500);
    const cards = await view("document.querySelectorAll('.askcard[data-ask]').length");
    f.check(cards === 1, 'R1 / C-02: a second click on the same Close, before the first card is answered, opens no second consent card (one card per ticket and action)', String(cards));
    f.check(world.writes.length === wClose, 'R1 / C-02: and still nothing was written', String(world.writes.length - wClose));
    await view("document.querySelector('.askcard [data-act=ask][data-data=cancel]')?.click(); true");
    await sleep(2000);
    f.check((await view("document.querySelectorAll('.askcard[data-ask]').length")) === 0 && world.writes.length === wClose, 'R1: Cancel on the consent card closes it and writes nothing (the person said no)', String(world.writes.length - wClose));

    f.step('a story that moved backwards: its Needs you row on the board, its decision card');
    const r = await rows(rig);
    const row = r.find((x) => /SHOP-66/.test(x.text));
    f.check(!!row && /Decide|Unblock/.test(row.text), 'SHOP-66 is a Needs you row in the board sidecar (moved back)', row?.text ?? 'missing');
    await clickRow(/SHOP-66/);
    const card = await view(String.raw`(() => { const d = document.querySelector('.decision'); return d ? { text: d.innerText.replace(/\s+/g, ' '), rows: [...d.querySelectorAll('[data-moved-back] li')].map((l) => l.innerText.replace(/\s+/g, ' ').trim()), buttons: [...d.querySelectorAll('.act')].map((x) => x.textContent.trim()), options: [...d.querySelectorAll('input.dpick')].map((x) => x.dataset.label) } : null; })()`);
    f.ev(JSON.stringify(card));
    console.log('[po-debug] moved-back card', JSON.stringify(card));
    f.check(!!card && /moved back/i.test(card.text) && card.rows.some((x) => /^Who G\. Hopper/.test(x)) && card.rows.some((x) => /^Moved Ready to Refined/.test(x)) && card.rows.some((x) => /^Why G\. Hopper wrote: .*contradict the refund policy/.test(x)), 'the card leads with who moved it, from where, and why', card?.text?.slice(0, 200));
    // The resolutions are radio options (input.dpick[data-label]) and ONE Apply (`.act`); there is no Send; the stage words are Refine by Devs / Ready
    f.check(!!card && ['Tag Refine by Devs', 'Move to Ready', 'Leave it'].every((l) => card.options.includes(l)) && card.buttons.join('|') === 'Apply' && !card.options.some((x) => /^Send/.test(x)) && !card.options.includes('Move to Backlog ready'), 'the quick resolutions are options: Tag Refine by Devs, Move to Ready, Leave it, then one Apply (no Send; 2.5.2 sec 3: Open in chat is in the page header)', JSON.stringify({ options: card?.options, buttons: card?.buttons }));
    await shot('moved-back-wide');
    f.check(noWrites().length === 0, 'no unexpected write reached the world', noWrites().join(','));
    f.check(world.writes.length - writes0 === 1, 'one write in all: the applied label (the Close asks above wrote nothing)', String(world.writes.length - writes0));
  });

  await report.feature('P08', 'Board, narrow: the board in a 700 px window reads without sideways scrolling; the menu (2.3.0 S4, close-out)', async (f) => {
    setWindowBox(rig, { x: 10, y: 10, w: 700, h: 1000 });
    await sleep(2500);
    for (const c of ['workbench.action.closeSidebar', 'workbench.action.closeAuxiliaryBar', 'workbench.action.closePanel']) await rig.bridge(c).catch(() => {});
    await sleep(1500);
    await openCockpit(rig, { clean: false });
    await toHome();
    await waitFor(boardsRead, 'six watched-board cards, each read', 120000, 1000);
    await openSho();
    // Sec 5 (boards, line 140): "Lanes are at least 200 px wide; the board scrolls sideways inside its own frame and the page never does" (it retired the stacked stages)
    const o = await view("({ page: document.documentElement.scrollWidth > document.documentElement.clientWidth + 2, frame: (() => { const s = document.querySelector('.focus[data-view=watch-board] .bscroll'); return s ? { scrolls: s.scrollWidth > s.clientWidth + 2, w: s.clientWidth } : null; })(), cols: [...document.querySelectorAll('.focus[data-view=watch-board] .bcol')].length, minCard: Math.min(...[...document.querySelectorAll('.focus[data-view=watch-board] .bcard')].map((c) => Math.round(c.getBoundingClientRect().width))) })");
    f.check(!o.page, 'the page itself does not overflow sideways', JSON.stringify(o));
    f.check(o.cols >= 5, 'the five stages stay (each a column)', JSON.stringify(o));
    f.check(!!o.frame && o.frame.scrolls === true, 'the board scrolls sideways inside its own frame (lanes at least 200 px)', JSON.stringify(o));
    // Derived from CSS, not measured: boards/render.ts:99 LANE_MIN_PX=200 and :376 binner min-width n*200; :328 grid gap 10px; :408 details.wswim padding 0 8px 8px 11px (19 px);
    // :466 .bcol padding 8px (16 px). Five lanes: (1000 - 19 - 4*10)/5 = 188.2 column, minus 16 = 172.2 px card (rounds to 172). The doc's 173 is a rounding of this rule.
    f.check(o.minCard >= Math.floor((5 * 200 - 19 - 4 * 10) / 5 - 16), 'board cards are never narrower than the CSS minimum, 172.2 px (lane 200 px min, 2.5.2 sec 5 / render.ts:99,376,408,466; the doc says 173)', JSON.stringify(o));
    await shot('board-narrow');
    // What a person sees, not what is in the page: every stage can be brought into sight, and a card stands under its own stage
    const reach = await view(String.raw`(() => {
      const s = document.querySelector('.focus[data-view=watch-board] .bscroll'), heads = [...document.querySelectorAll('.focus[data-view=watch-board] .binner .bar .stage')];
      s.scrollLeft = s.scrollWidth;
      const box = s.getBoundingClientRect(), last = heads.at(-1).getBoundingClientRect();
      const wrong = [...document.querySelectorAll('.focus[data-view=watch-board] .bcol .bcard')].filter((c) => { const col = c.closest('.bcol'), i = [...col.parentElement.children].indexOf(col), h = heads[i].getBoundingClientRect(), r = c.getBoundingClientRect(); return Math.abs(h.left - r.left) > 40; }).map((c) => c.dataset.card);
      return { heads: heads.length, moved: s.scrollLeft, lastSeen: last.right <= box.right + 2 && last.left >= box.left - 2, wrong };
    })()`);
    f.check(reach.heads >= 5 && reach.moved > 100 && reach.lastSeen, 'the board scrolls to its last stage', JSON.stringify(reach));
    f.check(reach.wrong.length === 0, 'every card stands under its own stage', reach.wrong.join(', '));
    await shot('board-narrow-end');
    await view("document.querySelector('.focus[data-view=watch-board] .bscroll').scrollLeft = 0; true");
    const m = await wbMenu('SHOP-58');
    f.check(!!m, 'the menu opens in the narrow window', '');
    await shot('board-menu-narrow');
    await esc();
    f.check(noWrites().length === 0, 'nothing was written by looking', noWrites().join(','));
  });

  // ---- 2.3.0 S5 (research and PO autonomy), looked at in the real window at close-out -----------------------------------------------------------------------
  // Sec 8: "Ready to develop?" is the What's left side panel: ONLY the open lines are drawn (cockpit/sidePanel.ts, readinessView.ts); a closed line is absent.
  const dor = String.raw`(() => {
    const txt = (e) => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
    const lines = [...document.querySelectorAll('aside.wb-side [data-dor-line]')].map((l) => ({ id: l.dataset.dorLine, text: txt(l) }));
    const head = txt(document.querySelector('aside.wb-side .csum'));
    const finds = [...document.querySelectorAll('.finds .find')].map((x) => txt(x));
    const phases = [...document.querySelectorAll('.phases .phase:not([data-dor-line])')].map((x) => txt(x));
    return { head, lines, finds, phases, busy: txt(document.querySelector('.busy')), running: !!document.querySelector('[data-act="po-research"][disabled]') };
  })()`;
  const sec = (key) => world.writes.filter((x) => new RegExp(key).test(x.path));
  const DOR_IDS = ['intent', 'research', 'blockers', 'testable', 'edge-cases', 'classification', 'duplicates'];
  const hasLine = (d, id) => d.lines.some((l) => l.id === id);
  /** open a ticket from its card on the open SHOP board (a double-click, as a person would) */
  const openCardTicket = async (key) => {
    await view(`(() => { const c = document.querySelector('.bcard[data-card="${key}"]'); if (!c) return false; c.scrollIntoView({ block: 'center' }); c.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true; })()`);
    await waitFor(() => view("!!document.querySelector('.focus[data-view=focus]')"), `the ${key} ticket page`, 30000, 500);
    await sleep(1500);
  };

  /** open a ticket from its project's board card (home, the board, the card): how a person reaches a ticket that is on a watched board */
  const openTicket = async (project, key) => {
    await toHome();
    await openBoardCard(project);
    await waitFor(() => view("!!document.querySelector('.focus[data-view=watch-board] .bcard')"), `the ${project} board cards`, 40000, 500);
    await sleep(1500);
    await openCardTicket(key);
  };

  await report.feature('P09', 'Research in the real window: Research on SHOP-90, the run live, a possible duplicate that is a BLOCKER, "Ready to develop?" refusing, Overrule with a reason (2.3.0 S5; 2.5.4 What is left panel)', async (f) => {
    await wideBox();
    await openCockpit(rig, { clean: false });
    await toHome();
    await waitFor(boardsRead, 'six watched-board cards, each read', 120000, 1000);
    const writes0 = world.writes.length;
    f.step('a Watching ticket opened from the SHOP board card: its What is left panel lists only what is left, research not yet done');
    await openSho();
    await openCardTicket('SHOP-90');
    await waitFor(() => view("!!document.querySelector('aside.wb-side [data-dor-line]')"), 'the What is left panel with its lines', 40000, 500);
    let d = await view(dor);
    f.ev(JSON.stringify(d));
    f.check(!/^Ready to/.test(d.head) && hasLine(d, 'research'), 'What is left says not ready: research has not run', d.head);
    f.check(d.lines.length >= 1 && d.lines.every((l) => DOR_IDS.includes(l.id)) && new Set(d.lines.map((l) => l.id)).size === d.lines.length, 'only the open lines are drawn, each once, each one of the seven checks (a closed one is not listed)', d.lines.map((l) => l.id).join(','));
    await shot('dor-before-wide');
    f.step('Research: the run starts in the background and the page draws it live');
    f.check(await clickDom('[data-act="po-research"][data-data="run"]'), 'Research is a live button', '');
    // the ONE business question (which repository this ticket changes) is asked IN the page (an ask card), the person's pick answers it
    const q = await askCard(25000);
    f.ev(`ask card: ${q}`);
    if (q) {
      f.check(/repositor|product|which/i.test(q), 'the one business question is an in-page ask card (which repository), nothing is written by it', q.slice(0, 160));
      // a list to tick, then Select (pageAsk.ts: data-data=tick rows, the done button): the person ticks widget-api
      const picked = await view("(() => { const row = [...document.querySelectorAll('.askcard .mi[data-data=tick]')].find((x) => /widget-api/i.test(x.textContent) || /widget-api/i.test(x.dataset.value || '')); if (!row) return false; row.click(); const ok = document.querySelector('.askcard [data-act=ask][data-data=done]'); if (!ok) return false; ok.click(); return true; })()");
      await sleep(1500);
      f.check(picked, 'the person answers it: ticks widget-api, then Select', '');
    }
    let live;
    for (let n = 0; n < 40 && !live; n++) {
      const x = await view(dor);
      if (x.phases.length > 0 && (x.running || x.busy)) live = x;
      else await sleep(250);
    }
    if (live) {
      f.ev(JSON.stringify(live));
      await shot('research-live-wide');
    }
    f.step(live ? `the run was caught live: ${live.phases.join(' | ').slice(0, 160)}` : 'the run finished before it could be caught live (only its result is shot; a live run is shot by P01 for the seeded SHOP-47)');
    await sleep(2500);
    await shot('research-after-click-wide');
    try {
      await waitFor(async () => !hasLine(await view(dor), 'research'), 'the run to finish (the research line leaves the panel)', 150000, 1500);
    } catch (e) {
      const stuck = await view(dor);
      const msg = await view("document.querySelector('#focus')?.innerText.replace(/\\s+/g, ' ').slice(0, 1800)");
      console.log(`    [stuck] ${JSON.stringify(stuck).slice(0, 900)} :: ${msg}`);
      await shot('research-stuck-wide');
      throw e;
    }
    await sleep(1500);
    await shot('research-done-wide');
    f.check(await clickDom('[data-act="po-tab"][data-data="evidence"]'), 'the Evidence tab opens: the findings with their citations are there', '');
    await sleep(1500);
    d = await view(dor);
    f.ev(JSON.stringify(d));
    const dup = d.finds.find((x) => /SHOP-52/.test(x));
    f.check(!!dup && /Blocker/.test(dup), 'a ticket somebody has In Progress that reads the same is a possible duplicate and a BLOCKER, cited', dup ?? d.finds.join(' | '));
    f.check(hasLine(d, 'blockers') && !/^Ready to/.test(d.head), '"No open blocker" is still listed (open): not ready, and the panel says so', d.head);
    f.check(!hasLine(d, 'research'), 'the research line is closed by the run: it is no longer listed', d.lines.map((l) => l.id).join(','));
    await shot('dor-blocker-wide');
    await clickDom('[data-act="po-tab"][data-data="evidence"]');
    await sleep(800);
    f.step('Overrule: refused without a reason (no card, nothing written), then with one: the card names what is written, then one write; it adds Refine by Devs');
    const overrule = '[data-act="po-research"][data-data="overrule"]';
    await clickDom(overrule);
    const early = await askCard(2500);
    f.check(early === null, 'Overrule with no reason asks nothing and changes nothing (refused before the card)', String(early));
    if (early) await view("document.querySelector('.askcard [data-act=ask][data-data=cancel]')?.click(); true");
    d = await view(dor);
    f.check(hasLine(d, 'blockers') && world.writes.length === writes0, 'the blocker line is still open and nothing was written', String(world.writes.length - writes0));
    const field = await view("document.querySelector('[data-po-field^=\"ov-\"]')?.dataset.poField ?? null");
    f.check(!!field, 'the finding has its reason box', String(field));
    await typeInto(field, 'SHOP-52 covers the signed-in guest only; this ticket is for guests who never sign in.');
    const ov = await clickDom(overrule);
    const ask = await askCard(15000);
    f.ev(`overrule ask card: ${ask}`);
    f.check(!/duplicate:|contradiction:/.test(ask ?? ''), 'the question says what was found, not its id', (ask ?? '').slice(0, 200));
    f.check(!!ask && /Overrule the research finding/.test(ask) && /never sign in/.test(ask) && /SHOP-90/.test(ask) && /Refine by Devs/i.test(ask), 'an in-page ask card names exactly what is written: the finding, SHOP-90, the reason, the Refine by Devs tag', String(ask).slice(0, 260));
    f.check(world.writes.length === writes0, 'NOTHING is written while the card waits', String(world.writes.length - writes0));
    await shot('overrule-ask-wide');
    f.check(await answerAsk(/overrule|yes|allow/i), 'the person says yes on the card', '');
    await sleep(2500);
    d = await view(dor);
    f.ev(JSON.stringify(d));
    const tagged = world.writes.slice(writes0).filter((x) => x.method === 'PUT' && /SHOP-90/.test(x.path) && JSON.stringify(x.body).includes('refine-by-devs'));
    f.check(ov && tagged.length === 1, 'the overrule wrote Refine by Devs onto SHOP-90 FIRST, once (the developers see it)', JSON.stringify(world.writes.slice(writes0).map((x) => [x.method, x.path, x.body])));
    f.check(!hasLine(d, 'blockers'), 'the blocker line holds once overruled (it leaves the panel), with the reason kept', d.lines.map((l) => l.id).join(','));
    f.check(d.finds.some((x) => /Overruled by/.test(x) && /never sign in/.test(x)), 'the finding says who overruled it and why', d.finds.join(' | ').slice(0, 300));
    await shot('overrule-wide');
    f.check(world.calls.filter((c) => /WRITE ATTEMPT/.test(c)).length === 0, 'no unexpected write reached the world', world.calls.filter((c) => /WRITE ATTEMPT/.test(c)).join(','));
  });

  await report.feature('P10', 'PO autonomy page, an unfinished outside ticket, the change card, Mark backlog ready refusing then succeeding, Close as duplicate (2.3.0 S5)', async (f) => {
    await wideBox();
    await openCockpit(rig, { clean: false });
    await toHome();
    await waitFor(boardsRead, 'six watched-board cards, each read', 120000, 1000);
    const txt = String.raw`const t = (e) => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');`;

    f.step('the PO autonomy page: six switches, the amber default, what is never automated');
    f.check(await clickDom('[data-act="autonomous"]'), 'the Autonomous n of 6 chip is live', '');
    await waitFor(() => view("!!document.querySelector('.focus[data-view=po-autonomy]')"), 'the PO autonomy page', 20000, 400);
    const au = await view(`(() => { ${txt} return { switches: [...document.querySelectorAll('[data-switch]')].map((s) => ({ id: s.dataset.switch, on: s.querySelector('[role=switch]')?.getAttribute('aria-checked') })), count: t(document.querySelector('.card .dl .muted')), never: [...document.querySelectorAll('.mi-never')].map(t), stop: !!document.querySelector('[data-act="po-autonomy"][data-data="stop-all"]'), amber: /Off by default/.test(t(document.querySelector('[data-switch=createWhenConfirmed]'))) }; })()`);
    f.ev(JSON.stringify(au));
    f.check(au.switches.length === 6 && ['sync', 'researchFirst', 'exactMatches', 'linkDuplicates', 'settle', 'createWhenConfirmed'].every((id) => au.switches.some((s) => s.id === id)), 'six PO switches (Sync, Research first, Exact matches, Link duplicates, Settle, Create when confirmed)', JSON.stringify(au.switches));
    f.check(au.switches.filter((s) => s.on === 'true').map((s) => s.id).join() === 'sync,researchFirst' && /2 of 6 on/.test(au.count), 'the defaults: Sync and Research first on, the rest off ("2 of 6 on")', `${au.count} ${JSON.stringify(au.switches)}`);
    f.check(au.amber, '"Create when confirmed" is marked Off by default (amber)', '');
    f.check(au.never.length >= 4 && au.stop, 'the never-automated list and Stop all are on the page', au.never.join(' | '));
    await shot('po-autonomy-wide');
    f.step('a switch turns on and off (Exact matches), and the count follows');
    await clickDom('[data-switch=exactMatches] [role=switch]');
    await sleep(1500);
    const on = await view(`(() => { ${txt} return { on: document.querySelector('[data-switch=exactMatches] [role=switch]')?.getAttribute('aria-checked'), count: t(document.querySelector('.card .dl .muted')) }; })()`);
    f.check(on.on === 'true' && /3 of 6 on/.test(on.count), 'Exact matches on: "3 of 6 on"', JSON.stringify(on));
    await clickDom('[data-switch=exactMatches] [role=switch]');
    await sleep(1500);
    const off = await view(`(() => { ${txt} return t(document.querySelector('.card .dl .muted')); })()`);
    f.check(/2 of 6 on/.test(off), 'and off again: "2 of 6 on"', off);
    await clickDom('[data-act="po-autonomy"][data-data="back"]');
    await sleep(1000);

    f.step('an unfinished ticket made outside J.O.B.S is a Needs you item (Refine) leading with what is missing');
    // the tracker column is hidden in PO mode but still runs: its DOM rows are what raises the item (a hidden row appears once, never twice)
    const r = await trackerAll();
    const row = r.find((x) => /WEB-8/.test(x.text));
    f.check(!!row && /Refine/.test(row.text) && /missing|thin/.test(row.text), 'WEB-8 ("We need this quickly") is a Needs you row, pill Refine', row?.text ?? 'missing');
    const refineRows = r.filter((x) => /Refine$/.test(x.text) && /missing|thin/.test(x.text));
    f.check(refineRows.length === 2 && refineRows.some((x) => /MOB-14/.test(x.text)) && !r.some((x) => /SHOP-90/.test(x.text) && /Refine$/.test(x.text)), 'only the two unfinished tickets (WEB-8, MOB-14) are raised as unfinished: full tickets are left alone, the list is not flooded', refineRows.map((x) => x.text.slice(0, 40)).join(' | '));
    await openTicket('WEB', 'WEB-8');
    const inc = await view(`(() => { ${txt} const d = document.querySelector('.decision'); return d ? { text: t(d), buttons: [...d.querySelectorAll('.act')].map(t), options: [...d.querySelectorAll('input.dpick')].map((x) => x.dataset.label) } : null; })()`);
    f.ev(JSON.stringify(inc));
    f.check(!!inc && /Unfinished ticket/i.test(inc.text) && /What is missing/i.test(inc.text), 'the card says "Unfinished ticket" and leads with "What is missing"', inc?.text?.slice(0, 200) ?? 'none');
    // Sec 3: Open in chat / Open in Jira are the page header's, no longer repeated on the card (the card keeps the three resolutions)
    // The three resolutions are radio options and ONE Apply (the buttons list is just Apply)
    f.check(!!inc && ['Run research', 'Tag Refine by Devs', 'Leave it'].every((l) => inc.options.some((b) => b.startsWith(l))) && inc.buttons.join('|') === 'Apply', 'its options are radios: Run research, Tag Refine by Devs, Leave it, then ONE Apply', JSON.stringify({ options: inc?.options, buttons: inc?.buttons }));
    const pageBtns = await view("[...document.querySelectorAll('#focus button, #focus a')].filter((b) => !b.closest('.decision')).map((b) => b.textContent.trim())");
    f.check(pageBtns.some((t) => /^Open in chat/.test(t)) && pageBtns.some((t) => /^Open in Jira/.test(t)), 'Open in chat and Open in Jira are in the page header', JSON.stringify(pageBtns.slice(0, 12)));
    await shot('incomplete-wide');

    f.step('a change by someone: the agent\'s reading in five rows, then Approve / Disapprove');
    await openTicket('SHOP', 'SHOP-33');
    const ch = await view(`(() => { ${txt} const d = document.querySelector('.decision[data-kind=changed]'); return d ? { rows: [...d.querySelectorAll('.rows li')].map((l) => t(l)), buttons: [...d.querySelectorAll('.act')].map(t), options: [...d.querySelectorAll('input.dpick')].map((x) => ({ label: x.dataset.label, tone: (x.closest('label.dopt')?.className.match(/tone-([a-z]+)/) || [])[1] ?? '' })) } : null; })()`);
    f.ev(JSON.stringify(ch));
    f.check(!!ch && ['History', 'Changed', 'Size', 'ACCs', 'Intent'].every((k, i) => (ch.rows[i] ?? '').startsWith(k)), 'five rows in order: History, Changed, Size, ACCs, Intent', JSON.stringify(ch?.rows?.map((x) => x.slice(0, 30))));
    // Approve / Disapprove are radio tiles (green / red) and ONE Apply
    f.check(!!ch && ch.options.some((o) => o.label === 'Approve' && o.tone === 'green') && ch.options.some((o) => o.label === 'Disapprove' && o.tone === 'red') && ch.buttons.join('|') === 'Apply', 'Approve (green) and Disapprove (red) are radio options, then ONE Apply', JSON.stringify({ options: ch?.options, buttons: ch?.buttons }));
    await shot('changed-five-wide');

    f.step('Mark as Ready (2.5.5: it was Mark backlog ready): not offered while a check is open (the panel names it), offered once research is skipped (one click, no reason box), STAGED in Pending changes, then the writes after Apply');
    await openTicket('SHOP', 'SHOP-21');
    await waitFor(() => view("!!document.querySelector('aside.wb-side')"), 'the What is left panel', 30000, 500);
    const writes1 = world.writes.length;
    const mr = (x) => x.lines.some((l) => l.id === 'research');
    let st = await view(dor);
    f.ev(JSON.stringify(st));
    const offered = () => view("!![...document.querySelectorAll('aside.wb-side [data-act=po-watch]')].find((b) => /^Mark as Ready$/.test(b.textContent.trim()))");
    f.check(mr(st) && /check.* left before it is ready to develop/.test(st.head) && st.lines.some((l) => /Research done on the current text/i.test(l.text)), 'the panel NAMES the open line (research has not run): "N checks left before it is ready to develop"', `${st.head} :: ${st.lines.map((l) => l.text.slice(0, 60)).join(' | ')}`);
    f.check(!(await offered()), 'Mark as Ready is not offered while a check is open', '');
    f.check(world.writes.length === writes1, 'nothing was written by looking', JSON.stringify(world.writes.slice(writes1).map((x) => x.path)));
    await scrollFocus('top');
    await shot('mark-ready-refused-wide');
    // Skipping research is one click: there is no reason box any more (po-research skip needs no reason)
    f.check((await view("!document.querySelector('[data-po-field=\"skip-reason\"]')")), 'there is no skip-reason box (skipping research is one click)', '');
    f.check(await clickDom('[data-act="po-research"][data-data="skip"]'), 'Skip research in one click', '');
    await sleep(2500);
    const sk = await view(dor);
    f.ev(JSON.stringify(sk));
    f.check(!mr(sk), 'research is skipped: its line leaves the panel', sk.lines.map((l) => l.id).join(','));
    f.check(world.writes.length === writes1 || world.writes.slice(writes1).every((x) => /SHOP-21/.test(x.path)), 'a skip writes nothing but (at most) its own note on SHOP-21', JSON.stringify(world.writes.slice(writes1).map((x) => [x.method, x.path])));
    await waitFor(offered, 'Mark backlog ready offered in the panel (every check holds)', 30000, 700).catch(() => {});
    const w2 = world.writes.length;
    f.check(await offered(), 'Mark as Ready is now offered in the What is left panel', st.head);
    await clickDom('aside.wb-side [data-act=po-watch][data-data="stage-many:markBacklogReady"]');
    await sleep(2500);
    f.check(world.writes.length === w2, 'staged: NOTHING has reached Jira yet', String(world.writes.length - w2));
    const tray = await view("(document.querySelector('[data-pending]') || {}).textContent || ''");
    f.check(/Pending changes/.test(tray) && /SHOP-21/.test(tray) && /Apply/.test(tray), 'the Pending changes tray lists it with SHOP-21 and Apply (Apply is the yes)', tray.replace(/\s+/g, ' ').slice(0, 200));
    await clickDom('[data-act=po-pending][data-data=apply]');
    await waitFor(async () => world.writes.length > w2, 'the label write after Apply', 30000, 700).catch(() => {});
    await sleep(2500);
    const made = world.writes.slice(w2);
    f.ev(JSON.stringify(made.map((x) => [x.method, x.path, x.body])));
    console.log('[po-debug] mark-as-ready writes', JSON.stringify(made.map((x) => [x.method, x.path, JSON.stringify(x.body).slice(0, 400)])));
    // Mark as Ready moves the ticket to the watched board's Ready column (a status transition: the invented SHOP board has one, "Ready to Do", id 12) and takes
    // refine-by-devs off (the label PUT removes it); `backlog-ready` is written ONLY when no Ready column is known, so it is not added here
    const tr = made.filter((x) => x.method === 'POST' && /SHOP-21\/transitions$/.test(x.path));
    const lab = made.filter((x) => x.method === 'PUT' && /SHOP-21$/.test(x.path) && x.body?.update?.labels);
    f.check(tr.length === 1 && String(tr[0].body?.transition?.id) === '12' && lab.length === 1 && lab[0].body.update.labels.some((l) => l.remove === 'refine-by-devs') && !lab[0].body.update.labels.some((l) => l.add) && !made.some((x) => JSON.stringify(x.body).includes('"add":"backlog-ready"')), 'Mark as Ready moves SHOP-21 to the Ready column (ONE transition to Ready to Do), then ONE label write removes refine-by-devs; no backlog-ready label is added', JSON.stringify(made.map((x) => [x.method, x.path])));
    f.check(made.length === 3 && made.every((x) => /SHOP-21/.test(x.path)), 'three writes in all, all on SHOP-21 (the PO Research section, the move, the label), nothing else', JSON.stringify(made.map((x) => [x.method, x.path])));
    f.check(made.some((x) => /SHOP-21/.test(x.path) && /PO Research/.test(JSON.stringify(x.body))), 'and the PO Research section is written with it (the Skipped line and the reason)', JSON.stringify(made.map((x) => JSON.stringify(x.body).slice(0, 160))));
    await shot('mark-ready-passed-wide');

    f.step('Close as duplicate the Jira way: comment, the Duplicate resolution, the Duplicate link, after the person\'s yes');
    await openSho();
    const cm = await wbMenu('SHOP-57');
    f.ev(JSON.stringify(cm));
    // Close as done / Close as duplicate of... are on the watched board's card menu again (restored: the Board's own close, guard and consent).
    const hasClose = !!cm && cm.items.some((i) => /^Close as duplicate/.test(i));
    f.check(hasClose, 'Close as duplicate of... is on the watched board card menu', JSON.stringify(cm?.items));
    if (hasClose) {
      const w3 = world.writes.length;
      f.check(await clickDom('.wmenu [data-data="close-dup"]'), 'Close as duplicate of... is enabled for a ticket nobody works on', '');
      const dq = await askCard(20000);
      if (dq && /ticket|duplicate of/i.test(dq) && (await view("!!document.querySelector('.askcard [data-ask-input]')"))) {
        await view("(() => { const i = document.querySelector('.askcard [data-ask-input]'); i.value = 'SHOP-52'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
        // the question is an input card: its answer button is `done` (Save), which answerAsk (the confirm/choose helper) leaves out
        await view("document.querySelector('.askcard [data-act=ask][data-data=done]')?.click(); true");
        await sleep(1500);
      }
      const yes = await askCard(20000);
      f.check(!!yes && /SHOP-57/.test(yes) && /SHOP-52/.test(yes) && /Duplicate resolution/i.test(yes) && world.writes.length === w3, 'the person is asked on an in-page card, naming both tickets and the three steps, before anything is written', String(yes).slice(0, 300));
      await answerAsk(/allow|close|yes/i);
      await waitFor(async () => world.writes.length >= w3 + 2, 'the close writes', 30000, 700).catch(() => {});
      await sleep(2500);
      const closing = world.writes.slice(w3);
      f.ev(JSON.stringify(closing.map((x) => [x.method, x.path, x.body])));
      f.check(closing.some((x) => /transitions/.test(x.path) && /Duplicate/.test(JSON.stringify(x.body)) && /SHOP-52/.test(JSON.stringify(x.body).replaceAll(String.fromCharCode(92), ''))), 'the close carries the comment naming SHOP-52 and the Duplicate resolution', JSON.stringify(closing.map((x) => [x.path, x.body])));
      f.check(closing.some((x) => /issueLink/.test(x.path) && JSON.stringify(x.body).includes('Duplicate')), 'and the Duplicate link to the original', JSON.stringify(closing.map((x) => x.path)));
      await shot('close-duplicate-done-wide');
    } else {
      await esc();
    }
    f.check(world.calls.filter((c) => /WRITE ATTEMPT/.test(c)).length === 0, 'no unexpected write reached the world', world.calls.filter((c) => /WRITE ATTEMPT/.test(c)).join(','));
  });

  await report.feature('P11', 'Close from the watched board while a mass Jira action is queued: refused in words, nothing asked, nothing written (2.5.6 C-01, R1)', async (f) => {
    await wideBox();
    await openCockpit(rig, { clean: false });
    await toHome();
    await waitFor(boardsRead, 'six watched-board cards, each read', 120000, 1000);
    await openSho();
    const keys = ['SHOP-61', 'SHOP-44', 'SHOP-66'];
    const w0 = world.writes.length;
    f.step('stage Mark refined on three cards, then Apply: they go to Jira one at a time (the pacer), so the last one waits queued');
    for (const k of keys) {
      await wbMenu(k);
      await view("([...document.querySelectorAll('.wmenu .mi')].find((x) => /^Mark refined/.test(x.textContent.trim())) || document.body).click(); true");
      await sleep(1200);
    }
    const tray = await view("(document.querySelector('[data-pending]') || {}).textContent || ''");
    f.check(keys.every((k) => tray.includes(k)) && world.writes.length === w0, 'the three changes are staged in Pending changes and nothing is written yet', tray.replace(/\s+/g, ' ').slice(0, 200));
    await clickDom('[data-act=po-pending][data-data=apply]');
    await sleep(1500);
    f.step('the last card is still queued: Close as done on it is refused in words; no consent card, no close write');
    const last = keys.at(-1);
    const wq = world.writes.length;
    await wbMenu(last);
    await view("(document.querySelector('.wmenu [data-data=\"close-done\"]') || document.body).click(); true");
    await sleep(1500);
    const seen = await view(String.raw`({ cards: document.querySelectorAll('.askcard[data-ask]').length, text: [...document.querySelectorAll('.msg[role=status]')].map((x) => x.innerText.replace(/\s+/g, ' ')).join(' | ') })`);
    const stillQueued = world.writes.length - w0 < 3;
    f.ev(JSON.stringify({ seen: seen.text.slice(0, 300), stillQueued }));
    console.log('[po-debug] after queued close', JSON.stringify(await view("[...document.querySelectorAll('.msg, [role=status]')].map((x) => x.innerText)")), world.writes.length - w0);
    f.check(stillQueued, 'precondition: the mass action had not finished (fewer than three writes so far)', String(world.writes.length - w0));
    f.check(new RegExp(`${last} is queued in a mass Jira action`).test(seen.text), 'C-01: the page says, in words, that the ticket is queued in a mass Jira action and cannot be closed now', seen.text.slice(0, 200));
    f.check(seen.cards === 0 && !world.writes.slice(wq).some((x) => /transitions|issueLink/.test(x.path)), 'C-01: no consent card was asked and no close write was made', JSON.stringify({ cards: seen.cards, writes: world.writes.slice(wq).map((x) => [x.method, x.path]) }));
    f.step('the queue finishes: three label writes, then the same Close asks again (a ticket that is not queued closes as before)');
    await waitFor(async () => world.writes.length - w0 >= 3, 'the three queued writes', 120000, 1000);
    await sleep(3000);
    const done = world.writes.slice(w0).filter((x) => x.method === 'PUT' && keys.some((k) => x.path.endsWith(k)));
    f.check(done.length === 3 && !world.writes.slice(w0).some((x) => /transitions|issueLink/.test(x.path)), 'the queued writes were exactly three label updates, one per card, and no close among them', JSON.stringify(world.writes.slice(w0).map((x) => [x.method, x.path])));
    await wbMenu(last);
    await view("(document.querySelector('.wmenu [data-data=\"close-done\"]') || document.body).click(); true");
    const again = await askCard(20000);
    f.check(!!again && new RegExp(last).test(again), 'once the queue has finished, Close as done on that card asks on its consent card again', String(again).slice(0, 200));
    await view("document.querySelector('.askcard [data-act=ask][data-data=cancel]')?.click(); true");
    await sleep(1500);
    f.check(!world.writes.slice(w0).some((x) => /transitions|issueLink/.test(x.path)), 'Cancel wrote nothing', '');
    f.check(noWrites().length === 0, 'no unexpected write reached the world', noWrites().join(','));
  });

  // ---- Real-sized data, and the creation page by keyboard ---------------------------------------------------------------------------------------------
  const unreadable = () => cockpitSid(rig).then((sid) => unreadableText(rig, sid));

  await report.feature('P12', 'Real-sized data: long titles, one long word, many labels, in a wide and a 700 px window: everything can be read (2.3.0 close-out look)', async (f) => {
    for (const size of ['wide', 'narrow']) {
      if (size === 'wide') await wideBox();
      else {
        setWindowBox(rig, { x: 10, y: 10, w: 700, h: 1000 });
        await sleep(3000);
      }
      await openCockpit(rig, { clean: false });
      await toHome();
      await waitFor(boardsRead, 'six watched-board cards, each read', 120000, 1000);
      const look = async (name) => {
        const bad = await unreadable();
        f.check(bad.length === 0, `${size}, ${name}: no text is cut without a sign, and nothing leaves the page`, bad.join(' | '));
        await shot(`long-${name}-${size}`);
      };
      await look('home');
      await openBoardCard('DATA');
      await waitFor(() => view("!!document.querySelector('.focus[data-view=watch-board] .bcard[data-card=\"DATA-104\"]')"), 'the DATA board cards', 40000, 500);
      await sleep(1500);
      f.check(/consolidated quarterly/.test(await view("document.querySelector('.bcard[data-card=\"DATA-104\"]').textContent")), `${size}: the long title is on its card`, '');
      await look('board');
      const boardAt = await view("document.querySelector('#focus').scrollTop");
      await openCardTicket('DATA-104');
      const top = await view("(() => { const p = document.querySelector('#focus'), h = p.querySelector('.ft, h2').getBoundingClientRect(); return { at: p.scrollTop, seen: h.top >= p.getBoundingClientRect().top - 1 }; })()");
      f.check(top.at === 0 && top.seen, `${size}: a ticket opens at its top, its title in sight`, JSON.stringify({ ...top, boardAt }));
      const row = await view("(() => { const r = document.querySelector('.cleft .hrow'), d = r.querySelector('.dot').getBoundingClientRect(), n = r.querySelector('.pl').getBoundingClientRect(); return { dot: d.top + d.height / 2, top: n.top, bottom: n.bottom, left: d.right <= n.left }; })()");
      f.check(row.left && row.dot > row.top && row.dot < row.bottom, `${size}: the dot of a line in the panel is beside its words`, JSON.stringify(row));
      await look('ticket');
      await openTicket('DATA', 'DATA-110');
      await look('one-long-word');
    }
    f.check(noWrites().length === 0, 'nothing was written by looking', noWrites().join(','));
  });

  await report.feature('P13', 'The creation page: the What is left panel stays in sight and works by keyboard, a pressed button turns at once (2.5.4)', async (f) => {
    await wideBox();
    await openCockpit(rig, { clean: false });
    await toHome();
    await waitFor(boardsRead, 'six watched-board cards, each read', 120000, 1000);
    const w0 = world.writes.length;
    await openPasteBox('the paste box');
    await typeInto('batch-source', WHAT);
    await press(/^Draft$/, '#focus button');
    await waitFor(() => view("[...document.querySelectorAll('#focus button')].some((b) => /^Draft it$/.test(b.textContent.trim()))"), 'the card that says what Draft will make', 40000, 700);
    await press(/^Draft it$/);
    await waitFor(() => view("!!document.querySelector('.focus[data-view=create] aside.wb-side')"), 'the Create view with its panel', 20000, 500);
    await sleep(1500);

    f.check(/All boards/.test(await view("(document.querySelector('.focus[data-view=create] .pcrumb, .focus[data-view=create] .crumb') || {}).textContent || ''")), 'the way back is called by the name of the page it goes to', '');

    f.step('scrolled to the end, the panel is still whole and in sight');
    await scrollFocus('end');
    const side = await view("(() => { const s = document.querySelector('aside.wb-side').getBoundingClientRect(), p = document.querySelector('#focus').getBoundingClientRect(); return { top: Math.round(s.top - p.top), bottom: Math.round(p.bottom - s.bottom), scrolled: document.querySelector('#focus').scrollTop }; })()");
    f.check(side.scrolled > 100 && side.top >= 0 && side.bottom >= 0, 'the page moved and the panel did not leave', JSON.stringify(side));
    await shot('create-panel-stays-wide');

    f.step('Enter on a line of the panel goes to its section');
    const target = await view("(() => { const b = [...document.querySelectorAll('aside.wb-side [data-act=po-goto]')].find((x) => x.dataset.poGoto === 'what'); if (!b) return null; b.focus(); return b.dataset.poGoto; })()");
    f.check(target === 'what', 'the panel has the line for What (it is there to review)', String(target));
    const sidK = await cockpitSid(rig);
    await rig.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, rig.wb);
    await rig.key('keyUp', 'Enter', 'Enter', 0, 13);
    await sleep(900);
    const at = await rig.eval(sidK, "(() => { const a = document.activeElement, g = a && a.closest('[data-po-gap]'); const r = a.getBoundingClientRect(), p = document.querySelector('#focus').getBoundingClientRect(); return { gap: g ? g.dataset.poGap : null, seen: r.top >= p.top - 1 && r.bottom <= p.bottom + 1 }; })()");
    f.check(at.gap === 'what' && at.seen, 'the cursor is in the What section and it is in sight', JSON.stringify(at));

    f.step('a pressed Suggest turns at once, before anything answers');
    const turn = await view("new Promise((done) => { const b = document.querySelector('[data-act=po-draft][data-data=propose][data-id=why]'); if (!b) return done(null); const t0 = performance.now(); b.click(); const look = () => { const x = document.querySelector('[data-act=po-draft][data-data=propose][data-id=why]'); const on = x && x.getAttribute('aria-busy') === 'true'; const ms = Math.round(performance.now() - t0); if (on || ms > 2000) return done({ on: !!on, off: !!(x && x.disabled), ms }); setTimeout(look, 10); }; look(); })");
    f.check(!!turn && turn.on && turn.off && turn.ms < 200, 'the button says it is working and cannot be pressed twice, within 200 ms', JSON.stringify(turn));
    await sleep(3000);
    f.check(!(await view("!!document.querySelector('[data-busy-local]')")), 'and it comes back when the answer is there', '');
    f.check((await unreadable()).length === 0, 'nothing on the page is cut or outside it', (await unreadable()).join(' | '));
    f.check(world.writes.length === w0, 'none of this reached Jira', String(world.writes.length - w0));
  });

  await report.feature('P14', 'Every page this run took a picture of can be read: no text or button cut, nothing outside the window (2.6.0)', async (f) => {
    f.check(hidden.length === 0, 'nothing is cut in any of them', hidden.slice(0, 20).join(' | '));
  });
}
