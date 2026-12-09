// The real data flow of the Hardline move, through the REAL sidecar and a throwaway home (never the real ~/.copilot):
// 3 custom agents seeded, 2 integrated, Expose; the 2 are in J.O.B.S's agent folder, the 1 and the alien mechanism are in the
// backup with a manifest, state is untouched, "Diff my source edits" lists exactly the 2 as new sanitised files, and the
// restore brings the setup back byte for byte.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { EXPOSE_CONFIRM_LABEL, EXPOSE_DETAILS_LABEL, ExposeEngine, RESTORE_LABEL, type ExposeHost } from '../../src/expose/core';
import { rmDir, startSidecar, tmpDir, write, type RunningSidecar } from './support';

let side: RunningSidecar;
before(async () => {
  side = await startSidecar(() => ({ ok: true, text: '{}' }) as never);
});
after(() => side.stop());

function tree(dir: string, base = dir, out: Record<string, string | null> = {}): Record<string, string | null> {
  for (const name of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    const rel = path.relative(base, p).replace(/\\/g, '/');
    if (fs.statSync(p).isDirectory()) {
      out[rel] = null;
      tree(p, base, out);
    } else out[rel] = fs.readFileSync(p, 'utf8');
  }
  return out;
}

function seed(): { home: string; copilot: string; pkg: string } {
  const home = tmpDir('jobs-reg-hl-home-');
  const copilot = path.join(home, '.copilot');
  write(copilot, 'config.json', '{"firstLaunchAt":"x"}');
  write(copilot, 'session-state/s1/events.jsonl', '{}\n');
  write(copilot, 'memory/m.md', 'memory');
  write(copilot, 'agents/alpha.agent.md', '---\nname: alpha\ndescription: a\n---\nAsk jane.doe@corp.example.test before deploying.\n');
  write(copilot, 'agents/beta.agent.md', '---\nname: beta\ndescription: b\n---\nBeta.\n');
  write(copilot, 'agents/gamma.agent.md', '---\nname: gamma\ndescription: g\n---\nGamma.\n');
  write(copilot, 'skills/pdf/SKILL.md', 'skill');
  write(copilot, 'mcp-config.json', '{"mcpServers":{"x":{}}}');
  write(copilot, 'hooks/other.json', '{}');
  write(copilot, 'copilot-instructions.md', 'my own rules\n');
  const pkg = tmpDir('jobs-reg-hl-pkg-');
  write(pkg, 'Cargo.toml', '[workspace]\n');
  write(pkg, 'jobs-expose/agents/dev.agent.md', 'shipped dev\n');
  return { home, copilot, pkg };
}

function hostFor(home: string, pkg: string, pick: string | undefined, modals: { detail: string; buttons: string[] }[]): ExposeHost {
  let marker = false;
  return {
    homeDir: () => home,
    extensionVersion: () => '2.0.0',
    enabled: () => false,
    configuredPath: () => '',
    setEnabled: async () => undefined,
    exposedMarker: () => marker,
    setExposedMarker: (_r, on) => {
      marker = on;
    },
    sourceDir: () => pkg,
    reloadWindow: async () => undefined,
    openUserSettings: async () => undefined,
    routeSeed: () => undefined,
    info: async () => undefined,
    warn: async () => undefined,
    modal: async (_m, detail, buttons) => {
      modals.push({ detail, buttons });
      // The dialog is short; the full warning (with the plan) is read once through Read the full details, then the pick is answered.
      if (buttons.includes(EXPOSE_DETAILS_LABEL) && !modals.some((m) => m.buttons.length === 0)) return EXPOSE_DETAILS_LABEL;
      return buttons.includes(RESTORE_LABEL) ? RESTORE_LABEL : pick;
    },
    hasUninstallMarker: () => false,
    clearUninstallMarker: () => undefined,
    reveal: async () => undefined,
    openFile: async () => undefined,
    // The full warning goes first in the list, so `modals[0]` is the text the person read.
    openMarkdown: async (text) => void modals.unshift({ detail: text, buttons: [] }),
    log: () => undefined,
    integratedAgents: () => ['alpha', 'beta'],
  };
}

test('Expose moves the alien mechanism to the backup, adopts the 2 integrated agents, leaves state, and restore is exact', async () => {
  const { home, copilot, pkg } = seed();
  try {
    const before = tree(copilot);
    const modals: { detail: string; buttons: string[] }[] = [];
    const engine = new ExposeEngine(hostFor(home, pkg, EXPOSE_CONFIRM_LABEL, modals), side);
    assert.equal(await engine.expose(), true);

    // the warning listed it all
    assert.match(modals[0]!.detail, /MOVES to .*pre-expose/);
    assert.match(modals[0]!.detail, /agents\/gamma\.agent\.md/);
    assert.match(modals[0]!.detail, /ADOPTED .*: 2/);

    // 2 in J.O.B.S's agent folder, 1 in the backup only
    const jobsAgents = path.join(copilot, 'jobs', 'source', 'jobs-expose', 'agents');
    assert.deepEqual(fs.readdirSync(jobsAgents).sort(), ['alpha.agent.md', 'beta.agent.md', 'dev.agent.md']);
    const backups = path.join(home, '.copilot-backups');
    const [stamp] = fs.readdirSync(backups);
    assert.match(stamp!, /-pre-expose$/);
    const moved = path.join(backups, stamp!, 'moved');
    assert.ok(fs.existsSync(path.join(moved, 'agents', 'gamma.agent.md')), 'the agent that was not integrated is in the backup');
    assert.ok(!fs.existsSync(path.join(jobsAgents, 'gamma.agent.md')));
    for (const rel of ['skills/pdf/SKILL.md', 'mcp-config.json', 'hooks/other.json', 'copilot-instructions.md']) assert.ok(fs.existsSync(path.join(moved, rel)), `${rel} moved to the backup`);
    for (const rel of ['skills/pdf', 'mcp-config.json', 'hooks/other.json', 'copilot-instructions.md', 'agents/alpha.agent.md', 'agents/gamma.agent.md']) assert.ok(!fs.existsSync(path.join(copilot, rel)), `${rel} left ~/.copilot`);
    assert.ok(fs.existsSync(path.join(backups, stamp!, 'manifest.json')));
    // state untouched, byte for byte
    for (const rel of ['config.json', 'session-state/s1/events.jsonl', 'memory/m.md']) assert.equal(fs.readFileSync(path.join(copilot, rel), 'utf8'), before[rel], rel);

    // the diff: exactly the 2 as new files, sanitised
    const diff = await side.request<{ present: boolean; count: number; package?: { dir: string; adoptedAgents: string[] } }>('expose/patchPackage', { home });
    assert.equal(diff.package!.adoptedAgents.length, 2);
    const patch = fs.readFileSync(path.join(diff.package!.dir, 'improvement.patch'), 'utf8');
    assert.equal((patch.match(/^new file mode/gm) ?? []).length, 2);
    assert.ok(!patch.includes('jane.doe@corp.example.test'), 'the sanitiser ran over the agent file');
    assert.match(fs.readFileSync(path.join(diff.package!.dir, 'WHAT-AND-WHY.md'), 'utf8'), /Adopted user agents/);

    // the way back: clear the exposed folder (what a reinstall does), then restore
    rmDir(path.join(copilot, 'jobs'));
    const again: { detail: string; buttons: string[] }[] = [];
    assert.equal(await new ExposeEngine(hostFor(home, pkg, undefined, again), side).offerRestore(), true);
    const restored = tree(copilot);
    for (const [rel, text] of Object.entries(before)) assert.equal(restored[rel], text, `${rel} is back byte for byte`);
    assert.ok(!fs.existsSync(path.join(copilot, 'agents', 'jobs-user-alpha.agent.md')), 'the mirror is gone');
  } finally {
    rmDir(home);
    rmDir(pkg);
  }
});

test('Cancel at the warning moves nothing in the real home', async () => {
  const { home, copilot, pkg } = seed();
  try {
    const before = tree(copilot);
    const engine = new ExposeEngine(hostFor(home, pkg, 'Cancel', []), side);
    assert.equal(await engine.expose(), false);
    assert.deepEqual(tree(copilot), before);
    assert.ok(!fs.existsSync(path.join(home, '.copilot-backups')));
  } finally {
    rmDir(home);
    rmDir(pkg);
  }
});
