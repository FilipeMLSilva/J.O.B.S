//

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Gh, mergeArgs, resolveMergeMethod, type MergeMethod, type MergeMethodSetting, type RepoMergeMethods } from '../github/gh.js';
import { mergeClickFromUi, type MergeClick } from '../github/mergeConsent.js';
import { FakeJira, restIssue } from '../jira/fakeJira.js';
import { MemoryLifecycleMemory, TicketLifecycle, type MergeCommentAsk } from '../jira/lifecycle.js';
import { GuardedRunner, refusalFor } from '../live/allowList.js';
import type { CommandRunner } from '../live/ports.js';
import { classifyPr } from '../queue/states.js';
import { MemoryTransitionMemory } from '../viewers/transitions.js';
import type { PrRow } from '../viewers/types.js';
import { MergeControl, mergePanelApplies, type MergePorts } from './mergeControl.js';
import { renderMerge } from './focus.js';

const NOW = Date.parse('2026-10-20T12:00:00Z');
const REPO = 'ghe.example.test/acme/widget-api';
const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);

function row(over: Partial<PrRow> = {}): PrRow {
  const base: PrRow = {
    key: `${REPO}#7`,
    repo: REPO,
    number: 7,
    title: '[ABC-1] Add retries',
    author: 'alice-dev',
    url: `https://ghe.example.test/acme/widget-api/pull/7`,
    ageDays: 2,
    headSha: SHA,
    headRef: 'feature/ABC-1-retries',
    draft: false,
    ci: 'passing',
    failingChecks: [],
    review: 'approved',
    pendingReviewers: [],
    merge: 'clean',
    mergeStatus: 'clean',
    mergeable: true,
    mine: true,
    reviewRequested: false,
    needsAttention: false,
    attention: [],
    changed: [],
    createdAt: new Date(NOW - 2 * 86_400_000).toISOString(),
    unresolvedThreads: 0,
    ...over,
  };
  base.state = classifyPr(base, { now: NOW, me: 'alice-dev' });
  return base;
}

function lifeRig(opts: { ask?: MergeCommentAsk; auto?: boolean } = {}) {
  const jira = new FakeJira({ issues: { 'ABC-1': restIssue('ABC-1', { status: { name: 'In Review' }, summary: 'Retry failed calls' }) }, transitions: { default: [{ id: '21', name: 'In Review' }, { id: '31', name: 'Done' }] } });
  const memory = new MemoryLifecycleMemory();
  const life = new TicketLifecycle({
    jira,
    config: () => ({ transitions: {}, autoTransitions: opts.auto ?? false }),
    memory,
    transitionMemory: new MemoryTransitionMemory(),
    chooseTransition: async () => undefined,
    ...(opts.ask ? { commentAsk: opts.ask } : {}),
    notify: () => undefined,
    trace: () => undefined,
    now: () => NOW,
  });
  return { jira, memory, life };
}

interface Rig {
  ctl: MergeControl;
  fresh: PrRow | undefined | Error;
  freshCalls: number;
  merges: { click: MergeClick; method: MergeMethod }[];
  mergeResult: { ok: true } | { ok: false; reason: string };
  journal: string[];
  setting: MergeMethodSetting;
  allowed: RepoMergeMethods | undefined;
  jira: FakeJira;
  memory: MemoryLifecycleMemory;
  order: string[];
}

function rig(opts: { fresh?: PrRow | undefined; ask?: MergeCommentAsk; auto?: boolean; stillOpen?: MergePorts['stillOpen'] } = {}): Rig {
  const l = lifeRig({ ...(opts.ask ? { ask: opts.ask } : {}), ...(opts.auto !== undefined ? { auto: opts.auto } : {}) });
  const r: Rig = {
    ctl: undefined as unknown as MergeControl,
    fresh: 'fresh' in opts ? opts.fresh : row(),
    freshCalls: 0,
    merges: [],
    mergeResult: { ok: true },
    journal: [],
    setting: 'default',
    allowed: undefined,
    jira: l.jira,
    memory: l.memory,
    order: [],
  };
  const ports: MergePorts = {
    fresh: async () => {
      r.freshCalls++;
      r.order.push('fresh');
      if (r.fresh instanceof Error) throw r.fresh;
      return r.fresh;
    },
    methodSetting: () => r.setting,
    methods: async () => r.allowed,
    merge: async (click, method) => {
      r.order.push('merge');
      r.merges.push({ click, method });
      return r.mergeResult;
    },
    mergeSha: async () => 'c'.repeat(40),
    ticketFacts: async () => ({ summary: 'Retry failed calls', acceptance: ['Calls retry three times'] }),
    ...(opts.stillOpen ? { stillOpen: opts.stillOpen } : {}),
    life: l.life,
    journal: (line) => r.journal.push(line),
    now: () => NOW,
  };
  r.ctl = new MergeControl(ports);
  return r;
}

const click = (r: PrRow = row()): MergeClick => mergeClickFromUi({ repo: r.repo, number: r.number, headSha: r.headSha }, NOW);

// ---- the panel ------------------------------------------------------------------------------------------------------------------------

test('C2 the panel shows each status and enables Merge only while every one holds', () => {
  const r = rig();
  const v = r.ctl.view(row())!;
  assert.deepEqual(v.checks.map((c) => c.id), ['comments', 'ci', 'approval', 'branch', 'conflicts']);
  assert.equal(v.canMerge, true);
  assert.ok(v.checks.every((c) => c.ok));
  const broken: [string, Partial<PrRow>, string][] = [
    ['unresolved comments', { unresolvedThreads: 2 }, 'comments'],
    ['CI failing', { ci: 'failing' }, 'ci'],
    ['CI running', { ci: 'pending' }, 'ci'],
    ['branch behind', { mergeStatus: 'behind', merge: 'behind' }, 'branch'],
    ['conflicts', { mergeStatus: 'dirty', merge: 'conflicts', mergeable: false }, 'conflicts'],
    ['mergeable unknown', { mergeable: null }, 'conflicts'],
    ['blocked by branch rules', { mergeStatus: 'blocked', merge: 'blocked' }, 'branch'],
  ];
  for (const [name, over, failing] of broken) {
    const view = r.ctl.view(row(over))!;
    assert.equal(view.canMerge, false, `${name}: Merge is disabled`);
    assert.equal(view.checks.find((c) => c.id === failing)!.ok, false, `${name}: ${failing} fails`);
  }
  assert.equal(r.ctl.view(row({ review: 'pending', mine: false }) )!, undefined, 'someone else\'s PR nobody approved gets no merge panel');
  assert.equal(r.ctl.view(row({ review: 'pending' }))!.canMerge, false, 'my own shows it, Merge disabled until approved');
});

// ---- the click --------------------------------------------------------------------------------------------------------------------------

test('C2 the click reads the PR again BEFORE it merges, then merges once with the repo method, and says it merged', async () => {
  const r = rig();
  r.allowed = { merge: false, squash: true, rebase: true };
  const out = await r.ctl.merge(click(), row());
  assert.equal(out.status, 'merged');
  assert.deepEqual(r.order, ['fresh', 'merge']);
  assert.equal(r.freshCalls, 1);
  assert.equal(r.merges.length, 1);
  assert.equal(r.merges[0]!.method, 'squash', 'the first method the repo allows (merge, squash, rebase)');
  assert.match(r.journal.join('\n'), /ABC-1/);
  const v = r.ctl.view(undefined, `${REPO}#7`)!;
  assert.match(v.merged ?? '', /^Merged \(squash\)/);
  assert.equal(v.moveToDone?.key, 'ABC-1');
  assert.equal(v.canMerge, false, 'it cannot be merged twice');
  assert.equal((await r.ctl.merge(click(), row())).status, 'refused');
  assert.equal(r.merges.length, 1);
});

test('C2 a stale panel never merges: new commits, a branch that fell behind, conflicts, a closed PR and an unreadable PR all stop it before gh', async () => {
  const cases: [string, PrRow | undefined | Error, RegExp][] = [
    ['new commits since the panel opened', row({ headSha: SHA2 }), /New commits were pushed/],
    ['the branch fell behind', row({ mergeStatus: 'behind', merge: 'behind' }), /can no longer be merged: Branch is behind main/],
    ['a conflict appeared', row({ mergeStatus: 'dirty', merge: 'conflicts', mergeable: false }), /Has conflicts/],
    ['CI turned red', row({ ci: 'failing' }), /CI failed/],
    ['a review thread was opened', row({ unresolvedThreads: 1 }), /still unresolved/],
    ['it was merged or closed meanwhile', undefined, /no longer open/],
    ['the read failed', new Error('HTTP 502'), /could not be read again, so nothing was merged: HTTP 502/],
    ['GitHub did not say', row({ mergeable: undefined as unknown as null }), /did not say whether/],
  ];
  for (const [name, fresh, why] of cases) {
    const r = rig({ fresh: fresh instanceof Error ? undefined : fresh });
    if (fresh instanceof Error) r.fresh = fresh;
    const out = await r.ctl.merge(click(), row());
    assert.equal(out.status, 'refused', name);
    assert.match(out.message, why, name);
    assert.equal(r.merges.length, 0, `${name}: gh was never asked to merge`);
    const v = r.ctl.view(row(), `${REPO}#7`)!;
    assert.equal(v.canMerge, false, `${name}: Merge stays disabled on what the fresh read said`);
    assert.match(v.error ?? '', why, name);
  }
});

test('C2 the fresh read decides, not the panel: a panel that still says mergeable is refused when the fresh data fails', async () => {
  const r = rig({ fresh: row({ review: 'changes_requested' }) });
  assert.equal(r.ctl.view(row())!.canMerge, true, 'the stale panel still looks fine');
  assert.equal((await r.ctl.merge(click(), row())).status, 'refused');
  assert.equal(r.merges.length, 0);
});

test('C2 states: busy while merging, a clear error with the reason from gh when it fails, the button comes back', async () => {
  const r = rig();
  let release!: () => void;
  const gate = new Promise<void>((res) => (release = res));
  const real = r.mergeResult;
  const ports = (r.ctl as unknown as { p: MergePorts }).p;
  ports.merge = async (c, m) => {
    r.merges.push({ click: c, method: m });
    await gate;
    return real;
  };
  const pending = r.ctl.merge(click(), row());
  await new Promise((res) => setImmediate(res));
  const busy = r.ctl.view(row(), `${REPO}#7`)!;
  assert.equal(busy.phase, 'merging');
  assert.equal(busy.busy, undefined, 'the busy Merge button says it; no second line');
  assert.match(renderMerge(busy), /class="act primary pressed"[^>]*disabled aria-busy="true" data-busy="1"[^>]*>Merging…</);
  assert.equal(busy.canMerge, false);
  release();
  assert.equal((await pending).status, 'merged');

  const f = rig();
  f.mergeResult = { ok: false, reason: 'Pull request is not mergeable: the base branch policy prohibits the merge.' };
  const out = await f.ctl.merge(click(), row());
  assert.equal(out.status, 'failed');
  const v = f.ctl.view(row(), `${REPO}#7`)!;
  assert.match(v.error ?? '', /GitHub did not merge it: Pull request is not mergeable: the base branch policy prohibits the merge\./);
  assert.equal(v.phase, 'idle');
  assert.equal(v.merged, undefined, 'a failed merge is not shown as merged');
  assert.equal(f.journal.length, 0, 'nothing is journalled as merged');
});

test('C2 the merge method: the setting, else what the repository allows; a method the repo refuses is a clear error before any merge', async () => {
  assert.deepEqual(resolveMergeMethod('default', undefined), { method: 'merge' });
  assert.deepEqual(resolveMergeMethod('default', { merge: false, squash: false, rebase: true }), { method: 'rebase' });
  assert.deepEqual(resolveMergeMethod('squash', { merge: true, squash: true, rebase: true }), { method: 'squash' });
  assert.deepEqual(resolveMergeMethod('squash', undefined), { method: 'squash' });
  assert.match((resolveMergeMethod('squash', { merge: true, squash: false, rebase: false }) as { error: string }).error, /does not allow the "squash" merge method.*allows: merge/);
  assert.match((resolveMergeMethod('default', { merge: false, squash: false, rebase: false }) as { error: string }).error, /no merge method/);
  const r = rig();
  r.setting = 'rebase';
  r.allowed = { merge: true, squash: true, rebase: false };
  const out = await r.ctl.merge(click(), row());
  assert.equal(out.status, 'refused');
  assert.equal(r.merges.length, 0);
  const s = rig();
  s.setting = 'squash';
  await s.ctl.merge(click(), row());
  assert.equal(s.merges[0]!.method, 'squash');
});

// ---- what may merge ----------------------------------------------------------------------------------------------------------------------

test('C2 a look-alike click is not a click: the control and the guarded runner both refuse it', async () => {
  const r = rig();
  const forged = { kind: 'merge-click', repo: REPO, number: 7, headSha: SHA, at: NOW } as MergeClick;
  assert.equal((await r.ctl.merge(forged)).status, 'refused');
  assert.equal(r.freshCalls, 0, 'not even a fresh read');
  assert.equal(r.merges.length, 0);
  const calls: string[][] = [];
  const inner: CommandRunner = { run: async (_c, a) => (calls.push(a), { code: 0, stdout: '', stderr: '' }) };
  const args = mergeArgs(REPO, 7, 'merge', SHA);
  await assert.rejects(new GuardedRunner(inner, forged).run('gh', args), /needs the person's click/);
  assert.equal(calls.length, 0);
});

test('C2 the allow-list: gh pr merge passes in ONE shape and only for a runner holding the click for that very PR and commit', async () => {
  const real = click();
  const args = mergeArgs(REPO, 7, 'squash', SHA);
  assert.deepEqual(args, ['pr', 'merge', '7', '--repo', REPO, '--squash', '--match-head-commit', SHA]);
  assert.equal(refusalFor('gh', args, real), undefined);
  assert.match(refusalFor('gh', args) ?? '', /needs the person's click/, 'no click: refused');
  for (const m of ['merge', 'squash', 'rebase'] as const) assert.equal(refusalFor('gh', mergeArgs(REPO, 7, m, SHA), real), undefined);
  const bad: [string, string[]][] = [
    ['another PR number', mergeArgs(REPO, 8, 'merge', SHA)],
    ['another repo', mergeArgs('ghe.example.test/acme/other', 7, 'merge', SHA)],
    ['another commit', mergeArgs(REPO, 7, 'merge', SHA2)],
    ['--admin', [...args, '--admin']],
    ['--auto', [...args, '--auto']],
    ['--delete-branch', [...args, '--delete-branch']],
    ['a body', [...args, '--body', 'x']],
    ['no method', ['pr', 'merge', '7', '--repo', REPO, '--match-head-commit', SHA]],
    ['no head commit', ['pr', 'merge', '7', '--repo', REPO, '--merge']],
    ['two methods', ['pr', 'merge', '7', '--repo', REPO, '--merge', '--squash', '--match-head-commit', SHA]],
    ['a short sha', ['pr', 'merge', '7', '--repo', REPO, '--merge', '--match-head-commit', 'abc123']],
    ['an option as the number', ['pr', 'merge', '--admin', '--repo', REPO, '--merge', '--match-head-commit', SHA]],
  ];
  for (const [name, a] of bad) assert.ok(refusalFor('gh', a, real), `${name} is refused`);
  // gh api can never merge, click or not.
  assert.ok(refusalFor('gh', ['api', '-X', 'PUT', 'repos/acme/widget-api/pulls/7/merge'], real));
  // A plain runner (every other caller) cannot merge.
  const ran: string[][] = [];
  const inner: CommandRunner = { run: async (_c, a) => (ran.push(a), { code: 0, stdout: '', stderr: '' }) };
  await assert.rejects(new GuardedRunner(inner).run('gh', args), /refused/);
  assert.equal(ran.length, 0);
  await new GuardedRunner(inner, real).run('gh', args);
  assert.equal(ran.length, 1);
  // The click is for one PR: a runner holding it cannot merge another.
  await assert.rejects(new GuardedRunner(inner, real).run('gh', mergeArgs(REPO, 8, 'merge', SHA)), /allowed only as/);
});

test('C2 the Gh wrapper merges through the runner that holds the click, in the allowed argv, and reports gh\'s own words on failure', async () => {
  const ran: string[][] = [];
  let code = 0;
  const inner: CommandRunner = { run: async (c, a) => (ran.push([c, ...a]), { code, stdout: '', stderr: code ? 'GraphQL: Pull request is not mergeable (mergePullRequest)' : '' }) };
  const gh = new Gh({ runner: new GuardedRunner(inner), mergeRunner: (c) => new GuardedRunner(inner, c) });
  const c = click();
  assert.deepEqual(await gh.mergePr(c, 'squash'), { ok: true });
  assert.deepEqual(ran, [['gh', 'pr', 'merge', '7', '--repo', REPO, '--squash', '--match-head-commit', SHA]]);
  code = 1;
  const failed = await gh.mergePr(c, 'merge');
  assert.equal(failed.ok, false);
  assert.match((failed as { reason: string }).reason, /Pull request is not mergeable/);
  // Without a merge runner (a window that never wired it) nothing merges through the wrapper.
  const plain = new Gh({ runner: new GuardedRunner(inner) });
  ran.length = 0;
  assert.deepEqual(await plain.mergePr(c, 'merge'), { ok: false, reason: 'Merging is not available in this window.' });
  assert.equal(ran.length, 0);
  // The wrapper's own (guarded) runner refuses a merge too: the click is what unlocks it.
  const viaPlain = new Gh({ runner: new GuardedRunner(inner), mergeRunner: () => new GuardedRunner(inner) });
  const refused = await viaPlain.mergePr(c, 'merge');
  assert.equal(refused.ok, false);
  assert.match((refused as { reason: string }).reason, /needs the person's click/);
  assert.equal(ran.length, 0);
});

test('C2 the repo\'s allowed methods are read with gh repo view (read-only) and an unreadable answer is "unknown", never a guess', async () => {
  const ran: string[][] = [];
  let out = JSON.stringify({ mergeCommitAllowed: false, squashMergeAllowed: true, rebaseMergeAllowed: false });
  let code = 0;
  const inner: CommandRunner = { run: async (c, a) => (ran.push([c, ...a]), { code, stdout: out, stderr: '' }) };
  const gh = new Gh({ runner: new GuardedRunner(inner) });
  assert.deepEqual(await gh.mergeMethods(REPO), { merge: false, squash: true, rebase: false });
  assert.deepEqual(ran[0]!.slice(0, 3), ['gh', 'repo', 'view']);
  out = '{"mergeCommitAllowed":"yes"}';
  assert.equal(await gh.mergeMethods(REPO), undefined);
  out = 'not json';
  assert.equal(await gh.mergeMethods(REPO), undefined);
  code = 1;
  assert.equal(await gh.mergeMethods(REPO), undefined);
});

// ---- M3: Move to Done ----------------------------------------------------------------------------------------------------------------------

const PLAIN_ASK: MergeCommentAsk = { ask: async () => ({ ok: true, text: 'Failed calls are now tried again before an error is shown. This makes the product steadier for customers.' }) };
const TECH_ASK: MergeCommentAsk = { ask: async () => ({ ok: true, text: 'Refactored the fetchRetry() function in src/http.ts and bumped the API client.' }) };

async function merged(r: Rig): Promise<string> {
  assert.equal((await r.ctl.merge(click(), row())).status, 'merged');
  return `${REPO}#7`;
}

test('After a merge the card says when the ticket has another pull request open, and when that could not be seen; the move stays the person\'s', async () => {
  const note = async (stillOpen?: MergePorts['stillOpen']): Promise<string | undefined> => {
    const r = rig({ ask: PLAIN_ASK, ...(stillOpen ? { stillOpen } : {}) });
    const id = await merged(r);
    const v = r.ctl.view(undefined, id)!;
    assert.ok(v.moveToDone);
    return v.moveToDone.note;
  };
  const asked: string[] = [];
  assert.match((await note((key, except) => (asked.push(key, except), ['widget-web#31'])))!, /still has a pull request open: widget-web#31\./);
  assert.equal(asked[1], `${REPO}#7`, 'the merged one does not count');
  assert.match((await note(() => ['a#1', 'b#2']))!, /2 pull requests open: a#1, b#2/);
  assert.match((await note(() => undefined))!, /could not see/);
  assert.equal(await note(() => []), undefined);
  assert.equal(await note(), undefined);
});

test('C2 Move to Done shows the DRAFTED plain note first; Cancel posts nothing and leaves the ticket alone', async () => {
  const r = rig({ ask: PLAIN_ASK });
  const id = await merged(r);
  assert.equal(r.jira.writes().length, 0, 'merging writes nothing to Jira');
  assert.equal((await r.ctl.openDraft(id)).status, 'draft');
  const v = r.ctl.view(undefined, id)!;
  assert.equal(v.phase, 'draft');
  assert.equal(v.draft?.text, 'Failed calls are now tried again before an error is shown. This makes the product steadier for customers.');
  assert.equal(v.draft?.source, 'model');
  assert.equal(r.jira.writes().length, 0, 'showing the draft posts nothing');
  r.ctl.cancelDraft(id);
  assert.equal(r.jira.writes().length, 0, 'Cancel posts nothing');
  assert.equal(r.ctl.view(undefined, id)!.phase, 'merged');
  assert.equal(r.ctl.view(undefined, id)!.draft, undefined);
  assert.ok(r.ctl.view(undefined, id)!.moveToDone, 'the button is still there');
  assert.match(r.journal.join('\n'), /cancelled; nothing was posted/);
});

test('C2 Publish posts EXACTLY the text in the box (an edit stands as written, even a technical one) and the ticket moves to Done after, not before', async () => {
  const r = rig({ ask: PLAIN_ASK });
  const id = await merged(r);
  await r.ctl.openDraft(id);
  assert.equal(r.jira.of('transition').length, 0);
  const edited = 'Shipped the fetchRetry() change in src/http.ts (ABC-1).';
  const out = await r.ctl.publish(id, edited);
  assert.equal(out.status, 'done');
  const t = r.jira.of('transition');
  assert.equal(t.length, 1);
  assert.equal(t[0]!.args.key, 'ABC-1');
  assert.deepEqual(t[0]!.args.to, { id: '31' });
  assert.equal(t[0]!.args.comment, edited, 'the person\'s words, not the draft');
  assert.match(String(t[0]!.args.runId), /^[A-Za-z0-9_.-]+$/, 'a run id the Jira provenance marker accepts (found by sandbox scenario c2)');
  assert.equal(r.ctl.view(undefined, id)!.phase, 'done');
  assert.equal(r.ctl.view(undefined, id)!.moveToDone, undefined, 'no second button');
  assert.match(r.journal.join('\n'), /ABC-1 moved to Done with the approved note/);
  assert.equal((await r.ctl.publish(id, edited)).status, 'refused', 'not twice');
  assert.equal(r.jira.of('transition').length, 1);
});

test('C2 an empty note is not posted; a Jira failure keeps the text and the draft so the person can retry', async () => {
  const r = rig({ ask: PLAIN_ASK });
  const id = await merged(r);
  await r.ctl.openDraft(id);
  assert.equal((await r.ctl.publish(id, '   ')).status, 'refused');
  assert.equal(r.jira.writes().length, 0);
  (r.jira as unknown as { setup: { fail?: Record<string, Error> } }).setup.fail = { transition: new Error('HTTP 500') };
  const out = await r.ctl.publish(id, 'Done and dusted.');
  assert.equal(out.status, 'failed');
  const v = r.ctl.view(undefined, id)!;
  assert.equal(v.phase, 'draft');
  assert.equal(v.draft?.text, 'Done and dusted.');
  assert.match(v.error ?? '', /HTTP 500/);
});

test('C2 plain language is enforced on the DRAFT: a technical model draft becomes the fixed plain note', async () => {
  const r = rig({ ask: TECH_ASK });
  const id = await merged(r);
  await r.ctl.openDraft(id);
  const v = r.ctl.view(undefined, id)!;
  assert.equal(v.draft?.source, 'template');
  assert.match(v.draft?.why ?? '', /not plain/);
  assert.doesNotMatch(v.draft!.text, /fetchRetry|src\/|API/);
  const none = rig();
  const id2 = await merged(none);
  await none.ctl.openDraft(id2);
  assert.equal(none.ctl.view(undefined, id2)!.draft?.source, 'template', 'no model: the fixed note');
});

test('C2 no ticket key in the title or the branch: it says so and offers no Move to Done', async () => {
  const noKey = row({ title: 'Add retries', headRef: 'feature/retries' });
  const r = rig({ fresh: noKey });
  assert.equal((await r.ctl.merge(click(noKey), noKey)).status, 'merged');
  const v = r.ctl.view(undefined, `${REPO}#7`)!;
  assert.equal(v.moveToDone, undefined);
  assert.match(v.noTicket ?? '', /No ticket key was found in the title or the branch/);
  assert.equal((await r.ctl.openDraft(`${REPO}#7`)).status, 'refused');
  // The key may be in the branch alone.
  const inBranch = row({ title: 'Add retries', headRef: 'feature/ABC-1-retries' });
  const b = rig({ fresh: inBranch });
  await b.ctl.merge(click(inBranch), inBranch);
  assert.equal(b.ctl.view(undefined, `${REPO}#7`)!.moveToDone?.key, 'ABC-1');
});

test('C2 when the Inbox feed already raised the "mark Done?" question for this PR, publishing answers it (no second question)', async () => {
  const r = rig({ ask: PLAIN_ASK });
  const id = await merged(r);
  r.memory.put({ id: `decide-done:ABC-1:${REPO}#7@${'c'.repeat(40)}`, kind: 'decide-done', key: 'ABC-1', pr: `${REPO}#7`, text: 'q', comment: 'x', at: NOW });
  await r.ctl.openDraft(id);
  await r.ctl.publish(id, 'All good now.');
  assert.equal(r.memory.items().length, 0);
  assert.equal(r.memory.commented(`${REPO}#7@merged`), true);
});

test('My own open pull request always shows its Merge panel (what blocks it); someone else\'s only once approved; a draft never', () => {
  assert.equal(mergePanelApplies(row({ mine: true, review: 'none', draft: false, merge: 'behind' } as Partial<PrRow>)), true);
  assert.equal(mergePanelApplies(row({ mine: true, review: 'none', draft: true } as Partial<PrRow>)), false);
  assert.equal(mergePanelApplies(row({ mine: false, review: 'none', draft: false } as Partial<PrRow>)), false);
  assert.equal(mergePanelApplies(row({ mine: false, review: 'approved', draft: false } as Partial<PrRow>)), true);
});
