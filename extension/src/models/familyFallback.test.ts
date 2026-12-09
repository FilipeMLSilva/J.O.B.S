// A role whose default model is not listed falls back to the newest OLDER version of the SAME family, read from the live list, and says so (never silently).
// Past the family each role keeps its end behaviour: the template (summarize), the deterministic path (light), Sonnet 5.5 (plan), ask (development).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_MODELS, ProbeBook, chainFor, olderSameFamily, parseModel, type ModelInfo, type ModelRole } from './roles.js';
import { DevelopmentModelMissingError, ModelUnavailableError, RoutedLmProvider, displayModel, type LmModelHandle } from './routing.js';
import type { ResilienceEvent } from '../resilience/report.js';

function rig(listed: ModelInfo[], userWanted?: Partial<Record<ModelRole, string>>) {
  const sent: string[] = [];
  const warns: string[] = [];
  const logs: string[] = [];
  const reports: ResilienceEvent[] = [];
  const asked: { wanted: string }[] = [];
  const handle = (m: ModelInfo): LmModelHandle => ({ ...m, send: async () => (sent.push(m.id), `from ${m.id}`) });
  const provider = new RoutedLmProvider({
    lm: { list: async () => listed.map(handle), pick: async () => undefined },
    settings: { wanted: (role) => userWanted?.[role] },
    decide: { askMissing: async (info) => (asked.push(info), 'stop') },
    book: new ProbeBook(),
    log: (m) => logs.push(m),
    warnOnce: (_k, m) => warns.push(m),
    report: { report: (e) => void reports.push(e) },
  });
  return { provider, sent, warns, logs, reports, asked };
}

const m = (id: string, name: string): ModelInfo => ({ id, family: id, name });

test('the family and version are read from the id or name, with no table of families', () => {
  assert.deepEqual(parseModel('claude-haiku-4.5'), { family: 'haiku', version: [4, 5] });
  assert.deepEqual(parseModel({ id: 'opaque-id', name: 'Claude Sonnet 5' }), { family: 'sonnet', version: [5] });
  assert.deepEqual(parseModel('grok-4.7-fast'), { family: 'grok', version: [4, 7] });
  assert.equal(parseModel('copilot-auto'), undefined);
});

test('older versions of the same family only, newest first, from the live list', () => {
  const list = [m('claude-haiku-4.5', 'Claude Haiku 4.5'), m('claude-haiku-3.5', 'Claude Haiku 3.5'), m('claude-haiku-5.5', 'Claude Haiku 5.5'), m('claude-sonnet-5', 'Claude Sonnet 5'), m('claude-haiku-6', 'Claude Haiku 6')];
  assert.deepEqual(olderSameFamily(list, 'claude-haiku-5.5'), ['claude-haiku-4.5', 'claude-haiku-3.5']);
  assert.deepEqual(olderSameFamily(list, 'claude-sonnet-5.5'), ['claude-sonnet-5']);
  assert.deepEqual(chainFor('light', 'claude-haiku-5.5', list), ['claude-haiku-5.5', 'claude-haiku-4.5', 'claude-haiku-3.5']);
});

test('displayModel reads like a person would say it', () => {
  assert.equal(displayModel('claude-sonnet-5.5'), 'Sonnet 5.5');
});

const CASES: { role: ModelRole; listed: ModelInfo[]; used: string; note: string }[] = [
  { role: 'summarize', listed: [m('claude-haiku-4.5', 'Claude Haiku 4.5'), m('claude-haiku-3.5', 'Claude Haiku 3.5')], used: 'claude-haiku-4.5', note: "Haiku 5.5 isn't available: using Haiku 4.5 for summarize." },
  { role: 'light', listed: [m('claude-haiku-4.5', 'Claude Haiku 4.5')], used: 'claude-haiku-4.5', note: "Haiku 5.5 isn't available: using Haiku 4.5 for light." },
  { role: 'development', listed: [m('claude-sonnet-4', 'Claude Sonnet 4'), m('claude-sonnet-5', 'Claude Sonnet 5')], used: 'claude-sonnet-5', note: "Sonnet 5.5 isn't available: using Sonnet 5 for development." },
  { role: 'plan', listed: [m('claude-opus-4.1', 'Claude Opus 4.1'), m('claude-sonnet-5.5', 'Claude Sonnet 5.5')], used: 'claude-opus-4.1', note: "Opus 5.5 isn't available: using Opus 4.1 for plan." },
];

for (const c of CASES) {
  test(`${c.role}: ${DEFAULT_MODELS[c.role]} missing -> the newest older version of its family, with a notice`, async () => {
    const r = rig(c.listed);
    const [probe] = await r.provider.probeAll([c.role]);
    assert.equal(probe!.resolved?.id, c.used);
    assert.equal(probe!.status, 'fell-back');
    assert.deepEqual(r.warns, [`J.O.B.S: ${c.note}`]);
    assert.ok(r.logs.some((l) => l.includes(c.note)));
    assert.ok(r.reports.some((e) => e.kind === 'model_fallback' && e.outcome === 'fell-back' && e.stage === c.role));
    // The call itself uses it, with no question asked and no second notice.
    const out = await r.provider.requestCompletion({ prompt: 'p', modelRole: c.role, model: DEFAULT_MODELS[c.role], modelSource: 'default' });
    assert.equal(out.text, `from ${c.used}`);
    assert.equal(r.asked.length, 0);
    assert.equal(r.warns.length, 1, 'said once');
  });
}

test('development never leaves the Sonnet family: with none listed the person is asked, as before', async () => {
  const r = rig([m('claude-haiku-4.5', 'Claude Haiku 4.5'), m('claude-opus-5', 'Claude Opus 5')]);
  await assert.rejects(() => r.provider.requestCompletion({ prompt: 'p', modelRole: 'development', model: DEFAULT_MODELS.development, modelSource: 'default' }), DevelopmentModelMissingError);
  assert.equal(r.asked.length, 1);
  assert.equal(r.sent.length, 0);
  assert.deepEqual(r.warns, []);
});

test('summarize and light with no Haiku at all fail so the caller uses the template or the deterministic path', async () => {
  for (const role of ['summarize', 'light'] as const) {
    const r = rig([m('grok-4.7', 'Grok 4.7'), m('claude-sonnet-5.5', 'Claude Sonnet 5.5')]);
    await assert.rejects(() => r.provider.requestCompletion({ prompt: 'p', modelRole: role, model: DEFAULT_MODELS[role], modelSource: 'default' }), ModelUnavailableError);
    assert.equal(r.sent.length, 0);
  }
});

test('plan with no Opus at all falls to Sonnet 5.5, its last resort, and says so', async () => {
  const r = rig([m('claude-sonnet-5.5', 'Claude Sonnet 5.5')]);
  const [probe] = await r.provider.probeAll(['plan']);
  assert.equal(probe!.resolved?.id, 'claude-sonnet-5.5');
  assert.deepEqual(r.warns, ["J.O.B.S: Opus 5.5 isn't available: using Sonnet 5.5 for plan."]);
});

test('the Haiku 4.5 seed is for the J.O.B.S default only: a name the user typed has no seed', () => {
  assert.deepEqual(chainFor('light', 'claude-haiku-5.5'), ['claude-haiku-5.5', 'claude-haiku-4.5']);
  assert.deepEqual(chainFor('light', 'my-typed-model'), ['my-typed-model']);
  assert.deepEqual(chainFor('summarize', 'claude-haiku-5'), ['claude-haiku-5']);
  assert.deepEqual(chainFor('plan', 'claude-opus-6'), ['claude-opus-6']);
});

test('a user-typed name falls back by the family rule from the probed list, then to the role end behaviour', async () => {
  const typed = { light: 'claude-haiku-5' } as const;
  const some = rig([m('claude-haiku-4.5', 'Claude Haiku 4.5'), m('claude-sonnet-5.5', 'Claude Sonnet 5.5')], typed);
  const out = await some.provider.requestCompletion({ prompt: 'p', modelRole: 'light', model: DEFAULT_MODELS.light, modelSource: 'default' });
  assert.equal(out.text, 'from claude-haiku-4.5');
  assert.deepEqual(some.warns, ["J.O.B.S: Haiku 5 isn't available: using Haiku 4.5 for light."]);
  // No family member at all (a typed name from another family): no seed rescues it, so the light role fails and the caller goes deterministic.
  const none = rig([m('claude-haiku-4.5', 'Claude Haiku 4.5')], { light: 'gemini-3' });
  await assert.rejects(() => none.provider.requestCompletion({ prompt: 'p', modelRole: 'light', model: DEFAULT_MODELS.light, modelSource: 'default' }), ModelUnavailableError);
  assert.equal(none.sent.length, 0);
});

test('One fallback report per missing model, not one per role that wanted it (the notices stay one per role)', async () => {
  const r = rig([m('claude-haiku-4.5', 'Claude Haiku 4.5')]);
  await r.provider.probeAll(['summarize', 'light']); // both want Haiku 5.5
  const fb = r.reports.filter((e) => e.kind === 'model_fallback' && e.outcome === 'fell-back');
  assert.equal(fb.length, 1, 'Haiku 5.5 is written up once');
  assert.equal(r.warns.length, 2, 'each role still gets its own notice');
  // A second probe pass in the same window session writes nothing more.
  await r.provider.probeAll(['summarize', 'light']);
  assert.equal(r.reports.filter((e) => e.kind === 'model_fallback').length, 1);
});

test('A different missing model is still its own report', async () => {
  const r = rig([m('claude-haiku-4.5', 'Claude Haiku 4.5'), m('claude-opus-4.1', 'Claude Opus 4.1')]);
  await r.provider.probeAll(['summarize', 'light', 'plan']);
  const subjects = r.reports.filter((e) => e.kind === 'model_fallback').map((e) => e.subject);
  assert.deepEqual(subjects, ['claude-haiku-5.5', 'claude-opus-5.5']);
});
