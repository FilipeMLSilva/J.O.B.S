// Test preload: every directory a test process creates with fs.mkdtemp / fs.mkdtempSync / fs.promises.mkdtemp
// directly under the OS temp root is removed when that process exits, pass or fail.
// Loaded with `node --import <this file>` by the npm test scripts (extension, headless) and by sandbox/run.mjs.
// It only ever removes what its own process created, and only paths directly under os.tmpdir().
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import './test-rm-guard.mjs'; // recursive deletes in tests may only touch scratch folders

/** Exempt one directory from the sweep (for example a scenario folder kept on purpose with --keep). */
export function keepTmp(dir) {
  globalThis[KEY]?.delete(path.resolve(dir));
}

const KEY = Symbol.for('jobs.testTmpSweep');
if (!globalThis[KEY]) {
  const made = new Set();
  globalThis[KEY] = made;
  const root = () => path.resolve(os.tmpdir());
  const directlyUnderTemp = (p) => {
    const abs = path.resolve(p);
    return path.dirname(abs) === root() && abs !== root();
  };
  const note = (p) => {
    if (typeof p === 'string' && directlyUnderTemp(p)) made.add(path.resolve(p));
    return p;
  };

  const sync = fs.mkdtempSync;
  fs.mkdtempSync = function (...a) {
    return note(sync.apply(this, a));
  };
  const cb = fs.mkdtemp;
  fs.mkdtemp = function (...a) {
    const last = a[a.length - 1];
    if (typeof last === 'function') a[a.length - 1] = (err, p, ...r) => last(err, err ? p : note(p), ...r);
    return cb.apply(this, a);
  };
  const prom = fs.promises.mkdtemp;
  fs.promises.mkdtemp = async function (...a) {
    return note(await prom.apply(this, a));
  };
  syncBuiltinESMExports();

  process.on('exit', () => {
    for (const dir of made) {
      try {
        if (directlyUnderTemp(dir)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // A directory something still holds open: leave it; the next run's temp root is not shared state.
      }
    }
  });
}
