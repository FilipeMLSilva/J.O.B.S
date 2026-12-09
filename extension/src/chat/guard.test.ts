// E8 static checks: `chat/**` reaches no write path, names only read-only sidecar methods,
// and the participant is declared in package.json.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { COMMANDS } from './core.js';

const WRITE_PATHS: [string, RegExp][] = [
  ['markWrite', /markWrite/],
  ['ProvenanceMcpCaller', /ProvenanceMcpCaller/],
  ['gh pr review', /gh\s+pr\s+review|'pr',\s*'review'/],
  ['gh pr create', /gh\s+pr\s+create|'pr',\s*'create'/],
  ['gh issue create', /gh\s+issue\s+create|'issue',\s*'create'/],
  ['git push', /git\s+push|'push'/],
  ['git commit', /git\s+commit|'commit'/],
  ['GhReviewPoster', /GhReviewPoster/],
  ['approved-review posting', /review\/authorized|review\/posted|postApproved/],
  ['Jira/Confluence write', /createJiraIssue|editJiraIssue|addCommentToJiraIssue|createConfluence|updateConfluence|addWorklog|po\/createApprove|po\/createBeginWrite/],
  ['process spawn', /child_process|execFile|spawn\(|NodeCommandRunner|GuardedRunner/],
  ['file write', /writeFile|appendFile|createWriteStream|\bunlink|\brmSync|\bfs\.rm\b|\bmkdir|\brename\(|applyEdit|workspace\.fs/],
  ['decision answer', /decision\/answer|decision\/answerBatch/],
  ['mode switch', /mode\/set/],
  ['kill switch change', /control\/stopAll|control\/start/],
];

/** Every sidecar method `chat/**` names is read-only, except `budget/record`, which only appends a counted request to the spend log. (The mode and kill-switch reads sit in lmtools/core.ts.) */
const READ_ONLY_METHODS = new Set(['plan/list', 'budget/status', 'budget/record', 'briefing/build', 'control/status', 'mode/get']);

const sources = (): string[] => readdirSync(pathToFileURL(__dirname + '/')).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
const strip = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');

test('static: no chat implementation file reaches a write path', () => {
  const files = sources();
  assert.ok(files.includes('core.ts') && files.includes('register.ts'));
  for (const f of files) {
    const text = strip(readFileSync(join(__dirname, f), 'utf8'));
    for (const [name, re] of WRITE_PATHS) assert.ok(!re.test(text), `${f} reaches a write path: ${name}`);
  }
});

test('static: chat names only read-only sidecar methods', () => {
  for (const f of sources()) {
    const text = strip(readFileSync(join(__dirname, f), 'utf8'));
    for (const m of text.matchAll(/'([a-z]+\/[A-Za-z]+)'/g)) assert.ok(READ_ONLY_METHODS.has(m[1]!), `${f} names sidecar method ${m[1]}`);
  }
});

test('static: chat runs only commands that exist, and only the E1 tools by name', () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
    contributes: { commands: { command: string }[]; languageModelTools: { name: string }[]; chatParticipants: { id: string; name: string; commands: { name: string; description: string }[] }[] };
  };
  const declared = new Set(pkg.contributes.commands.map((c) => c.command));
  const toolNames = new Set(pkg.contributes.languageModelTools.map((t) => t.name));
  for (const f of sources()) {
    const text = strip(readFileSync(join(__dirname, f), 'utf8'));
    for (const m of text.matchAll(/'(jobs\.[A-Za-z]+)'/g)) assert.ok(declared.has(m[1]!) || m[1] === 'jobs.chat' || m[1] === 'jobs.svg', `${f} runs undeclared command ${m[1]}`);
    for (const m of text.matchAll(/'(jobs_[A-Za-z]+)'/g)) assert.ok(toolNames.has(m[1]!), `${f} names unknown tool ${m[1]}`);
  }
  // the participant is declared with exactly the handled slash commands
  const p = pkg.contributes.chatParticipants.find((x) => x.id === 'jobs.chat');
  assert.ok(p, 'chatParticipants declares jobs.chat');
  assert.equal(p.name, 'jobs');
  assert.deepEqual(p.commands.map((c) => c.name), COMMANDS.map((c) => c.name));
  for (const c of p.commands) assert.ok(c.description.length > 5, c.name);
});
