// Exactly ONE path creates Jira issues. A source-scanning test (both ways): no non-test module but `jira/createIssue.ts` calls `JiraPort.create`,
// and no module but the Jira client POSTs to `/issue`; the retired pre-2.3 create path (createEngine, storyWriter, createPanel) is gone; the callers that
// remain (the Dev hand-off's ticket, the PO cockpit's Create) both reach it, and the PO one only through the one approval-gated writer.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';

const SRC = join(__dirname, '..', '..');
const code = (t: string): string => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

/**
 * A call of the Jira port's create: `.create({ projectKey: ... })` (a spread may come first). The wrappers that sit above it take other arguments (the viewers'
 * `create(approved, input, runId)`, the ad-hoc ticket port's `create(work)`) and are not it.
 */
export const callsJiraCreate = (text: string): boolean => /\.create\s*\(\s*\{\s*(?:\.\.\.[\w.]+\s*,\s*)*projectKey\s*[:,}]/.test(code(text));
/** A POST to the create-issue endpoint of Jira's REST API. */
export const postsToIssueEndpoint = (text: string): boolean => /['"`]POST['"`]\s*,\s*(?:`|'|")\/issue(?:`|'|")/.test(code(text));

function sources(dir = SRC): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')) out.push({ file: relative(SRC, p).replace(/\\/g, '/'), text: readFileSync(p, 'utf8') });
  }
  return out;
}

test('the scanner sees what it must (control): a planted second creator is caught, and the one real caller is found', () => {
  assert.equal(callsJiraCreate('const made = await this.jira.create({ projectKey: "X", summary: "s" }, write);'), true);
  assert.equal(callsJiraCreate('await jira.create({ ...base, projectKey, summary }, { runId });'), true);
  assert.equal(callsJiraCreate('await this.deps.jira.create(approval, { projectKey, summary }, runId);'), false, 'a wrapper above the port is not the port');
  assert.equal(callsJiraCreate('// await jira.create(x)\nconst a = 1;'), false, 'a comment is not a call');
  assert.equal(callsJiraCreate('jira.createComponent(project, name, write);'), false, 'a component is not a ticket');
  assert.equal(postsToIssueEndpoint("await this.call('POST', '/issue', body, { write: true })"), true);
  assert.equal(postsToIssueEndpoint("await this.call('POST', `/issue/${k}/comment`, body)"), false);
  assert.equal(callsJiraCreate(readFileSync(join(SRC, 'jira', 'createIssue.ts'), 'utf8')), true);
  assert.equal(postsToIssueEndpoint(readFileSync(join(SRC, 'jira', 'client.ts'), 'utf8')), true);
});

test('exactly ONE module creates issues: only jira/createIssue.ts calls JiraPort.create, only the Jira client posts to /issue', () => {
  const all = sources();
  assert.ok(all.length > 500, 'the scan saw the whole source tree');
  const callers = all.filter((s) => callsJiraCreate(s.text)).map((s) => s.file);
  assert.deepEqual(callers.filter((f) => f !== 'jira/fakeJira.ts'), ['jira/createIssue.ts'], 'a second module creates issues; route it through jira/createIssue.ts');
  const posters = all.filter((s) => postsToIssueEndpoint(s.text)).map((s) => s.file);
  assert.deepEqual(posters, ['jira/client.ts']);
});

test('the pre-2.3 create path is retired: no createEngine, storyWriter or createPanel, and nothing imports them', () => {
  for (const f of ['po/createEngine.ts', 'po/storyWriter.ts', 'po/createPanel.ts']) assert.equal(existsSync(join(SRC, f)), false, f);
  for (const s of sources()) assert.doesNotMatch(code(s.text), /createEngine|storyWriter|createPanel|JiraStoryWriter|CreateEngine/, s.file);
});

test('both remaining callers reach the one creator, and the PO cockpit reaches Jira only through the approval-gated writer', () => {
  const read = (f: string): string => code(readFileSync(join(SRC, f), 'utf8'));
  assert.match(read('viewers/jira.ts'), /createIssue\(/, 'the Dev hand-off ticket');
  assert.match(read('po/actions/jiraWriter.ts'), /createIssue\(/, 'the PO writer');
  // no PO module besides the writer talks to the Jira port's writes (create, edit, comment, transition, fields)
  const poWriters = sources()
    .filter((s) => s.file.startsWith('po/') && s.file !== 'po/actions/jiraWriter.ts' && s.file !== 'po/actions/jiraReactions.ts' && !s.file.endsWith('fakes.ts')) // jiraReactions.ts is the reaction port the writer's `reaction` op calls
    .filter((s) => /\bjira\.(create|editIssue|comment|transition|assign|updateFields|createComponent|addReaction)\s*\(/.test(code(s.text)))
    .map((s) => s.file);
  assert.deepEqual(poWriters, [], 'a PO module writes to Jira outside the one writer');
});
