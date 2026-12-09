// D3 guard: fails when a Jira/Confluence (or tracker) write path exists in
// extension/src that does not route through the provenance marker. It scans
// source, so a new write site cannot be added unmarked without this going red.
//
// A site counts as marked when its file imports from the provenance module and
// uses markWrite / ProvenanceMcpCaller / provenanceMarker. Sites that still
// need the one-line hookup are listed in KNOWN_UNHOOKED with the reason; the
// list is reported on every run so it cannot be forgotten, and the owner of
// the file deletes the entry when hooking it up.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';

const SRC = join(__dirname, '..');

/** Patterns that mean "this file writes to a tracker". */
const WRITE_PATTERNS: { kind: string; re: RegExp }[] = [
  { kind: 'gh issue/pr write', re: /['"](issue|pr)['"]\s*,\s*['"](create|comment|edit|close|reopen|review)['"]/ },
  { kind: 'confluence MCP write', re: /['"`]confluence_(create|update|add|edit|transition|delete|link|assign|remove|move|upload)\w*['"`]/ },
  { kind: 'raw REST write', re: /\/rest\/api\/[^'"`\s]*['"`][^)]*method:\s*['"](POST|PUT|PATCH|DELETE)['"]/ },
];
const ROUTE_IMPORT = /from\s+['"](\.\.\/)+provenance\/[^'"]*['"]|from\s+['"]\.\.?\/provenance[^'"]*['"]/;
const ROUTE_USE = /\b(markWrite|ProvenanceMcpCaller|provenanceMarker)\b/;

/** posix path (relative to extension/src) -> why it is not hooked up yet. */
const KNOWN_UNHOOKED: Record<string, string> = {};

/** Permission lists name write commands without performing them. */
const NOT_A_CALL_SITE = new Set(['live/allowList.ts']);

/** posix path -> why the write carries no text, so there is nothing to mark. Reported on every run, like KNOWN_UNHOOKED. */
const NO_TEXT_WRITES: Record<string, string> = {
  'github/reviewRequest.ts': '2.2.3: re-request review (`gh pr edit --add-reviewer`): only who is asked, no text',
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === 'node_modules' || name === 'provenance') continue;
      walk(p, out);
    } else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.d.ts') && !/fakePorts\.ts$/.test(p)) {
      out.push(p);
    }
  }
  return out;
}

interface Site {
  file: string;
  kind: string;
  marked: boolean;
}

function findSites(): Site[] {
  const sites: Site[] = [];
  for (const file of walk(SRC)) {
    const text = readFileSync(file, 'utf8');
    const marked = ROUTE_IMPORT.test(text) && ROUTE_USE.test(text);
    for (const { kind, re } of WRITE_PATTERNS) {
      if (re.test(text)) {
        const rel = relative(SRC, file).split(sep).join('/');
        if (!NOT_A_CALL_SITE.has(rel)) sites.push({ file: rel, kind, marked });
      }
    }
  }
  return sites;
}

test('every Jira/Confluence write path routes through the provenance marker', () => {
  const sites = findSites();
  const unmarked = sites.filter((s) => !s.marked);
  const unexplained = unmarked.filter((s) => !(s.file in KNOWN_UNHOOKED) && !(s.file in NO_TEXT_WRITES));
  console.log(`provenance guard: ${sites.length - unmarked.length}/${sites.length} write sites marked`);
  for (const s of sites) {
    const note = s.marked ? 'marked' : s.file in KNOWN_UNHOOKED ? `UNMARKED (known): ${KNOWN_UNHOOKED[s.file]}` : s.file in NO_TEXT_WRITES ? `NO TEXT: ${NO_TEXT_WRITES[s.file]}` : 'UNMARKED';
    console.log(`  ${s.file} [${s.kind}] ${note}`);
  }
  assert.deepEqual(
    unexplained.map((s) => `${s.file} [${s.kind}]`),
    [],
    'write path(s) that do not route through extension/src/provenance (markWrite / ProvenanceMcpCaller)',
  );
});

test('the guard itself detects an unmarked write (self-check)', () => {
  const sample = "runner.run('gh', ['issue', 'create', '--body', body])";
  assert.ok(WRITE_PATTERNS.some((p) => p.re.test(sample)));
  assert.ok(WRITE_PATTERNS.some((p) => p.re.test("callTool('confluence_add_comment', {})")));
  assert.ok(!WRITE_PATTERNS.some((p) => p.re.test("callTool('confluence_get_page', {})")));
  assert.ok(WRITE_PATTERNS.some((p) => p.re.test("http.request({ url: base + '/rest/api/2/issue', method: 'POST' })")), 'a raw REST write is caught');
});
