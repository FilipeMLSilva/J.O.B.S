// The scan of a checkout, the level that counts, the probes, the nudge and the proof.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerOffer, costLine, recordHand, shouldOffer, SNOOZE_MS, storyPrompt } from './nudge.js';
import { probeTools } from './probe.js';
import { pickAttachments, proofOffer, proofSections, scanOutward, verifiedComment, type ProofBundle } from './proof.js';
import { strategyLines, keepDryRun, levelOf, profileReport, scanRepo, type ScanPorts } from './scan.js';
import { ProfileStore } from './store.js';

const memStore = (): { store: ProfileStore; files: Map<string, string> } => {
  const files = new Map<string, string>();
  return { files, store: new ProfileStore('/s', { read: async (p) => files.get(p), write: async (p, t) => void files.set(p, t), join: (...x) => x.join('/') }) };
};

const CHECKOUT: Record<string, string> = {
  'package.json': JSON.stringify({ dependencies: { next: '14' }, devDependencies: { jest: '29', cypress: '13' } }),
  'cypress.config.ts': 'cy.intercept()',
  '.github/workflows/e2e.yml': 'jobs:\n  e2e:\n    steps:\n      - run: yarn build\n      - run: yarn test:e2e\n',
  'yarn.lock': '',
};

const ports = (store: ProfileStore, present: readonly string[]): ScanPorts => ({
  run: async (file, args) => {
    if (file === 'git') return { ok: true, out: Object.keys(CHECKOUT).join('\n') };
    const tool = file === 'npx' ? args[1]! : file;
    return { ok: present.includes(tool), out: present.includes(tool) ? '1.0.0' : '' };
  },
  read: async (p) => CHECKOUT[p.replace(/^\/c\//, '')],
  suites: () => undefined,
  store,
  now: () => 1000,
});

test('the scan of a checkout: its files from git, the CI recipe, the tools probed; it is kept, and held at level 1 until its recipe passes a dry run here', async () => {
  const { store, files } = memStore();
  const s = await scanRepo({ name: 'acme/web', path: '/c' }, ports(store, ['node', 'jest', 'cypress']));
  assert.equal(s.profile.stack, 'web');
  assert.equal(s.profile.level, 2);
  assert.deepEqual(s.recipe?.steps.map((x) => x.command), ['yarn build', 'yarn test:e2e']);
  assert.ok(files.has('/s/testing/acme__web.json'));
  // An agentic E2E level is earned by a dry run on this machine, never by the files alone
  assert.equal(levelOf(s), 1, 'not tried yet');
  assert.equal(levelOf({ ...s, tried: { at: 1, ok: true, detail: '' } }), 2, 'its recipe passed here');
  const failed = await keepDryRun(store, s, { ok: false, detail: '`yarn test:e2e` failed (exit 1)' }, 2000);
  assert.equal(levelOf(failed), 1, 'a recipe that failed here cannot be relied on');
  assert.match(profileReport(failed), /## acme\/web: L1 Unit[\s\S]*Dry run on [^\n]*: failed[\s\S]*the recipe failed its dry run here/);
  assert.match(profileReport(s), /\*\*Environment:\*\* the app on http:\/\/localhost:3000, Cypress against it\. Not concrete yet\.[\s\S]*no script serves the app on localhost/);
  const again = await scanRepo({ name: 'acme/web', path: '/c' }, ports(store, ['node', 'jest', 'cypress']));
  assert.equal(again.tried?.ok, false, 'a dry run stands for the same recipe');
});

// The scan keeps the stack catalogue's view, so the Testing agent knows which strategies work here and which a missing tool blocks
test('the scan keeps the stacks and the catalogue tools; the strategies follow from them, a saved E2E suite first', async () => {
  const { store } = memStore();
  const s = await scanRepo({ name: 'acme/web', path: '/c' }, ports(store, ['node', 'jest', 'cypress']));
  assert.ok(s.catalogue?.stacks.includes('web'));
  assert.equal(s.catalogue?.tools.node?.state, 'present');
  const lines = strategyLines(s, 'web');
  assert.ok(lines.ready.length > 0 && lines.ready.every((l) => l.startsWith('[web] ')));
  assert.ok(lines.ready.some((l) => /The production build|Typecheck/.test(l)));
  assert.deepEqual(strategyLines({ profile: s.profile }), { ready: [], blocked: [] }, 'scanned before the catalogue: nothing (it is scanned again)');
});

test('the repo\'s own .jobs/testing.json wins for the recipe and how it is checked by hand', async () => {
  const { store, files } = memStore();
  const shared = JSON.stringify({ version: 1, stack: 'web', goal: 'web-app', layers: [], manual: 'log in as qa@acme', recipe: { source: 'person', where: 'team', steps: [{ kind: 'run', command: 'yarn e2e:ci' }], artifacts: [] } });
  files.set('/c/.jobs/testing.json', shared);
  const s = await scanRepo({ name: 'acme/web', path: '/c' }, ports(store, []));
  assert.equal(s.recipe?.steps[0]?.command, 'yarn e2e:ci');
  assert.equal(s.manual, 'log in as qa@acme');
  assert.equal(levelOf(s), 0, 'nothing runs on this machine');
});

test('probeTools: present, missing, and unusable when the output lacks what it needs', async () => {
  const p = await probeTools(['node', 'simulator', 'aws', 'nope'], async (file) => (file === 'node' ? { ok: true, out: 'v20' } : file === 'xcrun' ? { ok: true, out: '== Devices ==\n' } : { ok: false, out: '' }));
  assert.deepEqual(p, { node: { state: 'present' }, simulator: { state: 'unusable', why: 'no iOS simulator runtime is installed' }, aws: { state: 'missing' } });
});

test('the nudge: counted once per ticket a day; offered once after five; Not now snoozes 30 days, Never and a draft end it', () => {
  let s = recordHand(undefined, 'A-1', 0, 12);
  s = recordHand(s, 'A-1', 1000, 5);
  assert.equal(s.hand.length, 1);
  for (let i = 2; i <= 5; i++) s = recordHand(s, `A-${i}`, i * 1000, 10);
  assert.equal(shouldOffer(s, 6000), true);
  assert.match(costLine('web', s, 6000)!, /web: 5 validations by hand in the last 7 days, about 52 min/);
  const later = answerOffer(s, 'not-now', 6000);
  assert.equal(shouldOffer(later, 7000), false);
  let back = later;
  for (let i = 6; i <= 10; i++) back = recordHand(back, `A-${i}`, 6000 + SNOOZE_MS + i * 86_400_000, 10);
  assert.equal(shouldOffer(back, 6000 + SNOOZE_MS + 11 * 86_400_000), true, 'after the snooze, five more');
  assert.equal(shouldOffer(answerOffer(s, 'never', 6000), 1e15), false);
  assert.equal(shouldOffer(answerOffer(s, 'draft', 6000), 1e15), false);
  assert.match(storyPrompt('web', { count: 5, minutes: 52, gaps: ['no end-to-end suite'] }), /5 validations were done by hand \(about 52 minutes\)[\s\S]*What is missing: no end-to-end suite[\s\S]*jobsAdhocCreateTicket once I approve/);
});

const BUNDLE: ProofBundle = {
  key: 'ABC-1',
  runId: 'r1',
  at: 0,
  suites: [{ command: 'yarn test:e2e', kind: 'e2e', status: 'passed', detail: '12 passing' }],
  prepared: ['started `yarn mock:server` for the suites'],
  artifacts: [
    { rel: 'cypress/videos/login.mp4', file: '/k/login.mp4', sha256: 'b'.repeat(64), bytes: 3 << 20, kind: 'video' },
    { rel: 'cypress/screenshots/login.png', file: '/k/login.png', sha256: 'a'.repeat(64), bytes: 40_000, kind: 'image' },
    { rel: 'trace.zip', file: '/k/trace.zip', sha256: 'c'.repeat(64), bytes: 10, kind: 'other' },
  ],
  criteria: [{ acc: 'ACC-1', met: true, reason: 'the login spec passed', by: 'you (the user)' }],
  pr: 'https://github.com/acme/web/pull/7',
};

test('the proof: the PR\'s Test results and Proof sections, the files for Jira (images first, never "other"), the one comment', () => {
  const pr = proofSections(BUNDLE, 'ABC-1').join('\n');
  assert.match(pr, /## Test results[\s\S]*\| `yarn test:e2e` \| e2e \| passed: 12 passing \|[\s\S]*Environment: started `yarn mock:server` for the suites\./);
  assert.match(pr, /## Proof[\s\S]*attached to ABC-1 in Jira when the PR is merged[\s\S]*- Screenshot: `cypress\/screenshots\/login.png` \(39 KB, sha256 `aaaaaaaaaaaa`\)/);
  assert.doesNotMatch(pr, /\p{Extended_Pictographic}/u, 'words, no icons');
  assert.deepEqual(proofSections({ suites: [], prepared: [], artifacts: [] }, 'ABC-1'), []);
  assert.deepEqual(pickAttachments(BUNDLE.artifacts).map((a) => a.rel), ['cypress/screenshots/login.png', 'cypress/videos/login.mp4']);
  assert.deepEqual(pickAttachments(BUNDLE.artifacts, 10, 1 << 20).map((a) => a.rel), ['cypress/screenshots/login.png'], 'within the size budget');
  // Done and where; each criterion; how it was shown when
  // beyond the suites; the screenshot itself; no list of suites that passed
  const old = verifiedComment(BUNDLE, ['login.png']);
  assert.match(old, /^\*\*ABC-1: done and verified\*\*\. \[Pull request #7\]\(https:\/\/github\.com\/acme\/web\/pull\/7\)\.\n\n\*\*Acceptance criteria\*\*\n- \*\*ACC-1\*\* _Met; shown by you \(the user\): the login spec passed\._/);
  assert.match(old, /\*\*Screenshots\*\*\n\n!\[login\.png\]\(login\.png\)$/);
  assert.doesNotMatch(old, /[\u2600-\u27ff\u{1F300}-\u{1FAFF}]/u, 'no icons');
  assert.doesNotMatch(old, /yarn test:e2e/, 'suites that passed are the pull request\'s, not the proof\'s');
  const rich = verifiedComment({ ...BUNDLE, criteria: [
    { acc: 'ACC-1', met: true, reason: 'r', text: 'ACC-1: A failed save shows an error', attested: [{ how: 'hand', what: 'by the developer, on the J.O.B.S Validation question' }] },
    { acc: 'ACC-2', met: true, reason: 'r', text: 'ACC-2: The upload error shows', attested: [{ how: 'probe', what: 'the served app answered 403 and showed the alert' }] },
    { acc: 'ACC-3', met: true, reason: 'r', text: 'ACC-3: Covered by the spec' },
    { acc: 'ACC-4', met: false, reason: 'nothing here could show it', text: 'ACC-4: Screen readers announce it' },
  ] }, ['run.mp4']);
  assert.match(rich, /^\*\*ABC-1: done, not fully verified\*\*/);
  assert.match(rich, /- \*\*ACC-1\*\* A failed save shows an error\. _Met; checked by hand by the developer, on the J\.O\.B\.S Validation question\._\n- \*\*ACC-2\*\* The upload error shows\. _Met; shown on a local run: the served app answered 403 and showed the alert\._\n- \*\*ACC-3\*\* Covered by the spec\. _Met\._\n- \*\*ACC-4\*\* Screen readers announce it\. _Not verified: nothing here could show it\._/);
  assert.match(rich, /\*\*Attached:\*\* run\.mp4\.$/);
  assert.match(verifiedComment({ ...BUNDLE, beyond: [{ what: 'An oversized file no longer shows the backend alert', tested: true }, { what: 'The raw server text goes to the log only' }] }, []), /\*\*Also addressed\*\*\n- An oversized file no longer shows the backend alert\. Covered by a test\.\n- The raw server text goes to the log only\./);
  assert.doesNotMatch(rich, /[\u2600-\u27ff\u{1F300}-\u{1FAFF}]/u, 'no icons');
});


// A dry run of unit tests only proves nothing end to end
test('a recipe with no end-to-end step that passed its dry run does not earn L2', async () => {
  const { store } = memStore();
  const web = await scanRepo({ name: 'acme/web', path: '/c' }, ports(store, ['node', 'jest', 'cypress']));
  const unitOnly = { ...web, recipe: { source: 'scripts' as const, where: 'package.json', steps: [{ kind: 'run' as const, command: 'yarn test', layer: 'unit' as const }], artifacts: [] }, tried: { at: 1, ok: true, detail: '' } };
  assert.equal(levelOf(unitOnly), 1);
});

test('Review A-08/B-17: the Jira proof is scanned before the card: a text artifact with a secret is blocked with its reason, images and videos are listed as not scannable, a hit in the comment blocks it, no scanner fails closed', async () => {
  const art = (rel: string, kind: 'image' | 'video' | 'report') => ({ rel, file: `/k/${rel}`, sha256: 'a'.repeat(64), bytes: 10, kind });
  const picked = [art('cypress/screenshots/login.png', 'image'), art('reports/junit.xml', 'report'), art('reports/run.html', 'report'), art('Result.xcresult', 'report')];
  const files: Record<string, string> = { 'reports/junit.xml': '<testsuite/>', 'reports/run.html': 'Authorization: Bearer ghp_SECRETSECRETSECRET' };
  const scan = async (t: string): Promise<boolean> => /ghp_/.test(t);
  const read = async (a: { rel: string }): Promise<string | undefined> => files[a.rel];
  const r = await scanOutward('**ABC-1: done**', picked, scan, read);
  assert.deepEqual(r.attach.map((a) => a.rel), ['cypress/screenshots/login.png', 'reports/junit.xml', 'Result.xcresult']);
  assert.deepEqual(r.blocked, [{ name: 'run.html', reason: 'contains a probable secret' }]);
  assert.deepEqual(r.notScannable, ['login.png', 'Result.xcresult']);
  assert.equal(r.commentBlocked, undefined);
  assert.match((await scanOutward('token ghp_SECRETSECRETSECRET', [], scan, read)).commentBlocked ?? '', /comment contains a probable secret/);
  const none = await scanOutward('ok', picked, undefined, read);
  assert.ok(none.commentBlocked && none.blocked.length === 2, 'no scanner: nothing text-type is offered as clean');
  const broke = await scanOutward('ok', [art('a.json', 'report')], async () => { throw new Error('sidecar down'); }, async () => '{}');
  assert.deepEqual(broke.blocked, [{ name: 'a.json', reason: 'could not be checked for secrets' }]);
});

test('Review A-14: files on the Jira ticket whose comment failed are offered again as the comment alone; a finished or older kept proof is not offered', () => {
  assert.equal(proofOffer({}), 'full');
  assert.equal(proofOffer({ attachedAt: 5, attachedNames: ['login.png'] }), 'comment');
  assert.equal(proofOffer({ attachedAt: 5, attachedNames: ['login.png'], commentedAt: 6 }), 'done');
  assert.equal(proofOffer({ commentedAt: 6 }), 'done');
  assert.equal(proofOffer({ attachedAt: 5 }), 'done', 'kept before the comment was recorded apart');
});
