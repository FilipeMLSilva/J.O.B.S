import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, utimesSync, readFileSync, writeFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { FileStore } from './fileStore.js';
import { FileOutput, cleanText, readFeed, reportFileName } from './outputs.js';
import { RECIPES_FILE, SCHEMA_FILE, parseRecipesFile, recipesSchema, seedRecipe, validateRecipe } from './model.js';
import { InboxEventWatcher } from './events.js';
import { JobsExecutor, JobsGuard } from './adapters.js';
import { ACTIONS } from './actions.js';
import type { InboxSnapshot } from '../inbox/types.js';
import type { LmToolDeps } from '../lmtools/core.js';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'jobs-automations-'));

test('first load creates the recipes file with the paused example and the schema beside it', async () => {
  const dir = tmp();
  const store = new FileStore(dir);
  const { file, problems } = await store.loadRecipes();
  assert.deepEqual(problems, []);
  assert.equal(file.recipes.length, 1);
  const onDisk = JSON.parse(readFileSync(path.join(dir, RECIPES_FILE), 'utf8'));
  assert.equal(onDisk.recipes[0].paused, true);
  assert.equal(onDisk.recipes[0].name, 'Fetch my Jira tickets');
  assert.deepEqual(onDisk.recipes[0].trigger, { type: 'time', at: '10:00', days: ['mon', 'tue', 'wed', 'thu', 'fri'], timezone: 'local' });
  assert.equal(onDisk.$schema, `./${SCHEMA_FILE}`);
  const schema = JSON.parse(readFileSync(path.join(dir, SCHEMA_FILE), 'utf8'));
  assert.deepEqual(schema.properties.recipes.items.properties.action.properties.behaviour.enum, ACTIONS.map((a) => a.id));
  rmSync(dir, { recursive: true });
});

test('a hand edit is read back; a bad recipe is named and dropped, the good ones stay; broken JSON is unreadable and never overwritten', async () => {
  const dir = tmp();
  const store = new FileStore(dir);
  await store.loadRecipes();
  const file = path.join(dir, RECIPES_FILE);
  const edited = JSON.parse(readFileSync(file, 'utf8'));
  edited.recipes.push({ id: 'Bad Id', name: 'x', trigger: { type: 'time', at: '25:00' }, action: { behaviour: 'nope' }, output: { type: 'email' } });
  writeFileSync(file, JSON.stringify(edited));
  const loaded = await store.loadRecipes();
  assert.equal(loaded.file.recipes.length, 1);
  assert.ok(loaded.problems.length >= 4, loaded.problems.join('; '));
  assert.equal(loaded.unreadable, false);
  writeFileSync(file, '{ oops');
  const broken = await store.loadRecipes();
  assert.equal(broken.unreadable, true);
  assert.equal(readFileSync(file, 'utf8'), '{ oops', 'the hand-edited file is left exactly as it was');
  rmSync(dir, { recursive: true });
});

test('validation: defaults, duplicates and bad values', () => {
  const ok = validateRecipe({ id: 'a', name: 'A', trigger: { type: 'time', at: '07:05' }, action: { behaviour: 'secret-scan' }, output: { type: 'report' } });
  assert.equal(ok.recipe?.paused, false);
  assert.equal(ok.recipe?.trigger.type === 'time' && ok.recipe.trigger.days.length, 7);
  assert.ok(validateRecipe({ ...seedRecipe(), trigger: { type: 'time', at: '10:00', timezone: 'Mars/Base' } }).errors.length > 0);
  assert.ok(validateRecipe({ ...seedRecipe(), action: { behaviour: 'docs-search', params: { query: 'a; rm -rf /' } } }).errors.length > 0);
  const dup = parseRecipesFile(JSON.stringify({ version: 1, recipes: [seedRecipe(), seedRecipe()] }));
  assert.equal(dup.file.recipes.length, 1);
  assert.match(dup.problems[0], /duplicate/);
  assert.equal(typeof recipesSchema().title, 'string');
});

test('state, runs and trace round trip; a damaged state file restarts the schedule instead of throwing', async () => {
  const dir = tmp();
  const store = new FileStore(dir);
  await store.saveState({ r: { handledUpTo: 5, seenEvents: ['a'] } });
  assert.deepEqual(await store.loadState(), { r: { handledUpTo: 5, seenEvents: ['a'] } });
  writeFileSync(path.join(store.dataDir, 'state.json'), 'garbage');
  assert.deepEqual(await store.loadState(), {});
  await store.appendRun({ runId: '1', recipeId: 'r', behaviour: 'secret-scan', reason: 'manual', at: 1, status: 'ok' });
  await store.appendRun({ runId: '2', recipeId: 'r', behaviour: 'secret-scan', reason: 'manual', at: 2, status: 'failed', detail: 'x' });
  assert.deepEqual((await store.recentRuns(1)).map((r) => r.runId), ['2']);
  await store.appendTrace({ runId: '1', step: 'start', at: 1 });
  assert.ok(existsSync(path.join(store.dataDir, 'trace.jsonl')));
  rmSync(dir, { recursive: true });
});

test('outputs: report file under storage, notification text, inbox feed; control characters are stripped', async () => {
  const dir = tmp();
  const notices: string[] = [];
  const out = new FileOutput(path.join(dir, 'automations'), () => Date.parse('2026-10-02T10:00:00Z'), { info: (m) => notices.push(m), warn: () => {}, error: () => {} });
  const base = seedRecipe();
  const where = await out.deliver({ ...base, output: { type: 'report' } }, { text: 'hello\u0000 world' }, 'run-1');
  assert.ok(where.startsWith(path.join(dir, 'automations', 'reports')));
  assert.equal(path.basename(where), reportFileName(base.id, Date.parse('2026-10-02T10:00:00Z')));
  assert.ok(!readFileSync(where, 'utf8').includes('\u0000'));
  assert.equal(await out.deliver({ ...base, output: { type: 'notification' } }, { text: 'one\ntwo' }, 'run-2'), 'notification');
  assert.equal(await out.deliver({ ...base, output: { type: 'inbox' } }, { text: '3 PR(s)' }, 'run-3'), 'inbox');
  const feed = await readFeed(path.join(dir, 'automations'), 10);
  assert.equal(feed[0].text, '3 PR(s)');
  assert.equal(notices.length, 3);
  assert.equal(cleanText('x'.repeat(7000)).includes('[shortened'), true);
  assert.deepEqual(readdirSync(dir).sort(), ['automations']);
  rmSync(dir, { recursive: true });
});

// --- events ----------------------------------------------------------------------

const snap = (prs: string[], tickets: string[], extra: Partial<InboxSnapshot> = {}): InboxSnapshot => ({
  fetchedAt: 1,
  errors: {},
  result: {
    mode: 'dev',
    prsHidden: null,
    counts: { prs_in: prs.length, prs_grouped: 0, prs_keyed: 0, prs_unlinked: 0, tickets: tickets.length },
    groups: [
      {
        key: null,
        unfinished: false,
        flag: null,
        prs: prs.map((p) => ({ repo: p.split('#')[0], number: Number(p.split('#')[1]), title: 't', url: 'u', source: 'github' })),
        tickets: tickets.map((k) => ({ key: k, summary: 's', kind: 'assigned' as const })),
      },
    ],
  },
  ...extra,
});

test('the inbox watcher primes on the first snapshot and then reports only what is new', () => {
  const w = new InboxEventWatcher();
  assert.deepEqual(w.observe(snap(['a/b#1'], ['T-1'])), { prs: [], tickets: [] });
  assert.deepEqual(w.observe(snap(['a/b#1', 'a/b#2'], ['T-1', 'T-2'])), { prs: ['a/b#2'], tickets: ['T-2'] });
  assert.deepEqual(w.observe(snap(['a/b#1', 'a/b#2'], ['T-1', 'T-2'])), { prs: [], tickets: [] });
  // A failed fetch says nothing, and does not make everything "new" later.
  assert.deepEqual(w.observe(snap([], [], { errors: { prs: 'gh down' } })), { prs: [], tickets: [] });
  assert.deepEqual(w.observe(snap(['a/b#1', 'a/b#2'], ['T-1', 'T-2'])), { prs: [], tickets: [] });
});

// --- adapters -----------------------------------------------------------------------

function lmDeps(over: Partial<LmToolDeps> & { mode?: string; stopped?: boolean } = {}): LmToolDeps {
  const { mode = 'dev', stopped = false, ...rest } = over;
  return {
    sidecar: {
      async request<T>(method: string): Promise<T> {
        if (method === 'control/status') return { stopped } as T;
        if (method === 'mode/get') return { mode } as T;
        if (method === 'review/scanSecrets') return { found: false, count: 0, labels: [] } as T;
        throw new Error(`unexpected ${method}`);
      },
    },
    degraded: () => undefined,
    storagePath: '/s',
    workspaceRoot: () => undefined,
    reviewDraft: async () => ({ kind: 'nothing_drafted', message: 'x' }) as never,
    inboxRefresh: async () => ({ fetchedAt: 1, errors: {}, result: undefined, refused: 'nope' }),
    trace: () => {},
    ...rest,
  };
}

test('executor: a read-only behaviour runs its E1 tool; a PO-only one in Dev is refused, not failed', async () => {
  const commands: string[] = [];
  const ex = new JobsExecutor({ lm: lmDeps(), sidecar: lmDeps().sidecar, now: () => 0, runCommand: async (c) => void commands.push(c) });
  const ok = await ex.run(ACTIONS.find((a) => a.id === 'secret-scan')!, { diff: '+x' });
  assert.match(ok.text, /No probable secrets/);
  const refused = await ex.run(ACTIONS.find((a) => a.id === 'story-check')!, { story: 's' });
  assert.match(refused.refused ?? '', /Dev mode/);
  assert.equal(commands.length, 0);
});

test('executor: a writing behaviour only starts its existing command; jira-write has no path', async () => {
  const commands: string[] = [];
  const ex = new JobsExecutor({ lm: lmDeps(), sidecar: lmDeps().sidecar, now: () => 0, runCommand: async (c) => void commands.push(c) });
  for (const id of ['run-ticket', 'log-work', 'post-review']) await ex.run(ACTIONS.find((a) => a.id === id)!, {});
  assert.deepEqual(commands, ['jobs.runTicket', 'jobs.logWork', 'jobs.postApprovedReviews']);
  const none = await ex.run(ACTIONS.find((a) => a.id === 'jira-write')!, {});
  assert.ok(none.refused);
  assert.equal(commands.length, 3);
});

test('guard: kill switch, degraded and the daily budget (only for model-costing behaviours)', async () => {
  let stopped = false;
  let requests = 10;
  const g = new JobsGuard({
    sidecar: {
      async request<T>(method: string): Promise<T> {
        if (method === 'control/status') return { stopped } as T;
        return { requests, limits: { perRun: 0, perDay: 10 } } as T;
      },
    },
    storagePath: '/s',
    degraded: () => ({ refusalFor: () => 'degraded' }),
    budget: () => ({ maxModelRequestsPerRun: 0, maxModelRequestsPerDay: 10 }),
  });
  assert.equal(await g.killSwitch(), undefined);
  stopped = true;
  assert.match((await g.killSwitch()) ?? '', /kill switch/);
  assert.equal(g.degraded(), 'degraded');
  assert.match((await g.budget(ACTIONS.find((a) => a.id === 'review-draft')!)) ?? '', /budget/);
  assert.equal(await g.budget(ACTIONS.find((a) => a.id === 'secret-scan')!), undefined, 'a free behaviour is not held by the model budget');
  requests = 3;
  assert.equal(await g.budget(ACTIONS.find((a) => a.id === 'review-draft')!), undefined);
});

// --- static guard -----------------------------------------------------------------

import { readFileSync as readSrc, readdirSync as listSrc } from 'node:fs';

test('no automations source reaches a write path: no gh/git/Jira/post calls, and `vscode` only in panel.ts', () => {
  const dir = __dirname;
  const files = listSrc(dir).filter((f) => f.endsWith('.ts') && !f.includes('.test.') && f !== 'fakePorts.ts');
  assert.ok(files.length >= 10);
  for (const f of files) {
    const text = readSrc(path.join(dir, f), 'utf8');
    const code = text.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    // workflowTemplates.ts (E5) only EMITS workflow text, which holds the PR review draft's one check-run call; it still
    // must not execute anything, post, or touch Jira, so only the gh/git patterns are skipped for it.
    const ghGit = f === 'workflowTemplates.ts' ? /(?!)/ : /\bgh\s+(pr|api|issue)|git\s+(push|commit|merge)/i;
    assert.ok(!ghGit.test(code), `${f} must not reach a write path`);
    assert.ok(!/child_process|execFile|spawn\(|poster\.|\.post\(|addWorklog|add_worklog|jira_(create|update|transition)/i.test(code), `${f} must not reach a write path`);
    if (f !== 'panel.ts') assert.ok(!/from 'vscode'/.test(text), `${f} must not import vscode`);
  }
});

test('a start is claimed once, whoever asks and however many ask at the same moment', async () => {
  const dir = tmp();
  const windows = [new FileStore(dir), new FileStore(dir), new FileStore(dir)];
  for (let slot = 0; slot < 20; slot++) {
    const won = await Promise.all(windows.map((w) => w.claim(`time|fetch|${slot}`)));
    assert.equal(won.filter(Boolean).length, 1);
  }
  assert.equal(await new FileStore(dir).claim('time|fetch|3'), false, 'also after a restart');
  const claims = path.join(dir, 'automations', 'claims');
  const [oldest] = readdirSync(claims);
  const longAgo = new Date(Date.now() - 100 * 24 * 3600 * 1000);
  utimesSync(path.join(claims, oldest), longAgo, longAgo);
  assert.equal(await windows[0].claim('something new'), true);
  assert.ok(!existsSync(path.join(claims, oldest)), 'claims too old to matter are cleared away');
  assert.equal(readdirSync(claims).length, 20);
  rmSync(dir, { recursive: true });
});
