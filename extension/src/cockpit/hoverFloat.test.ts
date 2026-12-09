// Caveat 7: the hover float widens a row and holds while the pointer stays on the row, whatever part of it the pointer moves over.
// The page script runs against a small fake DOM: only what the hover code touches is real.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as vm from 'node:vm';
import { SCRIPT } from './render.js';

type Handler = (e: Record<string, unknown>) => void;
class El {
  classList: Set<string> & { add(c: string): void };
  style: Record<string, string> = {};
  parent: El | undefined;
  children: El[] = [];
  listeners = new Map<string, Handler[]>();
  constructor(classes: string[] = [], private readonly natural = 300) {
    this.classList = new Set(classes) as Set<string> & { add(c: string): void };
  }
  append(c: El): El {
    c.parent = this;
    this.children.push(c);
    return c;
  }
  appendChild(c: El): El {
    return this.append(c);
  }
  contains(x: unknown): boolean {
    for (let e = x as El | undefined; e; e = e.parent) if (e === this) return true;
    return false;
  }
  closest(sel: string): El | null {
    if (sel !== '.list .row') return null;
    for (let e: El | undefined = this; e; e = e.parent) if (e.classList.has('row')) {
      for (let a = e.parent; a; a = a.parent) if (a.classList.has('list')) return e;
      return null;
    }
    return null;
  }
  getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    return { left: 10, top: 10, width: this.style.width === 'max-content' ? 600 : this.natural, height: 30 };
  }
  cloneNode(): El {
    return new El([...this.classList], this.natural);
  }
  remove(): void {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = undefined;
  }
  removeAttribute(): void {}
  setAttribute(): void {}
  addEventListener(t: string, h: Handler): void {
    this.listeners.set(t, [...(this.listeners.get(t) ?? []), h]);
  }
  querySelector(): El {
    return new El();
  }
  querySelectorAll(): El[] {
    return [];
  }
  get offsetWidth(): number {
    return 0;
  }
  focus(): void {}
}

function page() {
  const docListeners = new Map<string, Handler[]>();
  const body = new El(['body']);
  const list = body.append(new El(['list']));
  const row = list.append(new El(['row']));
  const key = row.append(new El(['key']));
  const title = row.append(new El(['title']));
  const outside = body.append(new El(['other']));
  const timers: (() => void)[] = [];
  const document = {
    body,
    activeElement: null,
    addEventListener: (t: string, h: Handler) => docListeners.set(t, [...(docListeners.get(t) ?? []), h]),
    querySelector: () => new El(),
    querySelectorAll: () => [],
    getElementById: () => new El(),
  };
  const ctx = vm.createContext({
    document,
    window: { innerWidth: 1600, addEventListener: () => undefined },
    matchMedia: () => ({ matches: false }),
    acquireVsCodeApi: () => ({ postMessage: () => undefined, getState: () => undefined, setState: () => undefined }),
    setTimeout: (f: () => void) => (timers.push(f), timers.length),
    clearTimeout: (id: number) => {
      if (id) timers[id - 1] = () => undefined;
    },
    requestAnimationFrame: (f: () => void) => f(),
    setInterval: () => 0,
    clearInterval: () => undefined,
    console,
  });
  vm.runInContext(SCRIPT, ctx);
  const fire = (type: string, target: El, relatedTarget?: El) => (docListeners.get(type) ?? []).forEach((h) => h({ type, target, relatedTarget }));
  const float = () => body.children.find((c) => c.classList.has('rowfloat'));
  const flush = () => timers.splice(0).forEach((f) => f());
  return { row, key, title, outside, fire, float, flush };
}

test('Caveat 7: moving between the parts of a hovered row keeps it wide; leaving the row lets it go', () => {
  const p = page();
  p.fire('mouseover', p.key);
  assert.ok(p.float(), 'hovering a row floats a copy of it');
  assert.equal(p.float()!.style.width, '600px', 'widened to its natural width');
  // key -> title: one mouseout (from the key) and one mouseover (on the title), both inside the same row.
  p.fire('mouseout', p.key, p.title);
  p.fire('mouseover', p.title);
  p.flush();
  assert.equal(p.float()?.style.width, '600px', 'still wide: the pointer never left the row');
  // Off the row: it narrows and goes.
  p.fire('mouseout', p.title, p.outside);
  assert.equal(p.float()?.style.width, '300px');
  p.flush();
  assert.equal(p.float(), undefined);
});

test('Caveat 7: back onto the row before the float is dropped, it widens again instead of staying narrow', () => {
  const p = page();
  p.fire('mouseover', p.key);
  p.fire('mouseout', p.key, p.outside);
  assert.equal(p.float()?.style.width, '300px');
  p.fire('mouseover', p.key);
  p.flush();
  assert.equal(p.float()?.style.width, '600px');
});
