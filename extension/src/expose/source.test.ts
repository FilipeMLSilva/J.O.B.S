// "Expose Everything": the Diff and Rebuild commands, run against a fake sidecar, fake UI and a
// fake process port. cargo is never started; the throwaway "exposed folder" lives under the OS temp dir.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { LOCAL_BUILD_MARKER, baseVersion, isLocalBuildVersion, localBuildMarker } from './core.js';
import {
  INSTALL_NOW,
  OPEN_REPORT,
  REBUILD_CANCEL,
  REBUILD_CONFIRM,
  SourceEngine,
  nextLocalNumber,
  type BuildPorts,
  type BuildStep,
  type SourceHost,
} from './source.js';

interface Rig {
  home: string;
  root: string;
  engine: SourceEngine;
  steps: BuildStep[];
  rpc: { method: string; params: Record<string, unknown> }[];
  ui: { info: string[]; warn: string[]; modals: { message: string; detail: string; buttons: string[] }[]; opened: string[]; revealed: string[]; installed: string[]; output: string[]; reloads: number };
  done(): void;
}

function rig(
  opts: {
    tools?: Record<string, string | undefined>;
    fail?: string;
    modal?: string | undefined;
    info?: string;
    version?: string;
    exposed?: boolean;
    present?: boolean;
    diff?: Record<string, unknown>;
    withSource?: boolean;
    prompt?: SourceHost['prompt'];
    /** Caveat 8: the model port and the patch the sidecar reports. */
    writeNote?: SourceHost['writeNote'];
    sourcePatch?: string;
  } = {},
): Rig {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-rebuild-'));
  const root = path.join(home, '.copilot', 'jobs');
  if (opts.withSource !== false) {
    fs.mkdirSync(path.join(root, 'source', 'extension'), { recursive: true });
    fs.writeFileSync(path.join(root, 'source', 'extension', 'package.json'), '{}');
  }
  const steps: BuildStep[] = [];
  const rpc: Rig['rpc'] = [];
  const ui: Rig['ui'] = { info: [], warn: [], modals: [], opened: [], revealed: [], installed: [], output: [], reloads: 0 };
  const tools = opts.tools ?? { cargo: 'cargo 1.80', node: 'v20', npm: '10' };
  const ports: BuildPorts = {
    probe: async (cmd) => tools[cmd],
    run: async (step, onLine) => {
      steps.push(step);
      const label = `${step.cmd} ${step.args.join(' ')}`;
      onLine(`output of ${label} in ${home}`);
      if (opts.fail && label.startsWith(opts.fail)) {
        onLine('error: something broke');
        return 101;
      }
      // The cargo step leaves the binary where the copy step expects it.
      if (step.cmd === 'cargo') {
        const exe = process.platform === 'win32' ? 'jobs-core.exe' : 'jobs-core';
        fs.mkdirSync(path.join(step.env!.CARGO_TARGET_DIR!, 'release'), { recursive: true });
        fs.writeFileSync(path.join(step.env!.CARGO_TARGET_DIR!, 'release', exe), 'binary');
      }
      return 0;
    },
  };
  const host: SourceHost = {
    homeDir: () => home,
    configuredPath: () => '',
    extensionVersion: () => opts.version ?? '1.1.1',
    platform: () => process.platform,
    arch: () => process.arch,
    reportsDir: () => path.join(home, 'reports'),
    now: () => new Date('2026-10-06T12:00:00Z'),
    info: async (m) => (ui.info.push(m), opts.info),
    warn: async (m) => (ui.warn.push(m), OPEN_REPORT),
    modal: async (message, detail, buttons) => (ui.modals.push({ message, detail, buttons }), 'modal' in opts ? opts.modal : REBUILD_CONFIRM),
    openFile: async (p) => void ui.opened.push(p),
    reveal: async (p) => void ui.revealed.push(p),
    showOutput: () => undefined,
    output: (l) => void ui.output.push(l),
    ...(opts.prompt ? { prompt: opts.prompt } : {}),
    ...(opts.writeNote ? { writeNote: opts.writeNote } : {}),
    installVsix: async (p) => void ui.installed.push(p),
    reloadWindow: async () => void (ui.reloads += 1),
  };
  const engine = new SourceEngine(
    host,
    {
      request: async (method, params) => {
        rpc.push({ method, params: params as Record<string, unknown> });
        if (method === 'expose/status') return { exposed: opts.exposed ?? true, root, source: { present: opts.present ?? true, editedFiles: 1, patchSha256: 'ab' } } as never;
        if (method === 'expose/patchPackage')
          return (opts.diff ?? { present: true, count: 2, package: { dir: path.join(root, 'improvement-patches', 'p1'), patchSha256: 'f00d', diffSha256: 'ab', baseVersion: '1.1.1', baseSha256: 'beefbeefbeefbeef', redactedLines: 1, resultFiles: 0, noteWasTemplate: true } }) as never;
        if (method === 'expose/markLocalBuild') return { ok: true } as never;
        if (method === 'expose/sourceDiff') {
          if (opts.sourcePatch === undefined) return { present: true, count: 0 } as never;
          const file = path.join(root, 'my-source-edits.patch');
          fs.writeFileSync(file, opts.sourcePatch);
          return { present: true, count: 1, path: file } as never;
        }
        // The sidecar's redaction, here a visible marker so the test sees what the model got.
        if (method === 'expose/sanitize') return { texts: ((params as { texts: string[] }).texts ?? []).map((t) => t.replace(/ghe\.acme\.example\.test/g, '<host-1>')) } as never;
        return {} as never;
      },
    },
    ports,
  );
  return { home, root, engine, steps, rpc, ui, done: () => fs.rmSync(home, { recursive: true, force: true }) };
}

test('local versions: the base version is what the exposed folder tracks, and the marker names the patch hash', () => {
  assert.equal(baseVersion('1.1.1-local.3'), '1.1.1');
  assert.equal(baseVersion('1.1.1'), '1.1.1');
  assert.ok(isLocalBuildVersion('1.1.1-local.12') && !isLocalBuildVersion('1.1.1'));
  assert.equal(localBuildMarker(), 'locally built from edited source');
  assert.equal(localBuildMarker('0123456789abcdef0123'), 'locally built from edited source (patch sha256 0123456789ab)');
  assert.equal(LOCAL_BUILD_MARKER, 'locally built from edited source');
});

test('Diff my source edits makes the improvement patch package for the maintainers and the lab, opens the note to fill in and says how it comes home', async () => {
  const r = rig();
  try {
    assert.equal(await r.engine.diffEdits(), true);
    assert.deepEqual(r.ui.opened, [path.join(r.root, 'improvement-patches', 'p1', 'WHAT-AND-WHY.md')], 'a template note is opened for writing');
    assert.match(r.ui.info[0]!, /Improvement patch for the maintainers and the lab/);
    assert.match(r.ui.info[0]!, /2 source files differ.*based on J\.O\.B\.S 1\.1\.1/);
    assert.match(r.ui.info[0]!, /SHA-256 f00d/);
    assert.match(r.ui.info[0]!, /base source SHA-256 beefbeefbeef/);
    assert.match(r.ui.info[0]!, /1 added line redacted/);
    assert.match(r.ui.info[0]!, /git apply/);
    assert.match(r.ui.info[0]!, /nothing is merged/);
    const call = r.rpc.find((c) => c.method === 'expose/patchPackage')!;
    assert.equal(call.params.root, r.root);
    assert.equal(call.params.note, '', 'no prompt: the sidecar pre-fills the template');
    assert.deepEqual(call.params.known, { hosts: [], repos: [] }, 'a host with no settings names nothing to redact');
  } finally {
    r.done();
  }
});

test('Diff names the adopted user agents: they travel as new files, sanitised', async () => {
  const r = rig({ diff: { present: true, count: 2, package: { dir: path.join('/x', 'p1'), patchSha256: 'f00d', diffSha256: 'ab', baseVersion: '1.1.1', baseSha256: 'beefbeefbeefbeef', redactedLines: 1, resultFiles: 0, noteWasTemplate: true, adoptedAgents: ['jobs-expose/agents/alpha.agent.md', 'jobs-expose/agents/beta.agent.md'] } } });
  try {
    await r.engine.diffEdits();
    assert.match(r.ui.info[0]!, /2 adopted user agents \(alpha\.agent\.md, beta\.agent\.md\) travel as new files, sanitised/);
  } finally {
    r.done();
  }
});

test('the what/why note the person types goes to the sidecar; dismissing the box makes no package', async () => {
  const typed = rig({ prompt: async (title) => (assert.match(title, /the maintainers and the lab/), 'Doubled the retry cap because it gave up too early.') });
  try {
    await typed.engine.diffEdits();
    assert.equal(typed.rpc.find((c) => c.method === 'expose/patchPackage')!.params.note, 'Doubled the retry cap because it gave up too early.');
  } finally {
    typed.done();
  }
  const dismissed = rig({ prompt: async () => undefined });
  try {
    assert.equal(await dismissed.engine.diffEdits(), false);
    assert.ok(!dismissed.rpc.some((c) => c.method === 'expose/patchPackage'));
  } finally {
    dismissed.done();
  }
});

test('Diff says so plainly when nothing is exposed, there is no source copy, or nothing was edited', async () => {
  for (const [opts, text] of [
    [{ exposed: false }, /Nothing is exposed yet/],
    [{ present: false }, /no source copy yet/],
    [{ diff: { present: true, count: 0 } }, /identical to the shipped copy/],
  ] as const) {
    const r = rig(opts);
    try {
      assert.equal(await r.engine.diffEdits(), false);
      assert.match(r.ui.info[0]!, text);
      assert.deepEqual(r.ui.opened, []);
    } finally {
      r.done();
    }
  }
  const e = rig({ diff: { present: true, error: 'cannot write the patch' } });
  try {
    assert.equal(await e.engine.diffEdits(), false);
    assert.match(e.ui.warn[0]!, /cannot write the patch/);
  } finally {
    e.done();
  }
});

test('Rebuild names every missing tool and runs nothing', async () => {
  const r = rig({ tools: { cargo: undefined, node: 'v20', npm: undefined } });
  try {
    const out = await r.engine.rebuild();
    assert.deepEqual(out, { ok: false, stopped: 'missing-tools' });
    assert.match(r.ui.warn[0]!, /cargo/);
    assert.match(r.ui.warn[0]!, /npm/);
    assert.ok(!/node \(/.test(r.ui.warn[0]!), 'node was found, so it is not named');
    assert.deepEqual(r.steps, []);
    assert.deepEqual(r.ui.modals, [], 'nothing was asked either');
  } finally {
    r.done();
  }
});

test('Rebuild runs nothing without the one confirming button', async () => {
  for (const modal of [REBUILD_CANCEL, undefined, 'Build', '']) {
    const r = rig({ modal });
    try {
      const out = await r.engine.rebuild();
      assert.deepEqual(out, { ok: false, stopped: 'cancelled' });
      assert.deepEqual(r.steps, [], `modal answer ${JSON.stringify(modal)}`);
      assert.deepEqual(r.rpc.map((c) => c.method), ['expose/status']);
    } finally {
      r.done();
    }
  }
});

test('the confirmation lists the steps, the local-build marking, the safety-rule caveat and the way back', async () => {
  const r = rig({ modal: REBUILD_CANCEL });
  try {
    await r.engine.rebuild();
    const [m] = r.ui.modals;
    assert.deepEqual(m!.buttons, [REBUILD_CANCEL, REBUILD_CONFIRM], 'Cancel first, the safe default');
    const text = `${m!.message}\n${m!.detail}`;
    assert.match(text, /cargo build --release -p jobs-core/);
    assert.match(text, /npm run build/);
    assert.match(text, /vsce package 1\.1\.1-local\.1/);
    assert.match(text, /locally built from edited source/);
    assert.match(text, /compiled code, so they are then whatever your edit says/);
    assert.match(text, /Reinstalling the shipped J\.O\.B\.S VSIX is always the way back/);
  } finally {
    r.done();
  }
});

test('Rebuild builds, packages as <version>-local.<n>, records the local build and offers the install', async () => {
  const r = rig({ info: INSTALL_NOW });
  try {
    const out = await r.engine.rebuild();
    assert.equal(out.ok, true);
    assert.equal(out.localVersion, '1.1.1-local.1');
    const vsix = path.join(r.home, '.copilot', 'jobs-build', 'jobs-1.1.1-local.1.vsix');
    assert.equal(out.vsix, vsix);
    const cmds = r.steps.map((s) => `${s.cmd} ${s.args.join(' ')}`);
    assert.deepEqual(cmds, [
      'cargo build --release -p jobs-core',
      'npm ci',
      'npm run build',
      `npx --no-install vsce package 1.1.1-local.1 --no-update-package-json --allow-missing-repository --out ${vsix}`,
    ]);
    // The build goes to a folder outside the exposed one, so backups never copy it.
    assert.equal(r.steps[0]!.env!.CARGO_TARGET_DIR, path.join(r.home, '.copilot', 'jobs-build', 'target'));
    assert.equal(r.steps[0]!.cwd, path.join(r.root, 'source'));
    assert.equal(r.steps[2]!.cwd, path.join(r.root, 'source', 'extension'));
    const exe = process.platform === 'win32' ? 'jobs-core.exe' : 'jobs-core';
    assert.ok(fs.existsSync(path.join(r.root, 'source', 'extension', 'bin', `${process.platform}-${process.arch}`, exe)), 'the program was copied into the extension');
    const mark = r.rpc.find((c) => c.method === 'expose/markLocalBuild')!;
    assert.equal(mark.params.localVersion, '1.1.1-local.1');
    assert.deepEqual(r.ui.installed, [vsix], 'installed only after the person said so');
    assert.match(r.ui.info.at(-1)!, /Reload the window/);
    assert.ok(r.ui.output.some((l) => l.startsWith('-- Build jobs-core')), 'every step is in the output channel');
  } finally {
    r.done();
  }
});

test('Rebuild installs nothing unless the person presses Install, and skips npm ci when dependencies exist', async () => {
  const r = rig({ info: undefined, version: '1.1.1-local.4' });
  try {
    fs.mkdirSync(path.join(r.root, 'source', 'extension', 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(r.home, '.copilot', 'jobs-build'), { recursive: true });
    fs.writeFileSync(path.join(r.home, '.copilot', 'jobs-build', 'jobs-1.1.1-local.4.vsix'), 'old');
    const out = await r.engine.rebuild();
    assert.equal(out.localVersion, '1.1.1-local.5', 'a local build counts up from the base version, never from -local');
    assert.deepEqual(r.ui.installed, []);
    assert.ok(!r.steps.some((s) => s.args[0] === 'ci'), 'npm ci skipped');
    assert.ok(r.ui.output.some((l) => /npm ci.*skipped/.test(l)));
    assert.equal(nextLocalNumber(path.join(r.home, 'nowhere'), '1.1.1'), 1);
  } finally {
    r.done();
  }
});

test('a failed step stops the build, writes a breakage report with the output tail, and installs nothing', async () => {
  const r = rig({ fail: 'npm run build' });
  try {
    const out = await r.engine.rebuild();
    assert.equal(out.ok, false);
    assert.equal(out.stopped, 'Build the extension (npm run build)');
    assert.ok(out.report && fs.existsSync(out.report));
    const text = fs.readFileSync(out.report!, 'utf8');
    assert.match(text, /Step: Build the extension/);
    assert.match(text, /Exit code: 101/);
    assert.match(text, /error: something broke/);
    assert.ok(!text.includes(r.home), 'the home folder is shortened to ~');
    assert.match(text, /nothing sends it anywhere/);
    assert.deepEqual(r.steps.map((s) => s.cmd), ['cargo', 'npm', 'npm'], 'the packaging step never ran');
    assert.ok(!r.rpc.some((c) => c.method === 'expose/markLocalBuild'), 'a failed build is not recorded as a local build');
    assert.deepEqual(r.ui.installed, []);
    assert.match(r.ui.warn[0]!, /Nothing was installed and your running J\.O\.B\.S is unchanged/);
    assert.deepEqual(r.ui.opened, [out.report], 'the Open report button opens it');
  } finally {
    r.done();
  }
});

test('Rebuild without an exposed source copy says so and runs nothing', async () => {
  for (const [opts, stopped] of [
    [{ exposed: false }, 'not-exposed'],
    [{ present: false }, 'no-source'],
    [{ withSource: false }, 'no-source'],
  ] as const) {
    const r = rig(opts);
    try {
      const out = await r.engine.rebuild();
      assert.deepEqual(out, { ok: false, stopped });
      assert.deepEqual(r.steps, []);
    } finally {
      r.done();
    }
  }
});

test('knownForPatch: the hosts and repos of the settings, so a patch never carries them; github.com is public', async () => {
  const { knownForPatch } = await import('./source.js');
  const k = knownForPatch({
    repos: ['ghe.acme.example.test/acme-org/payments', 'acme-org/web', undefined, 'not a repo'],
    urls: ['https://jira.acme.example.test/', 'ghe.acme.example.test', 'https://github.com', undefined, ''],
  });
  assert.deepEqual(k.hosts.sort(), ['ghe.acme.example.test', 'jira.acme.example.test']);
  assert.deepEqual(k.repos.sort(), ['acme-org/payments', 'acme-org/web']);
});

import { patchDigest } from './source.js';

const PATCH = [
  'diff --git a/extension/src/a.ts b/extension/src/a.ts',
  '--- a/extension/src/a.ts',
  '+++ b/extension/src/a.ts',
  '@@ -1,2 +1,4 @@',
  '-old();',
  '+// Caveat 7: keep the float wide while the pointer stays on the row.',
  '+const x = 1; // trailing code comments are code, not prose',
  '+  /** Leaving the float for its row is not leaving the row. */',
  'diff --git a/extension/README.md b/extension/README.md',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/extension/README.md',
  '+# Title',
  '+A line of prose on ghe.acme.example.test.',
].join('\n');

test('Caveat 8: the patch digest is each file with its counts and the comment lines it added, never the code', () => {
  const d = patchDigest(PATCH);
  assert.match(d, /^extension\/src\/a\.ts \(\+3 -1\)$/m);
  assert.match(d, /^  Caveat 7: keep the float wide while the pointer stays on the row\.$/m);
  assert.match(d, /^  Leaving the float for its row is not leaving the row\.$/m, 'the comment closer is dropped');
  assert.doesNotMatch(d, /const x = 1/);
  assert.match(d, /^extension\/README\.md \(new, \+2 -0\)$/m);
  assert.ok(patchDigest(PATCH, { maxChars: 60 }).includes('more file(s)'), 'capped, and says so');
});

test('Caveat 8: the What and why is the person\'s title over the model\'s note; the model reads the redacted digest; no model -> the title alone', async () => {
  const seen: { title: string; changes: string }[] = [];
  const r = rig({ prompt: async () => 'Cockpit fixes', sourcePatch: PATCH, writeNote: async (i) => (seen.push(i), 'Fixes the hover.\n\n## Changes\n- The float holds.') });
  try {
    assert.equal(await r.engine.diffEdits(), true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.title, 'Cockpit fixes');
    assert.match(seen[0]!.changes, /<host-1>/, 'the digest went through the redaction before the model');
    assert.doesNotMatch(seen[0]!.changes, /ghe\.acme\.example\.test/);
    const call = r.rpc.find((c) => c.method === 'expose/patchPackage')!;
    assert.equal(call.params.note, '## Cockpit fixes\n\nFixes the hover.\n\n## Changes\n- The float holds.');
    assert.equal(r.rpc.find((c) => c.method === 'expose/sanitize')!.params.source, true, 'source-code mode, with the known hosts');
  } finally {
    r.done();
  }
  const quiet = rig({ prompt: async () => 'Just the title', sourcePatch: PATCH, writeNote: async () => undefined });
  try {
    await quiet.engine.diffEdits();
    assert.equal(quiet.rpc.find((c) => c.method === 'expose/patchPackage')!.params.note, 'Just the title');
  } finally {
    quiet.done();
  }
  const broken = rig({ prompt: async () => 'T', sourcePatch: PATCH, writeNote: async () => { throw new Error('model down'); } });
  try {
    await broken.engine.diffEdits();
    assert.equal(broken.rpc.find((c) => c.method === 'expose/patchPackage')!.params.note, 'T');
    assert.ok(broken.ui.output.some((l) => /could not be written by the model/.test(l)));
  } finally {
    broken.done();
  }
});
