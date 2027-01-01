// The tolerant source check (testWired.ts): it must survive every way of writing the same thing, and fail when a part is gone.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import './testEnv.js';
import { assertWired, notWired } from './testWired.js';

const src = "const save = (d) => { const k = keyOf(d); if (k) post({ type: 'act', act: 'po-draft', id: k }); };";
const names = ['keyOf', 'post', 'po-draft'];

test('a rename, a reformat or one more argument is still the same connection', () => {
  assertWired(src, names);
  assertWired("function save(details) {\n  const key = keyOf(details, true);\n  if (!key) return;\n  post({\n    act: 'po-draft',\n    type: 'act',\n  });\n}", names);
});

test('a part that is gone, renamed, or left only in a comment fails and is named', () => {
  assert.deepEqual(notWired(src.replace("'po-draft'", "'po-other'"), names), ['po-draft']);
  assert.deepEqual(notWired(src.replace('keyOf(', 'keyOfRow('), names), ['keyOf']);
  assert.deepEqual(notWired(`${src.replace('keyOf(d)', 'd.key')} // keyOf`, names), ['keyOf']);
  assert.throws(() => assertWired('', names, 'the draft is saved'), /the draft is saved .*keyOf/);
});

test('parts that all exist but far from each other are not a connection', () => {
  assert.deepEqual(notWired(`keyOf(d);${' '.repeat(5_000)}post('po-draft')`, names), []);
});

test('an address in text is not taken for a comment', () => {
  assertWired("open('https://example.com/a'); after();", ['open', 'https://example.com/a', 'after']);
});
