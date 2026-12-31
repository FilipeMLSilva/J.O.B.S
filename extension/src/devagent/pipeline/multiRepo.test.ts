// A ticket across several repos: the writer routes each edit by its `repo` field (an unconfigured repo is refused), and the
// pipeline gives every touched repo its own branch guard, commit approval (hooks respected), test commands and push; the
// checker reads all the checkouts; files_changed is labelled; and a failure in one repo stops the run before any push.
// REAL git in temp repositories with bare origins; the writer's model, `gh` and the commands' runner are scripted.

import { sharded } from '../../testFixtures/shard.js';
import '../../testEnv.js'; // J19: no tracker token from the shell
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { CommandResult } from '../../wizard/types.js';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import { DevAgentEngine, type DevAgentInput, type DevAgentResult, type DevAgentUi } from '../engine.js';
import { FakeGit, FakeUi, FakeWorkspace, harness } from '../fakePorts.js';
import type { CheckRun, CheckRunner } from './checks.js';
import { createApprovalPort } from '../../autonomy/approvals.js';
import { answerGate, invokeGuarded, type LmToolDeps } from '../../lmtools/core.js';
import { GateRegistry, type PendingGate } from './gates.js';
import { bindLedger } from './gateHub.js';
import { PipelineGit } from './gitOps.js';
import type { DocsClosing } from './docsStep.js';
import { buildMultiRepo } from './multiRepo.js';
import { DEFAULT_PR_TITLE } from './publish.js';
import { RepoMap, NO_CHECKOUT, whereToLook } from './repos.js';
import { PipelineSession, pipelineResultText, type PipelineLocalResult, type PipelineSessionDeps } from './session.js';
import { cloneWorld } from '../../testFixtures/gitTemplate.js';

const test = sharded(3);

const API = 'ghe.example.test/acme/widget-api';
const WEB = 'ghe.example.test/acme/widget-web';

// ---- RepoMap (pure)

test('RepoMap: no name means the primary; a name matches with or without the host; an unconfigured repo is refused', () => {
  const map = new RepoMap([{ name: API, path: '.' }, { name: WEB, path: '../widget-web' }, { name: 'acme/no-path' }], '/work/widget-api', API);
  assert.equal(map.multi, true);
  assert.deepEqual(map.entries.map((e) => [e.name, e.primary]), [[API, true], [WEB, false]], 'a repo with no local path cannot be written in');
  assert.equal(map.primary.root.replace(/\\/g, '/').endsWith('/work/widget-api'), true);
  assert.equal(map.entries[1]!.root.replace(/\\/g, '/').endsWith('/work/widget-web'), true, 'a relative path is relative to the primary checkout');
  const name = (raw: string | undefined) => {
    const r = map.resolve(raw);
    return r.ok ? r.entry.name : r.reason;
  };
  assert.equal(name(undefined), API);
  assert.equal(name('  '), API);
  assert.equal(name(WEB), WEB);
  assert.equal(name('acme/widget-web'), WEB, 'owner/name without the host');
  assert.equal(name('ACME/Widget-Web.git'), WEB, 'case and a .git suffix do not matter');
  assert.match(name('acme/other'), /"acme\/other".*not in jobs\.routing\.repos.*known: ghe\.example\.test\/acme\/widget-api, ghe\.example\.test\/acme\/widget-web/);
  assert.match(name('acme/no-path'), /not in jobs\.routing\.repos with a local path/);
});

test('RepoMap: one configured repo (or none) is not multi, and the repo field stays ignored as before', () => {
  assert.equal(new RepoMap([], '/work/a', 'acme/a').multi, false);
  assert.equal(new RepoMap([{ name: 'acme/a', path: '.' }], '/work/a').multi, false);
  assert.equal(buildMultiRepo({ routing: [], root: '/work/a', runner: new NodeCommandRunner(), storagePath: '/s', probe: async () => undefined }), undefined);
});

// ---- the writer routes by `repo`

class TwoCheckoutWorkspace extends FakeWorkspace {
  readonly other = new Map<string, string>();
  async readIn(_root: string, rel: string): Promise<string | undefined> {
    return this.other.get(rel);
  }
}

function engineFor(edits: { path: string; content: string; repo?: string }[]) {
  const h = harness({
    files: { 'src/widget.js': 'old api\n' },
    answers: { 'devagent/propose': { status: 'proposed', summary: 'colour', plan: ['api', 'web'], edits } },
  });
  const ws = new TwoCheckoutWorkspace(new Map([['src/widget.js', 'old api\n']]), '/work/widget-api');
  ws.other.set('src/render.js', 'old web\n');
  const map = new RepoMap([{ name: API, path: '.' }, { name: WEB, path: '../widget-web' }], '/work/widget-api', API);
  const ui = new FakeUi(true);
  const engine = new DevAgentEngine({ ...h.deps, workspace: ws, git: new FakeGit(ws), ui, repos: () => map });
  return { engine, ws, ui, calls: h.calls, map };
}

test('the writer: each edit lands in the checkout its repo names, the model is told the repos, and the approval labels every file', async () => {
  const { engine, ws, ui, calls } = engineFor([
    { repo: 'acme/widget-api', path: 'src/widget.js', content: 'new api\n' },
    { repo: WEB, path: 'src/render.js', content: 'new web\n' },
  ]);
  const r = await engine.run({ task: 'colour' });
  assert.equal(r.kind, 'applied');
  assert.deepEqual(calls.find((c) => c.method === 'devagent/propose')!.params.repos, [API, WEB]);
  const changes = ws.applied[0]!;
  assert.deepEqual(changes.map((c) => [c.repo, c.path]), [[API, 'src/widget.js'], [WEB, 'src/render.js']]);
  assert.equal(changes[1]!.abs.replace(/\\/g, '/').endsWith('/work/widget-web/src/render.js'), true, 'the second edit is written under the second checkout');
  assert.match(ui.confirms[0]!.detail, new RegExp(`edit src/render\\.js  \\(\\+1 -1\\)  in ${WEB}`));
  assert.deepEqual(r.kind === 'applied' ? r.files.map((f) => f.repo) : [], [API, WEB]);
});

test('the writer: an edit naming an unconfigured repo refuses the whole proposal, with nothing applied', async () => {
  const { engine, ws, ui } = engineFor([
    { repo: API, path: 'src/widget.js', content: 'new api\n' },
    { repo: 'acme/elsewhere', path: 'src/x.js', content: 'x\n' },
  ]);
  const r = await engine.run({ task: 'colour' });
  assert.equal(r.kind, 'refused');
  assert.match(r.kind === 'refused' ? r.reason : '', /"acme\/elsewhere".*not in jobs\.routing\.repos/);
  assert.equal(ws.applied.length, 0, 'nothing was written');
  assert.equal(ui.confirms.length, 0, 'and nothing was asked');
  assert.match(ui.errors.join('\n'), /acme\/elsewhere/, 'the person is told why');
});

test('the writer: a refusal from beforeApply (a repo off its ticket branch) stops before the approval', async () => {
  const { engine, ws, ui } = engineFor([{ repo: WEB, path: 'src/render.js', content: 'new web\n' }]);
  const r = await engine.run({ task: 'colour', beforeApply: async (touched) => `${touched[0]!.name}: on main` });
  assert.deepEqual(r, { kind: 'refused', reason: `${WEB}: on main` });
  assert.equal(ws.applied.length, 0);
  assert.equal(ui.confirms.length, 0);
});

test('the writer: with one configured repo the repo field is ignored, exactly as before', async () => {
  const h = harness({ files: { 'src/widget.js': 'old\n' }, answers: { 'devagent/propose': { status: 'proposed', summary: 's', edits: [{ repo: 'acme/anything', path: 'src/widget.js', content: 'new\n' }] } } });
  const engine = new DevAgentEngine({ ...h.deps, repos: () => new RepoMap([{ name: API, path: '.' }], '/ws', API) });
  assert.equal((await engine.run({ task: 't' })).kind, 'applied');
  assert.equal('repos' in h.calls.find((c) => c.method === 'devagent/propose')!.params, false, 'the model is not asked for repo fields');
});

// ---- the pipeline across two real repositories

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

const BRANCH = 'feature/ABC-123-add-a-colour';

interface World {
  root: string;
  api: string;
  web: string;
  storage: string;
  origins: { api: string; web: string };
  done: () => void;
}

/** Two repos on `main` with bare origins, each switched to the ticket branch (J.O.B.S does not create branches: J5). */
function makeWorld(opts: { webBranch?: string; webOrigin?: boolean } = {}): World {
  const p = cloneWorld('jobs-multi-', `multi:${JSON.stringify(opts)}`, (root) => {
    const storage = join(root, 'storage');
    mkdirSync(storage);
    const make = (name: string, branch: string, origin: boolean): { dir: string; origin: string } => {
      const dir = join(root, name);
      const bare = join(root, `${name}-origin.git`);
      mkdirSync(dir);
      git(root, 'init', '-q', '--bare', '-b', 'main', bare);
      git(dir, 'init', '-q', '-b', 'main');
      git(dir, 'config', 'user.email', 'dev@example.invalid');
      git(dir, 'config', 'user.name', 'Dev');
      git(dir, 'config', 'commit.gpgsign', 'false');
      git(dir, 'config', 'core.autocrlf', 'false');
      writeFileSync(join(dir, 'README.md'), `${name}\n`);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'ABC-1 initial');
      if (origin) {
        git(dir, 'remote', 'add', 'origin', bare.replace(/\\/g, '/'));
        git(dir, 'push', '-q', 'origin', 'main');
        git(dir, 'remote', 'set-head', 'origin', 'main');
      }
      if (branch !== 'main') git(dir, 'switch', '-q', '-c', branch);
      return { dir, origin: bare };
    };
    const api = make('widget-api', BRANCH, true);
    const web = make('widget-web', opts.webBranch ?? BRANCH, opts.webOrigin ?? true);
    return { root, api: api.dir, web: web.dir, storage, origins: { api: api.origin, web: web.origin } };
  });
  return { ...p, done: () => rmSync(p.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) };
}

function hook(dir: string, name: string, script: string): void {
  mkdirSync(join(dir, '.git', 'hooks'), { recursive: true });
  const path = join(dir, '.git', 'hooks', name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
}

const originBranches = (origin: string): string[] => git(origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split(/\r?\n/).filter(Boolean).sort();

class ScriptedUi implements DevAgentUi {
  asked: string[] = [];
  details: string[] = [];
  constructor(private readonly answers: [RegExp, boolean][]) {}
  async confirm(title: string, detail = ''): Promise<boolean> {
    this.asked.push(title);
    this.details.push(detail);
    return this.answers.find(([re]) => re.test(title))?.[1] ?? false;
  }
  info(): void {}
  warn(): void {}
  error(): void {}
}

const ALL_YES: [RegExp, boolean][] = [[/commit/, true], [/push/, true], [/pull request/, true]];

interface Rig {
  session: PipelineSession;
  ui: ScriptedUi;
  ran: { command: string; cwd: string }[];
  validate: Record<string, unknown>[];
  gh: { args: string[]; cwd?: string }[];
  traces: string[];
  sidecar: string[];
  engineCalls: DevAgentInput[];
  submission: () => string;
}

/** The writer is scripted (it writes into both checkouts and reports the repo of each file, as the real engine does). */
interface GateRig {
  gates: GateRegistry;
  /** What the popup answers for a question (by title): true / false, or 'chat' for "Answer in chat". */
  popup: (title: string) => boolean | 'chat';
  onChat?: (gate: PendingGate) => void;
}

function rig(w: World, opts: { answers?: [RegExp, boolean][]; webTestFails?: boolean; webFilesFirst?: boolean; docs?: DocsClosing; gate?: GateRig; revisions?: boolean; establish?: boolean } = {}): Rig {
  // The plan and the code change are approved first; `opts.answers` scripts the rest.
  const ui = new ScriptedUi([[/approve the plan/, true], [/validate the acceptance criteria/, true], ...(opts.answers ?? ALL_YES)]);
  // The plan is approved on the cockpit card (no popup): the person's click on Approve plan, as soon as it is asked.
  opts.gate?.gates.subscribe({ onOpen: (g) => void (g.step === 'planning' && queueMicrotask(() => opts.gate!.gates.answer(g.runId, g.gateId, { action: 'approve' }, 'the cockpit'))) });
  // The real approval port over a registry, with a scripted popup (the editor's modal).
  const port = opts.gate
    ? createApprovalPort({
        ask: async (title, detail) => (ui.asked.push(title), ui.details.push(detail), /approve the plan|validate the acceptance criteria/.test(title) ? true : opts.gate!.popup(title)),
        autonomous: () => false,
        allowPushAndPr: () => false,
        gates: opts.gate.gates,
        openChat: (g) => opts.gate!.onChat?.(g),
        cardSteps: ['planning'],
      })
    : undefined;
  const ran: Rig['ran'] = [];
  const validate: Rig['validate'] = [];
  const gh: Rig['gh'] = [];
  const traces: string[] = [];
  const sidecar: string[] = [];
  const engineCalls: DevAgentInput[] = [];
  const map = new RepoMap([{ name: API, path: w.api }, { name: WEB, path: w.web }], w.api, API);
  const multi = buildMultiRepo({ routing: [{ name: API, path: w.api }, { name: WEB, path: w.web }], root: w.api, primaryName: API, runner: new NodeCommandRunner(), storagePath: w.storage, probe: async () => ({ testCommand: 'npm test' }) }, map)!;
  const runner: CheckRunner = {
    async run(command: string, cwd: string): Promise<CheckRun> {
      ran.push({ command, cwd });
      const failing = opts.webTestFails && cwd === w.web;
      return { code: failing ? 1 : 0, output: failing ? 'web: 1 failing' : 'ok', timedOut: false, ms: 1 };
    },
  };
  const engine = {
    async run(input: DevAgentInput): Promise<DevAgentResult> {
      engineCalls.push(input);
      // The Tests step asks the writer for tests; this stand-in has none to add.
      if (input.task?.startsWith('The code change is written and approved')) return { kind: 'nothing', message: 'already covered' };
      if (engineCalls.filter((x) => !x.task?.startsWith('The code change is written and approved')).length > 1) {
        if (!opts.revisions) return { kind: 'nothing', message: 'no further change' };
        // A revision: the writer changes the api repo once more, in a file of its own.
        const name = `extra${engineCalls.filter((x) => !x.task?.startsWith('The code change is written and approved')).length}.js`;
        mkdirSync(join(w.api, 'src'), { recursive: true });
        writeFileSync(join(w.api, 'src', name), `${input.task ?? ''}\n`);
        return { kind: 'applied', summary: 'Revised.', files: [{ path: `src/${name}`, repo: API, added: 1, removed: 0 }], uncommitted: [`src/${name}`] };
      }
      const web = multi.others[0]!.entry;
      if (input.beforeApply) {
        const refusal = await input.beforeApply([web]);
        if (typeof refusal === 'string') return { kind: 'refused', reason: refusal };
      }
      mkdirSync(join(w.api, 'src'), { recursive: true });
      mkdirSync(join(web.root, 'src'), { recursive: true });
      writeFileSync(join(w.api, 'src', 'widget.js'), 'api colour\n');
      writeFileSync(join(web.root, 'src', 'render.js'), 'web colour\n');
      return { kind: 'applied', summary: 'Show the colour.', files: [{ path: 'src/widget.js', repo: API, added: 1, removed: 0 }, { path: 'src/render.js', repo: WEB, added: 1, removed: 0 }], uncommitted: ['src/widget.js'] };
    },
  };
  const session = new PipelineSession({
    engine,
    git: new PipelineGit(new NodeCommandRunner(), w.api),
    tickets: { getTicket: async (id) => ({ id, title: 'Show the colour', description: 'Acceptance criteria:\nACC-1: The API returns colour.\nACC-2: The web shows it.', repo: API, labels: [] }) },
    sidecar: {
      async request<T>(method: string, params: unknown): Promise<T> {
        sidecar.push(method);
        if (method === 'adhoc/branchName') return { branch: BRANCH } as T;
        if (method === 'review/scanSecrets') return { found: false, count: 0, labels: [] } as T;
        if (method === 'devagent/validate') {
          validate.push(params as Record<string, unknown>);
          return { status: 'validated', verdicts: [{ acc: 'ACC-1', met: true, reason: 'read widget.js' }, { acc: 'ACC-2', met: true, reason: 'read render.js' }] } as T;
        }
        if (method === 'devagent/checksFailed') return { incidentReport: '<storage>/incident-reports/devagent-checks.md' } as T;
        if (method === 'devagent/commitFailed') return { incidentReport: '<storage>/incident-reports/devagent-commit.md' } as T;
        if (method === 'devagent/deliveryFailed') return { incidentReport: '<storage>/incident-reports/devagent-delivery.md' } as T;
        throw new Error(`unscripted ${method}`);
      },
    },
    storagePath: w.storage,
    ui: port ? port.ui(ui) : ui,
    ...(opts.gate ? { gates: opts.gate.gates } : {}),
    settings: () => ({ commitMessage: '{TICKET} {headline}', branchPattern: 'feature/{TICKET}-{slug}' }),
    trace: (l) => traces.push(l),
    repos: multi,
    ...(opts.docs ? { docs: opts.docs, root: w.api } : {}),
    ...(opts.establish ? { docsEstablish: async () => true } : {}),
    checks: {
      runner,
      root: w.api,
      commands: async () => ({ test: 'npm test', source: 'the repo profile' }),
      checkout: () => ({ cwd: w.api, addDirs: [] }),
    },
    publish: {
      cwd: w.api,
      ...(port ? { approvals: port } : {}),
      repo: async () => API,
      settings: () => ({ prTitle: DEFAULT_PR_TITLE, allowWithoutAsking: false }),
      now: () => new Date('2026-10-08T09:00:00.000Z'),
      gh: {
        async run(command: string, args: string[], o?: { cwd?: string }): Promise<CommandResult> {
          assert.equal(command, 'gh');
          gh.push({ args, cwd: o?.cwd });
          if (args[1] === 'list') return { code: 0, stdout: '[]', stderr: '' };
          if (args[1] === 'create') return { code: 0, stdout: `https://ghe.example.test/${args[args.indexOf('--repo') + 1]!.replace('ghe.example.test/', '')}/pull/7\n`, stderr: '' };
          return { code: 1, stdout: '', stderr: `unscripted gh ${args.join(' ')}` };
        },
      },
    },
  });
  return { session, ui, ran, validate, gh, traces, sidecar, engineCalls, submission: () => readFileSync(join(w.storage, 'submission.md'), 'utf8') };
}

test('two repos: one branch guard, one commit approval, one hook run and one set of tests each; the checker reads both; files_changed is labelled; nothing is pushed without approval', async () => {
  const w = makeWorld();
  try {
    hook(w.web, 'pre-commit', 'echo ran >> "$(git rev-parse --git-dir)/pre-commit.log"');
    // ONE question commits and pushes; the pull request is the one left unanswered (declined) here.
    const r = rig(w, { answers: [[/commit and push/, true]] });
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'verified', pipelineResultText(out));
    if (out.kind !== 'verified') return;
    assert.deepEqual(out.repos!.map((o) => [o.repo, o.branch]), [[API, BRANCH], [WEB, BRANCH]]);
    assert.deepEqual(out.repos!.map((o) => o.filesChanged), [['src/widget.js'], ['src/render.js']]);
    assert.deepEqual(out.filesChanged, [`${API}: src/widget.js`, `${WEB}: src/render.js`]);
    assert.equal(git(w.api, 'log', '-1', '--format=%s'), 'ABC-123 Show the colour');
    assert.equal(git(w.web, 'log', '-1', '--format=%s'), 'ABC-123 Show the colour', 'a commit in each checkout');
    assert.notEqual(git(w.api, 'rev-parse', 'HEAD'), git(w.web, 'rev-parse', 'HEAD'));
    assert.equal(readFileSync(join(w.web, '.git', 'pre-commit.log'), 'utf8').trim(), 'ran', 'the second repo\'s own hook ran');
    // ONE commit question for both repos, listing each.
    assert.equal(r.ui.asked.filter((t) => /commit and push/.test(t)).length, 1, 'one question for all repos');
    assert.match(r.ui.asked.filter((t) => /commit and push/.test(t))[0]!, new RegExp(`commit and push 2 files in 2 repos \\(${API}, ${WEB}\\)\\?$`));
    assert.deepEqual(r.ran.map((x) => x.cwd), [w.api, w.web], 'each repo ran its tests in its own checkout');
    // The checker: the primary is its working directory, the other repo an added directory, changed files labelled.
    const v = r.validate[0] as { checkout: { cwd: string; addDirs: string[] }; changedFiles: string[]; testSummary: string };
    assert.equal(v.checkout.cwd, w.api);
    assert.deepEqual(v.checkout.addDirs, [w.web]);
    assert.deepEqual(v.changedFiles, [`${API}: src/widget.js`, `${WEB}: src/render.js`]);
    assert.match(v.testSummary, new RegExp(`test \`npm test\` in ${API}: passed; test \`npm test\` in ${WEB}: passed`));
    // The commit-and-push question was approved, so both branches are out; the pull request question was declined.
    assert.deepEqual(originBranches(w.origins.api), [BRANCH, 'main']);
    assert.deepEqual(originBranches(w.origins.web), [BRANCH, 'main']);
    assert.equal(r.gh.filter((x) => x.args[1] === 'create').length, 0, 'no pull request');
    const text = pipelineResultText(out);
    assert.match(text, new RegExp(`${API}: src/widget\\.js; ${WEB}: src/render\\.js`));
    assert.ok(text.includes('Not delivered: You declined the pull request'), text);
  } finally {
    w.done();
  }
});

test('the second repo on the default branch gets its own ticket branch before anything is written there', async () => {
  const w = makeWorld({ webBranch: 'main' });
  try {
    const mainBefore = git(w.web, 'rev-parse', 'main');
    const r = rig(w);
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered');
    assert.equal(git(w.web, 'branch', '--show-current'), BRANCH);
    assert.equal(git(w.web, 'rev-parse', 'main'), mainBefore, 'main of the second repo has no new commit');
  } finally {
    w.done();
  }
});

test('the second repo with an uncommitted file is refused by Setup, naming the repo and the file, and nothing is lost', async () => {
  const w = makeWorld({ webBranch: 'main' });
  try {
    writeFileSync(join(w.web, 'notes.txt'), 'mine\n');
    const r = rig(w);
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'not_applied');
    assert.match(out.kind === 'not_applied' && out.result.kind === 'refused' ? out.result.reason : '', new RegExp(`${WEB}: .*notes\\.txt`));
    assert.equal(readFileSync(join(w.web, 'notes.txt'), 'utf8'), 'mine\n');
    assert.equal(git(w.web, 'branch', '--show-current'), 'main');
    assert.deepEqual(r.ui.asked.filter((t) => !/approve the plan/.test(t)), [], 'nothing past the plan was asked');
  } finally {
    w.done();
  }
});

test('a failing test in repo 2 ends in checks_failed with a breakage report, and nothing is pushed in either repo', async () => {
  const w = makeWorld();
  try {
    const r = rig(w, { webTestFails: true });
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'checks_failed');
    if (out.kind !== 'checks_failed') return;
    assert.equal(out.stage, 'tests');
    assert.match(out.detail, new RegExp(`\`npm test\` in ${WEB} exited with code 1`));
    assert.match(out.incidentReport ?? '', /devagent-checks\.md/);
    assert.equal(r.gh.length, 0, 'gh was never called');
    assert.equal(r.ui.asked.some((t) => /push|pull request/i.test(t)), false, 'no push or PR was even asked');
    assert.deepEqual(originBranches(w.origins.api), ['main']);
    assert.deepEqual(originBranches(w.origins.web), ['main']);
    assert.match(readFileSync(join(w.storage, 'submission.md'), 'utf8'), /Nothing was submitted to GitHub/);
    assert.match(pipelineResultText(out), /The change is not verified: .*still failed/);
    assert.equal(git(w.api, 'log', '-1', '--format=%s'), 'ABC-1 initial', 'nothing was committed in either repo');
    assert.equal(git(w.web, 'log', '-1', '--format=%s'), 'ABC-1 initial');
  } finally {
    w.done();
  }
});

test('a hook rejecting the commit in repo 2 stops there: repo 1 stays committed locally, nothing is pushed, and the answer says so', async () => {
  const w = makeWorld();
  try {
    hook(w.web, 'commit-msg', 'echo "web hook says no" >&2; exit 1');
    const r = rig(w);
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'commit_failed');
    assert.match(out.kind === 'commit_failed' ? out.hook : '', /web hook says no[\s\S]*Already committed \(not pushed\): .*widget-api/);
    assert.equal(r.gh.length, 0);
    assert.deepEqual(originBranches(w.origins.api), ['main']);
  } finally {
    w.done();
  }
});

test('all verified: each repo pushes and opens its own pull request behind its own approval, in order, with one section per repo in submission.md', async () => {
  const w = makeWorld();
  try {
    const r = rig(w);
    const out: PipelineLocalResult = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', pipelineResultText(out));
    if (out.kind !== 'delivered') return;
    // Stage M: ONE question per step for both repos: the plan, the validation, commit-and-push, the pull requests.
    assert.deepEqual(r.ui.asked, [
      'J.O.B.S: approve the plan for ABC-123?',
      'J.O.B.S: validate the acceptance criteria of ABC-123 (2 of 2 proven by the tests)',
      `J.O.B.S: commit and push 2 files in 2 repos (${API}, ${WEB})?`,
      `J.O.B.S: open 2 pull requests on ghe.example.test (${API}, ${WEB})?`,
    ]);
    assert.deepEqual(originBranches(w.origins.api), [BRANCH, 'main']);
    assert.deepEqual(originBranches(w.origins.web), [BRANCH, 'main']);
    const creates = r.gh.filter((c) => c.args[1] === 'create');
    assert.deepEqual(creates.map((c) => c.args[c.args.indexOf('--repo') + 1]), [API, WEB]);
    assert.deepEqual(creates.map((c) => c.cwd), [w.api, w.web], 'gh runs in each repo\'s checkout');
    assert.deepEqual(out.repos!.map((o) => o.prUrl), [`https://ghe.example.test/acme/widget-api/pull/7`, `https://ghe.example.test/acme/widget-web/pull/7`]);
    const md = r.submission();
    assert.equal((md.match(/^## Repository: /gm) ?? []).length, 2);
    assert.match(md, new RegExp(`## Repository: ${API}\\n\\n### Push[\\s\\S]*## Repository: ${WEB}\\n\\n### Push`));
    assert.match(md, /Result: pushed/);
    assert.match(pipelineResultText(out), new RegExp(`${API}: https://.*widget-api/pull/7; ${WEB}: https://.*widget-web/pull/7`));
  } finally {
    w.done();
  }
});

test('no partial publish: a repo that cannot be published (no origin) stops the run before the first push', async () => {
  const w = makeWorld({ webOrigin: false });
  try {
    const r = rig(w);
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'verified');
    assert.match(out.kind === 'verified' ? (out.notDelivered ?? '') : '', new RegExp(`${WEB}: There is no .origin. remote.*No repository was pushed`));
    assert.equal(r.ui.asked.some((t) => /open .*pull request/.test(t)), false, 'no pull request was asked');
    assert.deepEqual(originBranches(w.origins.api), ['main']);
    assert.match(r.submission(), /No repository was pushed/);
  } finally {
    w.done();
  }
});

test('a pre-push hook rejecting the second repo stops there: the first stays pushed, no pull request is opened, and the answer says so', async () => {
  const w = makeWorld();
  try {
    hook(w.web, 'pre-push', 'echo "web pre-push says no" >&2; exit 1');
    const r = rig(w);
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivery_failed');
    if (out.kind !== 'delivery_failed') return;
    assert.equal(out.step, 'push');
    assert.equal(out.pushed, true);
    assert.ok(out.detail.startsWith(`${WEB}: `), out.detail);
    assert.ok(out.detail.includes(`Already pushed: ${API} (no pull request was opened)`), out.detail);
    assert.deepEqual(originBranches(w.origins.api), [BRANCH, 'main']);
    assert.deepEqual(originBranches(w.origins.web), ['main']);
    assert.equal(r.gh.filter((c) => c.args[1] === 'create').length, 0);
  } finally {
    w.done();
  }
});

test('R9, multi-repo: the docs step runs per repo, in its own checkout, with no question, before the commit; the docs go out in each repo\'s one commit', async () => {
  const w = makeWorld();
  try {
    const roots: string[] = [];
    const order: string[] = [];
    const docs: DocsClosing = {
      layout: async () => ({ kind: 'jobs', dir: 'docs/generated' }),
      async generateEach(input) {
        roots.push(input.workspaceRoot);
        order.push('quote');
        if (!(await input.confirm({ modelRequests: input.files.length, inputChars: 10, files: input.files }))) return { kind: 'declined' };
        return { kind: 'done', modelCalls: input.files.length, docs: input.files.map((file) => ({ file, markdown: '## Technical\nT\n## Non-technical\nN\n' })) };
      },
    };
    const r = rig(w, { docs, answers: [[/update docs/, true], [/commit and push/, true], [/pull request/, true]] });
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', pipelineResultText(out));
    assert.deepEqual([...roots].sort(), [w.api, w.web].sort(), 'each repo generates in its own checkout');
    // The docs of the touched files need no question, in either repo.
    assert.equal(r.ui.asked.filter((t) => /update docs/.test(t)).length, 0, 'no docs question');
    // Nothing is committed before Commit & Push, so the docs go out in each repo's ONE commit.
    for (const [dir, origin, src] of [[w.api, w.origins.api, 'src/widget.js'], [w.web, w.origins.web, 'src/render.js']] as const) {
      assert.equal(git(dir, 'log', '-1', '--format=%s'), 'ABC-123 Show the colour');
      assert.equal(git(dir, 'rev-list', '--count', 'main..HEAD'), '1', 'one commit per repo');
      assert.match(git(dir, 'show', '--stat', '--format=', 'HEAD'), new RegExp(`docs/generated/${src.replace('.', '\\.')}\\.md`), 'the docs are in that commit');
      assert.match(git(origin, 'show', '--stat', '--format=', BRANCH), /docs\/generated\//, 'the push carried them');
    }
    if (out.kind === 'delivered') assert.equal(out.repos!.length, 2);
  } finally {
    w.done();
  }
});

// ---- Stage Q (Q1): one question per step across all repos

test('Q1: the ONE commit-and-push question lists every repo with its branch and files, and the pull request question lists every repo too', async () => {
  const w = makeWorld();
  try {
    const r = rig(w);
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', pipelineResultText(out));
    const at = (re: RegExp): string => r.ui.details[r.ui.asked.findIndex((t) => re.test(t))]!;
    const commit = at(/commit and push/);
    assert.ok(commit.includes(`${API} (${BRANCH}), 1 file(s):
src/widget.js`), commit);
    assert.ok(commit.includes(`${WEB} (${BRANCH}), 1 file(s):
src/render.js`), commit);
    const pr = at(/pull request/);
    for (const name of [API, WEB]) assert.ok(pr.includes(`${name}
Repository: ${name}
From ${BRANCH} into main`), `${name} in the pull request question`);
    assert.equal(r.ui.asked.length, 4, 'plan, validation, commit-and-push, pull request: one each, however many repos');
  } finally {
    w.done();
  }
});

test('Q1: declining the one commit question commits in NEITHER repo', async () => {
  const w = makeWorld();
  try {
    const r = rig(w, { answers: [] });
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'uncommitted');
    assert.match(out.kind === 'uncommitted' ? out.reason : '', /You declined the commit in every repo/);
    assert.equal(git(w.api, 'log', '-1', '--format=%s'), 'ABC-1 initial');
    assert.equal(git(w.web, 'log', '-1', '--format=%s'), 'ABC-1 initial');
    assert.equal(r.ui.asked.length, 3, 'the plan, the validation, then the declined commit-and-push');
  } finally {
    w.done();
  }
});

test('Q1: declining the one pull request question leaves BOTH branches pushed and opens no pull request', async () => {
  const w = makeWorld();
  try {
    const r = rig(w, { answers: [[/commit and push/, true]] });
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'verified');
    assert.match(out.kind === 'verified' ? (out.notDelivered ?? '') : '', /You declined the pull requests\. .* are pushed; no pull request was opened/);
    assert.deepEqual(originBranches(w.origins.api), [BRANCH, 'main']);
    assert.deepEqual(originBranches(w.origins.web), [BRANCH, 'main']);
    assert.equal(r.gh.filter((c) => c.args[1] === 'create').length, 0);
    assert.equal(r.ui.asked.length, 4);
  } finally {
    w.done();
  }
});

test('Q1: declining the one docs question documents neither repo; 2.2.2: and nothing is committed or pushed in either (docs are mandatory)', async () => {
  const w = makeWorld();
  try {
    const modelCalls: number[] = [];
    const docs: DocsClosing = {
      layout: async () => ({ kind: 'jobs', dir: 'docs/generated' }),
      async generateEach(input) {
        if (!(await input.confirm({ modelRequests: input.files.length, inputChars: 10, files: input.files }))) return { kind: 'declined' };
        modelCalls.push(input.files.length);
        return { kind: 'done', modelCalls: input.files.length, docs: [] };
      },
    };
    const r = rig(w, { docs, establish: true, answers: [[/commit and push/, true], [/pull request/, true]] });
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'uncommitted', pipelineResultText(out));
    assert.equal(r.ui.asked.filter((t) => /update docs/.test(t)).length, 1);
    assert.deepEqual(modelCalls, [], 'no model request for either repo');
    assert.ok(!r.ui.asked.some((t) => /commit and push/.test(t)), 'the push is not asked');
    assert.notEqual(git(w.api, 'log', '-1', '--format=%s'), 'ABC-123 Show the colour');
    assert.notEqual(git(w.web, 'log', '-1', '--format=%s'), 'ABC-123 Show the colour');
  } finally {
    w.done();
  }
});

// ---- Stage Q (Q2): "Answer in chat" leaves the gate pending

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  // Measured 2.3-2.6 s to reach the commit gate idle and 4.3 s on a cold first run (git init x4, hooks, checks); under a loaded PC it passed the old 4 s cap. 30 s is a ceiling for a hang, not a pace.
  for (let i = 0; i < 3000; i++) {
    if (cond()) return;
    await new Promise((res) => setTimeout(res, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test('Q2: choosing "Answer in chat" on the commit question leaves it pending (the row stays Needs you), opens the chat with it, and the answer from the chat lets the run go on', async () => {
  const w = makeWorld();
  try {
    const gates = new GateRegistry();
    const ledger: string[] = [];
    bindLedger(gates, () => ({ gate: (k) => void ledger.push(`gate ${k}`), clearGate: (k) => void ledger.push(`clear ${k}`) }));
    const chats: PendingGate[] = [];
    const r = rig(w, { gate: { gates, popup: (t) => (/commit and push/.test(t) ? 'chat' : true), onChat: (g) => chats.push(g) } });
    const run = r.session.run({ ticketKey: 'ABC-123' });
    await waitFor(() => gates.pending().length === 1, 'the commit gate');
    const g = gates.pending()[0]!;
    assert.equal(g.step, 'commit-push');
    assert.deepEqual(g.repos.map((x) => [x.repo, x.files]), [[API, ['src/widget.js (+1 -0)']], [WEB, ['src/render.js (+1 -0)']]], 'every repo and its files');
    assert.equal(g.key, 'ABC-123');
    assert.match(g.title, /commit and push 2 files in 2 repos/);
    assert.deepEqual(chats.map((c) => c.gateId), [g.gateId], 'the chat was opened with this question');
    assert.equal(ledger.at(-1), 'gate ABC-123', 'Needs you, and nothing cleared it');
    assert.equal(ledger.filter((l) => l.startsWith('clear')).length, 2, 'only the plan and the validation had been answered');
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(gates.pending().length, 1, 'still pending a moment later: nothing answered it');
    assert.equal(git(w.api, 'log', '-1', '--format=%s'), 'ABC-1 initial', 'nothing committed while the question is open');
    assert.equal(gates.answer(g.runId, g.gateId, { action: 'approve' }).ok, true);
    const out = await run;
    assert.equal(out.kind, 'delivered', pipelineResultText(out));
    assert.equal(ledger.filter((l) => l.startsWith('gate')).length, 4, 'a gate for the plan, the validation, commit-and-push and the pull request');
    assert.equal(ledger.filter((l) => l.startsWith('clear')).length, 4, 'every gate was cleared by its answer');
    assert.equal(gates.pending().length, 0);
  } finally {
    w.done();
  }
});

test('Q2: a decline from the chat is the same as No: nothing is committed, and the run ends with its gate closed', async () => {
  const w = makeWorld();
  try {
    const gates = new GateRegistry();
    const r = rig(w, { gate: { gates, popup: () => 'chat' } });
    const run = r.session.run({ ticketKey: 'ABC-123' });
    await waitFor(() => gates.pending().length === 1, 'the commit gate');
    const g = gates.pending()[0]!;
    gates.answer(g.runId, g.gateId, { action: 'decline' });
    const out = await run;
    assert.equal(out.kind, 'uncommitted');
    assert.equal(git(w.web, 'log', '-1', '--format=%s'), 'ABC-1 initial');
  } finally {
    w.done();
  }
});

test('Q2: a run that ends with a question still pending closes it (nothing waits forever)', async () => {
  const w = makeWorld();
  try {
    const gates = new GateRegistry();
    const r = rig(w, { gate: { gates, popup: () => 'chat' } });
    const run = r.session.run({ ticketKey: 'ABC-123' });
    await waitFor(() => gates.pending().length === 1, 'the commit gate');
    // The run is ended from outside (the registry closes the run's gates, as the session does when it throws or ends).
    const g = gates.pending()[0]!;
    assert.equal(gates.closeRun(g.runId), 1);
    const out = await run;
    assert.equal(out.kind, 'uncommitted');
    assert.equal(gates.pending().length, 0);
  } finally {
    w.done();
  }
});

// ---- Stage Q (Q3): the answers given through the jobs_answerGate tool

/** Answers every pending gate the way the Dev chat agent would: through the tool. `answerFor` returns the tool input (action, repos, instructions). */
function chatDriver(gates: GateRegistry, answerFor: (g: PendingGate, seenOfStep: number) => Record<string, unknown>): { seen: PendingGate[]; stop: () => void } {
  const seen: PendingGate[] = [];
  const deps = {
    sidecar: { request: async (m: string) => (m === 'control/status' ? { stopped: false } : { mode: 'dev' }) },
    degraded: () => undefined,
    storagePath: '/s',
    workspaceRoot: () => '/w',
    gates,
    trace: () => undefined,
  } as unknown as LmToolDeps;
  const timer = setInterval(() => {
    for (const g of gates.pending()) {
      if (seen.some((x) => x.gateId === g.gateId)) continue;
      seen.push(g);
      const n = seen.filter((x) => x.step === g.step).length;
      void invokeGuarded(answerGate, { runId: g.runId, gateId: g.gateId, ...answerFor(g, n) }, deps);
    }
  }, 5);
  return { seen, stop: () => clearInterval(timer) };
}

function chatRig(w: World, opts: { docs?: DocsClosing; revisions?: boolean; establish?: boolean } = {}) {
  const gates = new GateRegistry();
  const ledger: string[] = [];
  bindLedger(gates, () => ({ gate: () => void ledger.push('gate'), clearGate: () => void ledger.push('clear') }));
  const r = rig(w, { ...opts, gate: { gates, popup: () => 'chat' } });
  return { r, gates, ledger };
}

const stepsOf = (seen: PendingGate[]): string[] => seen.map((g) => g.step);
/** The row never has two questions open at once or a clear without a gate: gate, clear, gate, clear ... */
const alternates = (ledger: string[]): boolean => ledger.every((l, i) => l === (i % 2 === 0 ? 'gate' : 'clear'));

test('Q3: approve-subset at the commit and push: only the named repo is committed AND pushed (and gets a pull request); the other keeps its edits in the working tree, uncommitted', async () => {
  const w = makeWorld();
  try {
    const { r, gates, ledger } = chatRig(w);
    const d = chatDriver(gates, (g) => (g.step === 'commit-push' ? { action: 'approve-subset', repos: [API] } : { action: 'approve' }));
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    d.stop();
    assert.equal(out.kind, 'delivered', pipelineResultText(out));
    if (out.kind !== 'delivered') return;
    assert.deepEqual(out.repos!.map((o) => o.repo), [API]);
    assert.deepEqual(originBranches(w.origins.api), [BRANCH, 'main']);
    assert.deepEqual(originBranches(w.origins.web), ['main'], 'web was not pushed');
    assert.equal(git(w.web, 'log', '-1', '--format=%s'), 'ABC-1 initial', 'web was not committed');
    assert.match(git(w.web, 'status', '--porcelain', '-uall'), /src\/render\.js/, 'the web edits are still in its working tree');
    assert.deepEqual(r.gh.filter((c) => c.args[1] === 'create').map((c) => c.args[c.args.indexOf('--repo') + 1]), [API], 'one pull request');
    assert.deepEqual(stepsOf(d.seen), ['commit-push', 'pr']);
    assert.ok(alternates(ledger) && ledger.length === 8, `the row was at Needs you for each question: ${ledger.join(',')}`);
  } finally {
    w.done();
  }
});

test('Q3: approve-subset at the pull request: both branches are pushed, only the named repo gets a pull request', async () => {
  const w = makeWorld();
  try {
    const { r, gates } = chatRig(w);
    const d = chatDriver(gates, (g) => (g.step === 'pr' ? { action: 'approve-subset', repos: [WEB] } : { action: 'approve' }));
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    d.stop();
    assert.equal(out.kind, 'delivered', pipelineResultText(out));
    if (out.kind !== 'delivered') return;
    assert.deepEqual(originBranches(w.origins.api), [BRANCH, 'main']);
    assert.deepEqual(originBranches(w.origins.web), [BRANCH, 'main']);
    assert.deepEqual(out.noPr, [API]);
    assert.deepEqual(r.gh.filter((c) => c.args[1] === 'create').map((c) => c.args[c.args.indexOf('--repo') + 1]), [WEB]);
  } finally {
    w.done();
  }
});

test('Q3: decline from the chat at the commit and push: nothing is committed or pushed, and the work stays in the worktree', async () => {
  const w = makeWorld();
  try {
    const { r, gates } = chatRig(w);
    const d = chatDriver(gates, (g) => (g.step === 'commit-push' ? { action: 'decline' } : { action: 'approve' }));
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    d.stop();
    assert.equal(out.kind, 'uncommitted');
    assert.equal(git(w.api, 'log', '-1', '--format=%s'), 'ABC-1 initial');
    assert.deepEqual(originBranches(w.origins.api), ['main']);
    assert.deepEqual(originBranches(w.origins.web), ['main']);
    assert.match(git(w.api, 'status', '--porcelain', '-uall'), /src\/widget\.js/);
  } finally {
    w.done();
  }
});

test('Q3: revise at the commit and push: the instructions go to the writer, the checks and the checker run again, then the SAME question is asked again under a new gate id', async () => {
  const w = makeWorld();
  try {
    const { r, gates, ledger } = chatRig(w, { revisions: true });
    const d = chatDriver(gates, (g, n) => (g.step === 'commit-push' && n === 1 ? { action: 'revise', instructions: 'also add the extra file' } : { action: 'approve' }));
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    d.stop();
    assert.equal(out.kind, 'delivered', pipelineResultText(out));
    assert.deepEqual(stepsOf(d.seen), ['commit-push', 'commit-push', 'pr']);
    assert.notEqual(d.seen[0]!.gateId, d.seen[1]!.gateId, 'a new gate id');
    assert.ok(r.engineCalls.some((x) => x.task === 'also add the extra file'), 'the instructions reached the writer');
    assert.ok(d.seen[1]!.repos.find((x) => x.repo === API)!.files.some((f) => f.startsWith('src/extra2.js')), 'the second question lists the revised file');
    assert.match(git(w.api, 'show', '--stat', '--format=', 'HEAD'), /src\/extra2\.js/);
    assert.equal(git(w.api, 'rev-list', '--count', 'main..HEAD'), '1', 'still ONE commit: nothing was committed before the revise');
    assert.equal(r.validate.length, 2, 'the checker ran again');
    assert.equal(r.ran.length, 4, 'the tests ran again in both repos');
    assert.match(git(w.origins.api, 'show', '--stat', '--format=', BRANCH), /src\/extra2\.js/, 'what was pushed is the revised work');
    // Validation (the criteria checklist, after Checks) is asked again for the revised change: six questions, each shown and cleared
    assert.ok(alternates(ledger) && ledger.length === 12, ledger.join(','));
  } finally {
    w.done();
  }
});

test('Q3: revise at the pull request: the work goes back to Development, the new commit is pushed, then the pull request is asked again', async () => {
  const w = makeWorld();
  try {
    const { r, gates } = chatRig(w, { revisions: true });
    const d = chatDriver(gates, (g, n) => (g.step === 'pr' && n === 1 ? { action: 'revise', instructions: 'tidy the title' } : { action: 'approve' }));
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    d.stop();
    assert.equal(out.kind, 'delivered', pipelineResultText(out));
    assert.deepEqual(stepsOf(d.seen), ['commit-push', 'pr', 'commit-push', 'pr']);
    assert.equal(r.gh.filter((c) => c.args[1] === 'create').length, 2, 'the pull requests were opened after the second pr question only (one per repo)');
    assert.equal(git(w.api, 'rev-list', '--count', 'main..HEAD'), '2', 'the revision is a second commit on the same branch');
  } finally {
    w.done();
  }
});

test('Q3: revise at the docs question: the work goes back to Development, then the SAME docs question again; the first one cost no model request', async () => {
  const w = makeWorld();
  try {
    const modelCalls: string[][] = [];
    const docs: DocsClosing = {
      layout: async () => ({ kind: 'jobs', dir: 'docs/generated' }),
      async generateEach(input) {
        if (!(await input.confirm({ modelRequests: input.files.length, inputChars: 10, files: input.files }))) return { kind: 'declined' };
        modelCalls.push(input.files);
        return { kind: 'done', modelCalls: input.files.length, docs: input.files.map((file) => ({ file, markdown: '## Technical\nT\n## Non-technical\nN\n' })) };
      },
    };
    const { r, gates } = chatRig(w, { docs, revisions: true, establish: true });
    const d = chatDriver(gates, (g, n) => (g.step === 'docs' && n === 1 ? { action: 'revise', instructions: 'fix the naming' } : { action: 'approve' }));
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    d.stop();
    assert.equal(out.kind, 'delivered', pipelineResultText(out));
    assert.deepEqual(stepsOf(d.seen), ['docs', 'docs', 'commit-push', 'pr']);
    assert.equal(modelCalls.length, 2, 'the model ran for the second docs question only (once per repo that had files)');
  } finally {
    w.done();
  }
});

test('Q3: a revise that changes nothing (the writer has no further change) asks the same question again instead of losing the work', async () => {
  const w = makeWorld();
  try {
    const { r, gates } = chatRig(w); // revisions off: the writer answers "no further change"
    const d = chatDriver(gates, (g, n) => (g.step === 'pr' && n === 1 ? { action: 'revise', instructions: 'something impossible' } : { action: 'approve' }));
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    d.stop();
    assert.equal(out.kind, 'delivered', pipelineResultText(out));
    assert.deepEqual(stepsOf(d.seen), ['commit-push', 'pr', 'pr']);
  } finally {
    w.done();
  }
});

test('The Validation question names the E2E setup of the repositories the change touches, not every configured one', async () => {
  const w = makeWorld();
  try {
    const r = rig(w);
    const deps = (r.session as unknown as { deps: PipelineSessionDeps }).deps;
    const engine = {
      run: async (input: DevAgentInput): Promise<DevAgentResult> => {
        const out = await deps.engine.run(input);
        return out.kind === 'applied' ? { ...out, files: out.files.filter((f) => f.repo !== WEB) } : out;
      },
    };
    await new PipelineSession({ ...deps, engine }).run({ ticketKey: 'ABC-123' });
    const v = r.ui.details.find((d) => /Nothing is committed yet/.test(d))!;
    assert.match(v, new RegExp(`no E2E setup in ${API.replace(/[/.]/g, '\\$&')}`));
    assert.doesNotMatch(v, new RegExp(WEB.replace(/[/.]/g, '\\$&') + '[^\\n]*E2E|E2E setup in ' + WEB.replace(/[/.]/g, '\\$&')));
  } finally {
    w.done();
  }
});

test('A run started from a chat in a worktree finds a checkout with no folder open in the window: its folder, then the repositories\' local paths', () => {
  const r = (p: string): string => resolve(p); // the platform's own spelling of an absolute path (Windows: drive letter and backslashes)
  const there = new Set(['/w/mobile-app.worktrees/dev-abc-2094', '/w/mobile-app', '/w/open'].map(r));
  const exists = (p: string): boolean => there.has(r(p));
  assert.deepEqual(whereToLook([], '/w/mobile-app.worktrees/dev-abc-2094', ['/w/mobile-app', undefined, '/w/gone', 'relative/path'], exists), [r('/w/mobile-app.worktrees/dev-abc-2094'), r('/w/mobile-app')], 'the folder of the chat first, then the routed paths that exist (never a relative one)');
  assert.deepEqual(whereToLook(['/w/open'], undefined, ['/w/open/'], exists), [r('/w/open')], 'the folders of the window first, each once');
  assert.deepEqual(whereToLook([], undefined, [], exists), []);
  assert.match(NO_CHECKOUT, /Open the repository folder in this window, give its path in jobs\.routing\.repos, or start the run again from a chat that works in a checkout of it/);
});
