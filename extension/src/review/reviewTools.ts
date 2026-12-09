// The six READ-ONLY tool handlers the PR review session is given (the reserved `jobs_*` session tools of contract/catalogue.ts). One
// `SessionToolPort` over ONE kept worktree. Rules, each tested:
//   - everything goes through the CheckoutReader, so a path outside the worktree, a `..`, a link out of it, or `.git` is refused (the answer says so);
//   - output is capped (TOOL_OUT_MAX) and sanitised line by line (urls, e-mail addresses, token-shaped strings, absolute paths) before the model sees it;
//   - `jobs_runChecks` runs ONLY the repository's configured commands, through the F1a inspector (`runConfiguredChecks` -> `commandRefusal`), and only when the
//     context carries a `runChecks` port at all: the hardline `no-foreign-code-exec` (review/prSession.ts) decides that, and without the port the handler refuses.
// No write, no process API of its own, no network. `vscode`-free.

import type { SessionToolPort } from '../runner/session.js';
import { sanitizeSample } from '../resilience/report.js';
import type { ChecksRunResult } from '../devagent/pipeline/checks.js';
import { CheckoutReader } from './checkout.js';
import { calleeNames, declSource, functionBody } from './input.js';

export const TOOL_OUT_MAX = 2_800;
/** The tools this port handles: the six reserved session tools. The session is offered the capability grant's tools among these (and the runner's `jobs_submit`) and no other of the catalogue's. */
export const REVIEW_TOOL_IDS: readonly string[] = ['jobs_readFile', 'jobs_searchWorktree', 'jobs_callgraph', 'jobs_readTicket', 'jobs_readResearch', 'jobs_runChecks', 'jobs_submit'];
const DEFAULT_LINES = 120;
const MAX_LINES = 400;

export interface ReviewToolContext {
  /** The kept worktree (the only root). */
  reader: CheckoutReader;
  ticket(): Promise<string>;
  research(): Promise<string>;
  /** Runs the repository's configured checks in the worktree (the inspector runs inside). Absent: `jobs_runChecks` is refused (someone else's pull request). */
  runChecks?: () => Promise<ChecksRunResult>;
  /** What GitHub's CI says about the head, for a pull request whose code is not run here. */
  ci?: string;
}

const REFUSED = 'Refused:';

/** Sanitised and capped, line by line, so the lines and their indentation stay. */
export function cleanOutput(text: string, max = TOOL_OUT_MAX): string {
  const lines = text.split(/\r?\n/).map((l) => {
    const indent = /^\s*/.exec(l)![0].replace(/\t/g, '  ').slice(0, 12);
    return l.trim() === '' ? '' : `${indent}${sanitizeSample(l, 400)}`;
  });
  const out = lines.join('\n');
  return out.length <= max ? out : `${out.slice(0, max)}\n[shortened to ${max} characters: ask for a smaller range or a narrower search]`;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : d);
const objOf = (input: unknown): Record<string, unknown> => (input && typeof input === 'object' ? (input as Record<string, unknown>) : {});

export const REVIEW_TOOL_SCHEMAS: Readonly<Record<string, { description: string; inputSchema: Record<string, unknown> }>> = {
  jobs_readFile: { description: 'Read a file of the pull request worktree, numbered. Give startLine/endLine to page through a long file.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, startLine: { type: 'number' }, endLine: { type: 'number' } }, required: ['path'] } },
  jobs_searchWorktree: { description: 'Search the worktree (a regular expression, else plain text); lines come back as path:line: text. `glob` narrows the files.', inputSchema: { type: 'object', properties: { query: { type: 'string' }, glob: { type: 'string' } }, required: ['query'] } },
  jobs_callgraph: { description: 'The callers of a symbol, and the functions its body calls (with where each is declared). `file` names where the symbol is declared, when known.', inputSchema: { type: 'object', properties: { symbol: { type: 'string' }, file: { type: 'string' } }, required: ['symbol'] } },
};

export function reviewToolPort(ctx: ReviewToolContext): SessionToolPort {
  const readFile = async (input: unknown): Promise<string> => {
    const o = objOf(input);
    const v = await ctx.reader.view(str(o.path), 400_000);
    if (!v.ok) return `${REFUSED} ${v.reason}`;
    const lines = v.content.split(/\r?\n/);
    const from = Math.max(1, num(o.startLine, 1));
    const to = Math.min(lines.length, from + MAX_LINES - 1, num(o.endLine, from + DEFAULT_LINES - 1));
    if (from > lines.length) return `${v.path} has only ${lines.length} lines.`;
    const body = lines.slice(from - 1, to).map((l, i) => `${from + i}: ${l}`).join('\n');
    return cleanOutput(`${v.path} (lines ${from}-${to} of ${lines.length})\n${body}${to < lines.length ? `\n[more: call again with startLine ${to + 1}]` : ''}`);
  };

  const search = async (input: unknown): Promise<string> => {
    const o = objOf(input);
    const query = str(o.query).trim();
    if (!query) return `${REFUSED} an empty query`;
    const glob = str(o.glob).trim();
    const hits = await ctx.reader.grep(query, glob ? { glob } : {});
    return hits.length === 0 ? `No match for ${query}.` : cleanOutput(hits.join('\n'));
  };

  const callgraph = async (input: unknown): Promise<string> => {
    const o = objOf(input);
    const symbol = str(o.symbol).trim();
    if (!/^[A-Za-z_$][\w$]*$/.test(symbol)) return `${REFUSED} "${symbol.slice(0, 40)}" is not a symbol name`;
    const decl = new RegExp(declSource(symbol));
    const uses = (await ctx.reader.grep(`\\b${symbol.replace(/\$/g, '\\$')}\\b`)).filter((h) => !decl.test(h.replace(/^.+?:\d+: /, '')));
    let where = str(o.file).trim();
    let text: string | undefined;
    if (where) {
      const v = await ctx.reader.view(where, 400_000);
      if (!v.ok) return `${REFUSED} ${v.reason}`;
      text = v.content;
      where = v.path;
    } else {
      const found = (await ctx.reader.grep(declSource(symbol))).find((h) => /^(.+?):\d+: /.test(h));
      if (found) {
        where = /^(.+?):\d+: /.exec(found)![1]!;
        const v = await ctx.reader.view(where, 400_000);
        if (v.ok) text = v.content;
      }
    }
    const callers = uses.length ? uses.slice(0, 40).join('\n') : 'no caller found';
    let callees = 'its declaration was not found, so its callees are not listed';
    if (text !== undefined) {
      const body = functionBody(text, symbol);
      if (body === undefined) callees = `${symbol} is not declared in ${where}`;
      else {
        const rows: string[] = [];
        for (const n of calleeNames(body, symbol).slice(0, 30)) {
          const at = (await ctx.reader.grep(declSource(n)))[0];
          rows.push(at ? `${n}: declared at ${at.split(': ')[0]}` : `${n}: not declared in the worktree (library or builtin)`);
        }
        callees = rows.length ? rows.join('\n') : 'calls nothing';
      }
    }
    return cleanOutput(`Callers of ${symbol} (outside its declaration):\n${callers}\n\nCallees of ${symbol}${where ? ` (declared in ${where})` : ''}:\n${callees}`);
  };

  const runChecks = async (): Promise<string> => {
    if (!ctx.runChecks) return `${REFUSED} this session may not run the repository's checks. ${ctx.ci ? `GitHub CI says:\n${ctx.ci}` : 'Read the CI results from the integration section of the first message.'}`;
    const r = await ctx.runChecks();
    const parts = [r.ok ? 'Checks: passed' : 'Checks: FAILED', r.failure ? `${r.failure.label} \`${r.failure.command}\`:\n${r.failure.detail}` : r.text, r.summary.length ? `Passed: ${r.summary.join('; ')}` : '', r.skipped.length ? `Not run: ${r.skipped.join('; ')}` : ''];
    return cleanOutput(parts.filter(Boolean).join('\n'));
  };

  return {
    describe: (name) => REVIEW_TOOL_SCHEMAS[name],
    async invoke(name, input) {
      switch (name) {
        case 'jobs_readFile':
          return readFile(input);
        case 'jobs_searchWorktree':
          return search(input);
        case 'jobs_callgraph':
          return callgraph(input);
        case 'jobs_readTicket':
          return cleanOutput((await ctx.ticket()) || '(no ticket text)');
        case 'jobs_readResearch':
          return cleanOutput((await ctx.research()) || '(no research stored for this run)');
        case 'jobs_runChecks':
          return runChecks();
        default:
          return `${REFUSED} ${name} is not a review tool`;
      }
    },
  };
}
