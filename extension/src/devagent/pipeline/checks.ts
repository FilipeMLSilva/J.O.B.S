//

import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync, promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answersLocally } from '../../net/localHttp.js';
import { killTree } from '../../resilience/stopTree.js';
import { tunable } from '../../resilience/tunables.js';
import { checkCommandRefusal, lookupRepoChecks, type CheckKind, type SuiteConfig } from './checkTools.js';
import { commandRefusal, fsInspectEnv, readScripts, scriptOf, typecheckFor, type PackageScripts } from './scriptSafety.js';
import { installMissing, programOfCommand, unavailableReason, type SuiteProbe } from './suiteUnavailable.js';
import { newErrors, parseTypeErrors, repoPrefix, touchedErrors, typecheckBase, type BaseTypecheck, type GitFn, type TypeSortResult } from './typecheckBase.js';
import { baselineLine, judgeAgainstBase } from './testBaseline.js';
import { scopedE2e, scopePorts, type E2eScope } from './e2eScope.js';
import { itemStopReason } from '../../control/itemStops.js';

/** The git the base typecheck asks (rev-parse, merge-base, a throwaway worktree): this file owns starting processes. */
export const gitSync: GitFn = (cwd, args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: ((r.stderr ?? '') + (r.error?.message ?? '')).trim() };
};

/** What a command run is given before it is stopped. The profile's `build` is the typecheck step. */
export const DEFAULT_CHECK_TIMEOUT_MS = 10 * 60_000;

/** The limit in force NOW, from the `timeout.checks.ms` tunable (default 600 s). */
export function checkTimeoutMs(): number {
  return tunable('timeout.checks.ms');
}

// Every process tree a
// check starts is tracked here, so the kill switch ends them all and no new one starts until Resume.
const liveTrees = new Set<number>();
let halted = false;
// Each tree is tagged with the ticket whose run
// started it, so one run's commands can be ended without touching another's
const owners = new AsyncLocalStorage<string>();
const ownerOf = new Map<number, string>();

/** Runs `fn` as the work of `key`'s run: every command it starts belongs to that run (`haltChecksFor`). */
export function withCheckOwner<T>(key: string, fn: () => T): T {
  return owners.run(key.trim().toUpperCase(), fn);
}

/** Ends every command `key`'s run started (its suites, servers, probes). The run's stop mark (control/itemStops.ts) keeps new ones from starting. */
export function haltChecksFor(key: string): number {
  const k = key.trim().toUpperCase();
  let n = 0;
  for (const [pid, owner] of [...ownerOf]) {
    if (owner !== k) continue;
    stoppedTrees.add(pid);
    killTree(pid);
    liveTrees.delete(pid);
    ownerOf.delete(pid);
    n++;
  }
  return n;
}

const track = (pid: number | undefined): void => {
  if (!pid) return;
  liveTrees.add(pid);
  const o = owners.getStore();
  if (o) ownerOf.set(pid, o);
};
/** Trees a stop ended. On Windows a killed program ends with an exit code (1), not a signal, so the code alone reads as a failed test. */
const stoppedTrees = new Set<number>();
const untrack = (pid: number | undefined): void => {
  if (!pid) return;
  liveTrees.delete(pid);
  ownerOf.delete(pid);
};
/** The run this call belongs to has been stopped (Stop on its row, jobsStopPipeline, a rewind). */
const ownerStopped = (): boolean => {
  const o = owners.getStore();
  return !!o && itemStopReason(o, 'dev') !== undefined;
};

/** Stop all: kill every check and background process tree J.O.B.S started, and refuse new ones until `resumeChecks`. Returns how many were killed. */
export function haltChecks(): number {
  halted = true;
  const n = liveTrees.size;
  for (const pid of [...liveTrees]) {
    stoppedTrees.add(pid);
    killTree(pid);
  }
  liveTrees.clear();
  ownerOf.clear();
  return n;
}

/** Resume: commands may start again. */
export function resumeChecks(): void {
  halted = false;
}

export function checksHalted(): boolean {
  return halted;
}

/** Process trees still running (tests, the kill-switch wiring). */
export function liveCheckCount(): number {
  return liveTrees.size;
}

const JEST_DONE = /Ran all test suites|Test Suites:\s+.*\d+ total/;
const JEST_HANGING = /Jest did not exit one second after the test run has completed|Force exiting Jest|A worker process has failed to exit gracefully/;

/**
 * A Jest run that has printed its summary and says it cannot exit is finished. The exit code it would have had, read from its
 * summary (1 when a suite or test failed, else 0), or undefined while it is not that.
 */
export function jestFinishedButHanging(output: string): number | undefined {
  if (!JEST_HANGING.test(output) || !JEST_DONE.test(output)) return undefined;
  return /Test Suites:[^\n]*\d+ failed|Tests:[^\n]*\d+ failed/.test(output) ? 1 : 0;
}

/** How long a run waits after Jest says it cannot exit before it ends the tree. */
export const JEST_HANG_GRACE_MS = 10_000;
/** Output kept per command (the tail, which is where a failure is). Output beyond it is drained and dropped. */
export const MAX_CHECK_OUTPUT = 12_000;

export interface RepoCommands {
  /** The repo's typecheck or build command (`build:` in the profile). */
  typecheck?: string;
  test?: string;
  /** W3: the repo's install command from its profile (`install:`). When absent the worktree's lockfile decides (install.ts). */
  install?: string;
  /** M-7: the lint commands setup configured for this repo (`jobs.checks.repos`). Only set when `configured`. */
  lint?: string[];
  /** M-7: the test suites setup configured, run in order after lint. Only set when `configured`. */
  suites?: SuiteConfig[];
  /** M-7: true when `jobs.checks.repos` has an entry for this repo: then exactly that runs and nothing is guessed. */
  configured?: boolean;
  /** Where each came from, for the result text (`repo profile`, `the checkout`). */
  source: string;
}

export interface CheckRun {
  code: number | null;
  /** The tail of stdout and stderr together. */
  output: string;
  timedOut: boolean;
  ms: number;
  /** Ended (or never started) by the kill switch: not a failure of the change. */
  stopped?: boolean;
  /** The folder it was to run in does not exist (the worktree was deleted). */
  missingCwd?: boolean;
}

export interface CheckRunner {
  /** `keep`: how much of the output's tail to keep (default MAX_CHECK_OUTPUT); the typecheck keeps all of it to sort its errors. */
  run(command: string, cwd: string, timeoutMs: number, keep?: number): Promise<CheckRun>;
  /** Starts a server in the background and waits until its port answers; `stop` ends it (and what it started). */
  serve?(command: string, cwd: string, port: number, timeoutMs?: number): Promise<ServeRun>;
}

export interface ServeRun {
  ready: boolean;
  detail: string;
  stop: () => void;
}

/** Does anything answer HTTP on this local port (any status)? IPv4, then IPv6. */
async function answersOn(port: number): Promise<boolean> {
  for (const host of ['localhost', '[::1]']) {
    if (await answersLocally(`http://${host}:${port}/`, 2000)) return true;
  }
  return false;
}

/** The Testing agent's `serve`: a port already in use is a wall (something else would answer), never a success. */
export async function serveAndWait(command: string, cwd: string, port: number, timeoutMs = 90_000, env: NodeJS.ProcessEnv = process.env, answers: (port: number) => Promise<boolean> = answersOn): Promise<ServeRun> {
  if (await answers(port)) return { ready: false, detail: `port ${port} is already in use`, stop: () => undefined };
  const bg = startBackground(command, cwd, env);
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await answers(port)) return { ready: true, detail: 'answering', stop: bg.stop };
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { ready: false, detail: `nothing answered on port ${port} within ${Math.round(timeoutMs / 1000)}s`, stop: bg.stop };
}

/** The most a typecheck's output is kept to sort its errors (a repository with hundreds of errors on its default branch). */
export const MAX_TYPECHECK_OUTPUT = 4_000_000;

/** Variables a repo's own test command does not get: the tracker and Git host tokens and anything named like a secret. */
/** The editor runs
 * extensions with `ELECTRON_RUN_AS_NODE=1`, and an Electron app (Cypress, an Electron build, Playwright's Electron) started with it runs as plain Node and
 * refuses its own options ("bad option: --ping"). The repository's commands get the environment of a terminal, without the editor's own switches. */
const EDITOR_ONLY_ENV = /^(ELECTRON_RUN_AS_NODE|ELECTRON_NO_ATTACH_CONSOLE|ELECTRON_NO_ASAR|VSCODE_ESM_ENTRYPOINT|VSCODE_HANDLES_UNCAUGHT_ERRORS|VSCODE_CRASH_REPORTER_PROCESS_TYPE)$/;

export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!/TOKEN|SECRET|PASSWORD|API_?KEY/i.test(k) && !EDITOR_ONLY_ENV.test(k)) out[k] = v;
  return out;
}

/** The variables a SERVED process (a dev or mock server left running while an agent drives it with GETs) never gets: cloud and database credentials and
 * connection strings. A served app is a localhost service; the developer's ambient AWS profile or database URL must not reach it. */
const SERVED_DROP = /^(AWS_|AZURE_|GOOGLE_|GCP_)|^(DATABASE_URL|KUBECONFIG)$|_DSN$|_CONNECTION_STRING$/i;

/** The environment of a served process: a check's environment (childEnv), without cloud or database credentials; the AWS config and credentials files point at nothing. */
export function servedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(childEnv(env))) if (!SERVED_DROP.test(k)) out[k] = v;
  const nothing = join(tmpdir(), `jobs-no-aws-${process.pid}`, 'absent');
  out.AWS_CONFIG_FILE = nothing;
  out.AWS_SHARED_CREDENTIALS_FILE = nothing;
  return out;
}

/** Runs one command line through the platform shell (cmd on Windows, sh on macOS and Linux), because the repo's own
 * commands are command lines (`npm test`, `cargo test --workspace`). Stdout and stderr are read to the end while it
 * runs (a full pipe would stall the child); only the tail is kept. At the timeout the whole process tree is killed. */
export class ProcessCheckRunner implements CheckRunner {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  serve(command: string, cwd: string, port: number, timeoutMs?: number): Promise<ServeRun> {
    return serveAndWait(command, cwd, port, timeoutMs, this.env);
  }

  run(command: string, cwd: string, timeoutMs: number, keepChars: number = MAX_CHECK_OUTPUT): Promise<CheckRun> {
    const started = Date.now();
    // A stopped J.O.B.S starts nothing, and a missing worktree is said as such (it was "lint exited 127: spawn /bin/sh ENOENT")
    if (halted) return Promise.resolve({ code: null, output: 'J.O.B.S is stopped (kill switch): the command was not started.', timedOut: false, ms: 0, stopped: true });
    if (ownerStopped()) return Promise.resolve({ code: null, output: 'This run was stopped: the command was not started.', timedOut: false, ms: 0, stopped: true });
    if (!existsSync(cwd)) return Promise.resolve({ code: 127, output: `the worktree folder ${cwd} is missing: it was deleted or moved, so the command could not run.`, timedOut: false, ms: 0, missingCwd: true });
    const owner = owners.getStore();
    return new Promise((resolve) => {
      let out = '';
      let timedOut = false;
      let settled = false;
      let hang: ReturnType<typeof setTimeout> | undefined;
      let hangCode: number | undefined;
      const finish = (code: number | null, extra = '') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (hang) clearTimeout(hang);
        const ended = child.pid !== undefined && stoppedTrees.delete(child.pid);
        const stopped = !timedOut && (ended || ((halted || (owner !== undefined && itemStopReason(owner, 'dev') !== undefined)) && code === null));
        untrack(child.pid);
        resolve({ code: hangCode ?? code, output: (out + extra).slice(-keepChars), timedOut, ms: Date.now() - started, ...(stopped ? { stopped: true } : {}) });
      };
      const child = spawn(command, { cwd, shell: true, env: childEnv(this.env), windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
      track(child.pid);
      const keep = (c: string) => {
        out += c;
        if (out.length > keepChars * 4) out = out.slice(-keepChars * 2);
        if (!hang && hangCode === undefined) {
          const code = jestFinishedButHanging(out);
          if (code !== undefined) {
            hang = setTimeout(() => {
              hangCode = code;
              out += `\n[J.O.B.S] Jest printed its result but did not exit (open handles); the run was ended after ${JEST_HANG_GRACE_MS / 1000} s and its own result kept.`;
              killTree(child.pid);
              setTimeout(() => finish(code), 2000).unref();
            }, JEST_HANG_GRACE_MS);
            hang.unref?.();
          }
        }
      };
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', keep);
      child.stderr.on('data', keep);
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child.pid);
        // A grandchild that holds the pipes open must not hold this up: give the close a moment, then settle.
        setTimeout(() => finish(null), 2000).unref();
      }, timeoutMs);
      child.on('error', (e) => finish(127, `\ncould not start: ${e.message}`));
      child.on('close', (code) => finish(code));
    });
  }
}

/**
 * One command left running while the suites run (a recipe's mock server or dev server), with the same environment
 * as a check. `stop` ends it and its children. Never throws.
 */
export function startBackground(command: string, cwd: string, env: NodeJS.ProcessEnv = process.env): { stop: () => void } {
  try {
    if (halted || ownerStopped()) return { stop: () => undefined };
    const child = spawn(command, { cwd, shell: true, env: servedEnv(env), windowsHide: true, detached: process.platform !== 'win32', stdio: 'ignore' });
    child.on('error', () => undefined);
    const pid = child.pid;
    track(pid);
    child.on('exit', () => untrack(pid));
    return {
      stop: () => {
        untrack(pid);
        killTree(pid);
      },
    };
  } catch {
    return { stop: () => undefined };
  }
}

/** `build:`, `test:`, `lint:`, `install:` and `format:` from a repo profile's front matter. Tolerant: a profile that is malformed gives nothing. */
export function parseProfileCommands(text: string): { build?: string; test?: string; lint?: string; install?: string; format?: string } {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return {};
  const out: { build?: string; test?: string; lint?: string; install?: string; format?: string } = {};
  for (const line of lines.slice(1)) {
    if (line.trim() === '---') break;
    const m = /^(build|test|lint|install|format)\s*:\s*(.*)$/.exec(line);
    if (m && m[2]!.trim() !== '') out[m[1] as 'build' | 'test' | 'lint' | 'install' | 'format'] = m[2]!.trim();
  }
  return out;
}

/** `host/acme/widget-api` or `acme/widget-api` -> `acme__widget-api` (the profile's file stem). */
export function profileStem(repo: string): string | undefined {
  const parts = repo.split('/').filter(Boolean);
  return parts.length >= 2 ? `${parts[parts.length - 2]}__${parts[parts.length - 1]}` : undefined;
}

export interface CommandSources {
  repo?: string;
  /** Folders that may hold `repos/<owner>__<repo>.md` (the exposed folder's `repos` directory). */
  profileDirs: string[];
  /** What the sidecar's `route/probe` finds in the checkout. `undefined` when it could not run. */
  probe: () => Promise<{ buildCommand?: string | null; testCommand?: string | null } | undefined>;
  readFile?: (abs: string) => Promise<string>;
  /** M-7: the value of the `jobs.checks.repos` setting (an object keyed by repo). When it has an entry for `repo`, that is what runs. */
  checksConfig?: unknown;
}

/** The repo profile first, then the checkout's own manifest for whatever the profile leaves out. */
export async function resolveRepoCommands(src: CommandSources): Promise<RepoCommands> {
  const read = src.readFile ?? ((abs: string) => fsp.readFile(abs, 'utf8'));
  const stem = src.repo ? profileStem(src.repo) : undefined;
  let fromProfile: { build?: string; test?: string; install?: string } = {};
  if (stem) {
    for (const dir of src.profileDirs) {
      try {
        fromProfile = parseProfileCommands(await read(join(dir, `${stem}.md`)));
        if (fromProfile.build || fromProfile.test || fromProfile.install) break;
      } catch {
        // no profile in this folder
      }
    }
  }
  // M-7: setup configured this repo: exactly that runs. The profile's `build:` stays (a typecheck is named by the person); the checkout is not probed.
  const configured = lookupRepoChecks(src.checksConfig, src.repo);
  if (configured) {
    return {
      ...(fromProfile.build ? { typecheck: fromProfile.build } : {}),
      lint: configured.lint,
      suites: configured.tests,
      configured: true,
      ...(fromProfile.install ? { install: fromProfile.install } : {}),
      source: fromProfile.build ? 'the setup configuration and the repo profile' : 'the setup configuration',
    };
  }
  const needProbe = !fromProfile.build || !fromProfile.test;
  const probed = needProbe ? await src.probe().catch(() => undefined) : undefined;
  const typecheck = fromProfile.build ?? probed?.buildCommand ?? undefined;
  const test = fromProfile.test ?? probed?.testCommand ?? undefined;
  const profiled = Boolean(fromProfile.build || fromProfile.test);
  const probedUsed = Boolean((!fromProfile.build && probed?.buildCommand) || (!fromProfile.test && probed?.testCommand));
  return {
    ...(typecheck ? { typecheck } : {}),
    ...(test ? { test } : {}),
    ...(fromProfile.install ? { install: fromProfile.install } : {}),
    source: profiled && probedUsed ? 'the repo profile and the checkout' : profiled ? 'the repo profile' : 'the checkout',
  };
}

/** The real probes of this machine. Never throws, never shows a window. */
export const systemProbe: SuiteProbe = {
  async tool(program) {
    if (!/^[\w.-]+$/.test(program)) return false;
    return (await probeRun(process.platform === 'win32' ? 'where' : 'which', [program])).ok;
  },
  async devices(kind) {
    if (kind === 'ios') {
      const r = await probeRun('xcrun', ['simctl', 'list', 'devices', 'booted']);
      return r.ok ? r.out.split(/\r?\n/).filter((l) => /\(Booted\)/.test(l)).length : undefined;
    }
    const r = await probeRun('adb', ['devices']);
    return r.ok ? r.out.split(/\r?\n/).slice(1).filter((l) => /\tdevice\b/.test(l)).length : undefined;
  },
};

/** Which of these repository-relative paths git ignores (the import check: a generated file is absent from a fresh worktree). Not a checkout, or no git: none. */
export function gitIgnored(root: string, paths: readonly string[]): Promise<Set<string>> {
  return new Promise((resolve) => {
    execFile('git', ['-c', 'core.quotePath=false', 'check-ignore', '--', ...paths], { cwd: root, windowsHide: true, timeout: 30_000 }, (_e, stdout) => resolve(new Set(String(stdout ?? '').split(/\r?\n/).filter(Boolean))));
  });
}

export interface ChecksRunResult {
  ok: boolean;
  /** Every command that ran, in order. */
  ran: string[];
  /** One passed line per command: `lint \`ruff check .\`: passed`. */
  summary: string[];
  /** Parts that did not run, and why: not configured in setup, or refused by the check-command policy. */
  skipped: string[];
  /** Set on the first command that failed or timed out; the run stops there. */
  failure?: { label: string; command: string; detail: string };
  /** Plain words for a result line: what passed and what was skipped. */
  text: string;
  /** Set when a part ran but could not be fully proven (the typecheck could not be compared with the base). Nothing failed; it is "not verified", not "passed". */
  unverified?: string;
  /** Of `ran`: the ones that failed only on what the base branch already fails. */
  alreadyFailing?: { command: string; how: string }[];
}

/** M-7: runs EXACTLY what is configured for one checkout: the profile's typecheck when named, each lint command, each suite, in that
 * order, stopping at the first failure. Nothing is guessed: a part with nothing configured is skipped and said so in `skipped` / `text`.
 * Every configured command passes `checkCommandRefusal`; a refused one is not run and is reported. A repo setup has not configured
 * (`configured` not true) keeps its typecheck and single `test` command as before. */
export async function runConfiguredChecks(
  cmds: RepoCommands,
  root: string,
  runner: CheckRunner,
  timeoutMs: number,
  opts: { at?: string; trace?: (line: string) => void; changed?: readonly string[]; /** The base typecheck of this run, one entry per repo and command, so it is made once. */ baseCache?: Map<string, Promise<BaseTypecheck>>; /** Suites the Tests step settled (by command). */ skipSuites?: ReadonlyMap<string, 'passed' | 'unavailable' | 'not-covered'>; /** Suites that failed in the Tests step on this same change after its writer rounds: their failure stands, they are not run again. */ failedSuites?: ReadonlyMap<string, string>; /** Compare a failing unit or integration suite with the base branch, test by test. */ baseline?: boolean; /** The ticket, for an E2E suite's `scope` (with `changed`). */ ticketKey?: string; /** The ticket's words: a failing test they name counts even when the base fails it too. */ ticketText?: string } = {},
): Promise<ChecksRunResult> {
  const at = opts.at ? ` in ${opts.at}` : '';
  const configured = cmds.configured === true;
  const plan: { label: string; command: string; policed: boolean; timeoutMs?: number; scope?: E2eScope }[] = [];
  const skipped: string[] = [];
  // The checkout's own package.json decides which script may be the typecheck, and refuses any script a check must never run.
  const exists = (rel: string): Promise<boolean> => fsp.access(join(root, rel)).then(() => true, () => false);
  const pkg = readScripts(await fsp.readFile(join(root, 'package.json'), 'utf8').catch(() => undefined));
  const pm = /^(npm|pnpm|yarn|bun)\b/.exec(cmds.typecheck?.trim() ?? '')?.[1] ?? ((await exists('pnpm-lock.yaml')) ? 'pnpm' : (await exists('yarn.lock')) ? 'yarn' : 'npm');
  // A repo setup configured runs exactly its configured checks: no typecheck is added unless its profile names one.
  const tc = configured && !cmds.typecheck ? undefined : pkg ? typecheckFor(cmds.typecheck, pkg, { tsconfig: await exists('tsconfig.json'), localTsc: (await exists('node_modules/typescript/bin/tsc')) }, pm) : cmds.typecheck ? { command: cmds.typecheck } : undefined;
  if (tc && 'skip' in tc) skipped.push(tc.skip);
  else if (tc) {
    if (tc.note) opts.trace?.(`[jobs-devagent] pipeline typecheck: ${tc.note} run instead`);
    // A profile's `build:` that runs a linter is a lint, said and run as one (its errors are not sorted as type errors).
    const linter = isLintCommand(tc.command, pkg);
    if (linter) opts.trace?.(`[jobs-devagent] pipeline: the repo profile's build \`${tc.command}\` runs a linter, not a typecheck: it runs as lint`);
    plan.push({ label: linter ? 'lint' : 'typecheck', command: tc.command, policed: false });
  }
  const lint = configured ? (cmds.lint ?? []) : [];
  for (const command of lint) plan.push({ label: 'lint', command, policed: true });
  if (lint.length === 0) skipped.push(configured ? 'lint: none configured in setup, skipped' : 'lint: not configured in setup, skipped');
  const suites = configured ? (cmds.suites ?? []) : cmds.test ? [{ kind: 'unit' as CheckKind, command: cmds.test }] : [];
  for (const s of suites) plan.push({ label: s.kind === 'unit' && !configured ? 'test' : s.kind, command: s.command, policed: configured, ...(suiteTimeoutMs(s) ? { timeoutMs: suiteTimeoutMs(s) } : {}), ...(s.kind === 'e2e' && s.scope ? { scope: s.scope } : {}) });
  if (suites.length === 0 && configured) skipped.push('tests: none configured in setup, skipped');
  const inspectEnv = fsInspectEnv(root);
  const ran: string[] = [];
  const summary: string[] = [];
  const unverified: string[] = [];
  const alreadyFailing: { command: string; how: string }[] = [];
  for (const step of plan) {
    const settled = step.label !== 'typecheck' && step.label !== 'lint' ? opts.skipSuites?.get(step.command) : undefined;
    if (settled === 'passed') {
      summary.push(`${step.label} \`${step.command}\`${at}: passed in the Tests step on this same change`);
      continue;
    }
    if (settled === 'not-covered') {
      skipped.push(`${step.label} \`${step.command}\`${at}: not run, the change touches no file a test suite runs (CI, docs)`);
      continue;
    }
    if (settled === 'unavailable') {
      skipped.push(`${step.label} \`${step.command}\`${at}: could not run here; you chose to go on without it (not verified)`);
      continue;
    }
    const failedBefore = step.label !== 'typecheck' && step.label !== 'lint' ? opts.failedSuites?.get(step.command) : undefined;
    if (failedBefore !== undefined) {
      const detail = `The ${step.label} command \`${step.command}\`${at} failed in the Tests step on this same change (not run again):\n${failedBefore}`;
      opts.trace?.(`[jobs-devagent] pipeline ${step.label}: \`${step.command}\` failed in Tests on this same change; not run again`);
      return { ok: false, ran, summary, skipped, failure: { label: step.label, command: step.command, detail }, text: detail };
    }
    const unsafe = commandRefusal(step.command, inspectEnv);
    if (unsafe) {
      skipped.push(`${step.label} \`${step.command}\`: refused (${unsafe})`);
      unverified.push(`${step.label} \`${step.command}\`${at} was refused, so it did not run`);
      opts.trace?.(`[jobs-devagent] pipeline ${step.label}: \`${step.command}\` refused: ${unsafe}`);
      continue;
    }
    if (step.policed) {
      const why = checkCommandRefusal(step.command);
      if (why) {
        skipped.push(`${step.label} \`${step.command}\`: refused (${why})`);
        unverified.push(`${step.label} \`${step.command}\`${at} was refused, so it did not run`);
        continue;
      }
    }
    opts.trace?.(`[jobs-devagent] pipeline ${step.label}: ${step.command}${opts.at ? ` (${opts.at})` : ''}`);
    const typecheck = step.label === 'typecheck' && opts.changed !== undefined;
    const testing = step.label !== 'typecheck' && step.label !== 'lint';
    // A test run that updates snapshots (`jest -u`) passes whatever the snapshots say: said, so nobody trusts it for that.
    const updating = testing ? updatesSnapshots(step.command, pkg) : undefined;
    // An E2E suite with a scope runs only the scenarios the change touches (e2eScope.ts)
    const scoped = step.scope && opts.changed ? await scopedE2e(step.scope, opts.changed, opts.ticketKey, scopePorts(root, gitSync)) : undefined;
    const narrowed = scoped && !checkCommandRefusal(scoped.command) && !commandRefusal(scoped.command, inspectEnv) ? scoped : undefined;
    if (narrowed) opts.trace?.(`[jobs-devagent] pipeline e2e${at}: only the scenarios of ${narrowed.why}: \`${narrowed.command}\``);
    // A run that would update snapshots runs without the update when it can, so a snapshot mismatch fails it and no snapshot file is rewritten
    const plain = narrowed ? narrowed.command : updating ? withoutSnapshotUpdate(step.command, pkg, pm) : undefined;
    if (plain) {
      opts.trace?.(`[jobs-devagent] pipeline ${step.label}: \`${step.command}\` ${updating}; running \`${plain}\` instead, so snapshots are checked, not rewritten`);
    } else if (updating) {
      opts.trace?.(`[jobs-devagent] pipeline ${step.label}: \`${step.command}\` ${updating}: a snapshot mismatch cannot fail it`);
      summary.push(`${step.label} \`${step.command}\`${at} ${updating}, so a snapshot mismatch cannot fail it (J.O.B.S puts back the snapshot files it rewrites)`);
    }
    // Tests keep more of their output, so the failing suite's own error is still there when the summary scrolls it away.
    const full = testing ? fullRunOf(plain ?? step.command, pkg) ?? plain : undefined;
    if (full) opts.trace?.(`[jobs-devagent] pipeline ${step.label}: \`${step.command}\` runs only the tests of uncommitted files; running \`${full}\``);
    const limit = step.timeoutMs ?? timeoutMs;
    const r = await runner.run(full ?? step.command, root, limit, typecheck ? MAX_TYPECHECK_OUTPUT : testing ? MAX_TEST_OUTPUT : MAX_CHECK_OUTPUT);
    // Said as what it is
    if (r.stopped || r.missingCwd) {
      const detail = r.stopped ? `The ${step.label} command \`${step.command}\`${at} was stopped by the kill switch (not a failure of the change).` : `The worktree folder${at} is missing (${root}): the ${step.label} command could not run. Rewind to Development to recreate it.`;
      return { ok: false, ran, summary, skipped, failure: { label: r.stopped ? 'stopped' : 'worktree', command: step.command, detail }, text: detail };
    }
    // A typecheck fails the change for the errors it ADDS to the base (merge-base with the default branch), wherever they are.
    // Only when the base cannot be typechecked is the old rule used (errors in the touched files), and then the result is "not verified".
    if (typecheck && r.code !== 0 && !r.timedOut) {
      const at0 = repoPrefix(gitSync, root);
      const head = parseTypeErrors(r.output, at0?.prefix ?? '');
      if (head.length > 0) {
        const cache = opts.baseCache ?? new Map<string, Promise<BaseTypecheck>>();
        const cacheKey = `${at0?.top ?? root}\n${step.command}`;
        let pending = cache.get(cacheKey);
        if (!pending) {
          pending = typecheckBase(gitSync, root, step.command, (c, cwd) => runner.run(c, cwd, timeoutMs, MAX_TYPECHECK_OUTPUT));
          cache.set(cacheKey, pending);
        }
        const base = await pending;
        if ('errors' in base) {
          const { added, existing } = newErrors(head, base.errors);
          if (added.length === 0) {
            opts.trace?.(`[jobs-devagent] pipeline typecheck: ${existing} error(s), all already on the base: no new error`);
            ran.push(step.command);
            summary.push(`typecheck \`${step.command}\`${at}: no new error against the base (${existing} already there, not counted)`);
            continue;
          }
          const detail = `The typecheck \`${step.command}\`${at} found ${added.length} new error(s) this change adds against the base branch${existing ? ` (and ${existing} already on the base, not counted)` : ''}:\n${tailOf(added.map((e) => e.raw).join('\n'))}`;
          return { ok: false, ran, summary, skipped, failure: { label: step.label, command: step.command, detail }, text: detail };
        }
        const sorted: TypeSortResult = touchedErrors(head, opts.changed!)!;
        const why = `not verified against the base branch (${base.unavailable}); only errors in the changed files were counted`;
        if (sorted.mine.length === 0) {
          opts.trace?.(`[jobs-devagent] pipeline typecheck: ${sorted.others} error(s), all in files this change does not touch; ${why}`);
          ran.push(step.command);
          summary.push(`typecheck \`${step.command}\`${at}: no error in the changed files (${sorted.others} already elsewhere in the repository, not counted); ${why}`);
          unverified.push(`the typecheck${at} is ${why}`);
          continue;
        }
        const detail = `The typecheck \`${step.command}\`${at} found ${sorted.mine.length} error(s) in the files this change touched${sorted.others ? ` (and ${sorted.others} already elsewhere, not counted)` : ''}:\n${tailOf(sorted.mine.join('\n'))}`;
        return { ok: false, ran, summary, skipped, failure: { label: step.label, command: step.command, detail }, text: detail };
      }
    }
    if (testing && r.code !== 0 && !r.timedOut && onlyObsoleteSnapshots(r.output)) {
      ran.push(full ?? step.command);
      summary.push(`${step.label} \`${full ?? step.command}\`${at}: every test passed; it exited ${r.code} only because of obsolete snapshot files (a warning, not a failure of the change)`);
      continue;
    }
    // A failing suite whose every failing test also fails on the base branch adds no failure
    if (testing && opts.baseline && step.label !== 'e2e' && r.code !== 0 && !r.timedOut) {
      const v = await judgeAgainstBase(gitSync, root, full ?? step.command, r.output, (c, cwd) => runner.run(c, cwd, limit, MAX_TEST_OUTPUT), opts.ticketText);
      opts.trace?.(`[jobs-devagent] pipeline ${step.label}: ${baselineLine(v)}`);
      if (v.kind === 'inherited') {
        ran.push(full ?? step.command);
        alreadyFailing.push({ command: full ?? step.command, how: `no new failure (${v.existing.length} test(s) fail, all of them on the base branch too)` });
        summary.push(`${step.label} \`${full ?? step.command}\`${at}: passed against the base branch (${baselineLine(v)})`);
        continue;
      }
      if (v.kind === 'new') {
        const detail = `The ${step.label} command \`${step.command}\`${at} exited with code ${r.code}: ${baselineLine(v, 30)}.\n${failureOf(r.output)}`;
        return { ok: false, ran, summary, skipped, failure: { label: step.label, command: step.command, detail }, text: detail };
      }
    }
    // a check that could not run here (a missing tool or install, the time limit) says nothing about the change: not verified, never its failure
    if (r.code !== 0 || r.timedOut) {
      const why = r.timedOut
        ? `did not finish within ${Math.round(limit / 1000)} s (the limit is the \`timeout.checks.ms\` tunable${testing ? ", or the suite's `timeoutSeconds` in jobs.checks.repos" : ''})`
        : (installMissing(root, r.output) ?? (await unavailableReason(r.output, r.code, programOfCommand(step.command), systemProbe)));
      if (why) {
        const said = `${step.label} \`${step.command}\`${at} could not run: ${why}`;
        opts.trace?.(`[jobs-devagent] pipeline ${said}; going on, not verified`);
        skipped.push(said);
        unverified.push(said);
        continue;
      }
    }
    if (r.code !== 0) {
      const detail = `The ${step.label} command \`${step.command}\`${at} exited with code ${r.code}.
${testing ? failureOf(r.output) : tailOf(r.output)}`;
      return { ok: false, ran, summary, skipped, failure: { label: step.label, command: step.command, detail }, text: detail };
    }
    // Exit 0 with no test run is not a pass: said, and the change is not verified for it
    if (testing && ranNoTests(r.output)) {
      skipped.push(`${step.label} \`${full ?? step.command}\`${at}: ran no test at all, so it proves nothing`);
      unverified.push(`${step.label} \`${full ?? step.command}\`${at} ran no test`);
      continue;
    }
    ran.push(full ?? step.command);
    summary.push(`${step.label} \`${full ?? step.command}\`${at}: passed`);
  }
  const text = [...summary, ...skipped].join('; ') || 'no checks configured';
  return { ok: true, ran, summary, skipped, text, ...(unverified.length ? { unverified: unverified.join('; ') } : {}), ...(alreadyFailing.length ? { alreadyFailing } : {}) };
}

/** A TypeScript compiler's errors split by whether their file is one the change touched (the fallback rule, used only when the base cannot be typechecked).
 * `prefix` is `git rev-parse --show-prefix` of the folder tsc ran in, so its relative paths are made repo-root relative first; file-less `error TSnnnn` lines count as the change's.
 * Undefined when the output holds no such error (another kind of failure: it fails as before). */
export function sortTypeErrors(output: string, changed: readonly string[], prefix = ''): { mine: string[]; others: number } | undefined {
  return touchedErrors(parseTypeErrors(output, prefix), changed);
}

/** The LAST fallback, used only when Stage A's ladder (acceptance/assemble.ts) is not reachable: one criterion, the
 * ticket's own request. The criteria themselves come from the ladder, never from a parser of its own. */
export function fallbackAcceptance(title: string): string[] {
  return [`ACC-1: ${title.replace(/\s+/g, ' ').trim()} (the ticket's own request)`];
}

/** Output kept for a test command: the failing suites' own errors are often far above the run's summary. */
export const MAX_TEST_OUTPUT = 400_000;

const LINTERS = /\b(eslint|biome|stylelint|prettier|oxlint|xo|standard|tslint|ruff|flake8|pylint|rubocop|golangci-lint|ktlint|detekt|swiftlint|clippy|phpcs|phpstan)\b/;
const TYPECHECKERS = /\b(tsc|vue-tsc|svelte-check|mypy|pyright|flow|typecheck|type-check|check-types)\b/;

/** The command (or the package script it runs) is a linter and no typecheck. */
export function isLintCommand(command: string, pkg?: PackageScripts): boolean {
  const name = pkg ? scriptOf(command, pkg) : undefined;
  const body = `${command} ${name ? (pkg!.scripts[name] ?? '') : ''}`;
  return LINTERS.test(body) && !TYPECHECKERS.test(body);
}

/**
 * the
 * same command made to run the whole suite (`--onlyChanged=false` after it, which Jest honours over an earlier `-o`), or undefined when it is not that.
 */
export function fullRunOf(command: string, pkg?: PackageScripts): string | undefined {
  const name = pkg ? scriptOf(command, pkg) : undefined;
  const body = `${command} ${name ? (pkg!.scripts[name] ?? '') : ''}`;
  return /\bjest\b/.test(body) && /(^|\s)(-o|--onlyChanged)(\s|=true|$)/.test(body) && !/--onlyChanged=false/.test(command) ? `${command} --onlyChanged=false` : undefined;
}

/** A run that exited 0 without running a single test (Jest, Vitest, Mocha, pytest, go, cargo): never a pass. */
export function ranNoTests(output: string): boolean {
  return /No tests found(?:, exiting with code| related to files changed)|Test Suites:\s+0 (?:of|total)|Tests:\s+0 total|No test files found|\b0 passing\b|collected 0 items|no tests to run|running 0 tests|Ran 0 tests/i.test(output);
}

/**
 * A Jest run whose tests and suites all passed and whose only complaint is obsolete snapshot files (`--ci` turns those into exit 1).
 * Any failed test, failed suite or written/updated snapshot mismatch keeps it a failure.
 */
export function onlyObsoleteSnapshots(output: string): boolean {
  if (!/snapshot files? obsolete|obsolete snapshot/i.test(output)) return false;
  const tests = /Tests:\s+([^\n]*)\d+ total/.exec(output)?.[0];
  const suites = /Test Suites:\s+([^\n]*)\d+ total/.exec(output)?.[0];
  if (!tests || !suites) return false;
  return !/failed/.test(tests) && !/failed/.test(suites) && !/snapshots?\s+failed/i.test(output);
}

/** A suite's own limit (`timeoutSeconds` in jobs.checks.repos), in ms, or undefined for the global one. */
export function suiteTimeoutMs(s: Pick<SuiteConfig, 'timeoutSeconds'>): number | undefined {
  const t = s.timeoutSeconds;
  return typeof t === 'number' && Number.isFinite(t) && t >= 10 ? Math.min(Math.round(t), 24 * 3600) * 1000 : undefined;
}

const SNAPSHOT_UPDATE = /(^|\s)(-u|--updateSnapshot|--update-snapshots?|--updateSnapshots?)(\s|=|$)/;

const SNAPSHOT_FLAG_TOKEN = /^(-u|--updateSnapshot|--update-snapshots?|--updateSnapshots?|--updateSnapshot=true|-u=true)$/;
const SHELL_OPS = /&&|\|\||[|;<>`$]/;

/**
 * The same test run WITHOUT the snapshot update. A command that passes the flag itself drops it; a package script whose body is one plain Jest or Vitest
 * call is run through the package manager's exec with the flag dropped and the rest kept (plus any argument the command added). Undefined: the command
 * updates no snapshot, or its script is not that simple (it runs as configured, and the snapshot files it rewrites are put back afterwards).
 */
export function withoutSnapshotUpdate(command: string, pkg: PackageScripts | undefined, pm = 'npm'): string | undefined {
  const words = command.trim().split(/\s+/);
  if (words.some((w) => SNAPSHOT_FLAG_TOKEN.test(w))) return words.filter((w) => !SNAPSHOT_FLAG_TOKEN.test(w)).join(' ');
  const name = pkg ? scriptOf(command, pkg) : undefined;
  const body = name ? pkg!.scripts[name]?.trim() : undefined;
  if (!name || !body || SHELL_OPS.test(body)) return undefined;
  const bodyWords = body.split(/\s+/);
  if (!bodyWords.some((w) => SNAPSHOT_FLAG_TOKEN.test(w))) return undefined;
  const env: string[] = [];
  while (bodyWords.length && /^[A-Za-z_]\w*=\S*$/.test(bodyWords[0]!)) env.push(bodyWords.shift()!);
  if (!/^(jest|vitest)$/.test(bodyWords[0] ?? '')) return undefined;
  // what the command passes after the script name (`yarn test:ci --maxWorkers=2`, `npm run test:ci -- --maxWorkers=2`)
  const at = words.indexOf(name);
  const extra = (at >= 0 ? words.slice(at + 1) : []).filter((w) => w !== '--');
  const exec = pm === 'yarn' ? 'yarn' : pm === 'pnpm' ? 'pnpm exec' : pm === 'bun' ? 'bunx' : 'npx --no-install';
  return [...env, exec, ...bodyWords.filter((w) => !SNAPSHOT_FLAG_TOKEN.test(w)), ...extra].join(' ');
}

/** The package manager a checkout uses, from its lockfile. */
export async function packageManagerOf(root: string): Promise<string> {
  const has = (f: string): Promise<boolean> => fsp.access(join(root, f)).then(() => true, () => false);
  return (await has('pnpm-lock.yaml')) ? 'pnpm' : (await has('yarn.lock')) ? 'yarn' : (await has('bun.lockb')) ? 'bun' : 'npm';
}

/** Why the test command updates snapshots (`its script 'test:ci' passes -u`), or undefined. */
export function updatesSnapshots(command: string, pkg?: PackageScripts): string | undefined {
  if (SNAPSHOT_UPDATE.test(command)) return 'updates snapshots';
  const name = pkg ? scriptOf(command, pkg) : undefined;
  const body = name ? pkg!.scripts[name] : undefined;
  const flag = body ? SNAPSHOT_UPDATE.exec(body)?.[2] : undefined;
  return flag ? `runs the script '${name}', which passes ${flag}` : undefined;
}

const FAILURE_LINE = /^\s*(FAIL\b|●|✕|✗|×|\d+\) |not ok\b|--- FAIL|FAILED\b|Error:|AssertionError|TypeError|ReferenceError|SyntaxError|Cannot find module|Traceback|E\s{2,}|panicked at|error\[|error TS\d+)/;

/**
 * A failing test run, as the
 * writer needs it. The blocks that start at a failure line (`FAIL src/a.spec.ts`, `● suite › test`, an assertion, a missing module) with what
 * follows each, then the run's closing summary; the tail alone when no failure line is found.
 */
export function failureOf(output: string, max = 6000): string {
  const lines = output.split(/\r?\n/);
  const picked = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if (!FAILURE_LINE.test(lines[i]!)) continue;
    for (let k = i; k < Math.min(lines.length, i + 30); k++) {
      if (k > i && /^\s*(PASS\b|ok\b|✓|✔)/.test(lines[k]!)) break;
      picked.add(k);
    }
  }
  if (picked.size === 0) return tailOf(output, Math.min(max, 3000));
  const summary = tailOf(output, 800);
  let out = '';
  let last = -2;
  for (const i of [...picked].sort((a, b) => a - b)) {
    const line = `${i !== last + 1 && out ? '...\n' : ''}${lines[i]}\n`;
    if (out.length + line.length > max - summary.length - 40) {
      out += '... (more failures not shown)\n';
      break;
    }
    out += line;
    last = i;
  }
  return `${out.trimEnd()}\n\nThe end of the run:\n${summary}`;
}

/** The last `max` characters of command output, cut at a line. */
export function tailOf(output: string, max = 3000): string {
  const t = output.trim();
  if (t.length <= max) return t;
  const cut = t.slice(-max);
  return `...${cut.slice(cut.indexOf('\n') + 1)}`;
}

/** A short read-only probe of this machine (is a tool installed, is a device up). Lives here because this file owns running programs (the guard's owner list). Never throws. */
export const probeRun = (file: string, args: string[], cwd?: string): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: 8000, windowsHide: true, maxBuffer: 8 << 20, ...(cwd ? { cwd } : {}) }, (err, stdout) => resolve({ ok: !err, out: String(stdout ?? '') }));
    } catch {
      resolve({ ok: false, out: '' });
    }
  });
