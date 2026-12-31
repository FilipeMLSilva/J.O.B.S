// The sandbox's way to run "Expose goes live" (x01 to x03) with the REAL parts: the real sidecar, the real
// SidecarManager, the real LiveEngine (extension/src/expose/live.ts) with its real process and file-watcher ports,
// the real `cargo build --release`, and the real `scripts/stage-source.mjs` source package.
//   jobs-entry.mjs --config <file> live-run --mode edit|broken|patch
// Only VS Code is absent: the engine's host (messages, progress, status item) prints to stderr instead. Progress goes
// to stderr on purpose (the runner treats a quiet stdout after output as "the CLI lingered"); the answers a scenario
// asserts on are printed to stdout once, at the end, as `[live-run] key=value` lines.
//
// The release build is slow, so every scenario here is `"slow": true`. Cargo's output goes to a cache shared between the
// scenarios (JOBS_SANDBOX_LIVE_TARGET, default <tmp>/jobs-sbx-live-target): registry dependencies compile once.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SidecarManager } from '../../extension/src/sidecarManager.js';
import { StubModelProvider } from '../../extension/src/modelProvider.js';
import { LiveEngine, type LiveHost } from '../../extension/src/expose/live.js';
import { hasExposedMarker, hasUninstallMarker, setExposedMarker } from '../../extension/src/expose/marker.js';
import { realLivePorts } from '../../extension/src/expose/nodePorts.js';
import { chooseBundle, exposedBundlePath } from '../../extension/src/expose/loaderCore.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROBE_FILE = path.join('jobs-core', 'src', 'expose_rpc.rs');
const PROBE_LINE = 'pub const LIVE_PROBE_LABEL: &str = "shipped";';

const err = (m: string) => process.stderr.write(`${m}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function option(args: string[], name: string, dflt?: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
}

interface LiveInfo {
  label: string;
  exe: string;
  version: string;
  liveMark: string | null;
}

export async function runLive(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const rest = [...argv];
  const ci = rest.indexOf('--config');
  const configFile = ci >= 0 ? rest[ci + 1]! : undefined;
  if (ci >= 0) rest.splice(ci, 2);
  const args = rest.slice(1); // after `live-run`
  const mode = option(args, '--mode', 'edit')!;
  const cfg = configFile ? (JSON.parse(fs.readFileSync(configFile, 'utf8')) as Record<string, unknown>) : {};
  const bundled = String(cfg['jobs.headless.sidecar'] ?? '');
  const storage = String(cfg['jobs.headless.storagePath'] ?? path.join(os.tmpdir(), 'jobs-live-storage'));
  if (!bundled || !fs.existsSync(bundled)) throw new Error(`the sandbox sidecar ${bundled} does not exist`);

  // The sandbox world has its own HOME/USERPROFILE (that is where the exposed folder goes); cargo and rustup need the real ones.
  const realHome = env.JOBS_SANDBOX_REAL_HOME;
  if (realHome) {
    process.env.CARGO_HOME ??= path.join(realHome, '.cargo');
    process.env.RUSTUP_HOME ??= path.join(realHome, '.rustup');
  }
  process.env.CARGO_TARGET_DIR = env.JOBS_SANDBOX_LIVE_TARGET ?? path.join(os.tmpdir(), 'jobs-sbx-live-target');
  process.env.CARGO_NET_OFFLINE = 'true';

  const home = os.homedir();
  const exposeRoot = path.join(home, '.copilot', 'jobs');
  const reportsDir = path.join(storage, 'incident-reports');
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'package.json'), 'utf8')).version as string;

  // The real source package (what the VSIX carries as source/), staged now.
  const { stageSource } = (await import(pathToFileURL(path.join(ROOT, 'scripts', 'stage-source.mjs')).href)) as { stageSource: (dest: string) => { files: number } };
  const pkg = path.join(home, 'pkg-source');
  const staged = stageSource(pkg);
  err(`[live-run] staged ${staged.files} source files`);

  const events: string[] = [];
  const host: LiveHost = {
    homeDir: () => home,
    configuredPath: () => exposeRoot,
    platform: () => process.platform,
    now: () => new Date(),
    reportsDir: () => reportsDir,
    liveSetting: () => true,
    setLiveSetting: async () => undefined,
    exposedMarker: hasExposedMarker,
    hasUninstallMarker,
    info: async (m) => {
      events.push(`info: ${m}`);
      err(`[live-run] info: ${m}`);
      return undefined;
    },
    warn: async (m) => {
      events.push(`warn: ${m}`);
      err(`[live-run] warn: ${m}`);
      return undefined;
    },
    showOutput: () => undefined,
    output: (line) => err(`  | ${line}`),
    progress: async (title, task) => {
      err(`[live-run] progress: ${title}`);
      return task((m) => err(`[live-run]   - ${m}`));
    },
    reloadWindow: async () => undefined,
    openFile: async () => undefined,
    status: (s) => err(`[live-run] status: ${s ? `${s.text} (${s.tone}): ${s.tooltip.slice(0, 80)}` : '(hidden)'}`),
    log: (m) => err(m),
  };

  let live: LiveEngine | undefined;
  const manager = new SidecarManager({
    resolveCommand: () => {
      const bin = live?.currentBinary() ?? bundled;
      return { command: bin, args: ['serve'], cwd: path.dirname(bundled) };
    },
    modelProvider: new StubModelProvider(),
    backoff: { initialMs: 50, maxMs: 500, multiplier: 2, stableAfterMs: 5000 },
    log: (m) => err(`[sidecar] ${m}`),
  });
  const ask = <T>(method: string, params: unknown) => manager.request<T>(method, params);
  const info = () => ask<LiveInfo>('expose/liveInfo', {});
  // Printed once, at the end: the runner treats a stdout that goes quiet after output as "the CLI lingered".
  const lines: string[] = [];
  const out = (k: string, v: unknown) => lines.push(`[live-run] ${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
  const edit = (from: string, to: string) => {
    const file = path.join(exposeRoot, 'source', PROBE_FILE);
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes(from)) throw new Error(`${PROBE_FILE} does not contain ${from}`);
    fs.writeFileSync(file, text.replace(from, to));
  };

  try {
    await manager.start();
    const before = await info();
    out('bundled.label', before.label);
    out('bundled.exe', before.exe);

    const exported = await ask<{ ok: boolean; error?: string; source?: { files?: number; error?: string } }>('expose/export', { home, root: exposeRoot, version, sourceDir: pkg });
    if (!exported.ok || exported.source?.error) throw new Error(`expose/export failed: ${exported.error ?? exported.source?.error}`);
    setExposedMarker(exposeRoot, true);
    out('exposed.sourceFiles', exported.source?.files ?? 0);
    await ask('expose/load', { home, root: exposeRoot, enabled: true, live: false });

    if (mode === 'patch') return await patchMode({ ask, out, exposeRoot, home, pkg });

    live = new LiveEngine(host, manager, realLivePorts(), {
      debounceMs: 500,
      onApplied: async () => {
        await ask('expose/load', { home, root: exposeRoot, enabled: true, live: true });
      },
    });
    const t0 = Date.now();
    const started = await live.start();
    out('live.start', started);
    out('live.firstBuildSeconds', Math.round((Date.now() - t0) / 1000));
    const first = await info();
    out('live.exe', first.exe);
    out('live.exeInLiveFolder', first.exe.includes(`${path.sep}jobs-live${path.sep}`) || first.exe.includes('/jobs-live/'));
    out('live.label', first.label);
    out('live.mark', first.liveMark ?? 'none');
    out('live.currentBinary', live.currentBinary() ?? 'bundled');
    out('live.differsFromBundled', first.exe !== before.exe);

    if (mode === 'edit') {
      edit(PROBE_LINE, 'pub const LIVE_PROBE_LABEL: &str = "edited-live";');
      err('[live-run] edited LIVE_PROBE_LABEL in the exposed source; waiting for the watcher to rebuild and restart');
      const t1 = Date.now();
      let seen = first;
      while (Date.now() - t1 < 900_000) {
        await sleep(2000);
        try {
          seen = await info();
        } catch {
          continue;
        }
        if (seen.label !== first.label) break;
      }
      // The new process answers before the extension has told it (expose/load, live) that it runs the exposed source.
      for (let i = 0; i < 20 && !seen.liveMark; i++) {
        await sleep(500);
        seen = await info();
      }
      out('edit.label', seen.label);
      out('edit.rebuildSeconds', Math.round((Date.now() - t1) / 1000));
      out('edit.exeChanged', seen.exe !== first.exe);
      out('edit.exe', seen.exe);
      out('edit.mark', seen.liveMark ?? 'none');
      out('edit.markCarriesDiffHash', /diff sha256 [0-9a-f]{64}/.test(seen.liveMark ?? ''));

      // The TypeScript half: dependencies are shared from the lab (offline), an edit to the exposed extension source is
      // bundled by the engine into <root>/source/extension/dist/jobs.js, and the loader's rule picks it over the shipped one.
      const extDir = path.join(exposeRoot, 'source', 'extension');
      fs.symlinkSync(path.join(ROOT, 'extension', 'node_modules'), path.join(extDir, 'node_modules'), 'junction');
      const tsFile = path.join(extDir, 'src', 'version.ts');
      fs.appendFileSync(tsFile, '\n// edited live in the sandbox\n');
      const bundle = exposedBundlePath(exposeRoot);
      const t2 = Date.now();
      while (Date.now() - t2 < 300_000 && !fs.existsSync(bundle)) await sleep(1000);
      out('ts.bundle', fs.existsSync(bundle));
      out('ts.reloadAsked', events.some((e) => /info: .*Reload the window/.test(e)));
      const shipped = path.join(home, 'shipped-jobs.js'); // a stand-in for the installed bundle, built a minute earlier
      fs.writeFileSync(shipped, '// shipped\n');
      fs.utimesSync(shipped, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
      const choice = chooseBundle({ shipped, exposed: bundle, live: true, marker: true, uninstalled: false, exists: fs.existsSync, mtimeMs: (p) => fs.statSync(p).mtimeMs });
      out('loader.choice', choice.kind);
    } else if (mode === 'broken') {
      edit(PROBE_LINE, `${PROBE_LINE}\nfn this_does_not_compile( {`);
      err('[live-run] wrote a syntax error into the exposed source; waiting for the failed build and its report');
      const t1 = Date.now();
      let report = '';
      while (Date.now() - t1 < 900_000 && !report) {
        await sleep(2000);
        const found = fs.existsSync(reportsDir) ? fs.readdirSync(reportsDir).find((f) => f.startsWith('live-rust-build')) : undefined;
        if (found) report = found;
      }
      out('broken.report', report || 'none');
      out('broken.warned', events.some((e) => /warn: .*does not build/.test(e)));
      const after = await info();
      out('broken.exe', after.exe);
      out('broken.sameExe', after.exe === first.exe);
      out('broken.label', after.label);
      out('broken.pong', JSON.stringify(await manager.ping(5)));
      out('broken.currentBinary', live.currentBinary() === first.exe ? 'same' : (live.currentBinary() ?? 'bundled'));
    }
    return 0;
  } finally {
    live?.dispose();
    manager.dispose();
    process.stdout.write(`${lines.join('\n')}\n`);
  }
}

/**
 * x03: the improvement patch package. The person edits the exposed source, adding a line that carries company-shaped values
 * (a token, an e-mail address, a host and ticket key, a home path; all invented and assembled here, so no scenario file holds
 * a secret-shaped string), drops a verify result into results/, and asks for the package with a typed note. The package must
 * carry the diff, the base, the note, the result and a sanitisation pass, hold none of the raw values anywhere, and apply
 * cleanly (`git apply`) to the source it was made from.
 */
async function patchMode(c: {
  ask: <T>(method: string, params: unknown) => Promise<T>;
  out: (k: string, v: unknown) => void;
  exposeRoot: string;
  home: string;
  pkg: string;
}): Promise<number> {
  const { ask, out, exposeRoot, home } = c;
  // shaped like real ones: the cleaner leaves reserved example hosts (`.test`) and `ABC-` fixture keys in source code on purpose
  const token = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
  const host = ['jira', 'corp', 'invented-co', 'com'].join('.'); // built here: a real-looking host in the source would trip the release sweep
  const email = ['dev.person', host.slice(5)].join('@');
  const jiraUrl = `https://${host}/browse/QWZ-4242`;
  const homeNote = path.join(home, 'private-notes').replace(/\\/g, '/');
  const raw = [token, email, host, 'QWZ-4242', homeNote];

  const file = path.join(exposeRoot, 'source', PROBE_FILE);
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, text.replace(PROBE_LINE, `// raised for ${jiraUrl}: ask ${email}, token ${token}, notes ${homeNote}\n${PROBE_LINE.replace('"shipped"', '"patched"')}`));
  fs.mkdirSync(path.join(exposeRoot, 'results'), { recursive: true });
  fs.writeFileSync(path.join(exposeRoot, 'results', 'verify.txt'), `jobs verify: 10/10 PASS\nran as ${email} against ${jiraUrl}\n`);

  type Pkg = { dir: string; files: string[]; patchSha256: string; diffSha256: string; baseVersion: string; baseSha256: string; redactedLines: number; resultFiles: number; noteWasTemplate: boolean };
  const note = `Changed the probe label because ${email} reported ${jiraUrl} (token ${token}).`;
  const res = await ask<{ present: boolean; count: number; package?: Pkg; error?: string }>('expose/patchPackage', { home, root: exposeRoot, note });
  const pkg = res.package;
  out('pkg.made', Boolean(pkg));
  if (!pkg) {
    out('pkg.error', res.error ?? 'none');
    return 0;
  }
  out('pkg.dir', pkg.dir.startsWith(path.join(exposeRoot, 'improvement-patches')) ? 'under-improvement-patches' : pkg.dir);
  const listing = fs.readdirSync(pkg.dir).sort();
  out('pkg.files', listing.join(','));
  const read = (f: string) => fs.readFileSync(path.join(pkg.dir, f), 'utf8');
  out('pkg.titleSaysMlopsAndLab', /for the maintainers and the lab/.test(read('README.md')));
  const everything = listing.map(read).join('\n');
  out('pkg.rawValuesLeaked', raw.filter((v) => everything.includes(v)).join('|') || 'none');
  out('pkg.placeholdersPresent', /<[a-z]+-\d+>/.test(read('improvement.patch')) && /<[a-z]+-\d+>/.test(read('WHAT-AND-WHY.md')));
  const base = JSON.parse(read('BASE.json')) as { baseVersion: string; baseSourceSha256: string; patchSha256: string; diffSha256: string };
  out('pkg.base', `${base.baseVersion} sha256=${base.baseSourceSha256.length === 64}`);
  out('pkg.patchShaMatchesFile', base.patchSha256 === pkg.patchSha256);
  out('pkg.keepsRawDiffHash', /^[0-9a-f]{64}$/.test(base.diffSha256) && base.diffSha256 !== base.patchSha256);
  out('pkg.resultIncluded', /10\/10 PASS/.test(read('RESULTS.md')) && pkg.resultFiles === 1);
  out('pkg.sanitisationNamesTheFile', /jobs-core\/src\/expose_rpc\.rs/.test(read('SANITISATION.md')) && pkg.redactedLines >= 1);

  // The base is the pristine copy the edits were made against: the patch must apply cleanly to it.
  const baseCopy = path.join(home, 'base-copy');
  fs.cpSync(path.join(exposeRoot, '.shipped', 'source'), baseCopy, { recursive: true });
  const git = (args: string[]) => spawnSync('git', args, { cwd: baseCopy, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  const check = git(['apply', '--check', path.join(pkg.dir, 'improvement.patch')]);
  out('apply.check', check.status === 0 ? 'ok' : `FAILED ${check.stderr.trim().slice(0, 200)}`);
  const applied = git(['apply', path.join(pkg.dir, 'improvement.patch')]);
  const after = fs.readFileSync(path.join(baseCopy, PROBE_FILE), 'utf8');
  out('apply.result', applied.status === 0 && after.includes('"patched"') && !after.includes(token) ? 'ok' : 'wrong');

  // No note: the template is pre-filled, and no raw value is in it either.
  const second = await ask<{ package?: Pkg }>('expose/patchPackage', { home, root: exposeRoot, note: '' });
  out('template.prefilled', Boolean(second.package?.noteWasTemplate) && /What I changed/.test(fs.readFileSync(path.join(second.package!.dir, 'WHAT-AND-WHY.md'), 'utf8')));
  return 0;
}
