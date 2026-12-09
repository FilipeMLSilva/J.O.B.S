import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeChoice, isAutoModel, pickConcrete } from './modelChoice.js';

const auto = { id: 'copilot-auto', family: 'auto', name: 'Auto' };
const gpt = { id: 'gpt-4o-id', family: 'gpt-4o', name: 'GPT-4o' };
const claude = { id: 'claude-sonnet-id', family: 'claude-sonnet', name: 'Claude Sonnet' };

test('isAutoModel recognises the router by id, family or name only', () => {
  assert.equal(isAutoModel(auto), true);
  assert.equal(isAutoModel({ id: 'auto' }), true);
  assert.equal(isAutoModel(gpt), false);
  assert.equal(isAutoModel({ id: 'automation-model', name: 'Automaton' }), false);
});

test('Auto -> the jobs.chat.model setting (by id, family or name)', () => {
  for (const configured of ['claude-sonnet', 'claude-sonnet-id', 'claude sonnet']) {
    const r = pickConcrete([auto, gpt, claude], { configured, remembered: 'gpt-4o-id' });
    assert.equal(r?.model, claude);
    assert.equal(r?.source, 'setting');
  }
});

test('Auto -> the remembered model when the setting is empty or names nothing available', () => {
  assert.deepEqual(pickConcrete([auto, gpt, claude], { configured: '', remembered: 'claude-sonnet-id' }), { model: claude, source: 'remembered' });
  assert.equal(pickConcrete([auto, gpt, claude], { configured: 'nope', remembered: 'gpt-4o-id' })?.source, 'remembered');
});

test('Auto -> the first available concrete model; the router itself is never picked; none means undefined', () => {
  assert.deepEqual(pickConcrete([auto, gpt, claude], {}), { model: gpt, source: 'first' });
  assert.equal(pickConcrete([auto], {}), undefined);
});

test('the note names the model and why', () => {
  assert.match(describeChoice('setting', 'GPT-4o'), /GPT-4o.*jobs\.chat\.model/);
});
