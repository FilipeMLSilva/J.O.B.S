import assert from 'node:assert/strict';
import * as path from 'node:path';
import { test } from 'node:test';
import { cargoTargetDir, debugSidecarPath } from './sidecarBin.js';

test('sidecar path: default target dir, then CARGO_TARGET_DIR absolute and relative', () => {
  const root = path.resolve('/lab/jobs');
  assert.equal(debugSidecarPath(root, {}, 'linux'), path.join(root, 'target', 'debug', 'jobs-core'));
  assert.equal(debugSidecarPath(root, {}, 'win32'), path.join(root, 'target', 'debug', 'jobs-core.exe'));
  const abs = path.resolve('/elsewhere/t');
  assert.equal(cargoTargetDir(root, { CARGO_TARGET_DIR: abs }), abs);
  assert.equal(debugSidecarPath(root, { CARGO_TARGET_DIR: 'tgt' }, 'linux'), path.join(root, 'tgt', 'debug', 'jobs-core'));
});
