import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failureGist, loopSuggestion, pipelineResultText } from './session.js';

const JEST = [
  'FAIL src/utils/socketPool.spec.ts',
  '  ● createPool › closes an idle socket when its timeout fires',
  '',
  '    expect(jest.fn()).toHaveBeenCalledTimes(expected)',
  '',
  '    Expected number of calls: 1',
  '    Received number of calls: 2',
  '',
  '      120 |     timeoutListener();',
  '    > 121 |     expect(close).toHaveBeenCalledTimes(1);',
  '          |                     ^',
  '      at Object.<anonymous> (/work/repo/src/utils/socketPool.spec.ts:121:21)',
  '      at Promise.then.completed (/work/repo/node_modules/jest-circus/build/utils.js:298:28)',
  '',
  'Tests:       1 failed, 266 passed, 267 total',
].join('\n');

test('The send-back for a failing test names the test, the expected and received values and where it fails', () => {
  const g = failureGist(`The unit command \`yarn test\` exited with code 1.\n${JEST}`);
  assert.deepEqual(g.tests, ['createPool › closes an idle socket when its timeout fires']);
  assert.deepEqual(g.lines, ['expect(jest.fn()).toHaveBeenCalledTimes(expected)', 'Expected number of calls: 1', 'Received number of calls: 2']);
  assert.equal(g.at, 'src/utils/socketPool.spec.ts:121');
  const s = loopSuggestion('tests', JEST);
  assert.match(s, /^Failing: createPool › closes an idle socket/);
  assert.match(s, /Expected number of calls: 1\n {2}Received number of calls: 2/);
  assert.match(s, /At src\/utils\/socketPool\.spec\.ts:121\./);
  assert.doesNotMatch(s, /enum values and their casing/, 'not the generic text');
});

test('An import failure gets its own instruction, and output with no failing test keeps the general one', () => {
  assert.match(loopSuggestion('tests', "Imports of files that do not exist:\n- src/a.ts:1 imports './b', but src/b does not exist"), /^Point each import below at the file it means/);
  assert.match(loopSuggestion('tests', 'The lint command `yarn lint` exited with code 1.\nsomething odd'), /^The tests check still fails\./);
});

test('A run with no passing check says so instead of an empty list', () => {
  const base = { kind: 'delivered' as const, branch: 'feature/ABC-1-x', sha: 'abc1234', message: 'ABC-1 x', filesChanged: ['a.ts'], verdicts: [], retries: 0, prUrl: 'https://ghe.example.test/o/r/pull/1', reused: false };
  const none = pipelineResultText({ ...base, commands: [], unverified: 'the tests check still fails (you chose to go on)' });
  assert.doesNotMatch(none, /passed: \./);
  assert.match(none, /no check passed on the final change/);
  assert.match(pipelineResultText({ ...base, commands: ['yarn test'] }), /passed: yarn test\./);
});
