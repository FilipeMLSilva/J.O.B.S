#!/usr/bin/env node
// JOBS/scripts/golden-gate.mjs — B5 (the design notes): the golden-ticket
// evals as a gate. Runs `cargo test -p jobs-pipeline --test golden` and
// passes only when every fixture in
// jobs-pipeline/tests/fixtures/golden/*.json passed (count derived from the
// directory, not a literal) and 0 failed. Used two ways:
//   - imported by scripts/package.mjs, which refuses to package otherwise;
//   - run directly (`node scripts/golden-gate.mjs`) by `./jobs verify`.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIR = path.join(ROOT, 'jobs-pipeline', 'tests', 'fixtures', 'golden');

/** Every fixture present must pass: the required count is the fixture count. */
export function goldenRequired() {
  return fs.readdirSync(FIXTURE_DIR).filter((f) => /^\d+_.*\.json$/.test(f)).length;
}
export const GOLDEN_REQUIRED = goldenRequired();

export function runGoldenGate() {
  const result = spawnSync('cargo', ['test', '-p', 'jobs-pipeline', '--test', 'golden'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const m = output.match(/test result: \w+\. (\d+) passed; (\d+) failed/);
  const passed = m ? Number(m[1]) : 0;
  const failed = m ? Number(m[2]) : -1;
  const ok = result.status === 0 && GOLDEN_REQUIRED > 0 && passed === GOLDEN_REQUIRED && failed === 0;
  return { ok, passed, failed, output };
}

export function goldenGateOrExit() {
  const { ok, passed, failed, output } = runGoldenGate();
  if (ok) {
    console.log(`[golden] ${passed}/${GOLDEN_REQUIRED} golden tickets passed`);
    return;
  }
  console.error(output);
  console.error(
    `[golden] GATE FAILED: need ${GOLDEN_REQUIRED}/${GOLDEN_REQUIRED} golden tickets, ` +
      `got ${passed} passed, ${failed} failed`,
  );
  process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  goldenGateOrExit();
}
