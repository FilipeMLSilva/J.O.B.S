// E1 guard tests: refusals in the wrong mode, under the kill switch and in degraded mode,
// and a static check that no tool implementation reaches a write path.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { invokeGuarded, KILL_SWITCH_EXEMPT, LM_TOOLS, type LmToolDeps } from './core.js';

function deps(opts: { mode: string; stopped?: boolean; degraded?: string }): { deps: LmToolDeps; methods: string[] } {
  const methods: string[] = [];
  const d: LmToolDeps = {
    sidecar: {
      async request<T>(method: string): Promise<T> {
        methods.push(method);
        if (method === 'control/status') return { stopped: opts.stopped ?? false } as T;
        if (method === 'mode/get') return { mode: opts.mode } as T;
        throw new Error(`should not be reached: ${method}`);
      },
    },
    degraded: () => ({ refusalFor: () => opts.degraded }),
    storagePath: '/s',
    workspaceRoot: () => '/w',
    reviewDraft: async () => {
      methods.push('reviewDraft');
      return { kind: 'error', message: 'x' };
    },
    inboxRefresh: async () => {
      methods.push('inboxRefresh');
      throw new Error('should not be reached');
    },
    trace: () => undefined,
  };
  return { deps: d, methods };
}

const INPUT = { repo: 'o/r', number: 1, ticketKey: 'A-1', query: 'q', diff: 'd', storyText: 's' };
const GATES = ['control/status', 'mode/get'];

test('Dev-only tools are refused in PO mode, and the PO-only tool in Dev mode', async () => {
  for (const def of LM_TOOLS.filter((t) => t.mode === 'dev')) {
    const h = deps({ mode: 'po' });
    assert.match(await invokeGuarded(def, INPUT, h.deps), /PO mode and this tool is Dev only/, def.name);
    assert.deepEqual(h.methods.filter((m) => !GATES.includes(m)), [], def.name);
  }
  for (const def of LM_TOOLS.filter((t) => t.mode === 'po')) {
    const h = deps({ mode: 'dev' });
    assert.match(await invokeGuarded(def, INPUT, h.deps), /Dev mode and this tool is PO only/, def.name);
    assert.deepEqual(h.methods.filter((m) => !GATES.includes(m)), [], def.name);
  }
  assert.ok(LM_TOOLS.some((t) => t.mode === 'dev') && LM_TOOLS.some((t) => t.mode === 'po'));
});

test('the kill switch refuses every tool before anything else runs, except those that only read, ask the person or write a note', async () => {
  for (const def of LM_TOOLS.filter((d) => !KILL_SWITCH_EXEMPT.has(d.name))) {
    const h = deps({ mode: 'dev', stopped: true });
    assert.match(await invokeGuarded(def, INPUT, h.deps), /kill switch/, def.name);
    assert.deepEqual(h.methods, ['control/status'], def.name);
  }
  for (const name of ['jobs_ask', 'jobs_handoffNote', 'jobs_docsSearch']) {
    const def = LM_TOOLS.find((d) => d.name === name)!;
    const h = deps({ mode: 'dev', stopped: true });
    assert.doesNotMatch(await invokeGuarded(def, INPUT, h.deps), /kill switch/, name);
    assert.ok(!h.methods.includes('control/status'), `${name} does not even ask the switch`);
  }
  for (const name of ['jobs_startPipeline', 'jobs_syncPipeline', 'jobs_pushChatJob', 'jobs_answerGate', 'jobs_awsWrite']) assert.ok(!KILL_SWITCH_EXEMPT.has(name), `${name} runs or writes outward: never exempt`);
});

test('degraded mode refuses every tool', async () => {
  for (const def of LM_TOOLS) {
    const h = deps({ mode: 'dev', degraded: 'J.O.B.S is degraded: the sidecar is not responding.' });
    assert.match(await invokeGuarded(def, INPUT, h.deps), /degraded/, def.name);
    assert.ok(!h.methods.includes('reviewDraft') && !h.methods.includes('inboxRefresh'), def.name);
  }
});

// --- static: no tool reaches a write path ------------------------------------

const WRITE_PATHS: [string, RegExp][] = [
  ['markWrite', /markWrite/],
  ['ProvenanceMcpCaller', /ProvenanceMcpCaller/],
  ['gh pr review', /gh\s+pr\s+review|'pr',\s*'review'/],
  ['gh pr create', /gh\s+pr\s+create|'pr',\s*'create'/],
  ['gh issue create', /gh\s+issue\s+create|'issue',\s*'create'/],
  ['git push', /git\s+push|'push'/],
  ['git commit', /git\s+commit|'commit'/],
  ['GhReviewPoster', /GhReviewPoster/],
  ['approved-review posting', /review\/authorized|review\/posted|postApproved/],
  ['Jira/Confluence write', /createJiraIssue|editJiraIssue|addCommentToJiraIssue|createConfluence|updateConfluence|addWorklog|po\/createApprove|po\/createBeginWrite/],
];

/** Line comments and JSDoc blocks are prose (a tool's doc comment may say what it does NOT do, or where a push really happens); code is what is scanned. */
const withoutComments = (text: string): string => text.replace(/\/\*\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

test('static: the write-path scan reads code, not JSDoc prose (two-way: a planted push in code is still caught)', () => {
  const planted = ['/** This tool never runs git push itself. */', 'export const x = 1;'].join('\n');
  assert.ok(WRITE_PATHS.every(([, re]) => !re.test(withoutComments(planted))), 'prose in a doc comment is not a write path');
  const code = ['/** doc */', "await run('git', ['push', 'origin', 'x']);"].join('\n');
  assert.ok(WRITE_PATHS.some(([, re]) => re.test(withoutComments(code))), 'a push in code is caught');
  assert.ok(WRITE_PATHS.some(([, re]) => re.test(withoutComments('const s = "git push";'))), 'a push in a string is caught');
});

test('static: no lmtools implementation file reaches a write path', () => {
  const dir = pathToFileURL(__dirname + '/');
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
  assert.ok(files.includes('core.ts') && files.includes('register.ts'));
  for (const f of files) {
    const text = withoutComments(readFileSync(new URL(f, dir), 'utf8'));
    for (const [name, re] of WRITE_PATHS) assert.ok(!re.test(text), `${f} reaches a write path: ${name}`);
  }
});

test('static: the review tool is wired with a poster that cannot post', () => {
  const reg = readFileSync(pathToFileURL(join(__dirname, 'register.ts')), 'utf8');
  assert.match(reg, /poster: new NoPoster\(\)/);
});
