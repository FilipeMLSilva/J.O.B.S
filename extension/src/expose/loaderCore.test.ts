// FX1: the exposed bundle must see the host `vscode`; the shipped one uses plain require; a broken exposed bundle falls back.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { activateWithFallback, requireBundle, type BundleLoaderEnv, type ExtensionModule } from './loaderCore.js';

const HOST = { who: 'host-vscode' };
const ANON = { who: 'anonymous-vscode' };

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-loader-'));
}

function env(shipped: ExtensionModule | undefined = undefined): BundleLoaderEnv {
  return {
    hostVscode: HOST,
    plainRequire: () => shipped ?? ({ activate: () => 'shipped' } as ExtensionModule),
    readFile: (f) => fs.readFileSync(f, 'utf8'),
    createRequire: (f) => {
      const real = createRequire(f);
      // a plain require of 'vscode' would hand back the anonymous object, as in the field
      return (id: string) => (id === 'vscode' ? ANON : real(id));
    },
  };
}

test('the exposed bundle gets the host vscode object, other modules come from node', () => {
  const dir = tmp();
  const file = path.join(dir, 'jobs.js');
  fs.writeFileSync(file, "const v = require('vscode'); const p = require('node:path'); exports.activate = () => v.who + ':' + typeof p.join; exports.file = __filename; exports.dir = __dirname;");
  const mod = requireBundle(file, '/shipped/jobs.js', env()) as unknown as { activate(): string; file: string; dir: string };
  assert.equal(mod.activate(), 'host-vscode:function');
  assert.equal(mod.file, file);
  assert.equal(mod.dir, dir);
});

test('the shipped bundle is loaded with the plain require', () => {
  const shipped = { activate: () => 'plain' } as ExtensionModule;
  assert.equal(requireBundle('/shipped/jobs.js', '/shipped/jobs.js', env(shipped)), shipped);
});

test('a rebuilt exposed bundle is read again (no cache)', () => {
  const dir = tmp();
  const file = path.join(dir, 'jobs.js');
  fs.writeFileSync(file, 'exports.activate = () => 1;');
  assert.equal(requireBundle(file, '/s', env()).activate({ subscriptions: [] }), 1);
  fs.writeFileSync(file, 'exports.activate = () => 2;');
  assert.equal(requireBundle(file, '/s', env()).activate({ subscriptions: [] }), 2);
});

test('a syntax error in the exposed bundle falls back to the shipped one, with a report', async () => {
  const dir = tmp();
  const file = path.join(dir, 'jobs.js');
  fs.writeFileSync(file, 'exports.activate = ( => {;');
  const reports: string[] = [];
  const e = env();
  const context = { subscriptions: [] as { dispose(): unknown }[] };
  const res = await activateWithFallback({ path: file, kind: 'exposed', reason: 'x' }, '/shipped/jobs.js', context, {
    require: (p) => requireBundle(p, '/shipped/jobs.js', e),
    report: (t) => (reports.push(t), '/r.md'),
    warn: () => undefined,
  });
  assert.equal(res.fellBack, true);
  assert.equal(res.choice.kind, 'shipped');
  assert.equal(reports.length, 1);
  assert.match(reports[0]!, /SyntaxError|Unexpected/);
});
