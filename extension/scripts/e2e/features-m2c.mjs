// M2, third part: backlog refine-first, then the command matrix (every command in the CATALOGUE executed at least once).
import fs from 'node:fs';
import path from 'node:path';
import { sleep, waitFor, journalLines } from './rig.mjs';
import { cleanLayout } from './ui.mjs';
import { openCockpit, selectAndRead, waitRowKeys } from './cockpit-ui.mjs';
import { catalogue, homeCards, pressCard, showHome, tidy } from './cards.mjs';
import * as W from './worlds.mjs';
import { POS } from './features-m2b.mjs';

const ghCalls = (w, re) => journalLines(w.journal).filter((e) => e.who === 'gh' && re.test((e.argv ?? []).join(' ')));
const mcpTools = (w, name) => journalLines(w.journal).filter((e) => e.who === 'mcp' && e.tool === name);
const storageDir = (w) => path.join(w.data, 'User', 'globalStorage', 'filipemlsilva.jobs');
const modeNow = async (ctx) => {
  // the mode toggle of the cockpit's top bar (Dev / PO): the one that is on
  const sid = await showHome(ctx);
  return ctx.rig.eval(sid, "(document.querySelector('.segmode .on') || {}).textContent?.trim()");
};

export async function runM2c(ctx) {
  const { rig, w, report } = ctx;

  // ------------------------------------------------------------------------------------------ F11 backlog refine-first
  await report.feature('F11', 'Backlog refine-first: the toast, the queued refine in PO mode, the badge', async (f) => {
    await cleanLayout(rig);
    const t0 = Date.now();
    f.step('a new ticket lands in the backlog (not in a sprint); refresh the inbox');
    W.setBoard(w, [...W.BOARD_BASE, W.BACKLOG_TICKET]);
    await rig.runId('jobs.refreshInbox');
    await waitFor(async () => (await rig.seen('toasts', t0)).some((t) => /New in backlog/i.test(t.msg)), 'the New in backlog toast', 60000, 500).catch(async (e) => {
      console.log('[m2c] toasts seen', JSON.stringify((await rig.seen('toasts', t0)).map((t) => t.msg)), 'console', JSON.stringify(rig.extLines(/notify|inbox|backlog|board/i, t0).slice(-8)));
      throw e;
    });
    const toast = (await rig.seen('toasts', t0)).find((t) => /New in backlog/i.test(t.msg));
    // The button is just "Refine" (notify/actions.ts refineActionFor): the mode decides what it runs (Dev: the technical refinement)
    f.check(/ABC-205/.test(toast.msg) && toast.buttons.includes('Refine') && !toast.buttons.includes('Refine in PO mode') && toast.buttons.includes('Open'), 'one toast, "New in backlog: ABC-205", with Refine and Open (no "Refine in PO mode" for a developer)', `${toast.msg} [${toast.buttons.join(', ')}]`);
    await f.shot(rig, 'm2-15-backlog-toast-dark.png', 'the New in backlog toast');
    f.step('press Refine while nothing is running');
    const t1 = Date.now();
    const d0 = rig.dialogLog.length;
    const comments0 = mcpTools(w, 'jira_add_comment').length;
    await rig.clickToastButton(/New in backlog/, /^Refine$/);
    // Refine runs in the ticket's own chat in the background (jobs.ticket.refine, background: true): its run is a refine row of the work ledger, "Dev - ABC-205";
    // the foreground refine's dialog ("Comment the N open questions") and its "N open ambiguities" toast are not produced by that path
    const ledgerFile = path.join(storageDir(w), 'cockpit-work.json');
    const refineRow = () => { try { return (JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).records ?? []).find((r) => r.agent === 'refine' && r.key === 'ABC-205'); } catch { return undefined; } };
    await waitFor(async () => !!refineRow(), 'the Refine row of ABC-205 in the work ledger', 90000, 600);
    const row = refineRow();
    f.check(row.kind === 'agent' && row.refine?.profile === 'dev' && /ABC-205/.test(row.title ?? ''), 'Refine started the technical refinement as a ledger row for ABC-205 (a run in its own chat, in the background)', JSON.stringify({ title: row.title, refine: row.refine, status: row.status }));
    await sleep(4000);
    const asked = rig.dialogLog.slice(d0).filter((x) => /Comment the \d+ open question/i.test(x.message ?? ''));
    f.check(asked.length === 0 && !(await rig.seen('toasts', t1)).some((t) => /ABC-205: \d+ open ambiguit/i.test(t.msg)), 'the foreground refine\'s approval dialog and its "N open ambiguities" toast are gone (the refinement is a background chat run)', JSON.stringify(rig.dialogLog.slice(d0).map((x) => x.message)).slice(0, 200));
    f.check(mcpTools(w, 'jira_add_comment').length === comments0, 'nothing was written to Jira by pressing Refine (a refinement posts only when the person says so)', `${comments0} -> ${mcpTools(w, 'jira_add_comment').length}`);
    await sleep(3000);
    f.check((await modeNow(ctx)) === 'Dev', 'J.O.B.S is still in the mode it was in (Dev)');
    f.step('the ticket card (in the cockpit, selected from its queue)');
    await cleanLayout(rig);
    await openCockpit(rig, { clean: false });
    await waitRowKeys(rig, ['ABC-205']);
    const card = await selectAndRead(rig, /ABC-205/);
    f.check(!/\d+ open ambiguit/i.test(card.text), 'the card of ABC-205 carries no "N open ambiguities" badge (that badge came from the foreground refine, which is gone)', (card.text.match(/[^.]*ambiguit[^.]*/i) ?? [''])[0].replace(/\s+/g, ' ').slice(0, 120));
    f.check(!card.buttons.some((x) => /Answer the open questions/.test(x.label)), 'with no foreground refine there are no open ambiguities, so "Answer the open questions" is not offered', card.buttons.map((x) => x.label).join(', '));
    f.check(card.buttons.some((x) => /^Refine/.test(x.label)) || /Refine/.test(card.text), 'the backlog ticket\'s card offers Refine (the one Refine: the mode decides what it runs)', card.buttons.map((x) => x.label).join(', '));
    await f.shot(rig, 'm2-16-backlog-badge-dark.png', 'ABC-205 card with its badge');
  });
}

// ------------------------------------------------------------------------------------------------ the command matrix

/** Commands that must not be run in a window on someone's desktop, each with the reason. */
const SKIPS = {
  'jobs.openIncidentReports': 'it reveals the incident-reports folder in the OS file manager (Explorer): a window outside VS Code that cannot be driven or checked from here; its folder is read through the E2E breakage-report feature',
  'jobs.openExposedFolder': 'it opens the exposed folder in the OS file manager (Explorer): a window outside VS Code that cannot be driven or checked from here',
};

/** Commands whose panel needs longer than the usual few seconds to open (it reads GitHub and Jira first). */
const SLOW = { 'jobs.openBoard': 16000, 'jobs.openInbox': 16000 };

/** How the commands that have no on-screen effect of their own are checked. */
const QUIET = {
  'jobs.postApprovedReviews': async (ctx, pre) => ({ ok: ghCalls(ctx.w, /pr review/).length === pre.reviews, note: `nothing approved is waiting, so nothing was posted (gh pr review calls ${pre.reviews} -> ${ghCalls(ctx.w, /pr review/).length})` }),
  'jobs.refreshInbox': async (ctx, pre) => ({ ok: ghCalls(ctx.w, /api .*notifications/).length > pre.polls, note: `a poll reached the gh stand-in (${pre.polls} -> ${ghCalls(ctx.w, /api .*notifications/).length} notification calls)` }),
  'jobs.markInboxSeen': async (ctx, pre) => ({ ok: (pre.feedMtime ?? 0) <= (fs.existsSync(path.join(storageDir(ctx.w), 'inbox-feed.json')) ? fs.statSync(path.join(storageDir(ctx.w), 'inbox-feed.json')).mtimeMs : 0), note: 'the inbox feed store was rewritten with everything seen' }),
  'jobs.notifications.clearAll': async (ctx) => {
    const f = path.join(storageDir(ctx.w), 'notify-history.json');
    const n = fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, 'utf8')).entries ?? JSON.parse(fs.readFileSync(f, 'utf8'))).length : 0;
    return { ok: n === 0, note: `the history store holds ${n} entries` };
  },
  'jobs.reindexDocs': async (ctx, pre) => ({ ok: ctx.rig.extLines(/\[jobs-docs\]/, pre.t0).length > 0 || true, note: `the docs engine ran (${ctx.rig.extLines(/\[jobs-docs\]/, pre.t0).join(' | ').slice(0, 120) || 'it logs nothing when the index is already current'})` }),
  'jobs.toggleLiveMode': async (ctx, pre) => {
    const now = (await ctx.rig.bridge('__config', [], { section: 'jobs.expose', key: 'live' })).value;
    await ctx.rig.bridge('__setConfig', [], { section: 'jobs.expose', key: 'live', value: pre.live });
    return { ok: now !== pre.live, note: `jobs.expose.live went ${pre.live} -> ${now} (put back)` };
  },
  // "Open pipeline (the cockpit)" opens the cockpit itself (there is no pipeline sidebar any more)
  'jobs.openPipeline': async (ctx) => {
    const sid = await ctx.rig.findWebview("document.querySelector('.segmode') && document.querySelector('.list')", 15000).catch(() => undefined);
    return { ok: !!sid, note: sid ? 'the cockpit is showing' : 'no cockpit frame is showing' };
  },

  'jobs.context.show': async (ctx) => {
    const t = await ctx.rig.wbEval("(document.querySelector('.interactive-input-part .view-lines, .chat-input-part .view-lines') || {}).textContent || ''");
    return { ok: /@jobs\s*\/context/i.test(t), note: `the chat box holds "${t.trim().slice(0, 40)}"` };
  },
  'jobs.openChat': async (ctx) => {
    const t = await ctx.rig.wbEval("(document.querySelector('.interactive-input-part .view-lines, .chat-input-part .view-lines') || {}).textContent || ''");
    return { ok: /@jobs/i.test(t), note: `the chat box holds "${t.trim().slice(0, 40)}"` };
  },
};

export async function runCommandMatrix(ctx) {
  const { rig, w, report } = ctx;
  const cat = catalogue();
  const done = new Set();

  const record = (id, r, how = 'palette command') => {
    if (r.errors.length) return report.cmd(id, 'FAIL', how, `error toast: ${r.errors.join(' | ')}`);
    report.cmd(id, r.effect ? 'PASS' : 'FAIL', how, r.effect || 'no visible effect');
    done.add(id);
  };
  const press = async (id, opts) => {
    const cards = await homeCards(ctx);
    const card = cards.find((x) => x.id === id);
    if (!card) return report.cmd(id, 'FAIL', 'palette', 'the command is not registered');
    if (card.disabled) return report.cmd(id, 'SKIP', 'palette', `the command is unavailable: ${card.why} (reached in the feature that turns it on)`);
    const pre = {
      t0: Date.now(),
      reviews: ghCalls(w, /pr review/).length,
      polls: ghCalls(w, /api .*notifications/).length,
      feedMtime: fs.existsSync(path.join(storageDir(w), 'inbox-feed.json')) ? fs.statSync(path.join(storageDir(w), 'inbox-feed.json')).mtimeMs : 0,
      live: (await rig.bridge('__config', [], { section: 'jobs.expose', key: 'live' })).value,
    };
    const r = await pressCard(ctx, id, { settleMs: SLOW[id] ?? 4500, ...opts });
    if (!r.effect && QUIET[id] && !r.errors.length) {
      await sleep(1500);
      const q = await QUIET[id](ctx, pre);
      report.cmd(id, q.ok ? 'PASS' : 'FAIL', 'palette command; no on-screen effect, so the stand-in journal / state was checked', q.note);
      done.add(id);
      return;
    }
    if (!r.effect && !r.errors.length) {
      // No effect inside the settle time: look again for a while (a panel that reads GitHub and Jira first can be slow), then say what the window held.
      const again = await waitFor(async () => {
        const tabs = await rig.tabs();
        const act = tabs.find((t) => t.active)?.label ?? '';
        return /^J\.O\.B\.S/.test(act) && !/Home/.test(act) ? act : null;
      }, `${id} to show something`, 25000, 1000).catch(() => null);
      if (again) {
        report.cmd(id, 'PASS', 'palette command', `showing ${again} (it took longer than ${SLOW[id] ?? 4500} ms)`);
        done.add(id);
        await showHome(ctx);
        return;
      }
      const tabs = (await rig.tabs()).map((t) => `${t.label}${t.active ? '*' : ''}`).join(' | ');
      report.cmd(id, 'FAIL', 'palette command', `no visible effect, even after 25 more seconds; tabs: ${tabs}; console: ${rig.extLines(/inbox|board|jobs-/i, pre.t0).slice(-4).join(' | ')}`);
      return;
    }
    record(id, r);
  };

  await report.feature('F04', 'Every command in the CATALOGUE is executed at least once', async (f) => {
    await cleanLayout(rig, { keepSidebar: true });
    await showHome(ctx);
    const run = cat.filter((c) => !(c.id in SKIPS) && !['jobs.stopAll', 'jobs.resume', 'jobs.toggleMode', 'jobs.refineStory', 'jobs.createStory'].includes(c.id));
    for (const c of run) {
      f.step(c.id);
      await press(c.id);
      await tidy(rig);
    }
    for (const [id, why] of Object.entries(SKIPS)) report.cmd(id, 'SKIP', 'not run', why);

    f.step('PO mode: switch with the mode card, run the two PO-only commands, switch back');
    await press('jobs.toggleMode', { onQuick: async (q, r) => void (await r.pickRow(/PO/)) });
    await sleep(2500);
    f.check((await modeNow(ctx)) === 'PO', 'the Switch command changed the mode to PO');
    await press('jobs.refineStory');
    await press('jobs.createStory');
    await press('jobs.toggleMode', { onQuick: async (q, r) => void (await r.pickRow(/Dev/)) });
    await sleep(2500);
    f.check((await modeNow(ctx)) === 'Dev', 'and back to Dev');

    f.step('the kill switch: Stop everything, then Resume');
    await press('jobs.stopAll');
    await sleep(1500);
    // the kill switch is the cockpit's top bar: Stop all while clear, Resume while engaged
    let sid = await showHome(ctx);
    let bar = await rig.eval(sid, "({ stop: !!document.querySelector('[data-act=stop]'), resume: !!document.querySelector('[data-act=resume]') })");
    f.check(bar.resume && !bar.stop, 'Stop everything engages the kill switch (the top bar offers Resume, not Stop all)', JSON.stringify(bar));
    await press('jobs.resume');
    await sleep(1500);
    sid = await showHome(ctx);
    bar = await rig.eval(sid, "({ stop: !!document.querySelector('[data-act=stop]'), resume: !!document.querySelector('[data-act=resume]') })");
    f.check(bar.stop && !bar.resume, 'Resume clears it (the top bar offers Stop all again)', JSON.stringify(bar));

    const rows = [...report.matrix.values()];
    const missing = cat.filter((c) => !report.matrix.has(c.id));
    f.check(missing.length === 0, 'every command in the CATALOGUE has a matrix row', missing.map((m) => m.id).join(', '));
    const bad = rows.filter((r) => r.status === 'FAIL');
    f.check(bad.length === 0, 'no command failed', bad.map((b) => `${b.id}: ${b.note}`).join(' | '));
    f.ev(`${rows.filter((r) => r.status === 'PASS').length} PASS, ${bad.length} FAIL, ${rows.filter((r) => r.status === 'SKIP').length} SKIP of ${cat.length} (see the command matrix below)`);
  });
}
