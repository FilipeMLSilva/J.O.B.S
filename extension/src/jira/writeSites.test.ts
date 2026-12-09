// ONE Jira writer. A source-scanning test (type-aware, so a wrapper that merely shares a method name is not a false hit): no non-test module
// outside the funnel (jira/writeFunnel.ts) and the client itself calls a write method DECLARED on the Jira port or client. Every write goes through
// `jiraWrites(port)`. Both ways: the scanner is proven on planted text (it catches a bypass, it ignores a wrapper), then run over the real tree.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { JIRA_WRITE_METHODS } from './writeFunnel.js';

const EXT = join(__dirname, '..', '..');
const SRC = join(EXT, 'src');
const norm = (p: string): string => p.replace(/\\/g, '/');
/** The files allowed to call the port's write methods: the funnel, the client that implements them, and the in-memory fake that implements them. */
const ALLOWED = new Set(['jira/writeFunnel.ts', 'jira/client.ts', 'jira/fakeJira.ts']);
const DECLARED_IN = new Set(['jira/types.ts', 'jira/client.ts']);

export interface Bypass {
  file: string;
  line: number;
  method: string;
}

/** Every call of a Jira write method (declared on the port or client) in the given files of the program, except in the allowed files. */
export function findBypasses(program: ts.Program, rel: (f: string) => string | undefined, allowed: ReadonlySet<string> = ALLOWED): Bypass[] {
  const checker = program.getTypeChecker();
  const writes = new Set<string>(JIRA_WRITE_METHODS);
  const found: Bypass[] = [];
  for (const sf of program.getSourceFiles()) {
    const file = rel(sf.fileName);
    if (!file || file.endsWith('.test.ts') || allowed.has(file)) continue;
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const callee = n.expression;
        const name = ts.isPropertyAccessExpression(callee) ? callee.name : ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression) ? callee.argumentExpression : undefined;
        if (name && writes.has(name.text)) {
          const sym = checker.getSymbolAtLocation(name);
          const decl = sym?.declarations?.map((d) => rel(d.getSourceFile().fileName)).find((f) => f && DECLARED_IN.has(f));
          if (decl) found.push({ file, line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1, method: name.text });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return found;
}

function realProgram(): ts.Program {
  const cfgPath = join(EXT, 'tsconfig.json');
  const cfg = ts.getParsedCommandLineOfConfigFile(cfgPath, { noEmit: true }, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined });
  assert.ok(cfg, 'tsconfig.json parsed');
  const roots = cfg.fileNames.filter((f) => !f.endsWith('.test.ts'));
  return ts.createProgram({ rootNames: roots, options: { ...cfg.options, noEmit: true } });
}

const relOf = (f: string): string | undefined => {
  const n = norm(f);
  const base = norm(SRC) + '/';
  return n.startsWith(base) ? n.slice(base.length) : undefined;
};

test('the scanner sees what it must (control): a planted bypass is caught, a same-named wrapper is not', () => {
  // A tiny in-memory program: a fake `jira/types.ts` declaring the port, plus a bypass and a wrapper.
  const files: Record<string, string> = {
    '/v/jira/types.ts': 'export interface JiraPort { comment(k: string, t: string, w: { runId: string }): Promise<void>; moveToSprint?(s: number, k: string[], w: { runId: string }): Promise<void>; }',
    '/v/bypass.ts': "import type { JiraPort } from './jira/types'; export const f = (j: JiraPort) => j.comment('A-1', 'x', { runId: 'r' });",
    '/v/optional.ts': "import type { JiraPort } from './jira/types'; export const f = (j: JiraPort) => j.moveToSprint?.(1, ['A-1'], { runId: 'r' });",
    '/v/wrapper.ts': "export const g = (w: { comment(a: string): void }) => w.comment('approved');",
  };
  const host = ts.createCompilerHost({});
  const get = host.getSourceFile.bind(host);
  host.getSourceFile = (n, lang, ...r) => (files[norm(n)] !== undefined ? ts.createSourceFile(n, files[norm(n)]!, lang) : get(n, lang, ...r));
  host.fileExists = (n) => files[norm(n)] !== undefined || ts.sys.fileExists(n);
  host.directoryExists = (d) => norm(d).startsWith('/v') || ts.sys.directoryExists(d);
  host.readFile =(n) => files[norm(n)] ?? ts.sys.readFile(n);
  const program = ts.createProgram({ rootNames: ['/v/bypass.ts', '/v/optional.ts', '/v/wrapper.ts'], options: { noEmit: true, strict: true, moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }, host });
  const rel = (f: string): string | undefined => (norm(f).startsWith('/v/') ? norm(f).slice(3) : undefined);
  const hits = findBypasses(program, rel, new Set());
  assert.deepEqual(hits.map((h) => `${h.file}:${h.method}`).sort(), ['bypass.ts:comment', 'optional.ts:moveToSprint'], 'the bypass and the optional-call bypass are caught; the wrapper is not');
});

test('no non-test module outside the funnel calls a Jira write method: every write goes through jiraWrites(port)', { timeout: 240_000 }, () => {
  const program = realProgram();
  const seen = program.getSourceFiles().filter((f) => relOf(f.fileName)).length;
  assert.ok(seen > 500, `the scan saw the whole source tree (${seen} files)`);
  const hits = findBypasses(program, relOf);
  assert.deepEqual(hits.map((h) => `${h.file}:${h.line} .${h.method}()`), [], 'a Jira write bypasses the funnel; call it through jiraWrites(port) from jira/writeFunnel.ts');
});
