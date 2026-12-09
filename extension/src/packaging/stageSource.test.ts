// "Expose Everything": the pack-time staging of the J.O.B.S source (scripts/stage-source.mjs).
// A fake workspace is staged into a throwaway folder; nothing here builds or scans the real one
// (the real VSIX is scanned by `jobs package`, and by hand with `jobs-lint --scan-dir`).

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
// @ts-expect-error a plain .mjs script with no type declarations
import { EXCLUDED, escapeSecretShapes, rewriteLabPaths, stageSource } from '../../../scripts/stage-source.mjs';

function write(root: string, rel: string, text: string): void {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}

function fakeWorkspace(): { root: string; dest: string; done: () => void } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-stage-'));
  const root = path.join(base, 'ws');
  write(root, 'Cargo.toml', '[workspace]\nmembers = ["a", "jobs-guard"]\n');
  write(root, 'Cargo.lock', '# lock\n');
  write(root, 'a/Cargo.toml', '[package]\nname = "a"\n');
  write(root, 'a/src/lib.rs', '// built in C:\\Example Lab\\x by Example User\npub fn f() {}\n');
  write(root, 'a/target/debug/junk', 'junk');
  write(root, 'jobs-guard/src/secrets.rs', 'table of secret shapes');
  write(root, 'guard-fixtures/leak.txt', 'planted');
  write(root, 'STATUS.md', 'lab notes');
  write(root, 'scripts/package.mjs', '// pack\n');
  write(root, 'scripts/stage-source.mjs', '// the tool\n');
  write(root, 'extension/package.json', '{"name":"jobs"}\n');
  write(root, 'extension/package-lock.json', '{}\n');
  write(root, 'extension/src/a.test.ts', "const k = 'AKIAIOSFODNN7EXAMPLE';\n");
  write(root, 'extension/node_modules/dep/index.js', 'x');
  write(root, 'extension/bin/win32-x64/jobs-core.exe', 'bin');
  write(root, 'extension/dist/extension.js', 'out');
  write(root, 'headless/bin/jobs-headless.mjs', '#!/usr/bin/env node\n');
  write(root, 'headless/package.json', '{}\n');
  return { root, dest: path.join(base, 'out'), done: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test('lab paths are rewritten and a secret-shaped test string keeps its value but loses its shape', () => {
  assert.equal(rewriteLabPaths('C:\\Example Lab\\x / C:/Example Lab / Example User / ~/.claude'), '<lab>\\x / <lab> / <user> / ~/.<agent-dir>');
  const escaped = escapeSecretShapes("a = 'AKIAIOSFODNN7EXAMPLE'; b = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'; c = '-----BEGIN RSA PRIVATE KEY-----'");
  assert.ok(!/AKIA[0-9A-Z]{16}/.test(escaped) && !/ghp_[A-Za-z0-9]{36}/.test(escaped) && !/-----BEGIN/.test(escaped));
  // The same JavaScript string value, read back.
  assert.equal(eval(escapeSecretShapes("'AKIAIOSFODNN7EXAMPLE'")), 'AKIAIOSFODNN7EXAMPLE');
  assert.equal(eval(escapeSecretShapes("'-----BEGIN RSA PRIVATE KEY-----'")), '-----BEGIN RSA PRIVATE KEY-----');
});

test('the staged source has the crates, the TypeScript and the manifests, and none of the build output', () => {
  const { root, dest, done } = fakeWorkspace();
  try {
    const r = stageSource(dest, root);
    const has = (rel: string) => fs.existsSync(path.join(dest, rel));
    for (const rel of ['Cargo.toml', 'Cargo.lock', 'a/Cargo.toml', 'a/src/lib.rs', 'jobs-guard/src/secrets.rs', 'extension/package.json', 'extension/package-lock.json', 'extension/src/a.test.ts', 'headless/bin/jobs-headless.mjs', 'headless/package.json', 'SOURCE-NOTES.md']) {
      assert.ok(has(rel), `${rel} is shipped`);
    }
    for (const rel of ['a/target', 'extension/node_modules', 'extension/bin', 'extension/dist', 'guard-fixtures', 'STATUS.md', 'scripts/stage-source.mjs', 'scripts/package.mjs']) {
      assert.ok(!has(rel), `${rel} is left out`);
    }
    assert.ok(r.files >= 10);
    assert.deepEqual(r.rewritten, ['a/src/lib.rs', 'extension/src/a.test.ts']);
    const lib = fs.readFileSync(path.join(dest, 'a/src/lib.rs'), 'utf8');
    assert.ok(!/Example Lab|Example User/.test(lib));
    assert.ok(!/AKIA[0-9A-Z]{16}/.test(fs.readFileSync(path.join(dest, 'extension/src/a.test.ts'), 'utf8')));
  } finally {
    done();
  }
});

test('SOURCE-NOTES.md lists every exclusion with its reason and says how to get back to the shipped build', () => {
  const { root, dest, done } = fakeWorkspace();
  try {
    stageSource(dest, root);
    const notes = fs.readFileSync(path.join(dest, 'SOURCE-NOTES.md'), 'utf8');
    for (const what of ['guard-fixtures', 'scripts/stage-source.mjs', '**/node_modules']) {
      assert.ok(notes.includes(`\`${what}`), `${what} is listed`);
    }
    assert.match(notes, /Reinstalling the shipped VSIX is always the way back/);
    assert.ok(!/Example Lab|Example User|\.claude/.test(notes), 'the notes pass the package scan themselves');
  } finally {
    done();
  }
});

test('the VSIX ignore file re-includes source/ after the patterns that would strip its tests, and the pack script stages and removes it', () => {
  const ext = path.resolve(__dirname, '..', '..');
  const ignore = fs.readFileSync(path.join(ext, '.vscodeignore'), 'utf8').split(/\r?\n/);
  assert.ok(ignore.indexOf('!source/**') > ignore.indexOf('**/*.test.ts'), 'negation comes after the exclusions');
  const pack = fs.readFileSync(path.join(ext, '..', 'scripts', 'package.mjs'), 'utf8');
  assert.match(pack, /stageSourceForVsix\(\)/);
  assert.match(pack, /finally \{\s*fs\.rmSync\(SOURCE_STAGE/);
});

test('staging into extension/source, inside the tree it copies, does not copy itself into itself', () => {
  const { root, done } = fakeWorkspace();
  try {
    const dest = path.join(root, 'extension', 'source');
    stageSource(dest, root);
    stageSource(dest, root); // a second pack over a leftover stage
    assert.ok(fs.existsSync(path.join(dest, 'extension', 'package.json')));
    assert.ok(!fs.existsSync(path.join(dest, 'extension', 'source')), 'no nested source/extension/source');
  } finally {
    done();
  }
});

test('the exposed README lists every exclusion of the staged source, with its reason', () => {
  const readme = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'jobs-expose', 'README.md.txt'), 'utf8');
  for (const [what, why] of EXCLUDED as [string, string][]) {
    for (const piece of what.split(/,\s*| and /).filter((p) => !/\s/.test(p))) {
      assert.ok(readme.includes(`\`${piece}\``), `README lists ${piece}`);
    }
    assert.ok(why.length > 10, `${what} has a reason`);
  }
  assert.match(readme, /Left out of `source\/`, and why/);
});
