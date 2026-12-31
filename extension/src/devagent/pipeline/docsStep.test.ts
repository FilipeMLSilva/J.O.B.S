// R9: docs regenerated for the touched files, as the pipeline's closing step. REAL git in temp repositories with a bare origin; the
// writer, the checker, `gh` and the docs generator are scripted. What is proved: the order (no docs before the work is approved and
// verified, docs before the push and the pull request), that a decline costs no model request, that nothing documentable skips
// the step at no cost; a decline or a failure stops the run before the push (no pull request), and a repository with no structure gets
// no document and a documentation ticket suggestion.

import { inDocsScope } from './docsConfig.js';
import '../../testEnv.js'; // J19: no tracker token from the shell
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApprovalPort } from '../../autonomy/approvals.js';
import type { EachResult } from '../../research/engine.js';
import type { CommandResult } from '../../wizard/types.js';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import type { DevAgentInput, DevAgentResult, DevAgentUi } from '../engine.js';
import { docPathFor, docsApprovalTitle, docsForRepo, docsForRepos, hashOf, type DocsClosing, type DocsManyAnswer, type DocsStepInput } from './docsStep.js';
import { PipelineGit } from './gitOps.js';
import { DEFAULT_PR_TITLE } from './publish.js';
import { PipelineSession, pipelineResultText } from './session.js';
import { cloneWorld } from '../../testFixtures/gitTemplate.js';

const BRANCH = 'feature/ABC-123-add-a-health-check';

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

interface World {
  dir: string;
  origin: string;
  storage: string;
  done: () => void;
}

function makeWorld(): World {
  const p = cloneWorld('jobs-docs-', 'docs', (root) => {
    const dir = join(root, 'widget-app');
    const origin = join(root, 'origin.git');
    const storage = join(root, 'storage');
    mkdirSync(dir);
    mkdirSync(storage);
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'dev@example.invalid');
    git(dir, 'config', 'user.name', 'Dev');
    git(dir, 'config', 'commit.gpgsign', 'false');
    git(dir, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, 'README.md'), 'widget-app\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'ABC-1 initial');
    git(dir, 'remote', 'add', 'origin', origin.replace(/\\/g, '/'));
    git(dir, 'push', '-q', 'origin', 'main');
    git(dir, 'remote', 'set-head', 'origin', 'main');
    git(dir, 'switch', '-q', '-c', BRANCH);
    return { root, dir, origin, storage };
  });
  return { ...p, done: () => rmSync(p.root, { recursive: true, force: true }) };
}

/** Answers by matching the prompt title; an unmatched one is declined. Every prompt goes into `events`. */
class ScriptedUi implements DevAgentUi {
  asked: { title: string; detail: string; label: string; meta?: unknown }[] = [];
  constructor(
    private readonly answers: [RegExp, boolean][],
    private readonly events: string[],
  ) {}
  async confirm(title: string, detail: string, label: string, meta?: unknown): Promise<boolean> {
    this.asked.push({ title, detail, label, meta });
    const yes = this.answers.find(([re]) => re.test(title))?.[1] ?? false;
    this.events.push(`ask:${/approve the plan/.test(title) ? 'plan' : /validate the acceptance criteria/.test(title) ? 'validate' : /docs/.test(title) ? 'docs' : /commit/.test(title) ? 'commit' : /pull request/.test(title) ? 'pr' : title}=${yes ? 'yes' : 'no'}`);
    return yes;
  }
  info(): void {}
  warn(): void {}
  error(): void {}
}

const DOCS_YES: [RegExp, boolean][] = [[/update docs/, true], [/commit and push/, true], [/pull request/, true]];

interface Opts {
  answers?: [RegExp, boolean][];
  /** What the docs generator does once asked. */
  docs?: 'ok' | 'none' | 'fail' | 'secret';
  /** No docs step wired at all. */
  noDocsStep?: boolean;
  verdictMet?: boolean;
  /** Verdicts per checker call (the last repeats): lets a fix retry happen. */
  verdictSeq?: boolean[];
  prePush?: boolean;
  allowAll?: boolean;
  hookRejectsDocs?: boolean;
  /** Commit, before the run, a document that already carries the hash of what the writer will write (so nothing is stale). */
  upToDate?: boolean;
  /** Three more touched sources with no document at all (so four are stale in all). */
  manyStale?: boolean;
  /** A document on the branch that carries the hash of an OLDER version of the source. */
  staleDoc?: boolean;
  /** A second touched file whose document is current: only the first is re-documented. */
  alsoCurrent?: boolean;
  /** The generator's files never reach the disk (so it changed nothing). */
  writeNothing?: boolean;
  commitMessage?: string;
  /** The repository has no documentation structure (the default here: J.O.B.S's own). */
  noStructure?: boolean;
  /** The documentation ticket's run (every source of the repository): the one docs run that still asks. */
  establish?: boolean;
}

function rig(w: World, opts: Opts = {}) {
  const events: string[] = [];
  // The plan and the code change are approved after the scripted answers (so a test can override them).
  const ui = new ScriptedUi([...(opts.answers ?? DOCS_YES), [/approve the plan/, true], [/validate the acceptance criteria/, true]], events);
  const traces: string[] = [];
  const gh: string[][] = [];
  const sidecarCalls: { method: string; params: Record<string, unknown> }[] = [];
  const generator = { calls: [] as { files: string[]; root: string }[], modelRequests: 0 };
  const suggested: { repos: string[]; key: string }[] = [];
  const docs: DocsClosing = {
    async generateEach(input): Promise<EachResult> {
      events.push('docs:quote');
      generator.calls.push({ files: input.files, root: input.workspaceRoot });
      if (opts.docs === 'none') return { kind: 'no_sources' };
      if (opts.docs === 'fail') return { kind: 'error', message: 'The model is not available right now.' };
      const yes = await input.confirm({ files: input.files, modelRequests: input.files.length, inputChars: 4000 });
      if (!yes) return { kind: 'declined' };
      generator.modelRequests += input.files.length;
      events.push('docs:model');
      const body = opts.docs === 'secret' ? '## Technical\nkey SECRET-VALUE\n## Non-technical\nN\n' : '## Technical\nThe health check.\n\n## Non-technical\nThe app says it is up.\n';
      return { kind: 'done', modelCalls: input.files.length, docs: input.files.map((file) => ({ file, markdown: body })) };
    },
    reindex: async () => {
      events.push('docs:reindex');
    },
    ...(opts.writeNothing ? { writeFile: async () => undefined } : {}),
    layout: async () => (opts.noStructure ? undefined : { kind: 'jobs', dir: 'docs/generated' }),
  };
  const engine = {
    async run(_input: DevAgentInput): Promise<DevAgentResult> {
      // The Tests step asks the writer for tests; this stand-in has none to add.
      if (_input.task?.startsWith('The code change is written and approved')) return { kind: 'nothing', message: 'already covered' };
      events.push('engine');
      mkdirSync(join(w.dir, 'src'), { recursive: true });
      writeFileSync(join(w.dir, 'src', 'health.ts'), `export const ok = ${events.filter((e) => e === 'engine').length};\n`);
      return { kind: 'applied', summary: 'Add a health check constant.', files: [{ path: 'src/health.ts', added: 1, removed: 0 }], uncommitted: ['src/health.ts'] };
    },
  };
  const commitDoc = (source: string, content: string, writeSource = true): void => {
    mkdirSync(join(w.dir, 'src'), { recursive: true });
    if (writeSource) writeFileSync(join(w.dir, ...source.split('/')), content);
    const doc = join(w.dir, ...docPathFor(source).split('/'));
    mkdirSync(join(doc, '..'), { recursive: true });
    writeFileSync(doc, `<!-- jobs-docs source=${source} hash=${hashOf(content)} -->\n\n## Technical\nold\n`);
    git(w.dir, 'add', '-A');
    git(w.dir, 'commit', '-q', '-m', `ABC-123 docs for ${source}`);
  };
  // The document is already on the branch; the writer then writes the source it describes, so the hash matches.
  if (opts.upToDate) commitDoc('src/health.ts', 'export const ok = 1;\n', false);
  if (opts.staleDoc) commitDoc('src/health.ts', 'export const ok = 0;\n', false);
  if (opts.manyStale) {
    mkdirSync(join(w.dir, 'src'), { recursive: true });
    for (const n of ['a', 'b', 'c']) writeFileSync(join(w.dir, 'src', `${n}.ts`), `export const ${n} = 1;
`);
    git(w.dir, 'add', '-A');
    git(w.dir, 'commit', '-q', '-m', 'ABC-123 more sources');
  }
  if (opts.alsoCurrent) commitDoc('src/other.ts', 'export const other = 1;\n');
  if (opts.prePush) {
    // The branch was pushed by an earlier run: a second push must carry the docs commit.
    mkdirSync(join(w.dir, 'src'), { recursive: true });
    writeFileSync(join(w.dir, 'src', 'earlier.ts'), 'export const earlier = 1;\n');
    git(w.dir, 'add', '-A');
    git(w.dir, 'commit', '-q', '-m', 'ABC-123 earlier work');
    git(w.dir, 'push', '-q', '-u', 'origin', BRANCH);
  }
  if (opts.hookRejectsDocs) {
    mkdirSync(join(w.dir, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(w.dir, '.git', 'hooks', 'commit-msg'), `#!/bin/sh\ngrep -q "docs" "$1" && { echo "no docs commits here" >&2; exit 1; }\nexit 0\n`, { mode: 0o755 });
  }
  const base = new NodeCommandRunner();
  const approvals = opts.allowAll
    ? createApprovalPort({ ask: (t, d, l) => ui.confirm(t, d, l), autonomous: () => false, allowPushAndPr: () => true, trace: (l) => traces.push(l) })
    : undefined;
  const session = new PipelineSession({
    engine,
    git: new PipelineGit(base, w.dir),
    tickets: { getTicket: async (id) => ({ id, title: 'Add a health check', description: 'Acceptance criteria:\nACC-1: There is a health constant.', repo: 'acme/widget-app', labels: [] }) },
    sidecar: {
      async request<T>(method: string, params: unknown): Promise<T> {
        sidecarCalls.push({ method, params: params as Record<string, unknown> });
        events.push(method);
        if (method === 'adhoc/branchName') return { branch: BRANCH } as T;
        if (method === 'review/scanSecrets') {
          const found = String((params as { diff?: string }).diff).includes('SECRET-VALUE');
          return (found ? { found: true, count: 1, labels: ['token'] } : { found: false, count: 0, labels: [] }) as T;
        }
        if (method === 'devagent/validate') {
          const n = sidecarCalls.filter((c) => c.method === 'devagent/validate').length - 1;
          const met = opts.verdictSeq ? (opts.verdictSeq[Math.min(n, opts.verdictSeq.length - 1)] ?? true) : opts.verdictMet !== false;
          return { status: 'validated', verdicts: [{ acc: 'ACC-1', met, reason: 'ok' }] } as T;
        }
        if (method === 'devagent/stepFailed') return { incidentReport: '<storage>/incident-reports/devagent-docs.md' } as T;
        if (method === 'devagent/secretBlocked') return { incidentReport: '<storage>/incident-reports/devagent-secret.md' } as T;
        if (method === 'devagent/checksFailed') return { incidentReport: '<storage>/incident-reports/devagent-checks.md' } as T;
        throw new Error(`unscripted ${method}`);
      },
    },
    storagePath: w.storage,
    ui: approvals ? approvals.ui(ui) : ui,
    settings: () => ({ commitMessage: opts.commitMessage ?? '{TICKET} {headline}', branchPattern: 'feature/{TICKET}-{slug}' }),
    trace: (line) => traces.push(line),
    root: w.dir,
    ...(opts.noDocsStep ? {} : { docs }),
    ...(opts.establish ? { docsEstablish: async () => true } : {}),
    suggestDocsTicket: (repos, key) => suggested.push({ repos: repos.map((r) => r.repo), key }),
    checks: {
      runner: { run: async () => ({ code: 0, output: 'ok', timedOut: false, ms: 1 }) },
      root: w.dir,
      commands: async () => ({ test: 'npm test', source: 'the repo profile' }),
      checkout: () => ({ cwd: w.dir, addDirs: [] }),
    },
    publish: {
      cwd: w.dir,
      repo: async () => 'ghe.example.test/acme/widget-app',
      settings: () => ({ prTitle: DEFAULT_PR_TITLE, allowWithoutAsking: opts.allowAll === true }),
      ...(approvals ? { approvals } : {}),
      now: () => new Date('2026-10-19T09:00:00.000Z'),
      gh: {
        async run(command: string, args: string[]): Promise<CommandResult> {
          assert.equal(command, 'gh');
          gh.push(args);
          if (args[1] === 'list') return { code: 0, stdout: '[]', stderr: '' };
          if (args[1] === 'create') {
            events.push('gh:pr-create');
            return { code: 0, stdout: 'https://ghe.example.test/acme/widget-app/pull/7\n', stderr: '' };
          }
          return { code: 1, stdout: '', stderr: 'unscripted' };
        },
      },
    },
  });
  // Every push, as it happens.
  return { session, ui, events, traces, gh, sidecarCalls, generator, suggested, prBody: () => (gh.find((a) => a[1] === 'create') ?? [])[(gh.find((a) => a[1] === 'create') ?? []).indexOf('--body') + 1] ?? '' };
}

const originLog = (w: World): string[] => git(w.origin, 'log', '--format=%s', BRANCH).split(/\r?\n/).filter(Boolean);

test('R9 order (Stage M): the plan and the code change are approved, the checks pass, THEN the docs of the touched files are written with no question (2.5.5: they are part of the change) (not committed), then ONE commit-and-push, the re-index, the pull request', async () => {
  const w = makeWorld();
  try {
    const t = rig(w);
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered');
    const order = t.events.filter((e) => ['ask:plan=yes', 'engine', 'devagent/validate', 'ask:validate=yes', 'docs:quote', 'ask:docs=yes', 'docs:model', 'ask:commit=yes', 'docs:reindex', 'ask:pr=yes', 'gh:pr-create'].includes(e));
    assert.deepEqual(order, ['ask:plan=yes', 'engine', 'devagent/validate', 'ask:validate=yes', 'docs:quote', 'docs:model', 'ask:commit=yes', 'docs:reindex', 'ask:pr=yes', 'gh:pr-create']);
    // Nothing is committed before Commit & Push: the docs go out in the ONE commit, and the push carried it.
    assert.deepEqual(originLog(w).slice(0, 2), ['ABC-123 Add a health check', 'ABC-1 initial']);
    assert.match(git(w.origin, 'show', '--stat', '--format=', BRANCH), /docs\/generated\/src\/health\.ts\.md/);
    // One document per source file, mirrored under docs/generated, whose first line records the hash of the source it describes.
    const doc = readFileSync(join(w.dir, 'docs', 'generated', 'src', 'health.ts.md'), 'utf8');
    assert.match(doc, /^<!-- jobs-docs source=src\/health\.ts hash=[0-9a-f]{64} -->/);
    assert.ok(doc.includes(`hash=${hashOf('export const ok = 1;\n')} -->`), 'the hash is the one of the source as written');
    assert.match(doc, /The health check\./);
    assert.deepEqual(t.generator.calls, [{ files: ['src/health.ts'], root: w.dir }], 'the quote carries the files the branch touched, and the checkout');
    assert.match(pipelineResultText(r), /Docs for the touched files were updated \(docs\/generated\/src\/health\.ts\.md\) and are committed with the rest/);
    // No docs question for the touched files; the Activity says what was spent
    assert.equal(t.ui.asked.filter((a) => /update docs/.test(a.title)).length, 0);
    assert.ok(t.traces.some((l) => /docs: the documentation of the 1 touched file\(s\) is updated as part of the change \(~1 model request\), no question/.test(l)), t.traces.join('\n'));
  } finally {
    w.done();
  }
});

test('R9: work the person rejects (a declined validation) or that is not verified never reaches the docs step, and neither does a fix retry', async () => {
  for (const mode of ['declined-validation', 'unmet'] as const) {
    const w = makeWorld();
    try {
      const t = rig(w, mode === 'declined-validation' ? { answers: [[/validate the acceptance criteria/, false], [/update docs/, true]] } : { verdictMet: false });
      const r = await t.session.run({ ticketKey: 'ABC-123' });
      assert.notEqual(r.kind, 'delivered', mode);
      assert.deepEqual(t.generator.calls, [], `${mode}: docs are never quoted`);
      assert.ok(!t.events.includes('docs:quote'), mode);
      assert.equal(t.generator.modelRequests, 0);
    } finally {
      w.done();
    }
  }
});

test('R9: a fix retry never regenerates docs: two writer passes and two checker passes happen first, the docs are quoted once', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { verdictSeq: [false, true] });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', JSON.stringify(r) + t.events.join(','));
    assert.equal(t.events.filter((e) => e === 'engine').length, 2);
    assert.equal(t.events.filter((e) => e === 'docs:quote').length, 1);
    assert.ok(t.events.lastIndexOf('devagent/validate') < t.events.indexOf('docs:quote'));
  } finally {
    w.done();
  }
});

test('Declining the docs where the repository has a documentation structure stops the run before the push: no model request, nothing pushed, no pull request (2.5.5: the documentation ticket\'s run, the one that asks)', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { establish: true, answers: [[/FULL documentation/, false], [/commit and push/, true], [/pull request/, true]] });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'uncommitted');
    assert.equal(t.generator.modelRequests, 0, 'a decline is no model request');
    assert.ok(t.traces.some((l) => /docs: declined \(no model request\)/.test(l)));
    assert.ok(!t.ui.asked.some((a) => /commit and push/.test(a.title)), 'the push is not even asked');
    assert.ok(!t.events.includes('gh:pr-create'), 'no pull request');
    assert.match(pipelineResultText(r), /is part of the change and was declined\. Nothing was pushed and no pull request was opened: a pull request opens only with its documentation up to date\. The work stays in the run's worktree; Resume asks the docs question again\./);
  } finally {
    w.done();
  }
});

test('A repository with no documentation structure gets no document piecemeal: no docs question, the pull request opens, a documentation ticket is suggested', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { noStructure: true });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered');
    assert.equal(t.ui.asked.filter((a) => /docs/.test(a.title)).length, 0);
    assert.equal(t.generator.calls.length, 0, 'not even a quote');
    assert.ok(!existsSync(join(w.dir, 'docs')));
    assert.deepEqual(t.suggested, [{ repos: ['this repo'], key: 'ABC-123' }]);
    assert.match(pipelineResultText(r), /No documentation structure in this repo, so no document was written; a documentation ticket was suggested\./);
  } finally {
    w.done();
  }
});

test('R9: nothing documentable among the touched files skips the step at no cost: no question, no model request, a trace line', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { docs: 'none' });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered');
    assert.equal(t.ui.asked.filter((a) => /docs/.test(a.title)).length, 0, 'the person is not asked about a free skip');
    assert.equal(t.generator.modelRequests, 0);
    assert.ok(t.traces.some((l) => /docs skipped: nothing touched is documentable \(no model request\)/.test(l)));
    assert.ok(!t.events.includes('docs:reindex'));
  } finally {
    w.done();
  }
});

test('docs that could not be written do not stop the change: it goes on marked not verified, with a trace line and a breakage report', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { docs: 'fail' });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    assert.match(r.kind === 'delivered' ? (r.unverified ?? '') : '', /documentation not updated/);
    assert.ok(t.traces.some((l) => /docs failed: the docs were not generated/.test(l)));
    assert.ok(t.sidecarCalls.some((c) => c.method === 'devagent/stepFailed' && c.params.step === 'docs'), 'a breakage report was asked for');
    assert.match(pipelineResultText(r), /The docs for the touched files could not be updated: .*The model is not available right now\./);
  } finally {
    w.done();
  }
});

test('R9: the secret scan covers the docs commit: generated docs with a probable secret are removed and reported; 2.2.2: the run stops before the push', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { docs: 'secret' });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'uncommitted');
    assert.ok(!existsSync(join(w.dir, 'docs', 'generated', 'src', 'health.ts.md')), 'the file this step wrote is removed');
    assert.ok(t.sidecarCalls.some((c) => c.method === 'devagent/secretBlocked'));
    assert.ok(!t.events.includes('gh:pr-create'));
    assert.match(pipelineResultText(r), /probable secret\(s\) \(token\) are in the generated docs/);
  } finally {
    w.done();
  }
});

test('R9: a branch that was already pushed gets a second push that carries the docs (in the new commit) before the pull request', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { prePush: true });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered');
    assert.deepEqual(originLog(w).slice(0, 2), ['ABC-123 Add a health check', 'ABC-123 earlier work']);
    assert.match(git(w.origin, 'show', '--stat', '--format=', BRANCH), /docs\/generated\//, 'the second push carries the docs');
    assert.ok(t.events.indexOf('docs:model') < t.events.indexOf('gh:pr-create'));
  } finally {
    w.done();
  }
});

test('R9: with no docs step wired the pipeline is exactly as before (no quote, no extra commit)', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { noDocsStep: true });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered');
    assert.ok(!t.events.includes('docs:quote'));
    assert.deepEqual(originLog(w).slice(0, 1), ['ABC-123 Add a health check']);
    assert.ok(!/Docs/.test(pipelineResultText(r)));
  } finally {
    w.done();
  }
});

test('R9: accountable auto-allow applies to the docs approval only when the person enabled it; otherwise it asks (2.5.5: the documentation ticket\'s run)', async () => {
  const w1 = makeWorld();
  try {
    // This host runs no Self-Review, so the change is not verified and its pull request is asked whatever auto-allow says
    const t = rig(w1, { establish: true, allowAll: true, answers: [[/commit and push/, true], [/open a pull request/, true]] });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered');
    assert.equal(t.ui.asked.filter((a) => /docs/.test(a.title)).length, 0, 'auto-allowed: not asked');
    assert.ok(t.traces.some((l) => /docs commit auto-allowed by setting/.test(l)));
    assert.equal(t.generator.modelRequests, 1);
  } finally {
    w1.done();
  }
  const w2 = makeWorld();
  try {
    const t = rig(w2, { establish: true, allowAll: false, answers: [[/commit and push/, true], [/FULL documentation/, false]] });
    await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(t.ui.asked.filter((a) => /run the FULL documentation/.test(a.title)).length, 1, 'enabled setting off: it asks (2.5.5: in the full documentation\'s own words)');
    assert.equal(t.generator.modelRequests, 0);
  } finally {
    w2.done();
  }
});

test('R9 (hash check): a touched file whose document already carries its current hash is not re-documented: no quote, no question, no cost, no commit', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { upToDate: true });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered');
    assert.deepEqual(t.generator.calls, [], 'the generator is not even quoted');
    assert.equal(t.ui.asked.filter((a) => /docs/.test(a.title)).length, 0);
    assert.ok(t.traces.some((l) => /docs skipped: the documents of the touched files are up to date \(no model request\)/.test(l)));
    assert.match(readFileSync(join(w.dir, 'docs', 'generated', 'src', 'health.ts.md'), 'utf8'), /## Technical\nold/, 'the document was not rewritten');
  } finally {
    w.done();
  }
});

test('R9 (hash check): only the stale files are sent to the generator; the current one keeps its document untouched', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { alsoCurrent: true });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered');
    assert.deepEqual(t.generator.calls.map((c) => c.files), [['src/health.ts']]);
    assert.match(readFileSync(join(w.dir, 'docs', 'generated', 'src', 'other.ts.md'), 'utf8'), /## Technical\nold/, 'the current document was not rewritten');
    assert.ok(existsSync(join(w.dir, 'docs', 'generated', 'src', 'health.ts.md')));
  } finally {
    w.done();
  }
});

test('R9: when the generator changes nothing there is no commit (and the pull request opens)', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { writeNothing: true });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered');
    assert.ok(t.traces.some((l) => /docs skipped: the generator changed nothing, so there is nothing to commit/.test(l)));
    assert.deepEqual(originLog(w).slice(0, 1), ['ABC-123 Add a health check']);
  } finally {
    w.done();
  }
});

test('R9 (hash check): a document with the hash of an older source is re-documented, and its header now carries the current hash', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { staleDoc: true });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered');
    assert.deepEqual(t.generator.calls.map((c) => c.files), [['src/health.ts']]);
    const doc = readFileSync(join(w.dir, 'docs', 'generated', 'src', 'health.ts.md'), 'utf8');
    assert.ok(doc.includes(`hash=${hashOf('export const ok = 1;\n')} -->`));
    assert.ok(!doc.includes('old'));
  } finally {
    w.done();
  }
});

test('F5 (docs.maxFiles): a run documents at most the cap, one model request per file; the others wait for the next run', async () => {
  const { setTunableSource } = await import('../../resilience/tunables.js');
  const w = makeWorld();
  try {
    setTunableSource((k) => (k === 'docs.maxFiles' ? 2 : undefined));
    const t = rig(w, { manyStale: true });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered');
    assert.equal(t.generator.calls[0]!.files.length, 2);
    assert.equal(t.generator.modelRequests, 2);
    assert.ok(t.traces.some((l) => /4 files are out of date, 2 are documented now \(docs\.maxFiles\)/.test(l)));
  } finally {
    setTunableSource(undefined);
    w.done();
  }
});

// ---- Stage Q (Q1): ONE docs question for several repos

function fakeInput(label: string, touched: string[], generate: (files: string[]) => void): DocsStepInput {
  const docs: DocsClosing = {
    layout: async () => ({ kind: 'jobs', dir: 'docs/generated' }),
    readText: async () => 'source text',
    writeFile: async () => undefined,
    async generateEach(input) {
      if (!(await input.confirm({ files: input.files, modelRequests: input.files.length, inputChars: 5 }))) return { kind: 'declined' };
      generate(input.files);
      return { kind: 'no_sources' };
    },
  };
  return {
    key: 'ABC-1',
    git: { filesChanged: async () => touched } as never,
    root: '/r',
    label,
    docs,
    ui: { confirm: async () => assert.fail('the shared question is the only one'), info() {}, warn() {}, error() {} },
    sidecar: { request: async () => ({}) as never },
    storagePath: '/s',
    commitMessage: 'm',
    trace: () => undefined,
  };
}

test('Q1: docsForRepos asks ONCE for the repos that quoted, even when another repo has nothing to document', async () => {
  const generated: string[] = [];
  const asked: string[][] = [];
  const { results } = await docsForRepos([fakeInput('api', ['src/a.ts'], (f) => generated.push(`api:${f}`)), fakeInput('web', [], () => assert.fail('nothing to document')), fakeInput('docs', ['src/b.ts'], (f) => generated.push(`docs:${f}`))], async (costs): Promise<DocsManyAnswer> => {
    asked.push(costs.map((c) => c.repo));
    return { action: 'approve' };
  });
  assert.deepEqual(asked, [['api', 'docs']], 'one question, listing only the repos that quoted');
  assert.deepEqual(generated.sort(), ['api:src/a.ts', 'docs:src/b.ts']);
  assert.equal(results.length, 3);
});

test('Q1: docsForRepos: a subset answer generates only for the named repos, a decline for none, a revise for none and says so', async () => {
  const run = async (answer: DocsManyAnswer): Promise<{ generated: string[]; revise?: string }> => {
    const generated: string[] = [];
    const out = await docsForRepos([fakeInput('api', ['src/a.ts'], () => generated.push('api')), fakeInput('web', ['src/b.ts'], () => generated.push('web'))], async () => answer);
    return { generated: generated.sort(), ...(out.revise ? { revise: out.revise } : {}) };
  };
  assert.deepEqual(await run({ action: 'approve-subset', repos: ['web'] }), { generated: ['web'] });
  assert.deepEqual(await run({ action: 'decline' }), { generated: [] });
  assert.deepEqual(await run({ action: 'revise', instructions: 'rename it' }), { generated: [], revise: 'rename it' });
});


test('An adopted docs/ folder: the existing document is updated in its own structure (docs-update), a new source gets a new document beside it, one question for both', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jobs-adopt-'));
  try {
    const put = (p: string, s: string): void => {
      mkdirSync(join(root, ...p.split('/').slice(0, -1)), { recursive: true });
      writeFileSync(join(root, ...p.split('/')), s);
    };
    put('src/cart/price.ts', 'export const price = 2;\n');
    put('src/cart/basket.ts', 'export const basket = [];\n');
    put('docs/cart/price.md', '# Price\n\nThe price is 1.\n\n## Rules\nNo discounts.\n');
    const updates: { file: string; doc: string }[] = [];
    const asked: string[][] = [];
    const docs: DocsClosing = {
      layout: async () => ({ kind: 'mirror', dir: 'docs', strip: 'src/', keepExt: false, matched: 3 }),
      async generateEach(input) {
        if (!(await input.confirm({ files: input.files, modelRequests: input.files.length, inputChars: 10 }))) return { kind: 'declined' };
        return { kind: 'done', modelCalls: input.files.length, docs: input.files.map((file) => ({ file, markdown: '## Technical\nT\n## Non-technical\nN\n' })) };
      },
      update: async ({ file, doc }) => (updates.push({ file, doc }), { ok: true, markdown: '```markdown\n# Price\n\nThe price is 2.\n\n## Rules\nNo discounts.\n```' }),
    };
    const git = { filesChanged: async () => ['src/cart/price.ts', 'src/cart/basket.ts', 'src/cart/price.test.ts'], blockedFiles: async () => [], pendingDiff: async () => '' } as unknown as DocsStepInput['git'];
    const input: DocsStepInput = { key: 'ABC-1', git, root, docs, ui: {} as DocsStepInput['ui'], sidecar: { request: async () => ({}) as never }, storagePath: root, commitMessage: 'm', commit: false, trace: () => undefined, confirm: async (cost) => (asked.push(cost.files), true) };
    const out = await docsForRepo(input);
    assert.deepEqual(out.kind === 'written' ? out.files.sort() : out, ['docs/cart/basket.md', 'docs/cart/price.md']);
    assert.deepEqual(asked, [['src/cart/price.ts', 'src/cart/basket.ts']], 'ONE question for the update and the new document');
    assert.deepEqual(updates.map((u) => u.file), ['src/cart/price.ts']);
    const price = readFileSync(join(root, 'docs', 'cart', 'price.md'), 'utf8');
    assert.equal(price, `<!-- jobs-docs source=src/cart/price.ts hash=${hashOf('export const price = 2;\n')} -->\n\n# Price\n\nThe price is 2.\n\n## Rules\nNo discounts.\n`, 'its own structure, the fence removed, the header on top');
    assert.match(readFileSync(join(root, 'docs', 'cart', 'basket.md'), 'utf8'), /^<!-- jobs-docs source=src\/cart\/basket\.ts hash=[0-9a-f]{64} -->\n\n## Technical/);
    // Upheld: the next run finds both current and asks nothing.
    asked.length = 0;
    assert.deepEqual(await docsForRepo(input), { kind: 'skipped', reason: 'the documents of the touched files are up to date' });
    assert.deepEqual(asked, []);
    // Declined: nothing is written, no model request.
    put('src/cart/price.ts', 'export const price = 3;\n');
    assert.deepEqual(await docsForRepo({ ...input, confirm: async () => false }), { kind: 'declined' });
    assert.equal(updates.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('No structure: nothing is quoted or written; the documentation ticket\'s run (establish) documents every source J.O.B.S\'s way', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jobs-establish-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(root, 'src', 'a.test.ts'), 'test');
    const quoted: string[][] = [];
    const docs: DocsClosing = {
      async generateEach(input) {
        quoted.push(input.files);
        return { kind: 'done', modelCalls: input.files.length, docs: input.files.map((file) => ({ file, markdown: '## Technical\nT\n## Non-technical\nN\n' })) };
      },
    };
    const git = { filesChanged: async () => [], blockedFiles: async () => [], pendingDiff: async () => '' } as unknown as DocsStepInput['git'];
    const input: DocsStepInput = { key: 'ABC-2', git, root, docs, ui: {} as DocsStepInput['ui'], sidecar: { request: async () => ({}) as never }, storagePath: root, commitMessage: 'm', commit: false, trace: () => undefined, confirm: async () => true };
    assert.deepEqual(await docsForRepo(input), { kind: 'no-structure' });
    assert.deepEqual(quoted, []);
    const out = await docsForRepo({ ...input, establish: true });
    assert.deepEqual(out.kind === 'written' ? out.files : out, ['docs/generated/src/a.ts.md']);
    assert.deepEqual(quoted, [['src/a.ts']], 'every documentable source of the repository, tests left out');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('The full documentation follows its settings: only the sources in scope, and no more per run than set', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jobs-fullscope-'));
  try {
    for (const f of ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/gen/x.ts', 'vendor/v.ts']) {
      mkdirSync(join(root, ...f.split('/').slice(0, -1)), { recursive: true });
      writeFileSync(join(root, ...f.split('/')), `export const v = '${f}';\n`);
    }
    const quoted: string[][] = [];
    const docs: DocsClosing = {
      async generateEach(input) {
        quoted.push(input.files);
        return { kind: 'done', modelCalls: input.files.length, docs: input.files.map((file) => ({ file, markdown: '## Technical\nT\n## Non-technical\nN\n' })) };
      },
    };
    const git = { filesChanged: async () => [], blockedFiles: async () => [], pendingDiff: async () => '' } as unknown as DocsStepInput['git'];
    const cfg = { include: ['src/**'], exclude: ['src/gen/**'], maxFilesPerRun: 2 };
    await docsForRepo({ key: 'ABC-2', git, root, docs, ui: {} as DocsStepInput['ui'], sidecar: { request: async () => ({}) as never }, storagePath: root, commitMessage: 'm', commit: false, trace: () => undefined, confirm: async () => true, establish: true, establishScope: { filter: (f) => inDocsScope(f, cfg), maxFiles: cfg.maxFilesPerRun } });
    assert.equal(quoted.length, 1);
    assert.equal(quoted[0]!.length, 2, 'two per run, as set');
    assert.ok(quoted[0]!.every((f) => /^src\/[abc]\.ts$/.test(f)), quoted[0]!.join(', '));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('A source the docs writer saw only in part is never silent: the header records partial-source, the Activity line names the file, and the next run still finds it current', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jobs-partial-'));
  try {
    const put = (p: string, s: string): void => {
      mkdirSync(join(root, ...p.split('/').slice(0, -1)), { recursive: true });
      writeFileSync(join(root, ...p.split('/')), s);
    };
    put('src/cart/price.ts', 'export const price = 2;\n');
    put('src/cart/basket.ts', 'export const basket = [];\n');
    put('src/cart/small.ts', 'export const small = 1;\n');
    put('docs/cart/price.md', '# Price\n\nThe price is 1.\n');
    const docs: DocsClosing = {
      layout: async () => ({ kind: 'mirror', dir: 'docs', strip: 'src/', keepExt: false, matched: 3 }),
      async generateEach(input) {
        if (!(await input.confirm({ files: input.files, modelRequests: input.files.length, inputChars: 10 }))) return { kind: 'declined' };
        return { kind: 'done', modelCalls: input.files.length, docs: input.files.map((file) => ({ file, markdown: '## Technical\nT\n## Non-technical\nN\n', ...(file === 'src/cart/basket.ts' ? { cut: { shownChars: 45_000, totalChars: 150_000 } } : {}) })) };
      },
      update: async () => ({ ok: true, markdown: '# Price\n\nThe price is 2.\n', cut: { shownChars: 100_000, totalChars: 130_000 } }),
    };
    const traces: string[] = [];
    const git = { filesChanged: async () => ['src/cart/price.ts', 'src/cart/basket.ts', 'src/cart/small.ts'], blockedFiles: async () => [], pendingDiff: async () => '' } as unknown as DocsStepInput['git'];
    const input: DocsStepInput = { key: 'ABC-1', git, root, docs, ui: {} as DocsStepInput['ui'], sidecar: { request: async () => ({}) as never }, storagePath: root, commitMessage: 'm', commit: false, trace: (l) => traces.push(l), confirm: async () => true };
    const out = await docsForRepo(input);
    assert.equal(out.kind, 'written');
    assert.deepEqual(out.kind === 'written' ? out.partial?.sort() : out, ['src/cart/basket.ts (45,000 of 150,000 characters)', 'src/cart/price.ts (100,000 of 130,000 characters)']);
    const read = (p: string): string => readFileSync(join(root, ...p.split('/')), 'utf8');
    assert.match(read('docs/cart/basket.md'), /^<!-- jobs-docs source=src\/cart\/basket\.ts hash=[0-9a-f]{64} partial-source=45000\/150000 -->\n/);
    assert.match(read('docs/cart/price.md'), /^<!-- jobs-docs source=src\/cart\/price\.ts hash=[0-9a-f]{64} partial-source=100000\/130000 -->\n\n# Price\n\nThe price is 2\.\n$/);
    assert.match(read('docs/cart/small.md'), /^<!-- jobs-docs source=src\/cart\/small\.ts hash=[0-9a-f]{64} -->\n/, 'a whole source carries no partial mark');
    const line = traces.find((l) => l.includes('docs written'));
    assert.ok(line?.includes('partial source: the model was shown only part of') && line.includes('src/cart/basket.ts (45,000 of 150,000 characters)') && line.includes('src/cart/price.ts'), line);
    // The header with its partial mark still reads as current: nothing is re-documented.
    assert.deepEqual(await docsForRepo(input), { kind: 'skipped', reason: 'the documents of the touched files are up to date' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('J5-8: undoing the docs after a secret finding puts an updated document back and removes only the new one', async () => {
  const src = join('/r', 'src', 'price.ts');
  const old = join('/r', 'docs', 'price.md');
  const fresh = join('/r', 'docs', 'basket.md');
  const disk = new Map([[src, 'export const price = 2;'], [join('/r', 'src', 'basket.ts'), 'export const basket = 1;'], [old, '# Price\r\n\r\nThe price is 1.\r\n']]);
  const docs: DocsClosing = {
    layout: async () => ({ kind: 'mirror', dir: 'docs', strip: 'src/', keepExt: false, matched: 3 }),
    readText: async (p) => disk.get(p),
    writeFile: async (p, t) => void disk.set(p, t),
    removeFile: async (p) => void disk.delete(p),
    generateEach: async (i) => ((await i.confirm({ files: i.files, modelRequests: 1, inputChars: 1 })) ? { kind: 'done', modelCalls: 1, docs: i.files.map((file) => ({ file, markdown: 'new' })) } : { kind: 'declined' }),
    update: async () => ({ ok: true, markdown: '# Price 2' }),
  };
  const git = { filesChanged: async () => ['src/price.ts', 'src/basket.ts'], blockedFiles: async () => [], pendingDiff: async () => 'diff' } as unknown as DocsStepInput['git'];
  const out = await docsForRepo({ key: 'ABC-1', git, root: '/r', docs, ui: {} as DocsStepInput['ui'], sidecar: { request: async (m: string) => (m === 'review/scanSecrets' ? { found: true, count: 1, labels: ['token'] } : {}) as never }, storagePath: '/s', commitMessage: 'm', trace: () => undefined, confirm: async () => true });
  assert.equal(out.kind, 'failed');
  assert.equal(disk.get(old), '# Price\r\n\r\nThe price is 1.\r\n');
  assert.equal(disk.has(fresh), false);
});
