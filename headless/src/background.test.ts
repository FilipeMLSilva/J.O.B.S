// A flow that is due runs with no window anywhere, over the real sidecar and the real files of this PC (in a temp folder).

import '../../extension/src/testEnv.js';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { READY_MADE } from '../../extension/src/flows/page.js';
import { FlowShelf } from '../../extension/src/flows/shelf.js';
import { RunStore } from '../../extension/src/flows/runs.js';
import type { FlowFile } from '../../extension/src/flows/types.js';
import { FakeJira, restIssue } from '../../extension/src/jira/fakeJira.js';
import { RecordingRunner } from '../../extension/src/live/fakePorts.js';
import { debugSidecarPath } from '../../extension/src/testFixtures/sidecarBin.js';
import { openWork } from './background.js';

const binary = debugSidecarPath(path.resolve(__dirname, '..', '..'));

async function closedPc(body: (x: { storage: string; now: { at: number }; told: string[]; logs: string[]; open: () => ReturnType<typeof openWork> }) => Promise<void>): Promise<void> {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-bg-'));
  const config = path.join(storage, 'settings.json');
  fs.writeFileSync(config, JSON.stringify({ 'jobs.repo': 'acme/widget-api', 'jobs.headless.sidecar': binary, 'jobs.headless.workspaceRoot': storage, 'jobs.headless.transport': 'fake', 'jobs.headless.mode': 'dev' }));
  const now = { at: new Date(2027, 0, 4, 9, 1).getTime() }; // a Monday, one minute after nine
  const told: string[] = [];
  const logs: string[] = [];
  const runner = new RecordingRunner((_c, args) => (args[1] === 'list' ? { code: 0, stdout: '[]', stderr: '' } : undefined));
  const jira = new FakeJira({ issues: { 'ABC-1': restIssue('ABC-1', { summary: 'Add a thing', description: 'Add a thing.', labels: [] }) } });
  const open = () => openWork(storage, config, { now: () => now.at, tell: (t) => void told.push(t), log: (l) => void logs.push(l), host: { runner, jira } });
  try {
    await body({ storage, now, told, logs, open });
  } finally {
    fs.rmSync(storage, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test('a flow that is due runs while VS Code is closed, once, and its list lands in the feed', async () => {
  await closedPc(async ({ storage, now, told, logs, open }) => {
    const shelf = new FlowShelf(storage, () => now.at - 3_600_000, new Set());
    const f = READY_MADE.find((x) => x.id === 'morning-list')!;
    await shelf.save(f, true);
    await shelf.turnOn(f);
    const w = await open();
    try {
      await w.runner.tick();
      await w.runner.idle();
      await w.runner.tick();
      await w.runner.idle();
    } finally {
      await w.close();
    }
    const runs = await new RunStore(storage, 'look', () => now.at).all();
    assert.equal(runs.length, 1, logs.join('\n'));
    const feed = fs.readFileSync(path.join(storage, 'automations', 'inbox-feed.jsonl'), 'utf8').trim().split('\n');
    assert.equal(feed.length, 1);
    assert.match(feed[0]!, /ticket/);
    assert.equal(told.length, 1, 'the person is told once');
  });
});

test('what uses a model waits for VS Code, and says so; nothing is asked of a model here', async () => {
  await closedPc(async ({ storage, now, open }) => {
    const f: FlowFile = { jobsFlow: 1, id: 'check', name: 'Check', steps: { time: { use: 'on.time', with: { at: '09:00', zone: 'local' } }, check: { use: 'do.check-ticket', with: { ticket: 'ABC-1' } } }, links: ['time -> check'], limits: { again: 'skip', runsPerHour: 10 } };
    const shelf = new FlowShelf(storage, () => now.at - 3_600_000, new Set());
    await shelf.save(f, true);
    await shelf.turnOn(f);
    assert.deepEqual((await shelf.all()).map((x) => [x.on, x.problems]), [[true, []]]);
    const w = await open();
    try {
      await w.runner.tick();
      await w.runner.idle();
    } finally {
      await w.close();
    }
    const [run] = await new RunStore(storage, 'look', () => now.at).all();
    assert.ok(run, 'the run began');
    assert.ok(!run.lines.some((l) => l.t === 'begin' && 'step' in l && l.step === 'check'), JSON.stringify(run.lines));
  });
});
