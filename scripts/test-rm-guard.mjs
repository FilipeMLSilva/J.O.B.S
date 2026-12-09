// Test guard: a recursive delete may only touch a path STRICTLY INSIDE a test scratch root.
// Incident 2026-10-21: a test computed its cleanup path with one `..` too many and rmSync'd the user TEMP root.
// Scratch roots: os.tmpdir() and $JOBS_DATA_DIR/tmp (the same folder under scripts/with-data-tmp.mjs). The roots
// themselves, drive roots, home, the data root and its direct children, the JOBS root, and anything outside throw.
// Installed by scripts/test-tmp-sweep.mjs (preloaded by every npm test script) and by extension/src/testEnv.ts.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const win = process.platform === 'win32';
const norm = (p) => (win ? p.toLowerCase() : p);

/** realpath of the nearest existing ancestor + the not-yet-existing tail, so a junction or symlink cannot hide a root. */
function real(p) {
  let abs = path.resolve(p);
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(abs), ...tail.reverse());
    } catch {
      const up = path.dirname(abs);
      if (up === abs) return path.join(abs, ...tail.reverse());
      tail.push(path.basename(abs));
      abs = up;
    }
  }
}

const same = (a, b) => norm(a) === norm(b);
const inside = (child, parent) => {
  const rel = path.relative(norm(parent), norm(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/** Returns null when a recursive delete of `target` is allowed, otherwise the reason it is refused. */
export function recursiveDeleteRefusal(target, env = process.env, tmpRoot = os.tmpdir(), home = os.homedir()) {
  const abs = real(target);
  if (same(abs, path.parse(abs).root)) return 'a filesystem or drive root';
  const roots = [real(tmpRoot)];
  const data = (env.JOBS_DATA_DIR ?? '').trim();
  const protectedPaths = [[real(home), 'the user home'], [real(tmpRoot), 'the OS temp root']];
  if (data) {
    const dataReal = real(data);
    protectedPaths.push([dataReal, 'the data root'], [path.dirname(dataReal), 'the data hub']);
    roots.push(path.join(dataReal, 'tmp'));
    try {
      for (const e of fs.readdirSync(path.dirname(dataReal))) protectedPaths.push([path.join(path.dirname(dataReal), e), 'a data root folder']);
    } catch {
      // unreadable: the other rules still apply
    }
    protectedPaths.push([path.join(dataReal, 'tmp'), 'the data temp root']);
  }
  protectedPaths.push([real(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')), 'the JOBS root']);
  for (const [p, what] of protectedPaths) if (same(abs, p)) return what;
  for (const [p, what] of protectedPaths) if (inside(p, abs)) return `a parent of ${what}`;
  if (!roots.some((r) => inside(abs, r))) return 'outside the test scratch roots (os.tmpdir() and $JOBS_DATA_DIR/tmp)';
  return null;
}

const asPath = (p) => (p instanceof URL ? fileURLToPath(p) : Buffer.isBuffer(p) ? p.toString() : p);

export function assertRecursiveDeleteAllowed(target, fn = 'rm') {
  const p = asPath(target);
  if (typeof p !== 'string') return;
  const why = recursiveDeleteRefusal(p);
  if (why) throw new Error(`test rm guard: refusing recursive ${fn}(${p}): it is ${why}. Recursive deletes in tests may only target a folder inside the scratch temp root.`);
}

const KEY = Symbol.for('jobs.testRmGuard');
export function installRmGuard() {
  if (globalThis[KEY]) return;
  globalThis[KEY] = true;
  const wrap = (obj, name, rec = (o) => o && o.recursive) => {
    const orig = obj[name];
    if (typeof orig !== 'function') return;
    obj[name] = function (p, opts, ...rest) {
      if (rec(opts)) {
        if (name === 'rm' && obj === fs.promises) {
          try {
            assertRecursiveDeleteAllowed(p, `fs.promises.${name}`);
          } catch (e) {
            return Promise.reject(e);
          }
        } else assertRecursiveDeleteAllowed(p, `fs.${name}`);
      }
      return orig.call(this, p, opts, ...rest);
    };
  };
  for (const n of ['rmSync', 'rm', 'rmdirSync', 'rmdir']) wrap(fs, n);
  for (const n of ['rm', 'rmdir']) wrap(fs.promises, n);
  syncBuiltinESMExports();
}

installRmGuard();
