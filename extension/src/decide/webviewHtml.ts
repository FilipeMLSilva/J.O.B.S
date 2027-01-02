// The decide panel's HTML shell — the "Waiting on me" list plus one open
// decision at a time, rendered from the UX reference in
// the design notes's `.decide` block:
// question + context, 3 options each with a confidence and the recommended
// one marked, an Other free-text row, an optional "why". VISION's design
// system throughout (the lab standard, per the design notes): no borders —
// separation by fill/elevation/space only; colour reserved for state
// (nothing here is "working" or "fault", so the palette stays achromatic
// except the recommended-option accent and the picked-option highlight);
// Manrope for text, IBM Plex Mono for numbers/confidences. Same
// `vscode`-free construction as wizard/webviewHtml.ts, so this is unit
// testable without an extension host.
//
// "Never blocking. It opens as a J.O.B.S panel ... not a modal dialog"
// (Kink #14) is why this is a plain webview panel with no confirm/blocking
// affordance built in anywhere — every action posts a message and moves on.

import { documentShell, type UiOptions } from '../ui/theme.js';

// The stylesheet now lives in ui/theme.ts (C7), shared by every webview; this
// file keeps only the decide page's markup and script.
export function buildDecideHtml(ui?: UiOptions): string {
  return documentShell({
    title: 'J.O.B.S Waiting on me',
    ui,
    body: [
    '  <h1>Waiting on me<span id="badge" class="waiting-badge mono" hidden></span></h1>',
    '  <p class="lead">Nothing here blocks anything else — every other ticket keeps moving while these wait.</p>',
    '  <div id="list"><div class="empty">Nothing waiting right now.</div></div>',
    ],
    script: [
    '    const vscode = acquireVsCodeApi();',
    "    vscode.postMessage({ type: 'ready' });",
    '    let items = [];',
    '',
    '    function render() {',
    "      const list = document.getElementById('list');",
    "      const badge = document.getElementById('badge');",
    '      if (items.length === 0) {',
    '        badge.hidden = true;',
    "        list.innerHTML = '<div class=\"empty\">Nothing waiting right now.</div>';",
    '        return;',
    '      }',
    '      badge.hidden = false;',
    '      badge.textContent = String(items.length);',
    "      list.innerHTML = items.map(renderItem).join('');",
    "      list.querySelectorAll('[data-answer]').forEach((el) => {",
    "        el.addEventListener('click', () => answerFromButton(el));",
    '      });',
    "      list.querySelectorAll('[data-other-submit]').forEach((el) => {",
    "        el.addEventListener('click', () => answerOther(el.dataset.id));",
    '      });',
    '    }',
    '',
    '    function renderItem(item) {',
    '      const d = item.payload;',
    "      const opts = d.options.map((o, i) => {",
    '        const n = i + 1;',
    "        const rec = o.recommended ? ' recommended' : '';",
    "        const recLabel = o.recommended ? '<span class=\"rec\">recommended</span>' : '';",
    "        return '<button class=\"opt' + rec + '\" type=\"button\" data-answer data-id=\"' + item.id + '\" data-option=\"' + n + '\">' +",
    "          '<span class=\"k mono\">' + n + '</span><span class=\"ot\">' + escapeHtml(o.label) + recLabel + '</span>' +",
    "          '<span class=\"cf mono\">' + o.confidence.toFixed(2) + '</span></button>';",
    "      }).join('');",
    "      return '<div class=\"item\">' +",
    "        '<p class=\"q\">' + escapeHtml(d.question) + '</p>' +",
    "        '<p class=\"ctx\">' + escapeHtml(d.context) + '</p>' +",
    "        '<div class=\"opts\">' + opts +",
    "        '<div class=\"other\"><span class=\"k mono\">' + (d.options.length + 1) + '</span>' +",
    "        '<input type=\"text\" placeholder=\"Other: tell it what to do instead\" id=\"other-' + item.id + '\" aria-label=\"Other answer\" />' +",
    "        '<button type=\"button\" data-other-submit data-id=\"' + item.id + '\">Send</button></div></div>' +",
    "        '<div class=\"why\"><input type=\"text\" placeholder=\"Why? (optional)\" id=\"why-' + item.id + '\" aria-label=\"Reason for your choice\" /></div>' +",
    "        '</div>';",
    '    }',
    '',
    '    function escapeHtml(s) {',
    "      return String(s).replace(/[&<>\"']/g, (c) => ({",
    "        '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;',",
    '      })[c]);',
    '    }',
    '',
    '    function whyFor(id) {',
    "      const el = document.getElementById('why-' + id);",
    "      const v = el && el.value ? el.value.trim() : '';",
    '      return v.length > 0 ? v : null;',
    '    }',
    '',
    '    function answerFromButton(el) {',
    '      const id = el.dataset.id;',
    '      const option = Number(el.dataset.option);',
    "      vscode.postMessage({ type: 'answer', id, answer: { kind: 'chosen', option, why: whyFor(id) } });",
    '    }',
    '',
    '    function answerOther(id) {',
    "      const el = document.getElementById('other-' + id);",
    "      const text = el && el.value ? el.value.trim() : '';",
    '      if (!text) return;',
    "      vscode.postMessage({ type: 'answer', id, answer: { kind: 'other', text, why: whyFor(id) } });",
    '    }',
    '',
    // Keyboard 1-4 picks an option on the first (topmost) pending item —
    // the one a viewer opening the panel is looking at. Typing inside a
    // text field never triggers this (a why/other input needs its own
    // digits and letters).
    "    document.addEventListener('keydown', (ev) => {",
    "      const target = ev.target;",
    "      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;",
    // An editor shortcut (Ctrl+1 goes to the first editor group) is not an answer, and a key held down must not answer the next question too.
    '      if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.repeat) return;',
    '      if (items.length === 0) return;',
    '      const item = items[0];',
    "      if (ev.key >= '1' && ev.key <= '3') {",
    '        const option = Number(ev.key);',
    '        if (option <= item.payload.options.length) {',
    "          vscode.postMessage({ type: 'answer', id: item.id, answer: { kind: 'chosen', option, why: whyFor(item.id) } });",
    '        }',
    "      } else if (ev.key === '4' || ev.key.toLowerCase() === 'o') {",
    "        const el = document.getElementById('other-' + item.id);",
    '        if (el) { ev.preventDefault(); el.focus(); }',
    '      }',
    '    });',
    '',
    "    window.addEventListener('message', (event) => {",
    '      const msg = event.data;',
    "      if (msg && msg.type === 'state') {",
    '        items = msg.items || [];',
    '        render();',
    '      }',
    '    });',
    ],
  });
}
