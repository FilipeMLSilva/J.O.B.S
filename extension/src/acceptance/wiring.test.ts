// The adapters that turn J.O.B.S's real pieces into the acceptance ports (items 18-20): the role model, git, the cache file.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { RoleAsk, RolePromptId } from '../models/ask.js';
import type { AskResult } from '../viewers/modelAsk.js';
import type { DoubleCheckResult } from './doubleCheck.js';
import { summarize } from './doubleCheck.js';
import { FileDoubleCheckCache, GitRepoFiles, codeIntentContext, codeIntentSource, gitCodeLook, roleDeducer, roleDoubleCheckModel } from './wiring.js';
import type { StoryIssue } from './story.js';

interface Asked {
  prompt: RolePromptId;
  vars: Record<string, string>;
  opts?: { maxValueChars?: number };
}

function fakeRole(answer: AskResult): { role: RoleAsk; asked: Asked[] } {
  const asked: Asked[] = [];
  return { asked, role: { async ask(prompt, vars, opts) { asked.push({ prompt, vars, ...(opts ? { opts } : {}) }); return answer; } } };
}

// --- 18. The role adapters -------------------------------------------------------------------------------------------------

test('roleDeducer: the answer is parsed to criteria, maxValueChars is passed, an empty context becomes (none)', async () => {
  const { role, asked } = fakeRole({ ok: true, text: '{"criteria":["Retries three times","Logs each retry"]}' });
  const lines = await roleDeducer(role).deduce({ summary: 'Add retries', description: 'Details', context: '' });
  assert.deepEqual(lines, ['Retries three times', 'Logs each retry']);
  assert.equal(asked[0]!.prompt, 'acc-deduce');
  assert.deepEqual(asked[0]!.opts, { maxValueChars: 3000 });
  assert.equal(asked[0]!.vars.CONTEXT_BLOCK, '(none)');
  assert.equal(asked[0]!.vars.STORY_BLOCK, 'Add retries\n\nDetails');
  await roleDeducer(role).deduce({ summary: 'S', description: 'D', context: 'Ticket type: Story' });
  assert.equal(asked[1]!.vars.CONTEXT_BLOCK, 'Ticket type: Story');
});

test('roleDeducer: a refusal gives undefined and a trace line, never a throw', async () => {
  const { role } = fakeRole({ ok: false, status: 'blocked', message: 'quota spent' });
  const traces: string[] = [];
  assert.equal(await roleDeducer(role, (l) => traces.push(l)).deduce({ summary: 'S', description: '', context: '' }), undefined);
  assert.match(traces[0]!, /blocked.*quota spent/);
});

test('roleDoubleCheckModel passes the vars with the larger cap and maps ok and refusal', async () => {
  const good = fakeRole({ ok: true, text: '{"findings":[]}' });
  assert.deepEqual(await roleDoubleCheckModel(good.role).ask({ STORY_BLOCK: 'x' }), { ok: true, text: '{"findings":[]}' });
  assert.equal(good.asked[0]!.prompt, 'double-check');
  assert.deepEqual(good.asked[0]!.opts, { maxValueChars: 6000 });
  assert.deepEqual(good.asked[0]!.vars, { STORY_BLOCK: 'x' });
  const bad = fakeRole({ ok: false, status: 'refused', message: 'no sidecar' });
  assert.deepEqual(await roleDoubleCheckModel(bad.role).ask({}), { ok: false, message: 'no sidecar' });
});

// --- 19. GitRepoFiles against a real throwaway repo ------------------------------------------------------------------------

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function repo(): string {
  const dir = tmp('jobs-accwire-');
  const run = (...args: string[]): void => { execFileSync('git', args, { cwd: dir, stdio: 'ignore' }); };
  run('init', '-q');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'syncClient.ts'), 'export const retryCount = 3;\n');
  fs.writeFileSync(path.join(dir, 'src', 'other.ts'), 'export const nothing = 1;\n');
  fs.writeFileSync(path.join(dir, '--option.txt'), 'retryCount lives here too\n');
  run('add', '-A');
  return dir;
}

test('GitRepoFiles lists tracked files and greps them case-insensitively', async () => {
  const dir = repo();
  const files = new GitRepoFiles(() => dir);
  assert.deepEqual((await files.files()).sort(), ['--option.txt', 'src/other.ts', 'src/syncClient.ts']);
  assert.deepEqual((await files.grep('RETRYCOUNT', 10)).sort(), ['--option.txt', 'src/syncClient.ts']);
  assert.equal((await files.grep('retryCount', 1)).length, 1, 'the limit applies');
  assert.deepEqual(await files.grep('absentword', 10), []);
});

test('a term that fails the pattern never reaches git (an --option look-alike, a space, too short or too long)', async () => {
  const dir = repo();
  const files = new GitRepoFiles(() => dir);
  for (const bad of ['--no-index', '-e', 'a b c', 'ab', 'x'.repeat(65), 'retry;count', '']) assert.deepEqual(await files.grep(bad, 10), [], JSON.stringify(bad));
  assert.deepEqual((await files.grep('x'.repeat(64), 10)), [], 'the longest legal term reaches git and matches nothing');
});

test('a non-repo and a missing folder give []', async () => {
  const plain = tmp('jobs-accwire-plain-');
  assert.deepEqual(await new GitRepoFiles(() => plain).files(), []);
  assert.deepEqual(await new GitRepoFiles(() => plain).grep('retryCount', 5), []);
  assert.deepEqual(await new GitRepoFiles(() => undefined).files(), []);
  assert.deepEqual(await new GitRepoFiles(() => undefined).grep('retryCount', 5), []);
});

test('gitCodeLook: no workspace folder gives undefined, a repo gives the ranked files', async () => {
  assert.equal(await gitCodeLook(() => undefined).look(['retrycount']), undefined);
  const dir = repo();
  const found = await gitCodeLook(() => dir).look(['syncclient']);
  assert.deepEqual(found, { files: ['src/syncClient.ts'], areas: ['src'] });
});

// --- 20. The cache file and the code-intent context ----------------------------------------------------------------------------

const result = (key: string, at: number, hash = 'h1'): DoubleCheckResult => ({
  key,
  storyHash: hash,
  at,
  findings: [],
  preview: { areas: [], files: [], relatedPrs: [], untestable: [] },
  testPlan: [],
  summary: summarize(0),
  startAnyway: true,
  questionsComment: '',
});

test('FileDoubleCheckCache persists across instances and keys by ticket plus hash', () => {
  const dir = tmp('jobs-acccache-');
  new FileDoubleCheckCache(dir).put(result('ABC-1', 1));
  const second = new FileDoubleCheckCache(dir);
  assert.equal(second.get('ABC-1', 'h1')?.key, 'ABC-1');
  assert.equal(second.get('ABC-1', 'other'), undefined, 'a different story hash misses');
  assert.equal(second.get('ABC-2', 'h1'), undefined);
  assert.ok(fs.existsSync(path.join(dir, 'double-check.json')));
});

test('FileDoubleCheckCache ignores a corrupt file and recovers on the next put', () => {
  const dir = tmp('jobs-acccache-');
  fs.writeFileSync(path.join(dir, 'double-check.json'), '{not json');
  const cache = new FileDoubleCheckCache(dir);
  assert.equal(cache.get('ABC-1', 'h1'), undefined);
  cache.put(result('ABC-1', 1));
  assert.equal(new FileDoubleCheckCache(dir).get('ABC-1', 'h1')?.at, 1);
  fs.writeFileSync(path.join(dir, 'double-check.json'), '"a string"');
  assert.equal(new FileDoubleCheckCache(dir).get('ABC-1', 'h1'), undefined);
});

test('FileDoubleCheckCache keeps the 200 newest', () => {
  const dir = tmp('jobs-acccache-');
  const cache = new FileDoubleCheckCache(dir);
  for (let i = 1; i <= 205; i++) cache.put(result(`ABC-${i}`, i));
  const reread = new FileDoubleCheckCache(dir);
  assert.equal(reread.get('ABC-1', 'h1'), undefined, 'the oldest five are gone');
  assert.equal(reread.get('ABC-5', 'h1'), undefined);
  assert.equal(reread.get('ABC-6', 'h1')?.at, 6);
  assert.equal(reread.get('ABC-205', 'h1')?.at, 205);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'double-check.json'), 'utf8'))).length, 200);
});

test('FileDoubleCheckCache creates a missing folder and survives one it cannot write', () => {
  const dir = path.join(tmp('jobs-acccache-'), 'nested', 'deeper');
  new FileDoubleCheckCache(dir).put(result('ABC-1', 1));
  assert.ok(fs.existsSync(path.join(dir, 'double-check.json')));
  const blocked = tmp('jobs-acccache-');
  fs.writeFileSync(path.join(blocked, 'file'), 'x');
  const cache = new FileDoubleCheckCache(path.join(blocked, 'file', 'sub'));
  assert.doesNotThrow(() => cache.put(result('ABC-1', 1)));
  assert.equal(cache.get('ABC-1', 'h1')?.at, 1, 'the answer is still held in memory');
});

const issue: StoryIssue = { key: 'ABC-1', summary: 'S', type: 'Story', status: 'To Do', reporter: 'R', assignee: null, description: '', labels: [] };

test('codeIntentContext is empty when only the type is known, and lists parent, labels, PRs and files otherwise', () => {
  assert.equal(codeIntentContext(issue, [], []), '');
  const full = codeIntentContext({ ...issue, parent: 'ABC-0', labels: ['api', 'backend'] }, [{ number: 5, title: 'WIP', repo: 'acme/widget-api' }], ['src/a.ts']);
  assert.equal(
    full,
    ['Ticket type: Story', 'Parent ticket: ABC-0', 'Labels: api, backend', 'Pull requests that name this ticket:', '- #5 WIP', 'Files whose names or content match the ticket:', '- src/a.ts'].join('\n'),
  );
});

test('codeIntentSource asks the code look for its keywords and swallows a failing look', async () => {
  const seen: (readonly string[])[] = [];
  const look = { async look(terms: readonly string[]) { seen.push(terms); return { files: ['src/a.ts'], areas: ['src'] }; } };
  const ctx = await codeIntentSource(issue, [], look, ['alpha', 'beta']).context();
  assert.deepEqual(seen, [['alpha', 'beta']]);
  assert.match(ctx, /- src\/a\.ts/);
  const failing = { async look(): Promise<never> { throw new Error('boom'); } };
  assert.equal(await codeIntentSource(issue, [], failing, ['x']).context(), '');
  assert.equal(await codeIntentSource(issue, [], undefined, []).context(), '');
});
