// Through the whole pipeline session: the writer, the git steps, the checks, the checker and the publish step all use the run's
// worktree; the person's own folder keeps its branch and its uncommitted work; a diverged branch or a failed install is a stop that
// names what it is and writes a breakage report; several repos each get their own worktree; a delivered run gives its worktree back
// (only when everything is pushed), and a run that was not pushed keeps it. REAL git, bare origins, scripted writer / gh / checks.

import { sharded } from '../../testFixtures/shard.js';
import '../../testEnv.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandResult } from '../../wizard/types.js';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import type { DevAgentInput, DevAgentResult, DevAgentUi } from '../engine.js';
import { PipelineGit } from './gitOps.js';
import { buildMultiRepo } from './multiRepo.js';
import { DEFAULT_PR_TITLE } from './publish.js';
import { RepoMap } from './repos.js';
import { PipelineSession, pipelineResultText, type WorktreeSupport } from './session.js';
import { MemoryRunMemory, type RunMemory } from './runMemory.js';
import { cloneWorld } from '../../testFixtures/gitTemplate.js';
import { GateRegistry, type GateAnswer } from './gates.js';
import { stopNeedsYou } from './session.js';
import { SetupState } from './setup.js';
import type { CheckRun } from './checks.js';
import type { SuiteConfig } from './checkTools.js';
import type { TestValidateInput, TestValidatorPort } from './testValidate.js';
import type { ProofBundle, TestingPort } from '../../testing/proof.js';
import type { SuiteProbe } from './testRun.js';
import { NONE_SKIPPED } from '../../autonomy/perGate.js';
import { MAX_REVISE_ROUNDS } from './session.js';
import { configureHardlines, resetHardlines } from '../../hardlines/check.js';
import { CriteriaMarks, MemoryMarksStore, setCriteriaMarks } from '../../acceptance/marks.js';

const test = sharded(4);

const API = 'ghe.example.test/acme/widget-api';
const WEB = 'ghe.example.test/acme/widget-web';
const BRANCH = 'feature/ABC-123-add-a-colour';

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

interface World {
  root: string;
  api: string;
  web: string;
  storage: string;
  origins: { api: string; web: string };
  done: () => void;
}

function makeWorld(): World {
  const p = cloneWorld('jobs-wts-', 'wts', (root) => {
    const storage = join(root, 'storage');
    mkdirSync(storage);
    const make = (name: string): { dir: string; origin: string } => {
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
      return { dir, origin: bare };
    };
    const api = make('widget-api');
    const web = make('widget-web');
    return { root, api: api.dir, web: web.dir, storage, origins: { api: api.origin, web: web.origin } };
  });
  return { ...p, done: () => rmSync(p.root, { recursive: true, force: true }) };
}

/** How a scripted host answers a gate question: an answer, an error, or nothing at all. `undefined`: the plain Yes / No of `answers`. */
type GateScript = (title: string) => GateAnswer | 'throw' | 'nothing' | undefined;

class ScriptedUi implements DevAgentUi {
  asked: string[] = [];
  metas: { title: string; meta?: unknown; detail?: string }[] = [];
  confirmGate?: DevAgentUi['confirmGate'];
  constructor(private readonly answers: [RegExp, boolean][], gate?: GateScript) {
    if (gate) {
      this.confirmGate = async (title, detail, label, meta) => {
        const g = gate(title);
        if (g === undefined) return (await this.confirm(title, detail, label, meta)) ? { action: 'approve' } : { action: 'decline' };
        this.asked.push(title);
        if (g === 'throw') throw new Error('the host closed the question');
        if (g === 'nothing') return undefined as unknown as GateAnswer;
        return g;
      };
    }
  }
  async confirm(title: string, _detail?: string, _label?: string, meta?: unknown): Promise<boolean> {
    this.asked.push(title);
    this.metas.push({ title, meta, ...(_detail !== undefined ? { detail: _detail } : {}) });
    return this.answers.find(([re]) => re.test(title))?.[1] ?? false;
  }
  info(): void {}
  warn(): void {}
  error(): void {}
}

const ALL_YES: [RegExp, boolean][] = [[/commit/, true], [/push/, true], [/pull request/, true]];
const wtPath = (w: World, repo: 'widget-api' | 'widget-web' = 'widget-api') => join(w.root, `${repo}-worktrees`, 'feature-ABC-123-add-a-colour');

interface Opts {
  answers?: [RegExp, boolean][];
  multi?: boolean;
  install?: WorktreeSupport['install'];
  cleanup?: boolean;
  isOpen?: (p: string) => boolean;
  testFails?: boolean;
  /** Ad-hoc work promoted to this ticket: the first worktree takes the folder's uncommitted work. */
  promote?: boolean;
  /** the person took the ticket over from someone else. */
  takeover?: boolean;
  /** what earlier runs of the ticket left (shared between rigs to run the ticket twice). */
  memory?: RunMemory;
  /** The writer is refused, and the person makes the change by hand in each worktree. */
  byHand?: boolean;
  /** The window's pending questions (a question replaced elsewhere ends the run). */
  gates?: GateRegistry;
  /** The suites setup mapped for the repo (configured checks), what each command answers, and the Tests step's validator. */
  suites?: SuiteConfig[];
  run?: (command: string) => CheckRun | undefined;
  testValidator?: TestValidatorPort;
  /** The host's answers to gate questions (the cockpit card, the chat). Absent: a host with no gate UI. */
  gate?: GateScript;
  /** What the probes find (default: no simulator, no device, no tool). */
  probe?: SuiteProbe;
  /** What the writer puts in src/widget.js (default: no import). */
  widget?: string;
  /** The other repo's worktree holds a change made outside this run; the writer touches only the primary repo. */
  webHeld?: boolean;
  /** The writer's change includes a test file. */
  writesTest?: boolean;
  /** The repo has no test command (not configured, nothing found in the checkout). */
  noTestCommand?: boolean;
  /** The testing agent's port (the recipe's environment, the artifacts, the level, the proof kept). */
  testing?: TestingPort;
  /** The Checks checker gives no verdicts (as after "Go on, not verified"). */
  noVerdicts?: boolean;
  /** The Checks checker finds the criterion not met. */
  unmet?: boolean;
  /** `jobs.tests.askWhenTheyCannotRun`: the question before going on without a suite. */
  askTests?: boolean;
}

function rig(w: World, opts: Opts = {}) {
  // The plan and the code change are approved after the scripted answers.
  const ui = new ScriptedUi([...(opts.answers ?? ALL_YES), [/approve the plan/, true], [/validate the acceptance criteria/, true]], opts.gate);
  const traces: string[] = [];
  const sidecarCalls: { method: string; params: Record<string, unknown> }[] = [];
  const engineCalls: DevAgentInput[] = [];
  const ran: { command: string; cwd: string }[] = [];
  const validate: Record<string, unknown>[] = [];
  const gh: { args: string[]; cwd?: string }[] = [];
  const runner = new NodeCommandRunner();
  const routing = [{ name: API, path: w.api }, ...(opts.multi ? [{ name: WEB, path: w.web }] : [])];
  const map = new RepoMap(routing, w.api, API);
  const multi = opts.multi ? buildMultiRepo({ routing, root: w.api, primaryName: API, runner, storagePath: w.storage, probe: async () => ({ testCommand: 'npm test' }) }, map) : undefined;
  const engine = {
    async run(input: DevAgentInput): Promise<DevAgentResult> {
      engineCalls.push(input);
      if (opts.byHand) {
        if (engineCalls.length === 1) {
          mkdirSync(join(input.cwd!, 'src'), { recursive: true });
          writeFileSync(join(input.cwd!, 'src', 'hand.js'), 'api by hand\n');
          const web = input.repoRoots?.[WEB];
          if (web) {
            mkdirSync(join(web, 'src'), { recursive: true });
            writeFileSync(join(web, 'src', 'hand.js'), 'web by hand\n');
          }
        }
        return { kind: 'refused', reason: 'Refused, nothing was changed: unknown repo "web".' };
      }
      if (engineCalls.length > 1) return { kind: 'nothing', message: 'no further change' };
      if (opts.webHeld) {
        const web = input.repoRoots?.[WEB];
        if (web) {
          mkdirSync(join(web, 'src'), { recursive: true });
          writeFileSync(join(web, 'src', 'held.js'), 'web held\n');
        }
        mkdirSync(join(input.cwd!, 'src'), { recursive: true });
        writeFileSync(join(input.cwd!, 'src', 'widget.js'), 'api colour\n');
        return { kind: 'applied', summary: 'Show the colour.', files: [{ path: 'src/widget.js', added: 1, removed: 0, repo: API }], uncommitted: ['src/widget.js'] };
      }
      const mine = input.cwd ?? w.api;
      let webRoot = w.web;
      if (multi && input.beforeApply) {
        const refusal = await input.beforeApply([multi.others[0]!.entry]);
        if (typeof refusal === 'string') return { kind: 'refused', reason: refusal };
        webRoot = refusal?.roots[WEB] ?? w.web;
      }
      if (existsSync(join(mine, 'src', 'widget.js'))) return { kind: 'nothing', message: 'the files already hold the change' };
      mkdirSync(join(mine, 'src'), { recursive: true });
      writeFileSync(join(mine, 'src', 'widget.js'), opts.widget ?? 'api colour\n');
      const files: { path: string; added: number; removed: number; repo?: string }[] = [{ path: 'src/widget.js', added: 1, removed: 0, ...(multi ? { repo: API } : {}) }];
      if (opts.writesTest) {
        writeFileSync(join(mine, 'src', 'widget.test.js'), "test('colour', () => {});\n");
        files.push({ path: 'src/widget.test.js', added: 1, removed: 0, ...(multi ? { repo: API } : {}) });
      }
      if (multi) {
        mkdirSync(join(webRoot, 'src'), { recursive: true });
        writeFileSync(join(webRoot, 'src', 'render.js'), 'web colour\n');
        files.push({ path: 'src/render.js', added: 1, removed: 0, repo: WEB });
      }
      return { kind: 'applied', summary: 'Show the colour.', files, uncommitted: ['src/widget.js'] };
    },
  };
  const promo = { applies: opts.promote === true, done: 0 };
  const worktrees: WorktreeSupport = {
    gitFor: (path) => new PipelineGit(runner, path),
    ...(opts.promote !== undefined ? { promotion: { applies: async () => promo.applies, done: () => { promo.applies = false; promo.done += 1; } } } : {}),
    ...(opts.install ? { install: opts.install } : {}),
    cleanup: { enabled: () => opts.cleanup !== false, ...(opts.isOpen ? { isOpen: opts.isOpen } : {}) },
  };
  const recordedWorktrees: { repo: string; path: string }[][] = [];
  const recordedSteps: string[][] = [];
  const took = { applies: opts.takeover === true, done: 0 };
  const session = new PipelineSession({
    engine,
    git: new PipelineGit(runner, w.api),
    root: w.api,
    worktrees,
    ...(opts.memory ? { memory: opts.memory } : {}),
    ...(opts.gates ? { gates: opts.gates } : {}),
    ...(opts.askTests ? { autonomy: { skips: () => NONE_SKIPPED, askWhenTestsCannotRun: () => true } } : {}),
    ...(opts.testValidator ? { testValidator: opts.testValidator } : {}),
    selfReview: { review: async () => ({ ok: true as const, verdict: 'pass' as const, findings: [], criteria: [{ n: 1, met: true }], model: 'test' }) }, // A-05: a host with no reviewer asks before pushing; these tests are about something else
    ...(opts.testing ? { testing: opts.testing } : {}),
    ...(opts.takeover !== undefined ? { takeover: { applies: () => took.applies, done: () => { took.applies = false; took.done += 1; } } } : {}),
    ...(multi ? { repos: multi } : {}),
    tickets: { getTicket: async (id) => ({ id, title: 'Show the colour', description: 'Acceptance criteria:\nACC-1: The API returns colour.', repo: API, labels: [] }) },
    sidecar: {
      async request<T>(method: string, params: unknown): Promise<T> {
        sidecarCalls.push({ method, params: params as Record<string, unknown> });
        if (method === 'adhoc/branchName') return { branch: BRANCH } as T;
        if (method === 'review/scanSecrets') return { found: false, count: 0, labels: [] } as T;
        if (method === 'devagent/validate') {
          validate.push(params as Record<string, unknown>);
          return { status: 'validated', verdicts: opts.noVerdicts ? [] : [{ acc: 'ACC-1', met: !opts.unmet, reason: 'read it' }] } as T;
        }
        if (method === 'devagent/stepFailed') return { incidentReport: `<storage>/incident-reports/devagent-${String((params as { step?: string }).step)}.md` } as T;
        if (method === 'devagent/checksFailed') return { incidentReport: '<storage>/incident-reports/devagent-checks.md' } as T;
        throw new Error(`unscripted ${method}`);
      },
    },
    storagePath: w.storage,
    ui,
    // What the run writes to the cockpit's ledger row.
    record: { steps: (s) => void recordedSteps.push(s.map((x) => x.label)), worktrees: (list) => void recordedWorktrees.push(list), gateFiles: () => undefined, progress: () => undefined },
    settings: () => ({ commitMessage: '{TICKET} {headline}', branchPattern: 'feature/{TICKET}-{slug}' }),
    trace: (l) => traces.push(l),
    checks: {
      runner: {
        async run(command: string, cwd: string) {
          ran.push({ command, cwd });
          return opts.run?.(command) ?? { code: opts.testFails ? 1 : 0, output: opts.testFails ? 'boom' : 'ok', timedOut: false, ms: 1 };
        },
      },
      root: w.api,
      probe: opts.probe ?? { tool: async () => false, devices: async () => 0 },
      commands: async () => (opts.suites ? { configured: true, lint: [], suites: opts.suites, source: 'the setup configuration' } : opts.noTestCommand ? { source: 'the checkout' } : { test: 'npm test', source: 'the repo profile' }),
      checkout: (root) => ({ cwd: root ?? w.api, addDirs: [] }),
    },
    publish: {
      cwd: w.api,
      repo: async () => API,
      settings: () => ({ prTitle: DEFAULT_PR_TITLE, allowWithoutAsking: false }),
      now: () => new Date('2026-10-19T09:00:00.000Z'),
      gh: {
        async run(command: string, args: string[], o?: { cwd?: string }): Promise<CommandResult> {
          assert.equal(command, 'gh');
          gh.push({ args, cwd: o?.cwd });
          if (args[1] === 'list') return { code: 0, stdout: '[]', stderr: '' };
          if (args[1] === 'create') return { code: 0, stdout: `https://ghe.example.test/${args[args.indexOf('--repo') + 1]!.replace('ghe.example.test/', '')}/pull/7\n`, stderr: '' };
          return { code: 1, stdout: '', stderr: 'unscripted' };
        },
      },
    },
  });
  return { session, recordedWorktrees, recordedSteps, took, ui, traces, sidecarCalls, engineCalls, ran, validate, gh, promo, state: () => JSON.parse(readFileSync(join(w.storage, 'setup', 'ABC-123.json'), 'utf8')) as { branches: Record<string, string>; worktrees?: Record<string, string> } };
}

const norm = (p: string): string => p.replace(/\\/g, '/').toLowerCase();

test('W1/W4: the run works in its own worktree: the writer, the commit, the tests and the checker all use it; the person\'s folder keeps its branch and its uncommitted work', async () => {
  const w = makeWorld();
  try {
    git(w.api, 'switch', '-q', '-c', 'my-own-work');
    writeFileSync(join(w.api, 'wip.txt'), 'half done\n');
    const t = rig(w, { cleanup: false });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    const wt = wtPath(w);
    assert.equal(t.engineCalls[0]!.cwd && norm(t.engineCalls[0]!.cwd!), norm(wt), 'the writer is told the worktree');
    assert.equal(git(wt, 'log', '-1', '--format=%s'), 'ABC-123 Show the colour');
    assert.equal(git(wt, 'branch', '--show-current'), BRANCH);
    assert.deepEqual(t.ran.map((c) => norm(c.cwd)), [norm(wt)], 'the repo\'s tests run in the worktree');
    const checkout = t.validate[0]!.checkout as { cwd: string };
    assert.equal(norm(checkout.cwd), norm(wt), 'the checker reads the worktree');
    assert.equal(norm(t.gh.find((c) => c.args[1] === 'create')!.cwd!), norm(wt), 'gh runs in the worktree');
    // The person's own folder is untouched.
    assert.equal(git(w.api, 'branch', '--show-current'), 'my-own-work');
    assert.equal(git(w.api, 'status', '--porcelain'), '?? wip.txt');
    assert.ok(!existsSync(join(w.api, 'src')));
    // The worktree path is in the run state, so a resume reuses it.
    assert.equal(norm(t.state().worktrees!['this repo']!), norm(wt));
    assert.equal(t.state().branches['this repo'], BRANCH);
    assert.deepEqual(git(w.origins.api, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split(/\r?\n/).sort(), [BRANCH, 'main']);
  } finally {
    w.done();
  }
});

test('A delivered run keeps its worktree (removed only once its pull request is merged, by the merge cleanup)', async () => {
  const w = makeWorld();
  try {
    const t = rig(w);
    assert.equal((await t.session.run({ ticketKey: 'ABC-123' })).kind, 'delivered');
    assert.ok(existsSync(wtPath(w)), 'kept after delivery');
    assert.ok(!t.traces.some((l) => /worktree removed/.test(l)));
  } finally {
    w.done();
  }
});

test('a resume reuses the recorded worktree: the failed run\'s work is still there, and no second worktree is made', async () => {
  const w = makeWorld();
  try {
    const first = rig(w, { testFails: true });
    const r1 = await first.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r1.kind, 'checks_failed');
    assert.ok(existsSync(wtPath(w)), 'kept after a failed run');
    const second = rig(w, { cleanup: false });
    const r2 = await second.session.run({ ticketKey: 'ABC-123' });
    // The second run's writer has nothing to add: the worktree still holds the uncommitted work of the failed run, so the pipeline goes on from it
    // (Stage M: nothing was committed before the checks passed) and delivers it.
    assert.equal(r2.kind, 'delivered', pipelineResultText(r2));
    assert.ok(second.traces.some((l) => /resume: the worktree already holds 1 changed file/.test(l)));
    assert.ok(second.traces.some((l) => /reusing the worktree for feature\/ABC-123/.test(l)));
    assert.equal(git(w.api, 'worktree', 'list', '--porcelain').split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length, 2, 'the main folder and the one worktree');
  } finally {
    w.done();
  }
});

test('A new run on a worktree that already holds the change keeps it: Development is not run again, Self-Review and Validation are', async () => {
  const w = makeWorld();
  try {
    const first = rig(w, { testFails: true });
    assert.equal((await first.session.run({ ticketKey: 'ABC-123' })).kind, 'checks_failed');
    const second = rig(w, { cleanup: false });
    const r2 = await second.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r2.kind, 'delivered', pipelineResultText(r2));
    const dev = second.engineCalls.filter((c) => !c.task?.startsWith('The code change is written and approved'));
    assert.equal(dev.length, 0, 'the writer was not asked to develop the change again');
    assert.ok(second.traces.some((l) => /Development is not run again; Tests, Self-Review, Checks, then Validation/.test(l)), 'its tests run first');
    assert.equal(second.ui.asked.filter((t) => /validate the acceptance criteria/i.test(t)).length, 1, 'Validation is still asked');
    assert.equal(readFileSync(join(wtPath(w), 'src', 'widget.js'), 'utf8'), 'api colour\n');
  } finally {
    w.done();
  }
});

test('a new run on a change Development never finished runs Development over it; a finished one is kept', async () => {
  const w = makeWorld();
  try {
    const memory = new MemoryRunMemory();
    const first = rig(w, { testFails: true });
    (first.session as unknown as { deps: { memory: MemoryRunMemory } }).deps.memory = memory;
    await first.session.run({ ticketKey: 'ABC-123' });
    const memo = (await memory.read('ABC-123'))!;
    assert.equal(memo.developed, true);
    await memory.write('ABC-123', { ...memo, developed: false });
    const second = rig(w, { cleanup: false });
    (second.session as unknown as { deps: { memory: MemoryRunMemory } }).deps.memory = memory;
    await second.session.run({ ticketKey: 'ABC-123' });
    assert.ok(second.engineCalls.some((c) => !c.task?.startsWith('The code change is written and approved')), 'the writer develops the half written change');
    assert.equal((await memory.read('ABC-123'))?.developed ?? true, true);
  } finally {
    w.done();
  }
});

test('The branch\'s own commit is the change, kept and pushed', async () => {
  const w = makeWorld();
  try {
    const first = rig(w, { testFails: true });
    assert.equal((await first.session.run({ ticketKey: 'ABC-123' })).kind, 'checks_failed');
    git(wtPath(w), 'add', '-A');
    git(wtPath(w), 'commit', '-q', '-m', 'ABC-123 the change');
    const second = rig(w, { cleanup: false });
    const r = await second.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    assert.equal(second.engineCalls.filter((c) => !c.task?.startsWith('The code change is written and approved')).length, 0, 'Development is not run again');
    assert.ok(second.traces.some((l) => /the branch already holds the change in its own commit\(s\)/.test(l)), second.traces.join('\n'));
  } finally {
    w.done();
  }
});

test('A new run with your words whose writer applies none of them keeps the old change, says so first at Validation, and Validation is never passed on its own', async () => {
  const w = makeWorld();
  try {
    const first = rig(w, { testFails: true });
    assert.equal((await first.session.run({ ticketKey: 'ABC-123' })).kind, 'checks_failed');
    const second = rig(w, { cleanup: false, gate: () => undefined });
    await second.session.run({ ticketKey: 'ABC-123', task: 'Use the same error pattern as the other list pages.' });
    assert.ok(second.engineCalls.some((c) => c.task?.includes('same error pattern')), 'the writer was given the words');
    assert.ok(second.traces.some((l) => /your words were NOT applied/.test(l)), second.traces.join('\n'));
    const v = second.ui.metas.find((m) => /validate the acceptance criteria/i.test(m.title))!;
    assert.match(v.detail ?? '', /YOUR WORDS WERE NOT APPLIED[\s\S]*You asked: Use the same error pattern/);
    // Validation opens on the criteria checklist; what was done follows
    assert.match(v.detail ?? '', /^## The criteria[\s\S]*## What was done and why/);
    assert.equal((v.meta as { guard?: string }).guard, 'your words were not applied to the change');
  } finally {
    w.done();
  }
});

test('The Tests step runs every mapped suite in full; one that cannot run here (no simulator) is asked, and going on marks it not verified while the checks skip what already passed', async () => {
  const w = makeWorld();
  try {
    // The lab's script inspector (F1a) refuses a package script it cannot read, so the repo holds the scripts the suites run.
    writeFileSync(join(w.api, 'package.json'), JSON.stringify({ scripts: { 'test:unit': 'jest', 'build:e2e': 'detox build', 'test:e2e': 'detox test' } }));
    git(w.api, 'add', '-A');
    git(w.api, 'commit', '-q', '-m', 'ABC-1 scripts');
    git(w.api, 'push', '-q', 'origin', 'main');
    const seen: TestValidateInput[] = [];
    const t = rig(w, {
      cleanup: false,
      // "go on" is the person's explicit "Go on, not verified" (the cockpit card's button), not a plain No.
      askTests: true, gate: (title) => (/could not run here/.test(title) ? { action: 'decline', byPerson: true } : undefined),
      suites: [
        { kind: 'unit', command: 'npm run test:unit', framework: 'Jest', specs: 'beside the source file they test', examples: ['src/widget.test.js'] },
        { kind: 'e2e', command: 'npm run test:e2e', framework: 'Detox', build: 'npm run build:e2e', device: true },
      ],
      run: (command) => (command === 'npm run build:e2e' ? { code: 1, output: 'xcrun: error: unable to boot the simulator', timedOut: false, ms: 1 } : undefined),
      testValidator: { validate: async (input) => (seen.push(input), { ok: true, verdict: 'pass', findings: [], criteria: [{ n: 1, met: true }], summary: 'ACC-1 is proven' }) },
    });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    assert.equal(t.ui.asked.filter((q) => /could not run here/.test(q)).length, 1, 'the person is asked once');
    assert.equal(t.ran.filter((x) => x.command === 'npm run test:unit').length, 1, 'the unit suite passed in the Tests step and is not run again by the checks');
    assert.equal(t.ran.filter((x) => x.command === 'npm run build:e2e').length, 1, 'the e2e build ran once; the checks do not try again');
    assert.equal(t.ran.filter((x) => x.command === 'npm run test:e2e').length, 0, 'the e2e suite never runs without its build');
    assert.match((r as { unverified?: string }).unverified ?? '', /no iOS simulator is available/);
    const tests = t.engineCalls.find((c) => c.task?.startsWith('The code change is written and approved'));
    assert.match(tests?.task ?? '', /as setup mapped them[\s\S]*unit \(Jest\): beside the source file they test; e\.g\. src\/widget\.test\.js/);
    assert.ok(tests?.files?.includes('src/widget.test.js'), 'the example test is given to the writer');
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0]!.suites.map((x) => x.status), ['passed', 'unavailable']);
  } finally {
    w.done();
  }
});

test('a diverged ticket branch is a Needs-you stop: it names the files, writes a breakage report, never calls the writer and moves nothing', async () => {
  const w = makeWorld();
  try {
    // A first run pushes the branch; then local and remote each get a different commit.
    const first = rig(w, { cleanup: false });
    assert.equal((await first.session.run({ ticketKey: 'ABC-123' })).kind, 'delivered');
    const wt = wtPath(w);
    writeFileSync(join(wt, 'local-only.txt'), 'l\n');
    git(wt, 'add', '-A');
    git(wt, 'commit', '-q', '-m', 'ABC-123 local');
    const mate = join(w.root, 'mate');
    git(w.root, 'clone', '-q', '-c', 'core.autocrlf=false', w.origins.api, mate);
    for (const [k, v] of [['user.email', 'm@example.invalid'], ['user.name', 'M'], ['commit.gpgsign', 'false']] as const) git(mate, 'config', k, v);
    git(mate, 'switch', '-q', BRANCH);
    writeFileSync(join(mate, 'remote-only.txt'), 'r\n');
    git(mate, 'add', '-A');
    git(mate, 'commit', '-q', '-m', 'ABC-123 remote');
    git(mate, 'push', '-q', 'origin', BRANCH);
    const head = git(wt, 'rev-parse', 'HEAD');

    const t = rig(w, { cleanup: false });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'refused');
    if (r.kind !== 'refused') return;
    assert.deepEqual(r.needsYou?.files.sort(), ['local-only.txt', 'remote-only.txt']);
    assert.match(r.reason, /diverged.*local-only\.txt, remote-only\.txt/);
    assert.match(r.reason, /A breakage report was written to .*devagent-worktree\.md/);
    assert.equal(t.engineCalls.length, 0, 'the writer never ran');
    assert.equal(git(wt, 'rev-parse', 'HEAD'), head, 'nothing moved');
    assert.ok(t.sidecarCalls.some((c) => c.method === 'devagent/stepFailed' && c.params.step === 'worktree'));
  } finally {
    w.done();
  }
});

test('W3: the install runs in the new worktree before the writer; a failure is a warning and the run goes on', async () => {
  const w = makeWorld();
  try {
    const installs: string[] = [];
    const ok = rig(w, { install: async (p) => (installs.push(p), { ok: true as const, ran: 'npm ci' }) });
    assert.equal((await ok.session.run({ ticketKey: 'ABC-123' })).kind, 'delivered');
    assert.deepEqual(installs.map(norm), [norm(wtPath(w))]);
  } finally {
    w.done();
  }
  const w2 = makeWorld();
  try {
    // J5-10: a failing install is a warning; the worktree is kept and the writer runs
    const bad = rig(w2, { install: async () => ({ ok: false as const, reason: 'The install command `npm ci` exited with code 1.' }) });
    const r = await bad.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    assert.ok(bad.engineCalls.length > 0);
    assert.ok(!bad.sidecarCalls.some((c) => c.method === 'devagent/stepFailed' && c.params.step === 'install'));
  } finally {
    w2.done();
  }
});

test('multi-repo: each repo gets its own worktree; the writer\'s edits to the second repo land in ITS worktree; tests, commits and pull requests run there; both folders are untouched', async () => {
  const w = makeWorld();
  try {
    git(w.web, 'switch', '-q', '-c', 'web-own-work');
    writeFileSync(join(w.web, 'wip.txt'), 'x\n');
    const t = rig(w, { multi: true, cleanup: false });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    const apiWt = wtPath(w, 'widget-api');
    const webWt = wtPath(w, 'widget-web');
    assert.equal(git(apiWt, 'log', '-1', '--format=%s'), 'ABC-123 Show the colour');
    assert.equal(git(webWt, 'log', '-1', '--format=%s'), 'ABC-123 Show the colour');
    assert.ok(existsSync(join(webWt, 'src', 'render.js')) && !existsSync(join(w.web, 'src')), 'the web edit is in the web worktree, not the folder');
    assert.deepEqual(t.ran.map((c) => norm(c.cwd)).sort(), [norm(apiWt), norm(webWt)].sort());
    const creates = t.gh.filter((c) => c.args[1] === 'create');
    assert.deepEqual(creates.map((c) => norm(c.cwd!)), [norm(apiWt), norm(webWt)]);
    assert.equal(git(w.web, 'branch', '--show-current'), 'web-own-work');
    assert.equal(git(w.web, 'status', '--porcelain'), '?? wip.txt');
    assert.equal(git(w.api, 'branch', '--show-current'), 'main');
    assert.equal(norm(t.state().worktrees![WEB]!), norm(webWt));
    // The run records each repo's worktree in the ledger as it is made (the primary first, then the second repo when an edit touches it).
    assert.deepEqual(t.recordedWorktrees.at(-1)!.map((x) => [x.repo, norm(x.path)]), [[API, norm(apiWt)], [WEB, norm(webWt)]]);
    assert.equal(t.recordedWorktrees[0]!.length, 1, 'the primary worktree was recorded when it was made');
    for (const o of [w.origins.api, w.origins.web]) assert.deepEqual(git(o, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split(/\r?\n/).sort(), [BRANCH, 'main']);
  } finally {
    w.done();
  }
});


// ---- W1 promotion

const dirtyFolder = (w: World): void => {
  git(w.api, 'switch', '-q', '-c', 'my-own-work');
  writeFileSync(join(w.api, 'README.md'), 'widget-api\nmy notes\n');
  mkdirSync(join(w.api, 'wip'), { recursive: true });
  writeFileSync(join(w.api, 'wip', 'half.ts'), 'export const half = 1;\n');
};

const statusOf = (dir: string): string[] => git(dir, 'status', '--porcelain', '-uall').split(/\r?\n/).filter(Boolean).sort();

test('promotion: the first worktree of a promoted ticket takes the folder\'s uncommitted work, the writer commits it with the ticket, and the person is asked before anything is cleared (a no keeps it; asked once)', async () => {
  const w = makeWorld();
  try {
    dirtyFolder(w);
    const before = statusOf(w.api);
    const t = rig(w, { promote: true, cleanup: false, answers: [[/commit/, true], [/push/, true], [/pull request/, true], [/clear/, false]] });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    const wt = wtPath(w);
    assert.match(git(wt, 'show', '--stat', '--format=%s', 'HEAD'), /README\.md[\s\S]*src\/widget\.js[\s\S]*wip\/half\.ts/, 'the promoted work is part of the ticket commit');
    assert.deepEqual(statusOf(w.api), before, 'a "no" clears nothing');
    const clear = t.ui.metas.find((m) => /clear \d+ files? from your folder/.test(m.title));
    assert.ok(clear, 'the person was asked');
    assert.deepEqual(clear!.meta, { action: 'clear-checkout', guard: 'discards your uncommitted changes', subject: 'ABC-123' }, 'a guard no approval mode answers');
    assert.equal(t.promo.done, 1);
    // A second run for the same ticket does not move anything again.
    const again = rig(w, { promote: false, cleanup: false });
    await again.session.run({ ticketKey: 'ABC-123' });
    assert.ok(!again.ui.asked.some((a) => /clear/.test(a)));
  } finally {
    w.done();
  }
});

test('promotion: a yes clears exactly the moved files from the folder', async () => {
  const w = makeWorld();
  try {
    dirtyFolder(w);
    const t = rig(w, { promote: true, cleanup: false, answers: [[/commit/, true], [/push/, true], [/pull request/, true], [/clear/, true]] });
    assert.equal((await t.session.run({ ticketKey: 'ABC-123' })).kind, 'delivered');
    assert.equal(readFileSync(join(w.api, 'README.md'), 'utf8'), 'widget-api\n');
    assert.ok(!existsSync(join(w.api, 'wip', 'half.ts')));
    assert.equal(git(w.api, 'branch', '--show-current'), 'my-own-work', 'their branch is still theirs');
  } finally {
    w.done();
  }
});

test('promotion: work that does not apply on the fresh default branch is a Needs-you stop naming the files; the writer never runs, the empty worktree is gone, and the folder is untouched', async () => {
  const w = makeWorld();
  try {
    dirtyFolder(w);
    // origin/main moves the same line of README.md.
    const mate = join(w.root, 'mate');
    git(w.root, 'clone', '-q', '-c', 'core.autocrlf=false', w.origins.api, mate);
    for (const [k, v] of [['user.email', 'm@example.invalid'], ['user.name', 'M'], ['commit.gpgsign', 'false']] as const) git(mate, 'config', k, v);
    writeFileSync(join(mate, 'README.md'), 'widget-api\ntheirs\n');
    git(mate, 'add', '-A');
    git(mate, 'commit', '-q', '-m', 'ABC-2 readme');
    git(mate, 'push', '-q', 'origin', 'main');
    const before = statusOf(w.api);
    const t = rig(w, { promote: true });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'refused');
    if (r.kind !== 'refused') return;
    assert.deepEqual(r.needsYou?.files, ['README.md']);
    assert.match(r.reason, /does not apply cleanly \(README\.md\)/);
    assert.match(r.reason, /breakage report was written/);
    assert.equal(t.engineCalls.length, 0);
    assert.ok(!existsSync(wtPath(w)), 'the empty worktree was removed');
    assert.deepEqual(statusOf(w.api), before);
    assert.equal(t.promo.done, 0, 'not consumed: the promotion can be retried');
    assert.ok(!t.ui.asked.some((a) => /clear/.test(a)));
  } finally {
    w.done();
  }
});

test('Takeover: the run checks out the previous owner\'s branch of the ticket from origin (whatever its name) before Research, and their work is there', async () => {
  const w = makeWorld();
  try {
    // The previous owner pushed their own branch of the ticket, with work on it, from another clone.
    const other = join(w.root, 'other-clone');
    git(w.root, 'clone', '-q', w.origins.api.replace(/\\/g, '/'), other);
    for (const [k, v] of [['user.email', ['bob', 'example.invalid'].join('@')], ['user.name', 'Bob'], ['commit.gpgsign', 'false']] as const) git(other, 'config', k, v);
    git(other, 'switch', '-q', '-c', 'bugfix/ABC-123-old-owner');
    mkdirSync(join(other, 'src'), { recursive: true });
    writeFileSync(join(other, 'src', 'previous.js'), 'bob was here\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-q', '-m', 'ABC-123 half done');
    git(other, 'push', '-q', 'origin', 'bugfix/ABC-123-old-owner');
    git(other, 'push', '-q', 'origin', 'main:ABC-1234-not-this-ticket');

    const r = rig(w, { takeover: true, cleanup: false });
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', JSON.stringify(out));
    const wt = join(w.root, 'widget-api-worktrees', 'bugfix-ABC-123-old-owner');
    assert.equal(readFileSync(join(wt, 'src', 'previous.js'), 'utf8'), 'bob was here\n', 'the previous owner\'s work is in the worktree');
    assert.equal(git(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bugfix/ABC-123-old-owner');
    assert.deepEqual(r.recordedSteps[0]!.slice(0, 2), ['Checkout & Pull', 'Research'], 'the milestones start with Checkout & Pull');
    const i = (re: RegExp) => r.traces.findIndex((l) => re.test(l));
    assert.ok(i(/step checkout-pull/) >= 0 && i(/step checkout-pull/) < i(/takeover: continuing bugfix\/ABC-123-old-owner from origin/), r.traces.join('\n'));
    assert.ok(i(/takeover: continuing/) < i(/step research/), 'Research starts once the branch is checked out');
    assert.equal(r.took.done, 1, 'the takeover is done once the branch is checked out');
    assert.ok(!r.traces.some((l) => /ABC-1234/.test(l)), 'a branch of another ticket is not taken');
  } finally {
    w.done();
  }
});

test('Takeover: with no branch of the ticket on origin, the run starts the pattern branch from the default branch and says so', async () => {
  const w = makeWorld();
  try {
    const r = rig(w, { takeover: true, cleanup: false });
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', JSON.stringify(out));
    assert.ok(existsSync(wtPath(w)), 'the pattern branch\'s worktree');
    assert.ok(r.traces.some((l) => /takeover: no branch on origin names ABC-123/.test(l)), r.traces.join('\n'));
    assert.equal(r.recordedSteps[0]![0], 'Checkout & Pull');
  } finally {
    w.done();
  }
});

test('A run that is not a takeover keeps its nine milestones; 2026-10-23: with no branch of the ticket anywhere, Research says so and the pattern branch starts from main', async () => {
  const w = makeWorld();
  try {
    const r = rig(w, { cleanup: false });
    await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.recordedSteps[0]![0], 'Research');
    assert.ok(!r.traces.some((l) => /takeover/.test(l)));
    assert.ok(r.traces.some((l) => /setup: no branch of ABC-123 exists yet, on origin or locally; feature\/ABC-123-add-a-colour starts from the default branch/.test(l)), r.traces.join('\n'));
    assert.ok(existsSync(wtPath(w)));
  } finally {
    w.done();
  }
});

test('A ticket started outside J.O.B.S (its branch pushed under another name) is continued like a takeover, inside Research: checked out with its work, its commits counted, nine milestones', async () => {
  const w = makeWorld();
  try {
    const other = join(w.root, 'by-hand');
    git(w.root, 'clone', '-q', w.origins.api.replace(/\\/g, '/'), other);
    for (const [k, v] of [['user.email', ['dev', 'example.invalid'].join('@')], ['user.name', 'Dev'], ['commit.gpgsign', 'false']] as const) git(other, 'config', k, v);
    git(other, 'switch', '-q', '-c', 'abc-123-by-hand');
    writeFileSync(join(other, 'started.txt'), 'begun outside J.O.B.S\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-q', '-m', 'ABC-123 started by hand');
    git(other, 'push', '-q', 'origin', 'abc-123-by-hand');

    const r = rig(w, { cleanup: false });
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', JSON.stringify(out));
    const wt = join(w.root, 'widget-api-worktrees', 'abc-123-by-hand');
    assert.equal(readFileSync(join(wt, 'started.txt'), 'utf8'), 'begun outside J.O.B.S\n', 'the work started by hand is in the worktree');
    assert.deepEqual(r.recordedSteps[0]!.slice(0, 2), ['Research', 'Planning'], 'embedded in Research: no extra milestone');
    const line = r.traces.find((l) => /setup: research: ABC-123 was already started outside J\.O\.B\.S/.test(l));
    assert.match(line ?? '', /abc-123-by-hand \(on origin, 1 commit beyond main\)\. The run continues it, checked out and pulled, as a takeover would/, r.traces.join('\n'));
  } finally {
    w.done();
  }
});

test('A local branch of the ticket the pre-commit hook refuses (a chat\'s agents/... worktree) is renamed to the ticket branch, and its worktree is used', async () => {
  const w = makeWorld();
  try {
    mkdirSync(join(w.api, '.husky'));
    writeFileSync(join(w.api, '.husky', 'pre-commit'), 'branch=$(git rev-parse --abbrev-ref HEAD)\npattern="^(feature|bugfix|hotfix)/ABC-[0-9]+.*$"\nreleasePattern="^release/.+$"\nif ! [[ $branch =~ $pattern ]]; then exit 1; fi\n');
    git(w.api, 'add', '-A');
    git(w.api, 'commit', '-q', '-m', 'ABC-1 hook');
    git(w.api, 'push', '-q', 'origin', 'main');
    const chat = join(w.root, 'widget-api.worktrees', 'dev-abc-123-handoff');
    git(w.api, 'worktree', 'add', '-q', '-b', 'agents/dev-abc-123-handoff', chat, 'main');

    const r = rig(w, { cleanup: false });
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', JSON.stringify(out));
    assert.ok(r.traces.some((l) => /agents\/dev-abc-123-handoff \(local, the ticket's\) does not pass the repo's pre-commit hook; renamed to feature\/ABC-123-add-a-colour, its worktree is kept/.test(l)), r.traces.join('\n'));
    assert.equal(git(chat, 'branch', '--show-current'), 'feature/ABC-123-add-a-colour', 'the chat\'s worktree is on the ticket branch');
    assert.ok(!existsSync(wtPath(w)), 'no second worktree');
    assert.equal(git(w.api, 'rev-parse', 'agents/dev-abc-123-handoff'), git(w.api, 'rev-parse', 'feature/ABC-123-add-a-colour~1'), 'the old name stays (VS Code reopens the chat from it), at the commit the run started from');
  } finally {
    w.done();
  }
});

test('Continuity: a plan that was declined (or its popup dismissed) is asked again AS IT WAS on the next run, the research is reused, and nothing is set up twice', async () => {
  const w = makeWorld();
  try {
    const memory = new MemoryRunMemory();
    const first = rig(w, { memory, cleanup: false, answers: [[/approve the plan/, false], ...ALL_YES] });
    const stopped = await first.session.run({ ticketKey: 'ABC-123' });
    assert.equal(stopped.kind, 'uncommitted', JSON.stringify(stopped));
    const plan = (await memory.read('ABC-123'))!.plan!;
    assert.ok(plan.length > 0);
    assert.equal((await memory.read('ABC-123'))!.planApproved, false);

    const again = rig(w, { memory, cleanup: false });
    const out = await again.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', JSON.stringify(out));
    assert.ok(again.traces.some((l) => /Research: reused from the earlier run of ABC-123/.test(l)), again.traces.join('\n'));
    assert.ok(again.traces.some((l) => /the plan written earlier for ABC-123 is asked again \(not rewritten\)/.test(l)));
    assert.ok(again.traces.some((l) => /reusing the worktree/.test(l)), 'the same worktree: no second setup or install');
    // delivered: the research and the plan are forgotten (the next run starts fresh), the approved plan stays as the delivered background.
    const kept = (await memory.read('ABC-123'))!;
    assert.equal(kept.deliveredPlan, plan.trim(), 'the delivered plan is kept');
    assert.equal(kept.plan, undefined);
    assert.equal(kept.research, undefined);
    // The follow-up (review comments, say): researched and planned afresh; its approved plan is the contract, marked as a follow-up, the delivered kept.
    const followUp = rig(w, { memory, cleanup: false, answers: [[/commit/, false], [/push/, true], [/pull request/, true]] });
    await followUp.session.run({ ticketKey: 'ABC-123' });
    assert.ok(!followUp.traces.some((l) => /Research: reused from the earlier run/.test(l)), 'researched afresh');
    assert.ok(followUp.ui.asked.some((t) => /approve the plan/.test(t)), 'planned afresh and asked');
    const memo = (await memory.read('ABC-123'))!;
    assert.equal(memo.planApproved, true);
    assert.equal(memo.followUp, true);
    assert.equal(memo.deliveredPlan, plan.trim());
  } finally {
    w.done();
  }
});

test('a resume does not ask the criteria checker again about the very same change; a changed one, or one it did not pass, is asked', async () => {
  const w = makeWorld();
  try {
    const memory = new MemoryRunMemory();
    const noCommit: Opts = { memory, cleanup: false, answers: [[/commit/, false], [/push/, true], [/pull request/, true]] };
    const notMet = rig(w, { ...noCommit, unmet: true, answers: [[/nothing more to change/, false], ...noCommit.answers!] });
    await notMet.session.run({ ticketKey: 'ABC-123' });
    assert.ok(notMet.validate.length >= 1);
    assert.equal((await memory.read('ABC-123'))!.checked, undefined, 'a "not met" is never kept');

    const first = rig(w, noCommit);
    await first.session.run({ ticketKey: 'ABC-123' });
    assert.equal(first.validate.length, 1, 'asked again after a "not met"');

    const same = rig(w, noCommit);
    await same.session.run({ ticketKey: 'ABC-123' });
    assert.equal(same.validate.length, 0, 'the same change: the answer it has is used');
    assert.ok(same.traces.some((l) => /every criterion was met; it is not asked again/.test(l)), 'and the run says so');
    assert.ok(same.ui.asked.some((t) => /commit/.test(t)), 'the run goes on to the commit question all the same');

    writeFileSync(join(wtPath(w), 'src', 'widget.js'), 'api colour, by hand\n');
    const edited = rig(w, noCommit);
    await edited.session.run({ ticketKey: 'ABC-123' });
    assert.equal(edited.validate.length, 1, 'one line changed: the checker reads it');
  } finally {
    w.done();
  }
});

test('A plan the person approved is not asked again when a later step stopped the run', async () => {
  const w = makeWorld();
  try {
    const memory = new MemoryRunMemory();
    const first = rig(w, { memory, cleanup: false, answers: [[/commit/, false], [/push/, true], [/pull request/, true]] });
    const stopped = await first.session.run({ ticketKey: 'ABC-123' });
    assert.notEqual(stopped.kind, 'delivered', JSON.stringify(stopped));
    assert.equal((await memory.read('ABC-123'))!.planApproved, true);
    const again = rig(w, { memory, cleanup: false });
    await again.session.run({ ticketKey: 'ABC-123' });
    assert.ok(!again.ui.asked.some((t) => /approve the plan/.test(t)), again.ui.asked.join(' | '));
    assert.ok(again.traces.some((l) => /the plan you approved earlier is used/.test(l)));
  } finally {
    w.done();
  }
});

test('A takeover of a ticket in TWO repos gives the other repo its worktree on the previous owner\'s branch BEFORE Research, and the writer reads that worktree', async () => {
  const w = makeWorld();
  try {
    // The previous owner's work in widget-web, on its own branch name, from another clone.
    const other = join(w.root, 'other-web');
    git(w.root, 'clone', '-q', w.origins.web.replace(/\\/g, '/'), other);
    for (const [k, v] of [['user.email', ['bob', 'example.invalid'].join('@')], ['user.name', 'Bob'], ['commit.gpgsign', 'false']] as const) git(other, 'config', k, v);
    git(other, 'switch', '-q', '-c', 'feature/ABC-123-web-part');
    mkdirSync(join(other, 'src'), { recursive: true });
    writeFileSync(join(other, 'src', 'web.js'), 'bob on web\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-q', '-m', 'ABC-123 web half done');
    git(other, 'push', '-q', 'origin', 'feature/ABC-123-web-part');

    const r = rig(w, { takeover: true, multi: true, cleanup: false });
    await r.session.run({ ticketKey: 'ABC-123' });
    const webWt = join(w.root, 'widget-web-worktrees', 'feature-ABC-123-web-part');
    assert.equal(readFileSync(join(webWt, 'src', 'web.js'), 'utf8'), 'bob on web\n', 'the other repo\'s worktree holds the previous owner\'s work');
    const i = (re: RegExp) => r.traces.findIndex((l) => re.test(l));
    assert.ok(i(/setup: ghe\.example\.test\/acme\/widget-web: its worktree is on feature\/ABC-123-web-part/) >= 0, r.traces.join('\n'));
    assert.ok(i(/its worktree is on feature\/ABC-123-web-part/) < i(/step research/), 'made before Research, not at the first edit');
    assert.equal(r.engineCalls[0]!.repoRoots?.[WEB], webWt, 'the writer reads the other repo in its worktree');
  } finally {
    w.done();
  }
});

/** The previous owner's branch of ABC-123 in widget-api, then main moves on (`mainFile`), from another clone. */
function behindMain(w: World, ownerFile: [string, string], mainFile: [string, string]): void {
  const other = join(w.root, 'other-api');
  git(w.root, 'clone', '-q', w.origins.api.replace(/\\/g, '/'), other);
  for (const [k, v] of [['user.email', ['bob', 'example.invalid'].join('@')], ['user.name', 'Bob'], ['commit.gpgsign', 'false']] as const) git(other, 'config', k, v);
  git(other, 'switch', '-q', '-c', 'feature/ABC-123-old');
  writeFileSync(join(other, ownerFile[0]), ownerFile[1]);
  git(other, 'add', '-A');
  git(other, 'commit', '-q', '-m', 'ABC-123 owner work');
  git(other, 'push', '-q', 'origin', 'feature/ABC-123-old');
  git(other, 'switch', '-q', 'main');
  writeFileSync(join(other, mainFile[0]), mainFile[1]);
  git(other, 'add', '-A');
  git(other, 'commit', '-q', '-m', 'ABC-2 main moved on');
  git(other, 'push', '-q', 'origin', 'main');
}

test('A taken-over branch behind its base: how far behind, whether it merges cleanly, ONE question; a yes merges the base into the worktree before Research', async () => {
  const w = makeWorld();
  try {
    behindMain(w, ['owner.txt', 'owner\n'], ['newer.txt', 'main moved on\n']);
    const r = rig(w, { takeover: true, cleanup: false, answers: [[/Merge the base/, true], ...ALL_YES] });
    await r.session.run({ ticketKey: 'ABC-123' });
    const wt = join(w.root, 'widget-api-worktrees', 'feature-ABC-123-old');
    assert.ok(r.traces.some((l) => /setup: this repo: the branch is 1 commit behind main; it merges cleanly/.test(l)), r.traces.join('\n'));
    assert.ok(r.ui.asked.some((t) => /^Merge the base into the branch in this repo before the work goes on\?$/.test(t)), r.ui.asked.join('\n'));
    assert.equal(readFileSync(join(wt, 'newer.txt'), 'utf8'), 'main moved on\n', 'main was merged into the worktree');
    const i = (re: RegExp) => r.traces.findIndex((l) => re.test(l));
    assert.ok(i(/merged main into the branch/) >= 0 && i(/merged main into the branch/) < i(/step research/));
  } finally {
    w.done();
  }
});

test('A taken-over branch whose merge with its base would conflict is not merged and not asked: the conflicting files are named', async () => {
  const w = makeWorld();
  try {
    behindMain(w, ['README.md', 'owner rewrote it\n'], ['README.md', 'main rewrote it\n']);
    const r = rig(w, { takeover: true, cleanup: false });
    await r.session.run({ ticketKey: 'ABC-123' });
    assert.ok(r.traces.some((l) => /the branch is 1 commit behind main; merging it would conflict in 1 file\(s\): README\.md/.test(l)), r.traces.join('\n'));
    assert.ok(r.traces.some((l) => /not merged: the conflicts with main are for you to settle/.test(l)));
    assert.ok(!r.ui.asked.some((t) => /Merge the base/.test(t)), 'nothing to offer');
    assert.equal(readFileSync(join(w.root, 'widget-api-worktrees', 'feature-ABC-123-old', 'README.md'), 'utf8'), 'owner rewrote it\n', 'the worktree is as it was');
  } finally {
    w.done();
  }
});

test('The writer is refused but the change was made by hand in both repos\' worktrees: the run goes on from them to the checks, the commit and the push of each repo', async () => {
  const w = makeWorld();
  try {
    const r = rig(w, { takeover: true, multi: true, cleanup: false, byHand: true });
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', pipelineResultText(out));
    assert.ok(r.traces.some((l) => /resume: the run's worktrees already hold 2 changed file\(s\) \(the writer was refused: Refused, nothing was changed: unknown repo "web"\.\); going on from them \(ghe\.example\.test\/acme\/widget-api: 1, ghe\.example\.test\/acme\/widget-web: 1\)/.test(l)), r.traces.join('\n'));
    for (const [origin, text] of [[w.origins.api, 'api by hand'], [w.origins.web, 'web by hand']] as const) assert.equal(git(origin, 'show', `${BRANCH}:src/hand.js`), text, 'committed and pushed in each repo');
  } finally {
    w.done();
  }
});

test('A repo setup did not configure runs the tests the change wrote in the Tests step, and a failure goes back to the writer', async () => {
  const w = makeWorld();
  try {
    const failing = { code: 1, output: 'FAIL src/widget.test.js\n  \u2715 colour', timedOut: false, ms: 1 };
    const r = rig(w, { cleanup: false, writesTest: true, run: (c) => (c === 'npm test' ? failing : undefined) });
    await r.session.run({ ticketKey: 'ABC-123' });
    assert.ok(r.traces.some((l) => /tests: 1 suite\(s\) failed, writer round 1/.test(l)), r.traces.join('\n'));
    assert.ok(r.traces.some((l) => /tests unit: npm test/.test(l)), 'the Tests step ran the repo\'s own test command');
    // The fix round's writer sees the failure, and "no change" on a red test is asked once more
    const fixes = r.engineCalls.filter((c) => c.task?.includes('FAIL src/widget.test.js'));
    assert.ok(fixes.length >= 2, r.engineCalls.map((c) => c.task?.slice(0, 80)).join('\n'));
    assert.match(fixes[1]!.task!, /^"No change" is not an answer while this test fails[\s\S]*You answered: no further change/);
  } finally {
    w.done();
  }
});

test('With no test command at all, the tests the change wrote are said not run, and the change is not verified', async () => {
  const w = makeWorld();
  try {
    const r = rig(w, { cleanup: false, writesTest: true, noTestCommand: true });
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.ok(r.traces.some((l) => /tests: no test command is configured or found, so the tests of this change were not run/.test(l)), r.traces.join('\n'));
    assert.match(JSON.stringify(out), /the tests in this change \(src\/widget\.test\.js\) were not run: no test command is configured or found/);
  } finally {
    w.done();
  }
});

test('A run repo the writer did not touch but whose worktree holds a change is part of the change: reviewed, validated, committed and pushed', async () => {
  const w = makeWorld();
  try {
    const r = rig(w, { takeover: true, multi: true, cleanup: false, webHeld: true });
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', pipelineResultText(out));
    assert.ok(r.traces.some((l) => /run repos: ghe\.example\.test\/acme\/widget-web hold changes the writer did not make in this run/.test(l)), r.traces.join('\n'));
    assert.equal(git(w.origins.web, 'show', `${BRANCH}:src/held.js`), 'web held', 'the held change in the other repo is committed and pushed');
    assert.equal(git(w.origins.api, 'show', `${BRANCH}:src/widget.js`), 'api colour');
  } finally {
    w.done();
  }
});

test('A multi-repo run resumed at Checks gets the other repo\'s worktree back: Checks run there, both repos are committed and pushed, and the pull request summary is the change, not the rewind note', async () => {
  const w = makeWorld();
  try {
    const first = rig(w, { multi: true, testFails: true, cleanup: false });
    assert.equal((await first.session.run({ ticketKey: 'ABC-123' })).kind, 'checks_failed');
    const second = rig(w, { multi: true, cleanup: false });
    const out = await second.session.run({ ticketKey: 'ABC-123', from: 'checks' });
    assert.equal(out.kind, 'delivered', pipelineResultText(out));
    assert.ok(second.traces.some((l) => /setup: ghe\.example\.test\/acme\/widget-web: the run's worktree there is back in the run/.test(l)), second.traces.join('\n'));
    assert.ok(second.ran.some((r) => r.cwd === wtPath(w, 'widget-web')), 'Checks ran in the other repo\'s worktree');
    assert.equal(git(w.origins.web, 'show', `${BRANCH}:src/render.js`), 'web colour', 'the other repo is committed and pushed');
    assert.equal(git(w.origins.api, 'show', `${BRANCH}:src/widget.js`), 'api colour');
    const prBodies = second.gh.filter((c) => c.args[1] === 'create').map((c) => c.args[c.args.indexOf('--body') + 1] ?? '').join('\n');
    assert.doesNotMatch(prBodies, /you went back to this step/);
  } finally {
    w.done();
  }
});

test('Sent back to Tests from the stage bar, the run keeps the worktree\'s change and resumes at Tests: Development is not run again', async () => {
  const w = makeWorld();
  try {
    const first = rig(w, { testFails: true });
    assert.equal((await first.session.run({ ticketKey: 'ABC-123' })).kind, 'checks_failed');
    const second = rig(w, { cleanup: false });
    const r2 = await second.session.run({ ticketKey: 'ABC-123', from: 'tests' });
    assert.equal(r2.kind, 'delivered', pipelineResultText(r2));
    assert.ok(second.traces.some((l) => /rewind: back to tests; the change in the worktree is kept \(1 file\(s\)\), Development is not run again/.test(l)), second.traces.join('\n'));
    assert.ok(!second.traces.some((l) => /step development\b/.test(l)), 'no Development step');
    const third = rig(w, { cleanup: false });
    await third.session.run({ ticketKey: 'ABC-123', from: 'commit-push' });
    assert.ok(!third.traces.some((l) => /rewind:/.test(l)), 'only Validation to Documentation are resumed with the code kept');
  } finally {
    w.done();
  }
});

test('Work committed by hand in the run\'s worktree is adopted: no Development, the planner gets the change as context, and Commit & Push pushes the local commit as it is', async () => {
  const w = makeWorld();
  try {
    // The chat worked outside the pipeline: a worktree on the ticket branch, the change committed there, not pushed.
    const wt = wtPath(w);
    git(w.api, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'origin/main');
    for (const [k, v] of [['user.email', 'user@example.test'], ['user.name', 'Dev'], ['commit.gpgsign', 'false']] as const) git(wt, 'config', k, v);
    mkdirSync(join(wt, 'src'), { recursive: true });
    writeFileSync(join(wt, 'src', 'widget.js'), 'by hand\n');
    git(wt, 'add', '-A');
    git(wt, 'commit', '-q', '-m', 'ABC-123 made by hand');
    const hand = git(wt, 'rev-parse', 'HEAD');
    await new SetupState(w.storage, 'ABC-123').record('this repo', BRANCH, wt);
    const memory = new MemoryRunMemory();
    const t = rig(w, { cleanup: false, memory });
    const r = await t.session.run({ ticketKey: 'ABC-123', from: 'self-review', rewind: 'planning', adopted: '1 file changed, 1 local commit in widget-api', instructions: 'The change was already made by hand. Do not plan to write it again.' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    assert.ok(t.traces[0]!.startsWith('[jobs-devagent] rewind: back to planning with your instructions for the plan (adopted: 1 file changed'), t.traces[0]);
    assert.ok(t.traces.some((l) => /rewind: back to self-review; the change in the worktree is kept \(1 file\(s\), committed on the branch\), Development is not run again/.test(l)), t.traces.join('\n'));
    assert.ok(!t.traces.some((l) => /step development\b/.test(l)), 'Development is not run');
    assert.match((await memory.read('ABC-123'))!.deliveredPlan!, /Revision requested: The change was already made by hand/, 'the planner (here the assembled plan) got the change as context (delivered: kept as the delivered plan)');
    assert.ok(t.ui.asked.some((q) => /approve the plan/.test(q)), 'no plan was approved for it: Planning asks first');
    assert.ok(t.traces.some((l) => /pipeline kept the local commit\(s\) made outside the pipeline/.test(l)));
    assert.equal(git(w.origins.api, 'rev-parse', BRANCH), hand, 'the hand-made commit is pushed as it is: nothing new was committed, nothing discarded');
    assert.ok(t.gh.some((c) => c.args[1] === 'create'), 'and the pull request is opened');
  } finally {
    w.done();
  }
});

test('A question replaced elsewhere (a re-plan, another repository, adopted work) ends the run quietly with why; it is no stop for the person', async () => {
  const w = makeWorld();
  try {
    const gates = new GateRegistry();
    const t = rig(w, { cleanup: false, gates });
    Object.assign(t.ui, {
      confirmGate: async (title: string, message: string, _label: string, meta: { subject?: string; gate?: { runId: string; step: 'planning'; repos: [] } }): Promise<GateAnswer> =>
        gates.register({ ...meta.gate!, key: meta.subject!, title, message }).answer,
    });
    const run = t.session.run({ ticketKey: 'ABC-123' });
    for (let n = 0; n < 200 && gates.pendingFor('ABC-123').length === 0; n++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(gates.pendingFor('ABC-123')[0]?.step, 'planning');
    gates.replace('ABC-123', 'going back to Planning in acme/web');
    const r = await run;
    assert.equal(r.kind, 'uncommitted');
    assert.match(pipelineResultText(r), /^Replaced: going back to Planning in acme\/web\. This run ended; the work goes on in the run that replaced it\.$/);
    assert.equal(stopNeedsYou(r), undefined, 'not a Needs-you stop: the run that replaced it carries the row on');
    assert.ok(t.traces.some((l) => l === '[jobs-devagent] replaced: going back to Planning in acme/web'));
  } finally {
    w.done();
  }
});

test('In the run\'s own worktree a check that rewrites a tracked file the change did not touch has it put back, and a new file it leaves is removed', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { cleanup: false });
    const checks = (t.session as unknown as { deps: { checks: { runner: { run: (c: string, cwd: string) => Promise<unknown> } } } }).deps.checks;
    const inner = checks.runner.run.bind(checks.runner);
    checks.runner.run = async (command: string, cwd: string) => {
      writeFileSync(join(cwd, 'README.md'), 'rewritten by a snapshot update\n');
      writeFileSync(join(cwd, 'coverage.json'), '{}\n');
      return inner(command, cwd);
    };
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    const wt = wtPath(w);
    assert.equal(git(wt, 'show', '--format=', '--name-only', 'HEAD').includes('README.md'), false, 'the rewritten file is not in the commit');
    assert.equal(git(wt, 'show', '--format=', '--name-only', 'HEAD').includes('coverage.json'), false, 'nor the new file');
  } finally {
    w.done();
  }
});


// ---- the Tests step ---------------------------------------------------------------------

const E2E_SUITES: SuiteConfig[] = [
  { kind: 'unit', command: 'npm run test:unit', framework: 'Jest' },
  { kind: 'e2e', command: 'npm run test:e2e', framework: 'Detox', build: 'npm run build:e2e', device: true },
];
const simulatorDown = (command: string): CheckRun | undefined => (command === 'npm run build:e2e' ? { code: 1, output: 'xcrun: error: unable to boot the simulator', timedOut: false, ms: 1 } : undefined);
const passAll: TestValidatorPort = { validate: async () => ({ ok: true, verdict: 'pass', findings: [], criteria: [{ n: 1, met: true }], summary: 'proven' }) };

function writeScripts(w: World, extra: Record<string, string> = {}): void {
  writeFileSync(join(w.api, 'package.json'), JSON.stringify({ scripts: { 'test:unit': 'jest', 'build:e2e': 'detox build', 'test:e2e': 'detox test', ...extra } }));
  git(w.api, 'add', '-A');
  git(w.api, 'commit', '-q', '-m', 'ABC-1 scripts');
  git(w.api, 'push', '-q', 'origin', 'main');
}

test('A failing suite the writer finds nothing to fix in runs a second time; its pass counts (flaky)', async () => {
  const w = makeWorld();
  try {
    writeScripts(w);
    let e2e = 0;
    const t = rig(w, { cleanup: false, suites: [{ kind: 'e2e', command: 'npm run test:e2e', framework: 'Cypress' }], testValidator: passAll, run: (command) => (command === 'npm run test:e2e' && ++e2e === 1 ? { code: 1, output: 'CypressError: Timed out retrying after 4000ms', timedOut: false, ms: 1 } : undefined) });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    assert.ok(t.traces.some((l) => /`npm run test:e2e` passed on the second run: flaky, counted as passed/.test(l)), t.traces.join('\n'));
    assert.equal((r as { unverified?: string }).unverified, undefined, 'verified');
  } finally {
    w.done();
  }
});

// The recipe's environment comes up around the suites and goes down after; what they leave is the PR's proof, and the run's proof is kept for the merge.
test('The Tests step runs inside the recipe\'s environment; its suites and artifacts reach the PR body; the proof is kept with the PR', async () => {
  const w = makeWorld();
  try {
    writeScripts(w);
    const order: string[] = [];
    const kept: ProofBundle[] = [];
    const testing: TestingPort = {
      prepare: async (_root, repo) => (order.push(`prepare:${repo ?? ''}`), { notes: ['started `npm run mock` for the suites'], stop: () => void order.push('stop') }),
      collect: async (_root, _repo, since, key) => (order.push(`collect:${key}`), assert.ok(since > 0), [{ rel: 'cypress/screenshots/colour.png', file: '/kept/colour.png', sha256: 'e'.repeat(64), bytes: 5000, kind: 'image' as const }]),
      level: async () => ({ level: 2 as const, repo: API }),
      handValidated: async () => void order.push('hand'),
      keep: async (b) => void kept.push(b),
    };
    const t = rig(w, { cleanup: false, suites: [{ kind: 'e2e', command: 'npm run test:e2e', framework: 'Cypress' }], testValidator: passAll, testing, run: (command) => (command === 'npm run test:e2e' ? (order.push('suite'), undefined) : undefined) });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    assert.deepEqual(order.slice(0, 4), ['prepare:', 'suite', 'stop', 'collect:ABC-123'], 'up before the suite, down after it, then the artifacts');
    assert.ok(!order.includes('hand'), 'the E2E suite passed: no validation by hand is counted');
    const create = t.gh.find((c) => c.args[1] === 'create')!;
    const body = create.args[create.args.indexOf('--body') + 1]!;
    assert.match(body, /## Test results[\s\S]*\| `npm run test:e2e` \| e2e \| passed/);
    assert.match(body, /Environment: started `npm run mock` for the suites\./);
    assert.match(body, /## Proof[\s\S]*`cypress\/screenshots\/colour\.png`/);
    assert.equal(kept.length, 1);
    assert.equal(kept[0]!.key, 'ABC-123');
    assert.match(kept[0]!.pr ?? '', /\/pull\/7$/);
    assert.deepEqual(kept[0]!.criteria.map((c) => [c.acc, c.met]), [['ACC-1', true]]);
  } finally {
    w.done();
  }
});

// The second run of a failing suite has the recipe's environment too; its pass is the proof's result.
test('A flaky suite\'s second run is inside the recipe\'s environment, and the PR shows it passed', async () => {
  const w = makeWorld();
  try {
    writeScripts(w);
    const order: string[] = [];
    let e2e = 0;
    const testing: TestingPort = {
      prepare: async () => (order.push('up'), { notes: [], stop: () => void order.push('down') }),
      collect: async () => [],
      level: async () => undefined,
      handValidated: async () => undefined,
      keep: async () => undefined,
    };
    const t = rig(w, { cleanup: false, suites: [{ kind: 'e2e', command: 'npm run test:e2e', framework: 'Cypress' }], testValidator: passAll, testing, run: (command) => (command === 'npm run test:e2e' ? (order.push('suite'), ++e2e === 1 ? { code: 1, output: 'CypressError: Timed out retrying after 4000ms', timedOut: false, ms: 1 } : undefined) : undefined) });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    assert.deepEqual(order.slice(0, 6), ['up', 'suite', 'down', 'up', 'suite', 'down']);
    const create = t.gh.find((c) => c.args[1] === 'create')!;
    assert.match(create.args[create.args.indexOf('--body') + 1]!, /\| `npm run test:e2e` \| e2e \| passed: [^|]*flaky/);
  } finally {
    w.done();
  }
});

// A proven validation environment's E2E suite runs even when Setup saved none
test('The E2E suite of a proven environment joins the saved suites in Tests', async () => {
  const w = makeWorld();
  try {
    writeScripts(w);
    const testing: TestingPort = {
      suites: async () => [{ kind: 'e2e', command: 'npm run test:e2e' }],
      prepare: async () => ({ notes: [], stop: () => undefined }),
      collect: async () => [],
      level: async () => undefined,
      handValidated: async () => undefined,
      keep: async () => undefined,
    };
    const t = rig(w, { cleanup: false, suites: [{ kind: 'unit', command: 'npm run test:unit' }], testValidator: passAll, testing });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    // The E2E suite and the unit suite run side by side, so which starts first is not fixed
    assert.deepEqual([...new Set(t.ran.map((c) => c.command))].filter((c) => /test:/.test(c)).sort(), ['npm run test:e2e', 'npm run test:unit']);
    assert.ok(t.traces.some((l) => /`npm run test:e2e` from its proven validation environment joins the suites/.test(l)));
  } finally {
    w.done();
  }
});

test('B2: the question about suites that cannot run FAILS CLOSED: a plain No, a decline that was not the person\'s, an error, no answer and a round cap all stop the run (Needs you); none goes on', async () => {
  const cases: { name: string; gate?: GateScript; answers?: [RegExp, boolean][]; rounds?: number }[] = [
    { name: 'a host with no gate UI (plain No)' },
    { name: 'a decline from a closed window or the kill switch (not byPerson)', gate: (t) => (/could not run here/.test(t) ? { action: 'decline' } : undefined) },
    { name: 'the question errors', gate: (t) => (/could not run here/.test(t) ? 'throw' : undefined) },
    { name: 'no answer arrives (a timeout resolves to nothing)', gate: (t) => (/could not run here/.test(t) ? 'nothing' : undefined) },
    { name: 'approve ("Run the tests again") at the round cap', gate: (t) => (/could not run here/.test(t) ? { action: 'approve' } : undefined), rounds: MAX_REVISE_ROUNDS },
  ];
  for (const c of cases) {
    const w = makeWorld();
    try {
      writeScripts(w);
      const seen: TestValidateInput[] = [];
      const t = rig(w, {
        cleanup: false,
        askTests: true,
        ...(c.gate ? { gate: c.gate } : {}),
        suites: E2E_SUITES,
        run: simulatorDown,
        testValidator: { validate: async (i) => (seen.push(i), (await passAll.validate(i))) },
      });
      const r = await t.session.run({ ticketKey: 'ABC-123' });
      assert.equal(r.kind, 'uncommitted', `${c.name}: ${pipelineResultText(r)}`);
      assert.match(pipelineResultText(r), /Stopped at the test question/, c.name);
      assert.ok(stopNeedsYou(r), `${c.name}: Needs you`);
      assert.equal(seen.length, 0, `${c.name}: the run did not go on to the validator`);
      assert.equal(t.gh.length, 0, `${c.name}: nothing was pushed`);
      assert.equal(t.ui.asked.filter((q) => /could not run here/.test(q)).length, c.rounds ?? 1, `${c.name}: asked`);
      assert.equal(git(wtPath(w), 'log', '-1', '--format=%s'), 'ABC-1 scripts', `${c.name}: nothing was committed`);
    } finally {
      w.done();
    }
  }
});

test('a suite that cannot run here does not stop the run: nobody is asked, the change goes on marked not verified, and the commit question says so', async () => {
  const w = makeWorld();
  try {
    writeScripts(w);
    const seen: TestValidateInput[] = [];
    const t = rig(w, { cleanup: false, suites: E2E_SUITES, run: simulatorDown, testValidator: { validate: async (i) => (seen.push(i), await passAll.validate(i)) } });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    assert.equal(t.ui.asked.filter((q) => /could not run here/.test(q)).length, 0, 'no question on the way');
    assert.equal(seen.length, 1, 'the rest of the step ran');
    assert.match((r as { unverified?: string }).unverified ?? '', /no iOS simulator is available/);
    const commit = t.ui.metas.find((m) => /commit/i.test(m.title));
    assert.match(commit?.detail ?? '', /no iOS simulator is available/, 'the commit question names what did not run');
    assert.ok((commit?.meta as { guard?: string }).guard, 'no mode answers it for the person');
  } finally {
    w.done();
  }
});

test('a suite stopped by the kill switch ends the run: it never goes on as "not verified"', async () => {
  const w = makeWorld();
  try {
    writeScripts(w);
    const t = rig(w, { cleanup: false, suites: E2E_SUITES, run: (command) => (command === 'npm run test:unit' ? { code: null, output: 'stopped', timedOut: false, ms: 1, stopped: true } : undefined), testValidator: passAll });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'uncommitted', pipelineResultText(r));
    assert.equal(t.gh.length, 0);
  } finally {
    w.done();
  }
});

test('B2: the person\'s own "Go on, not verified" (byPerson) is the only decline that goes on, and the change is marked not verified', async () => {
  const w = makeWorld();
  try {
    writeScripts(w);
    const t = rig(w, { cleanup: false, askTests: true, gate: (title) => (/could not run here/.test(title) ? { action: 'decline', byPerson: true } : undefined), suites: E2E_SUITES, run: simulatorDown, testValidator: passAll });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    assert.match((r as { unverified?: string }).unverified ?? '', /no iOS simulator is available/);
  } finally {
    w.done();
  }
});

test('S1: no validator wired, an unusable answer, and a criterion with met:false are all "not verified" (never a pass); met:false goes back to the writer', async () => {
  // 1) no validator wired
  let w = makeWorld();
  try {
    writeScripts(w);
    const t = rig(w, { cleanup: false, suites: [E2E_SUITES[0]!] });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    assert.match((r as { unverified?: string }).unverified ?? '', /tests were not validated: no model is available/);
  } finally {
    w.done();
  }
  // 2) the validator could not answer
  w = makeWorld();
  try {
    writeScripts(w);
    const t = rig(w, { cleanup: false, suites: [E2E_SUITES[0]!], testValidator: { validate: async () => ({ ok: false, reason: 'the kill switch is engaged' }) } });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.match((r as { unverified?: string }).unverified ?? '', /tests were not validated: the kill switch is engaged/);
  } finally {
    w.done();
  }
  // 3) met:false with verdict pass and no finding
  w = makeWorld();
  try {
    writeScripts(w);
    const t = rig(w, {
      cleanup: false,
      suites: [E2E_SUITES[0]!],
      testValidator: { validate: async () => ({ ok: true, verdict: 'pass', findings: [], criteria: [{ n: 1, met: false, note: 'no test reads the colour' }], summary: 'looks fine' }) },
      // The problems left after the writer's rounds leave Tests open: the run asks before Checks, and this person confirms it done as it is
      answers: [...ALL_YES, [/still open before /, true]],
    });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    // Tests comes before Self-Review; the step left open is asked before the run goes past the gate
    assert.ok(t.ui.asked.some((q) => /Tests is still open before (Validation|Checks)/.test(q)), `the open Tests step is asked before the run goes on\n${t.ui.asked.join('\n')}`);
    assert.ok(!(r.kind === 'delivered' && !(r as { unverified?: string }).unverified), pipelineResultText(r));
    const sent = t.engineCalls.map((c) => c.task ?? '').find((x) => /criterion 1 is not proven by a test that ran: no test reads the colour/.test(x));
    assert.ok(sent, 'the writer was told the criterion is not proven');
    assert.match((r as { unverified?: string }).unverified ?? '', /tests were not validated|still found|could not fix/);
  } finally {
    w.done();
  }
});

test('S2: a suite the policy refuses never runs, is named, and the change is marked not verified (a script whose body publishes: only the script inspector sees it)', async () => {
  const w = makeWorld();
  try {
    writeScripts(w, { 'test:release': 'npm publish' });
    const t = rig(w, { cleanup: false, suites: [{ kind: 'unit', command: 'npm run test:unit' }, { kind: 'e2e', command: 'npm run test:release' }, { kind: 'e2e', command: 'curl https://example.invalid/x' }], testValidator: passAll });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(t.ran.filter((x) => /curl|test:release/.test(x.command)).length, 0, 'the refused suites never ran');
    assert.match((r as { unverified?: string }).unverified ?? '', /curl https:\/\/example\.invalid\/x.*refused.*the suite did not run/);
    assert.match((r as { unverified?: string }).unverified ?? '', /npm run test:release.*refused.*the suite did not run/);
  } finally {
    w.done();
  }
});

test('N4: "go on without" holds for the worktree state it was chosen on; a change made afterwards (even an untracked file) reopens it, so the Checks step tries the suite again', async () => {
  const w = makeWorld();
  try {
    writeScripts(w);
    const t = rig(w, {
      cleanup: false,
      askTests: true, gate: (title) => (/could not run here/.test(title) ? { action: 'decline', byPerson: true } : undefined),
      suites: E2E_SUITES,
      run: simulatorDown,
      // The validator runs after the decision; a file appears in the worktree meanwhile (a later step's work).
      testValidator: { validate: async () => (writeFileSync(join(wtPath(w), 'src', 'later.js'), 'later\n'), { ok: true, verdict: 'pass', findings: [], criteria: [{ n: 1, met: true }], summary: 'proven' }) },
    });
    await t.session.run({ ticketKey: 'ABC-123' });
    assert.ok(t.ran.some((x) => x.command === 'npm run test:e2e'), 'the Checks step tried the e2e suite: the earlier decision did not hold for the new state');
  } finally {
    w.done();
  }
});

test('B3: missing-imports is a rule: Enforce (default) stops the Checks step on an import of a file that does not exist; set to Warn the checks go on, with an amber line', { timeout: 120_000 }, async () => {
  const widget = "import { gone } from './nowhere.js';\nimport { ok } from './widget.js';\n";
  const w1 = makeWorld();
  try {
    const t = rig(w1, { cleanup: false, widget, testValidator: passAll });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.notEqual(r.kind, 'delivered', pipelineResultText(r));
    assert.ok(t.traces.some((l) => /1 import\(s\) of files that do not exist/.test(l)), 'the import was named');
    assert.equal(t.gh.length, 0, 'nothing was pushed');
  } finally {
    w1.done();
  }
  const w2 = makeWorld();
  const lines: string[] = [];
  configureHardlines({ warn: () => ['missing-imports'], trace: (l) => lines.push(l) });
  try {
    const t = rig(w2, { cleanup: false, widget, testValidator: passAll });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    assert.ok(!t.traces.some((l) => /of files that do not exist/.test(l)));
    assert.equal(lines.filter((l) => /AMBER missing-imports would refuse here/.test(l)).length, 1);
  } finally {
    resetHardlines();
    w2.done();
  }
});

test('Review A-03: a resume that starts at Tests with a held change dates it by its files, so a proof given before the hand edit is not used for it', async () => {
  const w = makeWorld();
  const marks = new CriteriaMarks(new MemoryMarksStore());
  setCriteriaMarks(marks);
  try {
    const first = rig(w, { testFails: true });
    assert.equal((await first.session.run({ ticketKey: 'ABC-123' })).kind, 'checks_failed');
    // a proof given long before the held change's files were last written (a hand edit, an earlier run's code)
    marks.prove('ABC-123', [{ text: 'The API returns colour.' }], 'ACC-1', { by: 'person', who: 'you (fs)', kind: 'link', ref: 'https://ci.example.test/run/7', what: 'the whole suite passed on the CI run of this branch', checked: 'a link the person gave; attested by the person', at: 1 });
    const second = rig(w, { cleanup: false, testValidator: { validate: async () => ({ ok: true, verdict: 'pass', findings: [], criteria: [{ n: 1, met: true }], summary: 'ACC-1 is proven' }) } });
    await second.session.run({ ticketKey: 'ABC-123' });
    assert.ok(second.traces.some((l) => /resume: the worktree already holds 1 changed file/.test(l)));
    assert.ok(second.traces.some((l) => /ACC-1's proof .* is about code from before the last change, so it is not used/.test(l)), second.traces.filter((l) => /proof/.test(l)).join(' | '));
  } finally {
    setCriteriaMarks(undefined);
    w.done();
  }
});

test('What the Tests step proved is ticked on the checklist', async () => {
  const w = makeWorld();
  try {
    writeScripts(w);
    const t = rig(w, { cleanup: false, suites: [{ kind: 'unit', command: 'npm run test:unit' }], testValidator: passAll, noVerdicts: true });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    assert.ok(t.ui.asked.some((q) => /validate the acceptance criteria of ABC-123 \(1 of 1 proven by the tests\)/.test(q)), t.ui.asked.join('\n'));
  } finally {
    w.done();
  }
});
