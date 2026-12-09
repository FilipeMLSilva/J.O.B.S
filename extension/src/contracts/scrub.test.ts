// The contract recorder's scrubber (scrub.ts) redacts absolute paths like the breakage reports' Rust pass does:
// a home folder with a space, any drive, UNC, POSIX roots, and machine roots known at runtime, in any spelling.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Scrubber, emptyKnown, findLeaks } from './scrub.js';

const scrub = (t: string, roots: string[] = []): string => new Scrubber({ ...emptyKnown(), roots }).scrub(t);
// a made-up home folder with a space, built at run time (a literal one is itself redacted when the source travels in a patch).
// The lab's real name was rewritten to `<user>` when the source copy was packed, and `<` ends a path, so these tests failed in the copy.
const HOME = ['C:', 'Users', 'Jane Doe'].join('\\');

test('a home path with a space in the user name is redacted whole', () => {
  assert.equal(scrub(`open ${[HOME, 'AppData', 'Local', 'x.rs'].join('\\')} now`), 'open path-1 now');
});

test('a path on any drive keeps no folder name, spaces included', () => {
  assert.equal(scrub('saved D:\\Example Data\\JOBS\\tmp\\jobs-sbx-x02-abc\\live.exe ok'), 'saved path-1 ok');
});

test('verbatim, UNC, forward-slash and POSIX paths are redacted', () => {
  assert.equal(scrub('a \\\\?\\C:\\Work Files\\proj\\x.rs b'), 'a path-1 b');
  assert.equal(scrub('a \\\\fileserver\\share\\Team Docs\\x.txt b'), 'a path-1 b');
  assert.equal(scrub('a C:/Users/example-user Doe/repo/x.rs b'), 'a path-1 b');
  assert.equal(scrub('in /Users/Jane Doe/repo/x.rs now'), 'in path-1 now');
  assert.equal(scrub('at /tmp/jobs-sbx-1/x ok'), 'at path-1 ok');
});

test('a path ends at a quote, a bracket or a comma, and the prose after it stays', () => {
  assert.equal(scrub(`file "${HOME}\\x y\\z.rs" missing`), 'file "path-1" missing');
  assert.equal(scrub('(see D:\\data\\a b\\c.log) done'), '(see path-1) done');
  assert.equal(scrub('tried D:\\data\\q.log, then gave up'), 'tried path-1, then gave up');
  assert.equal(scrub('cannot read C:\\proj\\src\\main.rs because the file is locked'), 'cannot read path-1 because the file is locked');
  assert.equal(scrub('cannot read /tmp/jobs-sbx-1/x because the disk is full.'), 'cannot read path-1 because the disk is full.');
  assert.equal(scrub('from C:\\a\\b.rs and then C:\\x\\y.rs end'), 'from path-1 and then path-2 end');
});

test('not paths: a:b, times, ratios, relative folders', () => {
  for (const t of ['a:b and key:value', 'at 12:30 the ratio was 3/4 and 1:2', 'see src/home/x and lib/tmp/y and ./tmp/z']) {
    assert.equal(scrub(t), t);
  }
});

test('a known root is replaced in every spelling, with its 8.3 short name and exact word edges', () => {
  const roots = ['E:\\Work Space\\My Repo\\', 'C:\\Users\\example-user'];
  const out = scrub('a E:\\Work Space\\My Repo\\src\\a.rs b e:/work space/my repo/x.rs c \\\\?\\E:\\Work Space\\My Repo\\y.rs d C:\\Users\\example-user\\z', roots);
  assert.equal(out, 'a path-1 b path-2 c path-3 d path-4');
  assert.ok(!/work space|My Repo|Silva/i.test(out));
  assert.equal(scrub('/opt/jobs database/q', ['/opt/jobs data']), '/opt/jobs database/q');
});

test('the leak check flags a path left in finished text and passes a scrubbed one', () => {
  const raw = 'x D:\\Data\\JOBS\\tmp\\a.log y C:\\Users\\example-user\\z';
  assert.ok((findLeaks(raw, emptyKnown()).path ?? 0) >= 2);
  assert.deepEqual(findLeaks(scrub(raw), emptyKnown()), {});
});
