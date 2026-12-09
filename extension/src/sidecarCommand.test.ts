import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { platformKey, resolveSidecarCommand, selectBundledTarget } from './sidecarCommand.js';

test('JOBS_CORE_BIN env var takes priority over everything else', () => {
  const previous = process.env.JOBS_CORE_BIN;
  process.env.JOBS_CORE_BIN = path.join('fake', 'jobs-core');
  try {
    const cmd = resolveSidecarCommand('/some/extension/root');
    assert.equal(cmd.command, path.join('fake', 'jobs-core'));
    assert.deepEqual(cmd.args, ['serve']);
  } finally {
    if (previous === undefined) delete process.env.JOBS_CORE_BIN;
    else process.env.JOBS_CORE_BIN = previous;
  }
});

test('a bundled binary next to the extension is used when present', () => {
  const previous = process.env.JOBS_CORE_BIN;
  delete process.env.JOBS_CORE_BIN;
  const extensionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-ext-root-'));
  try {
    const binDir = path.join(extensionRoot, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const binaryName = process.platform === 'win32' ? 'jobs-core.exe' : 'jobs-core';
    const binaryPath = path.join(binDir, binaryName);
    fs.writeFileSync(binaryPath, '');

    const cmd = resolveSidecarCommand(extensionRoot);
    assert.equal(cmd.command, binaryPath);
    assert.deepEqual(cmd.args, ['serve']);
    assert.equal(cmd.cwd, extensionRoot);
  } finally {
    if (previous === undefined) delete process.env.JOBS_CORE_BIN;
    else process.env.JOBS_CORE_BIN = previous;
  }
});

test('a platform-specific bundled binary is preferred over a flat bin/ one', () => {
  const previous = process.env.JOBS_CORE_BIN;
  delete process.env.JOBS_CORE_BIN;
  const extensionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-ext-root-'));
  try {
    const binaryName = process.platform === 'win32' ? 'jobs-core.exe' : 'jobs-core';

    // A flat bin/ binary exists (older/simple layout)...
    const flatDir = path.join(extensionRoot, 'bin');
    fs.mkdirSync(flatDir, { recursive: true });
    fs.writeFileSync(path.join(flatDir, binaryName), '');

    // ...but a platform-specific one should win when present.
    const platformDir = path.join(extensionRoot, 'bin', platformKey());
    fs.mkdirSync(platformDir, { recursive: true });
    const platformBinaryPath = path.join(platformDir, binaryName);
    fs.writeFileSync(platformBinaryPath, '');

    const cmd = resolveSidecarCommand(extensionRoot);
    assert.equal(cmd.command, platformBinaryPath);
    assert.deepEqual(cmd.args, ['serve']);
    assert.equal(cmd.cwd, extensionRoot);
  } finally {
    if (previous === undefined) delete process.env.JOBS_CORE_BIN;
    else process.env.JOBS_CORE_BIN = previous;
  }
});

test('platformKey combines process.platform and process.arch', () => {
  assert.equal(platformKey(), `${process.platform}-${process.arch}`);
});

test('dev fallback walks up to the real JOBS workspace root', () => {
  const previous = process.env.JOBS_CORE_BIN;
  delete process.env.JOBS_CORE_BIN;
  try {
    // No extensionRoot given, and it has no bin/ directory either — this
    // must fall back to the Cargo workspace this file itself lives under.
    const cmd = resolveSidecarCommand();
    assert.ok(fs.existsSync(path.join(cmd.cwd, 'Cargo.toml')), `expected a Cargo.toml under ${cmd.cwd}`);
    assert.ok(cmd.args.includes('serve'));
  } finally {
    if (previous === undefined) delete process.env.JOBS_CORE_BIN;
    else process.env.JOBS_CORE_BIN = previous;
  }
});

test('selectBundledTarget: win32-x64 gets the .exe sidecar', () => {
  assert.deepEqual(selectBundledTarget('win32', 'x64'), { supported: true, key: 'win32-x64', binary: 'jobs-core.exe' });
});

test('selectBundledTarget: darwin-arm64 gets the unix sidecar', () => {
  assert.deepEqual(selectBundledTarget('darwin', 'arm64'), { supported: true, key: 'darwin-arm64', binary: 'jobs-core' });
});

test('selectBundledTarget: unsupported platform/arch pairs say so, naming the machine and what is covered', () => {
  for (const [platform, arch] of [['darwin', 'x64'], ['linux', 'x64'], ['linux', 'arm64'], ['win32', 'arm64'], ['freebsd', 'x64']]) {
    const result = selectBundledTarget(platform, arch);
    assert.equal(result.supported, false, `${platform}-${arch}`);
    if (!result.supported) {
      assert.equal(result.key, `${platform}-${arch}`);
      assert.match(result.message, new RegExp(`${platform}-${arch}`));
      assert.match(result.message, /win32-x64, darwin-arm64/);
    }
  }
});

test('a packaged bin/ with no binary for this machine throws a clear error, not a dev-mode lookup', () => {
  const previous = process.env.JOBS_CORE_BIN;
  delete process.env.JOBS_CORE_BIN;
  const extensionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-ext-root-'));
  try {
    fs.mkdirSync(path.join(extensionRoot, 'bin', 'some-other-target'), { recursive: true });
    assert.throws(() => resolveSidecarCommand(extensionRoot), /helper program/);
  } finally {
    fs.rmSync(extensionRoot, { recursive: true, force: true });
    if (previous === undefined) delete process.env.JOBS_CORE_BIN;
    else process.env.JOBS_CORE_BIN = previous;
  }
});
