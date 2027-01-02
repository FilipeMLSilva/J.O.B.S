// Looks inside the built package. `jobs package` runs this against the VSIX it
// just made (JOBS_VSIX = its path); run by hand it checks dist/jobs-<version>.vsix
// if one has been built, and is skipped otherwise.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { listZipEntries } from './zipEntries.js';

const EXTENSION_DIR = path.resolve(__dirname, '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(EXTENSION_DIR, 'package.json'), 'utf8')) as { version: string };
const vsixPath = process.env.JOBS_VSIX ?? path.join(EXTENSION_DIR, '..', 'dist', `jobs-${pkg.version}.vsix`);
const present = fs.existsSync(vsixPath);

test('zipEntries reads a zip central directory', { skip: present ? false : 'no built VSIX' }, () => {
  assert.ok(listZipEntries(fs.readFileSync(vsixPath)).length > 0);
});

test('the universal VSIX carries both sidecar binaries', { skip: present ? false : 'no built VSIX' }, () => {
  const entries = listZipEntries(fs.readFileSync(vsixPath));
  assert.ok(entries.includes('extension/bin/win32-x64/jobs-core.exe'), 'win32-x64 binary');
  assert.ok(entries.includes('extension/bin/win32-x64/jobs-helper.exe'), 'win32-x64 helper (2.6.0)');
  assert.ok(entries.includes('extension/dist/background.js'), 'the background process of the flows (2.6.0)');
  assert.ok(entries.includes('extension/bin/darwin-arm64/jobs-core'), 'darwin-arm64 binary');
});

test('the VSIX carries the walkthrough docs and the checklist', { skip: present ? false : 'no built VSIX' }, () => {
  const entries = new Set(listZipEntries(fs.readFileSync(vsixPath)));
  for (const doc of ['SETUP', 'WHAT-TO-TEST-FIRST', 'HUMAN-CHECKLIST', 'KNOWN-LIMITATIONS', 'MAC-NOTES', 'BREAKAGE-REPORTS']) {
    assert.ok(entries.has(`extension/media/docs/${doc}.md`), doc);
  }
  assert.ok(entries.has('extension/dist/extension.js'));
});

test('the VSIX carries the fonts its pages use, and the sum beside it is its own', { skip: present ? false : 'no built VSIX' }, () => {
  const entries = listZipEntries(fs.readFileSync(vsixPath));
  for (const font of fs.readdirSync(path.join(EXTENSION_DIR, 'media', 'fonts'))) assert.ok(entries.includes(`extension/media/fonts/${font}`), font);
  const [sum, name] = fs.readFileSync(`${vsixPath}.sha256`, 'utf8').trim().split(/\s+/);
  assert.equal(sum, createHash('sha256').update(fs.readFileSync(vsixPath)).digest('hex'));
  assert.equal(name, path.basename(vsixPath));
});
