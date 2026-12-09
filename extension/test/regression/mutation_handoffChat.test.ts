// Mutation-killing tests for src/handoff/chat.ts and target.ts (see mutation/REPORT.md for the survivors left, each justified there).
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { makeRig, MemoryTranscripts, type Rig } from '../../src/context/testRig';
import { HandoffBoard } from '../../src/handoff/board';
import { conclusionOf, HandoffThreads, openHandoffChat, parseOpenArgs, renameCommandIn, threadRefOf, type OpenPorts } from '../../src/handoff/chat';
import { targetOf } from '../../src/handoff/target';
import { NO_REPORTS, setResilienceSink } from '../../src/resilience/report';

afterEach(() => setResilienceSink(NO_REPORTS));
const NL = String.fromCharCode(10);

function threads(rig: Rig, transcripts: Rig['transcripts'] | { path(id: string): string; append(id: string, t: string): void } = rig.transcripts) {
  return new HandoffThreads({ store: rig.store, now: () => rig.clock.t, templates: async () => undefined, transcripts, trace: (l) => void rig.trace.push(l) });
}

test('the title is read at the start of the text, with or without spaces around the dash, in any case', () => {
  assert.deepEqual(parseOpenArgs('Review-PR-12'), { role: 'reviewer', key: 'PR-12' });
  assert.deepEqual(parseOpenArgs('Review- PR-12'), { role: 'reviewer', key: 'PR-12' });
  assert.deepEqual(parseOpenArgs('Review -PR-12'), { role: 'reviewer', key: 'PR-12' });
  assert.deepEqual(parseOpenArgs('   review   -   PR-12'), { role: 'reviewer', key: 'PR-12' });
  assert.match(parseOpenArgs('xxReview - PR-12') as string, /Give the title/);
  assert.match(parseOpenArgs('see Review - PR-12') as string, /Give the title/);
});

test('a stamped first turn is found, the first person turn is the one that names the handoff, and it must start with /open', () => {
  assert.deepEqual(threadRefOf({ prompt: 'q', history: [{ role: 'assistant', text: 'opened', handoffId: 'h-1' }] }), { ref: { id: 'h-1' }, opening: false });
  const hist = [{ role: 'assistant' as const, text: 'hello' }, { role: 'user' as const, text: '/open Review - PR-12' }];
  assert.deepEqual(threadRefOf({ prompt: 'q', history: hist }), { ref: { role: 'reviewer', key: 'PR-12' }, opening: false });
  assert.equal(threadRefOf({ prompt: 'q', history: [{ role: 'user', text: 'please /open Review - PR-12' }, { role: 'assistant', text: 'ok' }] }), undefined);
  assert.deepEqual(threadRefOf({ prompt: 'q', history: [{ role: 'user', text: '   /open Review - PR-12   ' }, { role: 'assistant', text: 'ok' }] }), { ref: { role: 'reviewer', key: 'PR-12' }, opening: false });
});

test('every word that counts as a decision does, and a word that merely starts like one does not', () => {
  for (const p of ['approve', 'approved', 'approves', 'my approval', 'go ahead', 'go with it', 'going with B', 'ship it', 'lgtm', 'looks good', 'decide now', 'decided', 'the decision', "let's go", "lets do it", "let's use A", "let's post", "let's ship", 'agree', 'agreed', 'conclude', 'concluded', 'concludes', 'sign off', 'signed off', 'confirm', 'confirmed', 'do it', 'post it', 'merge it']) {
    assert.ok(conclusionOf(p), p);
  }
  assert.equal(conclusionOf('the approver is away'), undefined);
  assert.equal(conclusionOf('/handoff approve this'), undefined, 'a slash command is never a decision');
  assert.equal(conclusionOf('/approve'), undefined);
  assert.equal(conclusionOf('   approve   it  '), 'Decided: approve it');
});

test('a handoff is found by its id first, then by role and key; a role alone or a key alone is not enough to make one', async () => {
  const rig = makeRig();
  const t = threads(rig);
  const a = (await t.open({ role: 'reviewer', key: 'PR-1', goal: 'a/b#1' })) as { id: string; key: string };
  const b = (await t.open({ role: 'dev-writer', key: 'ABC-2' })) as { id: string; key: string };
  assert.equal(((await t.open({ id: b.id, role: 'reviewer', key: 'PR-1' })) as { key: string }).key, 'ABC-2', 'the id wins over a role and key');
  assert.equal(((await t.open({ id: 'h-nope', role: 'reviewer', key: 'PR-1' })) as { id: string }).id, a.id, 'an unknown id falls back to the role and key');
  assert.equal(typeof (await t.open({ role: 'reviewer' })), 'string');
  assert.equal(typeof (await t.open({ key: 'ABC-1' })), 'string');
  assert.equal(rig.store.get().handoffs.length, 2);
});

test('opening names the right handoff, marks only that one with a chat, and traces it', async () => {
  const rig = makeRig();
  const t = threads(rig);
  await t.open({ role: 'reviewer', key: 'PR-1', goal: 'a/b#1' });
  const b = (await t.open({ role: 'dev-writer', key: 'ABC-2' })) as { id: string; markdown: string; context: string };
  const [x, y] = rig.store.get().handoffs;
  assert.equal(x!.chat?.title, 'Review - PR-1');
  assert.equal(y!.chat?.title, 'Dev - ABC-2');
  assert.match(b.markdown, /^\*\*Dev - ABC-2\*\* is open in this chat: the dev-writer handoff on ABC-2/);
  assert.ok(rig.trace.some((l) => /dedicated chat created and opened for dev-writer ABC-2/.test(l)));
  await t.open({ id: b.id });
  assert.ok(rig.trace.some((l) => /dedicated chat opened for dev-writer ABC-2/.test(l)));
});

test('the context and the opening reply are plain blocks, joined by a blank line, with nothing stray when a part is empty', async () => {
  const rig = makeRig();
  const noTail = threads(rig, { path: rig.transcripts.path.bind(rig.transcripts), append: rig.transcripts.append.bind(rig.transcripts) });
  const v = (await noTail.open({ role: 'reviewer', key: 'PR-1', goal: 'a/b#1' })) as { context: string; markdown: string };
  assert.ok(!v.context.includes('HANDOFF_TRANSCRIPT'), 'a store with no tail gives no transcript block');
  assert.equal(v.context.split(NL + NL).length >= 3, true);
  assert.ok(!/(^|\n),|,\n/.test(v.context), 'no stray commas between blocks');
  assert.ok(!/(^|\n),|,\n/.test(v.markdown), 'nor between the lines of the reply');
  assert.ok(!v.markdown.includes(NL + NL + NL), 'an empty line is left out, not kept');
});

test('a decision in the chat does not count as the handoff having run', async () => {
  const rig = makeRig();
  const t = threads(rig);
  const v = (await t.open({ role: 'reviewer', key: 'PR-1', goal: 'a/b#1' })) as { id: string };
  t.end(v.id, { prompt: 'approve it', answer: 'ok' });
  assert.match(((await t.open({ id: v.id })) as { markdown: string }).markdown, /Nothing has run on it yet/);
});

test('a chat turn is written trimmed and cut, to the right handoff, and a transcript that cannot be written is traced, not fatal', async () => {
  const rig = makeRig();
  const t = threads(rig);
  const a = (await t.open({ role: 'reviewer', key: 'PR-1', goal: 'a/b#1' })) as { id: string };
  const b = (await t.open({ role: 'dev-writer', key: 'ABC-2' })) as { id: string };
  t.end(b.id, { prompt: '', command: 'status', answer: 'a'.repeat(3000) });
  const text = rig.transcripts.files.get(b.id)!;
  assert.match(text, /Person: \/status\n/);
  assert.ok(text.includes('a'.repeat(2000)) && !text.includes('a'.repeat(2001)));
  assert.deepEqual(rig.store.get().handoffs.map((h) => h.chat?.turns), [0, 1]);
  void a;
  const failing = threads(rig, { path: () => '/x', append: () => { throw new Error('disk full'); } });
  failing.end(b.id, { prompt: 'hello', answer: 'x' });
  assert.ok(rig.trace.some((l) => /chat turn not written to the transcript: disk full/.test(l)));
  assert.equal(rig.store.get().handoffs[1]!.chat?.turns, 2);
});

test('a turn for a handoff that has no chat yet counts nothing and does not fail', () => {
  const rig = makeRig();
  const board = new HandoffBoard({ store: rig.store, now: () => rig.clock.t, templates: async () => undefined, transcripts: rig.transcripts, trace: () => undefined, runner: () => undefined });
  return board.open({ role: 'docs', ticket: 'ABC-1', goal: 'g' }).then((r) => {
    assert.doesNotThrow(() => threads(rig).end(r.entry.id, { prompt: 'hello', answer: 'x' }));
    assert.equal(rig.store.get().handoffs[0]!.chat, undefined);
  });
});

test('a rename command is recognised by its whole name', () => {
  assert.equal(renameCommandIn(['my.workbench.action.chat.rename']), undefined);
  assert.equal(renameCommandIn(['workbench.action.chat.renameX']), undefined);
});

function ports(over: Partial<OpenPorts> = {}): { p: OpenPorts; trace: string[] } {
  const trace: string[] = [];
  const p: OpenPorts = { exec: async () => undefined, commands: async () => [], clipboard: async () => undefined, toast: () => undefined, sleep: async () => undefined, trace: (l) => void trace.push(l), ...over };
  return { p, trace };
}

test('opening is traced, and a failed open is traced; a command list that cannot be read is no list', async () => {
  const ok = ports();
  await openHandoffChat(ok.p, { role: 'reviewer', key: 'PR-12' });
  assert.ok(ok.trace.some((l) => /opened "Review - PR-12" in its own chat \(naming: rename\)/.test(l)));
  setResilienceSink({ report: () => undefined });
  const bad = ports({ exec: async () => { throw new Error('no chat'); } });
  await openHandoffChat(bad.p, { role: 'reviewer', key: 'PR-12' });
  assert.ok(bad.trace.some((l) => /could not open "Review - PR-12": no chat/.test(l)));
  let opens = 0;
  const noList = ports({
    exec: async (c, ...a) => {
      if (c === 'workbench.action.chat.open' && String((a[0] as { query: string }).query).startsWith('/rename')) throw new Error('refused');
      opens++;
    },
    commands: async () => { throw new Error('no list'); },
  });
  const out = await openHandoffChat(noList.p, { role: 'dev-writer', key: 'ABC-1' });
  assert.deepEqual([out.ok, out.naming], [true, 'first-line']);
  assert.equal(opens, 2, 'new chat and the opener');
});

test('the argument of the command: values are trimmed, blanks are nothing, null is no argument', () => {
  const none = () => undefined;
  assert.equal(targetOf(null, none), undefined);
  assert.deepEqual(targetOf({ role: ' dev ', key: ' ABC-1 ' }, none), { role: 'dev-writer', key: 'ABC-1' });
  assert.match(targetOf({ role: 'dev', key: '   ' }, none) as string, /needs a handoff id/);
  assert.deepEqual(targetOf({ id: ' h-1 ' }, (id) => (id === 'h-1' ? { role: 'reviewer' as const, ticket: 'PR-1' } : undefined)), { role: 'reviewer', key: 'PR-1', id: 'h-1' });
});

test('no empty block is left in the context or the reply: a missing transcript and a handoff that already ran leave no blank gap', async () => {
  const rig = makeRig();
  const noTail = threads(rig, { path: rig.transcripts.path.bind(rig.transcripts), append: rig.transcripts.append.bind(rig.transcripts) });
  const v = (await noTail.open({ role: 'reviewer', key: 'PR-1', goal: 'a/b#1' })) as { id: string; context: string };
  assert.ok(!v.context.endsWith(NL), 'nothing trails the last block');
  rig.store.update((s) => void s.handoffs[0]!.milestones.push({ name: 'review drafted', at: 1, note: '' }));
  const again = (await noTail.open({ id: v.id })) as { markdown: string };
  assert.ok(!again.markdown.includes(NL + NL + NL + NL), 'the hint line that is not needed leaves no gap');
});

test('"lets" without the apostrophe counts too', () => {
  assert.ok(conclusionOf('lets go'));
  assert.ok(conclusionOf('lets use B'));
});
