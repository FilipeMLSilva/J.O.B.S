//
//   - the sidecar is launched from a build of `<root>/source` instead of the bundled binary. The first live
//     start builds it (`cargo build --release -p jobs-core`) while the bundled binary keeps running;
//   - a watcher on `<root>/source` (debounced) rebuilds on a Rust edit and hot-restarts the sidecar through the
//     manager's own handshake, and bundles the extension with esbuild on a TypeScript edit (one "Reload window"
//     prompt: the installed extension cannot swap its own module; the loader stub loads the exposed bundle);
//   - a failed build never replaces anything: the last good build keeps running, the error is shown and a
//     sanitised report is written (the same redaction pass as the breakage reports, asked of the sidecar);
//   - a missing cargo, node or npm is named, live mode stays off and a report is written.
//
// Processes, the file watcher, timers and the file system's clock are injected (`LivePorts`), so a test never
// starts cargo. This executes code the user edited: that is exactly what live mode means (see loader.ts).

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { resolveRoot, type ExposeSidecar } from './core.js';
import { LIVE_LABEL, LIVE_POINTER_FILE, exeName, liveDirOf, readLiveBinary, readLivePointer, type LivePointer } from './liveBinary.js';
import type { BuildPorts } from './source.js';

export { LIVE_LABEL } from './liveBinary.js';

export const RELOAD = 'Reload Window';
export const SHOW_OUTPUT = 'Show the output';
export const OPEN_REPORT = 'Open the report';
export const LIVE_SETTING_OFF = 'Turn live mode off';

/** What the warning modal says once the source is editable: the compiled-in guarantees stop being guarantees. */
export const LIVE_GUARANTEE_NOTE =
  'While live mode is on, J.O.B.S runs the Rust and TypeScript you edit in the exposed source. The safety rules (mode lock, merge only on your click, secret scan, approval before writes, kill switch, budget) are compiled code: the guarantees of the shipped build no longer hold, they are whatever your edit leaves of them. Every trace, incident report and submission.md carries the hash of your edits. The way back is to uninstall and reinstall the shipped VSIX.';

/** The security note: the extension executes the bundle the user edited. */
export const LIVE_SECURITY_NOTE =
  'Live mode executes code you (or anything that can write to the exposed folder) edited: on the next window reload the extension loads <exposed folder>/source/extension/dist/jobs.js instead of its own bundle, and the sidecar is a build of <exposed folder>/source. Keep the exposed folder private to your account. If the exposed bundle fails to load, the shipped one is used and a report is written.';

export type LiveClass = 'rust' | 'ts' | 'tunables';

const IGNORED_DIRS = new Set(['target', 'node_modules', 'dist', 'out', '.git', '.cache', 'test-output', '.shipped']);

/** What a changed file (path relative to the exposed folder) asks for, or undefined when it asks for nothing. */
export function classifyChange(rel: string): LiveClass | undefined {
  const p = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (p === 'tunables.json') return 'tunables';
  if (!p.startsWith('source/')) return undefined;
  const inner = p.slice('source/'.length);
  const parts = inner.split('/');
  if (parts.some((x) => IGNORED_DIRS.has(x))) return undefined;
  if (parts[0] === 'extension' || parts[0] === 'headless') return /\.(ts|mts|mjs|js|cjs|json|css|svg|html)$/i.test(inner) ? 'ts' : undefined;
  if (inner === 'Cargo.toml' || inner === 'Cargo.lock') return 'rust';
  if (parts.length > 1 && /\.(rs|toml|txt|md|json|jsonl)$/i.test(inner)) return 'rust';
  return undefined;
}

export interface LiveStatus {
  text: string;
  tooltip: string;
  tone: 'ok' | 'busy' | 'warn';
}

export interface LiveHost {
  homeDir(): string;
  configuredPath(): string;
  platform(): string;
  now(): Date;
  /** `<globalStorage>/incident-reports`, where reports go. */
  reportsDir(): string;
  /** `jobs.expose.live`: on by default, toggleable; it only counts while the folder is exposed. */
  liveSetting(): boolean;
  setLiveSetting(on: boolean): Promise<void>;
  exposedMarker(root: string): boolean;
  hasUninstallMarker(root: string): boolean;
  info(message: string, ...buttons: string[]): Promise<string | undefined>;
  warn(message: string, ...buttons: string[]): Promise<string | undefined>;
  showOutput(): void;
  output(line: string): void;
  /** A progress notification with milestones: `report` replaces the shown message. */
  progress<T>(title: string, task: (report: (message: string) => void) => Promise<T>): Promise<T>;
  reloadWindow(): Promise<void>;
  openFile(path: string): Promise<void>;
  /** The "LIVE: running from exposed source" status item; undefined hides it. */
  status(status: LiveStatus | undefined): void;
  log(message: string): void;
}

export interface LivePorts extends BuildPorts {
  /** Watch `dir` recursively; `onChange` gets the changed path relative to `dir`. */
  watch(dir: string, onChange: (relPath: string) => void): { close(): void };
  env(): Record<string, string | undefined>;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface LiveSidecar extends ExposeSidecar {
  /** Restart the sidecar from `resolveCommand()`; rejects when the new process cannot start or fail its handshake. */
  hotRestart(): Promise<void>;
  /** A window attached to another window's sidecar owns no process and cannot restart it. */
  ownsProcess(): boolean;
}

export interface LiveOptions {
  /** Debounce for the file watcher. Default 800 ms. */
  debounceMs?: number;
  /** Called after a `tunables.json` change; the tunables wiring (tunables.ts) applies it live. */
  onTunables?: () => Promise<void> | void;
  /** Called after the live state changed (started, stopped, a build applied): the extension reloads the exposed state in the sidecar. */
  onApplied?: () => Promise<void> | void;
}

export type LiveStart = 'live' | 'off' | 'not-exposed' | 'no-source' | 'missing-tools' | 'not-owner';

const TOOL_HINT: Record<string, string> = {
  cargo: 'cargo (install Rust from https://rustup.rs)',
  node: 'node (install Node.js 18 or newer from https://nodejs.org)',
  npm: 'npm (it comes with Node.js)',
};

export async function sha256File(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const s = fs.createReadStream(file);
    s.on('data', (c) => hash.update(c));
    s.on('error', reject);
    s.on('end', () => resolve());
  });
  return hash.digest('hex');
}

const RUST_SKIP_DIRS = new Set(['target', 'node_modules', '.git', 'dist', 'out']);

/**
 * One hash of everything the Rust build reads from the exposed source: every `*.rs`, `Cargo.toml`, `Cargo.lock` and `build.rs`, and the
 * knowledge JSON the crates embed (`extension/src/knowledge/*.json`). Paths are sorted and hashed with their bytes, so the same tree is the same hash.
 */
export function rustSourceHash(srcDir: string): string {
  const files: string[] = [];
  const walk = (dir: string, rel: string): void => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!RUST_SKIP_DIRS.has(e.name)) walk(nodePath.join(dir, e.name), r);
      } else if (e.isFile() && (/\.rs$/.test(e.name) || e.name === 'Cargo.toml' || e.name === 'Cargo.lock' || /^extension\/src\/knowledge\/[^/]+\.json$/.test(r))) {
        files.push(r);
      }
    }
  };
  walk(srcDir, '');
  files.sort();
  const hash = crypto.createHash('sha256');
  for (const f of files) {
    hash.update(`${f}\0`);
    try {
      hash.update(fs.readFileSync(nodePath.join(srcDir, f)));
    } catch {
      hash.update('unreadable');
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

export class LiveEngine {
  /** The binary the manager launches (undefined = the bundled one). */
  private pointer: string | undefined;
  private good: LivePointer | undefined;
  private watcher: { close(): void } | undefined;
  private timer: unknown;
  private readonly pending = new Set<LiveClass>();
  private draining: Promise<void> | undefined;
  private stopped = true;
  private forcedOff = false;
  private reloadPending = false;
  private firstBuildDone = false;

  constructor(
    private readonly host: LiveHost,
    private readonly sidecar: LiveSidecar,
    private readonly ports: LivePorts,
    private readonly options: LiveOptions = {},
  ) {}

  // ---------------------------------------------------------------- where things are

  private root(): string | undefined {
    return resolveRoot(this.host.configuredPath(), this.host.homeDir());
  }
  private srcDir(root: string): string {
    return nodePath.join(root, 'source');
  }
  private extDir(root: string): string {
    return nodePath.join(this.srcDir(root), 'extension');
  }
  private liveDir(): string {
    return liveDirOf(this.host.homeDir());
  }
  /** Where cargo writes: `CARGO_TARGET_DIR` when the machine sets one, else `<source>/target`. */
  private targetDir(root: string): string {
    const env = this.ports.env().CARGO_TARGET_DIR;
    return env ? nodePath.resolve(env) : nodePath.join(this.srcDir(root), 'target');
  }

  /** Is live mode on right now? The setting, the folder exposed, no reinstall waiting, and no toolchain problem. */
  isLive(): boolean {
    const root = this.root();
    return !this.stopped && !this.forcedOff && root !== undefined && this.host.liveSetting() && this.host.exposedMarker(root) && !this.host.hasUninstallMarker(root);
  }

  /** The binary the sidecar manager should launch right now (undefined = bundled). */
  currentBinary(): string | undefined {
    if (this.pointer && this.host.liveSetting()) return this.pointer;
    return readLiveBinary({ home: this.host.homeDir(), configuredPath: this.host.configuredPath(), liveSetting: this.host.liveSetting() && !this.forcedOff });
  }

  isReloadPending(): boolean {
    return this.reloadPending;
  }

  // ---------------------------------------------------------------- start and stop

  /** Start live mode: check the toolchain, watch the source, and build it (the first live start builds). */
  async start(): Promise<LiveStart> {
    const root = this.root();
    if (!root || !this.host.liveSetting()) return this.off('off');
    if (!this.host.exposedMarker(root) || this.host.hasUninstallMarker(root)) return this.off('not-exposed');
    if (!fs.existsSync(nodePath.join(this.srcDir(root), 'Cargo.toml')) || !fs.existsSync(nodePath.join(this.extDir(root), 'package.json'))) {
      this.host.log('[jobs-live] the exposed folder has no source copy yet; live mode waits for it');
      return this.off('no-source');
    }
    if (!this.sidecar.ownsProcess()) {
      this.host.log('[jobs-live] another window owns the sidecar; this window does not restart it');
      return this.off('not-owner');
    }
    if (!this.stopped) return 'live';

    this.host.output(`== J.O.B.S live mode: ${LIVE_LABEL} (${root}) ==`);
    const found = await Promise.all(['cargo', 'node', 'npm'].map(async (t) => [t, await this.ports.probe(t)] as const));
    const missing = found.filter(([, v]) => !v).map(([t]) => TOOL_HINT[t] ?? t);
    if (missing.length > 0) {
      this.forcedOff = true;
      this.pointer = undefined;
      this.host.status(undefined);
      const message = `J.O.B.S live mode is off: ${missing.join('; ')} ${missing.length === 1 ? 'was' : 'were'} not found on this machine. The shipped J.O.B.S keeps running; install the missing tool and turn live mode on again.`;
      this.host.output(`!! ${message}`);
      const report = await this.writeReport('missing-tools', 'Live mode needs cargo, node and npm', [`Missing: ${missing.join('; ')}`, `Probed: ${found.map(([t, v]) => `${t}=${v ?? 'not found'}`).join(', ')}`]);
      void this.host.warn(message, ...(report ? [OPEN_REPORT] : [])).then((c) => {
        if (c === OPEN_REPORT && report) void this.host.openFile(report);
      });
      return 'missing-tools';
    }

    this.forcedOff = false;
    this.stopped = false;
    this.good = readLivePointer(this.liveDir());
    if (this.good && !this.pointer) this.pointer = this.good.binary;
    this.setStatus(this.good ? 'ok' : 'busy', this.good ? 'running the last build of your source; checking for changes' : 'first live start: building your source');
    this.watcher = this.ports.watch(root, (rel) => this.onFileChange(rel));
    // The first live start builds. A later start builds only when the Rust sources changed since the build that is running (hash in current.json);
    // cargo's own check of an unchanged workspace still takes seconds of the window's start.
    const rustHash = rustSourceHash(this.srcDir(root));
    if (this.good && this.good.rustHash === rustHash && this.pointer === this.good.binary && fs.existsSync(this.good.binary)) {
      this.host.output(`-- Rust sources unchanged (${rustHash.slice(0, 12)}); the start-up cargo build is skipped`);
      this.firstBuildDone = true;
      this.setStatus('ok', 'running your source (no change)');
      return 'live';
    }
    await this.buildRust(this.good ? 'start-up check' : 'first live start');
    return 'live';
  }

  private off(result: LiveStart): LiveStart {
    this.host.status(undefined);
    return result;
  }

  /** Stop watching and go back to the bundled sidecar. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) this.ports.clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
    this.watcher?.close();
    this.watcher = undefined;
    this.host.status(undefined);
    if (this.pointer) {
      this.pointer = undefined;
      this.reloadPending = false;
      if (this.sidecar.ownsProcess()) {
        try {
          await this.sidecar.hotRestart();
        } catch (err) {
          this.host.log(`[jobs-live] could not return to the bundled sidecar: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      await this.options.onApplied?.();
    }
  }

  /** The setting changed, or the exposed state did: bring the engine in line with it. */
  async sync(): Promise<LiveStart | 'stopped'> {
    const root = this.root();
    const want = root !== undefined && this.host.liveSetting() && this.host.exposedMarker(root) && !this.host.hasUninstallMarker(root);
    if (want && this.stopped) {
      this.forcedOff = false;
      return this.start();
    }
    if (!want && !this.stopped) {
      await this.stop();
      return 'stopped';
    }
    return want ? 'live' : 'off';
  }

  /** `J.O.B.S: Toggle live mode`. */
  async toggle(): Promise<boolean> {
    const next = !this.host.liveSetting();
    await this.host.setLiveSetting(next);
    await this.sync();
    return next;
  }

  dispose(): void {
    this.stopped = true;
    if (this.timer !== undefined) this.ports.clearTimeout(this.timer);
    this.watcher?.close();
    this.watcher = undefined;
  }

  // ---------------------------------------------------------------- watching

  private onFileChange(rel: string): void {
    const cls = classifyChange(rel);
    if (!cls || this.stopped) return;
    this.pending.add(cls);
    if (this.timer !== undefined) this.ports.clearTimeout(this.timer);
    this.timer = this.ports.setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, this.options.debounceMs ?? 800);
  }

  /** Run what the watcher collected, one build at a time; edits that arrive mid-build are picked up by the loop. */
  drain(): Promise<void> {
    this.draining ??= this.runDrain().finally(() => {
      this.draining = undefined;
    });
    return this.draining;
  }

  private async runDrain(): Promise<void> {
    while (this.pending.size > 0 && !this.stopped) {
      const batch = new Set(this.pending);
      this.pending.clear();
      if (batch.has('rust')) await this.buildRust('source edit');
      if (batch.has('ts')) await this.buildTs();
      if (batch.has('tunables')) {
        try {
          await this.options.onTunables?.();
        } catch (err) {
          this.host.log(`[jobs-live] tunables.json: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  // ---------------------------------------------------------------- the Rust build

  private async buildRust(reason: string): Promise<boolean> {
    const root = this.root();
    if (!root) return false;
    const srcDir = this.srcDir(root);
    const exe = exeName(this.host.platform());
    const built = nodePath.join(this.targetDir(root), 'release', exe);
    const rustHash = rustSourceHash(srcDir);
    this.setStatus('busy', `building your source (${reason})`);
    this.host.output(`-- cargo build --release -p jobs-core (${reason})`);
    const tail: string[] = [];
    let crates = 0;
    const first = !this.firstBuildDone && !this.good;
    const code = await this.host.progress(first ? 'J.O.B.S: first live start, building the exposed source' : 'J.O.B.S: rebuilding the exposed source', async (report) => {
      report(first ? 'Checking the toolchain: cargo, node, npm found' : 'Rebuilding jobs-core');
      return this.ports.run({ cmd: 'cargo', args: ['build', '--release', '-p', 'jobs-core'], cwd: srcDir, env: cargoEnv(this.ports.env()) }, (line) => {
        this.host.output(line);
        tail.push(line);
        if (tail.length > 60) tail.shift();
        if (/^\s*Compiling /.test(line)) {
          crates += 1;
          if (crates === 1 || crates % 10 === 0) report(`Compiling (${crates} crates so far): ${line.trim().replace(/^Compiling /, '').slice(0, 60)}`);
        } else if (/^\s*Finished /.test(line)) report('Build finished');
      });
    });
    this.firstBuildDone = true;
    if (code !== 0 || !fs.existsSync(built)) {
      const why = code !== 0 ? `cargo exited ${code}` : `cargo reported success but ${built} does not exist`;
      return this.buildFailed('rust-build', 'The exposed Rust source does not build', why, tail);
    }
    const sha = await sha256File(built);
    if (this.good && this.good.sha256 === sha && this.pointer === this.good.binary) {
      this.host.output(`-- built binary is unchanged (${sha.slice(0, 12)}); the running sidecar already is it`);
      this.good = { ...this.good, rustHash };
      try {
        fs.writeFileSync(nodePath.join(this.liveDir(), LIVE_POINTER_FILE), JSON.stringify(this.good, null, 2) + '\n');
      } catch (err) {
        this.host.log(`[jobs-live] could not record the sources' hash: ${err instanceof Error ? err.message : String(err)}`);
      }
      this.setStatus('ok', 'running your source (no change)');
      return true;
    }
    const copy = this.keepCopy(built, sha, exe);
    return this.apply({ binary: copy, sha256: sha, builtAt: this.host.now().toISOString(), rustHash });
  }

  /** Copy the build to the live folder (named by its hash); Windows locks a running .exe, so cargo never writes to it. */
  private keepCopy(built: string, sha: string, exe: string): string {
    const dir = this.liveDir();
    fs.mkdirSync(dir, { recursive: true });
    const ext = nodePath.extname(exe);
    const copy = nodePath.join(dir, `${nodePath.basename(exe, ext)}-${sha.slice(0, 12)}${ext}`);
    if (!fs.existsSync(copy)) {
      fs.copyFileSync(built, copy);
      if (this.host.platform() !== 'win32') fs.chmodSync(copy, 0o755);
    }
    return copy;
  }

  /** Point the manager at the new build and hot-restart; if the new process cannot start, go back to the last good one. */
  private async apply(next: LivePointer): Promise<boolean> {
    const previous = this.good;
    const previousPointer = this.pointer;
    this.host.output(`-- restarting the sidecar on ${nodePath.basename(next.binary)}`);
    this.setStatus('busy', 'restarting the sidecar on the new build');
    this.pointer = next.binary;
    try {
      if (this.sidecar.ownsProcess()) await this.sidecar.hotRestart();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.pointer = previousPointer;
      this.good = previous;
      let backOn = 'the bundled sidecar';
      try {
        await this.sidecar.hotRestart();
        if (previous) backOn = 'the last good build';
      } catch (again) {
        backOn = `nothing (${again instanceof Error ? again.message : String(again)})`;
      }
      return this.buildFailed('restart-failed', 'The new sidecar build started but did not pass the handshake', message, [], backOn);
    }
    this.good = next;
    try {
      fs.writeFileSync(nodePath.join(this.liveDir(), LIVE_POINTER_FILE), JSON.stringify(next, null, 2) + '\n');
    } catch (err) {
      this.host.log(`[jobs-live] could not record the build: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.pruneCopies(next, previous);
    this.setStatus('ok', `running your source (build ${next.sha256.slice(0, 12)})`);
    this.host.output(`== live: sidecar restarted on build ${next.sha256.slice(0, 12)} ==`);
    await this.options.onApplied?.();
    return true;
  }

  /** Keep the running build and the one before it; a copy still locked is left for next time. */
  private pruneCopies(current: LivePointer, previous: LivePointer | undefined): void {
    try {
      for (const name of fs.readdirSync(this.liveDir())) {
        const full = nodePath.join(this.liveDir(), name);
        if (!name.startsWith('jobs-core-') || full === current.binary || full === previous?.binary) continue;
        try {
          fs.rmSync(full, { force: true });
        } catch {
          // locked: removed on a later build
        }
      }
    } catch {
      // no live folder
    }
  }

  // ---------------------------------------------------------------- the TypeScript build

  private async buildTs(): Promise<boolean> {
    const root = this.root();
    if (!root) return false;
    const extDir = this.extDir(root);
    this.setStatus('busy', 'bundling your extension source');
    this.host.output('-- esbuild bundle of the exposed extension (npm run build)');
    const tail: string[] = [];
    const collect = (line: string) => {
      this.host.output(line);
      tail.push(line);
      if (tail.length > 60) tail.shift();
    };
    return this.host.progress('J.O.B.S: bundling the exposed extension', async (report) => {
      if (!fs.existsSync(nodePath.join(extDir, 'node_modules'))) {
        report('Installing the extension dependencies (npm ci)');
        const ci = await this.ports.run({ cmd: 'npm', args: ['ci'], cwd: extDir }, collect);
        if (ci !== 0) return this.buildFailed('ts-build', 'npm ci failed for the exposed extension', `npm ci exited ${ci}`, tail);
      }
      report('Bundling with esbuild');
      const code = await this.ports.run({ cmd: 'npm', args: ['run', 'build'], cwd: extDir }, collect);
      const bundle = nodePath.join(extDir, 'dist', 'jobs.js');
      if (code !== 0 || !fs.existsSync(bundle)) {
        return this.buildFailed('ts-build', 'The exposed TypeScript does not bundle', code !== 0 ? `npm run build exited ${code}` : `the build succeeded but ${bundle} does not exist`, tail);
      }
      this.setStatus('ok', 'extension bundle rebuilt; reload the window to run it');
      if (!this.reloadPending) {
        this.reloadPending = true;
        void this.host.info('J.O.B.S rebuilt the extension from your edited TypeScript. Reload the window to run it (the sidecar already runs your Rust).', RELOAD).then((c) => {
          if (c === RELOAD) void this.host.reloadWindow();
        });
      }
      return true;
    });
  }

  // ---------------------------------------------------------------- failure, status, reports

  private async buildFailed(kind: string, title: string, why: string, tail: string[], backOn?: string): Promise<false> {
    const keeping = backOn ?? (this.good ? 'the last good build' : 'the shipped sidecar');
    this.host.output(`!! ${title}: ${why}. Still running ${keeping}.`);
    const report = await this.writeReport(kind, title, [`Why: ${why}`, `Still running: ${keeping}`], tail);
    this.setStatus('warn', `last build failed; still running ${keeping}`);
    void this.host.warn(`J.O.B.S live mode: ${title} (${why}). ${keeping.charAt(0).toUpperCase() + keeping.slice(1)} keeps running.${report ? ' A sanitised report was written; it stays on this machine.' : ''}`, ...(report ? [OPEN_REPORT] : []), SHOW_OUTPUT).then((c) => {
      if (c === OPEN_REPORT && report) void this.host.openFile(report);
      else if (c === SHOW_OUTPUT) this.host.showOutput();
    });
    return false;
  }

  private setStatus(tone: LiveStatus['tone'], detail: string): void {
    this.host.status({
      text: this.reloadPending ? `${LIVE_LABEL} (reload pending)` : LIVE_LABEL,
      tooltip: `${LIVE_LABEL}: ${detail}. The compiled safety rules hold only as far as your edit keeps them. Reinstalling the shipped VSIX is the way back.`,
      tone,
    });
  }

  /** The hash of the user's source edits (the sidecar computes it), for the report header. */
  async diffHash(): Promise<string | undefined> {
    const root = this.root();
    if (!root) return undefined;
    try {
      const st = await this.sidecar.request<{ source?: { patchSha256?: string | null } }>('expose/status', { home: this.host.homeDir(), root });
      return st.source?.patchSha256 ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** Run the lines through the breakage reports' redaction pass (the sidecar's); fall back to shortening the home folder. */
  private async sanitise(texts: string[]): Promise<{ texts: string[]; how: string }> {
    try {
      const out = await this.sidecar.request<{ texts: string[] }>('expose/sanitize', {
        texts,
        roots: [this.host.homeDir(), this.root()].filter((r): r is string => typeof r === 'string' && r.length > 0),
      });
      if (Array.isArray(out.texts) && out.texts.length === texts.length) return { texts: out.texts, how: "the breakage reports' redaction pass" };
    } catch {
      // the sidecar is down: the local scrub below
    }
    const home = this.host.homeDir();
    return { texts: texts.map((t) => t.split(home).join('~')), how: 'a local scrub only (the sidecar could not be asked)' };
  }

  private async writeReport(kind: string, title: string, facts: string[], tail: string[] = []): Promise<string | undefined> {
    try {
      const hash = await this.diffHash();
      const { texts, how } = await this.sanitise([title, ...facts, ...tail]);
      const [t, ...rest] = texts;
      const f = rest.slice(0, facts.length);
      const out = rest.slice(facts.length);
      const stamp = this.host.now().toISOString().replace(/[:.]/g, '-');
      const file = nodePath.join(this.host.reportsDir(), `live-${kind}-${stamp}.md`);
      fs.mkdirSync(this.host.reportsDir(), { recursive: true });
      fs.writeFileSync(
        file,
        [
          `# J.O.B.S ${LIVE_LABEL}: ${t}`,
          '',
          `- ${LIVE_LABEL}${hash ? ` (diff sha256 ${hash})` : ''}`,
          `- Platform: ${this.host.platform()}`,
          ...f.map((x) => `- ${x}`),
          `- Sanitised with ${how}. This report stays on this machine; nothing sends it anywhere.`,
          '',
          ...(out.length > 0 ? ['## Last output', '', '```', ...out, '```', ''] : []),
        ].join('\n'),
      );
      return file;
    } catch (err) {
      this.host.log(`[jobs-live] could not write a report: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }
}

/** The environment cargo gets: the machine's own, plus nothing that points it at this lab. */
function cargoEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  if (env.CARGO_TARGET_DIR) out.CARGO_TARGET_DIR = env.CARGO_TARGET_DIR;
  return out;
}
