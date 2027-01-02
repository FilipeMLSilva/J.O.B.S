// Helpers for driving the 2.0.0 cockpit (the Cockpit webview: queue on the left, focus pane on the right) in the real window.
import { spawnSync } from 'node:child_process';
import { sleep, waitFor, WIN } from './rig.mjs';
import { cleanLayout } from './ui.mjs';

const SHELL = "document.querySelector('.shell')";

/** The visible cockpit frame; opens it through the palette when it is not there. */
export async function openCockpit(rig, { clean = true } = {}) {
  const quick = await rig.findWebview(SHELL, 2500).catch(() => undefined);
  if (quick) return quick;
  if (clean) await cleanLayout(rig, { keepSidebar: true });
  await rig.runPalette('J.O.B.S: Open the cockpit');
  const sid = await rig.findWebview(SHELL, 40000);
  await waitFor(() => rig.eval(sid, "document.querySelectorAll('.list .row').length > 0"), 'queue rows', 40000, 500).catch(() => undefined);
  return sid;
}

/** The visible cockpit frame right now (a chat opened beside re-creates the frame: never keep an old session id). */
export const cockpitSid = (rig, ms = 15000) => rig.findWebview(SHELL, ms);

export const rowsOf = (rig, sid) =>
  rig.eval(
    sid,
    String.raw`[...document.querySelectorAll('.list .row')].map((r) => ({ id: r.dataset.id, group: (r.className.match(/\b(needs-you|running|watching|backlog)\b/) || [])[1], tone: (r.className.match(/tone-(\w+)/) || [])[1], key: (r.querySelector('.k') || {}).textContent, pill: ((r.querySelector('.pill') || {}).textContent || '').trim(), title: (r.querySelector('.t') || {}).textContent, meta: (r.querySelector('.m') || {}).textContent, sel: r.classList.contains('sel') }))`,
  );

export const focusText = (rig, sid) => rig.eval(sid, String.raw`((document.querySelector('#focus') || {}).innerText || '').replace(/\s+/g, ' ').trim()`);

/** A real mouse click on the queue row whose key or title matches `re`. */
export async function clickRow(rig, sid, re) {
  await rig.clickText(sid, '.list .row', re);
}

/** Moves the real mouse over the first element of `selector` whose text matches `re` (no click). */
export async function hoverText(rig, sid, selector, re) {
  const box = await rig.eval(
    sid,
    `(() => { const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => ${re}.test(x.textContent)); if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
  );
  if (!box) throw new Error(`no ${selector} matching ${re}`);
  const off = await rig.frameBox(sid);
  // Two moves, the first beside the target: a pointer that was never inside the frame needs to ENTER it for mouseover to fire.
  for (const [dx, dy] of [[-120, 40], [-40, 12], [0, 0]]) {
    await rig.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x + off.x + dx, y: box.y + off.y + dy, button: 'none', buttons: 0 }, rig.wb);
    await sleep(120);
  }
}

/** The window's own size and place, by pid, without activating it (Windows only). */
export function setWindowBox(rig, { x = 20, y = 20, w, h }) {
  if (!WIN) return { ok: false, note: 'windows only' };
  // x, y are offsets inside the chosen screen's working area (the secondary monitor unless the run asked for the primary): never the primary by accident.
  const which = rig.opts?.screen ?? 'secondary';
  const ps = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System; using System.Runtime.InteropServices;
public class W2 { [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); }
"@
$p = Get-Process -Id ${rig.child.pid} -ErrorAction Stop
$h = $p.MainWindowHandle
if (-not $h -or $h -eq [IntPtr]::Zero) { 'nowindow'; exit 0 }
$sec = [System.Windows.Forms.Screen]::AllScreens | Where-Object { -not $_.Primary } | Select-Object -First 1
$b = if ($sec -and '${which}' -ne 'primary') { $sec.WorkingArea } else { [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea }
$cw = [Math]::Min(${w}, $b.Width - ${x}); $ch = [Math]::Min(${h}, $b.Height - ${y})
[W2]::ShowWindow($h, 4) | Out-Null
[W2]::SetWindowPos($h, [IntPtr]::Zero, $b.X + ${x}, $b.Y + ${y}, $cw, $ch, 0x0214) | Out-Null
'ok'`;
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  return { ok: /ok/.test(r.stdout || ''), note: (r.stdout || r.stderr || '').trim() };
}

export const innerWidth = (rig, sid) => rig.eval(sid, 'window.innerWidth');

/** The chat tabs of the window (label, column), through the chat-switch probe extension's `pcs.tabs`. */
export async function chatTabs(rig) {
  const groups = (await rig.bridge('pcs.tabs', [], {}, 30000)).value ?? [];
  return groups.flatMap((g) => g.tabs.filter((t) => t.isOther).map((t) => ({ label: t.label, col: g.viewColumn, active: t.isActive, groupActive: g.isActive })));
}
export async function allTabs(rig) {
  const groups = (await rig.bridge('pcs.tabs', [], {}, 30000)).value ?? [];
  return groups.flatMap((g) => g.tabs.map((t) => ({ label: t.label, col: g.viewColumn, active: t.isActive, chat: !!t.isOther, web: !!t.isWebview })));
}

/** Jira REST rows the stand-in journalled (writes and reads), newest last. */
export const jiraRows = (journalLines, file) => journalLines(file).filter((e) => e.who === 'jira-rest');

export { sleep, waitFor };

/** Does `act` (a real click) until `check()` is true: the first click into a webview that just changed layout is sometimes swallowed. */
export async function clickUntil(act, check, { tries = 3, settle = 1500 } = {}) {
  for (let i = 1; i <= tries; i++) {
    await act();
    const end = Date.now() + settle;
    while (Date.now() < end) {
      if (await check().catch(() => false)) return true;
      await sleep(200);
    }
  }
  return false;
}

/** The row's own click (a DOM click on the row, the same event a click delivers; used where the hover float is known to swallow a real press). */
export async function selectRowDom(rig, re) {
  let sid = await cockpitSid(rig);
  await rig.eval(sid, `(() => { const r = [...document.querySelectorAll('.list .row')].find((x) => ${re}.test(x.textContent)); if (!r) return false; r.click(); return true; })()`);
  await sleep(1800);
  sid = await cockpitSid(rig);
  if (!(await rowsOf(rig, sid)).some((r) => r.sel && re.test(`${r.key} ${r.title}`))) throw new Error(`the row ${re} did not become selected (DOM click)`);
  return sid;
}

/** A real click on the row matching `re`, repeated until it is the selected row; returns the (possibly new) frame id. */
export async function selectRow(rig, re) {
  let sid = await cockpitSid(rig);
  const ok = await clickUntil(
    async () => {
      sid = await cockpitSid(rig);
      await rig.clickText(sid, '.list .row', re);
    },
    async () => {
      sid = await cockpitSid(rig);
      return (await rowsOf(rig, sid)).some((r) => r.sel && re.test(`${r.key} ${r.title}`));
    },
    { tries: 4, settle: 2500 },
  );
  if (!ok) {
    const diag = await rig.eval(sid, "JSON.stringify({ iw: innerWidth, sy: scrollY, cls: document.body.className, cfg: !!document.querySelector('.config'), fp: document.activeElement && document.activeElement.tagName })").catch((e) => String(e));
    await rig.shot(`${process.env.TEMP || '.'}/selectRow-fail.png`).catch(() => {});
    throw new Error(`the row ${re} did not become selected after 4 clicks: ${diag}`);
  }
  return sid;
}

/** The window opens a Briefing / Setup Wizard tab a few seconds after start-up and shifts the layout under a click: wait it out, then clear. */
export async function settleLayout(rig, { wait = 9000 } = {}) {
  await sleep(wait);
  for (let i = 0; i < 3; i++) {
    await cleanLayout(rig, { keepSidebar: false });
    await sleep(1800);
  }
}

// ---------------------------------------------------------------------------------------------------- portfolio helpers

/** The buttons of the focus pane: `act` (data-act), `label`, `off` (disabled), `cls`. */
export const focusButtons = (rig, sid) =>
  rig.eval(sid, "[...document.querySelectorAll('#focus button.act')].map((b) => ({ act: b.dataset.act, label: b.innerText.trim(), off: b.disabled, cls: b.className, head: !!b.closest('.fhead') }))");

/** Waits until every key (a substring of a row's key) is a row of the queue; returns the frame. */
export async function waitRowKeys(rig, keys, ms = 120000) {
  let sid;
  await waitFor(async () => {
    sid = await cockpitSid(rig);
    const rows = await rowsOf(rig, sid);
    return keys.every((k) => rows.some((r) => (r.key ?? '').includes(k))) ? true : null;
  }, `the queue rows ${keys.join(', ')}`, ms, 1000);
  return sid;
}

/** Selects the row (a DOM click, the same event a click delivers) and returns { sid, text, buttons }, after the focus pane has drawn it. */
export async function selectAndRead(rig, re, { settle = 900 } = {}) {
  const sid = await selectRowDom(rig, re);
  await sleep(settle);
  return { sid, text: await focusText(rig, sid), buttons: await focusButtons(rig, sid) };
}

/** Presses a focus-pane button with a real click until `check()` holds (the first click into a re-drawn webview is sometimes swallowed). */
export async function pressUntil(rig, act, check, { tries = 3, settle = 6000, selector } = {}) {
  let ok = false;
  for (let i = 0; i < tries && !ok; i++) {
    const sid = await cockpitSid(rig);
    await rig.clickIn(sid, selector ?? `#focus [data-act="${act}"]`).catch(() => {});
    const end = Date.now() + settle;
    while (Date.now() < end && !ok) {
      ok = await Promise.resolve(check()).catch(() => false);
      if (!ok) await sleep(250);
    }
  }
  return ok;
}

/** The queue row (as `rowsOf` shapes it) whose key matches `re`. */
export const rowOf = async (rig, re) => (await rowsOf(rig, await cockpitSid(rig))).find((r) => re.test(r.key ?? ''));

/** Selects the collapsed item matching `re` and makes sure it is OPEN (a click on an open item closes it): returns the frame. */
export async function ensureGroupOpen(rig, re) {
  let sid = await selectRowDom(rig, re);
  for (let i = 0; i < 3; i++) {
    await sleep(700);
    sid = await cockpitSid(rig);
    const open = await rig.eval(sid, `[...document.querySelectorAll('.prgroup')].some((g) => ${re}.test(g.textContent) && g.classList.contains('open'))`);
    if (open) return sid;
    sid = await selectRowDom(rig, re);
  }
  throw new Error(`the collapsed item ${re} would not open`);
}

/** What the focus pane shows right now, without clicking anything. */
export async function readFocus(rig, { settle = 300 } = {}) {
  await sleep(settle);
  const sid = await cockpitSid(rig);
  return { sid, text: await focusText(rig, sid), buttons: await focusButtons(rig, sid) };
}

/** J.O.B.S's own question (one way to ask): an ask card in the cockpit when it shows, else a native modal. Whichever is up and matches `re`. */
export async function askAny(rig, re, ms = 40000) {
  const cardExpr = String.raw`(() => { const c = document.querySelector('.askcard[data-ask]'); return c ? { text: c.innerText.replace(/\s+/g, ' '), buttons: [...c.querySelectorAll('[data-act=ask]')].map((b) => b.textContent.trim()) } : null; })()`;
  return waitFor(async () => {
    const d = await rig.dialogState().catch(() => null);
    if (d && re.test(`${d.message} ${d.detail}`)) return { kind: 'native', text: `${d.message} ${d.detail}`, buttons: d.buttons };
    for (const [sid, t] of rig.sessions) {
      if (t.type !== 'iframe' || !/vscode-webview/.test(t.url)) continue;
      try {
        const c = await rig.eval(sid, cardExpr);
        if (c && re.test(c.text) && (await rig.frameBox(sid))) return { kind: 'card', sid, ...c };
      } catch {
        // a webview that is gone
      }
    }
    return null;
  }, `a question matching ${re}`, ms, 300);
}

export async function askClick(rig, a, labelRe) {
  if (a.kind === 'native') return rig.clickDialog(labelRe);
  const ok = await rig.eval(a.sid, `(() => { const b = [...document.querySelectorAll('.askcard [data-act=ask]')].find((x) => ${labelRe}.test(x.textContent.trim())); if (b) b.click(); return !!b; })()`);
  if (!ok) throw new Error(`the card has no button matching ${labelRe}: ${a.buttons.join(' / ')}`);
  return 'card';
}

/** Text a person cannot read on the page shown: cut with no "…", or outside the page with nothing to scroll. */
export const unreadableText = (rig, sid) =>
  rig.eval(sid, String.raw`(() => {
  const out = [], W = document.documentElement.clientWidth;
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const seen = new Set();
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const e = n.parentElement, t = n.textContent.trim();
    if (!t || !e || seen.has(e) || e.closest('.sr, .sr-only, script, style, [hidden]') || !e.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    seen.add(e);
    const r = document.createRange(); r.selectNodeContents(n); const b = r.getBoundingClientRect();
    if (b.width < 2 || b.height < 2) continue;
    // each direction stops at the first box that scrolls that way: scrolling down does not excuse a button cut on the right
    for (let p = e, x = true, y = true; p && p !== document.documentElement && (x || y); p = p.parentElement) {
      const s = getComputedStyle(p), pb = p.getBoundingClientRect();
      if (pb.width <= 2 || pb.height <= 2) break; // a label only a screen reader gets
      if (/auto|scroll/.test(s.overflowX) && p.id !== 'focus') x = false;
      if (/auto|scroll/.test(s.overflowY)) y = false;
      if (x && !/visible/.test(s.overflowX) && b.right > pb.right + 2) { if (s.textOverflow !== 'ellipsis') out.push('cut: ' + t.slice(0, 50) + ' in .' + (p.className || p.id)); x = false; }
      if (y && /hidden|clip/.test(s.overflowY) && b.bottom > pb.bottom + 3) { if (!(s.webkitLineClamp > 0)) out.push('cut below: ' + t.slice(0, 50) + ' in .' + (p.className || p.id)); y = false; }
      if (x && p === document.body && b.right > W + 2) out.push('outside: ' + t.slice(0, 50));
    }
  }
  if (document.documentElement.scrollWidth > W + 2) out.push('the page scrolls sideways');
  return out.slice(0, 12);
})()`);
