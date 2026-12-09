// Item 9: the handoff report template reads like a next-session report, and the parser still reads its six keys.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import '../testEnv.js';
import { DEFAULT_BRIEF_TEMPLATE, DEFAULT_TEMPLATES, reportShape } from './brief.js';
import { DEFAULT_REPORT_TEMPLATE, entryText, parseReport } from './report.js';

const root = join(__dirname, '..', '..', '..');
const norm = (s: string): string => s.replace(/\r\n/g, '\n').replace(/\n+$/, '');

test('the template names the six keys, once each, as the first six lines and in the old order', () => {
  const lines = DEFAULT_REPORT_TEMPLATE.split('\n');
  assert.deepEqual(lines.slice(0, 6).map((l) => l.split(':')[0]), ['STATUS', 'MILESTONE', 'SUMMARY', 'OUTPUTS', 'OPEN', 'NEXT']);
  for (const key of ['STATUS', 'MILESTONE', 'SUMMARY', 'OUTPUTS', 'OPEN', 'NEXT']) {
    assert.equal(lines.filter((l) => l.startsWith(`${key}:`)).length, 1, key);
  }
});

test('the template is written for the next session: what was done, what it waits on, the exact next step to start from cold', () => {
  assert.match(DEFAULT_REPORT_TEMPLATE, /SUMMARY: what was done and what changed, as the top of a next-session report; at most \{\{REPORT_CAP\}\} characters in all/);
  assert.match(DEFAULT_REPORT_TEMPLATE, /OUTPUTS: the links, one per line: files, pull requests, drafts, traces, each with its path or URL/);
  assert.match(DEFAULT_REPORT_TEMPLATE, /OPEN: what this waits on \(a decision, a person, a check\)/);
  assert.match(DEFAULT_REPORT_TEMPLATE, /NEXT: the exact next step, one line, written so the next session can start from it cold/);
  assert.match(DEFAULT_REPORT_TEMPLATE, /Do not paste diffs, logs or transcripts into the report/);
  assert.doesNotMatch(DEFAULT_REPORT_TEMPLATE, /master/i, 'the master chat is retired');
});

test('the placeholders are exactly REPORT_CAP, TICKET and ROLE, and the rendered shape fills them', () => {
  assert.deepEqual([...new Set(DEFAULT_REPORT_TEMPLATE.match(/\{\{[A-Z_]+\}\}/g))].sort(), ['{{REPORT_CAP}}', '{{ROLE}}', '{{TICKET}}']);
  const shape = reportShape(DEFAULT_TEMPLATES, 'reviewer', 'PR-12');
  assert.doesNotMatch(shape, /\{\{/);
  assert.match(shape, /at most 900 characters in all/);
  assert.match(shape, /Ticket PR-12, role reviewer\./);
});

test('the TS template and the Rust prompt file are the same text (the sidecar serves the file, the built-in copy is the fallback)', () => {
  const file = readFileSync(join(root, 'jobs-expose', 'prompts', 'handoff-report.txt'), 'utf8');
  assert.equal(norm(file), norm(DEFAULT_REPORT_TEMPLATE));
});

test('the brief wording changed with it: handed over by an @jobs chat, and the TS brief equals the Rust brief', () => {
  const file = readFileSync(join(root, 'jobs-expose', 'prompts', 'handoff-brief.txt'), 'utf8');
  assert.equal(norm(file), norm(DEFAULT_BRIEF_TEMPLATE));
  assert.match(DEFAULT_BRIEF_TEMPLATE, /handed one piece of work by an @jobs chat/);
  assert.doesNotMatch(DEFAULT_BRIEF_TEMPLATE, /master/i);
});

test('parseReport still reads all six keys from a report written in the new shape', () => {
  const text = [
    'STATUS: blocked',
    'MILESTONE: review drafted',
    'SUMMARY: Read the diff of #12. Two of three criteria are met.',
    '  The third needs a decision.',
    'OUTPUTS:',
    '- draft: /t/review.md',
    '- trace: /t/trace.json',
    'OPEN:',
    '- whether retries are capped',
    'NEXT: ask Rita about the cap, then post the review from /t/review.md',
  ].join('\n');
  const r = parseReport(text)!;
  assert.ok(r);
  assert.equal(r.status, 'blocked');
  assert.equal(r.milestone, 'review drafted');
  assert.equal(r.summary, 'Read the diff of #12. Two of three criteria are met. The third needs a decision.');
  assert.deepEqual(r.outputs, ['draft: /t/review.md', 'trace: /t/trace.json']);
  assert.deepEqual(r.open, ['whether retries are capped']);
  assert.equal(r.next, 'ask Rita about the cap, then post the review from /t/review.md');
  assert.equal(r.shaped, true);
});

test('parseReport: keys are case-insensitive, "none" lists are empty, a missing key is empty, and no STATUS line is not a report', () => {
  const r = parseReport('status: DONE\nmilestone: m\nsummary: s\noutputs: none\nopen: None.\n')!;
  assert.deepEqual([r.status, r.outputs, r.open, r.next], ['done', [], [], '']);
  assert.equal(parseReport('SUMMARY: only a summary\nNEXT: later'), undefined);
  assert.equal(parseReport('STATUS: maybe'), undefined);
});

test('the entry shows the status, milestone, summary, outputs, open and the next step (so the next session can start cold)', () => {
  const r = parseReport('STATUS: done\nMILESTONE: tests green\nSUMMARY: Added the retry.\nOUTPUTS:\n- pr: #12\nOPEN: none\nNEXT: request a review')!;
  assert.equal(entryText(r), 'DONE at "tests green": Added the retry. Outputs: pr: #12. Next: request a review');
});
