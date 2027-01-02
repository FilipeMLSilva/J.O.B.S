// The two question windows answer by a bare number key. Their real page script runs here against a small document: what a key sends, and what it must leave alone.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { buildDecideHtml } from '../decide/webviewHtml.js';
import { buildQuestionHtml } from '../po/webviewHtml.js';

interface Key { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; repeat?: boolean; target?: unknown }

function open(html: string, message: unknown) {
  const sent: { type: string; answer?: { kind: string; option?: number } }[] = [];
  let focused = '';
  let keydown: ((e: unknown) => void) | undefined;
  let onMessage: ((e: unknown) => void) | undefined;
  const element = (id: string): object =>
    new Proxy({ value: '', dataset: {}, hidden: false } as Record<string, unknown>, {
      get: (o, k) => (k in o ? o[k as string] : k === 'focus' ? () => (focused = id) : k === 'querySelectorAll' ? () => [] : k === 'querySelector' ? () => null : () => undefined),
    });
  const ctx: Record<string, unknown> = {
    document: {
      getElementById: element, querySelectorAll: () => [], querySelector: () => null, body: element('body'), documentElement: element('html'), activeElement: null,
      addEventListener: (t: string, h: (e: unknown) => void) => void (t === 'keydown' && (keydown = h)),
    },
    acquireVsCodeApi: () => ({ postMessage: (m: never) => void sent.push(m) }),
    setTimeout: () => 0, clearTimeout: () => undefined,
  };
  ctx['window'] = { addEventListener: (t: string, h: (e: unknown) => void) => void (t === 'message' && (onMessage = h)) };
  const script = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s!.includes('ev.key'))!;
  vm.runInNewContext(script, ctx);
  onMessage!({ data: message });
  return {
    press(k: Key) {
      sent.length = 0;
      focused = '';
      let stopped = false;
      keydown!({ ctrlKey: false, metaKey: false, altKey: false, repeat: false, target: { tagName: 'BODY' }, preventDefault: () => (stopped = true), ...k });
      return { answers: sent.filter((m) => m.type === 'answer').map((m) => m.answer!.option), focused, stopped };
    },
  };
}

const options = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `Option ${i + 1}`, confidence: 0.5 }));
const windows = {
  'the decision window': () => open(buildDecideHtml(), { type: 'state', items: [{ id: 'd1', payload: { prompt: 'Which?', question: 'Which?', context: 'c', options: options(3) } }] }),
  'the story questions': () => open(buildQuestionHtml(), { type: 'question', question: { id: 'q1', prompt: 'Which?', context: 'c', options: options(3) }, progress: { answered: 1, total: 4 } }),
};

for (const [name, make] of Object.entries(windows)) {
  test(`${name}: 1, 2 and 3 pick that choice; a number with no choice sends nothing`, () => {
    const w = make();
    for (const n of [1, 2, 3]) assert.deepEqual([...w.press({ key: String(n) }).answers], [n]);
    for (const key of ['0', '5', '9', 'Enter']) assert.deepEqual([...w.press({ key }).answers], [], key);
    assert.deepEqual([...w.press({ key: '1', target: { tagName: 'INPUT' } }).answers], [], 'a digit typed in a field is text');
  });

  test(`${name}: an editor shortcut (Ctrl+1, Alt+1, Cmd+1, Ctrl+O) and a key held down answer nothing`, () => {
    const w = make();
    for (const k of [{ key: '1', ctrlKey: true }, { key: '1', metaKey: true }, { key: '1', altKey: true }, { key: '1', repeat: true }]) assert.deepEqual([...w.press(k).answers], [], JSON.stringify(k));
    assert.deepEqual(w.press({ key: 'o', ctrlKey: true }), { answers: [], focused: '', stopped: false });
  });

  test(`${name}: 4 and O go to "Other" and are not typed into it`, () => {
    const w = make();
    for (const key of ['4', 'o', 'O']) {
      const r = w.press({ key });
      assert.match(r.focused, /^other/, key);
      assert.equal(r.stopped, true, `${key} would be typed into the box`);
    }
  });
}
