// Names and text on the TypeScript side: commit subjects and PR titles built from ticket titles with Unicode, emoji, RTL,
// regexp-replacement characters, very long text or nothing at all; lower-case keys in, upper-case keys out.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_COMMIT_MESSAGE, headlineOf, renderCommitMessage } from '../../src/devagent/pipeline/messages';
import { renderPrBody, renderPrTitle } from '../../src/devagent/pipeline/publish';

const hasLoneSurrogate = (s: string): boolean => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

test('a lower-case key goes in, an upper-case key comes out (commit subject and PR title)', () => {
  assert.equal(renderCommitMessage(DEFAULT_COMMIT_MESSAGE, 'abc-101', 'Add a limiter'), 'ABC-101 Add a limiter');
  assert.equal(renderPrTitle('', 'abc-101', 'Add a limiter'), '[ABC-101] - Add a limiter');
  assert.equal(renderCommitMessage('{ticket}: {headline}', 'ABC-101', 'x'), 'abc-101: x');
});

test('an empty or blank title still gives a subject that starts with the key', () => {
  for (const title of ['', '   ', '\n\t']) {
    assert.equal(renderCommitMessage(DEFAULT_COMMIT_MESSAGE, 'abc-1', title), 'ABC-1');
    assert.equal(renderCommitMessage('{headline}', 'abc-1', title), 'ABC-1', 'a template that renders empty falls back to the key');
  }
  assert.equal(renderPrTitle('', 'abc-1', ''), '[ABC-1] -');
});

test('a title is one line: newlines, tabs and runs of spaces collapse', () => {
  assert.equal(headlineOf('  Fix\n\tthe   login \r\n bug  '), 'Fix the login bug');
});

test('replacement patterns in a title are text, not instructions ($&, $1, $$, $` and $\')', () => {
  for (const title of ['Escape $& in output', 'Keep $1 and $$ literal', "Handle $` and $' too", 'Cost is $100 ($0)']) {
    const subject = renderCommitMessage(DEFAULT_COMMIT_MESSAGE, 'ABC-1', title);
    assert.equal(subject, `ABC-1 ${title}`, title);
    assert.equal(renderPrTitle('[{TICKET}] {title}', 'ABC-1', title), `[ABC-1] ${title}`, title);
  }
});

test('Unicode, emoji and RTL titles pass through to the commit subject and PR title unchanged', () => {
  for (const title of ['Fix login \u{1F680} flow', 'תיקון התחברות', 'إصلاح ABC-2 التسجيل', 'résumé 中文']) {
    assert.equal(renderCommitMessage(DEFAULT_COMMIT_MESSAGE, 'ABC-1', title), `ABC-1 ${title}`);
    assert.equal(renderPrTitle('', 'ABC-1', title), `[ABC-1] - ${title}`);
  }
});

test('A commit subject is capped at 200 characters at a word boundary, the full title goes in the body; a title under the cap is verbatim, emoji whole', () => {
  const long = 'word '.repeat(200).trim();
  const out = renderCommitMessage(DEFAULT_COMMIT_MESSAGE, 'ABC-1', long);
  const [subject0, blank, ...body] = out.split('\n');
  assert.ok([...subject0!].length <= 200, `${[...subject0!].length} characters`);
  assert.match(subject0!, /^ABC-1 word( word)*$/, 'ends at a whole word');
  assert.equal(blank, '');
  assert.equal(body.join('\n'), `ABC-1 ${long}`, 'the full message is in the body');
  assert.equal(renderCommitMessage(DEFAULT_COMMIT_MESSAGE, 'ABC-1', 'Short title'), 'ABC-1 Short title', 'a short title is verbatim, with no body');
  // One long word with no space: cut by characters at 200, never through an emoji.
  for (const pad of [196, 197, 198, 199]) {
    const cut = renderCommitMessage('{headline}', 'ABC-1', 'a'.repeat(pad) + '\u{1F680}'.repeat(5)).split('\n')[0]!;
    assert.ok([...cut].length <= 200 && !hasLoneSurrogate(cut), `pad ${pad}: ${[...cut].length}`);
  }
  for (const pad of [69, 70, 71, 72]) {
    const subject = renderCommitMessage('{headline}', 'ABC-1', 'a'.repeat(pad) + '\u{1F680}'.repeat(5));
    assert.ok(!hasLoneSurrogate(subject), `lone surrogate with padding ${pad}: ${JSON.stringify(subject)}`);
    assert.equal(subject, 'a'.repeat(pad) + '\u{1F680}'.repeat(5));
  }
});

test('a PR title over 256 characters is cut to what GitHub accepts, without breaking an emoji', () => {
  const title = 'Summary '.repeat(80) + '\u{1F680}'.repeat(10);
  const out = renderPrTitle('', 'ABC-1', title);
  assert.ok([...out].length <= 256, `${[...out].length} characters`);
  assert.ok(out.startsWith('[ABC-1] - Summary Summary'));
  assert.ok(!hasLoneSurrogate(out));
  assert.equal(renderPrTitle('', 'ABC-1', 'Short'), '[ABC-1] - Short', 'a short title is verbatim');
  const edge = 'a'.repeat(256 - '[ABC-1] - '.length);
  assert.equal(renderPrTitle('', 'ABC-1', edge), `[ABC-1] - ${edge}`, 'exactly 256 is kept whole');
  assert.ok([...renderPrTitle('', 'ABC-1', edge + 'b')].length <= 256, 'one over is cut');
});

test('the PR body names the key in upper case and survives an empty summary and an empty ticket title', () => {
  const body = renderPrBody({ key: 'abc-9', title: '', summary: '', branch: 'feature/ABC-9-x', sha: 'abc1234', message: 'ABC-9 x', filesChanged: ['a.ts'], commands: [], verdicts: [] }, '');
  assert.match(body, /Ticket: ABC-9 - /);
  assert.match(body, /- a\.ts/);
  assert.match(body, /ABC-9 x/, 'an empty summary falls back to the commit message');
  assert.match(body, /no test command was run/);
});
