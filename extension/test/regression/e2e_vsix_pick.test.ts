// e2e-ui crashed on the CI runner because it only knew `jobs-X.Y.Z.vsix` while the runner builds `jobs-X.Y.Z-win32-x64.vsix`. The picker takes both, and says what to do when there is none.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

interface Pick {
  pickVsix(files: string[]): string | undefined;
  findVsix(dir: string): string;
}
const load = async (): Promise<Pick> => (await import(pathToFileURL(path.join(__dirname, '..', '..', 'scripts', 'e2e', 'vsixPick.mjs')).href)) as Pick;

test('a target-suffixed VSIX (what the CI runner builds) is found', async () => {
  const p = await load();
  assert.equal(p.pickVsix(['jobs-2.5.7-win32-x64.vsix', 'jobs-2.5.7-win32-x64.vsix.sha256', 'jobs.vsix']), 'jobs-2.5.7-win32-x64.vsix');
  assert.equal(p.pickVsix(['jobs-2.5.7-darwin-arm64.vsix']), 'jobs-2.5.7-darwin-arm64.vsix');
});

test('a plain VSIX is found, the newest version wins, a plain name beats a suffixed one of the same version', async () => {
  const p = await load();
  assert.equal(p.pickVsix(['jobs-2.5.6.vsix']), 'jobs-2.5.6.vsix');
  assert.equal(p.pickVsix(['jobs-2.5.9.vsix', 'jobs-2.5.10.vsix', 'jobs-2.4.20.vsix']), 'jobs-2.5.10.vsix');
  assert.equal(p.pickVsix(['jobs-2.5.7-win32-x64.vsix', 'jobs-2.5.7.vsix']), 'jobs-2.5.7.vsix');
});

test('no candidate: undefined, and findVsix throws a message that names the folder and the build command', async () => {
  const p = await load();
  assert.equal(p.pickVsix(['jobs.vsix', 'jobs-2.5.7.vsix.sha256', 'notes.txt']), undefined);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsixpick-'));
  try {
    assert.throws(() => p.findVsix(dir), (e: Error) => e.message.includes('no VSIX in') && e.message.includes(dir) && e.message.includes('package.mjs'));
    assert.throws(() => p.findVsix(path.join(dir, 'missing')), /no VSIX in/);
    fs.writeFileSync(path.join(dir, 'jobs-2.5.7-win32-x64.vsix'), 'x');
    assert.equal(p.findVsix(dir), path.join(dir, 'jobs-2.5.7-win32-x64.vsix'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
