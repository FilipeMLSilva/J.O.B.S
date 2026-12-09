import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractJsonObject } from './jsonExtract.js';

test('extractJsonObject finds a bare JSON object', () => {
  assert.equal(extractJsonObject('{"a": 1}'), '{"a": 1}');
});

test('extractJsonObject strips surrounding prose and a code fence', () => {
  const text = 'Sure, here you go:\n```json\n{"a": 1, "b": [1, 2]}\n```\nLet me know if you need more.';
  assert.equal(extractJsonObject(text), '{"a": 1, "b": [1, 2]}');
});

test('extractJsonObject is brace-balanced — a `}` inside a string value does not truncate the match', () => {
  const text = '{"note": "closing brace } inside a string", "ok": true}';
  assert.equal(extractJsonObject(text), text);
});

test('extractJsonObject returns undefined for plain prose with no JSON object', () => {
  assert.equal(extractJsonObject('Sorry, I can\'t help with that.'), undefined);
});

test('extractJsonObject returns undefined for an empty string', () => {
  assert.equal(extractJsonObject(''), undefined);
});
