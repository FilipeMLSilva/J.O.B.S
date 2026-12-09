import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { documentShell } from './theme.js';
import { PRESS_HOLD_MS, PRESS_SCRIPT } from './pressFeedback.js';

/** A button as the script reads it: its classes, attributes, `matches` and `closest` on the selectors it uses. */
function fakeButton(cls: string, attrs: Record<string, string> = {}) {
  const classes = new Set(cls.split(' '));
  const at = new Map(Object.entries(attrs));
  const is = (sel: string): boolean =>
    sel.split(',').some((s) => {
      const t = s.trim();
      const m = /^button\.([a-z-]+)$/.exec(t);
      if (m) return classes.has(m[1]!);
      const a = /^\[([a-z-]+)(\^?=)?"?([^"\]]*)"?\]$/.exec(t);
      if (!a) return false;
      const v = at.get(a[1]!);
      return v !== undefined && (!a[2] || (a[2] === '^=' ? v.startsWith(a[3]!) : v === a[3]));
    });
  return {
    disabled: false,
    classList: { add: (c: string) => void classes.add(c), remove: (c: string) => void classes.delete(c), contains: (c: string) => classes.has(c) },
    setAttribute: (k: string, v: string) => void at.set(k, v),
    removeAttribute: (k: string) => void at.delete(k),
    getAttribute: (k: string) => at.get(k) ?? null,
    matches: is,
    closest(sel: string) {
      return is(sel) ? this : null;
    },
  };
}

function page() {
  let capture: ((e: unknown) => void) | undefined;
  const timers: (() => void)[] = [];
  const context = {
    document: { addEventListener: (_t: string, h: (e: unknown) => void, c?: boolean) => void (c ? (capture = h) : undefined) },
    setTimeout: (fn: () => void, ms: number) => (assert.equal(ms, PRESS_HOLD_MS), timers.push(fn)),
  };
  vm.runInNewContext(PRESS_SCRIPT.join('\n'), context);
  const click = (target: unknown) => {
    const e = { target, stopped: false, prevented: false, preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; } };
    capture!(e);
    return e;
  };
  return { click, release: () => timers.splice(0).forEach((f) => f()) };
}

test('An action button reads pressed at once; a second click starts nothing until the page answers', () => {
  const p = page();
  const b = fakeButton('act primary', { 'data-act': 'start-click' });
  assert.equal(p.click(b).stopped, false, 'the first click goes on to the page');
  assert.ok(b.classList.contains('pressed'));
  assert.equal(b.getAttribute('aria-busy'), 'true');
  const again = p.click(b);
  assert.ok(again.stopped && again.prevented, 'the second click is swallowed');
  p.release();
  assert.equal(b.classList.contains('pressed'), false, 'pressable again after a while (an act that draws nothing)');
  assert.equal(p.click(b).stopped, false);
  const tab = fakeButton('act', { role: 'tab', 'data-act': 'po-tab' });
  p.click(tab);
  assert.equal(tab.classList.contains('pressed'), false, 'a tab, a menu or a toggle is left alone');
  const own = fakeButton('act', { 'data-busy': 'Researching…' });
  p.click(own);
  assert.equal(own.classList.contains('pressed'), false, 'a button that turns busy itself keeps its own');
});

test('Every J.O.B.S page carries it (the shared shell), before the page\'s own script', () => {
  const html = documentShell({ title: 't', body: ['<p>x</p>'], script: ['  const own = 1;'] });
  assert.match(html, /button\.pressed::after/);
  assert.ok(html.indexOf('closest(SEL)') < html.indexOf('const own = 1;'));
});
