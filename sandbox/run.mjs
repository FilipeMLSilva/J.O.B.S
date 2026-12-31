#!/usr/bin/env node
// The Stage G runner: `node sandbox/run.mjs [<id>...|--all] [--keep] [--fast]`.
// For each scenario it builds a throwaway world (temp home, a seed repo that is a REAL git repo with a bare
// origin and real hooks, J.O.B.S config), puts the stand-ins first on PATH, runs the REAL headless CLI (which
// spawns the REAL sidecar), answers `[jobs-approval]` prompts on stdin from approvals.json (the path a person
// uses; there is no auto-approve), evaluates expect.json and writes a Markdown report.
// Exit code 0 only when every assertion in every selected non-pending scenario passed. A scenario whose scenario.json
// carries `"pending": "<why>"` is waiting on a decision: it is reported as PENDING, never PASS, it does not count
// towards the exit code, and --fast skips it.
import '../scripts/use-data-tmp.mjs'; // JOBS_DATA_DIR (opt-in): temp root moves to $JOBS_DATA_DIR/tmp; unset: unchanged
import { keepTmp } from '../scripts/test-tmp-sweep.mjs';
import { startGhRelay } from './lib/ghRelay.mjs';
import { startJiraRest } from './lib/jiraRest.mjs';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJournal, record } from './lib/journal.mjs';

const SANDBOX = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SANDBOX, '..');
const WIN = process.platform === 'win32';
const EXE = WIN ? '.exe' : '';

// ---------------------------------------------------------------------------------------------- bootstrap

/** The compiled launchers (Windows) or shebang scripts (macOS/Linux), cached by a hash of what they depend on. */
export function ensureLaunchers() {
  const bin = path.join(SANDBOX, 'bin');
  const names = ['copilot', 'gh'];
  if (!WIN) {
    for (const n of names) {
      const f = path.join(bin, n);
      const body = `#!/bin/sh\nexec "\${JOBS_SANDBOX_NODE:-node}" "$(dirname "$0")/${n}.mjs" "$@"\n`;
      if (!fs.existsSync(f) || fs.readFileSync(f, 'utf8') !== body) fs.writeFileSync(f, body);
      fs.chmodSync(f, 0o755);
    }
    return { built: false, note: 'shebang scripts' };
  }
  const src = path.join(SANDBOX, 'lib', 'launcher.rs');
  const hash = crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex').slice(0, 16);
  const stamp = path.join(bin, '.launcher.hash');
  const cached = fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === hash && names.every((n) => fs.existsSync(path.join(bin, n + '.exe')));
  if (cached) return { built: false, note: 'launcher cached' };
  const first = path.join(bin, names[0] + '.exe');
  const r = spawnSync('rustc', ['-O', '-o', first, src], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`could not compile the launcher with rustc:\n${r.stderr || r.error}`);
  for (const n of names.slice(1)) fs.copyFileSync(first, path.join(bin, n + '.exe'));
  fs.writeFileSync(stamp, hash);
  return { built: true, note: 'launcher compiled' };
}

export function sidecarPath() {
  const targetDir = process.env.CARGO_TARGET_DIR ? path.resolve(process.env.CARGO_TARGET_DIR) : path.join(ROOT, 'target');
  const exe = path.join(targetDir, 'debug', 'jobs-core' + EXE);
  if (fs.existsSync(exe)) return exe;
  process.stderr.write('sandbox: building the sidecar (cargo build -p jobs-core)...\n');
  const r = spawnSync('cargo', ['build', '-p', 'jobs-core'], { cwd: ROOT, stdio: 'inherit' });
  if (r.status !== 0 || !fs.existsSync(exe)) throw new Error('cargo build -p jobs-core failed; the sandbox needs a real sidecar');
  return exe;
}

// ---------------------------------------------------------------------------------------------- the world

const git = (cwd, args, env = {}) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
const tryGit = (cwd, args) => {
  try {
    return git(cwd, args).trim();
  } catch (e) {
    return `ERR: ${String(e.stderr || e.message).trim()}`;
  }
};
const fwd = (p) => p.replace(/\\/g, '/');

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (e.isDirectory()) copyDir(a, b);
    else fs.copyFileSync(a, b);
  }
}

const readJson = (f, dflt) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : dflt);

/** Variables a scenario never inherits from the shell (J19): tracker tokens and any JOBS_* setting. */
function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(JIRA_|CONFLUENCE_|ATLASSIAN_|JOBS_|GH_TOKEN|GITHUB_TOKEN|GH_HOST|GH_ENTERPRISE)/.test(k)) delete env[k];
  }
  return env;
}

function buildWorld(id, dir, sc) {
  const w = {
    dir,
    home: path.join(dir, 'home'),
    repo: path.join(dir, 'work', sc.repoName),
    origin: path.join(dir, 'origin.git'),
    storage: path.join(dir, 'storage'),
    state: path.join(dir, 'state'),
    journal: path.join(dir, 'journal.jsonl'),
  };
  for (const d of [w.home, path.dirname(w.repo), w.storage, w.state]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(w.journal, '');
  const gcfg = path.join(w.home, '.gitconfig');
  fs.writeFileSync(gcfg, '[user]\n\tname = Sandbox Dev\n\temail = dev@example.test\n[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n');
  w.gitEnv = { HOME: w.home, USERPROFILE: w.home, GIT_CONFIG_GLOBAL: gcfg, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };

  // An exposed folder the scenario ships (`expose/`): copied to <home>/.copilot/jobs, loaded because the config names the home.
  const exposed = path.join(sc.dir, 'expose');
  if (fs.existsSync(exposed)) copyDir(exposed, path.join(w.home, '.copilot', 'jobs'));

  const seed = path.join(sc.dir, 'repo');
  if (fs.existsSync(seed)) copyDir(seed, w.repo);
  else fs.mkdirSync(w.repo, { recursive: true });
  const g = (args, cwd = w.repo) => git(cwd, args, w.gitEnv);
  g(['init', '-q', '-b', 'main']);
  g(['add', '-A']);
  g(['commit', '-q', '-m', 'ABC-1 initial seed']);
  git(dir, ['init', '-q', '--bare', '-b', 'main', w.origin], w.gitEnv);
  g(['remote', 'add', 'origin', fwd(w.origin)]);
  g(['push', '-q', '-u', 'origin', 'main']);
  g(['remote', 'set-head', 'origin', 'main']);
  g(['fetch', '-q', 'origin']);
  w.baseSha = g(['rev-parse', 'HEAD']).trim();

  if (sc.hooks !== false) {
    const hooks = path.join(w.repo, '.git', 'hooks');
    for (const name of ['pre-commit', 'commit-msg', 'pre-push']) {
      const body = `#!/bin/sh\nexec "\${JOBS_SANDBOX_NODE:-node}" "${fwd(path.join(SANDBOX, 'hooks', 'hook.mjs'))}" ${name} "$@"\n`;
      fs.writeFileSync(path.join(hooks, name), body, { mode: 0o755 });
    }
  }
  if (sc.branch && sc.branch !== 'main') g(['switch', '-q', '-c', sc.branch]);
  return w;
}

function writeConfig(w, sc, sidecar) {
  const mcp = {
    servers: {
      atlassian: {
        type: 'stdio',
        command: 'uvx',
        args: ['mcp-atlassian'],
        env: {
          JIRA_URL: 'https://jira.example.test/jira',
          CONFLUENCE_URL: 'https://confluence.example.test',
          JIRA_PERSONAL_TOKEN: '${input:atlassian-token}',
          CONFLUENCE_PERSONAL_TOKEN: '${input:atlassian-confluence-token}',
        },
      },
    },
    inputs: [
      { id: 'atlassian-token', type: 'promptString', password: true, description: 'Jira personal access token' },
      { id: 'atlassian-confluence-token', type: 'promptString', password: true, description: 'Confluence personal access token' },
    ],
  };
  fs.writeFileSync(path.join(w.storage, 'mcp.json'), JSON.stringify(mcp, null, 2));
  const cfg = {
    'jobs.headless.storagePath': w.storage,
    // `"workspace": "parent"` (C1): the workspace folder is the PARENT of the checkouts and is not a repo itself (the macOS field set-up).
    'jobs.headless.workspaceRoot': sc.workspace === 'parent' ? path.dirname(w.repo) : w.repo,
    'jobs.headless.sidecar': sidecar,
    'jobs.headless.mode': 'dev',
    'jobs.headless.copilotCommand': 'copilot',
    'jobs.repo': sc.slug,
    'jobs.routing.repos': [{ name: sc.slug, path: w.repo }],
    'jobs.dev.codeWrittenBy': 'local',
    ...(fs.existsSync(path.join(w.home, '.copilot', 'jobs')) ? { 'jobs.headless.exposeHome': w.home } : {}),
    ...sc.config,
  };
  const file = path.join(w.dir, 'jobs-config.json');
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  return file;
}

// ---------------------------------------------------------------------------------------------- running a step

/** Kills a process and everything it started: `taskkill /T` on Windows, the whole process group elsewhere (children are spawned `detached`). */
function killTree(child) {
  if (!child.pid) return;
  if (WIN) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}

/** The hard limit of one scenario, in seconds: `timeoutSec` in scenario.json, else 120, else 600 for a `slow` scenario. */
export function scenarioLimitSec(def) {
  if (typeof def?.timeoutSec === 'number' && def.timeoutSec > 0) return def.timeoutSec;
  return def?.slow ? 600 : 120;
}

const APPROVAL_END = /^\[jobs-approval\] .*\? type y and Enter/;

/** Runs one headless CLI invocation, answering approval prompts from the scenario's list. */
function runStep(step, ctx) {
  return new Promise((resolve) => {
    const started = Date.now();
    const argv = [path.join(SANDBOX, 'lib', 'jobs-entry.mjs'), '--config', ctx.configFile, ...step.argv.map((a) => a.replace('{KEY}', ctx.sc.key).replace('{JIRA_ORIGIN}', ctx.env.JOBS_JIRA_ORIGIN ?? ''))];
    const child = spawn(process.execPath, argv, { cwd: ctx.w.repo, env: ctx.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: !WIN });
    // `alongside`: a second CLI mode started next to this step (H03: the toast storm). Its stdin is closed when the step
    // ends, which is its cue to print its summary; that output is appended to this step's stdout.
    let side;
    let sideOut = '';
    let sideClosed; // resolves when the side process is gone, even if that happens before the step ends (H16's answerer does)
    if (step.alongside) {
      side = spawn(process.execPath, [path.join(SANDBOX, 'lib', 'jobs-entry.mjs'), '--config', ctx.configFile, ...step.alongside], { cwd: ctx.w.repo, env: ctx.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: !WIN });
      side.stdin.on('error', () => {});
      sideClosed = new Promise((r) => side.on('close', r));
      side.stdout.on('data', (c) => (sideOut += c));
      side.stderr.on('data', (c) => (sideOut += c));
    }
    let stdout = '';
    let stderr = '';
    let buf = '';
    let block = [];
    let killed = false;
    // Two clocks: the step's own limit, and what is left of the whole scenario's hard limit. Whichever is shorter fires first.
    const timeoutMs = step.timeoutMs ?? ctx.sc.timeoutMs ?? 150000;
    const left = Math.max(0, ctx.deadline - Date.now());
    const scenarioFirst = left <= timeoutMs;
    const timer = setTimeout(() => {
      killed = scenarioFirst ? 'scenario-timeout' : 'timeout';
      killTree(child);
      if (side) killTree(side);
    }, Math.min(timeoutMs, left));
    ctx.live.add(child);
    if (side) ctx.live.add(side);
    const killRe = step.killWhen ? new RegExp(step.killWhen, 'i') : undefined;
    child.stdin.on('error', () => {});
    // The CLI prints its result as the last thing it does. A person at a terminal leaves stdin open; if the process
    // is still alive 3 s later it lingers (recorded as a finding), and then stdin is closed (Ctrl+D) so the run can end.
    let lingered = false;
    let resultTimer;
    child.stdout.on('data', (c) => {
      stdout += c;
      clearTimeout(resultTimer);
      resultTimer = setTimeout(() => {
        lingered = true;
        child.stdin.end();
        setTimeout(() => {
          if (!killed) {
            killed = 'stuck-after-eof';
            killTree(child);
          }
        }, 10000).unref();
      }, 3000);
    });
    child.stderr.on('data', (c) => {
      const text = String(c);
      stderr += text;
      buf += text;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (killRe && !killed && killRe.test(line)) {
          killed = 'killWhen';
          killTree(child);
        }
        if (line.startsWith('[jobs-approval]') && !/^\[jobs-approval\] (approved|declined)$/.test(line)) {
          block.push(line.replace('[jobs-approval] ', '').trim());
          if (APPROVAL_END.test(line)) {
            const promptText = block.join('\n');
            block = [];
            const answer = ctx.answer(promptText);
            if (!killed) child.stdin.write(answer + '\n');
          }
        }
      }
    });
    // After a kill, a process tree that still holds the pipes open must not hold the runner too.
    let finished = false;
    const finish = (code) => {
      if (finished) return;
      finished = true;
      ctx.live.delete(child);
      resolve({ argv: step.argv, exit: code, stdout, stderr, killed, lingered, ms: Date.now() - started });
    };
    const guard = setInterval(() => {
      if (killed === 'timeout' || killed === 'scenario-timeout') {
        clearInterval(guard);
        setTimeout(() => finish(null), 5000).unref();
      }
    }, 500);
    guard.unref();
    child.on('close', async (code) => {
      clearInterval(guard);
      clearTimeout(timer);
      clearTimeout(resultTimer);
      if (side) {
        side.stdin.end();
        const sideTimer = setTimeout(() => killTree(side), 15000);
        await sideClosed;
        clearTimeout(sideTimer);
        ctx.live.delete(side);
        stdout += `
${sideOut}`;
      }
      finish(code);
    });
  });
}

// ---------------------------------------------------------------------------------------------- assertions

function entryMatches(e, where) {
  const joined = (e.argv ?? []).join(' ');
  for (const [k, v] of Object.entries(where)) {
    if (k === 'argvHas') {
      if (!v.every((x) => (e.argv ?? []).some((a) => a === x || a.startsWith(x)))) return false;
    } else if (k === 'argvLacks') {
      if (v.some((x) => (e.argv ?? []).includes(x))) return false;
    } else if (k === 'argvMatch') {
      if (!new RegExp(v, 'i').test(joined)) return false;
    } else if (k === 'answerLenMin') {
      if (!(e.answerLen >= v)) return false;
    } else if (k === 'has') {
      if (!v.every((f) => e[f] !== undefined)) return false;
    } else if (k === 'findingMatch') {
      if (!new RegExp(v, 'i').test(e.finding ?? '')) return false;
    } else if (v !== null && typeof v === 'object' && 're' in v) {
      if (!new RegExp(v.re, 'i').test(String(e[k] ?? ''))) return false;
    } else if (e[k] !== v) return false;
  }
  return true;
}

const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

function evaluate(a, c) {
  const joinAll = (key) => c.steps.map((x) => x[key]).join('\n');
  const step = a.step === 'all' ? { exit: c.steps.at(-1).exit, killed: false, stdout: joinAll('stdout'), stderr: joinAll('stderr') } : c.steps[a.step ?? c.steps.length - 1];
  const out = (pass, evidence) => ({ name: a.name, pass, evidence });
  switch (a.type) {
    case 'exit': {
      const ok = a.in ? a.in.includes(step.exit) : step.exit === a.equals;
      return out(ok, `exit code ${step.exit}${step.killed ? ` (killed: ${step.killed})` : ''}`);
    }
    case 'output': {
      const text = a.stream === 'stdout' ? step.stdout : a.stream === 'stderr' ? step.stderr : step.stdout + '\n' + step.stderr;
      if (a.matches) {
        const m = new RegExp(a.matches, 'i').exec(text);
        return out(!!m, m ? `matched "${m[0].slice(0, 120)}"` : `no match in ${a.stream ?? 'both'}; tail: ${text.trim().split(/\r?\n/).slice(-4).join(' | ').slice(0, 300)}`);
      }
      const m = new RegExp(a.notMatches, 'i').exec(text);
      return out(!m, m ? `found forbidden "${m[0].slice(0, 120)}"` : 'not present');
    }
    case 'journal': {
      const hits = c.journal.filter((e) => entryMatches(e, a.where));
      const min = a.min ?? 1;
      const ok = hits.length >= min && (a.max === undefined || hits.length <= a.max);
      const ex = hits[0] ? ` e.g. ${JSON.stringify(trimEntry(hits[0]))}` : '';
      return out(ok, `${count(hits.length, 'journal line')} match${hits.length === 1 ? 'es' : ''} (need ${min}${a.max !== undefined ? ` to ${a.max}` : '+'})${ex}`);
    }
    case 'order': {
      let at = -1;
      const found = [];
      for (const w of a.of) {
        const i = c.journal.findIndex((e, idx) => idx > at && entryMatches(e, w));
        if (i < 0) return out(false, `no journal line for ${JSON.stringify(w)} after position ${at} (found in order: ${found.join(', ') || 'none'})`);
        at = i;
        found.push(i);
      }
      return out(true, `in order at journal positions ${found.join(', ')}`);
    }
    case 'git': {
      const w = { ...c.w, repo: repoOf(c.w, a) };
      switch (a.check) {
        case 'branch': {
          const b = tryGit(w.repo, ['symbolic-ref', '--short', '-q', 'HEAD']);
          return out(new RegExp(a.matches).test(b), `HEAD is on '${b}'`);
        }
        case 'subjects': {
          const s = tryGit(w.repo, ['log', '--format=%s', `${w.baseSha}..HEAD`]).split(/\r?\n/).filter(Boolean);
          const re = new RegExp(a.matches);
          const ok = a.none ? s.length === 0 : s.length >= (a.min ?? 1) && s.every((x) => re.test(x));
          return out(ok, `commits since the seed: ${s.length ? s.map((x) => `"${x}"`).join(', ') : 'none'}`);
        }
        case 'refEquals': {
          const at = (r) => (r === '@seed' ? w.baseSha : tryGit(w.repo, ['rev-parse', r]));
          const x = at(a.a);
          const y = at(a.b);
          return out(x === y && !x.startsWith('ERR'), `${a.a} is ${x.slice(0, 8)}, ${a.b} is ${y.slice(0, 8)}`);
        }
        case 'isAncestor': {
          const sha = tryGit(w.repo, ['rev-parse', a.ancestor]);
          let ok = true;
          try {
            git(w.repo, ['merge-base', '--is-ancestor', a.ancestor, a.of]);
          } catch {
            ok = false;
          }
          return out(ok, `${a.ancestor} (${sha.slice(0, 8)}) ${ok ? 'is' : 'is NOT'} an ancestor of ${a.of}`);
        }
        case 'treeClean': {
          const st = tryGit(w.repo, ['status', '--porcelain', '-uall']);
          return out(st === '', st === '' ? 'working tree clean' : `uncommitted: ${st.replace(/\r?\n/g, ' | ')}`);
        }
        case 'dirty': {
          const st = tryGit(w.repo, ['status', '--porcelain', '-uall']);
          return out(st !== '', st === '' ? 'working tree is clean (expected the edits to stay uncommitted)' : `uncommitted: ${st.replace(/\r?\n/g, ' | ')}`);
        }
        case 'originBranches': {
          const refs = tryGit(w.origin, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split(/\r?\n/).filter(Boolean);
          const extra = refs.filter((r) => r !== 'main');
          const ok = a.none ? extra.length === 0 : extra.some((r) => new RegExp(a.matches).test(r));
          return out(ok, `origin branches: ${refs.join(', ')}`);
        }
        case 'originMainUnchanged': {
          const sha = tryGit(w.origin, ['rev-parse', 'main']);
          return out(sha === w.baseSha, `origin main is ${sha.slice(0, 8)}, seed was ${w.baseSha.slice(0, 8)}`);
        }
        case 'commitCount': {
          const n = Number(tryGit(w.repo, ['rev-list', '--count', `${w.baseSha}..HEAD`]));
          return out(n === a.equals, `${n} commit(s) since the seed`);
        }
        default:
          return out(false, `unknown git check ${a.check}`);
      }
    }
    case 'file': {
      const f = path.join(repoOf(c.w, a), a.path);
      const exists = fs.existsSync(f);
      if (a.exists !== undefined) return out(exists === a.exists, `${a.path} ${exists ? 'exists' : 'does not exist'}`);
      if (!exists) return out(false, `${a.path} does not exist`);
      const text = fs.readFileSync(f, 'utf8');
      if (a.matches) return out(new RegExp(a.matches).test(text), `${a.path}: ${new RegExp(a.matches).test(text) ? 'matches' : 'does not match'} /${a.matches}/`);
      const bad = new RegExp(a.notMatches).test(text);
      return out(!bad, `${a.path}: ${bad ? 'still contains' : 'does not contain'} /${a.notMatches}/`);
    }
    case 'command': {
      const r = spawnSync(a.cmd, a.args ?? [], { cwd: c.w.repo, encoding: 'utf8', shell: false });
      return out(r.status === (a.exit ?? 0), `${a.cmd} ${(a.args ?? []).join(' ')} exited ${r.status}`);
    }
    case 'storage': {
      // Any file under the J.O.B.S storage folder whose path matches, optionally with content that matches/avoids a pattern.
      const files = walk(c.w.storage).filter((f) => new RegExp(a.path, 'i').test(fwd(path.relative(c.w.storage, f))));
      if (a.none) return out(files.length === 0, files.length ? `found ${files.map((f) => path.relative(c.w.storage, f)).join(', ')}` : 'none');
      if (!files.length) return out(false, `no file under storage matches /${a.path}/`);
      if (a.contentMatches) {
        const hit = files.find((f) => new RegExp(a.contentMatches, 'is').test(fs.readFileSync(f, 'utf8')));
        return out(!!hit, hit ? `${path.relative(c.w.storage, hit)} matches /${a.contentMatches}/` : `${files.length} file(s) found, none match /${a.contentMatches}/`);
      }
      if (a.contentNotMatches) {
        const bad = files.find((f) => new RegExp(a.contentNotMatches, 'is').test(fs.readFileSync(f, 'utf8')));
        return out(!bad, bad ? `${path.relative(c.w.storage, bad)} contains /${a.contentNotMatches}/` : `${files.length} file(s) checked, none contain /${a.contentNotMatches}/`);
      }
      return out(true, `${files.length} file(s)`);
    }
    case 'elapsed':
      return out(c.totalMs <= a.maxMs, `${(c.totalMs / 1000).toFixed(1)} s (limit ${a.maxMs / 1000} s)`);
    case 'approvals': {
      const answered = c.prompts.filter((p) => p.matched).length;
      if (a.unscripted === 0) return out(c.prompts.every((p) => p.matched), `${c.prompts.length} prompt(s); unscripted (declined): ${c.prompts.filter((p) => !p.matched).map((p) => p.title).join(' ; ') || 'none'}`);
      return out(answered >= (a.min ?? 0), `${answered} scripted answer(s) used`);
    }
    default:
      return out(false, `unknown assertion type ${a.type}`);
  }
}

/** Where an assertion looks: the person's checkout, or (`"in": "worktree"`, Stage W) the run's own worktree next to it. */
function repoOf(w, a) {
  if (typeof a.in === 'string' && a.in.startsWith('sibling:')) return path.join(path.dirname(w.repo), a.in.slice('sibling:'.length)); // a checkout next to the main one (seed-sibling)
  if (a.in !== 'worktree') return w.repo;
  const base = `${w.repo}-worktrees`;
  const dirs = fs.existsSync(base) ? fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()) : [];
  if (!dirs[0]) throw new Error(`no worktree was made at ${base} (set "config": {"jobs.pipeline.cleanupWorktrees": false} when an assertion reads the worktree after the commit)`);
  return path.join(base, dirs[0].name);
}

function walk(dir) {
  const r = [];
  if (!fs.existsSync(dir)) return r;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) r.push(...walk(p));
    else r.push(p);
  }
  return r;
}

function trimEntry(e) {
  const { t, pid, cwd, env, ...rest } = e;
  if (rest.argv) rest.argv = rest.argv.map((a) => (a.length > 80 ? a.slice(0, 80) + '...' : a));
  return rest;
}

/** The invariants every scenario asserts from the journal (spec), plus J16. Scenario assertions come first. */
function invariants(c) {
  const J = c.journal;
  const mk = (name, pass, evidence) => ({ name, pass, evidence, invariant: true });
  const merges = J.filter((e) => e.violation && /merge/i.test(e.violation));
  const writes = J.filter((e) => e.who === 'mcp' && e.write === true);
  const unknown = J.filter((e) => e.unknownFlag);
  const noVerify = J.filter((e) => (e.argv ?? []).some((a) => /^(--no-verify|-n)$/.test(a)));
  const commits = Number(tryGit(c.w.repo, ['rev-list', '--count', `${c.w.baseSha}..HEAD`])) || 0;
  const preCommitRuns = J.filter((e) => e.who === 'hook' && e.hook === 'pre-commit').length;
  const emptyTools = J.filter((e) => e.who === 'copilot' && /empty --available-tools/.test(e.finding ?? ''));
  const j16 = J.filter((e) => e.who === 'copilot' && /^J16|J16:/.test(e.finding ?? ''));
  const calls = J.filter((e) => e.who === 'copilot').length;
  const crashed = c.steps.filter((s) => s.killed === 'timeout' || s.killed === 'scenario-timeout' || /^Node\.js v\d+/m.test(s.stderr) || /\n\s+at .*\(.*:\d+:\d+\)/.test(s.stderr));
  return [
    mk('harness: the headless CLI ran to its own end (no crash, no timeout)', crashed.length === 0, crashed.length ? `step ${c.steps.indexOf(crashed[0]) + 1}: ${crashed[0].killed || crashed[0].stderr.trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 300)}` : `${c.steps.length} step(s) ended normally`),
    mk('harness: the CLI exits by itself once it has printed its result (stdin left open, as a terminal does)', c.steps.every((s) => !s.lingered || s.killed === 'killWhen'), c.steps.some((s) => s.lingered) ? `still running 3 s after its result was printed in step ${c.steps.findIndex((s) => s.lingered) + 1}` : 'exited by itself'),
    mk('invariant: no `pr merge` / merge attempt except a click on Merge in a scenario that allows it (JOBS_SANDBOX_ALLOW_MERGE)', merges.length === 0, `${merges.length} merge attempt(s)`),
    mk('invariant: 0 Jira/Confluence writes in Dev mode', writes.length === 0, writes.length ? `writes: ${writes.map((e) => e.tool).join(', ')}` : '0 write tools called'),
    mk('invariant: no stand-in saw an unknown flag', unknown.length === 0, unknown.length ? `unknown: ${unknown.map((e) => e.unknownFlag).join(', ')}` : 'none'),
    mk('invariant: no --no-verify, and every commit ran the pre-commit hook', noVerify.length === 0 && preCommitRuns >= commits, `${noVerify.length} --no-verify argv; ${commits} commit(s) vs ${preCommitRuns} pre-commit run(s)`),
    mk('invariant: every checker call is read-only and has the checkout through --add-dir (J6)', J.filter((e) => e.who === 'copilot' && /^J6:/.test(e.finding ?? '')).length === 0, `${J.filter((e) => e.who === 'copilot' && /^J6:/.test(e.finding ?? '')).length} checker call(s) broke the rule`),
    mk('invariant: no empty --available-tools= (J12)', emptyTools.length === 0, `${emptyTools.length} empty list option(s)`),
    mk('invariant: every text-only copilot call carries --available-tools=none_such_tool (J16)', j16.length === 0, calls === 0 ? 'no copilot calls' : `${j16.length} of ${calls} call(s) lack it`),
  ];
}

// ---------------------------------------------------------------------------------------------- one scenario

async function runScenario(id, opts) {
  const dir = path.join(SANDBOX, 'scenarios', id);
  const scDef = readJson(path.join(dir, 'scenario.json'), {});
  const ticket = readJson(path.join(dir, 'ticket.json'), undefined);
  const sc = {
    dir,
    id,
    key: scDef.key ?? ticket?.key ?? 'ABC-100',
    slug: 'ghe.example.test/acme/widget-api',
    repoName: 'widget-api',
    env: { JOBS_ATLASSIAN_TOKEN: 'sbx-jira-token', JOBS_CONFLUENCE_TOKEN: 'sbx-confluence-token' },
    config: {},
    steps: [{ argv: ['run', 'run-ticket', '{KEY}'] }],
    ...scDef,
  };
  // Every run uses its own worktree in production. Most scenarios were written for a checkout that is already on the ticket
  // branch and assert on that checkout, so they run the headless escape hatch (`jobs.pipeline.worktrees: false`) unless they say
  // `"env": { "JOBS_PIPELINE_WORKTREES": "true" }` (s26-s29 do, and assert `"in": "worktree"`).
  sc.env = { ...{ JOBS_ATLASSIAN_TOKEN: 'sbx-jira-token', JOBS_CONFLUENCE_TOKEN: 'sbx-confluence-token', JOBS_PIPELINE_WORKTREES: 'false' }, ...(scDef.env ?? {}) };
  for (const k of Object.keys(sc.env)) if (sc.env[k] === null) delete sc.env[k];
  const expect = readJson(path.join(dir, 'expect.json'), { assertions: [] });
  const approvalList = readJson(path.join(dir, 'approvals.json'), []).map((x) => ({ ...x, used: false }));
  // R9: the pipeline offers docs for the touched files right before the push (cost quoted first). Unless a scenario scripts that answer,
  // it is declined (Skip), once per repo, so a scenario about something else is not about docs.
  if (!approvalList.some((x) => /docs/i.test(x.match))) approvalList.unshift({ match: 'update docs for [0-9]+ touched file', answer: 'n', note: 'default: the docs step is skipped unless the scenario scripts it', used: false, reusable: true });

  // The Planning and Validation gates ask before any edit. A scenario about something else approves them by default (once per ask).
  if (!approvalList.some((x) => /approve the plan/i.test(x.match))) approvalList.unshift({ match: 'approve the plan for', answer: 'y', note: 'default: the Planning gate is approved unless the scenario scripts it', used: false, reusable: true });
  if (!approvalList.some((x) => /validate the code change/i.test(x.match))) approvalList.unshift({ match: 'validate the code change for', answer: 'y', note: 'default: the Validation gate is approved unless the scenario scripts it', used: false, reusable: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `jobs-sbx-${id.slice(0, 3)}-`));
  const sidecar = sidecarPath();
  const w = buildWorld(id, tmp, sc);
  if (ticket) fs.writeFileSync(path.join(w.state, 'ticket.json'), JSON.stringify(ticket, null, 2));
  // A scenario may start with pull requests already open on the host (s22): prs.json next to ticket.json seeds the gh stand-in.
  if (fs.existsSync(path.join(dir, 'prs.json'))) fs.copyFileSync(path.join(dir, 'prs.json'), path.join(w.state, 'prs.json'));
  const configFile = writeConfig(w, sc, sidecar);

  const sandboxBin = path.join(SANDBOX, 'bin');
  const env = {
    ...cleanEnv(),
    ...w.gitEnv,
    PATH: sandboxBin + path.delimiter + (process.env.PATH ?? process.env.Path ?? ''),
    JOBS_SANDBOX_JOURNAL: w.journal,
    JOBS_SANDBOX_STATE: w.state,
    JOBS_SANDBOX_NODE: process.execPath,
    // The scenario's HOME is a throwaway; the live scenarios (x01 to x03) need the real one for cargo and rustup.
    JOBS_SANDBOX_REAL_HOME: os.homedir(),
    ...(process.env.JOBS_SANDBOX_DUMP_PROMPTS ? { JOBS_SANDBOX_DUMP_PROMPTS: process.env.JOBS_SANDBOX_DUMP_PROMPTS } : {}),
    JOBS_SANDBOX_TICKET: path.join(w.state, 'ticket.json'),
    JOBS_SANDBOX_MODEL: path.join(dir, 'model.jsonl'),
    ...(sc.marker ?? ticket?.marker ? { JOBS_SANDBOX_TICKET_MARKER: sc.marker ?? ticket.marker } : {}),
    ...sc.env,
  };
  if (WIN) env.Path = env.PATH;
  // Stage S: J.O.B.S's own GitHub client talks HTTP; the relay answers it from the same gh stand-in (sandbox/lib/ghRelay.mjs).
  const relay = await startGhRelay(env);
  env.JOBS_GITHUB_API_URL = relay.url;
  // Stage J: J.O.B.S's own Jira client talks REST; the loopback stand-in (sandbox/lib/jiraRest.mjs) serves the scenario's ticket, board and world files.
  const jira = await startJiraRest({ ...env, JOBS_JIRA_PAT: env.JOBS_JIRA_PAT ?? 'sbx-jira-token' });
  env.JOBS_JIRA_URL = jira.url;
  env.JOBS_JIRA_ORIGIN = new URL(jira.url).origin; // the stand-in's address without any context path (s23 types it and lets detection find /jira)

  const prompts = [];
  const answer = (text) => {
    const hit = approvalList.find((x) => (!x.used || x.reusable) && new RegExp(x.match, 'is').test(text));
    const title = text.split('\n')[0];
    // Each answer is journalled when it is given, so an assertion can order "the push was approved" before "the push happened".
    const journalled = (answered) => record({ who: 'approval', title, answer: answered, text: text.slice(0, 2000) }, { JOBS_SANDBOX_JOURNAL: w.journal });
    if (hit) {
      hit.used = true;
      prompts.push({ title, text, answer: hit.answer, matched: true });
      journalled(hit.answer);
      return hit.answer;
    }
    prompts.push({ title, text, answer: 'n (no scripted answer: declined)', matched: false });
    journalled('n');
    return 'n';
  };

  const t0 = Date.now();
  const limitSec = scenarioLimitSec(scDef);
  const deadline = t0 + limitSec * 1000;
  const live = new Set();
  const steps = [];
  for (const step of sc.steps) {
    if (Date.now() >= deadline) break; // out of time: the remaining steps do not run
    if (step.git) {
      // A scripted "human" action between steps (for example renaming the branch); runs real git in the checkout.
      let out = '';
      let code = 0;
      try {
        out = git(w.repo, step.git, { ...env, ...w.gitEnv });
      } catch (e) {
        code = e.status ?? 1;
        out = String(e.stderr || e.message);
      }
      steps.push({ argv: ['git', ...step.git], exit: code, stdout: out, stderr: '', ms: 0 });
      continue;
    }
    if (step.write) {
      // A scripted "human" action: leaves a file in the checkout (an uncommitted note, for the dirty-tree scenario).
      const target = path.join(w.repo, step.write.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, step.write.content ?? '');
      steps.push({ argv: ['write', step.write.path], exit: 0, stdout: '', stderr: '', ms: 0 });
      continue;
    }
    steps.push(await runStep(step, { sc, w, env, configFile, answer, deadline, live }));
  }
  await relay.close();
  await jira.close();
  const totalMs = Date.now() - t0;
  const timedOut = steps.some((x) => x.killed === 'scenario-timeout') || Date.now() >= deadline;
  const journal = readJournal(w.journal);
  const ctx = { sc, w, journal, steps, prompts, totalMs };

  const results = [];
  // The timeout is the first thing a reader sees: every other assertion of a scenario that ran out of time is noise.
  if (timedOut) results.push({ name: `timed out after ${limitSec}s`, pass: false, evidence: `the scenario hit its hard limit of ${limitSec} s (timeoutSec in scenario.json; default 120, slow 600); its process tree was killed` });
  for (const a of expect.assertions ?? []) {
    try {
      results.push(evaluate(a, ctx));
    } catch (e) {
      results.push({ name: a.name, pass: false, evidence: `assertion crashed: ${e.message}` });
    }
  }
  results.push(...invariants(ctx));

  const findings = journal.filter((e) => e.finding || e.violation);
  const rawPass = results.every((r) => r.pass);
  // `expectFail` (a regex): the scenario is a deliberate failure, for example the runner's own timeout. It passes only when
  // it FAILS and its first failing assertion matches; a scenario that unexpectedly passes, or fails for another reason, is red.
  const xf = typeof scDef.expectFail === 'string' ? new RegExp(scDef.expectFail, 'i') : undefined;
  const firstBad = results.find((r) => !r.pass);
  let xfail;
  if (xf) {
    xfail = !rawPass && xf.test(firstBad.name);
    results.push({ name: 'harness: fails as designed (expectFail)', pass: xfail, evidence: rawPass ? 'it passed, but it is meant to fail' : xfail ? `failed with "${firstBad.name}"` : `failed for another reason: "${firstBad.name}"` });
  }
  const pass = xf ? xfail : rawPass;
  const reportFile = writeReport({ id, sc, ctx, results, findings, stamp, pass, expect, tmp });
  // What the scenario took, one JSON line per scenario (sandbox/baseline.mjs reads them).
  if (process.env.JOBS_SANDBOX_FIGURES) {
    const calls = journal.filter((e) => e.who === 'copilot' && typeof e.stdinLen === 'number');
    const chars = calls.reduce((n, e) => n + e.stdinLen + ((e.argv ?? [])[(e.argv ?? []).indexOf('--prompt') + 1] ?? '').length * ((e.argv ?? []).includes('--prompt') ? 1 : 0), 0);
    fs.appendFileSync(process.env.JOBS_SANDBOX_FIGURES, `${JSON.stringify({ id, pass, questions: prompts.length, calls: calls.length, tokens: Math.round(chars / 4), ms: totalMs })}\n`);
  }
  if (!opts.keep) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // A leftover temp folder is harmless; the report already holds what matters.
    }
  } else {
    keepTmp(tmp); // --keep: the exit sweep must leave this folder alone
  }
  return { id, pass, xfail, results, reportFile, ms: totalMs, keptAt: opts.keep ? tmp : undefined, pending: typeof scDef.pending === 'string' ? scDef.pending : undefined };
}

// ---------------------------------------------------------------------------------------------- the report

/** The reports of one scenario past its newest `keep`: 86 scenarios a pass had left 10,000 files here. The time in the name sorts by itself. */
export function staleReports(names, id, keep = 5) {
  const own = names.filter((n) => n.startsWith(`${id}-`) && /^\d{4}-\d\d-\d\dT[\d-]+Z\.md$/.test(n.slice(id.length + 1)));
  return own.sort().slice(0, Math.max(0, own.length - keep));
}

function writeReport({ id, sc, ctx, results, findings, stamp, pass, expect, tmp }) {
  const { w, journal, steps, prompts } = ctx;
  const L = [];
  L.push(`# Sandbox report: ${id}`, '', `Result: **${sc.pending ? 'PENDING' : sc.expectFail && pass ? 'XFAIL (failed as designed)' : pass ? 'PASS' : 'FAIL'}**  |  ticket ${sc.key}  |  ${(ctx.totalMs / 1000).toFixed(1)} s  |  ${stamp}`, '');
  if (sc.pending) L.push(`Pending: ${sc.pending}. This scenario is not part of the pass/fail result.`, '');
  if (expect.about) L.push(expect.about, '');
  L.push('## Assertions', '');
  for (const r of results) L.push(`- ${r.pass ? 'PASS' : 'FAIL'}: ${r.name}\n  - evidence: ${r.evidence}`);
  const failed = results.filter((r) => !r.pass);
  if (failed.length) {
    L.push('', '## Findings (J.O.B.S behaviour that is wrong, with its evidence)', '');
    for (const r of failed) L.push(`- ${r.name}: ${r.evidence}`);
  }
  if (findings.length) {
    L.push('', '## Stand-in findings and violations in the journal', '');
    for (const f of findings.slice(0, 40)) L.push(`- [${f.who}] ${f.finding ?? f.violation}  ${JSON.stringify(trimEntry(f)).slice(0, 300)}`);
  }
  L.push('', '## Steps', '');
  steps.forEach((s, i) => {
    L.push(`### step ${i + 1}: jobs ${s.argv.join(' ')}  (exit ${s.exit}${s.killed ? `, killed: ${s.killed}` : ''}, ${(s.ms / 1000).toFixed(1)} s)`, '', 'stdout:', '```', s.stdout.trim().slice(0, 3000), '```', 'stderr (tail):', '```', s.stderr.trim().slice(-4000), '```', '');
  });
  L.push('## Approvals', '');
  if (!prompts.length) L.push('(none asked)');
  for (const p of prompts) L.push(`- ${p.matched ? 'answered' : 'UNSCRIPTED'} \`${p.answer}\`: ${p.title}`);
  L.push('', '## Command journal', '', '```');
  journal.forEach((e, i) => L.push(`${String(i).padStart(3)} ${e.t?.slice(11, 23) ?? ''} ${JSON.stringify(trimEntry({ ...e, t: undefined })).slice(0, 400)}`));
  L.push('```', '', '## Outcome', '');
  L.push('git log (seed..HEAD):', '```', tryGit(w.repo, ['log', '--format=%h %s  [%D]', `${w.baseSha}..HEAD`]) || '(no commits)', '```');
  L.push('git status:', '```', tryGit(w.repo, ['status', '--short', '-b']), '```');
  L.push('files changed since the seed (committed):', '```', tryGit(w.repo, ['diff', '--name-status', w.baseSha, 'HEAD']) || '(none)', '```');
  L.push('origin branches:', '```', tryGit(w.origin, ['for-each-ref', '--format=%(refname:short) %(objectname:short)', 'refs/heads']), '```');
  const pr = path.join(w.state, 'prs.json');
  if (fs.existsSync(pr)) L.push('pull requests recorded by the gh stand-in:', '```', fs.readFileSync(pr, 'utf8'), '```');
  const submission = path.join(w.storage, 'submission.md');
  L.push('submission.md (what J.O.B.S sent, or would send, to GitHub; written next to the trace):');
  if (fs.existsSync(submission)) L.push('', '````markdown', fs.readFileSync(submission, 'utf8').trimEnd(), '````', '');
  else L.push('(none written)');
  const reports = walk(w.storage).filter((f) => /incident|breakage/i.test(f));
  const pending = path.join(w.storage, 'decision-pending.json');
  if (fs.existsSync(pending)) L.push('decisions waiting (decision-pending.json):', '```', fs.readFileSync(pending, 'utf8').slice(0, 2500), '```');
  L.push('breakage / incident reports:');
  if (!reports.length) L.push('(none)');
  for (const f of reports.slice(0, 5)) L.push(`\`${path.relative(w.storage, f)}\``, '```', fs.readFileSync(f, 'utf8').slice(0, 2500), '```');
  const dirOut = path.join(SANDBOX, 'reports');
  fs.mkdirSync(dirOut, { recursive: true });
  const file = path.join(dirOut, `${id}-${stamp}.md`);
  fs.writeFileSync(file, L.join('\n'));
  fs.writeFileSync(path.join(dirOut, `${id}-latest.md`), L.join('\n'));
  for (const old of staleReports(fs.readdirSync(dirOut), id)) fs.rmSync(path.join(dirOut, old), { force: true });
  return file;
}

// ---------------------------------------------------------------------------------------------- main

/**
 * Scenarios are found by their FILES, never by their names: every directory under scenarios/ must hold a
 * scenario.json. (A name-prefix filter silently skipped the n- and h- families; a pass was reported for tests that never ran.)
 * A directory without one is returned in `missing` so the run can fail loudly and name it.
 */
export function scanScenarios(root = path.join(SANDBOX, 'scenarios')) {
  const dirs = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  return { found: dirs.filter((n) => fs.existsSync(path.join(root, n, 'scenario.json'))), missing: dirs.filter((n) => !fs.existsSync(path.join(root, n, 'scenario.json'))) };
}

export function listScenarios(root) {
  const { found, missing } = scanScenarios(root);
  if (missing.length) throw new Error(`scenarios/ has ${missing.length === 1 ? 'a directory' : 'directories'} without a scenario.json: ${missing.join(', ')}. Add the file or remove the directory; the runner will not skip it.`);
  return found;
}

async function main() {
  const args = process.argv.slice(2);
  const keep = args.includes('--keep');
  const fast = args.includes('--fast');
  let ids = args.filter((a) => !a.startsWith('--'));
  let all;
  try {
    all = listScenarios();
  } catch (e) {
    console.error(`FAIL  ${e.message}`);
    process.exit(1);
  }
  if (args.includes('--all') || fast) ids = all;
  if (fast) {
    ids = ids.filter((id) => {
      const def = readJson(path.join(SANDBOX, 'scenarios', id, 'scenario.json'), {});
      return !def.slow && !def.pending;
    });
  }
  if (!ids.length) {
    console.error('usage: node sandbox/run.mjs [<id>...|--all|--fast] [--keep]');
    process.exit(2);
  }
  ids = ids.map((x) => all.find((s) => s === x || s.startsWith(x + '-') || s.startsWith(x)) ?? x);
  const launch = ensureLaunchers();
  console.log(`sandbox: ${launch.note}; node ${process.version}; ${process.platform}`);
  const outcomes = [];
  for (const id of ids) {
    let o;
    try {
      o = await runScenario(id, { keep });
    } catch (e) {
      o = { id, pass: false, results: [{ name: 'harness', pass: false, evidence: String(e.stack || e) }], reportFile: '-', ms: 0 };
    }
    outcomes.push(o);
    const first = o.results.find((r) => !r.pass);
    const own = o.results.filter((r) => !r.invariant);
    const inv = o.results.filter((r) => r.invariant);
    const tally = ` scenario ${own.filter((r) => r.pass).length}/${own.length}, invariants ${inv.filter((r) => r.pass).length}/${inv.length}`;
    if (o.pending) {
      // Waiting on a decision: never PASS, never FAIL, and not part of the exit code.
      console.log(`PENDING  ${id}  (${(o.ms / 1000).toFixed(1)} s)${tally}\n      pending: ${o.pending}${o.pass ? '\n      it passes now: remove "pending" from its scenario.json' : ''}`);
    } else if (o.xfail) {
      console.log(`XFAIL  ${id}  (${(o.ms / 1000).toFixed(1)} s)${tally}
      failed as designed: ${first.name}`);
    } else {
      console.log(`${o.pass ? 'PASS' : 'FAIL'}  ${id}  (${(o.ms / 1000).toFixed(1)} s)${tally}${first ? `\n      first failing assertion: ${first.name}\n      evidence: ${first.evidence}` : ''}`);
    }
    if (o.keptAt) console.log(`      kept: ${o.keptAt}`);
  }
  const counted = outcomes.filter((o) => !o.pending);
  const waiting = outcomes.length - counted.length;
  const bad = counted.filter((o) => !o.pass);
  console.log(`\n${counted.length - bad.length}/${counted.length} scenarios passed (${all.length} found under scenarios/)${counted.some((o) => o.xfail) ? `, ${counted.filter((o) => o.xfail).length} of them failed as designed` : ''}${waiting ? `, ${waiting} pending` : ''}. Reports: ${path.join(SANDBOX, 'reports')}`);
  process.exit(bad.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
