// `jobs confluence test|spaces|search|view|children|comments|attachments|research|create|update|comment [--json]`: the Confluence client of the
// extension (extension/src/confluence), reachable from a terminal, the way `jobs jira` wraps Jira and `jobs gh` wraps GitHub. It shares the client
// with the editor; nothing here starts the sidecar or a model. Output: ONE JSON object with --json (`{view: "confluence-<verb>", ...}`), a short
// readable line without it. Exit 0, or 1 with `{error, code}` (code: AUTH_FAILED | NOT_FOUND | VALIDATION | API_ERROR | NETWORK).
//
// READ-ONLY BY DEFAULT. create, update and comment are refused (exit 1, code VALIDATION, nothing sent) unless --allow-write is given. A write that
// is allowed carries the provenance marker ("Written by J.O.B.S - run cli-<time>"). There is no delete command, and the client cannot send one.
//
//   jobs confluence test                                                   (address, token, user, spaces)
//   jobs confluence spaces [--limit 200] [--json]
//   jobs confluence search "<CQL or words>" [--space K] [--limit 25] [--json]
//   jobs confluence view <id|url> [--format markdown|storage|text] [--json]
//   jobs confluence children <id|url> [--depth 1] [--json]
//   jobs confluence comments <id|url> [--json]
//   jobs confluence attachments <id|url> [--json]                          (lists; downloads nothing)
//   jobs confluence research <id|url>... | --query "<CQL or words>" [--space K] [--limit 5] [--json]   (pages as cited, fenced, safety-passed data)
//   jobs confluence create "<title>" --space K [--parent <id>] --file page.md --allow-write [--json]
//   jobs confluence update <id|url> --file page.md [--title "..."] [--expect-version N] --allow-write [--json]
//   jobs confluence comment <id|url> --file note.md --allow-write [--json]
// Settings: JOBS_CONFLUENCE_URL (or jobs.headless.confluenceUrl, or --url); token in JOBS_CONFLUENCE_PAT (Bearer, Data Center) or
// JOBS_CONFLUENCE_EMAIL + JOBS_CONFLUENCE_TOKEN (Basic, Cloud). Plain http is refused unless the host is localhost.

import * as fs from 'node:fs';
import { testConfluenceConnection } from '../../extension/src/confluence/connection.js';
import { confluenceErrorCode, ConfluenceValidationError } from '../../extension/src/confluence/errors.js';
import { createConfluenceClient } from '../../extension/src/confluence/factory.js';
import { researchPages, researchSearch } from '../../extension/src/confluence/research.js';
import type { ConfluenceFormat } from '../../extension/src/confluence/types.js';
import type { BehaviourResult } from './behaviours.js';
import { parseArgs } from './behaviours.js';
import type { HeadlessConfig } from './config.js';

export const isConfluenceVerb = (verb: string | undefined): boolean => verb === 'confluence';

export const CONFLUENCE_USAGE = `  confluence test                                                        (the address, the token, who you are, your spaces; read-only)
  confluence spaces     [--limit 200] [--json]                           (read-only)
  confluence search     "<CQL or words>" [--space K] [--limit 25] [--json]   (read-only)
  confluence view       <id|url> [--format markdown|storage|text] [--json]   (one page; read-only)
  confluence children   <id|url> [--depth 1] [--json]                    (read-only)
  confluence comments   <id|url> [--json]                                (read-only)
  confluence attachments <id|url> [--json]                               (lists only; read-only)
  confluence research   <id|url>... | --query "..." [--space K] [--limit 5] [--json]   (pages for citation; read-only)
  confluence create     "<title>" --space K [--parent id] --file page.md --allow-write   (a write)
  confluence update     <id|url> --file page.md [--title "..."] [--expect-version N] --allow-write   (a write)
  confluence comment    <id|url> --file note.md --allow-write            (a write)`;

const READS = ['test', 'spaces', 'search', 'view', 'children', 'comments', 'attachments', 'research'] as const;
const WRITES = ['create', 'update', 'comment'] as const;
const VERBS = [...READS, ...WRITES] as const;
const FORMATS = ['markdown', 'storage', 'text'] as const;

/** `--json` and `--allow-write` are switches: taken out first so they never swallow the word after them. */
function takeSwitch(argv: string[], name: string): { on: boolean; rest: string[] } {
  let on = false;
  const rest = argv.filter((a) => {
    if (a === name) {
      on = true;
      return false;
    }
    if (a === `${name}=false`) return false;
    if (a === `${name}=true`) {
      on = true;
      return false;
    }
    return true;
  });
  return { on, rest };
}

export async function runConfluence(verb: string | undefined, argv: string[], config: HeadlessConfig, env: NodeJS.ProcessEnv = process.env): Promise<BehaviourResult> {
  const j = takeSwitch(argv, '--json');
  const w = takeSwitch(j.rest, '--allow-write');
  const json = j.on;
  const allowWrite = w.on;
  const { flags, positionals } = parseArgs(w.rest);
  const fail = (message: string, code = 'VALIDATION'): BehaviourResult => ({ exitCode: 1, text: json ? JSON.stringify({ error: message, code }) : `error: ${message}` });
  if (!verb || !(VERBS as readonly string[]).includes(verb)) return fail(`unknown confluence command '${verb ?? ''}'. Use ${VERBS.join(', ')}.`);
  const settings = config as HeadlessConfig & { confluenceUrl?: string; confluenceSpaces?: string[] };
  const confluence = createConfluenceClient({
    env,
    url: () => flags.url ?? settings.confluenceUrl,
    allowWrite: () => allowWrite,
    proxySetting: () => env.JOBS_HTTP_PROXY,
    trace: (l) => console.error(l),
  });
  const out = (view: string, data: Record<string, unknown>, line: string): BehaviourResult => ({ exitCode: 0, text: json ? JSON.stringify({ view: `confluence-${view}`, ...data }) : line });
  const runId = `cli-${Date.now()}`;
  const ref = positionals[0] ?? '';
  const count = (n: number, flag: string | undefined, dflt: number): number => {
    const v = Number(flag ?? dflt);
    return Number.isFinite(v) && v > 0 ? Math.min(Math.trunc(v), n) : dflt;
  };
  const readFile = (): string | BehaviourResult => {
    if (!flags.file) return fail('Needs --file <path.md>: the Markdown to write.');
    try {
      return fs.readFileSync(flags.file, 'utf8');
    } catch {
      return fail(`cannot read --file ${flags.file}`);
    }
  };
  try {
    if ((WRITES as readonly string[]).includes(verb) && !allowWrite) {
      return fail('refused: Confluence is read-only by default. Writes need --allow-write. Nothing was sent.');
    }
    switch (verb) {
      case 'test': {
        const report = await testConfluenceConnection(confluence, (flags.space ? flags.space.split(',') : settings.confluenceSpaces ?? []).map((s) => s.trim()).filter(Boolean));
        return { exitCode: report.ok ? 0 : 1, text: json ? JSON.stringify({ view: 'confluence-test', ...report }) : report.steps.map((s) => `${s.ok ? 'OK    ' : 'FAILED'} ${s.label}: ${s.detail}`).join('\n') };
      }
      case 'spaces': {
        const spaces = await confluence.spaces(count(1000, flags.limit, 200));
        return out('spaces', { count: spaces.length, spaces }, spaces.map((s) => `${s.key}  ${s.name}`).join('\n') || 'no spaces');
      }
      case 'search': {
        const query = flags.cql ?? positionals.join(' ');
        if (!query.trim()) return fail('Needs a query: jobs confluence search "release plan" --space ABC (or a CQL query).');
        const results = await confluence.search({ query, ...(flags.space ? { space: flags.space } : {}), limit: count(200, flags.limit, 25) });
        return out('search', { query, count: results.length, results }, results.map((r) => `${r.id}  ${r.spaceKey}  ${r.title}`).join('\n') || 'no pages');
      }
      case 'view': {
        if (!ref) return fail('Needs a page id or address: jobs confluence view 12345.');
        const format = (flags.format ?? 'markdown') as ConfluenceFormat;
        if (!(FORMATS as readonly string[]).includes(format)) return fail(`--format must be one of ${FORMATS.join(', ')}.`);
        const p = await confluence.view(ref, format);
        return out('page', { ...p }, `${p.id}  ${p.spaceKey}  v${p.version}  ${p.title}\n\n${p.body}`);
      }
      case 'children': {
        if (!ref) return fail('Needs a page id or address.');
        const pages = await confluence.children(ref, count(5, flags.depth, 1));
        return out('children', { id: ref, count: pages.length, pages }, pages.map((p) => `${'  '.repeat((p.depth ?? 1) - 1)}${p.id}  ${p.title}`).join('\n') || 'no child pages');
      }
      case 'comments': {
        if (!ref) return fail('Needs a page id or address.');
        const comments = await confluence.comments(ref);
        return out('comments', { id: ref, count: comments.length, comments }, comments.map((c) => `${c.author}  ${c.created.slice(0, 10)}  ${c.body.trim().split('\n')[0]}`).join('\n') || 'no comments');
      }
      case 'attachments': {
        if (!ref) return fail('Needs a page id or address.');
        const attachments = await confluence.attachments(ref);
        return out('attachments', { id: ref, count: attachments.length, attachments }, attachments.map((a) => `${a.id}  ${a.mediaType}  ${a.size} B  ${a.title}`).join('\n') || 'no attachments');
      }
      case 'research': {
        const limit = count(20, flags.limit, 5);
        const r = flags.query
          ? await researchSearch(confluence, { query: flags.query, ...(flags.space ? { space: flags.space } : {}) }, { maxPages: limit })
          : positionals.length > 0
            ? await researchPages(confluence, positionals, { maxPages: limit })
            : undefined;
        if (!r) return fail('Needs page ids or addresses, or --query "...": jobs confluence research 12345 67890.');
        // Nothing could be read at all: that is a failure, with the first error's code.
        if (r.pages.length === 0 && r.errors.length > 0) return { exitCode: 1, text: json ? JSON.stringify({ error: r.errors[0]!.error, code: r.errors[0]!.code, errors: r.errors }) : `error: ${r.errors[0]!.error}` };
        return out('research', { count: r.pages.length, pages: r.pages, errors: r.errors }, r.pages.map((p) => p.citation).join('\n') || 'no pages');
      }
      case 'create': {
        const title = flags.title ?? ref;
        if (!title || !flags.space) return fail('Needs a title and --space K: jobs confluence create "Title" --space ABC --file page.md --allow-write.');
        const md = readFile();
        if (typeof md !== 'string') return md;
        const made = await confluence.create({ title, spaceKey: flags.space, markdown: md, ...(flags.parent ? { parentId: flags.parent } : {}) }, { runId });
        return out('create', { ...made, runId }, `created ${made.id}  ${made.title}  ${made.url}`);
      }
      case 'update': {
        if (!ref) return fail('Needs a page id or address.');
        const md = readFile();
        if (typeof md !== 'string') return md;
        const expected = flags['expect-version'] !== undefined ? Number(flags['expect-version']) : undefined;
        if (expected !== undefined && !Number.isInteger(expected)) return fail('--expect-version must be a whole number.');
        const done = await confluence.update(ref, { markdown: md, ...(flags.title ? { title: flags.title } : {}), ...(expected !== undefined ? { expectedVersion: expected } : {}) }, { runId });
        return out('update', { ...done, runId }, `updated ${done.id} to version ${done.version}`);
      }
      case 'comment': {
        if (!ref) return fail('Needs a page id or address.');
        const md = readFile();
        if (typeof md !== 'string') return md;
        const made = await confluence.comment(ref, md, { runId });
        return out('comment', { id: ref, commentId: made.id, runId }, `${ref} commented`);
      }
    }
    return fail(`unknown confluence command '${verb}'.`);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err), err instanceof ConfluenceValidationError ? 'VALIDATION' : confluenceErrorCode(err));
  }
}
