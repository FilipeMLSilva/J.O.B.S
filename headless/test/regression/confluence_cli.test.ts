// `jobs confluence ... --json`: the extension's Confluence client from a terminal, against the sandbox's loopback REST stand-in (never a real
// Confluence). Run through `main()` (the real `jobs` entry), as jira_cli.test.ts does.
import '../../../extension/src/testEnv';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { main } from '../../src/cli';
import { runConfluence } from '../../src/confluence';
import { loadConfig } from '../../src/config';

interface Stand {
  url: string;
  pat: string;
  page(id: string): { version: number; title: string; storage: string } | undefined;
  close(): Promise<void>;
}
type StartFn = (env: NodeJS.ProcessEnv) => Promise<Stand>;
let dir = '';
let journal = '';
let site: Stand;
const STAND_IN = path.resolve(__dirname, '../../../sandbox/lib/confluenceRest.mjs');
const start = async (extra: NodeJS.ProcessEnv = {}): Promise<Stand> => ((await import(pathToFileURL(STAND_IN).href)) as { startConfluenceRest: StartFn }).startConfluenceRest({ ...process.env, JOBS_SANDBOX_JOURNAL: journal, JOBS_CONFLUENCE_PAT: 'cli-pat', ...extra });

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-confluence-cli-'));
  journal = path.join(dir, 'journal.jsonl');
  fs.writeFileSync(path.join(dir, 'new.md'), '# New page\n\nBody with **bold**.\n');
  fs.writeFileSync(path.join(dir, 'edit.md'), '## Edited\n\nNow different.\n\n---\n_Written by J.O.B.S — run old-run_\n');
  site = await start();
});
after(async () => {
  await site.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function run(args: string[], extraEnv: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  const env = { ...process.env, JOBS_CONFLUENCE_URL: site.url, JOBS_CONFLUENCE_PAT: 'cli-pat', ...extraEnv };
  let out = '';
  const code = await main(args, env, {}, (s) => (out += s));
  return { code, out };
}
const parse = (s: string): Record<string, any> => JSON.parse(s) as Record<string, any>;
const journalLines = (): Record<string, any>[] => fs.readFileSync(journal, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
const writes = (): Record<string, any>[] => journalLines().filter((e) => e.who === 'confluence-rest' && e.write);

test('test --json: three ok steps, the user, exit 0, and no token in the output', async () => {
  const r = await run(['confluence', 'test', '--json']);
  assert.equal(r.code, 0, r.out);
  const j = parse(r.out);
  assert.equal(j.view, 'confluence-test');
  assert.equal(j.ok, true);
  assert.deepEqual(j.steps.map((s: { id: string }) => s.id), ['server', 'myself', 'project']);
  assert.equal(j.user, 'sandbox.user');
  assert.doesNotMatch(r.out, /cli-pat/);
});

test('test --space: a space the token cannot see exits 1 and names it', async () => {
  const r = await run(['confluence', 'test', '--space', 'NOPE', '--json']);
  assert.equal(r.code, 1);
  assert.match(parse(r.out).steps.at(-1).detail, /space NOPE is not among/);
});

test('spaces and search: counts match the lists; --space narrows; words and CQL both work', async () => {
  const s = parse((await run(['confluence', 'spaces', '--json'])).out);
  assert.equal(s.view, 'confluence-spaces');
  assert.equal(s.count, s.spaces.length);
  assert.deepEqual(s.spaces.map((x: { key: string }) => x.key), ['ABC', 'OPS']);
  const a = parse((await run(['confluence', 'search', 'release', '--space', 'ABC', '--json'])).out);
  assert.equal(a.count, 1);
  assert.equal(a.results[0].id, '100');
  const b = parse((await run(['confluence', 'search', 'title ~ "child"', '--space', 'ABC', '--json'])).out);
  assert.deepEqual(b.results.map((x: { id: string }) => x.id).sort(), ['101', '102', '103']);
  const none = await run(['confluence', 'search', 'restart', '--space', 'ABC', '--json']);
  assert.equal(parse(none.out).count, 0);
  assert.equal(none.code, 0);
  const lim = parse((await run(['confluence', 'search', 'type = page', '--limit', '2', '--json'])).out);
  assert.equal(lim.count, 2);
});

test('view: Markdown by default, storage and text on request, by id or by address', async () => {
  const md = parse((await run(['confluence', 'view', '100', '--json'])).out);
  assert.equal(md.view, 'confluence-page');
  assert.deepEqual({ id: md.id, title: md.title, spaceKey: md.spaceKey, version: md.version, format: md.format }, { id: '100', title: 'Release Plan', spaceKey: 'ABC', version: 3, format: 'markdown' });
  assert.equal(md.body, '## Why\n\nWe ship **weekly**.\n\n- Freeze on Thursday\n- Release on Friday\n');
  assert.match(parse((await run(['confluence', 'view', '100', '--format', 'storage', '--json'])).out).body, /^<h2>Why<\/h2>/);
  assert.match(parse((await run(['confluence', 'view', '100', '--format', 'text', '--json'])).out).body, /^Why\n\nWe ship weekly\./);
  const byUrl = parse((await run(['confluence', 'view', `${site.url}/pages/viewpage.action?pageId=101`, '--json'])).out);
  assert.equal(byUrl.id, '101');
  assert.deepEqual(byUrl.ancestors, [{ id: '100', title: 'Release Plan' }]);
  const byTitle = parse((await run(['confluence', 'view', `${site.url}/display/ABC/Child+B`, '--json'])).out);
  assert.equal(byTitle.id, '102');
  assert.equal((await run(['confluence', 'view', '100', '--format', 'pdf', '--json'])).code, 1);
});

test('children (--depth), comments and attachments (listed, never downloaded)', async () => {
  const one = parse((await run(['confluence', 'children', '100', '--json'])).out);
  assert.deepEqual(one.pages.map((p: { id: string }) => p.id), ['101', '102']);
  const two = parse((await run(['confluence', 'children', '100', '--depth', '2', '--json'])).out);
  assert.deepEqual(two.pages.map((p: { id: string; depth: number }) => [p.id, p.depth]), [['101', 1], ['103', 2], ['102', 1]]);
  assert.equal(two.count, 3);
  const c = parse((await run(['confluence', 'comments', '100', '--json'])).out);
  assert.equal(c.count, 1);
  assert.equal(c.comments[0].author, 'Bea Reviewer');
  assert.equal(c.comments[0].body, 'Looks good.\n');
  const at = parse((await run(['confluence', 'attachments', '100', '--json'])).out);
  assert.deepEqual(at.attachments.map((a: { title: string; size: number }) => [a.title, a.size]), [['plan.pdf', 2048]]);
  assert.ok(journalLines().every((e) => !String(e.path ?? '').includes('/download/')), 'nothing downloaded');
});

test('research: pages with id, title, url, version, text, a citation and a fence; hostile text is flagged, a missing page is an error entry', async () => {
  const r = await run(['confluence', 'research', '100', '104', '999', '--json']);
  assert.equal(r.code, 0, r.out);
  const j = parse(r.out);
  assert.equal(j.view, 'confluence-research');
  assert.equal(j.count, 2);
  const p = j.pages[0];
  assert.deepEqual({ id: p.id, title: p.title, version: p.version }, { id: '100', title: 'Release Plan', version: 3 });
  assert.match(p.url, /\/display\/ABC\/Release\+Plan$/);
  assert.match(p.citation, /^Release Plan \(space ABC, page 100, version 3\) http/);
  assert.match(p.fenced, /^<<<UNTRUSTED CONFLUENCE PAGE id=100/);
  assert.ok(j.pages[1].flags.includes('injection-suspect'));
  assert.deepEqual(j.errors.map((e: { ref: string; code: string }) => [e.ref, e.code]), [['999', 'NOT_FOUND']]);
  const q = parse((await run(['confluence', 'research', '--query', 'worker', '--json'])).out);
  assert.deepEqual(q.pages.map((x: { id: string }) => x.id), ['200']);
  const allBad = await run(['confluence', 'research', '999', '--json']);
  assert.equal(allBad.code, 1);
  assert.equal(parse(allBad.out).code, 'NOT_FOUND');
});

test('WRITES ARE REFUSED without --allow-write: exit 1, VALIDATION, and the server saw no write', async () => {
  const before = writes().length;
  for (const args of [
    ['confluence', 'create', 'Nope', '--space', 'ABC', '--file', path.join(dir, 'new.md'), '--json'],
    ['confluence', 'update', '100', '--file', path.join(dir, 'edit.md'), '--json'],
    ['confluence', 'comment', '100', '--file', path.join(dir, 'new.md'), '--json'],
  ]) {
    const r = await run(args);
    assert.equal(r.code, 1, args.join(' '));
    const j = parse(r.out);
    assert.equal(j.code, 'VALIDATION');
    assert.match(j.error, /read-only by default/);
  }
  assert.equal(writes().length, before);
});

test('create, update, comment with --allow-write: exit 0, valid JSON, the marker on every body, versions go up', async () => {
  const c = await run(['confluence', 'create', 'Brand new', '--space', 'ABC', '--parent', '100', '--file', path.join(dir, 'new.md'), '--allow-write', '--json']);
  assert.equal(c.code, 0, c.out);
  const made = parse(c.out);
  assert.equal(made.view, 'confluence-create');
  assert.match(made.runId, /^cli-\d+$/);
  const w1 = writes().at(-1)!;
  assert.equal(w1.method, 'POST');
  assert.deepEqual(w1.ancestors, ['100']);
  assert.match(w1.storage, /<h1>New page<\/h1><p>Body with <strong>bold<\/strong>\.<\/p><hr\/><p><em>Written by J\.O\.B\.S — run cli-\d+<\/em><\/p>$/);
  const kids = parse((await run(['confluence', 'children', '100', '--json'])).out);
  assert.ok(kids.pages.some((p: { title: string }) => p.title === 'Brand new'));

  const u = await run(['confluence', 'update', '100', '--file', path.join(dir, 'edit.md'), '--expect-version', '3', '--allow-write', '--json']);
  assert.equal(u.code, 0, u.out);
  assert.equal(parse(u.out).version, 4);
  const w2 = writes().at(-1)!;
  assert.equal(w2.method, 'PUT');
  assert.equal(w2.version, 4);
  assert.equal(w2.storage.match(/Written by J\.O\.B\.S/g).length, 1, 'an old marker is replaced, not doubled');
  assert.match(w2.storage, /run cli-\d+/);
  assert.equal(parse((await run(['confluence', 'view', '100', '--json'])).out).version, 4);

  const k = await run(['confluence', 'comment', '100', '--file', path.join(dir, 'new.md'), '--allow-write', '--json']);
  assert.equal(k.code, 0, k.out);
  const w3 = writes().at(-1)!;
  assert.deepEqual({ type: w3.type, container: w3.container }, { type: 'comment', container: '100' });
  assert.match(w3.storage, /Written by J\.O\.B\.S — run cli-\d+/);
  assert.equal(parse((await run(['confluence', 'comments', '100', '--json'])).out).count, 2);
});

test('update conflicts exit 1 with VALIDATION and a clear sentence: a stale --expect-version, and a server 409', async () => {
  const stale = await run(['confluence', 'update', '100', '--file', path.join(dir, 'edit.md'), '--expect-version', '1', '--allow-write', '--json']);
  assert.equal(stale.code, 1);
  assert.equal(parse(stale.out).code, 'VALIDATION');
  assert.match(parse(stale.out).error, /changed since it was read/);
  const conflict = await start({ CONFLUENCE_REST_CONFLICT: '1' });
  try {
    const r = await run(['confluence', 'update', '101', '--file', path.join(dir, 'edit.md'), '--allow-write', '--json'], { JOBS_CONFLUENCE_URL: conflict.url });
    assert.equal(r.code, 1);
    assert.equal(parse(r.out).code, 'VALIDATION');
    assert.match(parse(r.out).error, /HTTP 409.*changed since it was read/);
  } finally {
    await conflict.close();
  }
  const dup = await run(['confluence', 'create', 'Release Plan', '--space', 'ABC', '--file', path.join(dir, 'new.md'), '--allow-write', '--json']);
  assert.equal(dup.code, 1);
  assert.equal(parse(dup.out).code, 'VALIDATION');
});

test('there is no delete: the verb does not exist, and the server never saw a DELETE', async () => {
  for (const v of ['delete', 'remove', 'rm', 'trash']) {
    const r = await run(['confluence', v, '100', '--allow-write', '--json']);
    assert.equal(r.code, 1);
    assert.match(parse(r.out).error, /unknown confluence command/);
  }
  assert.ok(journalLines().every((e) => e.method !== 'DELETE' && !e.violation));
});

test('errors are one JSON object with exit 1 and a code: no id, no query, bad address, no token, wrong token, 404, a web page, plain http', async () => {
  for (const args of [['confluence', 'view', '--json'], ['confluence', 'search', '--json'], ['confluence', 'nope', '--json'], ['confluence', 'children', '--json'], ['confluence', 'view', 'garbage', '--json']]) {
    const r = await run(args);
    assert.equal(r.code, 1, args.join(' '));
    const j = parse(r.out);
    assert.ok(typeof j.error === 'string');
    assert.equal(j.code, 'VALIDATION');
  }
  const noToken = await run(['confluence', 'view', '100', '--json'], { JOBS_CONFLUENCE_PAT: '' });
  assert.equal(noToken.code, 1);
  assert.match(parse(noToken.out).error, /no personal access token/);
  assert.equal(parse(noToken.out).code, 'AUTH_FAILED');
  const bad = await run(['confluence', 'view', '100', '--json'], { JOBS_CONFLUENCE_PAT: 'wrong-pat' });
  assert.equal(bad.code, 1);
  assert.match(parse(bad.out).error, /refused the Confluence token/);
  assert.equal(parse(bad.out).code, 'AUTH_FAILED');
  assert.doesNotMatch(bad.out, /wrong-pat/);
  const missing = await run(['confluence', 'view', '4242', '--json']);
  assert.equal(missing.code, 1);
  assert.equal(parse(missing.out).code, 'NOT_FOUND');
  const insecure = await run(['confluence', 'view', '100', '--json'], { JOBS_CONFLUENCE_URL: 'http://confluence.example.test' });
  assert.equal(insecure.code, 1);
  assert.match(parse(insecure.out).error, /not HTTPS/);
  const noUrl = await run(['confluence', 'view', '100', '--json'], { JOBS_CONFLUENCE_URL: '' });
  assert.equal(noUrl.code, 1);
  assert.match(parse(noUrl.out).error, /no address/);
});

test('a web page instead of JSON is diagnosed (the stand-in answers a login page); a wrong context path is the same', async () => {
  const html = await start({ CONFLUENCE_REST_HTML: '1' });
  try {
    const r = await run(['confluence', 'test', '--json'], { JOBS_CONFLUENCE_URL: html.url });
    assert.equal(r.code, 1);
    const j = parse(r.out);
    assert.equal(j.html, true);
    assert.match(j.steps[0].detail, /web page instead of JSON/);
  } finally {
    await html.close();
  }
  const ctx = await start({ CONFLUENCE_REST_CONTEXT_PATH: '/confluence' });
  try {
    const wrong = await run(['confluence', 'test', '--json'], { JOBS_CONFLUENCE_URL: ctx.url.replace(/\/confluence$/, '') });
    assert.equal(parse(wrong.out).html, true);
    const right = await run(['confluence', 'test', '--json'], { JOBS_CONFLUENCE_URL: ctx.url });
    assert.equal(right.code, 0, right.out);
  } finally {
    await ctx.close();
  }
});

test('text output (no --json) is readable lines; --url overrides the environment', async () => {
  const r = await run(['confluence', 'children', '100']);
  assert.equal(r.code, 0);
  assert.match(r.out, /^101  Child A\n102  Child B/);
  const env = { JOBS_CONFLUENCE_URL: 'http://127.0.0.1:1', JOBS_CONFLUENCE_PAT: 'cli-pat' };
  const viaFlag = await runConfluence('spaces', ['--url', site.url], loadConfig({ env }), env);
  assert.equal(viaFlag.exitCode, 0);
});

test('config: jobs.confluence.spaces defaults to none (the package.json default) and reads a JSON array, a comma list or a file array', () => {
  assert.equal(loadConfig({ env: {} }).confluenceSpaces, undefined);
  assert.deepEqual(loadConfig({ env: { JOBS_CONFLUENCE_SPACES: '["ABC", "~me"]' } }).confluenceSpaces, ['ABC', '~me']);
  assert.deepEqual(loadConfig({ env: { JOBS_CONFLUENCE_SPACES: 'ABC, DEF' } }).confluenceSpaces, ['ABC', 'DEF']);
});
