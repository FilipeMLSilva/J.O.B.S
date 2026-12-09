// The extension's identity is `filipemlsilva.jobs` (the team was renamed; it was `previous-publisher.jobs` from 2.1.0). A package without the publisher would be `undefined_publisher.jobs`: a different extension to
// VS Code, with its own storage and secrets, installed beside the one people have. The one-time handover (handover/oldInstall.ts) depends on both ids.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { PREVIOUS_EXTENSION_IDS } from '../handover/oldInstall.js';

const EXTENSION_DIR = path.resolve(__dirname, '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(EXTENSION_DIR, 'package.json'), 'utf8')) as { name: string; publisher?: string; author?: string };

test('package.json names the publisher the new publisher id, so the extension id is filipemlsilva.jobs', () => {
  assert.equal(pkg.publisher, 'filipemlsilva');
  assert.equal(pkg.author, 'Filipe Silva');
  assert.equal(`${pkg.publisher}.${pkg.name}`, 'filipemlsilva.jobs');
  assert.ok(!PREVIOUS_EXTENSION_IDS.includes(`${pkg.publisher}.${pkg.name}`), 'the id is never one of the previous ids');
  assert.deepEqual([...PREVIOUS_EXTENSION_IDS], ['previous-publisher.jobs', 'undefined_publisher.jobs'], 'newest first');
});

test('the packaging script refuses a package.json whose publisher is not the new publisher id', () => {
  const script = fs.readFileSync(path.join(EXTENSION_DIR, '..', 'scripts', 'package.mjs'), 'utf8');
  assert.match(script, /pkg\.publisher !== 'filipemlsilva'\) fail\(/);
});
