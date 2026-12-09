// `jobs jira search|view|transitions|move|assign|comment|create|worklog|test [--json]`: the Jira client of the extension (extension/src/jira),
// reachable from a terminal. It shares the client with the editor; nothing here starts the sidecar or a model. A WRITE (move, assign, comment,
// create, worklog) is what the person typed, so the command is the consent; it still carries the provenance marker ("Written by J.O.B.S - run cli-<time>").
// Output: ONE JSON object with --json, a short readable line without it. Exit 0, or 1 with `{error}`.
//
//   jobs jira test                                                  (address, token, user, project)
//   jobs jira search "<JQL>" [--fields a,b] [--max 50] [--json]
//   jobs jira view KEY-1 [--json]
//   jobs jira transitions KEY-1 [--json]
//   jobs jira move KEY-1 --to "In Progress" | --id 21 [--comment "text"] [--json]
//   jobs jira assign KEY-1 [--user alice] [--json]                  (no --user = yourself)
//   jobs jira comment KEY-1 --text "..." | --text-file path [--json]
//   jobs jira create --project ABC --summary "..." [--description "..."] [--type Story] [--json]
//   jobs jira worklog KEY-1 --time "1h 30m" [--comment "..."] [--started 2026-10-17T09:00:00Z] [--json]
// Settings: JOBS_JIRA_URL (or jobs.headless.jiraUrl, or --url), the token in JOBS_JIRA_PAT, JOBS_JIRA_USER for basic sign-in.

import * as fs from 'node:fs';
import { testJiraConnection } from '../../extension/src/jira/connection.js';
import { UnknownTransitionError } from '../../extension/src/jira/errors.js';
import { createJiraClient } from '../../extension/src/jira/factory.js';
import { readIssue } from '../../extension/src/live/issueShape.js';
import type { BehaviourResult } from './behaviours.js';
import { parseArgs } from './behaviours.js';
import type { HeadlessConfig } from './config.js';

export const isJiraVerb = (verb: string | undefined): boolean => verb === 'jira';

export const JIRA_USAGE = `  jira test                                                              (the address, the token, who you are, your project; read-only)
  jira search     "<JQL>" [--fields a,b] [--max 50] [--json]              (read-only)
  jira view       KEY-1 [--json]                                          (one ticket; read-only)
  jira transitions KEY-1 [--json]                                         (what the workflow offers now; read-only)
  jira move       KEY-1 --to "In Progress" | --id 21 [--comment "..."]    (a write: moves the ticket)
  jira assign     KEY-1 [--user alice]                                    (a write; no --user means yourself)
  jira comment    KEY-1 --text "..." | --text-file <path>                 (a write)
  jira create     --project ABC --summary "..." [--description "..."] [--type Story]   (a write)
  jira worklog    KEY-1 --time "1h 30m" [--comment "..."] [--started <ISO time>]      (a write)`;

const VERBS = ['test', 'search', 'view', 'transitions', 'move', 'assign', 'comment', 'create', 'worklog'] as const;
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

const name = (v: unknown): string | null => {
  if (typeof v === 'string') return v || null;
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  return text(o.displayName) || text(o.name) || null;
};

function brief(issue: Record<string, unknown>) {
  const f = (issue.fields && typeof issue.fields === 'object' ? issue.fields : {}) as Record<string, unknown>;
  const v = readIssue(issue);
  return { key: text(issue.key), summary: v.summary, status: v.status, assignee: name(f.assignee), url: text(issue.url) };
}

export async function runJira(verb: string | undefined, argv: string[], config: HeadlessConfig, env: NodeJS.ProcessEnv = process.env): Promise<BehaviourResult> {
  const { flags, positionals } = parseArgs(argv);
  const json = flags.json !== undefined && flags.json !== 'false';
  const fail = (message: string): BehaviourResult => ({ exitCode: 1, text: json ? JSON.stringify({ error: message }) : `error: ${message}` });
  if (!verb || !(VERBS as readonly string[]).includes(verb)) return fail(`unknown jira command '${verb ?? ''}'. Use ${VERBS.join(', ')}.`);
  const jira = createJiraClient({ env, url: () => flags.url ?? config.jiraUrl, proxySetting: () => env.JOBS_HTTP_PROXY, trace: (l) => console.error(l) });
  const out = (view: string, data: Record<string, unknown>, line: string): BehaviourResult => ({ exitCode: 0, text: json ? JSON.stringify({ view: `jira-${view}`, ...data }) : line });
  const key = positionals[0] ?? '';
  const runId = `cli-${Date.now()}`;
  try {
    switch (verb) {
      case 'test': {
        const report = await testJiraConnection(jira, flags.project ?? config.jiraProjectKey ?? '');
        return { exitCode: report.ok ? 0 : 1, text: json ? JSON.stringify({ view: 'jira-test', ...report }) : report.steps.map((s) => `${s.ok ? 'OK    ' : 'FAILED'} ${s.label}: ${s.detail}`).join('\n') };
      }
      case 'search': {
        const jql = flags.jql ?? positionals.join(' ');
        if (!jql.trim()) return fail('Needs a JQL query: jobs jira search "project = ABC AND status = Open".');
        const fields = (flags.fields ?? 'summary,status,assignee').split(',').map((f) => f.trim()).filter(Boolean);
        const max = Number(flags.max ?? 50);
        const issues = (await jira.searchAll({ jql, fields }, Number.isFinite(max) && max > 0 ? max : 50)).map(brief);
        return out('search', { jql, count: issues.length, issues }, issues.map((i) => `${i.key}  ${i.status}  ${i.summary}`).join('\n') || 'no tickets');
      }
      case 'view': {
        if (!key) return fail('Needs a ticket key: jobs jira view ABC-123.');
        const issue = await jira.issue(key);
        const f = issue.fields as Record<string, unknown>;
        const v = readIssue(issue);
        return out('issue', { ...brief(issue), description: v.description, labels: v.labels, priority: name(f.priority), issuetype: name(f.issuetype), reporter: name(f.reporter) }, `${key}  ${v.status}  ${v.summary}`);
      }
      case 'transitions': {
        if (!key) return fail('Needs a ticket key.');
        const transitions = await jira.transitions(key);
        return out('transitions', { key, transitions }, transitions.map((t) => `${t.id}  ${t.name}${t.to ? ` -> ${t.to}` : ''}`).join('\n') || 'none offered');
      }
      case 'move': {
        if (!key) return fail('Needs a ticket key.');
        const to = flags.id ? { id: flags.id } : flags.to ? { name: flags.to } : undefined;
        if (!to) return fail('Needs --to "<transition name>" or --id <transition id>. See: jobs jira transitions KEY.');
        try {
          const moved = await jira.transition(key, to, { runId, ...(flags.comment ? { comment: flags.comment } : {}) });
          return out('move', { key, transition: moved, runId }, `${key} moved: ${moved.name}`);
        } catch (err) {
          if (err instanceof UnknownTransitionError) return { exitCode: 1, text: json ? JSON.stringify({ error: err.message, available: err.available }) : `error: ${err.message}` };
          throw err;
        }
      }
      case 'assign': {
        if (!key) return fail('Needs a ticket key.');
        const user = flags.user ?? (await jira.myself()).name;
        await jira.assign(key, user, { runId });
        return out('assign', { key, assignee: user, runId }, `${key} assigned to ${user}`);
      }
      case 'comment': {
        if (!key) return fail('Needs a ticket key.');
        const body = flags['text-file'] ? fs.readFileSync(flags['text-file'], 'utf8') : flags.text;
        if (!body?.trim()) return fail('Needs --text "..." or --text-file <path>.');
        await jira.comment(key, body, { runId });
        return out('comment', { key, runId }, `${key} commented`);
      }
      case 'create': {
        const project = flags.project ?? config.jiraProjectKey;
        if (!project || !flags.summary) return fail('Needs --project ABC and --summary "...".');
        const made = await jira.create({ projectKey: project, summary: flags.summary, description: flags.description ?? '', ...(flags.type ? { issueType: flags.type } : {}) }, { runId });
        return out('create', { ...made, runId }, `created ${made.key}`);
      }
      case 'worklog': {
        if (!key || !flags.time) return fail('Needs a ticket key and --time "1h 30m".');
        await jira.worklog(key, { timeSpent: flags.time, comment: flags.comment ?? '', ...(flags.started ? { started: flags.started } : {}) }, { runId });
        return out('worklog', { key, timeSpent: flags.time, runId }, `${key} worklog ${flags.time}`);
      }
    }
    return fail(`unknown jira command '${verb}'.`);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}
