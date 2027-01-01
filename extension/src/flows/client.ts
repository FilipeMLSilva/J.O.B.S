// What the page script does for the Flows page: it moves, zooms and drags what `draw.ts` drew, opens menus where the pointer is, and knows the keys. It
// decides nothing: every change is an act for `pageHost.ts`, and the page is drawn again from there. `post` is the page's own.

/** Runs once, inside the page's script. `flowsAfter()` is called each time the content was put in. */
export const FLOWS_CLIENT = `
  const FX = { cam: {}, at: null, free: {}, was: '', pop: '', moved: false };
  const fxAct = (act, data) => post({ type: 'act', act, data: data === undefined ? '' : data });
  const fxQ = (s, r) => (r || document).querySelector(s);
  const fxAll = (s, r) => [...(r || document).querySelectorAll(s)];
  const fxIn = (e, s) => (e.target && e.target.closest ? e.target.closest(s) : null);
  const fxCv = () => fxQ('.fx .cv');
  const fxCam = () => { const c = fxCv(); const id = c ? c.getAttribute('data-flow') : ''; return (FX.cam[id] = FX.cam[id] || { x: 0, y: 0, z: 1 }); };
  const fxSide = () => { const s = fxQ('.fx .sd'); return s ? s.offsetWidth : 0; };
  function fxShift() {
    const c = fxCv(); const w = c && fxQ('.wd', c); if (!w) return;
    const v = fxCam(); w.style.transform = 'translate(' + v.x + 'px,' + v.y + 'px) scale(' + v.z + ')';
    c.style.backgroundPosition = v.x + 'px ' + v.y + 'px'; c.style.backgroundSize = 22 * v.z + 'px ' + 22 * v.z + 'px';
    const n = fxQ('.zn', c); if (n) n.textContent = Math.round(v.z * 100) + '%';
  }
  function fxFit() {
    const c = fxCv(); const ns = c ? fxAll('.nd', c) : []; if (!ns.length) return;
    const xs = ns.map((n) => n.offsetLeft), ys = ns.map((n) => n.offsetTop);
    const x0 = Math.min(...xs), y0 = Math.min(...ys), w = Math.max(...xs) + 172 - x0 + 60, h = Math.max(...ys) + 62 - y0;
    const cw = c.clientWidth - 40, ch = c.clientHeight - 130;
    const v = fxCam(); v.z = Math.max(0.55, Math.min(1, cw / w, ch / h));
    v.x = Math.round(Math.max(24, (c.clientWidth - w * v.z) / 2) - x0 * v.z); v.y = Math.round(Math.max(64, (c.clientHeight - h * v.z) / 2.4 - 20) - y0 * v.z);
    fxShift();
  }
  function fxZoom(k, cx, cy) {
    const c = fxCv(); if (!c) return; const v = fxCam();
    if (cx === undefined) { cx = c.clientWidth / 2; cy = c.clientHeight / 2; }
    const z = Math.max(0.4, Math.min(1.6, v.z * k)); v.x = cx - ((cx - v.x) * z) / v.z; v.y = cy - ((cy - v.y) * z) / v.z; v.z = z;
    FX.free[c.getAttribute('data-flow')] = true; fxShift();
  }
  const fxDrop = () => { window.__drag = null; const held = window.__heldFocus; window.__heldFocus = undefined; if (held !== undefined) setTimeout(() => fromHost({ type: 'view', focus: held }), 0); };
  const fxWorld = (x, y) => { const r = fxCv().getBoundingClientRect(), v = fxCam(); return [(x - r.left - v.x) / v.z, (y - r.top - v.y) / v.z]; };
  /** A menu or the list of blocks stands where the pointer was, and always whole inside the window. */
  function fxPlace(el) {
    const p = FX.at || { x: innerWidth / 2, y: innerHeight / 3 };
    const w = el.offsetWidth, h = el.offsetHeight;
    el.style.left = Math.max(8, Math.min(p.x, innerWidth - w - 8)) + 'px';
    el.style.top = Math.max(8, p.y + h + 8 > innerHeight && p.top !== undefined ? p.top - h - 4 : Math.min(p.y, innerHeight - h - 8)) + 'px';
  }
  const fxAnchor = (el) => { const r = el.getBoundingClientRect(); FX.at = { x: r.left, y: r.bottom + 4, top: r.top }; };
  const fxKept = (el) => el.getAttribute('data-keep') + '|' + ((el.closest('.sd') || el.closest('[data-page]') || el).getAttribute('aria-label') || '');
  document.addEventListener('scroll', (e) => { const t = e.target; if (t && t.matches && t.matches('.fx [data-keep], .fx[data-keep]')) (FX.scroll = FX.scroll || {})[fxKept(t)] = t.scrollTop; }, true);
  function flowsAfter() {
    const c = fxCv();
    fxAll('.fx [data-keep], .fx[data-keep]').forEach((el) => { const y = FX.scroll && FX.scroll[fxKept(el)]; if (y) el.scrollTop = y; });
    if (c) {
      const id = c.getAttribute('data-flow');
      const wide = Math.round(c.clientWidth);
      if (FX.wide !== wide) { FX.wide = wide; FX.told = Date.now(); fxAct('flows-wide', String(wide)); }
      // the answer to the new width may fold the line in another place
      const again = FX.told && FX.wide === wide && Date.now() - FX.told < 1500;
      const n = fxAll('.nd', c).length;
      if (!FX.free[id] && (again || FX.was !== id + n + wide)) fxFit(); else fxShift();
      FX.was = id + n + wide;
      // the block whose panel is open is never under the panel
      const s = fxQ('.sd', c), on = fxAll('.nd.sel', c);
      if (s && on.length === 1) { const a = on[0].getBoundingClientRect(), b = s.getBoundingClientRect(); if (b.left - c.getBoundingClientRect().left > 260 && a.right > b.left - 16) { fxCam().x -= a.right - b.left + 32; fxShift(); } }
    } else FX.was = '';
    const m = fxQ('.fx .cm') || fxQ('.fx .pk');
    const k = m ? m.getAttribute('aria-label') + (fxQ('.cm') ? 'm' : 'p') : '';
    if (m) {
      if (FX.pop !== k) { FX.popAt = null; }
      if (FX.popAt) { m.style.left = FX.popAt[0]; m.style.top = FX.popAt[1]; } else { fxPlace(m); FX.popAt = [m.style.left, m.style.top]; }
      if (FX.pop !== k) { const f = fxQ('[data-pick-find]', m) || fxQ('.mi:not([disabled])', m); if (f) f.focus({ preventScroll: true }); }
    }
    FX.pop = k;
    if (m && fxQ('[data-pick-find]', m)) { const i = fxQ('[data-pick-find]', m); if (FX.find) { i.value = FX.find; fxFilter(i); } } else FX.find = '';
    const t = fxQ('.fx .tst'); if (t) { const said = t.textContent; if (FX.said !== said) { FX.said = said; FX.saidAt = Date.now(); } const left = 8000 - (Date.now() - FX.saidAt); if (left <= 0) t.remove(); else setTimeout(() => { if (t.isConnected) t.remove(); }, left); } else FX.said = '';
    if (FX.focus) { const n = fxQ('.nd[data-n="' + FX.focus + '"]'); if (n) n.focus({ preventScroll: true }); FX.focus = ''; }
  }
  const fxRows = () => fxAll('.pk .pki:not([disabled])').filter((b) => !b.hidden);
  function fxFilter(i) {
    const w = i.value.trim().toLowerCase(); FX.find = i.value; let any = false;
    fxAll('.pk .pkg').forEach((g) => { let n = 0; fxAll('.pki', g).forEach((b) => { b.hidden = !!w && !b.textContent.toLowerCase().includes(w); if (!b.hidden) n++; }); g.hidden = !n; any = any || n > 0; });
    const no = fxQ('.pkn'); if (no) no.hidden = any;
    fxAll('.pki.on').forEach((b) => b.classList.remove('on')); const first = fxRows()[0]; if (first && w) first.classList.add('on');
  }
  document.addEventListener('input', (e) => {
    const t = e.target; if (!t || !t.matches) return;
    if (t.matches('[data-pick-find]')) fxFilter(t);
    else if (t.matches('.fx [data-live]')) { clearTimeout(FX.live); FX.live = setTimeout(() => fxAct(t.getAttribute('data-act-change'), t.value), 150); }
    else if (t.matches('.fx .nmi')) t.size = Math.max(8, Math.min(40, t.value.length));
  });
  // where a click was, for what opens from it; and a click beside a menu closes it
  document.addEventListener('click', (e) => {
    const b = fxIn(e, '[data-act]');
    if (b && fxIn(e, '.fx')) {
      if (b.closest('.cm') && b.getAttribute('data-act') === 'flows-zoom') { fxFit(); }
      else if (b.getAttribute('data-act') === 'flows-zoom') { const w = b.getAttribute('data-data'); if (w === 'fit') { delete FX.free[fxCv().getAttribute('data-flow')]; fxFit(); } else fxZoom(w === 'in' ? 1.2 : 1 / 1.2); }
      if (b.getAttribute('data-act') === 'flows-tidy' || b.getAttribute('data-act') === 'flows-use') delete FX.free[(fxCv() || b).getAttribute('data-flow')];
      if (!b.closest('.cm,.pk')) fxAnchor(b); else if (!b.closest('.pk')) { const m = fxQ('.cm'); if (m) { const r = m.getBoundingClientRect(); FX.at = { x: r.left, y: r.top }; } }
      return;
    }
    if (b) return;
    const pop = fxQ('.fx .cm') || fxQ('.fx .pk');
    if (pop && !fxIn(e, '.cm,.pk')) { fxAct('flows-shut'); return; }
    const c = fxIn(e, '.fx .cv'); if (!c || FX.moved) return;
    const n = fxIn(e, '.nd');
    if (n) {
      const id = n.getAttribute('data-n'); const sel = fxAll('.nd.sel', c).map((x) => x.getAttribute('data-n'));
      if (e.detail === 2 && fxQ('.ni', n) && n.classList.contains('g-flow')) return fxAct('flows-into', id);
      if (e.shiftKey || e.ctrlKey || e.metaKey) return fxAct('flows-sel', (sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id]).join(','));
      FX.focus = id; return fxAct('flows-sel', id);
    }
    if (!fxIn(e, '.sd,.pp,.dk,.em,.cz') && (fxQ('.nd.sel', c) || fxQ('.sd', c))) fxAct('flows-sel', '');
  });
  document.addEventListener('contextmenu', (e) => {
    const root = fxIn(e, '.fx,.fl'); if (!root || fxIn(e, 'input,textarea,.sd select')) return;
    FX.at = { x: e.clientX, y: e.clientY };
    const t = fxIn(e, '[data-t]'), g = fxIn(e, '[data-tag]'), n = fxIn(e, '.nd'), l = fxIn(e, '[data-l]'), f = fxIn(e, '[data-f]');
    const go = (v) => { e.preventDefault(); e.stopPropagation(); FX.popAt = null; FX.pop = ''; fxAct('flows-menu', v); };
    if (t) return go('ticket|' + t.getAttribute('data-t')); if (g) return go('tag|' + g.getAttribute('data-tag')); if (n) return go('block|' + n.getAttribute('data-n')); if (l) return go('line|' + l.getAttribute('data-l')); if (f) return go('flow|' + f.getAttribute('data-f'));
    if (fxIn(e, '.cv') && fxQ('.wd')) go('space|' + fxWorld(e.clientX, e.clientY).map(Math.round).join('|'));
  });
  // the canvas under the hand: a block is moved, a wire is pulled out of its side, Shift draws a frame around several, and the empty part moves it all
  document.addEventListener('pointerdown', (e) => {
    const c = fxIn(e, '.fx .cv'); FX.moved = false;
    if (!c || e.button > 1 || !fxQ('.wd', c) || fxIn(e, '.sd,.pp,.dk,.em,.cz,.pl,.np')) return;
    const port = fxIn(e, '.po'), nd = fxIn(e, '.nd'), x0 = e.clientX, y0 = e.clientY, v = fxCam(), from = { x: v.x, y: v.y };
    const sel = fxAll('.nd.sel', c).map((n) => n.getAttribute('data-n'));
    const ids = nd && !port ? (sel.includes(nd.getAttribute('data-n')) ? sel : [nd.getAttribute('data-n')]) : [];
    const ns = ids.map((i) => fxQ('.nd[data-n="' + i + '"]', c)).map((n) => ({ n, x: n.offsetLeft, y: n.offsetTop }));
    const frame = !nd && e.shiftKey, bx = fxQ('.bx', c), tmp = fxQ('.tmp path', c), cr = c.getBoundingClientRect();
    if (c.classList.contains('ro') && (nd || port)) return;
    window.__drag = true; // a redraw waits until the hand lets go
    // the lines of the blocks under the hand go with them; where they end for good is drawn again by the host
    const tied = fxAll('.wr[data-w]', c).flatMap((w) => { const k = w.getAttribute('data-w').split('|'), a = ids.includes(k[0]), b = ids.includes(k[k.length - 1]); const p = (w.getAttribute('d').match(/-?[\\d.]+/g) || []).map(Number); return (a || b) && p.length > 3 ? [{ w, a, b, p: [p[0], p[1], p[p.length - 2], p[p.length - 1]] }] : []; });
    const start = port ? (() => { const r = port.getBoundingClientRect(); return fxWorld(r.left + r.width / 2, r.top + r.height / 2); })() : null;
    let over = null;
    const move = (m) => {
      if (!FX.moved && Math.hypot(m.clientX - x0, m.clientY - y0) < 4) return;
      FX.moved = true;
      if (port) { const [x, y] = fxWorld(m.clientX, m.clientY); const k = Math.max(30, Math.abs(x - start[0]) / 2); tmp.setAttribute('d', 'M' + start + 'C' + (start[0] + k) + ',' + start[1] + ' ' + (x - k) + ',' + y + ' ' + x + ',' + y); const t = document.elementFromPoint(m.clientX, m.clientY); const o = t && t.closest ? t.closest('.nd') : null; if (o !== over) { if (over) over.classList.remove('over'); over = o && o !== nd ? o : null; if (over) over.classList.add('over'); } }
      else if (ns.length) { ns.forEach((q) => { q.n.style.left = q.x + (m.clientX - x0) / v.z + 'px'; q.n.style.top = q.y + (m.clientY - y0) / v.z + 'px'; }); const dx = (m.clientX - x0) / v.z, dy = (m.clientY - y0) / v.z; tied.forEach((t) => { const x1 = t.p[0] + (t.a ? dx : 0), y1 = t.p[1] + (t.a ? dy : 0), x2 = t.p[2] + (t.b ? dx : 0), y2 = t.p[3] + (t.b ? dy : 0), k = Math.max(20, Math.abs(x2 - x1) / 2); t.w.setAttribute('d', 'M' + x1 + ',' + y1 + 'C' + (x1 + k) + ',' + y1 + ' ' + (x2 - k) + ',' + y2 + ' ' + x2 + ',' + y2); }); c.classList.add('drag', 'mv'); }
      else if (frame) { const r = [Math.min(x0, m.clientX) - cr.left, Math.min(y0, m.clientY) - cr.top, Math.abs(m.clientX - x0), Math.abs(m.clientY - y0)]; bx.style.cssText = 'display:block;left:' + r[0] + 'px;top:' + r[1] + 'px;width:' + r[2] + 'px;height:' + r[3] + 'px'; }
      else { v.x = from.x + m.clientX - x0; v.y = from.y + m.clientY - y0; FX.free[c.getAttribute('data-flow')] = true; fxShift(); c.classList.add('pan'); }
    };
    const up = (m) => {
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); fxDrop(); c.classList.remove('pan', 'drag'); if (bx) bx.style.cssText = ''; if (tmp) tmp.removeAttribute('d'); if (over) over.classList.remove('over');
      if (!FX.moved) return;
      setTimeout(() => { FX.moved = false; }, 0);
      if (port) { const way = port.getAttribute('data-port'); if (over) fxAct('flows-link', way + '|' + over.getAttribute('data-n')); else { FX.at = { x: m.clientX, y: m.clientY }; fxAct('flows-add', way); } }
      else if (ns.length) { FX.free[c.getAttribute('data-flow')] = true; fxAct('flows-at', JSON.stringify(Object.fromEntries(ns.map((q) => [q.n.getAttribute('data-n'), [Math.round(parseFloat(q.n.style.left) / 4) * 4, Math.round(parseFloat(q.n.style.top) / 4) * 4]])))); }
      else if (frame) { const r = { l: Math.min(x0, m.clientX), r: Math.max(x0, m.clientX), t: Math.min(y0, m.clientY), b: Math.max(y0, m.clientY) }; fxAct('flows-sel', fxAll('.nd', c).filter((n) => { const b = n.getBoundingClientRect(); return b.right > r.l && b.left < r.r && b.bottom > r.t && b.top < r.b; }).map((n) => n.getAttribute('data-n')).join(',')); }
    };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
  });
  document.addEventListener('wheel', (e) => {
    const c = fxIn(e, '.fx .cv'); if (!c || fxIn(e, '.sd,.dk') || !fxQ('.wd', c)) return; e.preventDefault();
    const r = c.getBoundingClientRect(), v = fxCam();
    if (e.ctrlKey || e.metaKey) return fxZoom(Math.exp(-e.deltaY / 300), e.clientX - r.left, e.clientY - r.top);
    v.x -= e.shiftKey ? e.deltaY : e.deltaX; v.y -= e.shiftKey ? 0 : e.deltaY; FX.free[c.getAttribute('data-flow')] = true; fxShift();
  }, { passive: false });
  // the order of the person's own flows: a row is dragged to its place
  document.addEventListener('pointerdown', (e) => {
    const r = fxIn(e, '.fx .fr[data-own]'); if (!r || e.button || fxIn(e, '.pg-tgl,.ib,.ckb')) return; const y = e.clientY; let on = false;
    const mv = (v) => { if (!on && Math.abs(v.clientY - y) < 8) return; on = true; r.classList.add('dragr'); r.style.transform = 'translateY(' + (v.clientY - y) + 'px)'; };
    const up = (v) => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); if (!on) return; const no = (c) => { c.stopPropagation(); c.preventDefault(); }; addEventListener('click', no, { capture: true, once: true }); setTimeout(() => removeEventListener('click', no, { capture: true }), 0); r.style.pointerEvents = 'none'; const t = document.elementFromPoint(v.clientX, v.clientY); const o = t && t.closest ? t.closest('.fr[data-own]') : null; r.classList.remove('dragr'); r.style.transform = ''; r.style.pointerEvents = ''; if (o && o !== r) fxAct('flows-order', r.getAttribute('data-f') + '|' + o.getAttribute('data-f') + '|' + (v.clientY > y ? 'after' : 'before')); };
    addEventListener('pointermove', mv); addEventListener('pointerup', up); addEventListener('pointercancel', up);
  });
  document.addEventListener('keydown', (e) => {
    const root = fxQ('.fx'); if (!root) return;
    const t = e.target, typing = t && t.matches && t.matches('input,textarea,select'), mod = e.ctrlKey || e.metaKey;
    const go = (fn) => { e.preventDefault(); e.stopImmediatePropagation(); fn(); };
    const menu = fxQ('.fx .cm'), pick = menu ? null : fxQ('.fx .pk'), pop = menu || pick, c = fxCv();
    if (e.key === 'Escape') { if (pop) return go(() => fxAct('flows-shut')); if (typing && root.contains(t)) return go(() => t.blur()); if (c) return go(() => fxAct('flows-esc')); return; }
    if (pop && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) return go(() => {
      const step = e.key === 'ArrowDown' ? 1 : -1;
      if (menu) { const l = fxAll('.mi:not([disabled])', pop); l[(l.indexOf(document.activeElement) + step + l.length) % l.length].focus(); return; }
      const l = fxRows(), i = l.findIndex((b) => b.classList.contains('on')); if (!l.length) return; if (i >= 0) l[i].classList.remove('on'); const n = l[(i + step + l.length) % l.length]; n.classList.add('on'); n.scrollIntoView({ block: 'nearest' });
    });
    if (pick && e.key === 'Enter' && typing) return go(() => { const b = fxQ('.pki.on') || fxRows()[0]; if (b) b.click(); });
    if (pop || !root.contains(t) && t !== document.body) return;
    if (typing) { if (e.key === 'Enter' && !t.matches('textarea')) t.blur(); return; }
    if (!c) { const f = t.closest && t.closest('.fr[data-own]'); if (e.key === 'Delete' && f) go(() => fxAct('flows-remove', f.getAttribute('data-f'))); return; }
    if (!fxQ('.wd', c)) return;
    const k = e.key.toLowerCase(), sel = fxAll('.nd.sel', c).map((n) => n.getAttribute('data-n')), nd = t.closest && t.closest('.nd'), at = nd ? nd.getAttribute('data-n') : sel[0];
    if (mod && k === 'z') return go(() => fxAct(e.shiftKey ? 'flows-redo' : 'flows-undo')); if (mod && k === 'y') return go(() => fxAct('flows-redo'));
    if (mod && k === 'a') return go(() => fxAct('flows-sel', fxAll('.nd', c).map((n) => n.getAttribute('data-n')).join(',')));
    if (mod && k === 'd' && at) return go(() => fxAct('flows-twin', at));
    if ((e.key === 'Delete' || e.key === 'Backspace') && sel.length) return go(() => fxAct('flows-del', sel.join(',')));
    if ((e.key === 'Enter' || e.key === ' ') && nd && t === nd) return go(() => { FX.focus = at; fxAct('flows-sel', at); });
    if (k === 'a' && !mod && !(t.closest && t.closest('.sd'))) return go(() => { const p = at && fxQ('.pl[data-data^="' + at + '|"]', c); if (p) p.click(); else { const r = c.getBoundingClientRect(); FX.at = { x: r.left + r.width / 2, y: r.top + r.height / 3 }; fxAct('flows-loose', fxWorld(FX.at.x, FX.at.y).map(Math.round).join('|')); } });
    if (e.key.indexOf('Arrow') === 0 && nd) return go(() => {
      const d = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] }[e.key];
      const to = fxAll('.nd', c).filter((n) => n !== nd).map((n) => { const x = n.offsetLeft - nd.offsetLeft, y = n.offsetTop - nd.offsetTop; return { n, a: x * d[0] + y * d[1], b: Math.abs(x * d[1]) + Math.abs(y * d[0]) }; }).filter((q) => q.a > 10).sort((p, q) => p.a + p.b * 2 - q.a - q.b * 2)[0];
      if (to) to.n.focus({ preventScroll: true });
    });
  }, true);
  window.addEventListener('resize', () => { clearTimeout(FX.rz); FX.rz = setTimeout(() => { if (fxCv()) flowsAfter(); }, 90); });
`;
