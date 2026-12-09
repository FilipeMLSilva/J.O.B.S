// gate: each of the five FLOOR hardlines has (a) a behavioural test that runs its real enforcement and fails when the enforcing call is removed, and
// (b) a source check that every enforcement site the registry names still contains its call. Removing the call from an owner file turns one or both red.
// Also: putting a floor id into `jobs.rules.warn` changes nothing, and says so on an amber line.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { refusalFor as allowListRefusal } from '../live/allowList.js';
import { invokeGuarded, LM_TOOLS, type LmToolDeps } from '../lmtools/core.js';
import { killGate } from '../devagent/killGate.js';
import { pipelineGitRefusal, PipelineGit } from '../devagent/pipeline/gitOps.js';
import { protectedBy } from '../devagent/pipeline/branchGuard.js';
import { createSelfReviewer } from '../devagent/pipeline/selfReview.js';
import { hasProvenanceMarker, markWrite } from '../provenance/marker.js';
import { SpendInTextError } from '../itsm/spendGuard.js';
import { configureHardlines, hardlines, resetHardlines } from './check.js';
import { FLOOR_IDS, HARDLINES } from './registry.js';

const SRC = join(__dirname, '..');
const code = (rel: string): string =>
  readFileSync(join(SRC, rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');

test('the floor is exactly five, every entry fixed to mode "always"', () => {
  const floor = HARDLINES.filter((h) => h.kind === 'floor');
  assert.deepEqual(floor.map((h) => h.id), [...FLOOR_IDS]);
  assert.equal(floor.length, 5);
  for (const h of floor) assert.equal(h.mode, 'always', h.id);
});

test('floor sites: every enforcement call the registry names is still in its file', () => {
  for (const h of HARDLINES.filter((x) => x.kind === 'floor')) {
    assert.ok(h.sites.length > 0, `${h.id} names its enforcement sites`);
    for (const s of h.sites) assert.ok(code(s.file).includes(s.call), `${h.id}: ${s.file} no longer contains ${s.call}`);
  }
});

test('FLOOR 1 secrets-stay-local: a probable secret stops the model call', async () => {
  let asked = 0;
  const r = createSelfReviewer({ ask: async () => (asked++, { text: '{}' }), scan: async () => true });
  const out = await r.review({ key: 'ABC-1', plan: 'p', criteria: [], diff: 'x', files: [] });
  assert.equal(out.ok, false);
  assert.match(out.ok ? '' : out.reason, /probable secret/);
  assert.equal(asked, 0, 'nothing was sent to the model');
});

test('FLOOR 2 no-force-or-protected-push: no force push, no protected or default branch, at every layer', async () => {
  for (const args of [['push', '--force'], ['push', '-f', 'origin', 'x'], ['push', '--force-with-lease', 'origin', 'x'], ['push', 'origin', 'main'], ['push']]) {
    assert.ok(allowListRefusal('git', args), `live allow-list refuses git ${args.join(' ')}`);
    assert.ok(pipelineGitRefusal(args), `the pipeline refuses git ${args.join(' ')}`);
  }
  assert.ok(allowListRefusal('gh', ['pr', 'create', '--head', 'main', '--title', 't', '--body', 'b']), 'no PR from a protected head');
  assert.ok(protectedBy('main') && protectedBy('release/1.2') && protectedBy('develop'));
  const ran: string[][] = [];
  const git = new PipelineGit({ run: async (_c: string, a: string[]) => (ran.push(a), { code: 0, stdout: 'main\n', stderr: '' }) } as never, '/w');
  const pushed = await git.push('main');
  assert.equal(pushed.ok, false);
  assert.ok(!ran.some((a) => a[0] === 'push'), 'git push was never run for main');
});

test('FLOOR 3 provenance-marker: markWrite marks every text, in every format', () => {
  for (const f of ['markdown', 'jira', 'html', 'plain'] as const) {
    const out = markWrite('A comment', 'run-1', f);
    assert.ok(hasProvenanceMarker(out), f);
    assert.match(out, /Written by J\.O\.B\.S/);
  }
  assert.equal(markWrite(markWrite('x', 'run-1'), 'run-1'), markWrite('x', 'run-1'), 'idempotent');
});

test('FLOOR 4 kill-switch: engaged, no question is asked and no tool runs', async () => {
  let asked = 0;
  const warned: string[] = [];
  const gate = killGate(() => 'stopped (kill switch)', (m) => warned.push(m), async () => (asked++, true));
  assert.equal(await gate('J.O.B.S: Commit?', 'd', 'Commit'), false);
  assert.equal(asked, 0);
  assert.equal(warned.length, 1);
  const def = LM_TOOLS.find((t) => t.name === 'jobs_devAgent')!;
  let ran = 0;
  const deps = {
    sidecar: {
      async request<T>(m: string): Promise<T> {
        return (m === 'control/status' ? { stopped: true } : { mode: 'dev' }) as T;
      },
    },
    degraded: () => undefined,
    storagePath: '/s',
    workspaceRoot: () => '/w',
    devAgent: async () => (ran++, 'ran'),
    trace: () => undefined,
  } as unknown as LmToolDeps;
  assert.match(await invokeGuarded(def, { task: 't' }, deps), /kill switch/);
  assert.equal(ran, 0);
});

test('FLOOR 5 spend-never-outward: spend text is refused in a commit message, a gh text and a marked write', () => {
  assert.match(pipelineGitRefusal(['commit', '-m', 'Remaining Budget: $41.20']) ?? '', /spend or budget/);
  assert.match(allowListRefusal('gh', ['pr', 'create', '--head', 'feature/x', '--title', 't', '--body', '$108.80 used of $150']) ?? '', /spend or budget/);
  assert.throws(() => markWrite('Remaining Budget: $41.20', 'run-1'), SpendInTextError);
});

test('a floor id in jobs.rules.warn changes nothing, and an amber line says so (once)', () => {
  const lines: string[] = [];
  configureHardlines({ warn: () => [...FLOOR_IDS, 'not-a-hardline', 7], trace: (l) => lines.push(l) });
  try {
    for (const id of FLOOR_IDS) assert.equal(hardlines.check(id), 'refuse', id);
    assert.equal(hardlines.warnedRules().size, 0, 'no rule is warned by a floor id');
    assert.equal(hardlines.warnCounts().size, 0);
    for (const id of FLOOR_IDS) assert.equal(lines.filter((l) => l.includes(`AMBER ${id} is on the floor and is ALWAYS enforced`)).length, 1, `${id}: one amber line`);
    assert.equal(lines.filter((l) => l.includes('not-a-hardline')).length, 1);
    // the floor behaves as without the setting
    assert.ok(pipelineGitRefusal(['push', '--force']));
    assert.throws(() => markWrite('Remaining Budget: $41.20', 'run-1'), SpendInTextError);
  } finally {
    resetHardlines();
  }
});
