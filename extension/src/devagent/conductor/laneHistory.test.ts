// B8b M4: the sizes of past runs (the data the lane thresholds are derived from) are kept on disk, newest last, capped.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileLaneHistory, HISTORY_CAP } from './laneHistory.js';

const T = { timeout: 20_000 };

test('B8b M4: past run sizes are kept, read back, capped; a damaged file reads as no history', T, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jobs-lane-'));
  try {
    const h = new FileLaneHistory(dir);
    assert.deepEqual(await h.read(), []);
    await h.add({ files: 3, lines: 50 });
    await h.add({ files: 5, lines: 90 });
    assert.deepEqual(await h.read(), [{ files: 3, lines: 50 }, { files: 5, lines: 90 }]);
    for (let i = 0; i < HISTORY_CAP + 5; i++) await h.add({ files: i, lines: i });
    const all = await h.read();
    assert.equal(all.length, HISTORY_CAP);
    assert.equal(all.at(-1)!.files, HISTORY_CAP + 4);
    await writeFile(join(dir, 'lane-history.json'), '{ not json', 'utf8');
    assert.deepEqual(await h.read(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Runs ending at once (each with its own history object) all keep their size; none is lost', T, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jobs-lane-'));
  try {
    await Promise.all([1, 2, 3, 4, 5].map((n) => new FileLaneHistory(dir).add({ files: n, lines: n * 10 })));
    assert.deepEqual((await new FileLaneHistory(dir).read()).map((r) => r.files).sort(), [1, 2, 3, 4, 5]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
