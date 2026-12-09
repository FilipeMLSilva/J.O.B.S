import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { LIVE_LABEL, LiveEngine, classifyChange, type LiveHost, type LivePorts, type LiveSidecar, type LiveStatus } from './live.js';
import { activateWithFallback, chooseBundle, type ExtensionModule } from './loaderCore.js';
import { liveDirOf, readLiveBinary, readLivePointer } from './liveBinary.js';
import type { BuildStep } from './source.js';

const EXE = process.platform === 'win32' ? 'jobs-core.exe' : 'jobs-core';

interface World {
  home: string;
  root: string;
  src: string;
  target: string;
  reports: string;
  built: string;
}

function world(): World {
  const home = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'jobs-live-test-'));
  const root = nodePath.join(home, '.copilot', 'jobs');
  const src = nodePath.join(root, 'source');
  fs.mkdirSync(nodePath.join(src, 'extension'), { recursive: true });
  fs.writeFileSync(nodePath.join(root, '.exposed'), 'exposed\n');
  fs.writeFileSync(nodePath.join(src, 'Cargo.toml'), '[workspace]\n');
  fs.writeFileSync(nodePath.join(src, 'extension', 'package.json'), '{}\n');
  const target = nodePath.join(src, 'target');
  return { home, root, src, target, reports: nodePath.join(home, 'reports'), built: nodePath.join(target, 'release', EXE) };
}

interface Rig {
  w: World;
  host: LiveHost & { infos: string[]; warns: string[]; statuses: (LiveStatus | undefined)[]; out: string[]; milestones: string[]; reloaded: number; setting: boolean };
  ports: LivePorts & { steps: BuildStep[]; fire(): void; touch(rel: string): void; tools: Set<string>; cargo: (s: BuildStep, line: (l: string) => void) => number; npm: (s: BuildStep) => number; watchers: number; envMap: Record<string, string> };
  sidecar: LiveSidecar & { restarts: number; requests: string[]; failNext: number; owner: boolean };
  engine: LiveEngine;
  applied: number;
  tunables: number;
}

function rig(w: World, cargoBytes: () => string = () => 'binary-1'): Rig {
  const infos: string[] = [];
  const warns: string[] = [];
  const statuses: (LiveStatus | undefined)[] = [];
  const out: string[] = [];
  const milestones: string[] = [];
  const host: Rig['host'] = {
    infos,
    warns,
    statuses,
    out,
    milestones,
    reloaded: 0,
    setting: true,
    homeDir: () => w.home,
    configuredPath: () => w.root,
    platform: () => process.platform,
    now: () => new Date('2026-10-09T10:00:00Z'),
    reportsDir: () => w.reports,
    liveSetting() {
      return host.setting;
    },
    async setLiveSetting(on) {
      host.setting = on;
    },
    exposedMarker: (r) => fs.existsSync(nodePath.join(r, '.exposed')),
    hasUninstallMarker: (r) => fs.existsSync(nodePath.join(r, '.uninstalled')),
    info: async (m, ...b) => {
      infos.push(m);
      return b.includes('Reload Window') ? 'Reload Window' : undefined;
    },
    warn: async (m) => {
      warns.push(m);
      return undefined;
    },
    showOutput: () => undefined,
    output: (l) => out.push(l),
    progress: async (title, task) => {
      milestones.push(`title: ${title}`);
      return task((m) => milestones.push(m));
    },
    reloadWindow: async () => {
      host.reloaded += 1;
    },
    openFile: async () => undefined,
    status: (s) => statuses.push(s),
    log: () => undefined,
  };
  const timers: (() => void)[] = [];
  const changed: ((rel: string) => void)[] = [];
  const ports: Rig['ports'] = {
    steps: [],
    tools: new Set(['cargo', 'node', 'npm']),
    watchers: 0,
    envMap: {},
    cargo: (_s, line) => {
      line('   Compiling jobs-expose v1.3.0');
      line('   Compiling jobs-core v1.3.0');
      fs.mkdirSync(nodePath.dirname(w.built), { recursive: true });
      fs.writeFileSync(w.built, cargoBytes());
      line('    Finished `release` profile [optimized] target(s) in 1.0s');
      return 0;
    },
    npm: (s) => {
      if (s.args[0] === 'run') {
        fs.mkdirSync(nodePath.join(w.src, 'extension', 'dist'), { recursive: true });
        fs.writeFileSync(nodePath.join(w.src, 'extension', 'dist', 'jobs.js'), '// bundle\n');
      }
      return 0;
    },
    probe: async (cmd) => (ports.tools.has(cmd) ? `${cmd} 1.0` : undefined),
    run: async (step, line) => {
      ports.steps.push(step);
      return step.cmd === 'cargo' ? ports.cargo(step, line) : ports.npm(step);
    },
    watch: (_dir, onChange) => {
      ports.watchers += 1;
      changed.push(onChange);
      return { close: () => (ports.watchers -= 1) };
    },
    env: () => ports.envMap,
    setTimeout: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout: () => {
      timers.length = 0;
    },
    fire: () => {
      const run = timers.splice(0);
      run.forEach((f) => f());
    },
    touch: (rel) => changed.forEach((f) => f(rel)),
  };
  const sidecar: Rig['sidecar'] = {
    restarts: 0,
    requests: [],
    failNext: 0,
    owner: true,
    ownsProcess: () => sidecar.owner,
    hotRestart: async () => {
      sidecar.restarts += 1;
      if (sidecar.failNext > 0) {
        sidecar.failNext -= 1;
        throw new Error('sidecar exited (code=1, signal=null)');
      }
    },
    request: async <T>(m: string, _p: unknown): Promise<T> => {
      sidecar.requests.push(m);
      if (m === 'expose/sanitize') return { texts: (_p as { texts: string[] }).texts.map((t) => t.split(w.home).join('<path-1>')) } as T;
      if (m === 'expose/status') return { source: { patchSha256: 'ab'.repeat(32) } } as T;
      return {} as T;
    },
  };
  const r = { w, host, ports, sidecar, applied: 0, tunables: 0 } as Rig;
  r.engine = new LiveEngine(host, sidecar, ports, {
    debounceMs: 10,
    onApplied: () => {
      r.applied += 1;
    },
    onTunables: () => {
      r.tunables += 1;
    },
  });
  return r;
}

test('classifyChange: Rust and crate files, TypeScript, tunables.json; build output and anything else asks for nothing', () => {
  assert.equal(classifyChange('source/jobs-core/src/expose_rpc.rs'), 'rust');
  assert.equal(classifyChange('source\\jobs-expose\\prompts\\x.txt'), 'rust');
  assert.equal(classifyChange('source/Cargo.toml'), 'rust');
  assert.equal(classifyChange('source/Cargo.lock'), 'rust');
  assert.equal(classifyChange('source/extension/src/expose/live.ts'), 'ts');
  assert.equal(classifyChange('source/extension/package.json'), 'ts');
  assert.equal(classifyChange('source/headless/src/cli.ts'), 'ts');
  assert.equal(classifyChange('tunables.json'), 'tunables');
  for (const ignored of ['source/target/release/jobs-core.exe', 'source/extension/dist/jobs.js', 'source/extension/node_modules/x/index.ts', 'prompts/dev-refine.prompt.md', 'models.json', 'source/README.md', 'source/.git/index', '.shipped/source/jobs-core/src/a.rs']) {
    assert.equal(classifyChange(ignored), undefined, ignored);
  }
});

test('a missing toolchain is named, live mode stays off, nothing is built or watched, and a report is written', async () => {
  const w = world();
  const r = rig(w);
  r.ports.tools.delete('cargo');
  r.ports.tools.delete('npm');
  const res = await r.engine.start();
  assert.equal(res, 'missing-tools');
  assert.equal(r.ports.steps.length, 0);
  assert.equal(r.ports.watchers, 0);
  assert.equal(r.engine.isLive(), false);
  assert.equal(r.engine.currentBinary(), undefined);
  assert.match(r.host.warns[0]!, /cargo.*rustup\.rs.*npm/s);
  const reports = fs.readdirSync(w.reports);
  assert.equal(reports.length, 1);
  const text = fs.readFileSync(nodePath.join(w.reports, reports[0]!), 'utf8');
  assert.match(text, new RegExp(LIVE_LABEL));
  assert.match(text, /diff sha256 abab/);
  assert.match(text, /Missing: cargo/);
  assert.equal(r.host.statuses.at(-1), undefined, 'no LIVE status item while off');
});

test('the first live start builds with progress milestones, keeps a copy of the binary, restarts the sidecar once and then runs the exposed build', async () => {
  const w = world();
  const r = rig(w);
  assert.equal(r.engine.currentBinary(), undefined, 'the bundled binary runs until the build is ready');
  assert.equal(await r.engine.start(), 'live');
  assert.deepEqual(r.ports.steps.map((s) => [s.cmd, ...s.args]), [['cargo', 'build', '--release', '-p', 'jobs-core']]);
  assert.equal(r.ports.steps[0]!.cwd, w.src);
  assert.equal(r.sidecar.restarts, 1);
  const bin = r.engine.currentBinary();
  assert.ok(bin && bin.startsWith(liveDirOf(w.home)), `runs from the live folder: ${bin}`);
  assert.equal(fs.readFileSync(bin!, 'utf8'), 'binary-1');
  assert.ok(r.host.milestones.some((m) => /first live start/.test(m)) && r.host.milestones.some((m) => /Compiling/.test(m)) && r.host.milestones.some((m) => /Build finished/.test(m)), r.host.milestones.join(' | '));
  assert.ok(r.host.out.some((l) => /Compiling jobs-core/.test(l)), 'the cargo output reaches the channel');
  assert.equal(readLivePointer(liveDirOf(w.home))?.binary, bin);
  assert.equal(r.applied, 1);
  assert.equal(r.host.statuses.at(-1)?.text, LIVE_LABEL);
  assert.equal(r.ports.watchers, 1);
});

test('a later start launches the recorded build at once, and a build that is byte-identical restarts nothing', async () => {
  const w = world();
  const first = rig(w);
  await first.engine.start();
  const recorded = first.engine.currentBinary()!;
  first.engine.dispose();
  // A new window: before any engine exists the manager reads the recorded build.
  assert.equal(readLiveBinary({ home: w.home, configuredPath: w.root, liveSetting: true }), recorded);
  assert.equal(readLiveBinary({ home: w.home, configuredPath: w.root, liveSetting: false }), undefined, 'live mode off: bundled');
  fs.writeFileSync(nodePath.join(w.root, '.uninstalled'), 'x');
  assert.equal(readLiveBinary({ home: w.home, configuredPath: w.root, liveSetting: true }), undefined, 'a reinstall waiting: the contained build runs');
  fs.rmSync(nodePath.join(w.root, '.uninstalled'));
  // The start-up check build now runs only when the Rust sources changed since the recorded build, so this
  // test edits one; the new tests below hold the unchanged case (cargo skipped).
  fs.mkdirSync(nodePath.join(w.src, 'jobs-core', 'src'), { recursive: true });
  fs.writeFileSync(nodePath.join(w.src, 'jobs-core', 'src', 'edited.rs'), '// an edit made while the window was closed\n');
  const second = rig(w);
  assert.equal(second.engine.currentBinary(), recorded);
  await second.engine.start();
  assert.equal(second.ports.steps.length, 1, 'the check build runs');
  assert.equal(second.sidecar.restarts, 0, 'same bytes: nothing to restart');
  assert.ok(second.host.out.some((l) => /unchanged/.test(l)));
});

test('a Rust edit rebuilds after the debounce (three saves, one build) and hot-restarts onto the new binary', async () => {
  const w = world();
  let n = 1;
  const r = rig(w, () => `binary-${n}`);
  await r.engine.start();
  const before = r.engine.currentBinary();
  n = 2;
  r.ports.touch('source/jobs-core/src/expose_rpc.rs');
  r.ports.touch('source/jobs-core/src/expose_rpc.rs');
  r.ports.touch('source/target/release/foo.d');
  r.ports.touch('source/jobs-expose/src/source.rs');
  assert.equal(r.ports.steps.length, 1, 'nothing runs before the debounce');
  r.ports.fire();
  await r.engine.drain();
  assert.equal(r.ports.steps.length, 2, 'one more cargo build');
  assert.equal(r.sidecar.restarts, 2);
  const after = r.engine.currentBinary();
  assert.notEqual(after, before);
  assert.equal(fs.readFileSync(after!, 'utf8'), 'binary-2');
  assert.ok(fs.existsSync(before!), 'the previous build is kept beside the new one');
});

test('a broken edit keeps the last good build running, shows the error and writes a sanitised report', async () => {
  const w = world();
  const r = rig(w);
  await r.engine.start();
  const good = r.engine.currentBinary();
  r.ports.cargo = (_s, line) => {
    line(`error[E0425]: cannot find value \`x\` in ${w.home}/jobs-core/src/lib.rs`);
    return 101;
  };
  r.ports.touch('source/jobs-core/src/lib.rs');
  r.ports.fire();
  await r.engine.drain();
  assert.equal(r.sidecar.restarts, 1, 'no restart for a failed build');
  assert.equal(r.engine.currentBinary(), good);
  assert.match(r.host.warns.at(-1)!, /does not build.*cargo exited 101.*keeps running/s);
  const reports = fs.readdirSync(w.reports).filter((f) => f.startsWith('live-rust-build'));
  assert.equal(reports.length, 1);
  const text = fs.readFileSync(nodePath.join(w.reports, reports[0]!), 'utf8');
  assert.match(text, /error\[E0425\]/);
  assert.ok(!text.includes(w.home), 'the home folder is redacted by the sanitiser');
  assert.match(text, /<path-1>/);
  assert.match(text, new RegExp(`${LIVE_LABEL} \\(diff sha256 ${'ab'.repeat(32)}\\)`));
  assert.equal(r.host.statuses.at(-1)?.tone, 'warn');
  assert.ok(r.sidecar.requests.includes('expose/sanitize'));
});

test('a new build that fails its handshake is rolled back to the last good build, with a report', async () => {
  const w = world();
  let n = 1;
  const r = rig(w, () => `binary-${n}`);
  await r.engine.start();
  const good = r.engine.currentBinary();
  n = 2;
  r.sidecar.failNext = 1;
  r.ports.touch('source/jobs-core/src/lib.rs');
  r.ports.fire();
  await r.engine.drain();
  assert.equal(r.sidecar.restarts, 3, 'start, the failed attempt, the rollback');
  assert.equal(r.engine.currentBinary(), good);
  assert.match(r.host.warns.at(-1)!, /did not pass the handshake/);
  assert.equal(readLivePointer(liveDirOf(w.home))?.binary, good, 'the recorded build is still the good one');
  assert.ok(fs.readdirSync(w.reports).some((f) => f.startsWith('live-restart-failed')));
});

test('a TypeScript edit bundles the extension and asks for one Reload Window, once', async () => {
  const w = world();
  const r = rig(w);
  await r.engine.start();
  fs.mkdirSync(nodePath.join(w.src, 'extension', 'node_modules'), { recursive: true });
  r.ports.touch('source/extension/src/expose/live.ts');
  r.ports.fire();
  await r.engine.drain();
  const npm = r.ports.steps.filter((s) => s.cmd === 'npm');
  assert.deepEqual(npm.map((s) => s.args.join(' ')), ['run build']);
  assert.equal(r.sidecar.restarts, 1, 'a TypeScript edit does not restart the sidecar');
  assert.equal(r.host.infos.filter((m) => /Reload the window/.test(m)).length, 1);
  assert.equal(r.engine.isReloadPending(), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(r.host.reloaded, 1, 'the prompt button reloads the window');
  r.ports.touch('source/extension/src/expose/live.ts');
  r.ports.fire();
  await r.engine.drain();
  assert.equal(r.host.infos.filter((m) => /Reload the window/.test(m)).length, 1, 'asked once, not on every save');
  assert.match(r.host.statuses.at(-1)!.text, /reload pending/);
});

test('a TypeScript build that fails reports it and asks for nothing', async () => {
  const w = world();
  const r = rig(w);
  await r.engine.start();
  fs.mkdirSync(nodePath.join(w.src, 'extension', 'node_modules'), { recursive: true });
  r.ports.npm = () => 1;
  r.ports.touch('source/extension/src/a.ts');
  r.ports.fire();
  await r.engine.drain();
  assert.match(r.host.warns.at(-1)!, /does not bundle/);
  assert.equal(r.host.infos.length, 0);
  assert.ok(fs.readdirSync(w.reports).some((f) => f.startsWith('live-ts-build')));
});

test('a tunables.json change is handed to the tunables wiring, and a window that does not own the sidecar stays out', async () => {
  const w = world();
  const r = rig(w);
  await r.engine.start();
  r.ports.touch('tunables.json');
  r.ports.fire();
  await r.engine.drain();
  assert.equal(r.tunables, 1);
  assert.equal(r.ports.steps.length, 1, 'no build for a tunable');

  const other = rig(world());
  other.sidecar.owner = false;
  assert.equal(await other.engine.start(), 'not-owner');
  assert.equal(other.ports.steps.length, 0);
});

test('turning live mode off returns to the bundled sidecar and stops watching; a CARGO_TARGET_DIR is honoured', async () => {
  const w = world();
  const r = rig(w);
  const shared = nodePath.join(w.home, 'shared-target');
  r.ports.envMap = { CARGO_TARGET_DIR: shared };
  r.ports.cargo = (_s, line) => {
    fs.mkdirSync(nodePath.join(shared, 'release'), { recursive: true });
    fs.writeFileSync(nodePath.join(shared, 'release', EXE), 'shared-binary');
    line('   Finished');
    return 0;
  };
  await r.engine.start();
  assert.equal(fs.readFileSync(r.engine.currentBinary()!, 'utf8'), 'shared-binary');
  assert.equal(r.ports.steps[0]!.env?.CARGO_TARGET_DIR, shared);
  assert.equal(await r.engine.toggle(), false);
  assert.equal(r.engine.currentBinary(), undefined);
  assert.equal(r.ports.watchers, 0);
  assert.equal(r.sidecar.restarts, 2, 'the start, and the return to the bundled sidecar');
  assert.equal(r.host.statuses.at(-1), undefined);
  assert.equal(await r.engine.toggle(), true);
  assert.equal(r.ports.watchers, 1);
});

test('chooseBundle loads the exposed bundle only when live, exposed, not just reinstalled, present and newer', () => {
  const base = { shipped: '/ext/dist/jobs.js', exposed: '/root/source/extension/dist/jobs.js', live: true, marker: true, uninstalled: false, exists: () => true, mtimeMs: (p: string) => (p.startsWith('/root') ? 200 : 100) };
  assert.equal(chooseBundle(base).kind, 'exposed');
  assert.equal(chooseBundle({ ...base, live: false }).kind, 'shipped');
  assert.equal(chooseBundle({ ...base, marker: false }).kind, 'shipped');
  assert.equal(chooseBundle({ ...base, uninstalled: true }).kind, 'shipped');
  assert.equal(chooseBundle({ ...base, exists: () => false }).kind, 'shipped');
  assert.equal(chooseBundle({ ...base, exposed: undefined }).kind, 'shipped');
  assert.equal(chooseBundle({ ...base, mtimeMs: () => 100 }).kind, 'shipped', 'not newer than the shipped bundle');
  assert.match(chooseBundle({ ...base, mtimeMs: () => 100 }).reason, /not newer/);
});

test('activateWithFallback: a bundle that throws is disposed and the shipped one runs, with a report', async () => {
  const disposed: string[] = [];
  const context = { subscriptions: [{ dispose: () => disposed.push('before') }] as { dispose(): unknown }[] };
  const activated: string[] = [];
  const modules: Record<string, ExtensionModule> = {
    '/exposed.js': {
      activate: (c) => {
        c.subscriptions.push({ dispose: () => disposed.push('exposed-sub') });
        throw new Error('syntax boom');
      },
    },
    '/shipped.js': {
      activate: () => {
        activated.push('shipped');
      },
    },
  };
  const reports: string[] = [];
  const warns: string[] = [];
  const res = await activateWithFallback({ path: '/exposed.js', kind: 'exposed', reason: 'x' }, '/shipped.js', context, {
    require: (p) => {
      const m = modules[p];
      if (!m) throw new Error(`no ${p}`);
      return m;
    },
    report: (t) => {
      reports.push(t);
      return '/r.md';
    },
    warn: (m) => warns.push(m),
  });
  assert.equal(res.fellBack, true);
  assert.deepEqual(activated, ['shipped']);
  assert.deepEqual(disposed, ['exposed-sub'], 'what the failed bundle registered is disposed; what was there before is not');
  assert.match(reports[0]!, /syntax boom/);
  assert.match(warns[0]!, /shipped one is running/);
  await assert.rejects(activateWithFallback({ path: '/exposed.js', kind: 'shipped', reason: 'x' }, '/shipped.js', context, { require: () => modules['/exposed.js']!, report: () => undefined, warn: () => undefined }), /syntax boom/, 'the shipped bundle failing is not hidden');
});

test('after a reinstall (exposed marker gone) live mode is off: the sidecar goes back to the bundled binary and nothing is watched', async () => {
  const w = world();
  const r = rig(w);
  await r.engine.start();
  assert.equal(r.engine.isLive(), true);
  // The first start after a reinstall: the uninstall marker is there, so the contained build must run and live mode must not start.
  fs.writeFileSync(nodePath.join(w.root, '.uninstalled'), 'x');
  assert.equal(r.engine.isLive(), false);
  assert.equal(await r.engine.sync(), 'stopped');
  assert.equal(r.engine.currentBinary(), undefined);
  assert.equal(r.ports.watchers, 0);
  assert.equal(r.host.statuses.at(-1), undefined);
  // The un-expose removes both markers; live mode stays off until Expose Mechanism is pressed again.
  fs.rmSync(nodePath.join(w.root, '.exposed'));
  fs.rmSync(nodePath.join(w.root, '.uninstalled'));
  assert.equal(await r.engine.sync(), 'off');
  assert.equal(r.engine.currentBinary(), undefined);
  assert.equal(await r.engine.start(), 'not-exposed');
});

test('17.8: a later start whose Rust sources are unchanged skips the start-up cargo build and says so', { timeout: 20_000 }, async () => {
  const w = world();
  fs.mkdirSync(nodePath.join(w.src, 'jobs-core', 'src'), { recursive: true });
  fs.writeFileSync(nodePath.join(w.src, 'jobs-core', 'src', 'lib.rs'), 'fn a() {}\n');
  const first = rig(w);
  await first.engine.start();
  assert.equal(first.ports.steps.filter((s) => s.cmd === 'cargo').length, 1, 'the first start builds');
  first.engine.dispose();
  const second = rig(w);
  await second.engine.start();
  assert.equal(second.ports.steps.filter((s) => s.cmd === 'cargo').length, 0, 'same sources: no cargo');
  assert.equal(second.sidecar.restarts, 0);
  assert.ok(second.host.out.some((l) => /Rust sources unchanged/.test(l)), second.host.out.join('\n'));
  assert.equal(second.engine.currentBinary(), first.engine.currentBinary());
  second.engine.dispose();
});

test('17.8: a changed Rust source (or Cargo.lock) builds at start; a build the sources did not change is still recorded with their hash', { timeout: 20_000 }, async () => {
  const w = world();
  fs.mkdirSync(nodePath.join(w.src, 'jobs-core', 'src'), { recursive: true });
  fs.writeFileSync(nodePath.join(w.src, 'jobs-core', 'src', 'lib.rs'), 'fn a() {}\n');
  const first = rig(w);
  await first.engine.start();
  first.engine.dispose();
  fs.writeFileSync(nodePath.join(w.src, 'jobs-core', 'src', 'lib.rs'), 'fn a() { 1; }\n');
  const second = rig(w);
  await second.engine.start();
  assert.equal(second.ports.steps.filter((s) => s.cmd === 'cargo').length, 1, 'edited source: cargo runs');
  second.engine.dispose();
  const third = rig(w);
  await third.engine.start();
  assert.equal(third.ports.steps.filter((s) => s.cmd === 'cargo').length, 0, 'identical bytes after the edit: the hash was recorded, so no build');
  third.engine.dispose();
  fs.writeFileSync(nodePath.join(w.src, 'Cargo.lock'), '# new lock\n');
  const fourth = rig(w);
  await fourth.engine.start();
  assert.equal(fourth.ports.steps.filter((s) => s.cmd === 'cargo').length, 1, 'Cargo.lock counts');
  fourth.engine.dispose();
});
