// The rig of the real-window E2E (scripts/e2e-vscode.mjs): a throwaway VS Code with the J.O.B.S VSIX installed, the sandbox
// stand-ins first on its PATH, a fake Copilot model provider, and a CDP connection to drive and read its UI.
//
// Safety rules (same as scripts/smoke-vscode.mjs): it only deletes the temp dirs it created (under os.tmpdir(), one parent folder
// named jobs-e2e-*), only stops the process tree it spawned (by pid, never by name), and never talks to another VS Code window:
// the CDP port is its own random one and the window runs on its own --user-data-dir.

import '../../../scripts/use-data-tmp.mjs'; // JOBS_DATA_DIR (opt-in): the temp root moves to $JOBS_DATA_DIR/tmp before anything reads os.tmpdir()
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const here = path.dirname(fileURLToPath(import.meta.url));
export const extRoot = path.resolve(here, '..', '..');
export const labRoot = path.resolve(extRoot, '..');
export const sandboxDir = path.join(labRoot, 'sandbox');
export const WIN = process.platform === 'win32';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const fwd = (p) => p.replace(/\\/g, '/');

// ------------------------------------------------------------------------------------------------ discovery

// A pending VS Code update (the install folder holds `updating_version`; an installer waits for the person's own windows to close) makes
// every NEW Code.exe launch hang. Detect it and run on a copy of the running version instead. The updater and the person's windows are
// never touched; JOBS_VSCODE still wins.
const VERSION_DIR_RE = /^[0-9a-f]{8,}$/;

/** What the install folder says about a pending update (reads only): { pending, updating, running } (running = the version folder in use). */
export function inspectInstall(installDir) {
  let updating = '';
  try {
    updating = fs.readFileSync(path.join(installDir, 'updating_version'), 'utf8').trim();
  } catch {
    /* none */
  }
  let dirs = [];
  try {
    dirs = fs.readdirSync(installDir, { withFileTypes: true }).filter((d) => d.isDirectory() && VERSION_DIR_RE.test(d.name)).map((d) => d.name);
  } catch {
    /* unreadable */
  }
  const running = dirs.filter((d) => !updating || !(updating.startsWith(d) || d.startsWith(updating))).sort()[0] || '';
  return { pending: Boolean(updating), updating, running, versions: dirs };
}

/** Copy root: beside the machine TEMP (stable even when a run moves this process's temp root). */
export function vscodeCopyRoot() {
  if (process.env.JOBS_VSCODE_COPY) return process.env.JOBS_VSCODE_COPY;
  const base = WIN && process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Temp') : os.tmpdir();
  return path.join(base, 'jobs-vscode-copy');
}

/**
 * Make (or reuse) the copy of the running VS Code: Code.exe, Code.VisualElementsManifest.xml, bin\ and the running version folder, with
 * win32VersionedUpdate=false in its product.json. Reused while the copy holds the running version folder, patched. Returns the copy's
 * Code.exe, or '' when there is no pending update (nothing to copy).
 */
export function ensureVscodeCopy(installDir, copyRoot = vscodeCopyRoot()) {
  const info = inspectInstall(installDir);
  if (!info.pending || !info.running) return '';
  const exe = path.join(copyRoot, 'Code.exe');
  const productJson = path.join(copyRoot, info.running, 'resources', 'app', 'product.json');
  const patched = () => {
    try {
      return /"win32VersionedUpdate"\s*:\s*false/.test(fs.readFileSync(productJson, 'utf8'));
    } catch {
      return false;
    }
  };
  if (fs.existsSync(exe) && patched()) return exe;
  // a copy of another version (or a half copy) is replaced; only this folder, which this function owns
  fs.rmSync(copyRoot, { recursive: true, force: true });
  fs.mkdirSync(copyRoot, { recursive: true });
  for (const f of ['Code.exe', 'Code.VisualElementsManifest.xml']) {
    if (fs.existsSync(path.join(installDir, f))) fs.copyFileSync(path.join(installDir, f), path.join(copyRoot, f));
  }
  for (const d of ['bin', info.running]) {
    if (fs.existsSync(path.join(installDir, d))) fs.cpSync(path.join(installDir, d), path.join(copyRoot, d), { recursive: true });
  }
  const text = fs.readFileSync(productJson, 'utf8');
  const next = /"win32VersionedUpdate"\s*:/.test(text) ? text.replace(/("win32VersionedUpdate"\s*:\s*)true/, '$1false') : text.replace('{', '{\n\t"win32VersionedUpdate": false,');
  fs.writeFileSync(productJson, next);
  return exe;
}

export function findCode() {
  const candidates = [];
  if (process.env.JOBS_VSCODE) candidates.push(process.env.JOBS_VSCODE);
  if (WIN) {
    for (const base of [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code'), 'C:\\Program Files\\Microsoft VS Code']) {
      if (!base || !fs.existsSync(path.join(base, 'Code.exe'))) continue;
      let copy = '';
      if (!process.env.JOBS_VSCODE) {
        try {
          copy = ensureVscodeCopy(base);
        } catch {
          /* fall back to the install itself */
        }
      }
      candidates.push(copy || path.join(base, 'Code.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Visual Studio Code.app/Contents/MacOS/Electron');
  } else {
    candidates.push('/usr/share/code/code', '/usr/bin/code');
  }
  return candidates.find((c) => fs.existsSync(c));
}

export function cliFor(exe) {
  const dir = path.dirname(exe);
  if (WIN) return { cmd: path.join(dir, 'bin', 'code.cmd'), shell: true };
  if (process.platform === 'darwin') return { cmd: path.join(dir, '..', 'Resources', 'app', 'bin', 'code'), shell: false };
  return { cmd: exe, shell: false };
}

// ------------------------------------------------------------------------------------------------ CDP

/** A call the browser has not answered in this time is a failed call: without it one lost answer holds the whole suite until the job's own limit. */
const ANSWER_MS = 120000;

export class Cdp {
  constructor(url, answerMs = ANSWER_MS) {
    this.answerMs = answerMs;
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
    this.ready = new Promise((res, rej) => {
      this.ws.onopen = res;
      this.ws.onerror = () => rej(new Error('CDP websocket error'));
    });
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej } = this.take(msg.id);
        msg.error ? rej(new Error(`${msg.error.message}`)) : res(msg.result);
      } else if (msg.method) {
        // a page that went away answers nothing any more
        if (msg.method === 'Target.detachedFromTarget') this.drop((p) => p.sessionId === msg.params.sessionId, 'the page went away');
        for (const l of this.listeners) l(msg);
      }
    };
    this.ws.onclose = () => this.drop(() => true, 'the window closed');
  }
  take(id) {
    const p = this.pending.get(id);
    this.pending.delete(id);
    clearTimeout(p.clock);
    return p;
  }
  drop(which, why) {
    for (const [id, p] of [...this.pending]) if (which(p)) this.take(id).rej(new Error(`${p.method}: no answer, ${why}`));
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    if (this.ws.readyState > 1) return Promise.reject(new Error(`${method}: no answer, the window closed`));
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((res, rej) => {
      const clock = setTimeout(() => this.pending.has(id) && this.drop((p) => p.id === id, `waited ${this.answerMs} ms`), this.answerMs);
      this.pending.set(id, { id, res, rej, method, sessionId, clock });
    });
  }
  on(fn) {
    this.listeners.push(fn);
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

export async function waitFor(fn, what, ms = 30000, every = 250) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(every);
  }
  throw new Error(`timed out (${ms} ms) waiting for ${what}${last ? ` (${last.message})` : ''}`);
}

// ------------------------------------------------------------------------------------------------ the world on disk

const git = (cwd, args, env) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (e.isDirectory()) copyDir(a, b);
    else fs.copyFileSync(a, b);
  }
}

/** Compiles the launcher once (cached by a hash) the way sandbox/run.mjs does, and returns sandbox/bin. */
export function ensureStandIns() {
  const bin = path.join(sandboxDir, 'bin');
  if (!WIN) {
    for (const n of ['copilot', 'gh']) {
      const f = path.join(bin, n);
      fs.writeFileSync(f, `#!/bin/sh\nexec "\${JOBS_SANDBOX_NODE:-node}" "$(dirname "$0")/${n}.mjs" "$@"\n`);
      fs.chmodSync(f, 0o755);
    }
    return bin;
  }
  const src = path.join(sandboxDir, 'lib', 'launcher.rs');
  const hash = crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex').slice(0, 16);
  const stamp = path.join(bin, '.launcher.hash');
  const cached = fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === hash && ['copilot', 'gh'].every((n) => fs.existsSync(path.join(bin, n + '.exe')));
  if (!cached) {
    const r = spawnSync('rustc', ['-O', '-o', path.join(bin, 'copilot.exe'), src], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`could not compile the launcher with rustc:\n${r.stderr || r.error}`);
    fs.copyFileSync(path.join(bin, 'copilot.exe'), path.join(bin, 'gh.exe'));
    fs.writeFileSync(stamp, hash);
  }
  return bin;
}

/**
 * Everything the run needs outside VS Code, under ONE temp parent: profile dirs, a home, two seeded git repos each with a bare
 * origin and the sandbox hooks, the stand-in worlds (model script, board, viewer world, gh world) and the journals.
 * Invented data only: project ABC, host ghe.example.test, repos acme/widget-api and acme/widget-web.
 */
export function buildWorld({ keep = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-e2e-'));
  const w = {
    root,
    ext: path.join(root, 'ext'),
    data: path.join(root, 'data'),
    home: path.join(root, 'home'),
    work: path.join(root, 'work'),
    standBin: path.join(root, 'bin'),
    state: path.join(root, 'state'),
    world: path.join(root, 'world'),
    bridge: path.join(root, 'bridge'),
    companion: path.join(root, 'companion'),
    journal: path.join(root, 'journal.jsonl'),
    modelJournal: path.join(root, 'model-journal.jsonl'),
    modelScript: path.join(root, 'world', 'model.jsonl'),
    gitCfg: path.join(root, 'home', '.gitconfig'),
    keep,
  };
  for (const d of [w.ext, w.data, w.home, w.work, w.standBin, w.state, w.world, w.bridge]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(w.journal, '');
  fs.writeFileSync(w.modelJournal, '');
  fs.writeFileSync(w.gitCfg, '[user]\n\tname = Sandbox Dev\n\temail = dev@example.test\n[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n[safe]\n\tdirectory = *\n');
  w.gitEnv = { HOME: w.home, USERPROFILE: w.home, GIT_CONFIG_GLOBAL: w.gitCfg, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };

  const seedFrom = path.join(sandboxDir, 'scenarios', 's01b-push-pr', 'repo');
  const mkRepo = (name, seed, extraFiles = {}) => {
    const repo = path.join(w.work, name);
    const origin = path.join(root, `origin-${name}.git`);
    copyDir(seed, repo);
    for (const [f, c] of Object.entries(extraFiles)) {
      fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      fs.writeFileSync(path.join(repo, f), c);
    }
    const g = (args) => git(repo, args, w.gitEnv);
    g(['init', '-q', '-b', 'main']);
    g(['add', '-A']);
    g(['commit', '-q', '-m', 'ABC-1 initial seed']);
    git(root, ['init', '-q', '--bare', '-b', 'main', origin], w.gitEnv);
    g(['remote', 'add', 'origin', fwd(origin)]);
    g(['push', '-q', '-u', 'origin', 'main']);
    g(['remote', 'set-head', 'origin', 'main']);
    g(['fetch', '-q', 'origin']);
    for (const hook of ['pre-commit', 'commit-msg', 'pre-push']) {
      fs.writeFileSync(path.join(repo, '.git', 'hooks', hook), `#!/bin/sh\nexec "\${JOBS_SANDBOX_NODE:-node}" "${fwd(path.join(sandboxDir, 'hooks', 'hook.mjs'))}" ${hook} "$@"\n`, { mode: 0o755 });
    }
    return { repo, origin, baseSha: g(['rev-parse', 'HEAD']).trim(), g };
  };
  w.api = mkRepo('widget-api', seedFrom);
  w.web = mkRepo('widget-web', seedFrom);
  w.repo = w.api.repo;

  // The Atlassian connector. The extension starts `uvx mcp-atlassian`; on this PATH `uvx` is the sandbox's Jira Data Center stand-in.
  const launcher = path.join(sandboxDir, 'bin', WIN ? 'gh.exe' : 'gh');
  const standMjs = `import { spawn } from 'node:child_process';
import path from 'node:path';
const server = ${JSON.stringify(path.join(sandboxDir, 'servers', 'jira-dc.mjs'))};
const av = process.argv.slice(2);
// Probes (the wizard scan asks for the version) answer at once; only the mcp-atlassian launch becomes the connector stand-in.
if (!av.includes('mcp-atlassian')) { console.log('uvx 0.0.0 (sandbox stand-in)'); process.exit(0); }
const child = spawn(process.env.JOBS_SANDBOX_NODE || process.execPath, [server], { stdio: 'inherit', env: process.env });
child.on('exit', (c) => process.exit(c ?? 0));
`;
  if (WIN) {
    fs.copyFileSync(launcher, path.join(w.standBin, 'uvx.exe'));
    fs.writeFileSync(path.join(w.standBin, 'uvx.mjs'), standMjs);
  } else {
    fs.writeFileSync(path.join(w.standBin, 'uvx.mjs'), standMjs);
    fs.writeFileSync(path.join(w.standBin, 'uvx'), `#!/bin/sh\nexec "\${JOBS_SANDBOX_NODE:-node}" "$(dirname "$0")/uvx.mjs" "$@"\n`, { mode: 0o755 });
  }
  return w;
}

/** Rebuilds the handle of a world kept with --keep (profile, repos, stand-in files are all still on disk), for a quick re-run. */
export function loadWorld(root) {
  const w = {
    root,
    ext: path.join(root, 'ext'),
    data: path.join(root, 'data'),
    home: path.join(root, 'home'),
    work: path.join(root, 'work'),
    standBin: path.join(root, 'bin'),
    state: path.join(root, 'state'),
    world: path.join(root, 'world'),
    bridge: path.join(root, 'bridge'),
    companion: path.join(root, 'companion'),
    journal: path.join(root, 'journal.jsonl'),
    modelJournal: path.join(root, 'model-journal.jsonl'),
    modelScript: path.join(root, 'world', 'model.jsonl'),
    gitCfg: path.join(root, 'home', '.gitconfig'),
    keep: true,
  };
  w.gitEnv = { HOME: w.home, USERPROFILE: w.home, GIT_CONFIG_GLOBAL: w.gitCfg, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  const repoOf = (name) => {
    const repo = path.join(w.work, name);
    const g = (args) => git(repo, args, w.gitEnv);
    return { repo, origin: path.join(root, `origin-${name}.git`), baseSha: g(['rev-list', '--max-parents=0', 'HEAD']).trim(), g };
  };
  w.api = repoOf('widget-api');
  w.web = repoOf('widget-web');
  w.repo = w.api.repo;
  return w;
}

export function removeWorld(w) {
  // Guard: only the mkdtemp dir this run created, directly under the OS temp dir.
  if (path.dirname(w.root) === os.tmpdir() && /^jobs-e2e-/.test(path.basename(w.root))) {
    try {
      fs.rmSync(w.root, { recursive: true, force: true, maxRetries: 6, retryDelay: 500 });
    } catch (e) {
      console.log(`[e2e] could not remove ${w.root}: ${e.message}`);
    }
  }
}

export function journalLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { who: 'journal', parseError: l.slice(0, 120) };
      }
    });
}

// ------------------------------------------------------------------------------------------------ the rig

export class Rig {
  constructor(w, opts = {}) {
    this.w = w;
    this.opts = opts;
    this.sessions = new Map(); // sessionId -> targetInfo
    this.events = [];
    this.childLog = '';
    this.startedAt = Date.now();
  }

  settingsFile() {
    return path.join(this.w.data, 'User', 'settings.json');
  }

  /** Merges keys into the profile's settings.json (VS Code watches the file and applies them live). */
  writeSettings(patch) {
    const f = this.settingsFile();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    let cur = {};
    try {
      cur = JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {}
    fs.writeFileSync(f, JSON.stringify({ ...cur, ...patch }, null, 2));
  }

  /**
   * writeSettings for a window that is open. A write on disk in the same moment as one of VS Code's own leaves settings.json open as an unsaved editor, and from
   * then on nothing can be saved and a message covers the page. So: written when the file has been still for a moment, looked at afterwards, and put right.
   */
  async putSettings(patch) {
    const stamp = () => (fs.existsSync(this.settingsFile()) ? fs.statSync(this.settingsFile()).mtimeMs : 0);
    for (let n = 0; n < 4; n++) {
      for (let was = -1; was !== stamp(); ) (was = stamp(), await sleep(1200));
      this.writeSettings(patch);
      await sleep(1500);
      if (!(await this.wbEval("!!document.querySelector('.tab.dirty[data-resource-name=\"settings.json\"]')").catch(() => false))) return;
      console.log('    [rig] settings.json was being saved by VS Code in the same moment: taken back and written again');
      await this.bridge('_workbench.open', [{ $mid: 1, scheme: 'file', path: `/${this.settingsFile().replace(/\\/g, '/')}` }, [0, {}]]).catch(() => {});
      await sleep(600);
      await this.bridge('workbench.action.files.revert').catch(() => {});
      await this.bridge('workbench.action.closeActiveEditor').catch(() => {});
      await this.bridge('notifications.clearAll').catch(() => {});
    }
  }

  installVsix(vsix) {
    const cli = cliFor(this.exe);
    const q = (s) => (cli.shell ? `"${s}"` : s);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    for (const k of Object.keys(env)) if (/^VSCODE_/i.test(k)) delete env[k];
    const r = spawnSync(q(cli.cmd), ['--install-extension', q(vsix), '--extensions-dir', q(this.w.ext), '--user-data-dir', q(this.w.data), '--force'], { encoding: 'utf8', shell: cli.shell, timeout: 240000, env, windowsHide: true });
    return { ok: r.status === 0, out: `${(r.stdout || '').trim().split('\n').pop()} ${(r.stderr || '').trim().split('\n').pop()}`.trim() };
  }

  /** Test the SOURCE fix without repackaging: lays a freshly built dist/ over the installed copy in the throwaway profile only. */
  overlayDist(distDir) {
    const inst = fs.readdirSync(this.w.ext).find((d) => /(^|\.)jobs-\d/.test(d));
    if (!inst) throw new Error('the jobs extension is not installed in the throwaway profile');
    for (const f of ['jobs.js', 'extension.js', 'background.js']) fs.copyFileSync(path.join(distDir, f), path.join(this.w.ext, inst, 'dist', f));
    // The manifest too: a command added since the installed VSIX was cut has no entry in its package.json, so Home would have no card for it.
    fs.copyFileSync(path.join(extRoot, 'package.json'), path.join(this.w.ext, inst, 'package.json'));
    // The extension agents (`contributes.chatAgents` paths) ship as files beside the manifest.
    if (fs.existsSync(path.join(extRoot, 'agents'))) fs.cpSync(path.join(extRoot, 'agents'), path.join(this.w.ext, inst, 'agents'), { recursive: true });
    return inst;
  }

  /**
   * The loopback REST stand-ins, wired the way sandbox/run.mjs wires them. The GitHub Enterprise relay (sandbox/lib/ghRelay.mjs,
   * answers from the gh stand-in) and the Jira Data Center REST stand-in (sandbox/lib/jiraRest.mjs, serves the world files) start in THIS
   * process; the window gets JOBS_GITHUB_API_URL, JOBS_JIRA_URL and a fake JOBS_JIRA_PAT. The old MCP stand-in (servers/jira-dc.mjs) stays
   * behind `uvx` only for the Confluence half of the wizard proof, which is still an MCP connector.
   */
  async startStandIns() {
    const { startGhRelay } = await import(pathToFileURL(path.join(sandboxDir, 'lib', 'ghRelay.mjs')).href);
    const { startJiraRest } = await import(pathToFileURL(path.join(sandboxDir, 'lib', 'jiraRest.mjs')).href);
    this.opts.env = { ...(this.opts.env ?? {}) };
    const base = this.env();
    const pat = 'sbx-jira-token';
    this.relay = await startGhRelay(base);
    this.jira = await startJiraRest({ ...base, JOBS_JIRA_PAT: pat });
    this.opts.env.JOBS_GITHUB_API_URL = this.relay.url;
    this.opts.env.JOBS_JIRA_URL = this.jira.url;
    this.opts.env.JOBS_JIRA_PAT = pat;
    this.opts.env.JOBS_GITHUB_TOKEN = 'sbx-gh-token'; // the relay only checks a Bearer is present; the env source keeps the chain from falling to `gh` (which files a credential-fallback incident)
    this.copilotAgentsDir = path.join(this.w.home, '.copilot', 'agents');
    return { githubApi: this.relay.url, jiraUrl: this.jira.url };
  }

  async stopStandIns() {
    await this.relay?.close?.().catch?.(() => {});
    await this.jira?.close?.().catch?.(() => {});
    this.relay = this.jira = undefined;
  }

  /** The files under the throwaway home's ~/.copilot/agents (the product must write none; the agents ship in the extension). */
  copilotAgentFiles() {
    const d = path.join(this.w.home, '.copilot', 'agents');
    try {
      return fs.readdirSync(d);
    } catch {
      return [];
    }
  }

  /** The environment of the VS Code process: stand-ins first on PATH, a throwaway home, the stand-in worlds. */
  env() {
    const w = this.w;
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE; // a parent that is itself an Electron/Node host leaks this and turns Code.exe into plain node
    for (const k of Object.keys(env)) if (/^VSCODE_/i.test(k)) delete env[k]; // never part of the window this was started from
    for (const k of Object.keys(env)) if (/^(JIRA_|CONFLUENCE_|ATLASSIAN_|JOBS_|GH_TOKEN|GITHUB_TOKEN|GH_HOST|GH_ENTERPRISE)/.test(k)) delete env[k];
    const real = os.homedir();
    const PATH = [w.standBin, path.join(sandboxDir, 'bin'), process.env.PATH ?? process.env.Path ?? ''].join(path.delimiter);
    Object.assign(env, w.gitEnv, {
      PATH,
      JOBS_SANDBOX_JOURNAL: w.journal,
      JOBS_SANDBOX_STATE: w.state,
      JOBS_SANDBOX_NODE: process.execPath,
      JOBS_SANDBOX_REAL_HOME: real,
      JOBS_SANDBOX_MODEL: w.modelScript, // the stand-ins read their worlds from this file's folder
      JOBS_SANDBOX_TICKET: path.join(w.state, 'ticket.json'),
      // The Atlassian stand-in lists jira_* tools only when a token is present; the extension passes the one it was given.
      E2E_MODEL_SCRIPT: w.modelScript,
      E2E_MODEL_JOURNAL: w.modelJournal,
      E2E_BRIDGE_DIR: w.bridge,
      JOBS_NO_SIGN_IN: '1', // the throwaway window never writes to what this PC starts at sign-in
      // Rust and node tools keep their real toolchain even though HOME is a throwaway (Expose: live build, toolchain check).
      CARGO_HOME: process.env.CARGO_HOME ?? path.join(real, '.cargo'),
      RUSTUP_HOME: process.env.RUSTUP_HOME ?? path.join(real, '.rustup'),
      ...(this.opts.env ?? {}),
    });
    if (WIN) env.Path = env.PATH;
    return env;
  }

  async launch({ extraArgs = [] } = {}) {
    const w = this.w;
    const port = 9400 + Math.floor(Math.random() * 500);
    this.port = port;
    this.child = spawn(
      this.exe,
      [
        w.repo,
        '--extensions-dir', w.ext,
        '--user-data-dir', w.data,
        `--remote-debugging-port=${port}`,
        `--extensionDevelopmentPath=${w.companion}`,
        '--disable-workspace-trust',
        '--skip-welcome',
        '--skip-release-notes',
        '--new-window',
        '--disable-gpu-sandbox',
        '--inspect-extensions=' + (port + 1000),
        ...extraArgs,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], detached: false, env: this.env(), windowsHide: false },
    );
    this.child.stdout.on('data', (d) => (this.childLog += String(d)));
    this.child.stderr.on('data', (d) => (this.childLog += String(d)));
    this.exited = false;
    this.child.on('exit', (code) => {
      this.exited = true;
      this.exitCode = code;
    });
    const version = await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/json/version`)).json(), 'CDP endpoint', 90000, 500);
    this.cdp = new Cdp(version.webSocketDebuggerUrl);
    await this.cdp.ready;
    this.cdp.on((m) => {
      if (m.method === 'Runtime.consoleAPICalled') this.events.push({ kind: `console.${m.params.type}`, text: m.params.args.map((a) => a.value ?? a.description ?? '').join(' '), session: m.sessionId });
      if (m.method === 'Runtime.exceptionThrown') this.events.push({ kind: 'exception', text: m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text, session: m.sessionId });
      if (m.method === 'Log.entryAdded') this.events.push({ kind: `log.${m.params.entry.level}`, text: m.params.entry.text, url: m.params.entry.url, session: m.sessionId });
      if (m.method === 'Target.targetInfoChanged') {
        for (const [k, v] of this.sessions) if (v.targetId === m.params.targetInfo.targetId) this.sessions.set(k, m.params.targetInfo);
      }
      if (m.method === 'Target.attachedToTarget') {
        const sid = m.params.sessionId;
        this.sessions.set(sid, m.params.targetInfo);
        for (const d of ['Runtime.enable', 'Log.enable', 'Page.enable']) this.cdp.send(d, {}, sid).catch(() => {});
        this.cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sid).catch(() => {});
        this.cdp.send('Runtime.runIfWaitingForDebugger', {}, sid).catch(() => {});
      }
      if (m.method === 'Target.detachedFromTarget') this.sessions.delete(m.params.sessionId);
    });
    await this.cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    await this.cdp.send('Target.setDiscoverTargets', { discover: true });
    for (const t of (await this.cdp.send('Target.getTargets')).targetInfos) {
      if (t.type === 'page') this.cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true }).catch(() => {});
    }
    const wb = await waitFor(() => [...this.sessions.entries()].find(([, t]) => t.type === 'page' && /workbench/.test(t.url)), 'workbench target', 120000, 500);
    this.wb = wb[0];
    // The window is never activated (it sits on the other monitor while the user works): make every page believe it has focus, so
    // real key input and focus-dependent widgets behave as in a foreground window.
    await this.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, this.wb).catch(() => {});
    this.extLog = [];
    this.attachExtHost().catch((e) => this.extLog.push({ t: Date.now(), text: `[e2e] could not attach to the extension host inspector: ${e.message}` }));
    this.placement = this.placeWindow(this.opts.screen ?? 'secondary');
    await waitFor(() => this.eval(this.wb, "!!document.querySelector('.monaco-workbench')"), 'workbench DOM', 60000);
    await this.installObservers();
  }

  /**
   * Moves the throwaway window onto a non-primary monitor WITHOUT activating it (SetWindowPos with SWP_NOACTIVATE|SWP_NOZORDER on the
   * main window of the process this rig spawned, found by pid; no other window is touched). One monitor only: the window is minimised
   * without activation and the report says so. Windows only; elsewhere it is left where the OS put it.
   */
  placeWindow(which) {
    if (!WIN) return { moved: false, note: 'window placement is implemented for Windows only' };
    const ps = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System; using System.Runtime.InteropServices;
public class W { [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); }
"@
$p = Get-Process -Id ${this.child.pid} -ErrorAction Stop
$h = $null
for ($i = 0; $i -lt 40 -and (-not $h -or $h -eq [IntPtr]::Zero); $i++) { $p.Refresh(); $h = $p.MainWindowHandle; if (-not $h -or $h -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 250 } }
if (-not $h -or $h -eq [IntPtr]::Zero) { 'nowindow'; exit 0 }
$screens = [System.Windows.Forms.Screen]::AllScreens
$sec = $screens | Where-Object { -not $_.Primary } | Select-Object -First 1
if ($sec -and '${which}' -ne 'primary') {
  $b = $sec.WorkingArea
  [W]::ShowWindow($h, 4) | Out-Null
  [W]::SetWindowPos($h, [IntPtr]::Zero, $b.X + 10, $b.Y + 10, $b.Width - 20, $b.Height - 20, 0x0214) | Out-Null
  "secondary $($sec.DeviceName) $($b.X),$($b.Y) $($b.Width)x$($b.Height)"
} elseif ('${which}' -eq 'primary') {
  [W]::ShowWindow($h, 4) | Out-Null
  'primary-shown-no-activate'
} else {
  [W]::ShowWindow($h, 7) | Out-Null
  'single-monitor-minimised'
}`;
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    const note = (r.stdout || '').trim() || (r.stderr || '').trim().slice(0, 200);
    return { moved: /^secondary/.test(note), note };
  }

  /** Stops exactly the process tree this rig started. */
  async stop() {
    await this.stopStandIns().catch(() => {});
    try {
      this.cdp?.close();
      this.extCdp?.close();
    } catch {}
    const pid = this.child?.pid;
    if (pid && !this.exited) {
      if (WIN) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
      else {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {}
      }
      await sleep(2000);
    }
  }

  // ---------------------------------------------------------------------------------------- evaluation

  async eval(sid, expression, { awaitPromise = true } = {}) {
    // Inside a webview the page is the nested #active-frame document; `document` is rebound to it.
    const isFrame = this.sessions.get(sid)?.type === 'iframe';
    const wrapped = `(function (document) { return ${expression}; })((document.getElementById('active-frame') || {}).contentDocument || document)`;
    const r = await this.cdp.send('Runtime.evaluate', { expression: isFrame ? wrapped : expression, returnByValue: true, awaitPromise }, sid);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
  wbEval(expression) {
    return this.eval(this.wb, expression);
  }

  async installObservers() {
    // Records every toast, dialog and quick-input the workbench shows, with a timestamp, so evidence is not lost to a toast
    // that disappears between two polls. Re-installed after any window reload.
    await this.wbEval(`(() => {
      if (window.__e2e) return true;
      const log = (window.__e2e = { toasts: [], dialogs: [], t0: Date.now() });
      const textOf = (el) => (el ? el.textContent.replace(/\\s+/g, ' ').trim() : '');
      const scan = () => {
        for (const t of document.querySelectorAll('.notifications-toasts .notification-toast, .notifications-center .notification-list-item')) {
          const msg = textOf(t.querySelector('.notification-list-item-message'));
          if (!msg) continue;
          const buttons = [...t.querySelectorAll('.notification-list-item-buttons-container .monaco-button')].map(textOf);
          const sev = (t.querySelector('.notification-list-item-icon') || {}).className || '';
          const key = msg + '|' + buttons.join(',');
          if (!log.toasts.some((x) => x.key === key && Date.now() - x.t < 30000)) log.toasts.push({ key, t: Date.now(), msg, buttons, severity: /error/.test(sev) ? 'error' : /warning/.test(sev) ? 'warning' : 'info' });
        }
        for (const d of document.querySelectorAll('.monaco-dialog-box')) {
          const msg = textOf(d.querySelector('.dialog-message-text'));
          const detail = textOf(d.querySelector('.dialog-message-detail'));
          const buttons = [...d.querySelectorAll('.dialog-buttons .monaco-button')].map(textOf);
          const key = msg + '|' + detail;
          if (!log.dialogs.some((x) => x.key === key && Date.now() - x.t < 30000)) log.dialogs.push({ key, t: Date.now(), msg, detail, buttons });
        }
      };
      new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, characterData: true });
      setInterval(scan, 250);
      return true;
    })()`);
  }
  async seen(kind, sinceMs = 0) {
    const shown = await this.wbEval(`window.__e2e ? window.__e2e.${kind}.filter((x) => x.t >= ${sinceMs}) : []`);
    return kind === 'toasts' ? [...shown, ...this.bell(sinceMs)] : shown;
  }

  /** What J.O.B.S said in its bell: its messages go there and not to VS Code notifications, unless switched on. */
  bell(sinceMs = 0) {
    try {
      const file = path.join(this.w.data, 'User', 'globalStorage', 'filipemlsilva.jobs', 'notify-history.json');
      return JSON.parse(fs.readFileSync(file, 'utf8')).entries.flatMap((e) => e.lines.map((msg, i) => ({ t: e.lineAts?.[i] ?? e.lastAt, msg, bell: true }))).filter((x) => x.t >= sinceMs);
    } catch {
      return []; // nothing said yet
    }
  }

  // ---------------------------------------------------------------------------------------- input

  async key(type, k, code, mods = 0, vk) {
    return this.cdp.send('Input.dispatchKeyEvent', { type, key: k, code, modifiers: mods, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, this.wb);
  }
  async press(k, code, vk, mods = 0) {
    await this.key('rawKeyDown', k, code, mods, vk);
    await this.key('keyUp', k, code, mods, vk);
  }
  enter() {
    return this.press('Enter', 'Enter', 13);
  }
  escape() {
    return this.press('Escape', 'Escape', 27);
  }
  async typeText(text) {
    await this.cdp.send('Input.insertText', { text }, this.wb);
  }
  async mouseClick(x, y) {
    // A move beside the target first, then onto it, then a short pause: Chromium hit-tests (and routes into the webview's frame) on the move, so a
    // press that arrives with no move before it is sometimes swallowed (the first click after a layout change).
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x - 3, y: y - 2, button: 'none', buttons: 0 }, this.wb);
    await sleep(40);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await this.cdp.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0 }, this.wb);
      if (type !== 'mouseReleased') await sleep(type === 'mouseMoved' ? 80 : 50);
    }
  }

  // ---------------------------------------------------------------------------------------- workbench widgets

  quickInputOpen() {
    return this.wbEval(`(() => { const w = document.querySelector('.quick-input-widget'); return !!w && getComputedStyle(w).display !== 'none'; })()`);
  }
  quickInputState() {
    return this.wbEval(`(() => {
      const w = document.querySelector('.quick-input-widget');
      if (!w || getComputedStyle(w).display === 'none') return null;
      const input = w.querySelector('.quick-input-box input');
      const rows = [...w.querySelectorAll('.quick-input-list .monaco-list-row')].map((r) => ({ label: ((r.querySelector('.label-name') || r.querySelector('.monaco-icon-label-container')) || r).textContent.trim(), desc: ((r.querySelector('.label-description') || {}).textContent || '').trim(), focused: r.classList.contains('focused'), hl: !!r.querySelector('.highlight') }));
      const title = ((w.querySelector('.quick-input-title') || {}).textContent || '').trim();
      return { value: input ? input.value : '', placeholder: input ? input.placeholder : '', title, rows, message: ((w.querySelector('.quick-input-message') || {}).textContent || '').trim() };
    })()`);
  }
  async runPalette(title, { exact = true } = {}) {
    // Every failure inside a round comes BEFORE Enter (nothing ran). A round that lost the box (another quick pick took its place) is tried once more
    // from a fresh palette; "no command titled" is an answer, not a lost box (cards.mjs runs a palette-hidden command by id on it), so it is not retried.
    for (let round = 1; ; round++) {
      try {
        return await this.paletteRound(title, exact);
      } catch (e) {
        if (round === 2 || e?.answer) throw e;
        console.log(`[rig] palette "${title}": ${e?.message ?? e}; opening the palette again`);
      }
    }
  }

  async paletteRound(title, exact) {
    // Close whatever quick input is open first: a command run by id through the bridge (not awaited) can raise its own quick pick seconds later, and
    // one that takes the palette's place swallows the typing (found on CI: J01 typed into F04's "Testing: what next?" and a "Today | Yesterday" pick).
    for (let i = 0; i < 4 && (await this.quickInputOpen().catch(() => false)); i++) {
      await this.escape().catch(() => {});
      await sleep(200);
    }
    const isPalette = (s) => !!s && s.value.startsWith('>'); // the command palette's box holds ">" before the typed text; a command's own pick does not
    // F1 can land before the workbench takes keys (first call after launch): press again until the box is really open.
    for (let attempt = 1; attempt <= 4; attempt++) {
      // From the second try on, ask the workbench for the palette through the companion's command bridge (F1 goes to the focused webview frame when
      // one has the keyboard, and a webview that just changed layout does not always hand it back).
      if (attempt >= 2) await this.bridge('workbench.action.showCommands').catch(() => {});
      else await this.press('F1', 'F1', 112);
      if (await waitFor(async () => isPalette(await this.quickInputState()), 'the command palette', attempt === 4 ? 8000 : 3000, 100).catch(() => false)) break;
      if (attempt === 4) throw new Error('timed out waiting for the command palette (F1 pressed 4 times)');
    }
    await this.typeText(title);
    const want = title.toLowerCase();
    const exactRow = (s) => s?.rows.find((r) => r.label.toLowerCase() === want);
    // Read the rows only when they are the palette's matches for the typed text: the box is the palette and holds the text, and the rows show the
    // matched letters (or say nothing matches). Before that they are its recently used list, whose row 0 is whatever ran last. A list with no
    // highlight that holds still for 1.5 s counts too (a match the palette does not mark).
    const typed = (s) => isPalette(s) && s.value.replace(/^>\s*/, '').toLowerCase() === want;
    const marked = (s) => s.rows.length === 0 || s.rows.some((r) => r.hl || /^no matching commands/i.test(r.label));
    let seen = null;
    let sig = '';
    let since = 0;
    const st = await waitFor(async () => {
      const s = (seen = await this.quickInputState());
      if (!typed(s)) return null;
      if (marked(s)) return s;
      const now = s.rows.map((r) => r.label).join('\n');
      if (now !== sig) [sig, since] = [now, Date.now()];
      return Date.now() - since >= 1500 ? s : null;
    }, `the palette's matches for "${title}"`, 8000, 100).catch((e) => {
      throw new Error(`${e.message} (the box: ${seen ? `"${seen.value}", ${seen.rows.length} rows: ${seen.rows.slice(0, 4).map((r) => r.label).join(' | ')}` : 'closed'})`);
    });
    const row = exactRow(st) ?? (exact ? undefined : st.rows.find((r) => !/^no matching commands/i.test(r.label)));
    if (!row) {
      await this.escape();
      throw Object.assign(new Error(`palette: no command titled "${title}" (saw: ${st.rows.slice(0, 5).map((r) => r.label).join(' | ')})`), { answer: true });
    }
    // Walk the focus to the wanted row with the arrow keys, and press Enter only once the FOCUSED row is it (the list can still re-filter between the read and the keys).
    for (let tries = 0; ; tries++) {
      const s = (await this.quickInputState()) ?? { rows: [] };
      const wi = s.rows.findIndex((r) => r.label === row.label);
      const fi = Math.max(0, s.rows.findIndex((r) => r.focused));
      if (wi >= 0 && s.rows[fi]?.label === row.label) break;
      if (tries === 6) {
        await this.escape();
        throw new Error(`palette: could not focus "${row.label}" (focused: ${s.rows[fi]?.label ?? 'none'})`);
      }
      if (wi >= 0) for (let i = 0; i < Math.abs(wi - fi); i++) await this.press(wi > fi ? 'ArrowDown' : 'ArrowUp', wi > fi ? 'ArrowDown' : 'ArrowUp', wi > fi ? 40 : 38);
      await sleep(150);
    }
    await this.enter();
    return row.label;
  }

  /** Runs a contributed command by id through the palette, using its manifest title. */
  runId(id) {
    this.titles ??= Object.fromEntries(JSON.parse(fs.readFileSync(path.join(extRoot, 'package.json'), 'utf8')).contributes.commands.map((c) => [c.command, c.title]));
    const title = this.titles[id];
    if (!title) throw new Error(`no contributed command ${id}`);
    return this.runPalette(title);
  }

  /** Answers a QuickPick: picks the first row whose label matches, or types a value for an input box. */
  async pickRow(re) {
    const st = await waitFor(async () => {
      const s = await this.quickInputState();
      return s && s.rows.length ? s : null;
    }, 'a quick pick with rows', 15000, 150);
    const idx = st.rows.findIndex((r) => re.test(r.label) || re.test(r.desc));
    if (idx < 0) throw new Error(`quick pick has no row matching ${re} (rows: ${st.rows.map((r) => r.label).join(' | ')})`);
    // Rows may be filtered/focused already; navigate from the focused row.
    const focused = Math.max(0, st.rows.findIndex((r) => r.focused));
    const delta = idx - focused;
    for (let i = 0; i < Math.abs(delta); i++) await this.press(delta > 0 ? 'ArrowDown' : 'ArrowUp', delta > 0 ? 'ArrowDown' : 'ArrowUp', delta > 0 ? 40 : 38);
    await sleep(80);
    await this.enter();
    return st.rows[idx].label;
  }
  async answerInput(value) {
    await waitFor(() => this.quickInputOpen(), 'an input box', 15000, 150);
    await this.wbEval(`(() => { const i = document.querySelector('.quick-input-widget .quick-input-box input'); i.focus(); i.select(); return true; })()`);
    if (value) await this.typeText(value);
    await sleep(100);
    await this.enter();
  }

  dialogState() {
    return this.wbEval(`(() => {
      const d = document.querySelector('.monaco-dialog-box');
      if (!d) return null;
      const textOf = (el) => (el ? el.textContent.replace(/\\s+/g, ' ').trim() : '');
      return { message: textOf(d.querySelector('.dialog-message-text')), detail: textOf(d.querySelector('.dialog-message-detail')), buttons: [...d.querySelectorAll('.dialog-buttons .monaco-button')].map(textOf), checkbox: !!d.querySelector('.dialog-checkbox-row') };
    })()`);
  }
  async waitDialog(re, ms = 20000) {
    return waitFor(async () => {
      const d = await this.dialogState();
      return d && (!re || re.test(d.message + ' ' + d.detail)) ? d : null;
    }, `a dialog ${re ?? ''}`, ms, 150);
  }
  /** Clicks a dialog button by label (regex), with a real mouse click on its centre. */
  async clickDialog(re) {
    const box = await this.wbEval(`(() => {
      const b = [...document.querySelectorAll('.monaco-dialog-box .dialog-buttons .monaco-button')].find((x) => ${re}.test(x.textContent.trim()));
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, label: b.textContent.trim() };
    })()`);
    if (!box) throw new Error(`dialog has no button matching ${re}`);
    await this.mouseClick(box.x, box.y);
    await waitFor(async () => !(await this.dialogState()), 'the dialog to close', 8000, 100).catch(() => {});
    return box.label;
  }

  /**
   * The approver: answers modal dialogs from a scripted list, like the sandbox's approvals.json. Each rule is
   * `{ match: RegExp (on title + detail), button: RegExp, once?: true }`; the first unused matching rule wins. A dialog no rule
   * matches is declined (its Cancel button, else Escape) and recorded as UNSCRIPTED: there is no auto-approve anywhere.
   */
  startApprover() {
    this.rules = [];
    this.dialogLog = [];
    this.approverOn = true;
    this.approverBusy = false;
    this.approverTimer = setInterval(() => void this.approverTick(), 200);
    return this.rules;
  }
  stopApprover() {
    this.approverOn = false;
    clearInterval(this.approverTimer);
  }
  addRule(match, button, opts = {}) {
    const r = { match, button, used: 0, ...opts };
    this.rules.push(r);
    return r;
  }
  /**
   * The in-page ask card (`.askcard[data-ask]`) whose text matches `textRe`. With the cockpit showing, 2.5.x routes questions into these cards instead of a native modal dialog
   * (src/cockpit/pageAskVscode.ts), so the approver (which only answers `.monaco-dialog-box`) never sees them. Resolves { sid, id, text, buttons }.
   */
  async waitCard(textRe, ms = 30000) {
    const pred = `[...document.querySelectorAll('.askcard[data-ask]')].some((c) => new RegExp(${JSON.stringify(textRe.source)}, ${JSON.stringify(textRe.flags)}).test(c.innerText.replace(/\\s+/g, ' ')))`;
    const sid = await this.findWebview(pred, ms);
    const card = await this.eval(sid, `(() => { const c = [...document.querySelectorAll('.askcard[data-ask]')].find((c) => new RegExp(${JSON.stringify(textRe.source)}, ${JSON.stringify(textRe.flags)}).test(c.innerText.replace(/\\s+/g, ' '))); return { id: c.dataset.ask, text: c.innerText.replace(/\\s+/g, ' '), buttons: [...c.querySelectorAll('[data-act=ask]')].map((b) => b.textContent.trim()) }; })()`);
    return { sid, ...card };
  }
  /** Press the button of an ask card (found by waitCard) whose label matches `buttonRe`. Returns the label pressed, or undefined when none matched. */
  async pressCard(card, buttonRe) {
    return this.eval(card.sid, `(() => { const c = document.querySelector('.askcard[data-ask=' + JSON.stringify(${JSON.stringify(card.id)}) + ']'); const b = c && [...c.querySelectorAll('[data-act=ask]')].find((x) => new RegExp(${JSON.stringify(buttonRe.source)}, ${JSON.stringify(buttonRe.flags)}).test(x.textContent.trim())); if (!b) return undefined; b.click(); return b.textContent.trim(); })()`);
  }
  /** Wait for the ask card matching `textRe` and press the button matching `buttonRe`: the in-page counterpart of addRule(match, button). */
  async answerCard(textRe, buttonRe, ms = 30000) {
    const card = await this.waitCard(textRe, ms);
    const pressed = await this.pressCard(card, buttonRe);
    return { ...card, pressed };
  }
  async approverTick() {
    if (!this.approverOn || this.approverBusy || this.approverPaused) return;
    this.approverBusy = true;
    try {
      const d = await this.dialogState();
      if (!d) return;
      const text = `${d.message} ${d.detail}`;
      const rule = this.rules.find((r) => (!r.once || r.used === 0) && r.match.test(text));
      let clicked;
      if (rule) {
        rule.used++;
        try {
          clicked = await this.clickDialog(rule.button);
        } catch (e) {
          clicked = `ERR ${e.message}`;
        }
      } else {
        try {
          clicked = await this.clickDialog(/^(cancel|no|not now|close)$/i);
        } catch {
          await this.escape();
          clicked = 'Escape';
        }
      }
      this.dialogLog.push({ t: Date.now(), message: d.message, detail: d.detail.slice(0, 600), buttons: d.buttons, answered: clicked, scripted: !!rule });
    } catch {
      // the dialog closed under us
    } finally {
      this.approverBusy = false;
    }
  }

  /** The editor tabs of the window (label, active). */
  tabs() {
    return this.wbEval(`[...document.querySelectorAll('.tabs-container .tab')].map((t) => ({ label: (t.querySelector('.label-name') || t).textContent.trim(), active: t.classList.contains('active') }))`);
  }

  toastsNow() {
    return this.wbEval(`(() => [...document.querySelectorAll('.notifications-toasts .notification-toast')].map((t) => ({ msg: t.querySelector('.notification-list-item-message')?.textContent.replace(/\\s+/g, ' ').trim() || '', buttons: [...t.querySelectorAll('.notification-list-item-buttons-container .monaco-button')].map((b) => b.textContent.trim()) })))()`);
  }
  async clickToastButton(msgRe, btnRe) {
    const box = await waitFor(
      () =>
        this.wbEval(`(() => {
      for (const t of document.querySelectorAll('.notifications-toasts .notification-toast')) {
        if (!${msgRe}.test(t.textContent)) continue;
        const b = [...t.querySelectorAll('.notification-list-item-buttons-container .monaco-button')].find((x) => ${btnRe}.test(x.textContent.trim()));
        if (b) { const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, label: b.textContent.trim() }; }
      }
      return null;
    })()`),
      `toast ${msgRe} with button ${btnRe}`,
      15000,
      150,
    );
    await this.mouseClick(box.x, box.y);
    return box.label;
  }
  async dismissToasts() {
    await this.wbEval(`(() => { for (const b of document.querySelectorAll('.notifications-toasts .codicon-notifications-clear, .notifications-toasts .clear-notification-action, .notifications-toasts .codicon-close')) { b.click(); } return true; })()`).catch(() => {});
  }

  // ---------------------------------------------------------------------------------------- webviews

  /** The content frames of the open webviews (sessions of iframe type that hold an #app / body), with whether they are visible. */
  async webviews() {
    const out = [];
    for (const [sid, t] of this.sessions) {
      if (t.type !== 'iframe' || !/vscode-webview/.test(t.url)) continue;
      try {
        const info = await this.eval(sid, `(() => { const b = document.body; if (!b || !b.innerText) return null; return { title: (document.querySelector('h1') || {}).textContent || document.title || '', len: b.innerText.length }; })()`);
        if (info && info.len > 0) {
          const vis = await this.frameBox(sid);
          out.push({ sid, title: String(info.title).trim(), len: info.len, visible: !!vis, box: vis });
        }
      } catch {}
    }
    return out;
  }
  /** The on-screen box of a webview frame inside the workbench (or null when hidden). */
  async frameBox(sid) {
    const info = this.sessions.get(sid);
    const m = /vscode-webview:\/\/([^/]+)/.exec(info.url) ?? [];
    return this.wbEval(`(() => {
      const f = [...document.querySelectorAll('iframe')].find((i) => i.src.includes(${JSON.stringify(m[1] ?? 'vscode-webview')}));
      if (!f) return null;
      const cs = getComputedStyle(f); const b = f.getBoundingClientRect();
      let el = f; while (el) { const s = getComputedStyle(el); if (s.visibility === 'hidden' || s.display === 'none') return null; el = el.parentElement; }
      return b.width > 40 && b.height > 40 ? { x: b.x, y: b.y, w: b.width, h: b.height } : null;
    })()`);
  }
  /** The visible webview whose page satisfies a JS predicate (an expression over `document`). */
  async findWebview(pred, ms = 30000) {
    return waitFor(async () => {
      for (const [sid, t] of this.sessions) {
        if (t.type !== 'iframe' || !/vscode-webview/.test(t.url)) continue;
        try {
          if (!(await this.eval(sid, `!!(${pred})`))) continue;
          if (await this.frameBox(sid)) return sid;
        } catch {}
      }
      return null;
    }, `a visible webview where ${pred}`, ms, 400);
  }
  async clickIn(sid, selector, { real = true } = {}) {
    const box = await waitFor(
      () =>
        this.eval(sid, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; e.scrollIntoView({block:'center'}); const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !e.disabled ? { x: r.x + r.width/2, y: r.y + r.height/2 } : null; })()`),
      `element ${selector}`,
      20000,
      200,
    );
    const off = await this.frameBox(sid);
    if (real && off) {
      await this.mouseClick(box.x + off.x, box.y + off.y);
    } else {
      await this.eval(sid, `document.querySelector(${JSON.stringify(selector)}).click()`);
    }
  }
  // Only a VISIBLE element counts (PO mode hides the tracker column; a hidden row must never be matched or clicked).
  async clickText(sid, selector, textRe) {
    const idx = await this.eval(sid, `(() => { const els = [...document.querySelectorAll(${JSON.stringify(selector)})]; const i = els.findIndex((e) => ${textRe}.test(e.textContent.trim()) && !e.disabled && e.getClientRects().length > 0); return i; })()`);
    if (idx < 0) throw new Error(`no ${selector} matching ${textRe}`);
    await this.eval(sid, `(() => { const els = [...document.querySelectorAll(${JSON.stringify(selector)})]; els.filter((e) => ${textRe}.test(e.textContent.trim()) && !e.disabled && e.getClientRects().length > 0)[0].scrollIntoView({block:'center'}); return true; })()`);
    const box = await this.eval(sid, `(() => { const e = [...document.querySelectorAll(${JSON.stringify(selector)})].filter((x) => ${textRe}.test(x.textContent.trim()) && !x.disabled && x.getClientRects().length > 0)[0]; const r = e.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 }; })()`);
    const off = await this.frameBox(sid);
    if (off) await this.mouseClick(box.x + off.x, box.y + off.y);
    else await this.eval(sid, `[...document.querySelectorAll(${JSON.stringify(selector)})].filter((x) => ${textRe}.test(x.textContent.trim()) && !x.disabled && x.getClientRects().length > 0)[0].click()`);
  }
  text(sid) {
    return this.eval(sid, 'document.body.innerText');
  }

  // ---------------------------------------------------------------------------------------- screenshots

  async shot(file) {
    // A minimised window never paints and captureScreenshot then waits forever: give up after 20 s with a clear error.
    const r = await Promise.race([this.cdp.send('Page.captureScreenshot', { format: 'png' }, this.wb), sleep(20000).then(() => { throw new Error('captureScreenshot timed out (window minimised? run with --screen primary)'); })]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  }

  // ---------------------------------------------------------------------------------------- the command bridge

  /** Runs a command (with arguments) inside the extension host through the test companion. */
  async bridge(cmd, args = [], extra = {}, ms = 30000) {
    const id = crypto.randomBytes(5).toString('hex');
    fs.writeFileSync(path.join(this.w.bridge, `req-${id}.json`), JSON.stringify({ cmd, args, ...extra }));
    const resFile = path.join(this.w.bridge, `res-${id}.json`);
    const res = await waitFor(() => (fs.existsSync(resFile) ? JSON.parse(fs.readFileSync(resFile, 'utf8')) : null), `bridge answer for ${cmd}`, ms, 150);
    fs.unlinkSync(resFile);
    return res;
  }

  // ---------------------------------------------------------------------------------------- logs

  /** The extension host's own console, over its inspector port (--inspect-extensions): where J.O.B.S writes its [jobs-*] lines. */
  async attachExtHost() {
    const targets = await waitFor(async () => {
      const r = await (await fetch(`http://127.0.0.1:${this.port + 1000}/json`)).json();
      return r.length ? r : null;
    }, 'the extension host inspector', 60000, 300);
    this.extCdp = new Cdp(targets[0].webSocketDebuggerUrl);
    await this.extCdp.ready;
    this.extCdp.on((m) => {
      if (m.method === 'Runtime.consoleAPICalled') this.extLog.push({ t: Date.now(), type: m.params.type, text: m.params.args.map((a) => a.value ?? a.description ?? '').join(' ') });
      if (m.method === 'Runtime.exceptionThrown') this.extLog.push({ t: Date.now(), type: 'exception', text: m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text ?? '' });
    });
    await this.extCdp.send('Runtime.enable');
  }
  /** J.O.B.S's lines from the extension host console (optionally those matching `re`), oldest first. */
  extLines(re, since = 0) {
    return this.extLog.filter((e) => e.t >= since && (!re || re.test(e.text))).map((e) => e.text);
  }

  /** The extension host's console lines (forwarded to the renderer because the host runs with --inspect-extensions), cleaned. */
  consoleLines(re) {
    const out = [];
    for (const e of this.events) {
      if (!/^console\./.test(e.kind)) continue;
      const t = (e.text || '').replace(/%c/g, '').replace(/\(at console\..*$/s, '').replace(/^\[Extension Host\]\s*/, '').replace(/\s+color:.*$/s, '').trim();
      if (!t || (re && !re.test(t))) continue;
      if (out[out.length - 1] !== t) out.push(t);
    }
    return out;
  }

  /** Every log file VS Code wrote for this profile (extension host, output channels), concatenated. */
  logText(re) {
    const root = path.join(this.w.data, 'logs');
    const out = [];
    const walk = (d) => {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.log$/.test(e.name) && (!re || re.test(p))) {
          try {
            out.push(`### ${path.relative(root, p)}\n${fs.readFileSync(p, 'utf8')}`);
          } catch {}
        }
      }
    };
    walk(root);
    return out.join('\n');
  }
}
