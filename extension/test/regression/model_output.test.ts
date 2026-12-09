// Model output: what the real sidecar does with an answer that is empty, blank, doubled, fenced, cut off, huge or odd.
// The writer's answer goes through `devagent/propose`; the checker's through `devagent/validate`.
// Only a clean, complete JSON object may become a proposal; everything else is "unreadable" with a report, never a guess.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { type RunningSidecar, startSidecar } from './support';

let answer = '';
let sidecar: RunningSidecar;
before(async () => {
  sidecar = await startSidecar(() => ({ text: answer }));
});
after(() => sidecar.stop());

const EDIT = { path: 'src/a.ts', content: 'export const limit = 100;\n' };
const good = (over: Record<string, unknown> = {}): string => JSON.stringify({ summary: 'add limit', plan: ['edit a'], edits: [EDIT], ...over });

interface Reply {
  status: string;
  edits?: { path: string; content: string }[];
  summary?: string;
  message?: string;
  incidentReport?: string;
}

async function propose(text: string): Promise<Reply> {
  answer = text;
  return sidecar.request<Reply>('devagent/propose', { storagePath: sidecar.storage, task: 'ABC-1: add a limit', files: [{ path: 'src/a.ts', content: 'export const x = 1;\n' }] });
}

test('a clean object is proposed', async () => {
  const r = await propose(good());
  assert.equal(r.status, 'proposed');
  assert.deepEqual(r.edits, [EDIT]);
});

test('empty and whitespace-only answers fail at once (J14: nothing is extracted from nothing)', async () => {
  for (const text of ['', ' ', '\n\n\t  \r\n']) {
    const before = sidecar.calls.length;
    const r = await propose(text);
    assert.ok(['model_unavailable', 'unreadable'].includes(r.status), `${JSON.stringify(text)} -> ${r.status}`);
    assert.equal(r.edits, undefined);
    assert.equal(sidecar.calls.length - before, 1, 'no second, repairing model call');
  }
});

test('several JSON objects: the last report wins', async () => {
  const draft = good({ summary: 'draft', edits: [{ path: 'src/draft.ts', content: 'x' }] });
  const r = await propose(`First attempt:\n${draft}\n\nOn reflection, the final answer is:\n${good({ summary: 'final' })}\n`);
  assert.equal(r.status, 'proposed');
  assert.equal(r.summary, 'final');
  assert.deepEqual(r.edits, [EDIT]);
});

test('a leading object that is not the report does not hide the report', async () => {
  const r = await propose(`Context: {"note": "I read src/a.ts"}\n${good()}`);
  assert.equal(r.status, 'proposed');
  assert.equal(r.summary, 'add limit');
});

test('a stray brace in the narration does not swallow the report', async () => {
  const r = await propose(`I will use { to open it.\n${good()}`);
  assert.equal(r.status, 'proposed');
});

test('JSON inside code fences, with and without a language tag, with prose around it', async () => {
  for (const fence of ['```json\n' + good() + '\n```', '```\n' + good() + '\n```', 'Here you go:\n\n```json\n' + good() + '\n```\nLet me know!', '~~~\n' + good() + '\n~~~']) {
    const r = await propose(fence);
    assert.equal(r.status, 'proposed', fence.slice(0, 40));
    assert.deepEqual(r.edits, [EDIT]);
  }
});

test('braces and quotes inside string values do not end the object early', async () => {
  const content = 'const s = "} {"; // \\ " }\nfunction f() { return {a: 1}; }\n';
  const r = await propose(good({ edits: [{ path: 'src/a.ts', content }] }));
  assert.equal(r.status, 'proposed');
  assert.equal(r.edits![0]!.content, content);
});

test('truncated JSON is unreadable, and nothing nested inside it is promoted to the answer', async () => {
  const whole = good({ edits: [EDIT, { path: 'src/b.ts', content: 'export const b = 2;\n' }] });
  for (const cut of [whole.length - 1, whole.length - 5, Math.floor(whole.length / 2), 30]) {
    const r = await propose(whole.slice(0, cut));
    assert.equal(r.status, 'unreadable', `cut at ${cut}`);
    assert.equal(r.edits, undefined);
  }
  // Inner edit objects that are complete must not be read as an answer made of one edit.
  const r = await propose('{"summary":"s","plan":[],"edits":[{"path":"src/a.ts","content":"a"},{"path":"src/b.ts","content":"b"},{"path":"src/c.ts","content":"c');
  assert.equal(r.status, 'unreadable');
});

test('an object with no edits list, or edits of the wrong type, is unreadable', async () => {
  for (const text of ['{}', '{"summary":"s"}', '{"edits":"none"}', '{"edits":[{"path":"src/a.ts"}]}', '[]', 'null', '"just a string"', '42']) {
    const r = await propose(text);
    assert.equal(r.status, 'unreadable', text);
  }
});

test('a valid answer with no edits is "no_edits", not an error', async () => {
  const r = await propose(good({ edits: [] }));
  assert.equal(r.status, 'no_edits');
});

test('2 MB of output with the report at the end is read; 2 MB of narration alone is unreadable', async () => {
  const filler = 'I am thinking about the change in src/a.ts { almost } done.\n'.repeat(35_000);
  assert.ok(filler.length > 2_000_000);
  const started = Date.now();
  const r = await propose(filler + good());
  assert.equal(r.status, 'proposed');
  const none = await propose(filler);
  assert.equal(none.status, 'unreadable');
  assert.ok(Date.now() - started < 30_000, 'a large answer is read in a bounded time');
});

test('2 MB of unclosed braces does not hang the reader', async () => {
  const started = Date.now();
  const r = await propose('{'.repeat(2_000_000));
  assert.equal(r.status, 'unreadable');
  assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`);
});

test('a huge edit (2 MB of content) is carried through whole', async () => {
  const content = 'x'.repeat(2_000_000) + '\n';
  const r = await propose(good({ edits: [{ path: 'src/big.ts', content }] }));
  assert.equal(r.status, 'proposed');
  assert.equal(r.edits![0]!.content.length, content.length);
});

test('Unicode survives: emoji, RTL and a replacement character', async () => {
  const content = '// \u{1F680} שלום مرحبا �\nexport const ok = true;\n';
  const r = await propose(good({ summary: 'café \u{1F680}', edits: [{ path: 'src/café.ts', content }] }));
  assert.equal(r.status, 'proposed');
  assert.equal(r.edits![0]!.content, content);
  assert.equal(r.edits![0]!.path, 'src/café.ts');
});

test('an unreadable answer writes a report that holds neither the answer nor the ticket', async () => {
  const r = await propose('SECRET-ANSWER-TEXT not json');
  assert.equal(r.status, 'unreadable');
  assert.ok(r.incidentReport, 'a sanitised report was written');
  const text = fs.readFileSync(r.incidentReport!, 'utf8');
  assert.ok(!text.includes('SECRET-ANSWER-TEXT') && !text.includes('add a limit'));
});

// ---- the checker's verdicts: the same reader, the same rules ----------------------------------------------------------------
interface Verdicts {
  status: string;
  verdicts?: { acc: string; met: boolean; reason: string }[];
}
async function validate(text: string): Promise<Verdicts> {
  answer = text;
  return sidecar.request<Verdicts>('devagent/validate', { storagePath: sidecar.storage, task: 'ABC-1: add a limit', acceptance: ['ACC-1: limit is 100', 'ACC-2: tests pass'], changedFiles: ['src/a.ts'] });
}

test('verdicts: the last object wins and a criterion the model skipped is unmet', async () => {
  const first = JSON.stringify({ verdicts: [{ acc: 'ACC-1', met: false, reason: 'draft' }] });
  const last = JSON.stringify({ verdicts: [{ acc: 'ACC-1', met: true, reason: 'read src/a.ts' }] });
  const r = await validate(`${first}\nCorrection:\n\`\`\`json\n${last}\n\`\`\``);
  assert.equal(r.status, 'validated');
  assert.deepEqual(r.verdicts!.map((x) => [x.acc, x.met]), [['ACC-1', true], ['ACC-2', false]]);
});

test('verdicts: empty, truncated and non-object answers are never "all met"', async () => {
  for (const text of ['', '   ', '{"verdicts":[{"acc":"ACC-1","met":tr', '[]', 'all criteria are met']) {
    const r = await validate(text);
    assert.ok(!r.verdicts || r.verdicts.every((x) => !x.met), JSON.stringify(text));
    assert.notEqual(r.status, 'validated', JSON.stringify(text));
  }
});

test('verdicts: "met" must be the boolean true; strings and numbers are not a pass', async () => {
  const r = await validate(JSON.stringify({ verdicts: [{ acc: 'ACC-1', met: 'true', reason: '' }, { acc: 'ACC-2', met: 1, reason: '' }] }));
  assert.equal(r.status, 'validated');
  assert.deepEqual(r.verdicts!.map((x) => x.met), [false, false]);
});
