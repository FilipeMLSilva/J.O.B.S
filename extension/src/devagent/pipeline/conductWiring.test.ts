// The conductor DRIVES the run. A green conductor module proves nothing about the path that runs, so these drive `PipelineSession` itself over three real temp git repos
// (worktrees on), with the writer's model call scripted: a plan with three sub-plans runs as three writers, each in its own worktree with only its own items and toolset, at most
// MAX_AT_ONCE at once, and a failing sub-plan stops only its dependents.

import '../../testEnv.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import type { CommandResult } from '../../wizard/types.js';
import type { DevAgentInput, DevAgentResult, DevAgentUi } from '../engine.js';
import { cloneWorld } from '../../testFixtures/gitTemplate.js';
import { MAX_AT_ONCE } from '../conductor/conductor.js';
import { PipelineGit } from './gitOps.js';
import { buildMultiRepo } from './multiRepo.js';
import type { PlanResult } from './plan.js';
import type { StructuredPlan, SubPlan } from './planContract.js';
import { DEFAULT_PR_TITLE } from './publish.js';
import { RepoMap } from './repos.js';
import { PipelineSession, pipelineResultText, stopNeedsYou, type PipelineLocalResult, type WorktreeSupport } from './session.js';
import { sessionSource } from '../../testFixtures/sessionSource.js';

const REPOS = ['ghe.example.test/acme/svc-a', 'ghe.example.test/acme/svc-b', 'ghe.example.test/acme/svc-c'] as const;
const DIRS = ['svc-a', 'svc-b', 'svc-c'] as const;
const BRANCH = 'feature/ABC-123-three-parts';

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

interface World {
  root: string;
  dirs: string[];
  storage: string;
  done: () => void;
}

function makeWorld(): World {
  const p = cloneWorld('jobs-conduct-', 'conduct3', (root) => {
    const storage = join(root, 'storage');
    mkdirSync(storage);
    const dirs = DIRS.map((name) => {
      const dir = join(root, name);
      const bare = join(root, `${name}-origin.git`);
      mkdirSync(dir);
      git(root, 'init', '-q', '--bare', '-b', 'main', bare);
      git(dir, 'init', '-q', '-b', 'main');
      for (const [k, v] of [['user.email', 'dev@example.invalid'], ['user.name', 'Dev'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']] as const) git(dir, 'config', k, v);
      writeFileSync(join(dir, 'README.md'), `${name}\n`);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'ABC-1 initial');
      git(dir, 'remote', 'add', 'origin', bare.replace(/\\/g, '/'));
      git(dir, 'push', '-q', 'origin', 'main');
      git(dir, 'remote', 'set-head', 'origin', 'main');
      return dir;
    });
    return { root, dirs, storage };
  });
  return { ...p, done: () => rmSync(p.root, { recursive: true, force: true }) };
}

class ScriptedUi implements DevAgentUi {
  asked: string[] = [];
  async confirm(title: string): Promise<boolean> {
    this.asked.push(title);
    return true;
  }
  info(): void {}
  warn(): void {}
  error(): void {}
}

const tool = (id: string) => ({ id });
/** Three sub-plans, one per repository, each with its own items and its own (distinct) toolset. `over` changes the dependencies. */
function planOf(over: { dependsOn?: Record<string, string[]> } = {}): StructuredPlan {
  const sub = (id: string, i: number, extraTools: string[]): SubPlan => ({
    id,
    repo: REPOS[i]!,
    dependsOn: over.dependsOn?.[id] ?? [],
    agent: 'Default',
    model: `model-${id}`,
    items: [{ id: `item-${id}`, files: [{ path: `src/${id}.js`, repo: REPOS[i]!, create: true } as never], criterion: i + 1 }],
    capabilities: ['edit.worktree'],
    criteria: [i + 1],
    toolset: { tools: [tool(`tool_${id}`), ...extraTools.map(tool)], playbooks: [] },
  });
  return {
    plan: 'p',
    items: [],
    criteriaMapping: [{ criterion: 1, items: ['item-a'] }, { criterion: 2, items: ['item-b'] }, { criterion: 3, items: ['item-c'] }],
    capabilities: ['edit.worktree'],
    risks: [],
    subPlans: [sub('a', 0, []), sub('b', 1, ['shared_b']), sub('c', 2, [])],
  } as StructuredPlan;
}

interface Seen {
  sub: string;
  items: string[];
  tools: string[];
  model: string;
  lane?: string;
  cwd?: string;
}

function rig(w: World, opts: { plan: StructuredPlan; failing?: string[]; together?: number; atOnce?: number }) {
  const ui = new ScriptedUi();
  const traces: string[] = [];
  const seen: Seen[] = [];
  const gh: { args: string[]; cwd?: string }[] = [];
  const runner = new NodeCommandRunner();
  const routing = REPOS.map((name, i) => ({ name, path: w.dirs[i]! }));
  const map = new RepoMap(routing, w.dirs[0]!, REPOS[0]);
  const multi = buildMultiRepo({ routing, root: w.dirs[0]!, primaryName: REPOS[0], runner, storagePath: w.storage, probe: async () => ({ testCommand: 'npm test' }) }, map)!;
  let now = 0;
  const peak = { value: 0 };
  const engine = {
    async run(input: DevAgentInput): Promise<DevAgentResult> {
      if (input.task?.startsWith('The code change is written and approved')) return { kind: 'nothing', message: 'covered' };
      const sub = input.slot!.sub;
      seen.push({ sub: sub.id, items: sub.items.map((i) => i.id), tools: (sub.toolset?.tools ?? []).map((t) => t.id), model: sub.model, ...(input.lane ? { lane: input.lane } : {}), ...(input.cwd ? { cwd: input.cwd } : {}) });
      now++;
      peak.value = Math.max(peak.value, now);
      // a barrier: each writer waits (bounded) for its siblings, so "side by side" is measured, not assumed (a worktree takes git time to make)
      for (const t0 = Date.now(); now < (opts.together ?? 1) && Date.now() - t0 < 8000; ) await new Promise((r) => setTimeout(r, 10));
      now--;
      if (opts.failing?.includes(sub.id)) return { kind: 'refused', reason: `scripted: ${sub.id} cannot be written` };
      const entry = map.resolve(sub.repo);
      if (!entry.ok) return { kind: 'refused', reason: entry.reason };
      let root = input.cwd!;
      if (!entry.entry.primary) {
        const out = await input.beforeApply!([entry.entry]);
        if (typeof out === 'string') return { kind: 'refused', reason: out };
        root = out?.roots[entry.entry.name] ?? entry.entry.root;
      }
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, 'src', `${sub.id}.js`), `part ${sub.id}\n`);
      return { kind: 'applied', summary: `Part ${sub.id}.`, files: [{ path: `src/${sub.id}.js`, repo: entry.entry.name, added: 1, removed: 0 }], uncommitted: [`src/${sub.id}.js`] };
    },
  };
  const worktrees: WorktreeSupport = { gitFor: (path) => new PipelineGit(runner, path), cleanup: { enabled: () => false } };
  const session = new PipelineSession({
    engine,
    git: new PipelineGit(runner, w.dirs[0]!),
    root: w.dirs[0]!,
    worktrees,
    repos: multi,
    plan: { generate: async (): Promise<PlanResult> => ({ ok: true, text: '## Files\n- a\n## Approach\n- b\n## Criteria mapping\n- c\n## Risks\n- d\n## Test plan\n- e\n', structured: opts.plan }) },
    tickets: { getTicket: async (id) => ({ id, title: 'Three parts', description: 'Acceptance criteria:\nACC-1: Part a.\nACC-2: Part b.\nACC-3: Part c.', repo: REPOS[0], labels: [] }) },
    sidecar: {
      async request<T>(method: string): Promise<T> {
        if (method === 'adhoc/branchName') return { branch: BRANCH } as T;
        if (method === 'review/scanSecrets') return { found: false, count: 0, labels: [] } as T;
        if (method === 'devagent/validate') return { status: 'validated', verdicts: [1, 2, 3].map((n) => ({ acc: `ACC-${n}`, met: true, reason: 'read it' })) } as T;
        if (method === 'devagent/stepFailed') return { incidentReport: '<storage>/incident-reports/devagent-step.md' } as T;
        throw new Error(`unscripted ${method}`);
      },
    },
    storagePath: w.storage,
    ui,
    ...(opts.atOnce !== undefined ? { agentsAtOnce: () => opts.atOnce } : {}),
    settings: () => ({ commitMessage: '{TICKET} {headline}', branchPattern: 'feature/{TICKET}-{slug}' }),
    trace: (l) => traces.push(l),
    checks: {
      runner: { run: async () => ({ code: 0, output: 'ok', timedOut: false, ms: 1 }) },
      root: w.dirs[0]!,
      probe: { tool: async () => false, devices: async () => 0 },
      commands: async () => ({ test: 'npm test', source: 'the repo profile' }),
      checkout: (root) => ({ cwd: root ?? w.dirs[0]!, addDirs: [] }),
    },
    publish: {
      cwd: w.dirs[0]!,
      repo: async () => REPOS[0],
      settings: () => ({ prTitle: DEFAULT_PR_TITLE, allowWithoutAsking: false }),
      now: () => new Date('2026-11-22T09:00:00.000Z'),
      gh: {
        async run(_c: string, args: string[], o?: { cwd?: string }): Promise<CommandResult> {
          gh.push({ args, cwd: o?.cwd });
          if (args[1] === 'list') return { code: 0, stdout: '[]', stderr: '' };
          if (args[1] === 'create') return { code: 0, stdout: `https://ghe.example.test/${args[args.indexOf('--repo') + 1]!.replace('ghe.example.test/', '')}/pull/7\n`, stderr: '' };
          return { code: 1, stdout: '', stderr: 'unscripted' };
        },
      },
    },
  });
  return { session, traces, seen, peak, gh, ui };
}

const wt = (w: World, i: number): string => join(w.root, `${DIRS[i]}-worktrees`, 'feature-ABC-123-three-parts');

test('D1 (a)-(c): a 3-sub-plan plan runs as 3 writers: 3 worktrees, each writer gets only its own items and toolset and model, at most MAX_AT_ONCE at once', { timeout: 120_000 }, async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { plan: planOf(), together: 3 });
    const out = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', pipelineResultText(out));
    // (a) three worktrees were made, one per repository, each holding its own part (and the person's folders were not touched)
    for (let i = 0; i < 3; i++) {
      assert.ok(existsSync(wt(w, i)), `worktree ${i} exists`);
      assert.equal(readFileSync(join(wt(w, i), 'src', `${'abc'[i]}.js`), 'utf8'), `part ${'abc'[i]}\n`);
      assert.ok(!existsSync(join(w.dirs[i]!, 'src')), `folder ${i} untouched`);
    }
    // (b) one writer per sub-plan, each with ONLY its own items, toolset and model (never the merge of the three)
    assert.equal(t.seen.length, 3, JSON.stringify(t.seen));
    for (const id of ['a', 'b', 'c']) {
      const s = t.seen.filter((x) => x.sub === id);
      assert.equal(s.length, 1, `one writer call for ${id}`);
      assert.deepEqual(s[0]!.items, [`item-${id}`]);
      assert.deepEqual(s[0]!.tools, id === 'b' ? ['tool_b', 'shared_b'] : [`tool_${id}`]);
      assert.equal(s[0]!.model, `model-${id}`);
    }
    // (c) they ran side by side, never more than the cap
    assert.ok(t.peak.value <= MAX_AT_ONCE, `peak ${t.peak.value}`);
    assert.equal(t.peak.value, 3, 'the three independent sub-plans ran at the same time');
    assert.deepEqual([...new Set(t.seen.map((s) => s.lane))].sort(), ['a', 'b', 'c'], 'each writer has its own lane in the engine');
    // every repository got its own commit
    for (let i = 0; i < 3; i++) assert.match(git(wt(w, i), 'log', '-1', '--format=%s'), /^ABC-123 Three parts$/, `commit in ${DIRS[i]}`);
    assert.ok(t.traces.some((l) => /conductor: a starts/.test(l)), 'the conductor said so in Activity');
  } finally {
    w.done();
  }
});

test('D1 (d): a failing sub-plan stops only its dependents; the independent one is done and its edit kept, and the stop is Needs you naming both', { timeout: 120_000 }, async () => {
  const w = makeWorld();
  try {
    // c depends on b; a is independent. b fails.
    const t = rig(w, { plan: planOf({ dependsOn: { c: ['b'] } }), failing: ['b'] });
    const out: PipelineLocalResult = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'uncommitted', pipelineResultText(out));
    const text = stopNeedsYou(out) ?? '';
    assert.match(text, /b: failed \(.*scripted: b cannot be written/);
    assert.match(text, /c: did not run \(it depends on b, which failed\)/);
    assert.ok(!/a: (failed|did not run)/.test(text), 'a was not stopped');
    assert.deepEqual(t.seen.map((s) => s.sub).sort(), ['a', 'b'], 'c never ran');
    assert.equal(readFileSync(join(wt(w, 0), 'src', 'a.js'), 'utf8'), 'part a\n', 'the independent sub-plan finished and its edit is kept');
    assert.ok(!existsSync(join(wt(w, 2), 'src')), 'c wrote nothing');
  } finally {
    w.done();
  }
});

test('D1 wiring: Development goes through conduct() (the merge is only for the Tests step), and a writer re-entry after a lane escalation is wired', () => {
  const s = sessionSource();
  assert.match(s, /await conduct\(subs, \{/);
  assert.match(s, /step === 'development' \? this\.conductDevelopment\(ctx, st, extra, scoped\) : scoped\(extra\)/);
  assert.match(s, /this\.enterLane\(st, st\.memo\.planStructured, saved\)/);
  assert.match(s, /Lane: the writer runs again for the new plan[\s\S]{0,200}phase = 'development';/);
});

test('D4 (8): the conductor reads its cap from jobs.pipeline.agentsAtOnce (not the constant): 3 independent sub-plans with a cap of 2 never run 3 at once', { timeout: 120_000 }, async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { plan: planOf(), together: 3, atOnce: 2 });
    const out = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', pipelineResultText(out));
    assert.equal(t.peak.value, 2, 'the setting capped it at 2 (the constant would have allowed 3)');
  } finally {
    w.done();
  }
});
