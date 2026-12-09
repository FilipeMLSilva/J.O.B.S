// C6: "0 worklog posts without approval across the suite". The sidecar's own
// approval check is covered in Rust (standup_rpc.rs); here the extension side
// proves it posts only what `standup/authorized` returns, that every post goes
// through the provenance marker, and that no other code path writes a worklog.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { ScriptedSidecar } from '../inbox/fakePorts.js';
import { FakeJiraWire } from '../jira/fakeJira.js';
import { hasProvenanceMarker } from '../provenance/index.js';
import { StandupEngine } from './engine.js';
import { FakeStandupUi, RecordingWorklogWriter } from './fakePorts.js';
import { JiraWorklogWriter } from './jiraWorklog.js';
import type { ApprovedWorklog, PeriodKind } from './ports.js';
import { windowFor } from './window.js';

const NOW = new Date(2026, 9, 1, 14, 30, 0); // local 2026-10-01 14:30

const item = { decisionId: 'ABC-1:worklog:h1', key: 'ABC-1', timeSpent: '1h 20m', minutes: 80, startedIso: '2026-10-01T08:00:00.000+0000', comment: 'Edited a.rs.', runId: 'worklog-h1' };
const draft = { decisionId: 'ABC-1:worklog:h1', key: 'ABC-1', timeSpent: '1h 20m', minutes: 80, comment: 'Edited a.rs.' };

// Every call a worklog could be written by, across the whole suite.
const everyPost: { by: string; approved: boolean }[] = [];

function build(answers: Record<string, unknown>, opts: { writer?: RecordingWorklogWriter; period?: PeriodKind | null; degraded?: string } = {}) {
  const sidecar = new ScriptedSidecar(answers);
  const poster = opts.writer ?? new RecordingWorklogWriter();
  const ui = new FakeStandupUi('period' in opts ? opts.period : 'today');
  const engine = new StandupEngine({
    sidecar,
    degraded: () => (opts.degraded ? { refusalFor: () => opts.degraded } : undefined),
    ui,
    storagePath: '/store',
    writer: poster,
    now: () => NOW,
  });
  return { engine, sidecar, poster, ui };
}

function count(label: string, poster: RecordingWorklogWriter, approved: boolean): void {
  for (let i = 0; i < poster.posts.length; i++) everyPost.push({ by: label, approved });
}

test('the standup shows the sidecar summary for the chosen period and posts nothing', async () => {
  const summary = { text: '# Standup: today\n- **ABC-1**', entries: [], unattributedMinutes: 0, decisions: {}, eventCount: 3, modelRequests: 0 };
  const { engine, sidecar, poster, ui } = build({ 'standup/summary': summary });
  const r = await engine.standup();
  assert.equal(r?.modelRequests, 0);
  assert.equal(ui.shown[0], summary.text);
  const params = sidecar.calls[0].params as { sinceMs: number; untilMs: number; label: string; storagePath: string };
  assert.equal(params.sinceMs, new Date(2026, 9, 1).getTime());
  assert.equal(params.untilMs, NOW.getTime());
  assert.deepEqual(sidecar.methods(), ['standup/summary']);
  assert.equal(poster.posts.length, 0);
  count('standup', poster, false);
});

test('a dismissed period picker asks the sidecar nothing', async () => {
  const { engine, sidecar } = build({}, { period: null });
  assert.equal(await engine.standup(), undefined);
  assert.deepEqual(await engine.logWork(), { kind: 'cancelled' });
  assert.equal(sidecar.calls.length, 0);
});

test('logging work drafts and raises the popup, and never posts, whatever the sidecar answers', async () => {
  for (const status of ['awaiting_approval', 'nothing_to_log', 'refused']) {
    const { engine, poster } = build({
      'standup/authorized': { authorized: [], waiting: 0 },
      'standup/propose': { status, message: 'm', drafts: status === 'awaiting_approval' ? [draft] : [] },
    });
    await engine.logWork();
    assert.equal(poster.posts.length, 0, status);
    count(`logWork:${status}`, poster, false);
  }
});

test('awaiting approval points at the popup; nothing to log says why', async () => {
  const a = build({ 'standup/authorized': { authorized: [], waiting: 0 }, 'standup/propose': { status: 'awaiting_approval', drafts: [draft, { ...draft, key: 'DEF-2' }] } });
  assert.deepEqual(await a.engine.logWork(), { kind: 'awaiting_approval', drafts: 2 });
  assert.ok(a.ui.messages.some((m) => m.level === 'approval'));
  const b = build({ 'standup/authorized': { authorized: [], waiting: 0 }, 'standup/propose': { status: 'nothing_to_log', drafts: [], alreadyPosted: ['ABC-1'] } });
  const r = await b.engine.logWork();
  assert.equal(r.kind, 'nothing_to_log');
  assert.match(b.ui.messages.at(-1)?.text ?? '', /already logged \(ABC-1\)/);
});

test('a worklog popup carries the worklog_post kind; one labelled review_post is refused', async () => {
  const ok = build({ 'standup/authorized': { authorized: [], waiting: 0 }, 'standup/propose': { status: 'awaiting_approval', drafts: [{ ...draft, decision: { kind: 'worklog_post' } }] } });
  assert.deepEqual(await ok.engine.logWork(), { kind: 'awaiting_approval', drafts: 1 });
  const bad = build({ 'standup/authorized': { authorized: [], waiting: 0 }, 'standup/propose': { status: 'awaiting_approval', drafts: [{ ...draft, decision: { kind: 'review_post' } }] } });
  const r = await bad.engine.logWork();
  assert.equal(r.kind, 'error');
  assert.equal(bad.poster.posts.length, 0);
});

test('nothing authorised means nothing posted', async () => {
  const { engine, poster, sidecar } = build({ 'standup/authorized': { authorized: [], waiting: 2 } });
  assert.deepEqual(await engine.postApproved(), []);
  assert.equal(poster.posts.length, 0);
  assert.deepEqual(sidecar.methods(), ['standup/authorized']);
  count('nothing authorised', poster, false);
});

test('an authorised entry is posted once with its stored values, then recorded as posted', async () => {
  const { engine, poster, sidecar } = build({ 'standup/authorized': { authorized: [item], waiting: 0 }, 'standup/posted': { status: 'recorded' } });
  const out = await engine.postApproved();
  assert.deepEqual(out, [{ decisionId: item.decisionId, key: 'ABC-1', posted: true }]);
  assert.equal(poster.posts.length, 1);
  assert.equal(poster.posts[0].timeSpent, '1h 20m');
  assert.equal(poster.posts[0].startedIso, item.startedIso);
  assert.deepEqual(sidecar.methods(), ['standup/authorized', 'standup/posted']);
  count('authorised', poster, true);
});

test('each entry is posted on its own approval: two authorised, one unanswered, exactly two posts', async () => {
  const second = { ...item, decisionId: 'DEF-2:worklog:h2', key: 'DEF-2', runId: 'worklog-h2' };
  const { engine, poster } = build({ 'standup/authorized': { authorized: [item, second], waiting: 1 }, 'standup/posted': {} });
  await engine.postApproved();
  assert.deepEqual(poster.posts.map((p) => p.key), ['ABC-1', 'DEF-2']);
  count('two authorised', poster, true);
});

test('a failed post is not recorded as posted, so it can be retried', async () => {
  const { engine, sidecar } = build({ 'standup/authorized': { authorized: [item], waiting: 0 }, 'standup/posted': {} }, { writer: new RecordingWorklogWriter(true) });
  const out = await engine.postApproved();
  assert.equal(out[0].posted, false);
  assert.ok(!sidecar.methods().includes('standup/posted'));
});

test('a degraded sidecar posts nothing and a sidecar error is reported, not thrown', async () => {
  const a = build({ 'standup/authorized': { authorized: [item], waiting: 0 } }, { degraded: 'down' });
  assert.deepEqual(await a.engine.postApproved(), []);
  assert.equal(a.sidecar.calls.length, 0);
  const b = build({ 'standup/authorized': new Error('boom') });
  assert.deepEqual(await b.engine.postApproved(), []);
  assert.equal(b.poster.posts.length, 0);
  assert.equal(b.ui.messages.at(-1)?.level, 'error');
});

test('the Jira poster adds the worklog through the Jira client, with the approved values and the marker', async () => {
  const wire = new FakeJiraWire();
  await new JiraWorklogWriter(wire.client()).write(item as unknown as ApprovedWorklog);
  assert.equal(wire.writes.length, 1);
  const call = wire.writes[0]!;
  assert.equal(call.method, 'POST');
  assert.match(call.url, /\/rest\/api\/2\/issue\/ABC-1\/worklog$/);
  assert.equal(call.body.timeSpent, '1h 20m');
  assert.equal(call.body.started, new Date(item.startedIso).toISOString().replace('Z', '+0000'));
  assert.ok(String(call.body.comment).startsWith('Edited a.rs.'));
  assert.ok(hasProvenanceMarker(String(call.body.comment)), 'D3: the worklog comment carries the marker');
  assert.ok(String(call.body.comment).includes('worklog-h1'));
  everyPost.push({ by: 'jira poster', approved: true });
});

test('a worklog with an unusable run id is refused rather than sent unmarked', async () => {
  const wire = new FakeJiraWire();
  await assert.rejects(new JiraWorklogWriter(wire.client()).write({ ...item, runId: 'bad id!' } as unknown as ApprovedWorklog), /run id/);
  assert.equal(wire.requests.length, 0);
});

test('windows are local days: today from midnight, yesterday whole, and stable through the day', () => {
  const today = windowFor('today', NOW);
  assert.equal(today.sinceMs, new Date(2026, 9, 1).getTime());
  assert.equal(today.untilMs, NOW.getTime());
  const later = windowFor('today', new Date(2026, 9, 1, 18, 0));
  assert.equal(later.sinceMs, today.sinceMs, 'the start does not move, so a later log proposes only new minutes');
  const y = windowFor('yesterday', NOW);
  assert.equal(y.sinceMs, new Date(2026, 8, 30).getTime());
  assert.equal(y.untilMs, new Date(2026, 9, 1).getTime());
  assert.equal(y.label, 'yesterday (2026-09-30)');
  assert.equal(windowFor('since-yesterday', NOW).sinceMs, y.sinceMs);
});

/** The only call sites of a worklog write: `.worklog(` on the Jira client only in jiraWorklog.ts, `writer.write(` only in standup/engine.ts. */
test('static guard: a worklog can only be posted through StandupEngine.postApproved', () => {
  const src = join(__dirname, '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (name !== 'node_modules') walk(p);
      } else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.d.ts')) files.push(p);
    }
  };
  walk(src);
  const rel = (f: string) => relative(src, f).split(sep).join('/');
  const writers = files.filter((f) => /\.worklog\(/.test(readFileSync(f, 'utf8')) && !rel(f).startsWith('jira/')).map(rel);
  assert.deepEqual(writers.sort(), ['standup/jiraWorklog.ts']);
  const writers2 = files.filter((f) => /writer\.write\(/.test(readFileSync(f, 'utf8'))).map(rel);
  assert.deepEqual(writers2.filter((f) => f.startsWith('standup/')), ['standup/engine.ts']);
  const engine = readFileSync(join(src, 'standup/engine.ts'), 'utf8');
  assert.equal((engine.match(/writer\.write\(/g) ?? []).length, 1);
  assert.ok(engine.indexOf('writer.write(') > engine.indexOf("'standup/authorized'"), 'the post follows the authorisation request');
  const writer = readFileSync(join(src, 'standup/jiraWorklog.ts'), 'utf8');
  assert.match(writer, /JiraPort/);
  assert.ok(!/fetch|http/i.test(writer.replace(/\/\/.*$/gm, '')), 'the writer holds only the Jira client, never a raw HTTP call');
});

test('summary: 0 worklog posts without approval across the suite', () => {
  const unapproved = everyPost.filter((p) => !p.approved);
  assert.equal(unapproved.length, 0);
  console.log(`worklog posts without approval: 0 of ${everyPost.length} post(s) across the suite (every post followed standup/authorized, provenance marker applied)`);
});
