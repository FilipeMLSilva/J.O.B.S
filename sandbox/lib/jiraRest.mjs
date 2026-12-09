// A loopback HTTP stand-in for Jira Data Center's REST API v2, for the sandbox.
//
// J.O.B.S's own Jira client talks REST to the configured address. In the sandbox there is no such server, so the runner starts this one on
// 127.0.0.1 and points the client at it (JOBS_JIRA_URL, JOBS_JIRA_PAT). It serves the SAME scenario files the MCP stand-in
// (`servers/jira-dc.mjs`) serves, in the nested REST shape, and journals every call:
//   ticket.json     $JOBS_SANDBOX_TICKET: the scenario's ticket
//   board.json      next to $JOBS_SANDBOX_MODEL: the inbox board as FRAMES; the frame advances with every sprint search
//   jira-world.json next to $JOBS_SANDBOX_MODEL: { viewerWrites, transitions: {default, KEY}, search: [{match, issues}], created: {key} }
//                   `research: { KEY: { comments, links, subtasks, attachments } }` (stage R): what the issue GET answers under `comment`,
//                   `issuelinks`, `subtasks` and `attachment` (when `fields=` names them, or no `fields=` is given), plus the attachment bytes at
//                   `/secure/attachment/<id>/<name>` (Bearer too). `{{FAKE_GH_TOKEN}}` in a text is expanded at serve time to a token-shaped fake,
//                   so no secret-shaped literal sits in a scenario file. `jobsWritten: true` on a comment adds the J.O.B.S marker.
//   state           $JOBS_SANDBOX_STATE/jira-state.json: what the writes did (assignee, status, comments, descriptions, worklogs, created)
// Auth: `Authorization: Bearer <JOBS_JIRA_PAT>` (else 401), as on a real server with a personal access token.
// Fault knobs (environment of the scenario):
//   JIRA_REST_CONTEXT_PATH=/jira   serve only under that path; anywhere else the HTML 404 page a web server gives
//   JIRA_REST_HTML=1               every call answers with a login web page (a proxy / SSO page)
//   JIRA_REST_EXPIRED=1            every call is a 401 (expired or revoked token)
//   JIRA_REST_CAPTCHA=1            a 401 with the CAPTCHA header
//   JIRA_REST_TEXT_SEARCH=1        a search answers 200 with plain text, not JSON (the field case)
//   JIRA_REST_429=<n>              the nth call and later answer 429 with Retry-After 60
//   JIRA_REST_DELAY_MS=<n>         every answer waits n ms (a slow server)
//   JIRA_REST_502_ON_CALL=<n>      the nth call answers 502 once (a transient fault; the client repeats a read, never a write)
//   JIRA_REST_NO_AC_FIELD=1        /field has no "Acceptance Criteria" custom field
//   JIRA_REST_AC_NOT_ON_SCREEN=1   POST /issue with a customfield_* answers 400 "cannot be set. It is not on the appropriate screen" and creates nothing
//   JIRA_REST_OMIT_TRANSITION=<name>  the transitions list leaves that transition out
//   JIRA_REST_USER=<login>         what /myself answers (default sandbox.user)
// A write is journalled `write: true`, or `write: "viewer-approved"` when jira-world.json says `viewerWrites` (the scenario expects the
// viewers' approved writes), so the "0 Jira writes in Dev mode" invariant still catches every other write.
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { record } from './journal.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const HTML_404 = '<!DOCTYPE html><html><head><title>404 Not Found</title></head><body><h1>HTTP Status 404 - Not Found</h1></body></html>';
const HTML_LOGIN = '<!DOCTYPE html><html><head><title>Sign in</title></head><body><form>Single sign-on</form></body></html>';
const AC_FIELD = { id: 'customfield_10201', name: 'Acceptance Criteria', custom: true, schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea' } };

/** The fake secret, assembled here so no scenario file carries a token-shaped literal. */
const expand = (s) => String(s ?? '').replaceAll('{{FAKE_GH_TOKEN}}', `ghp_${'a'.repeat(36)}`);
const MARKER_WIKI = '\n\n----\n_Written by J.O.B.S \u2014 run sbx-research_';

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};

export async function startJiraRest(env = process.env, opts = {}) {
  const pat = env.JOBS_JIRA_PAT ?? env.JOBS_SANDBOX_PAT ?? 'sbx-jira-token';
  const context = (env.JIRA_REST_CONTEXT_PATH ?? '').replace(/\/+$/, '');
  const scenarioDir = env.JOBS_SANDBOX_MODEL ? path.dirname(env.JOBS_SANDBOX_MODEL) : undefined;
  const world = () => (scenarioDir ? readJson(path.join(scenarioDir, 'jira-world.json')) : undefined);
  const board = () => (scenarioDir ? readJson(path.join(scenarioDir, 'board.json')) : undefined);
  const ticket = () => (env.JOBS_SANDBOX_TICKET ? readJson(env.JOBS_SANDBOX_TICKET) : undefined);
  const stateFile = () => (env.JOBS_SANDBOX_STATE ? path.join(env.JOBS_SANDBOX_STATE, 'jira-state.json') : undefined);
  const loadState = () => {
    const s = (stateFile() && readJson(stateFile())) || {};
    return { assignee: {}, status: {}, comments: {}, descriptions: {}, summaries: {}, worklogs: {}, created: [], ...s };
  };
  const saveState = (st) => {
    const f = stateFile();
    if (!f) return;
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(st, null, 2));
  };
  let sprintSearches = 0;
  let calls = 0;
  let baseUrl = '';

  const withState = (t) => {
    const st = loadState();
    const out = { ...t };
    if (Object.prototype.hasOwnProperty.call(st.assignee, t.key)) out.assignee = st.assignee[t.key];
    if (st.status[t.key]) out.status = st.status[t.key];
    if (st.descriptions[t.key] !== undefined) out.description = st.descriptions[t.key];
    if (st.summaries[t.key] !== undefined) out.summary = st.summaries[t.key];
    return out;
  };
  const priorityId = (name) => {
    const i = (world()?.priorities ?? ['Highest', 'High', 'Medium', 'Low', 'Lowest']).indexOf(name);
    return i >= 0 ? { id: String(i + 1) } : {};
  };
  const named = (v) => (v == null ? null : { name: v, displayName: v });
  /** One scenario ticket in the nested Data Center REST shape. */
  const restIssue = (raw) => {
    const t = withState(raw);
    return {
      id: String(10000 + Number(String(t.key).split('-')[1] ?? 0)),
      key: t.key,
      self: `${baseUrl}/rest/api/2/issue/${t.key}`,
      fields: {
        summary: t.summary,
        description: t.description ?? '',
        status: { name: t.status ?? 'To Do', statusCategory: { key: /done|closed|resolved/i.test(t.status ?? '') ? 'done' : /progress|review|develop|testing/i.test(t.status ?? '') ? 'indeterminate' : 'new' } },
        assignee: named(t.assignee),
        reporter: named(t.reporter ?? 'sandbox.reporter'),
        labels: t.labels ?? [],
        components: (t.components ?? []).map((n) => ({ name: n })),
        issuetype: { name: t.issuetype ?? 'Story' },
        priority: t.priority === null ? null : { ...priorityId(t.priority ?? 'Medium'), name: t.priority ?? 'Medium' },
        project: { key: String(t.key).split('-')[0] },
        updated: new Date(Date.now() - (t.updatedDaysAgo ?? 0) * DAY_MS).toISOString(),
        created: new Date(Date.now() - (t.createdDaysAgo ?? 30) * DAY_MS).toISOString(),
        ...(t.acceptance !== undefined ? { [AC_FIELD.id]: t.acceptance } : {}),
      },
    };
  };
  /** The research fields of one ticket in the nested REST shape; {} when the world file has none for it. */
  const researchFields = (key, wanted) => {
    const r = world()?.research?.[key];
    if (!r) return {};
    const want = (f) => !wanted || wanted.includes(f);
    const out = {};
    if (want('comment')) {
      const comments = (r.comments ?? []).map((c, i) => ({ id: String(7000 + i), author: { name: String(c.author ?? 'someone').toLowerCase(), displayName: c.author ?? 'Someone' }, created: c.created ?? '2026-10-10T09:00:00.000+0000', body: expand(c.body) + (c.jobsWritten ? MARKER_WIKI : '') }));
      out.comment = { comments, total: comments.length, startAt: 0, maxResults: comments.length };
    }
    if (want('issuelinks')) {
      out.issuelinks = (r.links ?? []).map((l, i) => {
        const other = { key: l.key, fields: { summary: l.summary ?? '', status: { name: l.status ?? 'To Do' } } };
        const type = { name: l.type ?? 'Relates', inward: l.inward ?? 'relates to', outward: l.outward ?? 'relates to' };
        return { id: String(8000 + i), type, ...(l.direction === 'inward' ? { inwardIssue: other } : { outwardIssue: other }) };
      });
    }
    if (want('subtasks')) out.subtasks = (r.subtasks ?? []).map((s) => ({ key: s.key, fields: { summary: s.summary ?? '', status: { name: s.status ?? 'To Do' } } }));
    if (want('attachment')) {
      out.attachment = (r.attachments ?? []).map((a) => ({ id: String(a.id), filename: a.filename, mimeType: a.mimeType, size: a.size ?? attachmentBytes(a).length, content: `${baseUrl}/secure/attachment/${a.id}/${encodeURIComponent(a.filename)}` }));
    }
    return out;
  };
  const attachmentBytes = (a) => (a.base64 !== undefined ? Buffer.from(a.base64, 'base64') : Buffer.from(expand(a.content), 'utf8'));
  const findAttachment = (id) => Object.values(world()?.research ?? {}).flatMap((r) => r.attachments ?? []).find((a) => String(a.id) === String(id));
  const knownTicket = (key) => {
    const tk = ticket();
    if (tk?.key === key) return tk;
    const b = board();
    for (const f of b?.frames ?? []) for (const t of f.tickets ?? []) if (t.key === key) return t;
    return world()?.search?.flatMap((s) => s.issues).find((i) => i.key === key);
  };
  const transitionsFor = (key) => {
    const offered = world()?.transitions?.[key] ?? world()?.transitions?.default ?? [{ id: '21', name: 'In Progress' }];
    return offered.filter((t) => t.name !== env.JIRA_REST_OMIT_TRANSITION);
  };
  const boardSearch = (jql) => {
    const b = board();
    if (!b) return undefined;
    let sprint = false;
    if (/openSprints\(\)/.test(jql)) {
      sprintSearches += 1;
      sprint = true;
    } else if (!/updated >= -\d+d|assignee = currentUser\(\)|statusCategory != Done/.test(jql)) return undefined;
    const frame = b.frames[Math.min(Math.max(0, sprintSearches - 1), b.frames.length - 1)];
    if (frame.error) return { error: frame.error };
    let list;
    if (sprint) list = frame.tickets.filter((t) => t.sprint);
    else if (/assignee = currentUser\(\)/.test(jql)) list = frame.tickets.filter((t) => t.assignee === b.me).slice(0, 1);
    // The open tickets of the project, however long ago they moved (the cockpit's board read; `created >= -7d` stays the "new" feed below).
    else if (/statusCategory != Done/.test(jql) && !/-\d+d/.test(jql)) list = frame.tickets.filter((t) => !/done|closed|resolved/i.test(t.status ?? ''));
    else {
      const days = Number(/-(\d+)d/.exec(jql)?.[1] ?? 7);
      list = frame.tickets.filter((t) => (t.updatedDaysAgo ?? 99) <= days || (t.createdDaysAgo ?? 99) <= days);
    }
    record({ who: 'jira-rest', event: 'board', jql: jql.slice(0, 120), returned: list.length, frame: Math.max(0, sprintSearches - 1) }, env);
    return { issues: list };
  };

  const reply = (res, status, body, headers = {}) => {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, text === '' ? headers : { 'content-type': typeof body === 'string' ? 'text/html;charset=UTF-8' : 'application/json;charset=UTF-8', ...headers });
    res.end(status === 204 ? undefined : text);
  };

  const handle = (req, res, raw) => {
    calls += 1;
    const url = new URL(req.url, 'http://x');
    const method = req.method ?? 'GET';
    let pathname = url.pathname;
    const entry = { who: 'jira-rest', method, path: pathname };
    if (context) {
      if (!pathname.toLowerCase().startsWith(`${context.toLowerCase()}/`) || !/^\/(rest|secure\/attachment)\//i.test(pathname.slice(context.length))) {
        record({ ...entry, error: 'wrong context path', finding: `served only under ${context}` }, env);
        return reply(res, 404, HTML_404);
      }
      pathname = pathname.slice(context.length);
    }
    if (env.JIRA_REST_HTML === '1') {
      record({ ...entry, error: 'html page' }, env);
      return reply(res, 200, HTML_LOGIN);
    }
    const auth = String(req.headers.authorization ?? '');
    if (env.JIRA_REST_CAPTCHA === '1') {
      record({ ...entry, error: 'captcha' }, env);
      return reply(res, 401, { errorMessages: ['Authentication denied'] }, { 'x-authentication-denied-reason': 'CAPTCHA_CHALLENGE; login-url=http://x/login.jsp' });
    }
    if (env.JIRA_REST_EXPIRED === '1' || auth !== `Bearer ${pat}`) {
      record({ ...entry, error: 'unauthorized', hadBearer: /^Bearer \S+/.test(auth) }, env);
      return reply(res, 401, { errorMessages: ['You are not authenticated. Authentication required to perform this operation.'] });
    }
    if (env.JIRA_REST_429 && calls >= Number(env.JIRA_REST_429)) {
      record({ ...entry, error: 'rate limited' }, env);
      return reply(res, 429, { errorMessages: ['Rate limit exceeded'] }, { 'retry-after': '60' });
    }
    if (env.JIRA_REST_502_ON_CALL && calls === Number(env.JIRA_REST_502_ON_CALL)) {
      record({ ...entry, event: 'injected', status: 502, injected: 'transient-502' }, env);
      return reply(res, 502, { errorMessages: ['Bad Gateway'] });
    }
    const p = pathname.replace(/^\/rest\/api\/2/, '');
    let am;
    if (method === 'POST' && pathname === '/rest/agile/1.0/backlog/issue') {
      // Jira Software takes issues out of their sprint, back to the backlog. Journalled as a write; the state remembers it.
      let issues = [];
      try {
        issues = JSON.parse(raw || '{}').issues ?? [];
      } catch {
        issues = [];
      }
      record({ ...entry, write: world()?.viewerWrites ? 'viewer-approved' : true, agile: 'backlog', issues: issues.join(',') }, env);
      return reply(res, 204, '');
    }
    if (method === 'GET' && (am = /^\/secure\/attachment\/(\d+)\/[^/]+$/.exec(pathname))) {
      const a = findAttachment(am[1]);
      record({ ...entry, write: false, attachment_id: am[1] }, env);
      if (!a) return reply(res, 404, { errorMessages: ['The attachment does not exist.'], errors: {} });
      const bytes = attachmentBytes(a);
      res.writeHead(200, { 'content-type': a.mimeType ?? 'application/octet-stream', 'content-length': bytes.length });
      return res.end(bytes);
    }
    const viewer = world()?.viewerWrites ? 'viewer-approved' : true;
    let body = {};
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = {};
      }
    }
    const journalWrite = (extra) => record({ ...entry, write: viewer, ...extra }, env);
    const journalRead = (extra = {}) => record({ ...entry, write: false, ...extra }, env);
    let m;
    if (method === 'GET' && p === '/serverInfo') {
      journalRead();
      return reply(res, 200, { version: '9.12.1', versionNumbers: [9, 12, 1], deploymentType: 'Server', baseUrl });
    }
    if (method === 'GET' && p === '/myself') {
      journalRead();
      const me = board()?.me;
      const login = env.JIRA_REST_USER ?? me ?? 'sandbox.user';
      return reply(res, 200, { name: login, key: login, displayName: me ?? 'Sandbox User', emailAddress: `${login}@example.test`, timeZone: 'UTC' });
    }
    if (method === 'GET' && p === '/project') {
      journalRead();
      return reply(res, 200, [{ key: String(ticket()?.key ?? 'ABC-1').split('-')[0], name: 'Sandbox project', id: '10000' }]);
    }
    if (method === 'GET' && p === '/field') {
      journalRead();
      return reply(res, 200, [{ id: 'summary', name: 'Summary', custom: false, schema: { type: 'string' } }, { id: 'description', name: 'Description', custom: false, schema: { type: 'string' } }, ...(env.JIRA_REST_NO_AC_FIELD === '1' ? [] : [AC_FIELD])]);
    }
    if (method === 'GET' && p === '/priority') {
      journalRead();
      // A Data Center scheme in its own order, highest first. A scenario world can set its own list (`priorities`), e.g. a custom 3-level scheme.
      const scheme = world()?.priorities ?? ['Highest', 'High', 'Medium', 'Low', 'Lowest'];
      return reply(res, 200, scheme.map((name, i) => ({ id: String(i + 1), name, self: `${baseUrl}/rest/api/2/priority/${i + 1}` })));
    }
    if ((method === 'GET' || method === 'POST') && p === '/search') {
      const jql = String((method === 'GET' ? url.searchParams.get('jql') : body.jql) ?? '');
      const startAt = Number((method === 'GET' ? url.searchParams.get('startAt') : body.startAt) ?? 0);
      const maxResults = Number((method === 'GET' ? url.searchParams.get('maxResults') : body.maxResults) ?? 50);
      journalRead({ jql: jql.slice(0, 160) });
      if (env.JIRA_REST_TEXT_SEARCH === '1') return reply(res, 200, 'Search is temporarily unavailable', { 'content-type': 'application/json' });
      const hit = world()?.search?.find((s) => new RegExp(s.match, 'i').test(jql));
      let list;
      if (hit) list = hit.issues;
      else {
        const answer = boardSearch(jql);
        if (answer?.error) return reply(res, 400, { errorMessages: [answer.error], errors: {} });
        list = answer ? answer.issues : ticket() ? [ticket()] : [];
      }
      const page = list.slice(startAt, startAt + maxResults).map(restIssue);
      return reply(res, 200, { startAt, maxResults, total: list.length, issues: page });
    }
    if ((m = /^\/issue\/([A-Z][A-Z0-9_]*-\d+)$/i.exec(p))) {
      const key = m[1].toUpperCase();
      if (method === 'GET') {
        journalRead({ issue_key: key });
        const known = knownTicket(key);
        if (!known) return reply(res, 404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'], errors: {} });
        const wanted = url.searchParams.get('fields')?.split(',').map((f) => f.trim()).filter(Boolean);
        const base = restIssue(known);
        // `expand=changelog` answers the scenario world's `changelog` (the histories, oldest first).
        const changelog = (url.searchParams.get('expand') ?? '').includes('changelog') ? { changelog: { histories: world()?.changelog?.[key] ?? [] } } : {};
        return reply(res, 200, { ...base, ...changelog, fields: { ...base.fields, ...researchFields(key, wanted) } });
      }
      if (method === 'PUT') {
        const set = (f) => body.update?.[f]?.[0]?.set ?? body.fields?.[f];
        const description = set('description');
        const summary = set('summary');
        journalWrite({ issue_key: key, description: description === undefined ? undefined : String(description).slice(0, 400), summary });
        const st = loadState();
        if (description !== undefined) st.descriptions[key] = description;
        if (summary !== undefined) st.summaries[key] = summary;
        saveState(st);
        return reply(res, 204, '');
      }
    }
    if ((m = /^\/issue\/([A-Z][A-Z0-9_]*-\d+)\/transitions$/i.exec(p))) {
      const key = m[1].toUpperCase();
      if (method === 'GET') {
        journalRead({ issue_key: key });
        return reply(res, 200, { expand: 'transitions', transitions: transitionsFor(key).map((t) => ({ id: t.id, name: t.name, to: { name: t.to ?? t.name } })) });
      }
      if (method === 'POST') {
        const id = String(body.transition?.id ?? '');
        const comment = body.update?.comment?.[0]?.add?.body ?? '';
        journalWrite({ issue_key: key, transition_id: id, comment: String(comment).slice(0, 200) });
        const t = transitionsFor(key).find((x) => String(x.id) === id);
        if (!t) return reply(res, 400, { errorMessages: [`Transition id ${id} is not valid for ${key}`], errors: {} });
        const st = loadState();
        st.status[key] = t.to ?? t.name;
        if (comment) (st.comments[key] ??= []).push(String(comment));
        saveState(st);
        return reply(res, 204, '');
      }
    }
    if ((m = /^\/issue\/([A-Z][A-Z0-9_]*-\d+)\/assignee$/i.exec(p)) && method === 'PUT') {
      const key = m[1].toUpperCase();
      journalWrite({ issue_key: key, assignee: body.name });
      const st = loadState();
      st.assignee[key] = body.name;
      saveState(st);
      return reply(res, 204, '');
    }
    // The client reads a ticket's newest comments before posting (a comment is posted once): the ones the writes here left.
    if ((m = /^\/issue\/([A-Z][A-Z0-9_]*-\d+)\/comment$/i.exec(p)) && method === 'GET') {
      const posted = (loadState().comments[m[1].toUpperCase()] ?? []).map((b, i) => ({ id: String(1000 + i), body: b }));
      return reply(res, 200, { comments: posted, total: posted.length, startAt: 0, maxResults: posted.length });
    }
    if ((m = /^\/issue\/([A-Z][A-Z0-9_]*-\d+)\/comment$/i.exec(p)) && method === 'POST') {
      const key = m[1].toUpperCase();
      journalWrite({ issue_key: key, body: String(body.body ?? '').slice(0, 600) });
      const st = loadState();
      (st.comments[key] ??= []).push(String(body.body ?? ''));
      saveState(st);
      return reply(res, 201, { id: String(1000 + (st.comments[key]?.length ?? 0)), body: body.body });
    }
    if ((m = /^\/issue\/([A-Z][A-Z0-9_]*-\d+)\/worklog$/i.exec(p)) && method === 'POST') {
      const key = m[1].toUpperCase();
      journalWrite({ issue_key: key, timeSpent: body.timeSpent, started: body.started, comment: String(body.comment ?? '').slice(0, 200) });
      const st = loadState();
      (st.worklogs[key] ??= []).push({ timeSpent: body.timeSpent, started: body.started, comment: body.comment });
      saveState(st);
      return reply(res, 201, { id: '5000', timeSpent: body.timeSpent });
    }
    if (method === 'POST' && p === '/issue') {
      const f = body.fields ?? {};
      const custom = Object.keys(f).filter((k) => /^customfield_\d+$/.test(k));
      const ac = f[AC_FIELD.id];
      if (env.JIRA_REST_AC_NOT_ON_SCREEN === '1' && custom.length > 0) {
        // A 400 on the create screen. Nothing is created; the journal line says it was refused.
        journalWrite({ write: 'refused', summary: f.summary, project_key: f.project?.key, refused: 400, custom_fields: custom.join(',') });
        return reply(res, 400, { errorMessages: [], errors: { [custom[0]]: `Field '${custom[0]}' cannot be set. It is not on the appropriate screen, or unknown.` } });
      }
      journalWrite({ summary: f.summary, project_key: f.project?.key, issuetype: f.issuetype?.name, description: String(f.description ?? '').slice(0, 400), ...(ac !== undefined ? { acceptance_criteria: String(ac).slice(0, 400) } : {}) });
      const key = world()?.created?.key ?? 'ABC-900';
      const st = loadState();
      st.created.push({ key, summary: f.summary, description: f.description, ...(ac !== undefined ? { acceptanceCriteria: ac } : {}) });
      saveState(st);
      return reply(res, 201, { id: '12345', key, self: `${baseUrl}/rest/api/2/issue/12345` });
    }
    record({ ...entry, error: 'unknown endpoint' }, env);
    return reply(res, 404, { errorMessages: [`No such endpoint: ${method} ${p}`], errors: {} });
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const run = () => {
        try {
          handle(req, res, Buffer.concat(chunks).toString('utf8'));
        } catch (err) {
          reply(res, 500, { errorMessages: [String(err?.message ?? err)] });
        }
      };
      const delay = Number(env.JIRA_REST_DELAY_MS ?? 0);
      if (delay > 0) setTimeout(run, delay);
      else run();
    });
  });
  await new Promise((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  const port = server.address().port;
  baseUrl = `http://127.0.0.1:${port}${context}`;
  return {
    url: baseUrl,
    pat,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
