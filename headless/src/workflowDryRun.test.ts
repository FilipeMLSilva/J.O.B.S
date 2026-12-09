// E5 M2: a local dry run of every pipeline template. `act` is not installed here, so the workflow's
// `run:` steps are executed directly, in order, the way the runner does (`bash -e`, the step's env, the
// job-summary, output and path files, `always()` and failure semantics), against:
//   - the REAL packed artifact (headless/scripts/pack.mjs: launcher + bundled host + sidecar), fetched by the
//     real install step through a fake `gh release download`, for the templates that need no ports; and
//   - the same real launcher in front of the pipeline CLI with a FAKE model transport and FAKE gh/Jira ports
//     (test-support/dry-jobs.mjs), for the templates that read a PR, a ticket or the inbox.
// `uses:` steps (checkout, cache, setup-uv, upload-artifact) are not run; the YAML tests assert they exist.
// Check: every template gives its expected summary or exit code, and the suite makes 0 writes
// (no review, comment, merge, Jira or repo write; the PR review draft's one check run is the only POST).

import '../../extension/src/testEnv.js'; // J19: no tracker token from the shell
import { debugSidecarPath } from '../../extension/src/testFixtures/sidecarBin.js';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { renderTemplates } from '../../extension/src/automations/workflowTemplates.js';
import { compileWorkflow } from '../../extension/src/automations/workflow.js';
import { seedRecipe, WEEKDAYS } from '../../extension/src/automations/model.js';

const { parse } = createRequire(path.join(path.resolve(__dirname, '..', '..', 'extension'), 'package.json'))('yaml') as { parse: (s: string) => any };

const jobsRoot = path.resolve(__dirname, '..', '..');
const binary = debugSidecarPath(jobsRoot);
const fwd = (p: string) => p.replace(/\\/g, '/');
/**
 * The bash the steps run in. Not a bare `bash` on Windows (P3, 2026-10-16): from PowerShell that resolves to System32\bash.exe, the WSL
 * launcher, which fails with "the system cannot find the file" when no distro is installed. Git for Windows' bash is what Git Bash
 * (and so every earlier run of this suite) used; find it next to git, or in the usual install folders.
 */
function findBash(): { bash: string; usrBin?: string } {
  if (process.platform !== 'win32') return { bash: '/bin/bash' };
  const roots: string[] = [];
  try {
    for (const line of execFileSync('where.exe', ['git'], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean)) roots.push(path.resolve(path.dirname(line), '..'));
  } catch {
    // git is not on PATH: fall through to the usual folders
  }
  for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]) if (base) roots.push(path.join(base, 'Git'));
  for (const r of roots) for (const rel of [['bin', 'bash.exe'], ['usr', 'bin', 'bash.exe']]) {
    const candidate = path.join(r, ...rel);
    if (fs.existsSync(candidate)) return { bash: candidate, usrBin: path.join(r, 'usr', 'bin') };
  }
  return { bash: 'bash' };
}
const found = findBash();
const bash = found.bash;

let root: string;
let packDir: string;
let fakeBin: string;
let shimDir: string;
const allGhCalls: string[] = [];
const allPorts: { ghCalls: string[]; modelPrompts: number }[] = [];
const workspaces: string[] = [];

const FAKE_GH = `#!/bin/bash
echo "gh $*" >> "$GH_LOG"
if [ "$1" = "release" ] && [ "$2" = "download" ]; then
  dir=""
  while [ $# -gt 0 ]; do if [ "$1" = "--dir" ]; then dir="$2"; fi; shift; done
  cp "$PACK_DIR/jobs-headless-linux-x64.tgz" "$PACK_DIR/jobs-headless-linux-x64.tgz.sha256" "$dir/"
  exit 0
fi
case " $* " in *" --input - "*) cat >> "$GH_LOG.stdin";; esac
echo '{}'
`;

before(() => {
  execFileSync('cargo', ['build', '--quiet', '-p', 'jobs-core'], { cwd: jobsRoot, stdio: 'pipe' });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-e5-'));
  packDir = path.join(root, 'pack');
  execFileSync(process.execPath, [path.join(jobsRoot, 'headless', 'scripts', 'pack.mjs'), '--sidecar', binary, '--out', packDir, '--skip-scan'], { stdio: 'pipe' });
  fakeBin = path.join(root, 'fakebin');
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, 'gh'), FAKE_GH, { mode: 0o755 });
  // The shim directory: the REAL launcher, with a jobs.cjs that runs the fake-port CLI instead of the bundle.
  shimDir = path.join(root, 'shim');
  fs.mkdirSync(shimDir);
  fs.copyFileSync(path.join(packDir, 'stage', 'jobs-headless'), path.join(shimDir, 'jobs-headless'));
  // The launcher runs `jobs-core` from its own folder, as in the artifact: the shim carries the built sidecar beside it.
  fs.copyFileSync(binary, path.join(shimDir, 'jobs-core'));
  fs.chmodSync(path.join(shimDir, 'jobs-core'), 0o755);
  fs.writeFileSync(path.join(shimDir, 'jobs.cjs'), `import(${JSON.stringify(pathToFileURL(path.join(jobsRoot, 'headless', 'test-support', 'dry-jobs.mjs')).href)}).catch((e) => { console.error(String(e)); process.exit(1); });\n`);
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

// ---------------------------------------------------------------- the runner stand-in

interface Opts {
  workspace: string;
  runnerTemp?: string;
  event: 'pull_request' | 'push' | 'schedule' | 'workflow_dispatch';
  shim?: boolean;
  values?: Record<string, string>;
}
interface StepResult {
  name: string;
  status: 'ok' | 'failed' | 'skipped';
  code?: number;
  stdout: string;
  stderr: string;
}
interface RunResult {
  conclusion: 'success' | 'failure' | 'skipped';
  steps: StepResult[];
  summary: string;
  ghLog: string[];
  checkRunBody: string;
  ports: { ghCalls: string[]; modelPrompts: number }[];
  runnerTemp: string;
}

function baseValues(o: Opts, runnerTemp: string): Record<string, string> {
  return {
    'runner.temp': fwd(runnerTemp),
    'github.token': 'fake-job-token',
    'github.repository': 'o/r',
    'github.ref': 'refs/heads/feature',
    'github.run_id': '1',
    'github.base_ref': 'main',
    'github.head_ref': 'feature/ABC-1-add-a-thing',
    'github.event.before': '0'.repeat(40),
    'github.event.pull_request.number': '5',
    'github.event.pull_request.title': 'ABC-1 Add a thing',
    'github.event.pull_request.head.sha': 'a'.repeat(40),
    'github.event.pull_request.head.repo.full_name': 'o/r',
    'secrets.COPILOT_GITHUB_TOKEN': 'fake-copilot-token',
    'secrets.JOBS_ATLASSIAN_TOKEN': 'fake-atlassian-token',
    'vars.JOBS_JIRA_URL': 'https://example.atlassian.net',
    'vars.JOBS_CONFLUENCE_URL': '',
    'vars.JOBS_RELEASE_REPO': '',
    'inputs.ticket': 'ABC-1',
    'inputs.approve': 'false',
    ...(o.values ?? {}),
  };
}

function lookup(expr: string, values: Record<string, string>): string {
  const e = expr.trim();
  if (/^(true|false)$/.test(e)) return e;
  const q = e.match(/^'(.*)'$/);
  if (q) return q[1];
  return values[e] ?? '';
}

function expand(text: string, values: Record<string, string>): string {
  return text.replace(/\$\{\{\s*(.+?)\s*\}\}/g, (_, e: string) => {
    for (const alt of e.split('||')) {
      const v = lookup(alt, values);
      if (v !== '') return v;
    }
    return '';
  });
}

function evalIf(cond: string, values: Record<string, string>): boolean {
  const inner = cond.replace(/^\$\{\{\s*|\s*\}\}$/g, '').trim();
  if (inner === 'always()') return true;
  const m = inner.match(/^(.+?)\s*==\s*(.+)$/);
  if (m) return lookup(m[1], values) === lookup(m[2], values);
  throw new Error(`the dry run cannot evaluate the condition: ${cond}`);
}

function runWorkflow(yamlText: string, o: Opts): RunResult {
  const wf = parse(yamlText);
  const job = Object.values(wf.jobs)[0] as { if?: string; steps: any[] };
  const runnerTemp = o.runnerTemp ?? fs.mkdtempSync(path.join(root, 'rt-'));
  const values = baseValues(o, runnerTemp);
  const files = { summary: path.join(runnerTemp, 'summary.md'), output: path.join(runnerTemp, 'output.txt'), pathfile: path.join(runnerTemp, 'path.txt') };
  for (const f of Object.values(files)) fs.writeFileSync(f, '');
  const ghLogFile = path.join(runnerTemp, 'gh.log');
  const dryLog = path.join(runnerTemp, 'dry.log');
  fs.writeFileSync(ghLogFile, '');
  const result: RunResult = { conclusion: 'success', steps: [], summary: '', ghLog: [], checkRunBody: '', ports: [], runnerTemp };
  const finish = (): RunResult => {
    result.summary = fs.readFileSync(files.summary, 'utf8');
    result.ghLog = fs.readFileSync(ghLogFile, 'utf8').split('\n').filter(Boolean);
    allGhCalls.push(...result.ghLog);
    const stdinFile = `${ghLogFile}.stdin`;
    result.checkRunBody = fs.existsSync(stdinFile) ? fs.readFileSync(stdinFile, 'utf8') : '';
    if (fs.existsSync(dryLog)) {
      result.ports = fs.readFileSync(dryLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      allPorts.push(...result.ports);
    }
    return result;
  };
  if (job.if && !evalIf(job.if, values)) {
    result.conclusion = 'skipped';
    return finish();
  }

  const sep = process.platform === 'win32' ? ';' : ':';
  const extraPath: string[] = [];
  let failed = false;
  for (const step of job.steps) {
    const name: string = step.name ?? step.uses ?? 'step';
    const skipped = (): StepResult => ({ name, status: 'skipped', stdout: '', stderr: '' });
    if (step.uses || /^Install the Copilot CLI/.test(name)) {
      result.steps.push(skipped());
      continue;
    }
    const runs = failed ? step.if !== undefined && evalIf(step.if, values) : step.if === undefined || evalIf(step.if, values);
    if (!runs) {
      result.steps.push(skipped());
      continue;
    }
    const pathEntries = [...(o.shim ? [shimDir] : []), ...extraPath, fakeBin];
    const env: Record<string, string> = { ...(process.env as Record<string, string>) };
    for (const k of ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'JOBS_ATLASSIAN_TOKEN']) delete env[k];
    // P3 (2026-10-16): the PATH key keeps the case the shell gave it (PowerShell: `Path`, Git Bash: `PATH`). The copy of process.env is a plain,
    // case-sensitive object: setting `PATH` beside an existing `Path` left two keys, and the child saw the old one, without the fake gh.
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    Object.assign(env, {
      [pathKey]: [...pathEntries, process.env.PATH ?? '', ...(found.usrBin && !(process.env.PATH ?? '').toLowerCase().includes(found.usrBin.toLowerCase()) ? [found.usrBin] : [])].join(sep),
      GITHUB_EVENT_NAME: o.event,
      GITHUB_WORKSPACE: fwd(o.workspace),
      GITHUB_STEP_SUMMARY: fwd(files.summary),
      GITHUB_OUTPUT: fwd(files.output),
      GITHUB_PATH: fwd(files.pathfile),
      RUNNER_TEMP: fwd(runnerTemp),
      GH_LOG: fwd(ghLogFile),
      PACK_DIR: fwd(packDir),
      JOBS_DRY_LOG: fwd(dryLog),
      JOBS_HEADLESS_TRANSPORT: 'fake',
      // On this Windows lab a file named jobs-core (no .exe) cannot be spawned; the Linux build is checked as an ELF in pack.
      ...(process.platform === 'win32' ? { JOBS_HEADLESS_SIDECAR: fwd(binary) } : {}),
    });
    for (const [k, v] of Object.entries((step.env ?? {}) as Record<string, string>)) env[k] = expand(String(v), values);
    const r = spawnSync(bash, ['-e', '-c', step.run], { cwd: o.workspace, env, encoding: 'utf8', timeout: 120_000 });
    const code = r.status ?? 1;
    result.steps.push({ name, status: code === 0 ? 'ok' : 'failed', code, stdout: r.stdout ?? '', stderr: r.stderr ?? '' });
    for (const line of fs.readFileSync(files.pathfile, 'utf8').split('\n').filter(Boolean)) if (!extraPath.includes(line)) extraPath.push(line);
    if (code !== 0 && !step['continue-on-error']) failed = true;
  }
  result.conclusion = failed ? 'failure' : 'success';
  return finish();
}

// ---------------------------------------------------------------- fixtures

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
}

/** An origin with main, and a working clone on a feature branch. */
function makeWorkspace(): { ws: string; mainSha: string } {
  const origin = fs.mkdtempSync(path.join(root, 'origin-'));
  git(origin, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(origin, 'README.md'), '# Project\n\nHow to run it.\n');
  fs.mkdirSync(path.join(origin, 'docs'));
  fs.writeFileSync(path.join(origin, 'docs', 'guide.md'), '# Guide\n\nSteps.\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'base');
  const ws = fs.mkdtempSync(path.join(root, 'ws-'));
  fs.rmSync(ws, { recursive: true });
  git(root, 'clone', '-q', origin, ws);
  fs.appendFileSync(path.join(ws, '.git', 'info', 'exclude'), '.jobs/\n');
  workspaces.push(ws);
  return { ws, mainSha: git(ws, 'rev-parse', 'origin/main').trim() };
}

function commitFile(ws: string, file: string, content: string): void {
  git(ws, 'checkout', '-q', '-B', 'feature');
  fs.writeFileSync(path.join(ws, file), content);
  git(ws, 'add', '.');
  git(ws, 'commit', '-q', '-m', 'change');
}

const planted = `token = "ghp_${'a1B2'.repeat(9)}"\n`;
const tpl = (file: string) => renderTemplates().find((t) => t.file === file)!.yaml;
const stepOf = (r: RunResult, prefix: string) => r.steps.find((s) => s.name.startsWith(prefix))!;

// ---------------------------------------------------------------- the dry runs

test('the artifact: the install step fetches the packed host and sidecar, checks the sha256, and puts jobs-headless on PATH', () => {
  const { ws } = makeWorkspace();
  const r = runWorkflow(tpl('secret-scan.yml'), { workspace: ws, event: 'push' });
  const install = stepOf(r, 'Install J.O.B.S');
  assert.equal(install.status, 'ok', install.stderr);
  assert.ok(r.ghLog.some((l) => l.startsWith('gh release download --repo o/r --pattern jobs-headless-linux-x64.tgz*')), r.ghLog.join(' | '));
  for (const f of ['jobs-headless', 'jobs-core', 'jobs.cjs', 'PACK.json']) assert.ok(fs.existsSync(path.join(ws, '.jobs', f)), `.jobs/${f}`);
  const sha = fs.readFileSync(path.join(packDir, 'jobs-headless-linux-x64.tgz.sha256'), 'utf8');
  assert.match(sha, /^[0-9a-f]{64} {2}jobs-headless-linux-x64\.tgz\n$/);
  // A tampered artifact is refused before anything runs.
  const tampered = fs.mkdtempSync(path.join(root, 'tampered-'));
  fs.copyFileSync(path.join(packDir, 'jobs-headless-linux-x64.tgz'), path.join(tampered, 'jobs-headless-linux-x64.tgz'));
  fs.writeFileSync(path.join(tampered, 'jobs-headless-linux-x64.tgz.sha256'), `${'0'.repeat(64)}  jobs-headless-linux-x64.tgz\n`);
  const { ws: ws2 } = makeWorkspace();
  const bad = runWorkflowWithPack(tpl('secret-scan.yml'), { workspace: ws2, event: 'push' }, tampered);
  assert.equal(stepOf(bad, 'Install J.O.B.S').status, 'failed');
  assert.equal(bad.conclusion, 'failure');
  assert.ok(!fs.existsSync(path.join(ws2, '.jobs', 'jobs-headless')), 'nothing was unpacked');
});

function runWorkflowWithPack(yamlText: string, o: Opts, pack: string): RunResult {
  const original = packDir;
  packDir = pack;
  try {
    return runWorkflow(yamlText, o);
  } finally {
    packDir = original;
  }
}

test('secret-scan: a clean change passes and says so; a planted secret fails the check with the text withheld', () => {
  const clean = makeWorkspace();
  commitFile(clean.ws, 'src.txt', 'const a = 1;\n');
  const ok = runWorkflow(tpl('secret-scan.yml'), { workspace: clean.ws, event: 'pull_request' });
  assert.equal(ok.conclusion, 'success', JSON.stringify(ok.steps.map((s) => [s.name, s.status, s.stderr])));
  assert.match(ok.summary, /No probable secrets found/);

  const dirty = makeWorkspace();
  commitFile(dirty.ws, 'config.txt', planted);
  const bad = runWorkflow(tpl('secret-scan.yml'), { workspace: dirty.ws, event: 'pull_request' });
  assert.equal(bad.conclusion, 'failure');
  assert.equal(stepOf(bad, 'Scan the change').code, 1);
  assert.match(bad.summary, /1 probable secret\(s\) found/);
  for (const text of [bad.summary, stepOf(bad, 'Scan the change').stdout, stepOf(bad, 'Scan the change').stderr]) assert.ok(!text.includes('a1B2a1B2'), 'the secret is not shown');
  assert.match(stepOf(bad, 'Scan the change').stdout, /::error::A probable secret/);

  // The same on a push: the diff is before..HEAD.
  const push = makeWorkspace();
  commitFile(push.ws, 'config.txt', planted);
  const pushed = runWorkflow(tpl('secret-scan.yml'), { workspace: push.ws, event: 'push', values: { 'github.event.before': push.mainSha } });
  assert.equal(pushed.conclusion, 'failure');
  const first = makeWorkspace(); // a first push: `before` is all zeros, so the whole tree is scanned
  commitFile(first.ws, 'config.txt', planted);
  assert.equal(runWorkflow(tpl('secret-scan.yml'), { workspace: first.ws, event: 'push' }).conclusion, 'failure');
  const pushClean = makeWorkspace();
  commitFile(pushClean.ws, 'src.txt', 'const b = 2;\n');
  assert.equal(runWorkflow(tpl('secret-scan.yml'), { workspace: pushClean.ws, event: 'push', values: { 'github.event.before': pushClean.mainSha } }).conclusion, 'success');
});

test('pr-review-draft: the draft lands in the summary and as ONE check run; no review, no comment; no ticket key means a note', { skip: process.platform !== 'win32' ? 'release packaging is Windows-hosted in 2.4.x (CHANGELOG, Known limits)' : false }, () => {
  const { ws } = makeWorkspace();
  commitFile(ws, 'src.txt', 'const a = 1;\n');
  const r = runWorkflow(tpl('pr-review-draft.yml'), { workspace: ws, event: 'pull_request', shim: true });
  assert.equal(r.conclusion, 'success', JSON.stringify(r.steps.map((s) => [s.name, s.status, s.stderr, s.stdout])));
  assert.match(r.summary, /a draft/);
  assert.match(r.summary, /nothing was posted to the PR/);
  const writes = r.ghLog.filter((l) => /^gh api /.test(l));
  assert.deepEqual(writes, ['gh api --method POST repos/o/r/check-runs --input -']);
  const body = JSON.parse(r.checkRunBody) as { conclusion: string; head_sha: string; output: { summary: string } };
  assert.equal(body.conclusion, 'neutral');
  assert.equal(body.head_sha, 'a'.repeat(40));
  assert.match(body.output.summary, /a draft/);
  assert.equal(r.ports.length, 1);
  assert.equal(r.ports[0].modelPrompts, 1);
  assert.deepEqual(r.ports[0].ghCalls.filter((l) => !/^gh (pr diff|repo view)/.test(l)), []);

  const noKey = runWorkflow(tpl('pr-review-draft.yml'), { workspace: ws, event: 'pull_request', shim: true, values: { 'github.event.pull_request.title': 'Tidy up', 'github.head_ref': 'tidy' } });
  assert.equal(noKey.conclusion, 'success');
  assert.match(noKey.summary, /No ticket key/);
  assert.equal(noKey.ports.length, 0, 'no model call was made');

  const fork = runWorkflow(tpl('pr-review-draft.yml'), { workspace: ws, event: 'pull_request', shim: true, values: { 'secrets.COPILOT_GITHUB_TOKEN': '', 'github.event.pull_request.head.repo.full_name': 'someone/r' } });
  assert.equal(fork.conclusion, 'success');
  assert.match(fork.summary, /fork/);
  assert.equal(fork.ghLog.filter((l) => /^gh api /.test(l)).length, 0, 'a fork PR gets no check run');
});

test('story-check: a ticket key becomes a checked story in the summary; a malformed key fails before anything runs', { skip: process.platform !== 'win32' ? 'release packaging is Windows-hosted in 2.4.x (CHANGELOG, Known limits)' : false }, () => {
  const { ws } = makeWorkspace();
  const r = runWorkflow(tpl('story-check.yml'), { workspace: ws, event: 'workflow_dispatch', shim: true, values: { 'inputs.ticket': 'ABC-1' } });
  assert.equal(r.conclusion, 'success', JSON.stringify(r.steps.map((s) => [s.name, s.status, s.stderr, s.stdout])));
  assert.match(r.summary, /story check: ABC-1/);
  assert.match(r.summary, /open question/);
  assert.deepEqual(r.ports[0].ghCalls.filter((l) => !/^gh repo view /.test(l)), [], 'only the read-only repo lookup');
  const bad = runWorkflow(tpl('story-check.yml'), { workspace: ws, event: 'workflow_dispatch', shim: true, values: { 'inputs.ticket': 'abc; rm -rf /' } });
  assert.equal(bad.conclusion, 'failure');
  assert.equal(bad.ports.length, 0);
  assert.match(stepOf(bad, 'Check the story').stdout, /::error::The ticket input must look like ABC-123/);
});

test('docs-drift: the first run records a baseline, the next reports the changed file; the repo is untouched', () => {
  const { ws } = makeWorkspace();
  const runnerTemp = fs.mkdtempSync(path.join(root, 'rt-drift-'));
  const first = runWorkflow(tpl('docs-drift.yml'), { workspace: ws, event: 'schedule', runnerTemp });
  assert.equal(first.conclusion, 'success', JSON.stringify(first.steps.map((s) => [s.name, s.status, s.stderr, s.stdout])));
  assert.match(first.summary, /first run\. Baseline recorded for \d+ doc file/);
  const quiet = runWorkflow(tpl('docs-drift.yml'), { workspace: ws, event: 'schedule', runnerTemp });
  assert.match(quiet.summary, /no drift/);
  fs.appendFileSync(path.join(ws, 'README.md'), '\nA new section.\n');
  const drift = runWorkflow(tpl('docs-drift.yml'), { workspace: ws, event: 'schedule', runnerTemp });
  assert.equal(drift.conclusion, 'success');
  assert.match(drift.summary, /1 of \d+ doc file\(s\) changed/);
  assert.equal(drift.ghLog.length > 0 ? drift.ghLog.filter((l) => !l.startsWith('gh release download')).length : 0, 0);
});

test('inbox-digest: the digest is written to the job summary, and nothing is posted', { skip: process.platform !== 'win32' ? 'release packaging is Windows-hosted in 2.4.x (CHANGELOG, Known limits)' : false }, () => {
  const { ws } = makeWorkspace();
  const r = runWorkflow(tpl('inbox-digest.yml'), { workspace: ws, event: 'schedule', shim: true });
  assert.equal(r.conclusion, 'success', JSON.stringify(r.steps.map((s) => [s.name, s.status, s.stderr, s.stdout])));
  assert.match(r.summary, /J\.O\.B\.S inbox digest/);
  assert.match(r.summary, /ABC-1/);
  assert.deepEqual(r.ports[0].ghCalls.filter((l) => !/^gh pr list/.test(l)), []);
  assert.equal(r.ports[0].modelPrompts, 0);
});

test('a writing recipe without the approve input never starts its job', () => {
  const { ws } = makeWorkspace();
  const recipe = { ...seedRecipe(), paused: false, trigger: { type: 'time' as const, at: '10:00', days: [...WEEKDAYS], timezone: 'UTC' }, action: { behaviour: 'run-ticket', params: { ticket: 'ABC-1' } } };
  const yaml = compileWorkflow(recipe, Date.parse('2026-10-02T08:00:00Z')).yaml;
  const notApproved = runWorkflow(yaml, { workspace: ws, event: 'workflow_dispatch', shim: true, values: { 'inputs.approve': 'false' } });
  assert.equal(notApproved.conclusion, 'skipped');
  assert.equal(notApproved.steps.length, 0);
  assert.equal(notApproved.ghLog.length, 0);
  const scheduled = runWorkflow(yaml, { workspace: ws, event: 'schedule', shim: true });
  assert.equal(scheduled.conclusion, 'skipped', 'a schedule never sets approve');
  assert.equal(parse(yaml).on.schedule, undefined);
});

test('the suite made 0 writes: no review, comment, merge, Jira or repo write; the only POSTs are the PR review draft check runs', { skip: process.platform !== 'win32' ? 'release packaging is Windows-hosted in 2.4.x (CHANGELOG, Known limits)' : false }, () => {
  const unexpected = allGhCalls.filter((l) => !/^gh release download /.test(l) && l !== 'gh api --method POST repos/o/r/check-runs --input -');
  assert.deepEqual(unexpected, []);
  const portCalls = allPorts.flatMap((p) => p.ghCalls);
  assert.ok(portCalls.length > 0, 'the ports were exercised');
  assert.ok(portCalls.every((l) => /^gh (pr diff|repo view|pr list)/.test(l)), portCalls.join(' | '));
  assert.ok(portCalls.every((l) => !/merge|review|create|comment|edit|close/.test(l)));
  assert.equal(allGhCalls.filter((l) => l.includes('check-runs')).length, 2, 'only the PR review draft posts a check run (the draft, and the no-ticket-key note)');
  for (const ws of workspaces) {
    const status = git(ws, 'status', '--porcelain').split('\n').filter((l) => l && !l.includes('README.md'));
    assert.deepEqual(status, [], `${ws}: the workspace was not modified by a run`);
  }
});
