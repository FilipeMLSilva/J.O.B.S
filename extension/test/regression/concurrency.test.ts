// Concurrency: two runs at once, a decision answered after a sidecar restart (and twice, from two windows), the Inbox poll
// overlapping a manual refresh. Real sidecars and real files where the rule lives there; fakes where the rule lives in the shell.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { DevAgentEngine } from '../../src/devagent/engine';
import { harness } from '../../src/devagent/fakePorts';
import { FakeClock, FakeTimers, ScriptedSidecar } from '../../src/inbox/fakePorts';
import { FakeBoard, FakeFocus, FakeGhApi, MemoryFeedStore, SETTINGS } from '../../src/inbox/feedFakes';
import { FeedEngine } from '../../src/inbox/feedEngine';
import { GhPrFeed } from '../../src/inbox/prFeed';
import { FixedRepoResolver } from '../../src/live/fakePorts';
import { startSidecar, tmpDir, rmDir } from './support';

// ---------------------------------------------------------------------------------------------- two runs at once

test('two developer-agent runs at once: the second is refused, the first is applied once, and a third run afterwards is fine', async () => {
  const proposed = { status: 'proposed', summary: 'Add the limit', plan: [], edits: [{ path: 'src/a.ts', content: 'export const limit = 100;\n' }] };
  const h = harness({ files: { 'src/a.ts': 'export const x = 1;\n' }, answers: { 'devagent/propose': proposed } });
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const inner = h.deps.sidecar.request.bind(h.deps.sidecar);
  h.deps.sidecar.request = (async (method: string, params: unknown) => {
    if (method === 'devagent/propose') await gate;
    return inner(method, params);
  }) as typeof h.deps.sidecar.request;
  const engine = new DevAgentEngine(h.deps);
  const first = engine.run({ task: 'add a limit', files: ['src/a.ts'] });
  await new Promise((r) => setImmediate(r));
  const second = await engine.run({ task: 'add a limit', files: ['src/a.ts'] });
  assert.equal(second.kind, 'refused');
  if (second.kind === 'refused') assert.match(second.reason, /already running/);
  release();
  assert.equal((await first).kind, 'applied');
  assert.equal(h.ws.applied.length, 1, 'the edits were applied once');
  const third = await engine.run({ task: 'again', files: ['src/a.ts'] });
  assert.notEqual(third.kind, 'refused', 'the engine is free again after the first run ends');
});

test('a run that throws frees the engine (the next run is not "already running" forever)', async () => {
  const h = harness({ files: { 'src/a.ts': 'x\n' }, answers: {} });
  const engine = new DevAgentEngine(h.deps);
  const failed = await engine.run({ task: 't', files: ['src/a.ts'] });
  assert.equal(failed.kind, 'error');
  const again = await engine.run({ task: 't', files: ['src/a.ts'] });
  assert.equal(again.kind, 'error', 'it ran (and failed the same way) rather than being refused');
});

// ---------------------------------------------------------------------------------------------- a decision across restarts

interface Raised { status: string; decision?: { id: string; options: unknown[] } }
interface Listed { pending: { id: string; ticketId: string }[] }

test('a decision raised, the sidecar killed, and the decision answered by the NEXT sidecar: it is still pending, answers once, then is gone', async () => {
  const storage = tmpDir('jobs-reg-decision-');
  try {
    const a = await startSidecar(() => ({ text: '' }));
    await a.request('decision/init', { storagePath: storage });
    const raised = await a.request<Raised>('pipeline/runGuarded', { storagePath: storage, ticket_id: 'ABC-7' });
    assert.equal(raised.status, 'awaiting_decision');
    const id = raised.decision!.id;
    a.stop();

    const b = await startSidecar(() => ({ text: '' }));
    try {
      const init = await b.request<{ pendingCount: number }>('decision/init', { storagePath: storage });
      assert.equal(init.pendingCount, 1, 'the decision survived the restart');
      assert.deepEqual((await b.request<Listed>('decision/list', {})).pending.map((p) => p.id), [id]);
      const done = await b.request<{ outcome?: unknown }>('decision/answer', { id, answer: { kind: 'chosen', option: 2, why: null } });
      assert.ok(done);
      assert.deepEqual((await b.request<Listed>('decision/list', {})).pending, []);
      await assert.rejects(b.request('decision/answer', { id, answer: { kind: 'chosen', option: 2, why: null } }), /no pending decision/);
      const ledger = fs.readFileSync(path.join(storage, 'decision-ledger.jsonl'), 'utf8').trim().split('\n');
      assert.equal(ledger.length, 1, 'one answer, one ledger row');
    } finally {
      b.stop();
    }
  } finally {
    rmDir(storage);
  }
});

test('the same decision answered from two windows at once: one answer wins, the other is told it is already answered, and the ledger has one row', async () => {
  const storage = tmpDir('jobs-reg-decision2-');
  const sidecars = [];
  try {
    const a = await startSidecar(() => ({ text: '' }));
    sidecars.push(a);
    await a.request('decision/init', { storagePath: storage });
    const id = (await a.request<Raised>('pipeline/runGuarded', { storagePath: storage, ticket_id: 'ABC-8' })).decision!.id;
    // A second process (the headless CLI, or a second window) opens the same storage and sees the same pending decision.
    const b = await startSidecar(() => ({ text: '' }));
    sidecars.push(b);
    assert.equal((await b.request<{ pendingCount: number }>('decision/init', { storagePath: storage })).pendingCount, 1);
    const answer = { kind: 'chosen', option: 2, why: null };
    const results = await Promise.allSettled([a.request('decision/answer', { id, answer }), b.request('decision/answer', { id, answer })]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, JSON.stringify(results.map((r) => r.status)));
    const ledger = fs.readFileSync(path.join(storage, 'decision-ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(ledger.length, 1, 'a decision is recorded once');
  } finally {
    sidecars.forEach((s) => s.stop());
    rmDir(storage);
  }
});

// ---------------------------------------------------------------------------------------------- Inbox poll versus manual refresh

class GatedSidecar extends ScriptedSidecar {
  release: () => void = () => undefined;
  private readonly gate = new Promise<void>((r) => (this.release = r));
  override async request<T = unknown>(method: string, params: unknown): Promise<T> {
    if (method === 'control/status') await this.gate;
    return super.request<T>(method, params);
  }
}

function feed(opts: { connected: boolean }) {
  const gh = new FakeGhApi();
  const sidecar = new GatedSidecar({ 'control/status': { stopped: false }, 'mode/get': { mode: 'po' }, 'inbox/diff': { events: [], compareNeeded: [], baseline: { prs: false, tickets: false } } });
  const board = new FakeBoard(opts.connected, { tickets: [] });
  const engine = new FeedEngine({
    sidecar,
    degraded: () => undefined,
    repos: new FixedRepoResolver('ghe.example.test/acme/widget-api'),
    prFeed: () => new GhPrFeed(gh, 'ghe.example.test'),
    board,
    store: new MemoryFeedStore(),
    clock: new FakeClock(1_000_000_000),
    timers: new FakeTimers(),
    focus: new FakeFocus(true),
    settings: () => SETTINGS,
  });
  return { engine, sidecar, board };
}

test('two refreshes at once share one poll (no double fetch, one result for both)', async () => {
  const { engine, sidecar, board } = feed({ connected: true });
  const a = engine.refresh({ manual: true });
  const b = engine.refresh({ manual: true });
  await new Promise((r) => setImmediate(r));
  sidecar.release();
  const [va, vb] = await Promise.all([a, b]);
  assert.equal(va, vb);
  assert.equal(board.loads, 1, 'the board was read once');
});

test('a manual refresh that arrives while a background poll is running still gets to connect Jira (it is not swallowed by the poll)', async () => {
  const { engine, sidecar, board } = feed({ connected: false });
  const background = engine.refresh({ manual: false });
  await new Promise((r) => setImmediate(r));
  const manual = engine.refresh({ manual: true });
  await new Promise((r) => setImmediate(r));
  sidecar.release();
  await Promise.all([background, manual]);
  assert.equal(board.loads, 1, 'the manual refresh read the board; the background poll (Jira not connected) did not');
  assert.equal((await manual).errors.board, undefined, 'and the view it returned is the manual poll\'s, with no "not connected" note');
});
