import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scopedE2e, type ScopePorts } from './e2eScope.js';

const ports: ScopePorts = { features: async () => ['a.feature'], read: async () => '@ABC-1 @x;rm\nFeature: a' };
const files = { command: 'npx cucumber {files}' };

test('the touched feature files are the words of the command; a name with a space stays one word', async () => {
  const r = await scopedE2e(files, ['e2e/log in.feature', 'src/a.ts', 'e2e/página.feature'], undefined, ports);
  assert.equal(r?.command, 'npx cucumber "e2e/log in.feature" e2e/página.feature');
});

test('a file name a shell would read as more than a name is never put in the command: the suite runs whole', async () => {
  for (const f of ['a;rm -rf x.feature', 'a$(id).feature', 'a`id`.feature', 'a&b.feature', 'a|b.feature', 'a%PATH%.feature', "a'b.feature", 'a"b.feature', '-x.feature', 'a\nb.feature'])
    assert.equal(await scopedE2e(files, [f], undefined, ports), undefined, f);
});

test('tags come from the ticket key and only when they are plain names; nothing to target runs the whole suite', async () => {
  const tags = { command: 'npm run e2e -- --tags "{tags}"' };
  assert.equal((await scopedE2e(tags, ['src/a.ts'], 'abc-1', ports))?.command, 'npm run e2e -- --tags "@ABC-1"');
  assert.equal(await scopedE2e(tags, ['src/a.ts'], 'ABC-2', ports), undefined);
  assert.equal((await scopedE2e(tags, ['a.feature'], undefined, ports))?.command, 'npm run e2e -- --tags "@ABC-1"');
});
