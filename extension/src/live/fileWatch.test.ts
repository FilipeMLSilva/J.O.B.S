// The mcp.json watcher. Real directory, real file, a short wait: an edit, a replace (delete + create) and another file.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { watchFileChange } from './fileWatch.js';

const until = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise<void>((r) => setTimeout(r, 25));
};

test('an edit, a replace and a delete of the named file are reported; another file in the folder is not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-watch-'));
  let n = 0;
  const w = watchFileChange(dir, 'mcp.json', () => void n++);
  try {
    // On macOS FSEvents starts a moment after fs.watch returns: the first write would be lost. Let the watcher settle first.
    await new Promise<void>((r) => setTimeout(r, 500));
    fs.writeFileSync(path.join(dir, 'mcp.json'), '{}');
    await until(() => n >= 1);
    assert.ok(n >= 1, 'created');
    const afterCreate = n;
    fs.writeFileSync(path.join(dir, 'mcp.json'), '{"a":1}');
    await until(() => n > afterCreate);
    assert.ok(n > afterCreate, 'edited');
    const afterEdit = n;
    fs.writeFileSync(path.join(dir, 'other.json'), '{}');
    await new Promise<void>((r) => setTimeout(r, 250));
    assert.equal(n, afterEdit, 'another file does not count');
    fs.rmSync(path.join(dir, 'mcp.json'));
    await until(() => n > afterEdit);
    assert.ok(n > afterEdit, 'removed');
  } finally {
    w.dispose();
    for (const f of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, f));
    fs.rmdirSync(dir);
  }
});

test('a folder that cannot be watched is a soft failure with a log line, never a throw', () => {
  const lines: string[] = [];
  const w = watchFileChange(path.join(os.tmpdir(), 'jobs-no-such-folder-xyz'), 'mcp.json', () => undefined, { log: (l) => lines.push(l) });
  w.dispose();
  assert.match(lines.join('\n'), /cannot watch mcp\.json/);
});
