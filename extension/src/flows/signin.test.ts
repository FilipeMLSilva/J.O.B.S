import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { agentFile, atSignIn, autostartFile, desktopEntry, plist, startNow, systemNotice, type Background, type SystemPorts } from './signin.js';

const B: Background = { code: '/opt/My Code & co/code', script: '/x/background.js', storage: '/home/u/100% $mine' };
async function sys(platform: NodeJS.Platform, over: Partial<SystemPorts> = {}) {
  const calls: { file: string; args: readonly string[]; input?: string }[] = [];
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'flows-sys-'));
  const launched: unknown[] = [];
  const p: SystemPorts = { platform, home, run: async (file, args, input) => (calls.push({ file, args, ...(input ? { input } : {}) }), { code: 0, stdout: '' }), launch: (...a) => void launched.push(a), ...over };
  return { p, calls, launched };
}

test('Windows: the helper writes the entry of this person, and takes it away', async () => {
  const { p, calls } = await sys('win32', { helper: 'C:\\x\\jobs-helper.exe' });
  assert.equal(await atSignIn(p, B), true);
  assert.equal(await atSignIn(p, undefined), true);
  assert.deepEqual(calls.map((c) => c.args), [['signin', 'on', B.code, B.script, B.storage], ['signin', 'off']]);
  assert.equal(await atSignIn((await sys('win32')).p, B), false, 'an install without the helper says so');
});

test('macOS: an agent of this person, with the names kept whole; off takes the file away', async () => {
  const { p, calls } = await sys('darwin');
  assert.equal(await atSignIn(p, B), true);
  const text = await fs.readFile(agentFile(p), 'utf8');
  assert.equal(text, plist(B));
  assert.match(text, /<string>\/opt\/My Code &amp; co\/code<\/string>/);
  assert.match(text, /ELECTRON_RUN_AS_NODE<\/key><string>1</);
  await atSignIn(p, undefined);
  await assert.rejects(fs.stat(agentFile(p)));
  assert.equal(await atSignIn(p, undefined), true, 'off twice is off');
  assert.deepEqual(calls, []);
});

test('Linux: an autostart entry whose special signs are only signs', async () => {
  const { p } = await sys('linux');
  await atSignIn(p, B);
  const text = await fs.readFile(autostartFile(p), 'utf8');
  assert.equal(text, desktopEntry(B));
  assert.match(text, /^Exec=env ELECTRON_RUN_AS_NODE=1 "\/opt\/My Code & co\/code" "\/x\/background\.js" "\/home\/u\/100%% \\\\\$mine"$/m);
});

test('a folder that cannot be written is a no, not a crash', async () => {
  const { p } = await sys('linux');
  await fs.writeFile(path.join(p.home, '.config'), 'a file where the folder should be');
  assert.equal(await atSignIn(p, B), false);
});

test('it starts as plain Node, without a window', async () => {
  const { p, launched } = await sys('win32');
  startNow(p, B);
  assert.deepEqual(launched, [[B.code, [B.script, B.storage], { ELECTRON_RUN_AS_NODE: '1' }]]);
});

test('a notice is one short line, and its words are never read as an option or a script', async () => {
  for (const platform of ['win32', 'darwin', 'linux'] as const) {
    const { p, calls } = await sys(platform, { helper: 'h.exe' });
    assert.equal(await systemNotice(p, `-e do shell\n  script ${'x'.repeat(400)}`), true);
    const c = calls[0]!;
    const said = platform === 'win32' ? c.input!.split('\n')[1]! : c.args.at(-1)!;
    assert.ok(said.startsWith('-e do shell script x') && said.length <= 240, platform);
    if (platform !== 'win32') assert.ok(c.args.indexOf('--') < c.args.length - 1, `${platform}: after the end of the options`);
  }
});
