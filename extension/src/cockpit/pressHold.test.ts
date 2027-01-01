// The page is never redrawn under a pressed button. The browser sends no click when the pressed element was replaced before the release
// (seen on GitHub: the bell and the Autonomous chip did nothing). Here the page script runs against a fake document; the host's message is one
// whose effect can be counted ("focus-command" focuses the command box).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as vm from 'node:vm';
import { SCRIPT } from './render.js';

type Handler = (e: Record<string, unknown>) => void;

function page() {
  const on = { doc: new Map<string, Handler[]>(), win: new Map<string, Handler[]>() };
  const add = (to: Map<string, Handler[]>) => (t: string, h: Handler) => void to.set(t, [...(to.get(t) ?? []), h]);
  const timers = new Map<number, { f: () => void; ms: number }>();
  let id = 0;
  let focused = 0;
  const el: Record<string, unknown> = {
    addEventListener: () => undefined, focus: () => void (focused += 1), select: () => undefined, closest: () => null, querySelector: () => null, querySelectorAll: () => [],
    setAttribute: () => undefined, getAttribute: () => null, contains: () => false, classList: { add: () => undefined, remove: () => undefined, toggle: () => undefined, contains: () => false }, style: {},
  };
  const ctx = vm.createContext({
    document: { body: el, activeElement: null, addEventListener: add(on.doc), querySelector: (s: string) => (s.includes('.tray') ? null : el), querySelectorAll: () => [], getElementById: () => el },
    window: { innerWidth: 1600, addEventListener: add(on.win) },
    matchMedia: () => ({ matches: false }),
    acquireVsCodeApi: () => ({ postMessage: () => undefined, getState: () => undefined, setState: () => undefined }),
    setTimeout: (f: () => void, ms = 0) => (timers.set(++id, { f, ms }), id),
    clearTimeout: (n: number) => void timers.delete(n),
    requestAnimationFrame: (f: () => void) => f(),
    setInterval: () => 0,
    clearInterval: () => undefined,
    console,
  });
  vm.runInContext(SCRIPT, ctx);
  timers.clear();
  focused = 0;
  const fire = (to: Map<string, Handler[]>, type: string, e: Record<string, unknown> = {}) => (to.get(type) ?? []).forEach((h) => h({ type, target: el, button: 0, preventDefault: () => undefined, ...e }));
  return {
    doc: (type: string) => fire(on.doc, type),
    win: (type: string) => fire(on.win, type),
    host: (data: unknown) => fire(on.win, 'message', { data }),
    /** Runs the timers due within `ms`. */
    wait: (ms: number) => [...timers].filter(([, t]) => t.ms <= ms).forEach(([n, t]) => { timers.delete(n); t.f(); }),
    focused: () => focused,
  };
}
const MSG = { type: 'focus-command' };

test('A message that arrives while the button is down waits for the release, and is not lost', () => {
  const p = page();
  p.doc('mousedown');
  p.host(MSG);
  p.host(MSG);
  assert.equal(p.focused(), 0, 'nothing changes under the press');
  p.doc('mouseup');
  assert.equal(p.focused(), 0, 'nor before the click, which comes right after the release');
  p.wait(0);
  assert.equal(p.focused(), 2, 'both are handled after the click');
  p.host(MSG);
  assert.equal(p.focused(), 3, 'with nothing pressed a message is handled at once');
});

test('A long press, a drag and a window that loses the pointer do not hold the page', () => {
  for (const [name, go] of [
    ['a long press', (p: ReturnType<typeof page>) => p.wait(800)],
    ['a drag', (p: ReturnType<typeof page>) => p.doc('dragstart')],
    ['the window loses the pointer', (p: ReturnType<typeof page>) => p.win('blur')],
  ] as const) {
    const p = page();
    p.doc('mousedown');
    p.host(MSG);
    assert.equal(p.focused(), 0, name);
    go(p);
    assert.equal(p.focused(), 1, name);
    p.host(MSG);
    assert.equal(p.focused(), 2, `${name}: and the next one at once`);
  }
});

test('When the editor shows the page after the command, the command box takes the focus back; a press or a key of the person ends that', () => {
  const p = page();
  p.win('focus');
  assert.equal(p.focused(), 0, 'a page that gets the focus by itself leaves it where it is');
  p.host(MSG);
  p.win('focus');
  assert.equal(p.focused(), 2, 'the focus that comes after the command goes to the box');
  for (const act of ['mousedown', 'keydown']) {
    const q = page();
    q.host(MSG);
    q.doc(act);
    q.win('focus');
    assert.equal(q.focused(), 1, `after a ${act} the page keeps what the person chose`);
  }
});
