// Commands as the M-suite presses them. Home (its cards, strip and Find box) was removed in the cockpit is the one surface and every contributed command runs
// from the palette by its manifest title. `catalogue()` reads the real CATALOGUE (src/contract/catalogue.ts, bundled on the fly with esbuild) and keeps the commands
// a person can run (contributed in package.json); `showHome` is the cockpit; `pressCard` runs the command and watches what it did.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { extRoot } from './rig.mjs';
import { sleep, waitFor } from './rig.mjs';
import { openCockpit, cockpitSid } from './cockpit-ui.mjs';

/** Every command id of the CATALOGUE that package.json contributes (a person can run it from the palette), with its capability. */
export function catalogue() {
  const out = path.join(os.tmpdir(), `jobs-e2e-catalogue-${process.pid}.cjs`);
  const esbuild = createRequire(path.join(extRoot, 'package.json'))('esbuild');
  esbuild.buildSync({ entryPoints: [path.join(extRoot, 'src', 'contract', 'catalogue.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: out, external: ['vscode'], logLevel: 'error' });
  const { CATALOGUE } = createRequire(import.meta.url)(out);
  fs.rmSync(out, { force: true });
  const contributed = new Set(JSON.parse(fs.readFileSync(path.join(extRoot, 'package.json'), 'utf8')).contributes.commands.map((c) => c.command));
  return CATALOGUE.filter((e) => e.kind === 'command' && contributed.has(e.id)).map((e) => ({ id: e.id, group: e.capability }));
}

export const HOME_PRED = "document.querySelector('.list .row, .focus')";

/** The cockpit is where Home was: makes it the visible editor and returns its frame session. */
export async function showHome(ctx) {
  const { rig } = ctx;
  const quick = await cockpitSid(rig, 2500).catch(() => undefined);
  if (quick) return quick;
  await rig.bridge('workbench.action.closeAllEditors').catch(() => {});
  return openCockpit(rig, { clean: false });
}

/** The commands a person can run, as the cards were: id, title (from the manifest) and whether the palette has it. */
export async function homeCards(ctx) {
  const pkg = JSON.parse(fs.readFileSync(path.join(extRoot, 'package.json'), 'utf8'));
  const registered = new Set((await ctx.rig.bridge('__commands', [], {})).value ?? []);
  return pkg.contributes.commands.map((c) => ({ id: c.command, title: c.title, group: 'command', state: registered.has(c.command) ? 'registered' : 'missing', disabled: !registered.has(c.command), why: registered.has(c.command) ? '' : 'not registered', button: c.title }));
}

/**
 * Presses a card's button and watches for the effect for `settleMs`: a dialog (the approver answers it, or declines), a quick pick or
 * input box (recorded, then dismissed with Escape unless `onQuick` handles it), a new editor tab, a toast. Returns what happened.
 */
/**
 * Presses a card until its effect is seen: Home can re-draw a card under a real mouse click (a state change just before), and that
 * click does nothing. `until()` says whether the effect happened; if not after the first press, the card is pressed once more. A
 * card that really does nothing fails the second time too, so the caller's own checks still decide.
 */
export async function pressCardUntil(ctx, id, until, opts = {}) {
  let r = await pressCard(ctx, id, opts);
  if (!(await until())) {
    ctx.report.note(`${id}: no effect after the first press, pressing once more`);
    r = await pressCard(ctx, id, opts);
  }
  return r;
}

/** The questions the cockpit page holds and a person can see (`.askcard`), each by its words. */
export async function pageCards(rig) {
  const sid = await cockpitSid(rig, 400).catch(() => undefined);
  if (!sid || !(await rig.frameBox(sid).catch(() => null))) return [];
  return rig.eval(sid, String.raw`[...document.querySelectorAll('.askcard[data-ask] .dq')].map((e) => e.textContent.replace(/\s+/g, ' ').trim())`).catch(() => []);
}

/**
 * Leaves nothing of a command behind: every question of the page is answered with its own Cancel (a note with OK), and every editor that is not the
 * cockpit is closed without saving. A panel can open seconds after its command; left there, an unsaved one keeps every later "close all" from closing
 * anything, and the questions pile up under the next features (seen on GitHub, 2.5.9).
 */
export async function tidy(rig) {
  for (let i = 0; i < 12 && (await pageCards(rig)).length; i++) {
    const sid = await cockpitSid(rig, 400).catch(() => undefined);
    if (!sid) break;
    await rig.eval(sid, `(() => { const c = document.querySelector('.askcard[data-ask]'); const b = c && (c.querySelector('[data-act=ask][data-data=cancel]') || c.querySelector('[data-act=ask][data-data=yes]')); if (b) b.click(); return !!b; })()`).catch(() => false);
    await sleep(250);
  }
  for (let i = 0; i < 8; i++) {
    const other = (await rig.tabs()).filter((t) => t.label !== 'J.O.B.S');
    if (!other.length) break;
    if (!other.some((t) => t.active)) await rig.bridge('workbench.action.nextEditor').catch(() => {});
    if ((await rig.tabs()).find((t) => t.active)?.label !== 'J.O.B.S') await rig.bridge('workbench.action.revertAndCloseActiveEditor').catch(() => {});
    await sleep(200);
  }
}

export async function pressCard(ctx, id, { settleMs = 4500, onQuick, keepOpen = false } = {}) {
  const { rig } = ctx;
  const t0 = Date.now();
  const tabsBefore = (await rig.tabs()).map((t) => t.label);
  const dialogsBefore = rig.dialogLog?.length ?? 0;
  const cardsBefore = await pageCards(rig);
  // from the palette, as a person would; a command the palette hides (menus.commandPalette "when": false: a button's or a chat's own command) runs through the bridge, which executes it by id
  await rig.runId(id).catch((e) => {
    if (!/no command titled|no contributed command/.test(String(e?.message))) throw e;
    void rig.bridge(id, [], {}, 120000).catch(() => undefined);
  });
  const quicks = [];
  const end = Date.now() + settleMs;
  while (Date.now() < end) {
    const q = await rig.quickInputState().catch(() => null);
    if (q && (q.rows.length || q.placeholder || q.title)) {
      const sig = `${q.title}|${q.placeholder}|${q.rows.map((r) => r.label).join(',')}`;
      if (!quicks.some((x) => x.sig === sig)) {
        quicks.push({ sig, title: q.title, placeholder: q.placeholder, rows: q.rows.map((r) => r.label).slice(0, 8) });
        if (onQuick) await onQuick(q, rig);
        else {
          await rig.escape();
          await sleep(300);
        }
      }
    }
    await sleep(250);
  }
  const cards = (await pageCards(rig)).filter((c) => !cardsBefore.includes(c));
  const tabsAfter = await rig.tabs();
  const activeAfter = tabsAfter.find((t) => t.active)?.label ?? '';
  const newTabs = tabsAfter.map((t) => t.label).filter((l) => !tabsBefore.includes(l));
  const toasts = (await rig.seen('toasts', t0)).map((x) => x.msg);
  const dialogs = (rig.dialogLog ?? []).slice(dialogsBefore).map((d) => d.message);
  const dialogSeen = (await rig.seen('dialogs', t0)).map((d) => d.msg);
  const errors = toasts.filter((m) => /command .* not found|Activating extension .* failed|is not a function|undefined/i.test(m));
  const effect = [...(cards.length ? [`asked in the cockpit "${cards[0].slice(0, 80)}"`] : []), ...(newTabs.length ? [`opened ${newTabs.join(' / ')}`] : activeAfter && activeAfter !== 'J.O.B.S' && !tabsBefore.includes(activeAfter) ? [`showing ${activeAfter}`] : []), ...(dialogSeen.length ? [`dialog "${dialogSeen[0].slice(0, 80)}"`] : []), ...(quicks.length ? [`prompt "${(quicks[0].title || quicks[0].placeholder || quicks[0].rows.join(',')).slice(0, 80)}"`] : []), ...(toasts.length ? [`toast "${toasts[0].slice(0, 90)}"`] : [])];
  if (!keepOpen) {
    // Leave the cockpit on top again for the next command. A panel opens in a second editor group beside it, so those groups are closed first.
    await rig.bridge('workbench.action.focusFirstEditorGroup').catch(() => {});
    await rig.bridge('workbench.action.closeEditorsInOtherGroups').catch(() => {});
    for (let i = 0; i < 3; i++) {
      const tabs = await rig.tabs();
      const active = tabs.find((t) => t.active);
      if (!active || active.label === 'J.O.B.S' || tabsBefore.includes(active.label)) break;
      await rig.bridge('workbench.action.revertAndCloseActiveEditor').catch(() => {});
      await sleep(250);
    }
  }
  return { id, newTabs, toasts, dialogs: dialogSeen, quicks, errors, effect: effect.join('; '), ms: Date.now() - t0 };
}
