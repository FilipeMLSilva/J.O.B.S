// The shared test setup refuses a recursive delete outside the scratch temp root (2026-10-21 incident: a stray `..`
// made a test rmSync the user TEMP root). Two-way: scratch deletes work; every forbidden target throws.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import './testEnv.js';

const guardUrl = pathToFileURL(path.resolve(__dirname, '..', '..', 'scripts', 'test-rm-guard.mjs')).href;
const load = async () => (await import(guardUrl)) as { recursiveDeleteRefusal(t: string, env?: NodeJS.ProcessEnv, tmp?: string, home?: string): string | null };

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-rmguard-'));
const fake = { JOBS_DATA_DIR: path.join(path.parse(os.tmpdir()).root, 'Example Data', 'JOBS') };

// Real deletes run only in a child process whose temp root and home are DECOY folders inside our scratch, so that
// a broken guard (mutation check) can never touch the real TEMP, home or data folders.
const guardPath = path.resolve(__dirname, '..', '..', 'scripts', 'test-rm-guard.mjs');
function inDecoy(body: string): { status: number | null; out: string; decoyTmp: string; decoyHome: string; survived: () => boolean } {
  const base = scratch();
  const decoyTmp = path.join(base, 'tmp');
  const decoyHome = path.join(base, 'home');
  fs.mkdirSync(path.join(decoyTmp, 'keep'), { recursive: true });
  fs.mkdirSync(path.join(decoyHome, 'keep'), { recursive: true });
  const code = `import fs from 'node:fs'; import os from 'node:os'; const tmp=os.tmpdir(), home=os.homedir();
${body}`;
  const env: NodeJS.ProcessEnv = { ...process.env, TEMP: decoyTmp, TMP: decoyTmp, TMPDIR: decoyTmp, USERPROFILE: decoyHome, HOME: decoyHome };
  delete env.JOBS_DATA_DIR;
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(guardPath).href, '--input-type=module', '-e', code], { env, encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}`, decoyTmp, decoyHome, survived: () => fs.existsSync(path.join(decoyTmp, 'keep')) && fs.existsSync(path.join(decoyHome, 'keep')) };
}

test('guard is installed: recursive rmSync of the temp root throws and leaves it alone', () => {
  const r = inDecoy(`try { fs.rmSync(tmp, { recursive: true, force: true }); console.log('NOTHROW'); } catch (e) { console.log('THREW ' + e.message); }`);
  assert.match(r.out, /THREW test rm guard/);
  assert.ok(r.survived());
});

test('a scratch subfolder still deletes (sync, rmdirSync, callback, promise)', async () => {
  const a = scratch();
  fs.mkdirSync(path.join(a, 'x', 'y'), { recursive: true });
  fs.rmSync(path.join(a, 'x'), { recursive: true, force: true });
  assert.ok(!fs.existsSync(path.join(a, 'x')));
  await fs.promises.rm(a, { recursive: true, force: true });
  assert.ok(!fs.existsSync(a));
  const b = scratch();
  await new Promise<void>((res, rej) => fs.rm(b, { recursive: true, force: true }, (e) => (e ? rej(e) : res())));
  assert.ok(!fs.existsSync(b));
  const c = scratch();
  fs.rmSync(path.join(c, 'nothing'), { recursive: true, force: true });
  fs.rmSync(c, { recursive: true });
});

test('each forbidden target is refused, in every delete API', () => {
  const r = inDecoy(`
    const results = [];
    for (const t of [tmp, home]) {
      for (const [name, f] of [['rmSync', () => fs.rmSync(t, { recursive: true, force: true })], ['rmdirSync', () => fs.rmdirSync(t, { recursive: true })], ['cb', () => fs.rm(t, { recursive: true, force: true }, () => {})]]) {
        try { f(); results.push(name + ':NOTHROW'); } catch (e) { results.push(/test rm guard/.test(e.message) ? 'ok' : name + ':OTHER'); }
      }
      try { await fs.promises.rm(t, { recursive: true, force: true }); results.push('p:NOTHROW'); } catch (e) { results.push(/test rm guard/.test(e.message) ? 'ok' : 'p:OTHER'); }
    }
    console.log('RESULTS ' + results.join(','));`);
  assert.match(r.out, /RESULTS ok,ok,ok,ok,ok,ok,ok,ok/, r.out);
  assert.ok(r.survived());
});

test('a ".." path that resolves to the temp root is refused', () => {
  const r = inDecoy(`
    import path from 'node:path';
    fs.mkdirSync(path.join(tmp, 'jobs-a'), { recursive: true });
    try { fs.rmSync(path.join(tmp, 'jobs-a', '..'), { recursive: true, force: true }); console.log('NOTHROW'); } catch (e) { console.log('THREW ' + e.message); }
    try { fs.rmSync(path.join(tmp, 'jobs-a', '..', '..', 'home'), { recursive: true, force: true }); console.log('NOTHROW2'); } catch (e) { console.log('THREW2 ' + e.message); }`.replace("import path from 'node:path';", "const path = (await import('node:path')).default;"));
  assert.match(r.out, /THREW test rm guard/);
  assert.match(r.out, /THREW2 test rm guard/);
  assert.ok(!/NOTHROW/.test(r.out));
  assert.ok(r.survived());
});

test('pure check: drive root, the JOBS root and the data root are refused', async () => {
  const g = await load();
  const root = path.parse(os.tmpdir()).root;
  assert.match(g.recursiveDeleteRefusal(root) ?? '', /root/);
  assert.match(g.recursiveDeleteRefusal(path.resolve(__dirname, '..', '..')) ?? '', /JOBS root/);
  assert.match(g.recursiveDeleteRefusal(os.homedir()) ?? '', /home/);
});

test('refusal reasons: data root and its children, drive root, outside scratch', async () => {
  const g = await load();
  const root = path.parse(os.tmpdir()).root;
  const tmp = path.join(fake.JOBS_DATA_DIR, 'tmp');
  assert.match(g.recursiveDeleteRefusal(root, fake, tmp) ?? '', /root/);
  assert.match(g.recursiveDeleteRefusal(fake.JOBS_DATA_DIR, fake, tmp) ?? '', /data/);
  assert.match(g.recursiveDeleteRefusal(path.dirname(fake.JOBS_DATA_DIR), fake, tmp) ?? '', /data/);
  assert.match(g.recursiveDeleteRefusal(tmp, fake, tmp) ?? '', /temp root/);
  assert.match(g.recursiveDeleteRefusal(path.join(fake.JOBS_DATA_DIR, 'logs'), fake, tmp) ?? '', /outside/);
  assert.match(g.recursiveDeleteRefusal(path.join(root, 'elsewhere', 'x'), fake, tmp) ?? '', /outside/);
  assert.equal(g.recursiveDeleteRefusal(path.join(tmp, 'jobs-x', 'deep'), fake, tmp), null);
});
