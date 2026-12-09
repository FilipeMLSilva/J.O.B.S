// Picks the VSIX an e2e run installs from dist/. `package.mjs` writes `jobs-X.Y.Z.vsix` (universal) or `jobs-X.Y.Z-<target>.vsix` (per target, e.g. the
// CI runner's win32-x64 build). Pure helper so the rule is unit-tested (test/regression/e2e_vsix_pick.test.ts).
import fs from 'node:fs';
import path from 'node:path';

const NAME = /^jobs-(\d+)\.(\d+)\.(\d+)(-[a-z0-9]+(?:-[a-z0-9]+)*)?\.vsix$/;

/** The VSIX file names in `files` that an e2e run can install: plain or target-suffixed, never `.sha256` sidecars or `jobs.vsix` aliases. */
export function vsixCandidates(files) {
  return files.filter((f) => NAME.test(f));
}

/** The newest candidate (highest version; a plain name beats a suffixed one of the same version), or undefined when there is none. */
export function pickVsix(files) {
  const key = (f) => {
    const m = NAME.exec(f);
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ? 0 : 1];
  };
  const sorted = vsixCandidates(files).sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < 4; i++) if (ka[i] !== kb[i]) return ka[i] - kb[i];
    return a.localeCompare(b);
  });
  return sorted.at(-1);
}

/** The full path of the VSIX to install from `distDir`; throws an Error that says what to do when there is none. */
export function findVsix(distDir) {
  const files = fs.existsSync(distDir) ? fs.readdirSync(distDir) : [];
  const f = pickVsix(files);
  if (!f) throw new Error(`no VSIX in ${distDir} matching jobs-<version>.vsix or jobs-<version>-<target>.vsix; build one with: node scripts/package.mjs --target <target> (in the lab root)`);
  return path.join(distDir, f);
}
