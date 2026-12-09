// The stand-in worlds the E2E scripts (invented data only: project ABC, host ghe.example.test, repos acme/widget-api and
// acme/widget-web, people alice-dev (me), bob-dev, carol-dev). The stand-ins re-read these files on every call, so a feature can
// change the world between two steps by calling the setters below.
import fs from 'node:fs';
import path from 'node:path';

const write = (w, name, value) => fs.writeFileSync(path.join(w.world, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2));
const remove = (w, name) => fs.rmSync(path.join(w.world, name), { force: true });

export const TICKET = {
  key: 'ABC-101',
  summary: 'Remove the deprecated request dependency',
  description:
    'The upstream client still uses the deprecated `request` package.\n\n## Acceptance Criteria\n- src/client.js no longer requires `request`\n- package.json lists no dependencies\n- src/client.js uses the built-in fetch\n- the test suite passes\n',
  labels: [],
};

const T = (key, summary, status, assignee, extra = {}) => ({ key, summary, status, assignee, sprint: true, issuetype: 'Story', updatedDaysAgo: 1, createdDaysAgo: 10, ...extra });

/** The Jira board: one frame (the connector picks a frame by how many sprint searches it has answered, so a single frame is stable). */
export function setBoard(w, tickets) {
  write(w, 'board.json', { me: 'alice-dev', frames: [{ tickets }] });
}
export const BOARD_BASE = [
  T('ABC-101', 'Remove the deprecated request dependency', 'In Progress', 'alice-dev', { description: TICKET.description }),
  T('ABC-103', 'Add request logging', 'To Do', null, { description: 'Log each request.\n\n## Acceptance Criteria\n- one log line per request\n' }),
  T('ABC-105', 'Rotate the keys', 'In Progress', 'bob-dev'),
  T('ABC-106', 'Update the docs', 'Done', 'bob-dev'),
  T('ABC-110', 'Trim the cache', 'In Progress', 'alice-dev'),
];
export const BACKLOG_TICKET = T('ABC-205', 'Berth search should be fast', 'Backlog', null, {
  sprint: false,
  issuetype: 'Task',
  updatedDaysAgo: 0,
  createdDaysAgo: 0,
  description: 'As a boat owner\nI want berth search results to load fast, show the Berth Tier and keep a local cache\nSo that I can find a berth quickly',
});

export function setJiraWorld(w) {
  write(w, 'jira-world.json', {
    viewerWrites: true,
    transitions: { default: [{ id: '11', name: 'Backlog' }, { id: '21', name: 'In Progress' }, { id: '31', name: 'Done' }] },
    search: [{ match: 'text ~', issues: [] }],
    created: { key: 'ABC-900' },
  });
}

export const DIFF_12 = `diff --git a/src/limiter.js b/src/limiter.js
new file mode 100644
--- /dev/null
+++ b/src/limiter.js
@@ -0,0 +1,9 @@
+'use strict';
+const counts = new Map();
+function allow(client) {
+  const n = (counts.get(client) ?? 0) + 1;
+  counts.set(client, n);
+  return n <= 100;
+}
+module.exports = { allow };
`;

/** The pull requests the PRs Viewer and the Inbox feed read. `requested12` turns the review request on PR 12 on or off. */
export function setViewerWorld(w, { requested12 = false, head12 = 'a1a1a1a1a1a1', checks12 = 'success' } = {}) {
  write(w, 'viewer-world.json', {
    me: 'alice-dev',
    repos: {
      'acme/widget-api': {
        prs: {
          '12': {
            title: '[ABC-101] Add a rate limiter', author: 'bob-dev', head: head12, headRef: 'feature/ABC-101-rate-limiter', createdDaysAgo: 2,
            requested: requested12 ? ['alice-dev'] : [], mergeable: true, mergeableState: 'clean',
            reviews: [{ id: 1, user: 'carol-dev', state: 'COMMENTED' }],
            reviewComments: [{ id: 501, user: 'alice-dev', path: 'src/limiter.js', line: 4, commit_id: 'a1a1a1a1a1a1', body: 'Counts are never reset: add a window.' }],
            comments: [],
            commits: [{ sha: 'a1a1a1a1a1a1', message: 'ABC-101 add a rate limiter' }],
            checks: [{ name: 'build', status: 'completed', conclusion: 'success' }, { name: 'lint', status: 'completed', conclusion: checks12 }],
            diff: DIFF_12,
          },
          '13': {
            title: '[ABC-102] Fix the cache key', author: 'bob-dev', head: 'b2b2b2b2b2b2', headRef: 'feature/ABC-102-cache-key', createdDaysAgo: 5,
            requested: ['alice-dev'], mergeable: true, mergeableState: 'clean', reviews: [],
            checks: [{ name: 'build', status: 'completed', conclusion: 'success' }, { name: 'lint', status: 'completed', conclusion: 'failure' }],
            diff: DIFF_12,
          },
          '14': {
            title: 'Refactor the logger', author: 'carol-dev', head: 'c3c3c3c3c3c3', headRef: 'carol/logger', createdDaysAgo: 9, draft: true,
            requested: [], mergeable: false, mergeableState: 'dirty', reviews: [], checks: [],
          },
        },
      },
      'acme/widget-web': {
        prs: {
          '3': {
            title: '[ABC-120] Add the banner', author: 'bob-dev', head: 'd4d4d4d4d4d4', headRef: 'feature/ABC-120-banner', createdDaysAgo: 1,
            requested: [], mergeable: true, mergeableState: 'blocked', reviews: [{ id: 2, user: 'alice-dev', state: 'CHANGES_REQUESTED' }],
            checks: [{ name: 'build', status: 'in_progress', conclusion: null }],
          },
        },
      },
    },
    compares: {
      'a1a1a1a1a1a1...a1a1a1a1a1a1': { total_commits: 0, commits: [], files: [] },
    },
  });
}

/** The notification feed: `frames` advance by one on every /notifications request. */
export function setFeed(w, frames) {
  write(w, 'gh-world.json', { me: 'alice-dev', pollInterval: 60, compares: {}, frames });
}
export const feedFrame = (n, threads, lastModified) => ({
  lastModified: lastModified ?? `Mon, 12 Oct 2026 ${String(8 + n).padStart(2, '0')}:00:00 GMT`,
  threads,
  prs: {},
});
export const clearViewerWorld = (w) => remove(w, 'viewer-world.json');
export const clearFeed = (w) => remove(w, 'gh-world.json');

/** The scripted model answers (the companion reads this file on every request; first matching entry wins). */
export function setModel(w, entries) {
  fs.writeFileSync(w.modelScript, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

/** The scripted model answers every feature may need. First matching entry wins; features add their own in front. */
export const MODEL_BASE = [
  { match: 'setup check', answer: 'ok', label: 'wizard: Copilot connect' },
  { match: 'status lines[\\s\\S]*asked you to review', answer: { items: [{ id: 1, name: 'bob-dev', summary: 'bob-dev asked you to review #12 "[ABC-101] Add a rate limiter".', urgency: 'needs_you' }] }, label: 'inbox summary: review request (summarize role, claude-haiku-5.5)' },
  { match: 'status lines[\\s\\S]*ABC-205', answer: { items: [{ id: 1, name: 'ABC-205', summary: 'New in backlog: ABC-205 Berth search should be fast.', urgency: 'info' }] }, label: 'inbox summary: backlog ticket' },
  {
    match: 'You review a pull request',
    answer: { summary: 'The limiter keeps per-client counts in memory.', criteria: [{ index: 1, verdict: 'met', evidence: 'allow() caps at 100' }, { index: 2, verdict: 'unclear', evidence: 'no window reset in the diff' }], comments: [{ path: 'src/limiter.js', line: 4, body: 'Counts are never reset; add a time window.' }] },
    label: 'PR review draft',
  },
  { match: 'PO-mode edge-case proposal stage', answer: { findings: [], edge_cases: [{ description: 'two searches arrive in the same second', expected_behaviour: 'each search is answered from the same cache entry' }] }, label: 'PO edge-case proposal' },
];

const ACC = (extra) => `${extra}

## Acceptance Criteria
- src/client.js no longer requires \`request\`
- src/client.js uses the built-in fetch
- the test suite passes
`;
/** More tickets for the M3 runs (each has acceptance criteria, so the checker has something to judge). */
export const EXTRA_TICKETS = [
  T('ABC-102', 'Use fetch in the upstream client', 'To Do', 'alice-dev', { description: ACC('Move the upstream client to fetch.') }),
  T('ABC-104', 'Add an upstream credentials file', 'To Do', 'alice-dev', { description: ACC('Keep the upstream client credentials in a file.') }),
  T('ABC-107', 'Stop a run half way', 'To Do', 'alice-dev', { description: ACC('A run that is stopped must leave nothing behind.') }),
  T('ABC-108', 'Push that a hook refuses', 'To Do', 'alice-dev', { description: ACC('The repo pre-push hook has the last word.') }),
];
