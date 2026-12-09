// polish: the PO hand-off while a decision is pending. It QUEUES (says what it waits for, continues by itself once the
// decision is answered), whichever ticket the decision belongs to, because the mode lock is global. Nothing is asked or written
// while it waits.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fromConfirm } from './approvals.js';
import { PoHandoff, queuedMessage, type TicketDraft } from './handoff.js';
import type { ViewerJira } from './jira.js';

const DRAFT: TicketDraft = { title: 'Emit metrics', story: 'As a dev, I want metrics.', criteria: ['a counter exists'] };
const PENDING = [{ id: 'd-1', ticketId: 'ABC-7', payload: { question: 'Where should the limiter live?' } }];

function rig(opts: { pendingPolls: number }) {
  const log: string[] = [];
  let polls = 0;
  const sidecar = {
    async request<T>(method: string, params: unknown): Promise<T> {
      if (method === 'mode/get') {
        polls += 1;
        log.push(`list(${polls})`);
        return { pendingCount: polls <= opts.pendingPolls ? 1 : 0 } as T;
      }
      if (method === 'decision/list') return { pending: PENDING } as T;
      if (method === 'mode/init') return { mode: 'dev' } as T;
      if (method === 'mode/set') {
        log.push(`mode:${(params as { mode: string }).mode}${(params as { byPerson?: boolean }).byPerson ? ' byPerson' : ''}`);
        return { ok: true, mode: (params as { mode: string }).mode } as T;
      }
      if (method === 'viewers/handoffBegin') return { status: 'go', handoffId: 'ho-1' } as T;
      return {} as T;
    },
  };
  const jira: ViewerJira = { transitions: async () => [], assign: async () => undefined, transition: async () => undefined, create: async () => (log.push('create'), 'ABC-900') };
  const approvals = fromConfirm({ confirm: async () => (log.push('approval'), true), autoConfirmTicket: () => false });
  let clock = 0;
  const said: string[] = [];
  const handoff = new PoHandoff({
    sidecar,
    storagePath: 's',
    approvals,
    jira,
    trace: () => undefined,
    onQueued: (m) => said.push(m),
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    pollMs: 1000,
    maxWaitMs: 5000,
  });
  return { handoff, log, said };
}

test('queued: says what it waits for, asks nothing while it waits, and continues by itself once the decision is answered', async () => {
  const r = rig({ pendingPolls: 3 });
  const out = await r.handoff.createTicket('ABC', DRAFT);
  assert.deepEqual(out, { status: 'created', key: 'ABC-900' });
  assert.deepEqual(r.said, ['Create ticket is waiting for: ABC-7: Where should the limiter live?, answer it and this continues.']);
  // The approval and the mode switch come only after the last "still pending" reading.
  assert.deepEqual(r.log.slice(0, 5), ['list(1)', 'list(2)', 'list(3)', 'list(4)', 'approval']);
  assert.deepEqual(r.log.slice(5), ['mode:po', 'create', 'mode:dev']);
});

test('nothing pending: no wait, no message', async () => {
  const r = rig({ pendingPolls: 0 });
  assert.equal((await r.handoff.createTicket('ABC', DRAFT)).status, 'created');
  assert.deepEqual(r.said, []);
});

test('a decision of ANOTHER ticket queues too (the mode lock is global): the hand-off never proceeds around it', async () => {
  const r = rig({ pendingPolls: 1 });
  await r.handoff.createTicket('ABC', DRAFT);
  assert.equal(r.said.length, 1);
  assert.ok(r.log.indexOf('approval') > r.log.indexOf('list(2)'));
});

test('never answered: gives up after the bounded wait, writes nothing, asks nothing, leaves the mode alone', async () => {
  const r = rig({ pendingPolls: 999 });
  const out = await r.handoff.createTicket('ABC', DRAFT);
  assert.equal(out.status, 'queued');
  assert.match(out.status === 'queued' ? out.message : '', /Still waiting for: ABC-7: Where should the limiter live\?, answer it and this continues\. Nothing was written/);
  assert.ok(!r.log.some((l) => l === 'approval' || l === 'create' || l.startsWith('mode:')));
});

test('queuedMessage: counts the rest and falls back to the id', () => {
  assert.equal(queuedMessage([{ id: 'x1' }]), 'waiting for: x1, answer it and this continues.');
  assert.match(queuedMessage([...PENDING, { id: 'd-2' }]), /\(and 1 more\), answer it/);
});

test('ByPerson (Promote\'s "Create new one"): no wait for pending decisions, and both mode switches carry byPerson', async () => {
  const r = rig({ pendingPolls: 999 });
  const out = await r.handoff.createTicket('ABC', DRAFT, { byPerson: true });
  assert.deepEqual(out, { status: 'created', key: 'ABC-900' });
  assert.deepEqual(r.log, ['approval', 'mode:po byPerson', 'create', 'mode:dev byPerson']);
  assert.deepEqual(r.said, []);
});
