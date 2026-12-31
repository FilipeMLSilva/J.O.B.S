// Preload for a recording run (scripts/test-changed.mjs): writes down, for the one test file this process runs, which functions of J.O.B.S's own
// sources ran, and which files and folders of the repository it read or started as programs. Loaded with `node --import`; does nothing without JOBS_IMPACT_DIR.
// The code each module ran as is kept once per file under `sources/`, so the ranges can be named later without a source map.
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { Session } from 'node:inspector';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const out = process.env.JOBS_IMPACT_DIR;
const test = process.argv[1];
if (out && test && /\.test\.(ts|tsx|mts)$/.test(test)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const real = { exists: fs.existsSync, write: fs.writeFileSync, mkdir: fs.mkdirSync };
  /** A path inside the repository as `a/b/c`; undefined outside it and for installed packages. */
  const rel = (p) => {
    let s = p instanceof URL ? fileURLToPath(p) : typeof p === 'string' ? p : Buffer.isBuffer(p) ? p.toString() : undefined;
    if (s === undefined) return undefined;
    if (s.startsWith('file:')) {
      try {
        s = fileURLToPath(s);
      } catch {
        return undefined;
      }
    }
    const r = path.relative(root, path.resolve(s)).replaceAll('\\', '/');
    return r === '' || r.startsWith('..') || path.isAbsolute(r) || r.includes('node_modules/') ? undefined : r;
  };
  const reads = new Set();
  const dirs = new Set();
  const spawned = new Set();
  // The loader reads every module it runs: that is what the function record is for, so only other readers are written down.
  const loader = () => /[\\/]tsx[\\/]dist[\\/]|node:internal\/modules\//.test(new Error().stack ?? '');
  const see = (set, p, code) => {
    const r = rel(p);
    if (r === undefined || set.has(r) || (code && /\.(ts|tsx|mts|js|mjs|cjs|json)$/.test(r) && loader())) return;
    set.add(r);
  };
  const wrap = (obj, name, set, code) => {
    const f = obj[name];
    if (typeof f !== 'function') return;
    const w = function (p, ...a) {
      see(set, p, code);
      return f.call(this, p, ...a);
    };
    Object.defineProperties(w, Object.getOwnPropertyDescriptors(f));
    obj[name] = w;
  };
  for (const n of ['readFileSync', 'readFile', 'openSync', 'open', 'createReadStream', 'copyFileSync', 'copyFile', 'cpSync', 'cp']) wrap(fs, n, reads, true);
  for (const n of ['readFile', 'open', 'copyFile', 'cp']) wrap(fs.promises, n, reads, true);
  for (const n of ['readdirSync', 'readdir', 'opendirSync']) wrap(fs, n, dirs, false);
  for (const n of ['readdir', 'opendir']) wrap(fs.promises, n, dirs, false);
  for (const n of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork', 'exec', 'execSync']) {
    const f = childProcess[n];
    const w = function (cmd, ...a) {
      const args = Array.isArray(a[0]) ? a[0] : [];
      const cwd = a.find((x) => x && typeof x === 'object' && !Array.isArray(x))?.cwd;
      for (const x of [cmd, ...args]) {
        if (typeof x !== 'string' || x.length > 1000 || !/[\\/.]/.test(x)) continue;
        const abs = x.startsWith('file:') || path.isAbsolute(x) ? x : path.resolve(typeof cwd === 'string' ? cwd : process.cwd(), x);
        const r = rel(abs);
        if (r !== undefined && real.exists(path.join(root, r))) spawned.add(r);
      }
      return f.call(this, cmd, ...a);
    };
    Object.defineProperties(w, Object.getOwnPropertyDescriptors(f));
    childProcess[n] = w;
  }
  syncBuiltinESMExports();

  const s = new Session();
  s.connect();
  s.post('Profiler.enable');
  s.post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
  process.on('exit', (exit) => {
    try {
      const ran = {};
      s.post('Profiler.takePreciseCoverage', (_e, r) => {
        const mine = (r?.result ?? []).flatMap((x) => {
          if (!x.url) return [];
          const file = x.url.startsWith('file:') || path.isAbsolute(x.url) ? rel(x.url.split('?')[0]) : undefined;
          return file && /\.(ts|tsx|mts)$/.test(file) && !/\.test\.(ts|tsx|mts)$/.test(file) ? [{ file, x }] : [];
        });
        s.post('Debugger.enable');
        real.mkdir(path.join(out, 'sources'), { recursive: true });
        real.mkdir(path.join(out, 'parts'), { recursive: true });
        for (const { file, x } of mine) {
          ran[file] = x.functions.filter((f) => f.ranges[0].count > 0).map((f) => [f.ranges[0].startOffset, f.ranges[0].endOffset]);
          const keep = path.join(out, 'sources', `${createHash('sha1').update(file).digest('hex')}.js`);
          if (!real.exists(keep)) s.post('Debugger.getScriptSource', { scriptId: x.scriptId }, (_e2, q) => q && real.write(keep, q.scriptSource));
        }
      });
      const part = { test: rel(test), ok: (process.exitCode ?? exit) === 0, ran, reads: [...reads], dirs: [...dirs], spawned: [...spawned] };
      real.write(path.join(out, 'parts', `${createHash('sha1').update(part.test).digest('hex')}.json`), JSON.stringify(part));
    } catch (err) {
      process.stderr.write(`impact-cover: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  });
}
