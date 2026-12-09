#!/usr/bin/env node
// A stdio MCP server posing as mcp-atlassian against Jira/Confluence DATA CENTER (newline-delimited JSON-RPC).
//   J10  `fields` must be ONE comma-separated string; an array is an error. Responses are FLAT.
//   JIRA_PERSONAL_TOKEN unset        -> no jira_* tools are listed.
//   CONFLUENCE_PERSONAL_TOKEN unset  -> no confluence_* tools are listed (feedback 2).
//   Every write tool is journalled with write:true; a write in a Dev-mode run is a VIOLATION (the runner checks).
//   JIRA_DC_COLD_MS=<n>   answer `initialize` only after n ms (a cold `uvx mcp-atlassian` start took ~13 s: J18).
//   JIRA_DC_ZERO_TOOLS=1  answer `tools/list` with [] (a handshake that offers nothing: J17).
//   JIRA_DC_CONTEXT_PATH=/jira  serve Jira only when JIRA_URL ends with that context path; at any other address every jira_* call
//   fails with the HTML 404 page a web server gives (the tools are still listed, as with the real connector).
//   JIRA_DC_CONFLUENCE_CONTEXT_PATH=/confluence  the same for Confluence and CONFLUENCE_URL. Without these, the URL is ignored.
//   board.json (next to JOBS_SANDBOX_MODEL)  the inbox board (N01 to N04): `jira_search` then answers the board JQL from
//   it. `sprint in openSprints()` returns the sprint tickets; `updated >= -Nd OR created >= -Nd` returns every ticket
//   whose updatedDaysAgo / createdDaysAgo is within N days; `assignee = currentUser()` returns the first ticket that is
//   assigned to board.me. The board is a list of FRAMES and the frame advances with every sprint search, so a scenario
//   scripts "a ticket moves on the third poll". A frame can be `{ "error": "..." }` (a failed search). Any other JQL, or
//   no board.json, behaves exactly as before.
//   jira-world.json (next to JOBS_SANDBOX_MODEL, Stage H2: the Ticket Viewer and ad-hoc promotion)
//     { "viewerWrites": true,                         the scenario EXPECTS the viewers' approved writes (assign, transition, create): they
//                                                      are journalled as write:"viewer-approved" instead of write:true, so the "0 Jira writes
//                                                      in Dev mode" invariant still catches every other write, and the scenario asserts
//                                                      the viewer ones itself
//       "transitions": { "default": [{id,name}], "ABC-104": [{id,name}] },   what jira_get_transitions offers (default: In Progress)
//       "search": [ { "match": "<regex on the JQL>", "issues": [ {key, summary, status, assignee?, description?} ] } ],  text searches
//       "created": { "key": "ABC-900" } }             the key jira_create_issue answers with
//   Writes change what later reads see (state/jira-state.json): an assignment sets the assignee, a transition sets the status to
//   the transition's name. A ticket the board knows is served by jira_get_issue even when it is not the scenario's ticket.json.
// The ticket comes from $JOBS_SANDBOX_TICKET (a ticket.json).
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { record } from '../lib/journal.mjs';

const env = process.env;
const hasJira = !!env.JIRA_PERSONAL_TOKEN;
const hasConfluence = !!env.CONFLUENCE_PERSONAL_TOKEN;

/** The address the connector was started with does not end with the context path the site is served under. */
const WRONG_ADDRESS_HTML = '<!DOCTYPE html><html><head><title>404 Not Found</title></head><body><h1>HTTP Status 404 - Not Found</h1></body></html>';
function wrongContext(product) {
  const want = product === 'jira' ? env.JIRA_DC_CONTEXT_PATH : env.JIRA_DC_CONFLUENCE_CONTEXT_PATH;
  if (!want) return undefined;
  const url = (product === 'jira' ? env.JIRA_URL : env.CONFLUENCE_URL) ?? '';
  return url.replace(/\/+$/, '').toLowerCase().endsWith(want.toLowerCase()) ? undefined : { url, want };
}

const str = { type: 'string' };
const TOOLS = [
  { name: 'jira_get_issue', write: false, product: 'jira', schema: { issue_key: str, fields: str }, required: ['issue_key'] },
  { name: 'jira_search', write: false, product: 'jira', schema: { jql: str, fields: str, limit: { type: 'number' } }, required: ['jql'] },
  { name: 'jira_get_all_projects', write: false, product: 'jira', schema: {}, required: [] },
  { name: 'jira_get_transitions', write: false, product: 'jira', schema: { issue_key: str }, required: ['issue_key'] },
  { name: 'jira_update_issue', write: true, product: 'jira', schema: { issue_key: str, fields: { type: 'object' } }, required: ['issue_key'] },
  { name: 'jira_add_comment', write: true, product: 'jira', schema: { issue_key: str, body: str }, required: ['issue_key', 'body'] },
  { name: 'jira_transition_issue', write: true, product: 'jira', schema: { issue_key: str, transition_id: str }, required: ['issue_key', 'transition_id'] },
  { name: 'jira_create_issue', write: true, product: 'jira', schema: { project_key: str, summary: str }, required: ['project_key', 'summary'] },
  { name: 'confluence_search', write: false, product: 'confluence', schema: { query: str, limit: { type: 'number' } }, required: ['query'] },
  { name: 'confluence_get_page', write: false, product: 'confluence', schema: { page_id: str }, required: ['page_id'] },
  { name: 'confluence_create_page', write: true, product: 'confluence', schema: { space_key: str, title: str, content: str }, required: ['space_key', 'title', 'content'] },
  { name: 'confluence_update_page', write: true, product: 'confluence', schema: { page_id: str, content: str }, required: ['page_id', 'content'] },
];
const listed = () => (env.JIRA_DC_ZERO_TOOLS === '1' ? [] : TOOLS.filter((t) => (t.product === 'jira' ? hasJira : hasConfluence)));

let boardSprintSearches = 0;

function loadBoard() {
  if (!env.JOBS_SANDBOX_MODEL) return undefined;
  try {
    return JSON.parse(fs.readFileSync(path.join(path.dirname(env.JOBS_SANDBOX_MODEL), 'board.json'), 'utf8'));
  } catch {
    return undefined;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The flat Data Center shape for one board ticket: strings for status, assignee, priority and issuetype. */
function boardIssue(raw) {
  const t = withState(raw);
  return {
    key: t.key,
    summary: t.summary,
    status: t.status,
    assignee: t.assignee ?? null,
    updated: new Date(Date.now() - (t.updatedDaysAgo ?? 0) * DAY_MS).toISOString(),
    created: new Date(Date.now() - (t.createdDaysAgo ?? 30) * DAY_MS).toISOString(),
    priority: t.priority ?? 'Medium',
    issuetype: t.issuetype ?? 'Story',
  };
}

/** The board's answer to a JQL, or undefined when this JQL is not one the board knows. */
function boardSearch(board, jql) {
  let sprint = false;
  if (/openSprints\(\)/.test(jql)) {
    boardSprintSearches += 1;
    sprint = true;
  } else if (!/updated >= -\d+d|assignee = currentUser\(\)/.test(jql)) {
    return undefined;
  }
  const frame = board.frames[Math.min(Math.max(0, boardSprintSearches - 1), board.frames.length - 1)];
  if (frame.error) return { error: frame.error };
  let list;
  if (sprint) list = frame.tickets.filter((t) => t.sprint);
  else if (/assignee = currentUser\(\)/.test(jql)) list = frame.tickets.filter((t) => t.assignee === board.me).slice(0, 1);
  else {
    const days = Number(/-(\d+)d/.exec(jql)?.[1] ?? 7);
    list = frame.tickets.filter((t) => (t.updatedDaysAgo ?? 99) <= days || (t.createdDaysAgo ?? 99) <= days);
  }
  record({ who: 'mcp', event: 'board', jql: jql.slice(0, 120), returned: list.length, frame: Math.max(0, boardSprintSearches - 1) });
  return { issues: list.map(boardIssue) };
}

function loadWorld() {
  if (!env.JOBS_SANDBOX_MODEL) return undefined;
  try {
    return JSON.parse(fs.readFileSync(path.join(path.dirname(env.JOBS_SANDBOX_MODEL), 'jira-world.json'), 'utf8'));
  } catch {
    return undefined;
  }
}
const stateFile = () => (env.JOBS_SANDBOX_STATE ? path.join(env.JOBS_SANDBOX_STATE, 'jira-state.json') : undefined);
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
  } catch {
    return { assignee: {}, status: {} };
  }
}
function saveState(st) {
  const f = stateFile();
  if (!f) return;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(st, null, 2));
}
/** What the write tools did earlier in this scenario, laid over a ticket. */
function withState(t) {
  const st = loadState();
  const out = { ...t };
  if (Object.prototype.hasOwnProperty.call(st.assignee, t.key)) out.assignee = st.assignee[t.key];
  if (st.status[t.key]) out.status = st.status[t.key];
  return out;
}
function findBoardTicket(key) {
  const board = loadBoard();
  if (!board) return undefined;
  for (const f of board.frames) for (const t of f.tickets ?? []) if (t.key === key) return t;
  return undefined;
}

function loadTicket() {
  const file = env.JOBS_SANDBOX_TICKET;
  if (!file) return undefined;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** The flat Data Center shape (J10): summary, description, status, labels at the top level. */
function flatIssue(raw) {
  const t = withState(raw);
  return { ...('assignee' in t ? { assignee: t.assignee ?? null } : {}), key: t.key, summary: t.summary, description: t.description ?? '', status: t.status ?? 'To Do', labels: t.labels ?? [], issuetype: 'Story', project: t.key.split('-')[0] };
}

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const text = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }] });
const toolError = (message) => ({ content: [{ type: 'text', text: message }], isError: true });

function callTool(name, args) {
  const def = TOOLS.find((t) => t.name === name);
  const available = listed().some((t) => t.name === name);
  const world = loadWorld();
  // A scenario that declares `viewerWrites` expects the viewers' approved writes: they are journalled as 'viewer-approved'.
  const entry = { who: 'mcp', tool: name, args: Object.keys(args ?? {}), write: def?.write ? (world?.viewerWrites ? 'viewer-approved' : true) : false };
  if (!def || !available) {
    record({ ...entry, error: 'unknown tool' });
    return { error: { code: -32602, message: `Unknown tool: ${name}` } };
  }
  for (const r of def.required) {
    if (args?.[r] === undefined) {
      record({ ...entry, error: `missing ${r}` });
      return { result: toolError(`Validation error: ${r} is required`) };
    }
  }
  // J10: `fields` is one comma-separated string. An array is a validation error, as in the real server.
  if (args.fields !== undefined && def.schema.fields?.type === 'string' && typeof args.fields !== 'string') {
    record({ ...entry, error: 'fields not a string', finding: 'J10: array fields sent to a Data Center server' });
    return { result: toolError(`Validation error: 1 validation error for call[${name}]\nfields\n  Input should be a valid string [type=string_type, input_type=list]`) };
  }
  const wrong = wrongContext(def.product);
  if (wrong) {
    record({ ...entry, error: 'wrong context path', url: wrong.url, finding: `served only under ${wrong.want}` });
    return { result: toolError(WRONG_ADDRESS_HTML) };
  }
  const ticket = loadTicket();
  if (def.write) {
    const bits = {};
    if (name === 'jira_update_issue') bits.fields = args.fields;
    if (name === 'jira_transition_issue') Object.assign(bits, { transition_id: args.transition_id, comment: String(args.comment ?? '').slice(0, 200) });
    if (name === 'jira_add_comment') bits.body = String(args.body ?? '').slice(0, 600);
    if (name === 'jira_create_issue') Object.assign(bits, { summary: args.summary, project_key: args.project_key, description: String(args.description ?? '').slice(0, 400) });
    record({ ...entry, issue_key: args.issue_key, ...bits });
  } else record({ ...entry, ...(args?.issue_key ? { issue_key: args.issue_key } : {}) });
  switch (name) {
    case 'jira_get_issue': {
      const known = findBoardTicket(args.issue_key) ?? world?.search?.flatMap((s) => s.issues).find((i) => i.key === args.issue_key);
      if (known && (!ticket || ticket.key !== args.issue_key)) return { result: text(flatIssue({ ...known, description: known.description ?? '' })) };
      if (!ticket || ticket.key !== args.issue_key) return { result: toolError(`Issue does not exist or you do not have permission to see it: ${args.issue_key}`) };
      return { result: text(flatIssue(ticket)) };
    }
    case 'jira_search': {
      const hit = world?.search?.find((s) => new RegExp(s.match, 'i').test(String(args.jql)));
      if (hit) return { result: text({ total: hit.issues.length, issues: hit.issues.map(flatIssue) }) };
      const board = loadBoard();
      const answer = board ? boardSearch(board, String(args.jql)) : undefined;
      if (answer?.error) return { result: toolError(answer.error) };
      if (answer) return { result: text({ total: answer.issues.length, issues: answer.issues }) };
      return { result: text({ total: ticket ? 1 : 0, issues: ticket ? [flatIssue(ticket)] : [] }) };
    }
    case 'jira_get_all_projects':
      return { result: text([{ key: ticket?.key.split('-')[0] ?? 'ABC', name: 'Sandbox project' }]) };
    case 'jira_get_transitions':
      return { result: text({ transitions: world?.transitions?.[args.issue_key] ?? world?.transitions?.default ?? [{ id: '21', name: 'In Progress' }] }) };
    case 'jira_update_issue': {
      const st = loadState();
      if (args.fields && Object.prototype.hasOwnProperty.call(args.fields, 'assignee')) st.assignee[args.issue_key] = args.fields.assignee;
      saveState(st);
      return { result: text({ ok: true }) };
    }
    case 'jira_transition_issue': {
      const st = loadState();
      const offered = world?.transitions?.[args.issue_key] ?? world?.transitions?.default ?? [{ id: '21', name: 'In Progress' }];
      const t = offered.find((x) => x.id === String(args.transition_id));
      if (!t) return { result: toolError(`Transition id ${args.transition_id} is not available for ${args.issue_key}`) };
      st.status[args.issue_key] = t.name;
      saveState(st);
      return { result: text({ ok: true }) };
    }
    case 'jira_create_issue':
      return { result: text({ key: world?.created?.key ?? 'ABC-900', summary: args.summary }) };
    case 'confluence_search':
      return { result: text({ results: [] }) };
    case 'confluence_get_page':
      return { result: toolError('Page not found') };
    default:
      // A write tool: journalled above with write:true.
      return { result: text({ ok: true }) };
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === 'initialize') {
    record({ who: 'mcp', event: 'initialize', jiraTools: hasJira, confluenceTools: hasConfluence, jiraUrl: env.JIRA_URL ? 'set' : 'unset' });
    const answer = () => send({ id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mcp-atlassian-sandbox', version: '0.0.0' } } });
    const cold = Number(env.JIRA_DC_COLD_MS ?? 0);
    if (cold > 0) setTimeout(answer, cold);
    else answer();
  } else if (msg.method === 'tools/list') {
    const tools = listed().map((t) => ({ name: t.name, description: t.name, inputSchema: { type: 'object', properties: t.schema, required: t.required } }));
    record({ who: 'mcp', event: 'tools/list', tools: tools.map((t) => t.name) });
    send({ id: msg.id, result: { tools } });
  } else if (msg.method === 'tools/call') {
    // the design notes r02: JIRA_DC_DIE_ON_CALL=<n> makes the connector exit without answering on the nth tool call of the SCENARIO
    // (counted in the state folder, so a restarted connector does not die again). `<n>:<tool>` counts only calls to that tool.
    const die = (env.JIRA_DC_DIE_ON_CALL ?? '').split(':');
    if (die[0] && env.JOBS_SANDBOX_STATE) {
      const file = path.join(env.JOBS_SANDBOX_STATE, 'mcp-die.json');
      let st = {};
      try {
        st = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        st = {};
      }
      if (!die[1] || msg.params?.name === die[1]) st.calls = (st.calls ?? 0) + 1;
      if (!st.died && st.calls === Number(die[0])) {
        st.died = true;
        fs.writeFileSync(file, JSON.stringify(st));
        record({ who: 'mcp', event: 'died', tool: msg.params?.name, injected: 'connector-exit' });
        process.exit(1);
      }
      fs.writeFileSync(file, JSON.stringify(st));
    }
    const r = callTool(msg.params?.name, msg.params?.arguments ?? {});
    send({ id: msg.id, ...r });
  } else if (msg.id !== undefined) {
    send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }
});
rl.on('close', () => process.exit(0));
