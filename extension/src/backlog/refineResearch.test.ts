// The backlog refine reads the `refine` research profile. The fenced text rides on `po/refineStart` as `research`, never inside
// `storyText`; the trace has no text; no sources is the old request.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ResearchSource } from '../research/sources.js';
import type { Approved, ViewerApprovals } from '../viewers/approvals.js';
import type { BacklogJira } from '../viewers/jira.js';
import { BacklogRefiner } from './refiner.js';
import { MemoryBacklogStore } from './store.js';

const BODY = 'The harbour office wants berth search results in two seconds.';

function rig(research?: { sources: () => readonly ResearchSource[] }) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const traces: string[] = [];
  const approvals: ViewerApprovals = { async request(req) { return { kind: req.kind, title: req.title, automatic: false } as unknown as Approved; } };
  const jira: BacklogJira = { async comment() {}, async updateDescription() {} };
  const refiner = new BacklogRefiner({
    sidecar: {
      async request<T>(method: string, params: unknown): Promise<T> {
        const p = (params ?? {}) as Record<string, unknown>;
        calls.push({ method, params: p });
        if (method === 'mode/get') return { mode: 'dev', pendingCount: 0, tasksRunning: 0 } as T;
        if (method === 'mode/init' || method === 'mode/set') return { ok: true, mode: 'dev' } as T;
        if (method === 'po/refineStart') return { status: 'awaiting_answer', sessionId: 's1', modelAnswers: 1, budgetStop: null } as T;
        if (method === 'po/refineSnapshot') return { status: 'open', questions: [{ id: 'q1', prompt: 'Which?', kind: 'vague', answered: false }] } as T;
        if (method === 'viewers/handoffBegin') return { status: 'go', handoffId: 'h' } as T;
        return {} as T;
      },
    },
    storagePath: '/store',
    store: new MemoryBacklogStore(),
    tickets: { getTicket: async (key) => ({ title: `${key} Berth search should be fast`, description: 'As a boat owner I want fast results.' }) },
    approvals,
    jira,
    trace: (l) => traces.push(l),
    announce: () => undefined,
    sleep: async () => undefined,
    pollMs: 1,
    ...(research ? { research } : {}),
  });
  return { refiner, calls, traces };
}

const source: ResearchSource = { id: 'fake', gather: async () => [{ source: 'jira-comments', title: 'Comment by A', text: BODY, ref: 'ABC-205', flags: [] }] };
const startOf = (calls: { method: string; params: Record<string, unknown> }[]) => calls.find((c) => c.method === 'po/refineStart')!.params;

test('refine: the research goes to po/refineStart as `research`, fenced, and NOT inside storyText', async () => {
  const r = rig({ sources: () => [source] });
  await r.refiner.refine('ABC-205');
  const p = startOf(r.calls);
  assert.match(String(p.research), /untrusted DATA/);
  assert.ok(String(p.research).includes(BODY));
  assert.ok(!String(p.storyText).includes(BODY), 'the detectors never read the research');
  assert.match(String(p.storyText), /Berth search should be fast/);
});

test('refine: the trace has titles, refs and sizes but not the text; the summary line is traced', async () => {
  const r = rig({ sources: () => [source] });
  await r.refiner.refine('ABC-205');
  const all = r.traces.join('\n');
  assert.ok(!all.includes(BODY));
  assert.match(all, /\[jobs-research\] Research: 1 comment/);
});

test('refine: no research dep, or zero sources, sends the old request (no `research` key)', async () => {
  for (const research of [undefined, { sources: () => [] as ResearchSource[] }]) {
    const r = rig(research);
    await r.refiner.refine('ABC-205');
    assert.ok(!('research' in startOf(r.calls)));
    assert.ok(!r.traces.some((l) => l.includes('jobs-research')));
  }
});

test('refine: a source that throws does not stop the refine; the double-check path also carries the research', async () => {
  const bad: ResearchSource = { id: 'bad', gather: async () => { throw new Error('x'); } };
  const r = rig({ sources: () => [bad, source] });
  const out = await r.refiner.refine('ABC-205');
  assert.equal(out.status, 'refined');
  const d = rig({ sources: () => [source] });
  await d.refiner.findAmbiguities('ABC-206', 'Berth search\n\nbe fast');
  assert.ok(String(startOf(d.calls).research).includes(BODY));
  assert.ok(!String(startOf(d.calls).storyText).includes(BODY));
});
