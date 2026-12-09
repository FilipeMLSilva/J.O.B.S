// F1: the instructions file is written and verified at one shared path, creating missing parent folders.
// Real filesystem, mkdtemp homes only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { INSTRUCTIONS_FILENAME, instructionsFilePathFor, userPromptsDirFor, probeInstructionsLocation, isEffectiveInstructionsDir } from './globalInstructionsStep.js';
import { WizardEngine, type WizardPaths, type WizardPorts } from './engine.js';
import { NodeFsPort } from './nodePorts.js';
import { FakeCommandRunner, FakeCopilotPort, FakeInstructionsConfigPort, FakeMcpLauncher, FakeProbePromptPort, FakeSecretInputPort, fixedCopilotChatDetector, fakeJiraFor } from './fakePorts.js';
import type { InstructionsConfigPort } from './ports.js';

/** The real port's behaviour, minus `vscode`: default folder from the host's own global storage path. */
class StorageBackedConfig implements InstructionsConfigPort {
  constructor(private readonly storage: string, private readonly setting: Record<string, boolean> | undefined, private readonly home?: string) {}
  async getInstructionsFilesLocations() {
    return this.setting;
  }
  async getDefaultPromptsDir() {
    return userPromptsDirFor(this.storage);
  }
  homeDir() {
    return this.home ?? '';
  }
  async isLocationActive(dir: string) {
    return isEffectiveInstructionsDir(this, dir);
  }
}

function engineFor(storage: string, setting?: Record<string, boolean>, home?: string) {
  const ports: WizardPorts = {
    runner: new FakeCommandRunner(),
    fs: new NodeFsPort(),
    detectCopilotChat: fixedCopilotChatDetector(true),
    copilot: new FakeCopilotPort(),
    probePrompt: new FakeProbePromptPort(),
    instructionsConfig: new StorageBackedConfig(storage, setting, home),
    mcpLauncher: new FakeMcpLauncher(() => ({})),
    jira: fakeJiraFor(),
    secrets: new FakeSecretInputPort('t'),
  };
  const paths: WizardPaths = { mcpConfigPath: path.join(storage, 'mcp.json'), scanInstructionsHintPath: instructionsFilePathFor(userPromptsDirFor(storage)), modeSettingsPath: path.join(storage, 'm.json'), memorySettingsPath: path.join(storage, 'mem.json') };
  return new WizardEngine(ports, paths);
}

function tempHome(): { home: string; done: () => void } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-home-'));
  return { home, done: () => fs.rmSync(home, { recursive: true, force: true }) };
}

for (const flavour of [
  { name: 'VS Code Stable', rel: ['Code', 'User', 'globalStorage', 'jobs.jobs'], prompts: ['Code', 'User', 'prompts'] },
  { name: 'VS Code Insiders', rel: ['Code - Insiders', 'User', 'globalStorage', 'jobs.jobs'], prompts: ['Code - Insiders', 'User', 'prompts'] },
  { name: 'a custom profile', rel: ['Code', 'User', 'profiles', '5a1b2c3d', 'globalStorage', 'jobs.jobs'], prompts: ['Code', 'User', 'profiles', '5a1b2c3d', 'prompts'] },
]) {
  test(`${flavour.name}: a fresh home with no prompts folder - preview, write, then verify passes, one path throughout`, async () => {
    const { home, done } = tempHome();
    try {
      const storage = path.join(home, 'with space', ...flavour.rel);
      // Neither the prompts folder nor the storage folder exists yet.
      assert.equal(fs.existsSync(path.join(home, 'with space')), false);
      const engine = engineFor(storage);
      const planned = await engine.planInstructions({ userPreferences: 'Answer briefly.' });
      const expected = path.join(home, 'with space', ...flavour.prompts, INSTRUCTIONS_FILENAME);
      assert.equal(planned.filePath, expected, 'the previewed path is the stored profile prompts path');
      assert.equal(fs.existsSync(expected), false);

      const written = await engine.approveInstructions(true);
      assert.deepEqual(written, { written: true });
      assert.equal(fs.existsSync(expected), true, 'the missing parent folders and the file were created');
      assert.match(fs.readFileSync(expected, 'utf8'), /applyTo: "\*\*"/);

      const proof = await engine.proveInstructionsLoaded();
      assert.equal(proof.ok, true, proof.detail);
      assert.equal(proof.detail, 'loaded');
    } finally {
      done();
    }
  });
}

test('before the write, verify says the file has not been written and what to press', async () => {
  const { home, done } = tempHome();
  try {
    const engine = engineFor(path.join(home, 'Code', 'User', 'globalStorage', 'jobs.jobs'));
    const planned = await engine.planInstructions({ userPreferences: '' });
    const proof = await engine.proveInstructionsLoaded();
    assert.equal(proof.ok, false);
    assert.ok(proof.detail.includes(planned.filePath), 'names the same path that was previewed');
    assert.match(proof.detail, /not been written yet/);
  } finally {
    done();
  }
});

test("Copilot's own default setting (workspace-relative .github/instructions) is not taken as the user-scope folder", async () => {
  const { home, done } = tempHome();
  try {
    const storage = path.join(home, 'Code', 'User', 'globalStorage', 'jobs.jobs');
    const config = new StorageBackedConfig(storage, { '.github/instructions': true });
    const probe = await probeInstructionsLocation(config);
    assert.equal(probe.source, 'default');
    assert.equal(probe.dir, userPromptsDirFor(storage));
    assert.deepEqual(probe.skippedRelative, ['.github/instructions']);

    const engine = engineFor(storage, { '.github/instructions': true });
    await engine.planInstructions({ userPreferences: '' });
    await engine.approveInstructions(true);
    assert.equal((await engine.proveInstructionsLoaded()).ok, true);
    assert.equal(fs.existsSync(path.join(process.cwd(), '.github', 'instructions', INSTRUCTIONS_FILENAME)), false, 'nothing is written relative to the working directory');
  } finally {
    done();
  }
});

// F1 (work Mac): the setting listed ~/.copilot/instructions; the file was written there and verify then failed
// because the unexpanded "~/..." never matched. The file now always lands in the profile prompts folder.
for (const [name, setting] of [
  ['no setting', undefined],
  ['existing entries (kept, untouched)', { '.github/instructions': true, '~/.copilot/instructions': true, '~/.claude/rules': true }],
  ['a disabled entry', { '~/.copilot/instructions': false }],
] as const) {
  test(`macOS-shaped home, ${name}: written to <profile>/User/prompts and verify passes`, async () => {
    const { home, done } = tempHome();
    try {
      const mac = path.join(home, 'Users', 'user');
      const storage = path.join(mac, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'jobs.jobs');
      const engine = engineFor(storage, setting ? { ...setting } : undefined, mac);
      const planned = await engine.planInstructions({ userPreferences: '' });
      assert.equal(planned.filePath, path.join(mac, 'Library', 'Application Support', 'Code', 'User', 'prompts', INSTRUCTIONS_FILENAME));
      await engine.approveInstructions(true);
      assert.equal((await engine.proveInstructionsLoaded()).ok, true);
      assert.equal(fs.existsSync(path.join(mac, '.copilot')), false, 'nothing written under ~/.copilot');
    } finally {
      done();
    }
  });
}

test('verify: an enabled ~ entry counts (expanded), a disabled one does not, the file elsewhere fails', async () => {
  const { home, done } = tempHome();
  try {
    const storage = path.join(home, 'Code', 'User', 'globalStorage', 'jobs.jobs');
    const tilde = path.join(home, '.copilot', 'instructions');
    assert.equal(await isEffectiveInstructionsDir(new StorageBackedConfig(storage, { '~/.copilot/instructions': true }, home), tilde), true);
    assert.equal(await isEffectiveInstructionsDir(new StorageBackedConfig(storage, { '~/.copilot/instructions': false }, home), tilde), false);
    assert.equal(await isEffectiveInstructionsDir(new StorageBackedConfig(storage, undefined, home), tilde), false);
  } finally {
    done();
  }
});

test('the scan looks where the file is written (one shared path function)', () => {
  const storage = path.join(os.tmpdir(), 'x', 'Code', 'User', 'globalStorage', 'jobs.jobs');
  assert.equal(instructionsFilePathFor(userPromptsDirFor(storage)), path.join(os.tmpdir(), 'x', 'Code', 'User', 'prompts', INSTRUCTIONS_FILENAME));
});

test('a write that does not land is an error, not a silent success', async () => {
  const { home, done } = tempHome();
  try {
    const engine = engineFor(path.join(home, 'Code', 'User', 'globalStorage', 'jobs.jobs'));
    await engine.planInstructions({ userPreferences: '' });
    // A file where the folder should be: the write cannot succeed and must say so.
    const blocker = path.join(home, 'Code', 'User', 'prompts');
    fs.mkdirSync(path.dirname(blocker), { recursive: true });
    fs.writeFileSync(blocker, 'not a folder');
    await assert.rejects(() => engine.approveInstructions(true));
  } finally {
    done();
  }
});
