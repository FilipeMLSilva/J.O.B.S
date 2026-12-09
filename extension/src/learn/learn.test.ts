import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LearnController, type Choice, type LearnUi } from './controller.js';
import { observeSidecar, UsageRecorder, type LearnSidecar } from './usage.js';

type Call = { method: string; params: unknown };

function fakeSidecar(answers: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const sidecar: LearnSidecar = {
    request: async <T>(method: string, params: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === 'mode/get') return { mode: 'dev' } as T;
      return (answers[method] ?? { ok: true }) as T;
    },
  };
  return { sidecar, calls };
}

const host = (enabled = true) => ({ enabled: () => enabled, repo: () => '/work/some-repo', now: () => 42 });

test('a tool trace line becomes one learn/record with mode, repo and kind, and nothing else', async () => {
  const { sidecar, calls } = fakeSidecar();
  const r = new UsageRecorder(sidecar, '/store', host());
  await r.noteToolTrace('[jobs-lmtools] jobs_reviewDraft ok');
  const rec = calls.find((c) => c.method === 'learn/record')!;
  assert.deepEqual(rec.params, {
    tool: 'jobs_reviewDraft',
    mode: 'dev',
    repo: '/work/some-repo',
    kind: 'pr_review',
    outcome: 'ok',
    correction: undefined,
    at: 42,
  });
  assert.equal(calls[0]!.method, 'learn/init');
});

test('lines that are not tool traces, and ignored commands, record nothing', async () => {
  const { sidecar, calls } = fakeSidecar();
  const r = new UsageRecorder(sidecar, '/store', host());
  await r.noteToolTrace('something else');
  await r.noteCommand('other.command');
  await r.noteCommand('jobs.learnedPreferences');
  assert.equal(calls.length, 0);
});

test('jobs.learn.enabled off: nothing is sent at all', async () => {
  const { sidecar, calls } = fakeSidecar();
  const r = new UsageRecorder(sidecar, '/store', host(false));
  await r.noteToolTrace('[jobs-lmtools] jobs_inbox ok');
  await r.noteCommand('jobs.openInbox');
  assert.equal(calls.length, 0);
});

test('a failing sidecar never throws out of the recorder', async () => {
  const sidecar: LearnSidecar = { request: async () => { throw new Error('down'); } };
  const r = new UsageRecorder(sidecar, '/store', host());
  await r.noteToolTrace('[jobs-lmtools] jobs_inbox ok');
});

test('corrections are seen on sidecar traffic: undo, Other answer, Discard', async () => {
  const { sidecar, calls } = fakeSidecar({
    'decision/list': { pending: [{ id: 'd1', payload: { options: [{ label: 'Post it' }, { label: 'Hold' }, { label: 'Discard' }] } }] },
  });
  const r = new UsageRecorder(sidecar, '/store', host());
  observeSidecar(sidecar, r);
  await sidecar.request('decision/list', {});
  await sidecar.request('decision/answer', { id: 'd1', answer: { kind: 'chosen', option: 3, why: 'secret reason text' } });
  await sidecar.request('decision/answer', { id: 'd9', answer: { kind: 'other', text: 'acme internal text', why: null } });
  await sidecar.request('decision/undoLast', {});
  await new Promise((res) => setTimeout(res, 20));
  const recs = calls.filter((c) => c.method === 'learn/record').map((c) => c.params as { correction: string });
  assert.deepEqual(recs.map((x) => x.correction).sort(), ['other_answer', 'rejected_draft', 'undo']);
  assert.ok(!JSON.stringify(recs).includes('secret reason text') && !JSON.stringify(recs).includes('acme internal text'));
});

function ui(script: { pick?: unknown[]; pickMany?: unknown[][]; input?: string[] }) {
  const log: string[] = [];
  const u: LearnUi = {
    pick: async <T>(_t: string, items: Choice<T>[]) => {
      const next = script.pick?.shift();
      return typeof next === 'function' ? (next as (i: Choice<T>[]) => T)(items) : (next as T | undefined);
    },
    pickMany: async <T>(_t: string, items: Choice<T>[]) => {
      const next = script.pickMany?.shift();
      return next as T[] | undefined ?? (items.length ? undefined : []);
    },
    input: async () => script.input?.shift(),
    info: (m) => void log.push(m),
    warn: (m) => void log.push(`WARN ${m}`),
  };
  return { u, log };
}

const env = { globalFile: async () => '/g/jobs.instructions.md', repoPaths: () => ['/r'], enabled: () => true };

test('not enough data: says so and writes nothing', async () => {
  const { sidecar, calls } = fakeSidecar({ 'learn/analyze': { status: 'not_enough_data', message: 'Not enough data yet: 2 uses.', paused: false, proposals: [] } });
  const { u, log } = ui({});
  const n = await new LearnController(sidecar, '/store', u, env).reviewProposals();
  assert.equal(n, 0);
  assert.deepEqual(log, ['Not enough data yet: 2 uses.']);
  assert.ok(!calls.some((c) => c.method === 'learn/approve'));
});

test('dismissing the approval pick writes nothing; confirming approves exactly the picked ids', async () => {
  const proposal = (id: string) => ({ id, scope: 'mode', mode: 'po', repoNumber: null, kind: 'story_check', tool: 'jobs_storyCheck', text: `rule ${id}`, count: 6, days: 3, negative: 0 });
  const answers = {
    'learn/analyze': { status: 'ready', message: '', paused: false, proposals: [proposal('a'), proposal('b')] },
    'learn/approve': { added: ['b'], sync: { written: ['global instructions file'], conflicts: [], notes: [], unresolvedRepos: [] } },
  };
  let h = fakeSidecar(answers);
  let s = ui({ pickMany: [undefined as never] });
  await new LearnController(h.sidecar, '/store', s.u, env).reviewProposals();
  assert.ok(!h.calls.some((c) => c.method === 'learn/approve'), '0 rules written without approval');

  h = fakeSidecar(answers);
  s = ui({ pickMany: [['b']] });
  await new LearnController(h.sidecar, '/store', s.u, env).reviewProposals();
  const call = h.calls.find((c) => c.method === 'learn/approve')!;
  assert.deepEqual(call.params, { ids: ['b'], approved: true, globalFile: '/g/jobs.instructions.md', repoPaths: ['/r'] });
});

test('the menu lists rules and removes or edits one, and can pause learning', async () => {
  const rule = { id: 'r1', scope: 'mode', mode: 'po', repoNumber: null, text: 'In PO mode, use X.', edited: false };
  const answers = { 'learn/list': { paused: false, rules: [rule], removedCount: 0 }, 'learn/remove': { sync: { written: ['global instructions file'], conflicts: [], notes: [], unresolvedRepos: [] } } };
  const h = fakeSidecar(answers);
  const s = ui({
    pick: [
      (items: Choice<{ do: string }>[]) => items[0]!.value, // the rule
      'remove', // its menu
      (items: Choice<{ do: string; paused?: boolean }>[]) => items.find((i) => i.value.do === 'pause')!.value, // pause
      undefined, // leave
    ],
  });
  await new LearnController(h.sidecar, '/store', s.u, env).manage();
  assert.ok(h.calls.some((c) => c.method === 'learn/remove' && (c.params as { id: string }).id === 'r1'));
  assert.ok(h.calls.some((c) => c.method === 'learn/pause' && (c.params as { paused: boolean }).paused === true));
});
