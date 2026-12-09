import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { exposedSkip } from '../testLabOnly.js';

const EXTENSION_DIR = path.resolve(__dirname, '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(EXTENSION_DIR, 'package.json'), 'utf8')) as {
  contributes: {
    commands: { command: string; title: string }[];
    walkthroughs: { id: string; title: string; steps: { id: string; description: string; when?: string; media: { markdown: string } }[] }[];
  };
};
const walkthrough = pkg.contributes.walkthroughs.find((w) => w.id === 'jobs.getStarted');

test('package.json contributes the "Get started with J.O.B.S" walkthrough with its six steps', () => {
  assert.ok(walkthrough);
  assert.equal(walkthrough.title, 'Get started with J.O.B.S');
  assert.deepEqual(walkthrough.steps.map((s) => s.id), ['wizard', 'test', 'limitations', 'mac', 'expose', 'breakage']);
});

test('only the Mac step is gated, on macOS', () => {
  assert.deepEqual(walkthrough?.steps.filter((s) => s.when).map((s) => [s.id, s.when]), [['mac', 'isMac']]);
});

test('every walkthrough step points at a bundled markdown file that exists', () => {
  for (const step of walkthrough?.steps ?? []) {
    assert.ok(fs.existsSync(path.join(EXTENSION_DIR, step.media.markdown)), `${step.id}: ${step.media.markdown}`);
  }
});

test('every command a walkthrough step links to is contributed', () => {
  const contributed = new Set(pkg.contributes.commands.map((c) => c.command));
  for (const step of walkthrough?.steps ?? []) {
    for (const match of step.description.matchAll(/command:([\w.]+)/g)) {
      assert.ok(contributed.has(match[1]), `${step.id} links to ${match[1]}`);
    }
  }
});

test('the three first-run commands exist with their titles', () => {
  const titles = new Map(pkg.contributes.commands.map((c) => [c.command, c.title]));
  assert.equal(titles.get('jobs.getStarted'), 'J.O.B.S: Get started');
  assert.equal(titles.get('jobs.openChecklist'), 'J.O.B.S: Open checklist');
  assert.equal(titles.get('jobs.showKnownLimitations'), 'J.O.B.S: Known limitations');
});

// the lab checklist is left out of the shipped source copy (SOURCE-NOTES.md): there is nothing to compare with there.
test('guard: the bundled checklist matches the lab checklist (run `npm run sync-docs` if this fails)', { skip: exposedSkip('humanChecklist') }, () => {
  const lab = fs.readFileSync(path.join(EXTENSION_DIR, '..', 'HUMAN-CHECKLIST.md'));
  const bundled = fs.readFileSync(path.join(EXTENSION_DIR, 'media', 'docs', 'HUMAN-CHECKLIST.md'));
  assert.ok(lab.equals(bundled), 'media/docs/HUMAN-CHECKLIST.md has drifted from the lab HUMAN-CHECKLIST.md');
});

test('the cockpit Configuration sheet offers Settings, which opens the settings page (C12), which links to the wizard', () => {
  const render = fs.readFileSync(path.join(EXTENSION_DIR, 'src', 'cockpit', 'render.ts'), 'utf8');
  const panel = fs.readFileSync(path.join(EXTENSION_DIR, 'src', 'cockpit', 'panel.ts'), 'utf8');
  assert.match(render, /row\('settings', 'Settings'/);
  assert.match(panel, /settings: 'jobs\.openSettings'/);
});

test('SETUP.md does not call ServiceNow optional: ITSM is part of setup unless the person says they do not use it', () => {
  const setup = fs.readFileSync(path.join(EXTENSION_DIR, 'media', 'docs', 'SETUP.md'), 'utf8');
  assert.ok(!/^##\s+ServiceNow\s*\(optional\)/im.test(setup), 'the ServiceNow heading must not say optional');
  assert.match(setup, /^## ServiceNow\s*$/m);
  assert.match(setup, /jobs\.itsm\.enabled/);
});
