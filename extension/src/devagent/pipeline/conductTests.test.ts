// B8d D2: the Tests step runs per sub-plan through conduct(), each writer in its OWN worktree (Opus ruling 1 after D1). Drives PipelineSession over real temp git repos with the
// writer scripted at the engine seam, like conductWiring.test.ts.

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
import { FLOW_EDGES, PipelineSession, pipelineResultText, stopNeedsYou, type PipelineLocalResult, type WorktreeSupport } from './session.js';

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

function rig(w: World, opts: { plan: StructuredPlan; failing?: string[]; failingTests?: string[]; together?: number }) {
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
  const testCalls: { sub: string; lane?: string; files: string[]; repoFiles: string[] }[] = [];
  const engine = {
    async run(input: DevAgentInput): Promise<DevAgentResult> {
      if (input.task?.startsWith('The code change is written and approved')) {
        // the Tests step: record who wrote, and write a test file ONLY where the writer was told to (its own sub-plan's worktree)
        const id = input.slot?.sub.id ?? 'none';
        testCalls.push({ sub: id, ...(input.lane ? { lane: input.lane } : {}), files: input.files ?? [], repoFiles: (input.repoFiles ?? []).map((f) => f.repo) });
        if (opts.failingTests?.includes(id)) return { kind: 'refused', reason: `scripted: the ${id} tests cannot be written` };
        const entry = input.slot ? map.resolve(input.slot.sub.repo) : undefined;
        if (!entry?.ok) return { kind: 'nothing', message: 'no slot' };
        let root = input.cwd!;
        if (!entry.entry.primary) {
          const out = await input.beforeApply!([entry.entry]);
          if (typeof out === 'string') return { kind: 'refused', reason: out };
          root = out?.roots[entry.entry.name] ?? entry.entry.root;
        }
        mkdirSync(join(root, 'src'), { recursive: true });
        writeFileSync(join(root, 'src', `${id}.test.js`), `test ${id}
`);
        return { kind: 'applied', summary: `Tests ${id}.`, files: [{ path: `src/${id}.test.js`, repo: entry.entry.name, added: 1, removed: 0 }], uncommitted: [`src/${id}.test.js`] };
      }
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
  return { session, traces, seen, peak, gh, ui, testCalls };
}

const wt = (w: World, i: number): string => join(w.root, `${DIRS[i]}-worktrees`, 'feature-ABC-123-three-parts');

test('D2 (3): a 2-sub-plan run Tests step runs one writer per sub-plan (through conduct), each writing only in its OWN worktree', { timeout: 120_000 }, async () => {
  const w = makeWorld();
  try {
    const plan = planOf();
    plan.subPlans = plan.subPlans!.slice(0, 2); // a (svc-a) and b (svc-b)
    plan.criteriaMapping = plan.criteriaMapping.slice(0, 2);
    const t = rig(w, { plan, together: 1 });
    const out = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', pipelineResultText(out));
    // one Tests writer per sub-plan, each in its own lane, none with the merged 'main' slot
    assert.deepEqual(t.testCalls.map((c) => c.sub).sort(), ['a', 'b'], JSON.stringify(t.testCalls));
    assert.deepEqual(t.testCalls.map((c) => c.lane).sort(), ['a', 'b']);
    // each wrote ONLY in its own repository's worktree
    assert.equal(readFileSync(join(wt(w, 0), 'src', 'a.test.js'), 'utf8'), `test a
`);
    assert.equal(readFileSync(join(wt(w, 1), 'src', 'b.test.js'), 'utf8'), `test b
`);
    assert.ok(!existsSync(join(wt(w, 0), 'src', 'b.test.js')), 'the b test is not in the a worktree');
    assert.ok(!existsSync(join(wt(w, 1), 'src', 'a.test.js')), 'the a test is not in the b worktree');
    assert.ok(!existsSync(join(w.dirs[0]!, 'src')) && !existsSync(join(w.dirs[1]!, 'src')), 'the person folders were not touched');
    // and each writer was handed only its own repository's files (the other repo's change is not its territory)
    const a = t.testCalls.find((c) => c.sub === 'a')!;
    const b = t.testCalls.find((c) => c.sub === 'b')!;
    assert.ok(!a.repoFiles.includes(REPOS[1]), JSON.stringify(a));
    assert.ok(!b.files.length || b.repoFiles.every((r) => r === REPOS[1]), JSON.stringify(b));
    assert.ok(t.traces.some((l) => /conductor: a starts/.test(l)));
  } finally {
    w.done();
  }
});

test('D4 (2): a failed sub-plan in the Tests step STOPS at Needs you, as in Development (never just traced); the finished one keeps its tests', { timeout: 120_000 }, async () => {
  const w = makeWorld();
  try {
    const plan = planOf();
    plan.subPlans = plan.subPlans!.slice(0, 2);
    plan.criteriaMapping = plan.criteriaMapping.slice(0, 2);
    const t = rig(w, { plan, failingTests: ['b'] });
    const out: PipelineLocalResult = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'uncommitted', pipelineResultText(out));
    assert.match(stopNeedsYou(out) ?? '', /b: failed \(.*scripted: the b tests cannot be written/);
    assert.equal(readFileSync(join(wt(w, 0), 'src', 'a.test.js'), 'utf8'), 'test a\n', 'the sub-plan that finished keeps its tests');
    assert.equal(t.gh.filter((g) => g.args[1] === 'create').length, 0, 'nothing was pushed or opened');
  } finally {
    w.done();
  }
});

test('D4 (3): a missing flow edge ends the run as a clean Needs-you stop with a breakage report, never an unhandled exception', { timeout: 120_000 }, async () => {
  const w = makeWorld();
  const edges = FLOW_EDGES as unknown as { from: string; to: string }[];
  // Tests runs before Self-Review
  const at = edges.findIndex((e) => e.from === 'tests' && e.to === 'self-review');
  assert.ok(at >= 0);
  const removed = edges.splice(at, 1); // plant a gap: Tests -> Self-Review no longer exists
  try {
    const plan = planOf();
    plan.subPlans = plan.subPlans!.slice(0, 2);
    plan.criteriaMapping = plan.criteriaMapping.slice(0, 2);
    const t = rig(w, { plan });
    const out: PipelineLocalResult = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'uncommitted', pipelineResultText(out));
    assert.match(stopNeedsYou(out) ?? '', /flow/i);
    assert.match(out.kind === 'uncommitted' ? (out.incidentReport ?? '') : '', /incident-reports/, 'a breakage report was written');
    assert.ok(t.traces.some((l) => /flow: .* is not a step of the one loop/.test(l)), 'the gap is traced');
  } finally {
    edges.splice(at, 0, ...removed);
    w.done();
  }
});
