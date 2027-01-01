// The stand-in world of the 2.0.1 / 2.1.0 / 2.2.0 portfolio (invented data only: project ABC, host ghe.example.test, repos acme/widget-api and
// acme/widget-web, people alice-dev (me), bob-dev, carol-dev). One world serves every portfolio feature, so a check of one release does not
// need its own set-up, and a later release cannot quietly change what an earlier one is checked against.
//
//   ABC-401  bob's ticket in two repos: PR api #31 and PR web #32 (both for alice to review) and a web branch with commits and no PR  -> a collapsed item
//   ABC-410  MY ticket in two repos: PR api #41 (changes requested, unresolved threads), PR web #51, an api branch with no PR           -> "Still in development"
//   ABC-420  MY ticket Jira has In Progress, my PR api #43 ready for review                                                                -> "Move ABC-420 to In Review?"
//   ABC-430  a To Do ticket (nobody) with a pushed branch that names it (carol's)                                                          -> Watching, In Progress by Other
//   ABC-440  bob's single-repo PR api #44 that alice approved before new commits (re-review, approval still stands)                        -> Ignore re-review
//   ABC-450  a ticket whose single PR api #45 (bob) needs review, with checks failing and a missing approval                               -> Pull request tab rows
import fs from 'node:fs';
import path from 'node:path';
import * as W from './worlds.mjs';

const write = (w, name, value) => fs.writeFileSync(path.join(w.world, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2));
// `acceptance` is the Jira "Acceptance Criteria" field: criteria written on the ticket (a description's list alone counts as inferred, fix 1).
const AC = '- the behaviour is as described\n- the test suite passes';
const T = (key, summary, status, assignee, extra = {}) => ({ key, summary, status, assignee, sprint: true, issuetype: 'Story', updatedDaysAgo: 1, createdDaysAgo: 10, ...(extra.description ? { acceptance: AC } : {}), ...extra });
const ACC = '\n\n## Acceptance Criteria\n- the behaviour is as described\n- the test suite passes\n';
export const sha = (c) => c.repeat(40);
const ok = (name, conclusion = 'success') => ({ name, status: 'completed', conclusion });
const commit = (c, message, author, date) => ({ sha: sha(c), message, author, date: date ?? new Date(Date.now() - 3_600_000).toISOString() });

export const PORTFOLIO_BOARD = [
  ...W.BOARD_BASE.map((t) => (t.key === 'ABC-101' ? { ...t, acceptance: '- src/client.js no longer requires `request`\n- package.json lists no dependencies\n- src/client.js uses the built-in fetch\n- the test suite passes' } : t)),
  T('ABC-401', 'Cross-repo change', 'In Progress', 'bob-dev', { description: `Change both repos.${ACC}` }),
  T('ABC-410', 'My cross-repo ticket', 'In Review', 'alice-dev', { description: `Mine, in two repos.${ACC}` }),
  T('ABC-420', 'Ready for review (Jira still says In Progress)', 'In Progress', 'alice-dev', { description: `Mine, one PR.${ACC}` }),
  T('ABC-421', 'Second one ready for review (for "Move it")', 'In Progress', 'alice-dev', { description: `Mine, one PR.${ACC}` }),
  T('ABC-107', 'Stop a run half way', 'In Progress', 'alice-dev', { description: `A run that is stopped must leave nothing behind.${ACC}` }),
  T('ABC-108', 'Push that a hook refuses', 'In Progress', 'alice-dev', { description: `The repo hook has the last word.${ACC}` }),
  T('ABC-207', 'Backlog: untouched for two months', 'Backlog', null, { sprint: false, updatedDaysAgo: 60, createdDaysAgo: 90, priority: 'Low' }),
  T('ABC-430', 'A branch exists, nobody started it in Jira', 'To Do', null, { description: `Branch first.${ACC}` }),
  T('ABC-440', 'Rate limiter, approved earlier', 'In Progress', 'bob-dev', { description: `Bob's.${ACC}` }),
  T('ABC-450', 'Checks failing and a missing approval', 'In Progress', 'bob-dev', { description: `Bob's.${ACC}` }),
  T('ABC-201', 'Backlog: highest priority', 'Backlog', null, { sprint: false, priority: 'Highest' }),
  T('ABC-203', 'Backlog: high priority', 'Backlog', null, { sprint: false, priority: 'High' }),
  T('ABC-103B', 'Backlog: medium priority', 'Backlog', null, { sprint: false, priority: 'Medium' }),
];

/** The viewer world: pull requests, and the branches of each repository. */
export function portfolioViewerWorld(w, { head31 = sha('3'), reviews44 = 'approved-then-pushed' } = {}) {
  const pr = (o) => ({ createdDaysAgo: 2, requested: [], mergeable: true, mergeableState: 'clean', reviews: [], comments: [], reviewComments: [], commits: [], checks: [ok('build'), ok('lint')], diff: W.DIFF_12, ...o });
  const world = {
    me: 'alice-dev',
    // The compare call answers "0 behind" for #44's head only; every other head reads unknown (Merge stays off)
    behindBy: { [sha('6')]: 0 },
    repos: {
      'acme/widget-api': {
        defaultBranch: 'main',
        prs: {
          // The review the E2E drafts (its ticket ABC-101 is the stand-in Jira's own ticket, with acceptance criteria)
          '12': pr({ title: '[ABC-101] Add a rate limiter', author: 'bob-dev', head: sha('1'), headRef: 'feature/ABC-101-rate-limiter', requested: ['alice-dev'], reviewComments: [{ id: 501, user: 'carol-dev', path: 'src/limiter.js', line: 4, commit_id: sha('1'), body: 'Counts are never reset: add a window.' }] }),
          // ABC-401 (bob's), api half
          '31': pr({ title: '[ABC-401] api half', author: 'bob-dev', head: head31, headRef: 'feature/ABC-401-api', requested: ['alice-dev'] }),
          // ABC-410 (mine): changes requested with an unresolved thread
          '41': pr({
            title: '[ABC-410] my api half', author: 'alice-dev', head: sha('4'), headRef: 'feature/ABC-410-api',
            reviews: [{ id: 41, user: 'bob-dev', state: 'CHANGES_REQUESTED' }],
            reviewComments: [{ id: 4101, user: 'bob-dev', path: 'src/limiter.js', line: 4, commit_id: sha('4'), body: 'Reset the counts per window.' }],
            threads: [{ isResolved: false }],
          }),
          // ABC-420 (mine): ready for review, no reviews yet
          '43': pr({ title: '[ABC-420] ready for review', author: 'alice-dev', head: sha('5'), headRef: 'feature/ABC-420-ready' }),
          '46': pr({ title: '[ABC-421] second ready for review', author: 'alice-dev', head: sha('e'), headRef: 'feature/ABC-421-second' }),
          // ABC-440 (bob's): alice approved it, then bob pushed again
          '44': pr({
            title: '[ABC-440] rate limiter', author: 'bob-dev', head: sha('6'), headRef: 'feature/ABC-440-limiter', requested: reviews44 === 'approved-then-pushed' ? ['alice-dev'] : [],
            reviews: [{ id: 44, user: 'alice-dev', state: 'APPROVED' }],
            lastCommitAt: new Date(Date.now() + 60_000).toISOString(),
          }),
          // ABC-450 (bob's): checks failing, nobody approved
          '45': pr({ title: '[ABC-450] checks failing', author: 'bob-dev', head: sha('7'), headRef: 'feature/ABC-450-checks', requested: ['alice-dev'], checks: [ok('build'), ok('lint', 'failure'), ok('unit', 'failure'), { name: 'deploy', status: 'in_progress', conclusion: null }], mergeableState: 'blocked' }),
        },
        branches: {
          'feature/ABC-410-more': { sha: sha('8'), commits: [commit('8', 'ABC-410 more of the api half', 'alice-dev')] },
          'feature/ABC-430-start': { sha: sha('9'), commits: [commit('9', 'ABC-430 start the work', 'carol-dev')] },
        },
      },
      'acme/widget-web': {
        defaultBranch: 'main',
        prs: {
          '32': pr({ title: '[ABC-401] web half', author: 'bob-dev', head: sha('a'), headRef: 'feature/ABC-401-web', requested: ['alice-dev'], checks: [ok('build'), ok('e2e', 'failure')] }),
          '51': pr({ title: '[ABC-410] my web half', author: 'alice-dev', head: sha('b'), headRef: 'feature/ABC-410-web' }),
        },
        branches: {
          'feature/ABC-401-extra': { sha: sha('c'), commits: [commit('c', 'ABC-401 extra web work', 'bob-dev'), commit('d', 'ABC-401 more', 'bob-dev')], files: [{ filename: 'src/banner.js', additions: 12, deletions: 1, patch: '@@ -1 +1,12 @@\n+// banner\n' }] },
        },
      },
    },
    compares: {},
  };
  write(w, 'viewer-world.json', world);
  return world;
}

/** Jira: the board above, and the writes the cockpit may make (assign, transitions). */
export function setPortfolioJira(w, board = PORTFOLIO_BOARD) {
  W.setBoard(w, board);
  // The stand-in serves the scenario's own ticket (state/ticket.json) before the board: give it the board's data (status, owner, written criteria).
  const own = board.find((t) => t.key === W.TICKET.key);
  if (own) fs.writeFileSync(path.join(w.state, 'ticket.json'), JSON.stringify({ ...W.TICKET, status: own.status, assignee: own.assignee, acceptance: own.acceptance, sprint: true, issuetype: 'Story' }, null, 2));
  write(w, 'jira-world.json', {
    viewerWrites: true,
    transitions: { default: [{ id: '1', name: 'To Do' }, { id: '11', name: 'Backlog' }, { id: '21', name: 'In Progress' }, { id: '25', name: 'In Review' }, { id: '31', name: 'Done' }] },
    search: [{ match: 'text ~', issues: [] }],
    created: { key: 'ABC-900' },
  });
}

/** The scripted model answers the portfolio needs (first match wins). */
export const PORTFOLIO_MODEL = [
  { match: 'Reset the counts per window', answer: '1. Reset the counts per window in src/limiter.js (the comment by bob-dev). 2. Reply to bob-dev that it is done.', label: 'address-plan (PR #41)' },
  ...W.MODEL_BASE,
  { match: '.', answer: 'ok, noted.', label: 'any' },
];

/** The ledger file the cockpit reads (cockpit-work.json in the extension's global storage), seeded before launch. */
export function seedLedger(w, records) {
  const dir = path.join(w.data, 'User', 'globalStorage', 'filipemlsilva.jobs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cockpit-work.json'), JSON.stringify({ version: 1, records }));
  return dir;
}

/** The work ledger seeded before launch: a run that stopped (55), a run waiting at the repository question with progress (42, 12). */
export function portfolioLedger(now = Date.now()) {
  return [
    { id: 'run-stop-107', kind: 'run', title: 'Stop a run half way', key: 'ABC-107', repo: 'acme/widget-api', chat: 'Dev - ABC-107', stage: 'Checks', status: 'waiting', gate: 'stopped', gateText: 'The Checks step failed (lint). The run stopped and waits for you.', assignee: 'alice-dev', startedAt: now - 3_600_000, updatedAt: now - 600_000 },
    {
      id: 'run-repo-108', kind: 'run', title: 'Push that a hook refuses', key: 'ABC-108', repo: 'acme/widget-api', chat: 'Dev - ABC-108', stage: 'Planning', status: 'waiting', gate: 'repo', gateText: 'Which repository should ABC-108 change?', assignee: 'alice-dev', startedAt: now - 7_200_000, updatedAt: now - 300_000,
      steps: [{ id: 'checkout-pull', label: 'Checkout & Pull' }, { id: 'research', label: 'Research' }, { id: 'planning', label: 'Planning' }],
      progress: [{ step: 'research', phases: [{ id: 'r1', label: 'Read the ticket and its criteria', status: 'done' }, { id: 'r2', label: 'Find the repositories it touches', status: 'done' }] }],
    },
  ];
}

// ------------------------------------------------------------------------------------------------------------------ 2.2.0 notifications

const HOST = 'ghe.example.test';
/** The bell's history, seeded before launch (notify-history.json): `minutesAgo` per entry, so the tray, the whole view and the queue's dots are deterministic. */
export function portfolioNotifyHistory(now = Date.now()) {
  const m = (n) => now - n * 60_000;
  // Yesterday at noon, whatever the hour: "24 h 40 ago" is the day before yesterday when the suite runs just after midnight (a CI run at 00:33).
  const noon = new Date(now); noon.setDate(noon.getDate() - 1); noon.setHours(12, 0, 0, 0);
  const yesterday = (now - noon.getTime()) / 60_000;
  const e = (id, minutesAgo, type, tone, text, item, extra = {}) => ({
    id, at: m(minutesAgo), lastAt: m(minutesAgo), type, types: [type], tone, text, lines: [text], lineAts: [m(minutesAgo)], count: 1, item, title: text,
    actions: [], read: false, ...extra,
  });
  const pr = (repo, n) => `${HOST}/acme/${repo}#${n}`;
  return [
    e('n1', 2, 'review_requested', 'needs_you', 'bob-dev asked you to review #12 "[ABC-101] Add a rate limiter".', pr('widget-api', 12), { actions: [{ id: 'dispatch-review', label: 'Dispatch Review', command: 'jobs.openCockpit', args: [], background: true }] }),
    e('n2', 5, 'ci_failed', 'needs_you', 'CI failed on #45 "[ABC-450] checks failing" (lint, unit).', pr('widget-api', 45)),
    e('n3', 8, 'changes_requested', 'needs_you', 'bob-dev requested changes on #31 "[ABC-401] api half".', pr('widget-api', 31)),
    e('n4', 12, 'new_commits', 'info', 'New commits on #32 "[ABC-401] web half".', pr('widget-web', 32)),
    e('n5', 20, 'approved', 'good_news', 'bob-dev approved #43 "[ABC-420] ready for review".', pr('widget-api', 43)),
    e('n6', 25, 'completion', 'info', 'Autonomous: J.O.B.S drafted the review of #44.', pr('widget-api', 44), { autonomous: true }),
    e('n7', yesterday, 'new_commits', 'info', 'New commits on #44 "[ABC-440] rate limiter".', pr('widget-api', 44), { read: true }),
    e('n8', 60 * 24 * 3, 'merged', 'good_news', 'carol-dev merged #3 "[ABC-120] Add the banner".', pr('widget-web', 3), { read: true }),
  ];
}

export function seedNotifyHistory(w, entries = portfolioNotifyHistory()) {
  const dir = path.join(w.data, 'User', 'globalStorage', 'filipemlsilva.jobs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'notify-history.json'), JSON.stringify({ version: 1, entries }, null, 2));
}

/** The extension's `globalState` (VS Code keeps it in User/globalStorage/state.vscdb, one JSON row per extension id), seeded before launch. */
export async function seedGlobalState(w, id, map) {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = path.join(w.data, 'User', 'globalStorage');
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'state.vscdb'));
  db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
  db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(id, JSON.stringify(map));
  db.close();
}
