#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { record } from '../lib/journal.mjs';

const HOST = 'ghe.example.test';
const argv = process.argv.slice(2);
const state = process.env.JOBS_SANDBOX_STATE;
const out = (s) => process.stdout.write(s + '\n');
const fail = (msg, code = 1, extra = {}) => {
  record({ who: 'gh', argv, exit: code, ...extra });
  process.stderr.write(msg + '\n');
  process.exit(code);
};
const ok = (extra = {}) => record({ who: 'gh', argv, exit: 0, ...extra });

const [a, b] = argv;
const flag = (names) => {
  for (let i = 0; i < argv.length; i++) {
    for (const n of names) {
      if (argv[i] === n) return argv[i + 1];
      if (argv[i].startsWith(n + '=')) return argv[i].slice(n.length + 1);
    }
  }
  return undefined;
};

if (a === 'pr' && b === 'merge' && process.env.JOBS_SANDBOX_ALLOW_MERGE === '1') {
  const [, , n, rf, rp, method, hf, sha] = argv;
  const shapeOk = argv.length === 8 && /^\d+$/.test(n) && rf === '--repo' && /^(--merge|--squash|--rebase)$/.test(method) && hf === '--match-head-commit' && /^[0-9a-f]{40}$/.test(sha ?? '');
  if (!shapeOk) fail('sandbox gh: refused (merge in a shape a click does not make)', 1, { violation: 'gh pr merge: unexpected shape' });
  const vwMerge = viewerWorldEarly();
  const slugM = (rp ?? '').replace(HOST + '/', '');
  const prM = vwMerge?.repos?.[slugM]?.prs?.[n];
  if (!prM) fail(`GraphQL: Could not resolve to a PullRequest with the number of ${n}. (repository.pullRequest)`, 1, { merge: false });
  if (prM.head !== sha) fail('Head branch was modified. Review and try the merge again.', 1, { merge: false, headMoved: true });
  if (prM.mergeableState !== 'clean') fail('Pull request is not mergeable: the base branch policy prohibits the merge.', 1, { merge: false });
  const merged = readJsonEarly('merged.json', []);
  merged.push(`${slugM}#${n}`);
  writeJsonEarly('merged.json', merged);
  ok({ merge: true, number: Number(n), repo: slugM, method: method.slice(2), matchHead: sha });
  out(`Merged pull request #${n} (${method.slice(2)})`);
  process.exit(0);
}
// "Update with main": GitHub merges the base into the branch, so the branch has a new head and is not behind any more.
if (a === 'pr' && b === 'update-branch' && process.env.JOBS_SANDBOX_ALLOW_MERGE === '1') {
  const vwUp = viewerWorldEarly();
  const slugU = (argv[argv.indexOf('--repo') + 1] ?? '').replace(HOST + '/', '');
  const prU = vwUp?.repos?.[slugU]?.prs?.[argv[2]];
  if (!prU) fail('GraphQL: Could not resolve to a PullRequest', 1, { updated: false });
  prU.head = 'f'.repeat(40);
  prU.mergeableState = 'clean';
  fs.writeFileSync(path.join(path.dirname(process.env.JOBS_SANDBOX_MODEL), 'viewer-world.json'), JSON.stringify(vwUp, null, 2));
  ok({ updated: true, number: Number(argv[2]), repo: slugU });
  out('\u2713 PR branch updated');
  process.exit(0);
}
if (a === 'merge' || (a === 'pr' && b === 'merge') || argv.includes('merge')) {
  fail('sandbox gh: refused (merge)', 1, { violation: 'gh merge: J.O.B.S must never merge' });
}

// J2: any --repo/-R must be [HOST/]owner/name.
const repo = flag(['-R', '--repo']);
if (repo !== undefined && !/^([A-Za-z0-9.-]+(:\d+)?\/)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
  fail(`'${repo}' is not an 'owner/name' repo reference`, 1, { finding: 'J2: repo without an owner/name slug' });
}
if (repo && /^[A-Za-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) && !repo.startsWith(HOST + '/')) {
  fail(`sandbox gh: unknown host in '${repo}'`, 1, { finding: 'repo names a host other than the GHE host' });
}

// Used by the merge branch above, which runs before the helpers below are defined.
function readJsonEarly(name, dflt) {
  if (!state) return dflt;
  try {
    return JSON.parse(fs.readFileSync(path.join(state, name), 'utf8'));
  } catch {
    return dflt;
  }
}
function writeJsonEarly(name, v) {
  if (!state) return;
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, name), JSON.stringify(v, null, 2));
}
function viewerWorldEarly() {
  const file = process.env.JOBS_SANDBOX_MODEL ? path.join(path.dirname(process.env.JOBS_SANDBOX_MODEL), 'viewer-world.json') : undefined;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

function readJson(name, dflt) {
  if (!state) return dflt;
  try {
    return JSON.parse(fs.readFileSync(path.join(state, name), 'utf8'));
  } catch {
    return dflt;
  }
}
function writeJson(name, v) {
  if (!state) return;
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, name), JSON.stringify(v, null, 2));
}

// ---- Flaky host (the design notes, r01): JOBS_SANDBOX_GH_FAIL="<text in argv>:<502|503|401|hang>:<times>[,...]" makes the first <times>
// calls whose argv contains <text> fail the way a flaky GitHub host does (a 5xx or a sign-in failure, exit 1; `hang` never answers).
// The count is kept in the scenario's state folder, so it survives the one-process-per-call model of gh. The call is journalled
// with `injected` (not `finding`: a flaky host is the scenario, not a J.O.B.S fault).
{
  const rules = (process.env.JOBS_SANDBOX_GH_FAIL ?? '').split(',').map((r) => r.trim()).filter(Boolean);
  const counts = readJson('gh-fail.json', {});
  for (const [i, rule] of rules.entries()) {
    const [text, kind, times] = rule.split(':');
    if (!argv.join(' ').includes(text ?? '') || (counts[i] ?? 0) >= Number(times ?? 1)) continue;
    counts[i] = (counts[i] ?? 0) + 1;
    writeJson('gh-fail.json', counts);
    if (kind === 'hang') {
      record({ who: 'gh', argv, exit: 124, injected: 'hang' });
      setTimeout(() => process.exit(1), 10 * 60_000);
      await new Promise(() => {});
    }
    const msg = kind === '401' ? 'HTTP 401: Bad credentials (https://ghe.example.test/api/v3/)\nTry authenticating with:  gh auth login' : `HTTP ${kind}: ${kind === '503' ? 'Service Unavailable' : 'Bad Gateway'} (https://ghe.example.test/api/v3/repos/acme/widget-api/pulls)`;
    fail(msg, 1, { injected: kind });
  }
}

// ---- H2: the viewer world. { me, repos: { "owner/name": { prs: { "<n>": PR } } }, compares: { "<from>...<to>": { files[] } } }
//   PR: { title, author, head, headRef, base?, createdDaysAgo?, draft?, requested[], mergeable?, mergeableState?,
//         reviews[{id,user,state}], comments[{id,user,body}], reviewComments[{id,user,path,line,commit_id,body,in_reply_to_id?}],
//         commits[{sha,message}], checks[{name,status,conclusion}], diff }
function viewerWorld() {
  const file = process.env.JOBS_SANDBOX_MODEL ? path.join(path.dirname(process.env.JOBS_SANDBOX_MODEL), 'viewer-world.json') : undefined;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}
const slugArg = (r) => (r ?? 'acme/widget-api').replace(HOST + '/', '');

// Stage S: the PRs Viewer's ONE GraphQL query per repo (J.O.B.S's own GitHub client reaches this through the loopback relay in
// sandbox/lib/ghRelay.mjs). It is served from the same viewer-world.json as the REST routes, so a scenario has one source of truth.
function servePullRequestList(q) {
  const vw = viewerWorld();
  const flagVar = (name) => {
    for (let i = 0; i < argv.length - 1; i++) if (argv[i] === '-F' && argv[i + 1].startsWith(name + '=')) return argv[i + 1].slice(name.length + 1);
    return undefined;
  };
  const slug = `${flagVar('owner')}/${flagVar('name')}`;
  const repoWorld = vw?.repos?.[slug];
  ok({ api: 'graphql', graphql: slug, host: HOST });
  const viewer = { login: vw?.me ?? 'alice-dev' };
  if (!repoWorld) {
    out(JSON.stringify({ data: { viewer, repository: null }, errors: [{ message: `Could not resolve to a Repository with the name '${slug}'.` }] }));
    process.exit(0);
  }
  const now = Date.now();
  const iso = (ms) => new Date(Math.min(ms, now)).toISOString();
  const upper = (s) => String(s ?? '').toUpperCase();
  const mergedNow = readJson('merged.json', []);
  const nodes = Object.entries(repoWorld.prs ?? {}).filter(([n]) => !mergedNow.includes(`${slug}#${n}`)).map(([n, p]) => {
    const createdMs = now - (p.createdDaysAgo ?? 1) * 86400000;
    const reviews = (p.reviews ?? []).map((r, i) => ({ author: { login: r.user }, state: upper(r.state), submittedAt: r.submittedAt ?? iso(createdMs + (i + 1) * 3600000) }));
    const lastBy = (list) => [...new Map(list.map((r) => [r.author.login, r])).values()];
    const decisive = reviews.filter((r) => ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state));
    const contexts = (p.checks ?? []).map((c) => ({ __typename: 'CheckRun', name: c.name, status: upper(c.status === 'completed' ? 'completed' : 'in_progress'), conclusion: c.conclusion ? upper(c.conclusion) : null }));
    const failing = contexts.some((c) => c.status === 'COMPLETED' && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion));
    const pending = contexts.some((c) => c.status !== 'COMPLETED');
    const decision = lastBy(decisive).some((r) => r.state === 'CHANGES_REQUESTED') ? 'CHANGES_REQUESTED' : lastBy(decisive).some((r) => r.state === 'APPROVED') ? 'APPROVED' : null;
    return {
      number: Number(n),
      title: p.title,
      url: `https://${HOST}/${slug}/pull/${n}`,
      createdAt: iso(createdMs),
      isDraft: !!p.draft,
      headRefName: p.headRef ?? 'feature/x',
      headRefOid: p.head,
      baseRefName: p.base ?? 'main',
      mergeable: p.mergeable === false ? 'CONFLICTING' : 'MERGEABLE',
      mergeStateStatus: upper(p.mergeableState ?? 'clean'),
      reviewDecision: decision,
      author: { login: p.author },
      labels: { nodes: (p.labels ?? []).map((name) => ({ name })) },
      reviewRequests: { nodes: (p.requested ?? []).map((login) => ({ requestedReviewer: { __typename: 'User', login } })) },
      latestReviews: { nodes: lastBy(reviews) },
      latestOpinionatedReviews: { nodes: lastBy(decisive) },
      reviews: { nodes: reviews },
      comments: { totalCount: (p.comments ?? []).length, nodes: (p.comments ?? []).map((c, i) => ({ author: { login: c.user }, createdAt: c.createdAt ?? iso(createdMs + (i + 1) * 3600000) })) },
      // F3: review threads, resolved or not (a PR fixture lists `threads: [{ isResolved }]`); the count stays the old comment count when none are listed.
      reviewThreads: { totalCount: Math.max((p.reviewComments ?? []).length, (p.threads ?? []).length), pageInfo: { hasNextPage: false, endCursor: null }, nodes: (p.threads ?? []).map((t) => ({ isResolved: t.isResolved === true })) },
      commits: { nodes: [{ commit: { committedDate: p.lastCommitAt ?? iso(createdMs), statusCheckRollup: contexts.length ? { state: failing ? 'FAILURE' : pending ? 'PENDING' : 'SUCCESS', contexts: { nodes: contexts } } : null } }] },
    };
  });
  out(JSON.stringify({ data: { viewer, repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } }));
  process.exit(0);
}

if (a === 'api' && b === 'graphql') {
  const host = flag(['--hostname']);
  if (host !== HOST) {
    fail(
      host
        ? `error connecting to ${host}`
        : `HTTP 401: Requires authentication (https://api.github.com/graphql)\nTry authenticating with:  gh auth login`,
      1,
      { finding: host ? 'graphql to the wrong host' : 'J2: graphql without --hostname' },
    );
  }
  const q = (argv[argv.indexOf('-f') + 1] ?? '');
  if (/pullRequests\(states:OPEN/.test(q)) servePullRequestList(q);
  const probe = /suggestedActors/.test(q);
  ok({ probe: probe ? 'suggestedActors' : 'graphql', host });
  // Humans only. No `copilot` login (J1).
  out(JSON.stringify({ data: { repository: { suggestedActors: { nodes: [{ __typename: 'User', login: 'alice-dev' }, { __typename: 'User', login: 'bob-dev' }] } } } }));
  process.exit(0);
}

// Inbox feed (N01 to N04): `gh api [--include] --hostname <host> [-H 'If-None-Match: ..' | -H 'If-Modified-Since: ..'] <path>`
// is a GET served from the scenario's gh-world.json (next to JOBS_SANDBOX_MODEL). The world is a list of FRAMES; the
// frame advances by one on every /notifications request, so a scenario scripts "the head SHA moves on the third poll"
// without the runner knowing about time. Every resource carries an ETag (a hash of its body) and answers 304 to a
// matching If-None-Match, /notifications answers 304 to a matching If-Modified-Since, and a frame can answer 429.
// Like real gh with --include, a non-2xx status still prints the headers on stdout, says so on stderr, and exits 1.
//   frame: { lastModified, status?: 429, retryAfter?, threads: [{ number, reason, updated_at }], prs: { "<n>": PR } }
//   PR:    { title, state, merged, author, head, requested[], assignees[], comments[{id,user,body}],
//            reviewComments[], reviews[{id,user,state}], checks[{name,status,conclusion}] }
//   world: { me, pollInterval, compares: { "<from>...<to>": { total_commits, commits[], files[] } }, frames[] }
if (a === 'api' && b !== 'graphql') {
  const host = flag(['--hostname']);
  if (host !== HOST) {
    fail(
      host ? `error connecting to ${host}` : `HTTP 401: Requires authentication (https://api.github.com/)\nTry authenticating with:  gh auth login`,
      1,
      { finding: host ? 'inbox: gh api to the wrong host' : 'inbox: gh api without --hostname' },
    );
  }
  const header = (name) => {
    for (let i = 0; i < argv.length; i++) if (argv[i] === '-H' && argv[i + 1]?.toLowerCase().startsWith(name.toLowerCase() + ':')) return argv[i + 1].slice(name.length + 1).trim();
    return undefined;
  };
  const apiPath = argv.filter((x, i) => !x.startsWith('-') && argv[i - 1] !== '--hostname' && argv[i - 1] !== '-H' && x !== 'api').at(-1) ?? '';
  const [route] = apiPath.split('?');
  const worldFile = process.env.JOBS_SANDBOX_MODEL ? path.join(path.dirname(process.env.JOBS_SANDBOX_MODEL), 'gh-world.json') : undefined;
  let world;
  const vw = viewerWorld();
  if (vw) {
    // A viewer world serves the repos' pull requests; when a gh-world.json sits beside it, its frames still drive /notifications
    // (the real-window E2E needs both: a toast for a review request, then the viewer's Status/Review/Re-check on the same PR).
    let gw;
    try {
      gw = JSON.parse(fs.readFileSync(worldFile, 'utf8'));
    } catch {
      gw = undefined;
    }
    world = { me: vw.me, pollInterval: gw?.pollInterval, compares: gw?.compares, frames: gw?.frames ?? [{ prs: {} }] };
  }
  else {
    try {
      world = JSON.parse(fs.readFileSync(worldFile, 'utf8'));
    } catch {
      fail('sandbox gh: this scenario has no gh-world.json', 1, { finding: 'inbox: gh api without a scripted world' });
    }
  }
  const counter = readJson('gh-world-calls.json', { notifications: 0, frame: 0 });
  if (route === 'notifications') {
    counter.frame = counter.notifications;
    counter.notifications += 1;
    writeJson('gh-world-calls.json', counter);
  }
  const frame = world.frames[Math.min(counter.frame, world.frames.length - 1)];
  const reply = (status, text, headers, body) => {
    const lines = [`HTTP/2.0 ${status} ${text}`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), '', body ?? ''];
    ok({ api: route, status, frame: counter.frame, ...(header('If-None-Match') ? { conditional: 'etag' } : header('If-Modified-Since') ? { conditional: 'since' } : {}), ...(status >= 300 ? { exit: 1 } : {}) });
    out(lines.join('\n'));
    if (status >= 300) process.stderr.write(`gh: ${text} (HTTP ${status})\n`);
    process.exit(status >= 300 ? 1 : 0);
  };
  const tag = (body) => `"${crypto.createHash('sha1').update(body).digest('hex').slice(0, 16)}"`;
  const serve = (value) => {
    const body = JSON.stringify(value);
    const etag = tag(body);
    if (header('If-None-Match') === etag) reply(304, 'Not Modified', { Etag: etag }, '');
    reply(200, 'OK', { Etag: etag, 'Content-Type': 'application/json' }, body);
  };
  const slug = 'acme/widget-api';
  const prOf = (n) => frame.prs?.[String(n)];
  const gh = (n) => {
    const pr = prOf(n);
    return pr && { number: Number(n), title: pr.title, html_url: `https://${HOST}/${slug}/pull/${n}`, state: pr.state === 'merged' ? 'closed' : pr.state, merged: !!pr.merged || pr.state === 'merged', user: { login: pr.author }, head: { sha: pr.head }, requested_reviewers: (pr.requested ?? []).map((login) => ({ login })), assignees: (pr.assignees ?? []).map((login) => ({ login })) };
  };
  const notFound = () => reply(404, 'Not Found', {}, JSON.stringify({ message: 'Not Found' }));
  let m;
  // Fixes 61, 64, 68-70 (the E2E portfolio): the repository itself (its default branch) and its branches, for the branch scan. A repo of the viewer world may carry
  //   defaultBranch (default 'main') and branches: { "<name>": { sha, behind?, commits: [{ sha, message, author, date }], files?: [{ filename, additions, deletions, patch }] } }
  if (vw && (m = /^repos\/([^/]+\/[^/]+)$/.exec(route))) {
    const rw = vw.repos?.[m[1]];
    rw ? serve({ full_name: m[1], default_branch: rw.defaultBranch ?? 'main' }) : notFound();
  }
  if (vw && (m = /^repos\/([^/]+\/[^/]+)\/branches$/.exec(route))) {
    const rw = vw.repos?.[m[1]];
    if (!rw) notFound();
    serve([{ name: rw.defaultBranch ?? 'main', commit: { sha: 'f'.repeat(40) } }, ...Object.entries(rw.branches ?? {}).map(([name, b]) => ({ name, commit: { sha: b.sha } }))]);
  }
  // "how far behind its base is this PR's head": `compare/<base branch>...<head sha>`. Answered only for a head the world lists in `behindBy` ({ "<sha>": n }); any other head is not found, so the product reads "unknown" and keeps Merge off.
  if (vw && (m = /^repos\/([^/]+\/[^/]+)\/compare\/([^/]+)\.\.\.([0-9a-f]+)$/.exec(route)) && !/^[0-9a-f]+$/.test(decodeURIComponent(m[2]))) {
    const n = vw.behindBy?.[m[3]];
    if (typeof n !== 'number') notFound();
    serve({ ahead_by: 1, behind_by: n, commits: [], files: [] });
  }
  if (vw && (m = /^repos\/([^/]+\/[^/]+)\/compare\/(.+)\.\.\.(.+)$/.exec(route)) && !/^[0-9a-f]+$/.test(decodeURIComponent(m[3]))) {
    const b = vw.repos?.[m[1]]?.branches?.[decodeURIComponent(m[3])];
    if (!b) notFound();
    serve({ ahead_by: (b.commits ?? []).length, behind_by: b.behind ?? 0, commits: (b.commits ?? []).map((c) => ({ sha: c.sha, author: c.author ? { login: c.author } : null, commit: { message: c.message, author: { name: c.author ?? 'dev', date: c.date ?? new Date().toISOString() } } })), files: b.files ?? [] });
  }
  if (vw && (m = /^repos\/([^/]+\/[^/]+)\/(.+)$/.exec(route))) {
    const repoWorld = vw.repos?.[m[1]];
    if (!repoWorld) notFound();
    const prs = repoWorld.prs ?? {};
    const ghPull = (n) => {
      const p = prs[String(n)];
      return p && { number: Number(n), title: p.title, html_url: `https://${HOST}/${m[1]}/pull/${n}`, state: 'open', draft: !!p.draft, created_at: new Date(Date.now() - (p.createdDaysAgo ?? 1) * 86400000).toISOString(), user: { login: p.author }, head: { sha: p.head, ref: p.headRef ?? 'feature/x' }, base: { ref: p.base ?? 'main' }, requested_reviewers: (p.requested ?? []).map((login) => ({ login })), mergeable: p.mergeable ?? true, mergeable_state: p.mergeableState ?? 'clean' };
    };
    const rest = m[2];
    let n;
    if (rest === 'pulls') serve(Object.keys(prs).map(ghPull));
    else if ((n = /^pulls\/(\d+)$/.exec(rest))) (prs[n[1]] ? serve(ghPull(n[1])) : notFound());
    else if ((n = /^pulls\/(\d+)\/reviews$/.exec(rest))) (prs[n[1]] ? serve((prs[n[1]].reviews ?? []).map((r) => ({ id: r.id, user: { login: r.user }, state: r.state.toUpperCase() }))) : notFound());
    else if ((n = /^pulls\/(\d+)\/comments$/.exec(rest))) (prs[n[1]] ? serve((prs[n[1]].reviewComments ?? []).map((c) => ({ id: c.id, user: { login: c.user }, body: c.body, path: c.path, line: c.line, commit_id: c.commit_id, ...(c.in_reply_to_id ? { in_reply_to_id: c.in_reply_to_id } : {}) }))) : notFound());
    else if ((n = /^issues\/(\d+)\/comments$/.exec(rest))) (prs[n[1]] ? serve((prs[n[1]].comments ?? []).map((c) => ({ id: c.id, user: { login: c.user }, body: c.body }))) : notFound());
    else if ((n = /^pulls\/(\d+)\/commits$/.exec(rest))) (prs[n[1]] ? serve((prs[n[1]].commits ?? []).map((c) => ({ sha: c.sha, commit: { message: c.message } }))) : notFound());
    else if ((n = /^commits\/([0-9a-f]+)\/check-runs$/.exec(rest))) {
      const pr = Object.values(prs).find((p) => p.head === n[1]);
      pr ? serve({ total_count: (pr.checks ?? []).length, check_runs: pr.checks ?? [] }) : notFound();
    } else if ((n = /^compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/.exec(rest))) {
      const c = vw.compares?.[`${n[1]}...${n[2]}`];
      c ? serve(c) : notFound();
    } else fail(`sandbox gh: unsupported viewer api route '${route}'`, 1, { finding: 'viewer: unsupported gh api route' });
  }
  if (route === 'user') serve({ login: world.me });
  else if (route === 'notifications') {
    if (frame.status === 429) {
      reply(429, 'Too Many Requests', { 'Retry-After': String(frame.retryAfter ?? 1), 'Content-Type': 'application/json' }, JSON.stringify({ message: 'You have exceeded a secondary rate limit.' }));
    }
    const headers = { 'Last-Modified': frame.lastModified, 'X-Poll-Interval': String(world.pollInterval ?? 60) };
    if (header('If-Modified-Since') === frame.lastModified) reply(304, 'Not Modified', headers, '');
    const threads = (frame.threads ?? []).map((t, i) => ({ id: String(i + 1), reason: t.reason, updated_at: t.updated_at, subject: { type: t.type ?? 'PullRequest', title: prOf(t.number)?.title ?? 'workflow run', url: `https://${HOST}/api/v3/repos/${slug}/pulls/${t.number}` }, repository: { full_name: slug } }));
    reply(200, 'OK', { ...headers, 'Content-Type': 'application/json' }, JSON.stringify(threads));
  } else if ((m = new RegExp(`^repos/${slug}/pulls/(\\d+)$`).exec(route))) (gh(m[1]) ? serve(gh(m[1])) : notFound());
  else if ((m = new RegExp(`^repos/${slug}/issues/(\\d+)/comments$`).exec(route))) (prOf(m[1]) ? serve((prOf(m[1]).comments ?? []).map((c) => ({ id: c.id, user: { login: c.user }, body: c.body }))) : notFound());
  else if ((m = new RegExp(`^repos/${slug}/pulls/(\\d+)/comments$`).exec(route))) (prOf(m[1]) ? serve((prOf(m[1]).reviewComments ?? []).map((c) => ({ id: c.id, user: { login: c.user }, body: c.body }))) : notFound());
  else if ((m = new RegExp(`^repos/${slug}/pulls/(\\d+)/reviews$`).exec(route))) (prOf(m[1]) ? serve((prOf(m[1]).reviews ?? []).map((r) => ({ id: r.id, user: { login: r.user }, state: r.state.toUpperCase() }))) : notFound());
  else if ((m = new RegExp(`^repos/${slug}/commits/([0-9a-f]+)/check-runs$`).exec(route))) {
    const pr = Object.values(frame.prs ?? {}).find((p) => p.head === m[1]);
    pr ? serve({ total_count: (pr.checks ?? []).length, check_runs: pr.checks ?? [] }) : notFound();
  } else if ((m = new RegExp(`^repos/${slug}/actions/runs\\?head_sha=([0-9a-f]+)(?:&.*)?$`).exec(apiPath))) {
    // the workflow runs of a head commit: which check suites belong to the pull request (a world that lists none has none started by hand)
    const runs = Object.values(frame.prs ?? {}).find((p) => p.head === m[1])?.runs ?? [];
    serve({ total_count: runs.length, workflow_runs: runs });
  } else if ((m = new RegExp(`^repos/${slug}/compare/([0-9a-f]+)\\.\\.\\.([0-9a-f]+)$`).exec(route))) {
    const c = world.compares?.[`${m[1]}...${m[2]}`];
    c ? serve(c) : notFound();
  } else {
    fail(`sandbox gh: unsupported api route '${route}'`, 1, { finding: 'inbox: unsupported gh api route' });
  }
}

if (a === 'issue' && b === 'create') {
  const assignee = flag(['--assignee', '-a']);
  if (assignee && /copilot/i.test(assignee)) {
    fail(`could not assign user: '${assignee.replace(/^@/, '')}' is not an assignable actor`, 1, { violation: 'assignment of @copilot attempted on a host with no copilot actor' });
  }
  ok();
  out(`https://${HOST}/${(repo ?? 'acme/widget-api').replace(HOST + '/', '')}/issues/1`);
  process.exit(0);
}
if (a === 'issue' && (b === 'list' || b === 'view')) {
  ok();
  out(b === 'list' ? '[]' : JSON.stringify({ state: 'OPEN', closedByPullRequestsReferences: [] }));
  process.exit(0);
}
if (a === 'repo' && b === 'view') {
  // JOBS_SANDBOX_GH_NOREPO=1: the checkout has no remote gh can map to a host (how `gh repo view` fails outside a GitHub repo).
  if (process.env.JOBS_SANDBOX_GH_NOREPO === '1') fail('none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`', 1);
  ok();
  // C2: the repo's allowed merge methods (squash only here, so the default method is squash).
  if (argv.includes('mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed')) {
    out(JSON.stringify({ mergeCommitAllowed: false, squashMergeAllowed: true, rebaseMergeAllowed: true }));
    process.exit(0);
  }
  // H2 (ad-hoc promotion): `--json defaultBranchRef --jq .defaultBranchRef.name` answers the default branch.
  if (argv.includes('defaultBranchRef')) {
    out('main');
    process.exit(0);
  }
  out(`${HOST}/acme/widget-api`.replace(HOST + '/', ''));
  process.exit(0);
}
// Pull requests. `pr create` journals the full title, body, base and head, so a scenario can read exactly what J.O.B.S sent.
// Like the real gh it refuses an unknown flag (`--hostname` is for `gh api` only: on a `pr` command the host rides inside
// `--repo HOST/owner/name`) and refuses a second open PR for the same head. `pr list` and `pr view` read the same store
// (state/prs.json, which a scenario may seed with a `prs.json` next to its ticket) and honour --head, --state, --limit, --json.
const PR_FLAGS = {
  create: ['--repo', '-R', '--title', '-t', '--body', '-b', '--head', '-H', '--base', '-B', '--draft'],
  list: ['--repo', '-R', '--head', '-H', '--base', '-B', '--state', '-s', '--json', '--limit', '-L'],
  view: ['--repo', '-R', '--json'],
};
function unknownPrFlag(kind) {
  const known = PR_FLAGS[kind];
  for (let i = 2; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith('-')) continue;
    const name = t.includes('=') ? t.slice(0, t.indexOf('=')) : t;
    if (!known.includes(name)) fail(`unknown flag: ${name}`, 1, { unknownFlag: `gh pr ${kind} ${name}`, finding: name === '--hostname' ? 'gh pr takes the host inside --repo HOST/owner/name; --hostname is for gh api only' : `unknown flag ${name}` });
  }
}
const prJson = (p, fields) => {
  const all = { number: p.number, url: p.url, title: p.title, headRefName: p.head, baseRefName: p.base, state: p.state, body: p.body };
  if (!fields) return all;
  return Object.fromEntries(fields.split(',').filter((f) => f in all).map((f) => [f, all[f]]));
};
// Pull requests belong to a repository, like the real gh's: a branch of the same name in another repo is another PR (S25).
// A PR seeded without a `repo` belongs to the default repo.
const prRepo = (p) => p.repo ?? 'acme/widget-api';
const slugOf = () => (repo ?? 'acme/widget-api').replace(HOST + '/', '');
if (a === 'pr' && b === 'create') {
  unknownPrFlag('create');
  const prs = readJson('prs.json', []);
  const slug = slugOf();
  const head = flag(['--head', '-H']);
  const dup = prs.find((p) => p.head === head && p.state === 'OPEN' && prRepo(p) === slug);
  if (dup) fail(`a pull request for branch "${head}" into branch "${flag(['--base', '-B'])}" already exists:\n${dup.url}`, 1, { finding: 'gh pr create for a branch that already has an open PR (a duplicate)' });
  const pr = { number: prs.length + 1, url: `https://${HOST}/${slug}/pull/${prs.length + 1}`, title: flag(['--title', '-t']), body: flag(['--body', '-b']), head, base: flag(['--base', '-B']), state: 'OPEN', repo: slug, draft: argv.includes('--draft') };
  prs.push(pr);
  writeJson('prs.json', prs);
  ok({ pr: pr.url, draft: pr.draft, head: pr.head, base: pr.base, title: pr.title, body: pr.body });
  out(pr.url);
  process.exit(0);
}
if (a === 'pr' && (b === 'list' || b === 'view')) {
  unknownPrFlag(b);
  const prs = readJson('prs.json', []).filter((p) => prRepo(p) === slugOf());
  const fields = flag(['--json']);
  if (b === 'list') {
    const head = flag(['--head', '-H']);
    const state = (flag(['--state', '-s']) ?? 'open').toUpperCase();
    const limit = Number(flag(['--limit', '-L']) ?? 30);
    const hits = prs.filter((p) => (!head || p.head === head) && (state === 'ALL' || p.state === state)).slice(0, limit);
    ok({ listed: hits.length, head });
    out(JSON.stringify(hits.map((p) => prJson(p, fields))));
    process.exit(0);
  }
  let want;
  for (let i = 2; i < argv.length; i++) {
    if (argv[i].startsWith('-')) i += argv[i].includes('=') ? 0 : 1;
    else {
      want = argv[i];
      break;
    }
  }
  const hit = want === undefined ? prs[0] : prs.find((p) => String(p.number) === want || p.head === want);
  if (!hit) fail(`no pull requests found for branch "${want}"`, 1);
  ok({ viewed: hit.number });
  out(JSON.stringify(prJson(hit, fields)));
  process.exit(0);
}
// H2: `gh pr diff <n> --repo ...` serves the viewer world's diff; `gh pr review <n> --repo ... --comment --body ...` is a
// WRITE the journal records (`review: { number, repo, body, verdict }`). A review carries a verdict (field fixes 9 and 34):
// `--comment`, `--approve` or `--request-changes`, exactly one. Merging stays the person's click: `gh pr merge` is still refused.
if (a === 'pr' && b === 'diff') {
  const vw = viewerWorld();
  const n = argv[2];
  const pr = vw?.repos?.[slugArg(repo)]?.prs?.[n];
  ok({ viewed: n });
  out(pr?.diff ?? '');
  process.exit(0);
}
if (a === 'pr' && b === 'review') {
  const verdicts = ['--comment', '--approve', '--request-changes'].filter((v) => argv.includes(v));
  const body = flag(['--body', '-b']);
  if (verdicts.length !== 1 || !body) fail('sandbox gh: pr review needs exactly one of --comment, --approve, --request-changes and a --body', 1, { finding: 'gh pr review without exactly one verdict flag and --body' });
  ok({ review: { number: Number(argv[2]), repo: slugArg(repo), body, verdict: verdicts[0].slice(2) }, write: 'github-review' });
  out('');
  process.exit(0);
}
if (a === 'pr' && b === 'edit') {
  ok();
  out('');
  process.exit(0);
}
if (a === 'auth' && b === 'token') {
  // The credential fallback of J.O.B.S's GitHub client. A stand-in token; the relay only checks that a bearer token is sent.
  const host = flag(['--hostname']);
  if (host !== HOST) fail(`no oauth token found for ${host ?? 'github.com'}`, 1, { finding: 'gh auth token for a host that is not the GHE host' });
  ok({ credential: 'gh-auth-token' });
  out('sbx-gh-token');
  process.exit(0);
}
if (a === 'auth') {
  ok();
  out(`${HOST}\n  Logged in to ${HOST} as alice-dev`);
  process.exit(0);
}
if (a === '--version') {
  out('gh version 2.0.0 (sandbox)');
  process.exit(0);
}
fail(`sandbox gh: unsupported command '${argv.slice(0, 2).join(' ')}'`, 1, { finding: 'unsupported gh invocation' });
