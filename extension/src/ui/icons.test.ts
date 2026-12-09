//

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { ICON_SVG, iconFiles } from './icons.js';

test('the installed extension\'s icons are used when it has them; otherwise copies are written to J.O.B.S storage, kept identical to media/', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-icons-'));
  try {
    const ext = path.join(root, 'ext');
    const storage = path.join(root, 'storage');
    fs.mkdirSync(ext);
    const own = iconFiles(ext, storage);
    assert.deepEqual(own, { light: path.join(storage, 'icons', 'jobs-light.svg'), dark: path.join(storage, 'icons', 'jobs-dark.svg') });
    assert.equal(fs.readFileSync(own.dark, 'utf8'), ICON_SVG.dark);
    fs.writeFileSync(own.light, 'stale');
    iconFiles(ext, storage);
    assert.equal(fs.readFileSync(own.light, 'utf8'), ICON_SVG.light, 'a stale copy is rewritten');
    fs.mkdirSync(path.join(ext, 'media'));
    fs.writeFileSync(path.join(ext, 'media', 'jobs-light.svg'), ICON_SVG.light);
    fs.writeFileSync(path.join(ext, 'media', 'jobs-dark.svg'), ICON_SVG.dark);
    assert.deepEqual(iconFiles(ext, storage), { light: path.join(ext, 'media', 'jobs-light.svg'), dark: path.join(ext, 'media', 'jobs-dark.svg') });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the embedded SVGs are the files shipped in media/', () => {
  const media = path.join(__dirname, '..', '..', 'media');
  assert.equal(fs.readFileSync(path.join(media, 'jobs-light.svg'), 'utf8').trim(), ICON_SVG.light);
  assert.equal(fs.readFileSync(path.join(media, 'jobs-dark.svg'), 'utf8').trim(), ICON_SVG.dark);
});
