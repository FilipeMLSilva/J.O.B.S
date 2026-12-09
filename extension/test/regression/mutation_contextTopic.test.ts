// Mutation-killing tests for src/context/topic.ts (see mutation/REPORT.md for the survivors left, each justified there).
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeAsk } from '../../src/context/testRig';
import { detectTopic, territoryOf, tieBreak } from '../../src/context/topic';

test('a file in a single folder names that folder; a short file name still counts as a file', () => {
  assert.equal(territoryOf('src/a.ts is wrong'), 'src');
  assert.equal(territoryOf('look at a/bc.ts'), 'a');
  assert.equal(territoryOf('"lib/x.js" fails'), 'lib');
});

test('every strong phrase is found, in any case, and quoted in lower case', () => {
  for (const p of ['new topic please', 'a different topic now', 'another topic then', 'change of subject here', 'an unrelated question', "now let's start", 'now lets start', "let's move on please", 'lets move on please', 'moving on to docs', 'switching to billing', 'we switch to billing']) {
    const v = detectTopic({ prompt: p });
    assert.equal(v.shift, 'yes', p);
  }
  assert.deepEqual(detectTopic({ prompt: 'NEW TOPIC: licences' }).reasons, ['you said so ("new topic")']);
});

test('weak phrases are found after leading spaces, and quoted in lower case', () => {
  assert.equal(detectTopic({ prompt: '   next one please' }).shift, 'unsure');
  assert.deepEqual(detectTopic({ prompt: 'By The Way, who owns it?' }).reasons, ['the message opens with "by the way"']);
  assert.equal(detectTopic({ prompt: 'another thing: the lockfile' }).shift, 'unsure');
  assert.equal(detectTopic({ prompt: 'on another note, docs' }).shift, 'unsure');
});

test('the minimum prompt length counts characters after trimming, and exactly the minimum counts', () => {
  assert.equal(detectTopic({ prompt: 'moving on 12' }).shift, 'yes', 'twelve characters');
  assert.equal(detectTopic({ prompt: '   moving on   ' }).shift, 'no', 'nine once trimmed');
});

test('the mode switch is worded both ways', () => {
  assert.deepEqual(detectTopic({ prompt: 'carry on please', modeBefore: 'dev', mode: 'po' }).reasons, ['mode switched from Dev to PO']);
  assert.deepEqual(detectTopic({ prompt: 'carry on please', modeBefore: 'po', mode: 'dev' }).reasons, ['mode switched from PO to Dev']);
});

test('any different area (repo, dotted name, deeper path, folder) is only a weak signal: unsure; the same area is none', () => {
  const t = (before: string, now: string) => detectTopic({ prompt: `look at ${now} please`, territory: before }).shift;
  assert.equal(t('acme/widget', 'acme/billing'), 'unsure', 'two plain repos: no longer strong');
  assert.equal(t('src/v1.2', 'acme/billing'), 'unsure');
  assert.equal(t('src/v1.22', 'acme/billing'), 'unsure');
  assert.equal(t('my.dir/sub', 'acme/billing'), 'unsure', 'a dot inside the name: no longer strong');
  assert.equal(t('a/b/c', 'acme/billing'), 'unsure');
  assert.equal(t('acme/widget', 'acme/widget'), 'no');
});

test('the tie-breaker sends the new message flattened and trimmed, with the 1500 character cap', async () => {
  const ask = new FakeAsk();
  ask.script['topic-tiebreak'] = () => ({ ok: true, text: '{"shift":false}' });
  await tieBreak(ask, [{ at: 1, role: 'user', text: '  a   b\n\nc  ' }], '  hello\n\n  world   again  ');
  assert.equal(ask.calls[0]!.vars.NEW_BLOCK, 'hello world again');
  assert.equal(ask.calls[0]!.vars.RECENT_BLOCK, 'user: a b c');
  assert.equal(ask.calls[0]!.maxValueChars, 1500);
});

test('a link at the very start of the message is still not a territory', () => {
  assert.equal(territoryOf('https://example.test/path is the page'), undefined);
  assert.equal(territoryOf('ftp://example.test/path'), undefined);
});
