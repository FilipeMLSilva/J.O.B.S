// Found by the Stage J topic-shift unit tests: a URL pasted into the master chat was read as a repo territory (`example.test/path`
// looks like `owner/name`), so pasting any link after talking about a repo raised "work moved from acme/widget-api to
// example.test/path" as a STRONG topic shift and proposed a compaction. A link is not a change of work area.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectTopic, territoryOf } from '../../src/context/topic';

test('a URL names no territory', () => {
  assert.equal(territoryOf('go to https://example.test/path'), undefined);
  assert.equal(territoryOf('see http://ghe.example.test/acme/widget-api/pull/4 please'), undefined);
  assert.equal(territoryOf('docs: https://example.test/a/b/c.html'), undefined);
});

test('pasting a link is not a topic shift away from the repo being worked on', () => {
  const v = detectTopic({ prompt: 'is this the right page? https://ghe.example.test/wiki/home', territory: 'acme/widget-api', lastTicket: 'ABC-1' });
  assert.equal(v.shift, 'no');
  assert.equal(v.territory, undefined);
});

test('a repo or a file beside a URL is still found', () => {
  assert.equal(territoryOf('compare https://example.test/x with acme/billing-api#4'), 'acme/billing-api');
  assert.equal(territoryOf('https://example.test/x and src/ui/button.ts'), 'src/ui');
});
