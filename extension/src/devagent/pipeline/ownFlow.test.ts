// A run that reads the person's own "Develop a ticket": what is left out is not done and the pull request says so, a question holds the run, a notice never does.
import '../../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Recipe } from '../../flows/lines.js';
import { FakeUi } from '../fakePorts.js';
import { createApprovalPort } from '../../autonomy/approvals.js';
import { gateOptions } from './gateOptions.js';
import { PipelineSession } from './session.js';
import { stopNeedsYou } from './sessionParts.js';

const KEY = 'ABC-123';
const BRANCH = 'feature/ABC-123-add-a-thing';
type Answer = { action: string; instructions?: string };
interface Opts {
  recipe?: Partial<Recipe> | Error;
  /** To the person's own questions, one after another. */
  answers?: Answer[];
  tell?: () => Promise<void>;
  task?: string;
  review?: 'pass' | 'never';
}

function rig(o: Opts = {}) {
  let dirty: string[] = [];
  let body = '';
  const log: string[] = [];
  const tasks: string[] = [];
  const traces: string[] = [];
  const answers = [...(o.answers ?? [])];
  const ui = Object.assign(new FakeUi(true), {
    confirmGate: async (title: string, _detail: string, _label: string, meta?: { action?: string; gate?: { step: string } }): Promise<Answer> => {
      const own = /^Look at it\?/.test(title);
      if (own) (log.push('asked'), assert.deepEqual([meta?.action, meta?.gate?.step], ['own-question', 'own-question']));
      return own ? (answers.shift() ?? { action: 'approve' }) : { action: 'approve' };
    },
  });
  const git = {
    currentBranch: async () => ({ kind: 'branch', name: BRANCH }), defaultBranch: async () => 'main', statusPaths: async () => [...dirty], filesChanged: async () => [...dirty],
    branchDiff: async () => '', blockedFiles: async () => [], pendingDiff: async () => '', commit: async () => (log.push('commit'), (dirty = []), { ok: true, sha: 'abc1234' }),
    localBranchExists: async () => true, remoteBranchExists: async () => true, fetchBranch: async () => ({ ok: true }), switchTo: async () => ({ ok: true }), createBranch: async () => ({ ok: true }),
    pullFastForward: async () => ({ ok: true }), diffStat: async () => '', remoteUrl: async () => 'origin-url', push: async () => (log.push('push'), { ok: true }),
    changeStat: async () => dirty.map((path) => ({ path, added: 1, removed: 0 })),
  };
  let writes = 0;
  const session = new PipelineSession({
    engine: {
      run: async (i: { task?: string }) => {
        if (i.task?.startsWith('The code change is written and approved')) return log.push('tests'), { kind: 'nothing', message: 'covered' };
        log.push('write');
        tasks.push(i.task ?? '');
        dirty = ['src/a.ts'];
        return { kind: 'applied', summary: 's', files: [{ path: 'src/a.ts', added: ++writes, removed: 0 }], uncommitted: ['src/a.ts'] };
      },
    },
    git,
    tickets: { getTicket: async () => ({ id: KEY, title: 'Add a thing', description: 'Acceptance criteria:\nACC-1: There is a thing.', repo: 'acme/app', labels: [] }) },
    sidecar: { request: async (m: string) => (m === 'adhoc/branchName' ? { branch: BRANCH } : m === 'review/scanSecrets' ? { found: false, count: 0, labels: [] } : m === 'devagent/validate' ? { status: 'validated', verdicts: [{ acc: 'ACC-1', met: true, reason: 'r' }] } : {}) },
    storagePath: '<storage>', ui, settings: () => ({ commitMessage: '{TICKET} {headline}', branchPattern: 'feature/{TICKET}-{slug}' }), trace: (l: string) => traces.push(l), root: '/repo',
    ...(o.recipe ? { recipe: async () => { if (o.recipe instanceof Error) throw o.recipe; return { flow: 'mine', name: 'Mine', picks: {}, without: [], after: {}, ...o.recipe }; } } : {}),
    tell: o.tell ?? (async (x: { text: string }) => void log.push(`told ${x.text}`)),
    selfReview: { review: async () => (log.push('review'), { ok: true, verdict: 'pass', findings: [], criteria: [], model: 't' }) },
    docs: { layout: async () => (log.push('docs'), undefined), generateEach: async () => ({ kind: 'no_sources' }) },
    checks: { runner: { run: async () => (log.push('check'), { code: 0, output: 'ok', timedOut: false, ms: 1 }) }, root: '/repo', commands: async () => ({ test: 'npm test', source: 'p' }), checkout: () => ({ cwd: '/repo', addDirs: [] }) },
    publish: {
      cwd: '/repo', repo: async () => 'ghe.example.test/acme/app', settings: () => ({ prTitle: '{TICKET} {title}', allowWithoutAsking: false }), writeFile: async () => undefined,
      gh: { run: async (_c: string, a: string[]) => {
        if (a[1] === 'list') return { code: 0, stdout: '[]', stderr: '' };
        if (a[1] === 'create') (log.push('pr'), (body = a[a.indexOf('--body') + 1] ?? ''));
        return { code: 0, stdout: 'https://ghe.example.test/acme/app/pull/7\n', stderr: '' };
      } },
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { log, tasks, traces, body: () => body, run: async (): Promise<any> => session.run({ ticketKey: KEY, ...(o.task ? { task: o.task } : {}) }) };
}
const ask = { id: 'q', use: 'ask.go-on' as const, text: 'Look at it?' };
const note = { id: 'n', use: 'tell.notify' as const, text: 'It is there' };

test('no recipe, an empty one and one that cannot be read are the same run', async () => {
  const plain = rig();
  const end = await plain.run();
  assert.equal(end.kind, 'delivered', JSON.stringify(end));
  for (const step of ['tests', 'review', 'docs', 'check', 'commit', 'push', 'pr']) assert.ok(plain.log.includes(step), `${step}: ${plain.log.join(' ')}`);
  for (const recipe of [{}, new Error('EACCES')]) {
    const r = rig({ recipe });
    assert.equal((await r.run()).kind, 'delivered');
    assert.deepEqual(r.log, plain.log);
  }
  const bad = rig({ recipe: new Error('EACCES') });
  await bad.run();
  assert.ok(bad.traces.some((l) => /could not be read, so this run goes the original way: EACCES/.test(l)));
});

test('what is left out is not done, the rest is, and the pull request says so', async () => {
  for (const [m, step, says] of [['tests', 'tests', /No tests were written/], ['self-review', 'review', /did not review this change/], ['docs', 'docs', /documentation was not looked at/]] as const) {
    const r = rig({ recipe: { without: [m] } });
    const out = await r.run();
    assert.equal(out.kind, 'delivered', `${m}: ${JSON.stringify(out)}`);
    assert.ok(!r.log.includes(step), `${m}: ${r.log.join(' ')}`);
    for (const other of ['tests', 'review', 'docs'].filter((x) => x !== step)) assert.ok(r.log.includes(other), `${m} leaves ${other} in`);
    assert.ok(r.log.includes('check'), 'the checks always run');
    assert.match(r.body(), says, `${m} in the pull request`);
  }
});

test('all three left out: the checks still run before the commit', async () => {
  const r = rig({ recipe: { without: ['tests', 'self-review', 'docs'] } });
  assert.equal((await r.run()).kind, 'delivered');
  assert.deepEqual(r.log.filter((l, i) => l !== r.log[i - 1]), ['write', 'check', 'commit', 'push', 'pr']);
  for (const says of [/No tests were written/, /did not review/, /was not looked at/]) assert.match(r.body(), says);
});

test('a question holds the run: yes goes on, no ends it with its work kept', async () => {
  const yes = rig({ recipe: { after: { checks: [ask] } } });
  assert.equal((await yes.run()).kind, 'delivered');
  assert.equal(yes.log.filter((l) => l === 'asked').length, 1);
  assert.ok(yes.log.indexOf('check') < yes.log.indexOf('asked') && yes.log.indexOf('asked') < yes.log.indexOf('commit'), yes.log.join(' '));
  for (const m of ['research', 'planning', 'development', 'tests', 'self-review', 'checks', 'docs'] as const) {
    const no = rig({ recipe: { after: { [m]: [ask] } }, answers: [{ action: 'decline' }] });
    const out = await no.run();
    assert.equal(out.kind, 'uncommitted', m);
    assert.match(out.reason, new RegExp(`your question after ${m}`));
    assert.ok(!no.log.includes('commit'), `${m}: ${no.log.join(' ')}`);
    assert.equal(no.log.includes('write'), m !== 'research' && m !== 'planning', m);
  }
});

test('words go to Development, and the question is not asked again', async () => {
  const late = rig({ recipe: { after: { checks: [ask] } }, answers: [{ action: 'revise', instructions: 'Call it b' }] });
  assert.equal((await late.run()).kind, 'delivered');
  assert.equal(late.tasks.length, 2);
  assert.match(late.tasks[1]!, /Call it b/);
  assert.equal(late.log.filter((l) => l === 'asked').length, 1);
  assert.ok(late.log.lastIndexOf('check') > late.log.lastIndexOf('write'), 'what was written again is checked again');
  const early = rig({ recipe: { after: { planning: [ask] } }, answers: [{ action: 'revise', instructions: 'Call it b' }], task: 'Address the comment of Ana' });
  assert.equal((await early.run()).kind, 'delivered');
  assert.equal(early.tasks.length, 1, 'nothing was written yet: one round');
  assert.match(early.tasks[0]!, /Address the comment of Ana[\s\S]*Call it b/, 'what the run was started for stays');
});

test('a notice is shown once and never holds the run', async () => {
  const r = rig({ recipe: { after: { development: [note], pr: [note] } } });
  assert.equal((await r.run()).kind, 'delivered');
  assert.equal(r.log.filter((l) => l === 'told It is there').length, 2);
  assert.equal(r.log.at(-1), 'told It is there', 'the one after the pull request comes last');
  const broken = rig({ recipe: { after: { development: [note] } }, tell: async () => { throw new Error('no window'); } });
  assert.equal((await broken.run()).kind, 'delivered');
  assert.ok(broken.traces.some((l) => /your notice after development could not be shown: no window/.test(l)));
});

test('the question is the person\'s alone: no autonomy answers it, and its card has its own words', async () => {
  let asked = 0;
  const port = createApprovalPort({ ask: async () => (asked++, true), autonomous: () => true, allowPushAndPr: () => true, trace: () => undefined });
  await port.ui(new FakeUi(true)).confirm('Look at it?', '', 'Go on', { action: 'own-question', subject: KEY } as never);
  await port.request({ action: 'own-question', title: 'Look at it?', detail: '', label: 'Go on' } as never);
  assert.ok(asked >= 1, 'asked with everything set to go by itself');
  assert.deepEqual(gateOptions('own-question').map((o) => [o.label, o.action]), [['Go on', 'approve'], ['Stop', 'decline'], [gateOptions('self-review').at(-1)!.label, 'revise']]);
});

test('a flow that ends early ends there, as it should: nothing is committed, and it is no stop that needs the person', async () => {
  const until = async (m: 'research' | 'planning' | 'development' | 'tests' | 'checks') => {
    const r = rig({ recipe: { until: m } });
    const out = await r.run();
    assert.deepEqual([out.kind, out.ended], ['uncommitted', true], `${m}: ${JSON.stringify(out)}`);
    assert.match(out.reason, /Your flow "Mine" ends after/);
    assert.equal(stopNeedsYou(out), undefined);
    assert.ok(!r.log.includes('commit') && !r.log.includes('push'), r.log.join(' '));
    return r.log.filter((l, i) => l !== r.log[i - 1]);
  };
  assert.deepEqual(await until('research'), []);
  assert.deepEqual(await until('planning'), []);
  assert.deepEqual(await until('development'), ['write']);
  assert.deepEqual((await until('tests')).slice(0, 2), ['write', 'tests']);
  assert.ok((await until('checks')).includes('check'));
});
