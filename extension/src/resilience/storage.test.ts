// the design notes F7: a refused write is repeated (bounded, transient only), a corrupt file is moved aside, and every one of them is reported.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { FileFeedStore } from '../inbox/feedStore.js';
import { NO_REPORTS, setResilienceSink, type ResilienceEvent } from './report.js';
import { quarantine, retryFs, retryFsSync, writeAtomic } from './storage.js';
import { setTunableSource } from './tunables.js';

const busy = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
const sink = () => {
  const events: ResilienceEvent[] = [];
  return { events, s: { report: (e: ResilienceEvent) => void events.push(e) } };
};
const fast = () => setTunableSource((k) => (k === 'retry.storage.baseMs' ? 5 : undefined));

test('a write refused for a moment is repeated and the recovery is reported', async () => {
  fast();
  try {
    const { events, s } = sink();
    let n = 0;
    assert.equal(
      await retryFs('inbox feed', async () => {
        if (++n < 3) throw busy();
        return 'ok';
      }, s),
      'ok',
    );
    assert.deepEqual([events[0]!.kind, events[0]!.outcome, events[0]!.attempts, events[0]!.subject], ['storage_write_retry', 'recovered', 3, 'inbox feed']);
    const sync = sink();
    let m = 0;
    assert.equal(
      retryFsSync('viewers seen', () => {
        if (++m < 2) throw busy();
        return 1;
      }, sync.s),
      1,
    );
    assert.equal(sync.events[0]!.attempts, 2);
  } finally {
    setTunableSource(undefined);
  }
});

test('it gives up after the bounded tries with the cause and the next step; an error a repeat cannot fix is tried once', async () => {
  fast();
  try {
    const { events, s } = sink();
    let n = 0;
    await assert.rejects(
      retryFs('inbox feed', async () => {
        n++;
        throw busy();
      }, s),
      /could not be written after 4 tries[\s\S]*Next step: close anything that has the J\.O\.B\.S storage folder open/,
    );
    assert.equal(n, 4);
    assert.equal(events[0]!.outcome, 'gave-up');
    let full = 0;
    await assert.rejects(
      retryFs('x', async () => {
        full++;
        throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      }, s),
      /free some disk space/,
    );
    assert.equal(full, 1);
  } finally {
    setTunableSource(undefined);
  }
});

test('a corrupt feed file is moved aside, not overwritten, and reported; the fallback is a fresh state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-res-'));
  const seen: ResilienceEvent[] = [];
  setResilienceSink({ report: (e) => void seen.push(e) });
  try {
    const store = new FileFeedStore(dir);
    fs.writeFileSync(path.join(dir, 'inbox-feed.json'), '{not json');
    assert.equal(await store.load(), undefined);
    assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('inbox-feed.json.corrupt-')), 'the evidence is kept');
    assert.deepEqual([seen[0]!.kind, seen[0]!.outcome], ['storage_write_retry', 'fell-back']);
    await writeAtomic('inbox feed', path.join(dir, 'a.json'), '{"a":1}', { report: () => undefined });
    assert.equal(fs.readFileSync(path.join(dir, 'a.json'), 'utf8'), '{"a":1}');
    assert.equal(quarantine('x', path.join(dir, 'nope.json'), 'r', { report: () => undefined }), undefined);
  } finally {
    setResilienceSink(NO_REPORTS);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
