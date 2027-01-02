// B3: the agent roster is stripped. M2: the Self-Reviewer agent is merged into J.O.B.S Review (self mode); the Self-Review STEP is unchanged code.
// M4: Dev and PO are front doors: no agent file carries pipeline-conducting instructions, PO has no AWS tools, Dev never runs aws or ServiceNow in the terminal.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { HIDDEN_AGENTS } from '../../src/chats/agents';

const root = path.join(__dirname, '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');
const agentFiles = (): string[] => fs.readdirSync(path.join(root, 'agents')).filter((f) => f.endsWith('.agent.md')).sort();
const front = (t: string): string => /^---\r?\n([\s\S]*?)\r?\n---/.exec(t)?.[1] ?? '';
const agentsOf = (t: string): string[] => [...(/^agents:\s*\[(.*)\]/m.exec(front(t))?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]!);
const toolsOf = (t: string): string[] => [...(/^tools:\s*\[(.*)\]/m.exec(front(t))?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]!);

test('M2: the Self-Reviewer agent is gone from the files, the manifest, the hidden list and every agents: list', () => {
  assert.equal(fs.existsSync(path.join(root, 'agents', 'jobs-self-reviewer.agent.md')), false);
  assert.ok(!HIDDEN_AGENTS.includes('J.O.B.S Self-Reviewer'));
  assert.doesNotMatch(read('package.json'), /jobs-self-reviewer/);
  for (const f of agentFiles()) assert.ok(!agentsOf(read(`agents/${f}`)).includes('J.O.B.S Self-Reviewer'), `${f} does not list the Self-Reviewer`);
  assert.match(read('agents/jobs-dev.agent.md'), /J\.O\.B\.S Review \(self mode\)/, 'Dev names Review (self mode) where it named the self-reviewer');
});

// + Testing (the Testing step's agent)
test('roster: exactly nine agent files (Dev, PO, Planner, Researcher, Developer, Review, Configuration, Testing, Flow)', () => {
  assert.deepEqual(agentFiles(), ['jobs-configuration.agent.md', 'jobs-dev.agent.md', 'jobs-developer.agent.md', 'jobs-flow.agent.md', 'jobs-planner.agent.md', 'jobs-po.agent.md', 'jobs-researcher.agent.md', 'jobs-review.agent.md', 'jobs-testing.agent.md']);
});

/** Phrases taken from the text removed from jobs-dev.agent.md in B3 M4: they conduct the pipeline instead of starting it. Short and explicit on purpose. */
export const CONDUCTING_PHRASES: readonly string[] = [
  'Show a question exactly as it is given',
  'call `jobsStartPipeline` again with the same ticket key to keep following',
  'Before EACH commit you make by hand',
  'Plan before editing, keep changes small, run the repo\'s tests before saying a change is done',
];

test('M4: no agent file contains pipeline-conducting instructions', () => {
  for (const f of agentFiles()) {
    const text = read(`agents/${f}`).replace(/\r\n/g, '\n');
    for (const p of CONDUCTING_PHRASES) assert.ok(!text.includes(p), `${f} must not contain: ${p}`);
  }
});

test('M4: the scan is two-way: it would catch the old text', () => {
  const old = 'The pipeline runs in this chat. Show a question exactly as it is given, in full';
  assert.ok(CONDUCTING_PHRASES.some((p) => old.includes(p)));
});

test('M4: Dev keeps every Copilot ability (no tools: line, no edit restriction) and never runs aws or ServiceNow in the terminal', () => {
  const dev = read('agents/jobs-dev.agent.md');
  assert.equal(/^tools:/m.test(front(dev)), false, 'no tools: restriction on Dev');
  assert.match(dev, /Dev never runs `aws` or ServiceNow commands in the terminal; it uses the J\.O\.B\.S tools\./);
  assert.match(dev, /jobsStartPipeline/, 'ticket work still starts through the J.O.B.S tools');
  assert.match(dev, /promote/i, 'the promote-to-pipeline path stays');
});

test('M4: PO is read-only on AWS and ITSM: no AWS tool, no live write, no Analyst', () => {
  const po = toolsOf(read('agents/jobs-po.agent.md'));
  for (const t of ['jobsAwsWhoAmI', 'jobsAwsRun', 'jobsAwsLogs', 'jobsAwsWrite', 'jobsAskAnalyst', 'jobsItsmComment', 'jobsItsmWorkNote', 'jobsItsmAssign', 'jobsItsmSetState', 'jobsItsmResolve']) assert.ok(!po.includes(t), `PO does not list ${t}`);
  assert.ok(po.includes('jobsItsmRead'), 'PO still reads ITSM');
});

/** B8c M6: the Developer file is the Developer SLOT's instructions: one call, edits plus actions[], never a commit, never a tool run. Phrases of the removed pre-slot duties. */
export const DEVELOPER_OLD_DUTIES: readonly string[] = [
  'call `jobsUpdateDocs`',
  "run the repo's tests before you say it is done",
  'Before EACH commit you make',
  'call `jobsHandoffContext` with it',
  'Check your own change.',
  'jobsSyncPipeline` right after',
];

test('B8c M6: the Developer file describes the slot (single call, edits plus actions[], never commits or pushes, never runs a tool, follows the playbook, one loop through Self-Review)', () => {
  const text = read('agents/jobs-developer.agent.md').replace(/\r\n/g, '\n');
  const body = text.replace(/^---[\s\S]*?\n---\n/, '');
  for (const re of [/\*\*Single call\.\*\*/, /`edits`/, /`actions`/, /`createRef`/, /\{"path", "delete": true\}/, /Never\*\* commit, push, open a pull request/, /never run a tool yourself|run anything from here/, /playbook fields/, /only loop/, /Self-Review/]) assert.match(body, re);
  for (const p of DEVELOPER_OLD_DUTIES) assert.ok(!body.includes(p), `the Developer file must not contain the old duty: ${p}`);
});

test('B8c M6: the Developer scan is two-way: it would catch the old file', () => {
  const old = "Before EACH commit you make, call `jobsUpdateDocs` with the worktree's absolute path";
  assert.ok(DEVELOPER_OLD_DUTIES.some((p) => old.includes(p)));
  assert.ok(DEVELOPER_OLD_DUTIES.some((p) => "run the repo's tests before you say it is done.".includes(p)));
});
