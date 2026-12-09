// The E2E rig survives a pending VS Code update by itself. With `updating_version` in the install folder every new
// Code.exe launch hangs, so the rig runs on a copy of the RUNNING version folder with win32VersionedUpdate=false. Fake install folders only.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

interface Rig {
  inspectInstall(dir: string): { pending: boolean; updating: string; running: string };
  ensureVscodeCopy(dir: string, copyRoot: string): string;
}
const load = async (): Promise<Rig> => (await import(pathToFileURL(path.join(__dirname, '..', '..', 'scripts', 'e2e', 'rig.mjs')).href)) as Rig;

function fakeInstall(pending: boolean): { dir: string; copy: string; done: () => void } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-rigcopy-'));
  const dir = path.join(base, 'install');
  fs.mkdirSync(path.join(dir, '261c84cb1e', 'resources', 'app'), { recursive: true });
  fs.writeFileSync(path.join(dir, '261c84cb1e', 'resources', 'app', 'product.json'), '{\n\t"win32VersionedUpdate": true,\n\t"version": "1.144.1"\n}\n');
  fs.mkdirSync(path.join(dir, 'a717861c07', 'resources', 'app'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'code.cmd'), '@echo off');
  fs.writeFileSync(path.join(dir, 'Code.exe'), 'exe');
  fs.writeFileSync(path.join(dir, 'Code.VisualElementsManifest.xml'), '<x/>');
  if (pending) fs.writeFileSync(path.join(dir, 'updating_version'), 'a717861c07586a53d83b80d742cd3f59b20a6273');
  return { dir, copy: path.join(base, 'copy'), done: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test('a pending update is detected and the running version folder is the one not named in updating_version', async () => {
  const f = fakeInstall(true);
  try {
    const rig = await load();
    const i = rig.inspectInstall(f.dir);
    assert.equal(i.pending, true);
    assert.equal(i.running, '261c84cb1e');
  } finally {
    f.done();
  }
});

test('no pending update: no copy, the install is used as is', async () => {
  const f = fakeInstall(false);
  try {
    const rig = await load();
    assert.equal(rig.inspectInstall(f.dir).pending, false);
    assert.equal(rig.ensureVscodeCopy(f.dir, f.copy), '');
    assert.equal(fs.existsSync(f.copy), false);
  } finally {
    f.done();
  }
});

test('the copy holds Code.exe, the manifest, bin and ONLY the running folder, patched; the install is untouched; it is reused', async () => {
  const f = fakeInstall(true);
  try {
    const rig = await load();
    const exe = rig.ensureVscodeCopy(f.dir, f.copy);
    assert.equal(exe, path.join(f.copy, 'Code.exe'));
    assert.ok(fs.existsSync(path.join(f.copy, 'Code.VisualElementsManifest.xml')));
    assert.ok(fs.existsSync(path.join(f.copy, 'bin', 'code.cmd')));
    assert.equal(fs.existsSync(path.join(f.copy, 'a717861c07')), false);
    const prod = fs.readFileSync(path.join(f.copy, '261c84cb1e', 'resources', 'app', 'product.json'), 'utf8');
    assert.match(prod, /"win32VersionedUpdate":\s*false/);
    assert.match(fs.readFileSync(path.join(f.dir, '261c84cb1e', 'resources', 'app', 'product.json'), 'utf8'), /"win32VersionedUpdate":\s*true/);
    assert.ok(fs.existsSync(path.join(f.dir, 'updating_version')));
    // reused: a marker file inside the copy survives a second call
    fs.writeFileSync(path.join(f.copy, 'marker'), 'x');
    assert.equal(rig.ensureVscodeCopy(f.dir, f.copy), exe);
    assert.ok(fs.existsSync(path.join(f.copy, 'marker')));
    // another running version: the copy is rebuilt
    fs.renameSync(path.join(f.dir, '261c84cb1e'), path.join(f.dir, '2222222222'));
    rig.ensureVscodeCopy(f.dir, f.copy);
    assert.equal(fs.existsSync(path.join(f.copy, 'marker')), false);
    assert.ok(fs.existsSync(path.join(f.copy, '2222222222', 'resources', 'app', 'product.json')));
  } finally {
    f.done();
  }
});

test('JOBS_VSCODE still wins over the copy', async () => {
  const f = fakeInstall(true);
  const prev = process.env.JOBS_VSCODE;
  try {
    process.env.JOBS_VSCODE = path.join(f.dir, 'Code.exe');
    const rig = (await load()) as Rig & { findCode(): string };
    assert.equal(rig.findCode(), path.join(f.dir, 'Code.exe'));
  } finally {
    if (prev === undefined) delete process.env.JOBS_VSCODE;
    else process.env.JOBS_VSCODE = prev;
    f.done();
  }
});
