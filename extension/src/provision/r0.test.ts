// Three pre-release fixes to Provision, all against a FAKE GitHub port (no network). (1) the Provisioned store survives a reload and reaches the multi-repo sink;
// (2) an existing repo is completed ONLY when J.O.B.S created it for this ticket or run; (3) repo-create-asks is an always-ask STRUCTURAL entry, not a Warn-able rule.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hardlines } from '../hardlines/index.js';
import { HARDLINES, RULE_IDS, STRUCTURAL_HARDLINES, STRUCTURAL_IDS } from '../hardlines/registry.js';
import { runProvision, type ProvisionPort, type RepoRef } from './executor.js';
import { clearProvisioned, loadProvisioned, provisionedLines, recordProvisioned, setProvisionedStore } from './handover.js';
import { parseProvisionSpec } from './spec.js';

class Fake implements ProvisionPort {
  calls: string[] = [];
  existing: { description: string } | undefined;
  async getRepo(_r: RepoRef) {
    this.calls.push('getRepo');
    return this.existing ? { url: 'https://github.example/acme/svc', visibility: 'private', defaultBranch: 'main', description: this.existing.description } : undefined;
  }
  async createRepo(_r: RepoRef, o: { visibility: string; description: string }) {
    this.calls.push('createRepo');
    this.existing = { description: o.description };
    return { url: 'https://github.example/acme/svc', defaultBranch: 'main' };
  }
  async findClone() {
    return undefined;
  }
  async clone() {
    this.calls.push('clone');
    return '/w/svc';
  }
  async routingHas() {
    return false;
  }
  async routingAdd() {
    this.calls.push('routingAdd');
  }
  async listTeams() {
    return [];
  }
  async addTeam() {
    this.calls.push('addTeam');
  }
  async listLabels() {
    return [];
  }
  async createLabel() {
    this.calls.push('createLabel');
  }
  async listEnvironments() {
    return [];
  }
  async createEnvironment() {
    this.calls.push('createEnvironment');
  }
  async listSecretNames() {
    return [];
  }
  async hasProtection() {
    return false;
  }
  async setProtection() {
    this.calls.push('setProtection');
  }
  mutations = (): string[] => this.calls.filter((c) => c !== 'getRepo');
}

const specWith = (description: string) => {
  const p = parseProvisionSpec({ owner: 'acme', name: 'svc', description, teams: [{ name: 'backend', permission: 'push' }], labels: [], environments: [], secretNames: [], branchProtection: 'none' });
  assert.ok(p.ok, p.ok ? '' : p.reason);
  return p.spec;
};
const spec = specWith('A service');

test('R0-1: a Provisioned record is written to a JSON file atomically, and a fresh load shows it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-r0-'));
  try {
    const file = join(dir, 'provisioned.json');
    clearProvisioned();
    setProvisionedStore(file);
    const r = await runProvision(spec, { port: new Fake(), runId: 'ABC-1-provision' });
    recordProvisioned('abc-1', r);
    assert.ok(existsSync(file), 'the store file exists');
    assert.deepEqual(readdirSync(dir), ['provisioned.json'], 'no temp file is left behind');
    JSON.parse(readFileSync(file, 'utf8'));
    clearProvisioned(); // the window "restarts": memory is empty
    setProvisionedStore(undefined);
    assert.deepEqual(provisionedLines('ABC-1'), []);
    loadProvisioned(file); // a fresh load
    assert.match(provisionedLines('ABC-1').join('\n'), /acme\/svc .*provisioned/);
  } finally {
    setProvisionedStore(undefined);
    clearProvisioned();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R0-1: a missing or corrupt store file loads as empty and never throws', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-r0-'));
  try {
    clearProvisioned();
    loadProvisioned(join(dir, 'nope.json'));
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{ not json', 'utf8');
    loadProvisioned(bad);
    assert.deepEqual(provisionedLines('ABC-1'), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R0-1: the multi-repo sink path (deliverMany saveAll) includes the Provisioned section', () => {
  const text = readFileSync(join(__dirname, '..', 'devagent', 'pipeline', 'publish.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const saveAll = text.slice(text.indexOf('const saveAll'), text.indexOf('for (const d of repos)'));
  assert.match(saveAll, /provisionedLines\(key\)/, 'the sink writes the Provisioned lines for the ticket');
});

test('R0-2: a foreign existing repo is refused: "repo exists and was not created by J.O.B.S", ZERO mutating calls, a Needs-you item', async () => {
  const port = new Fake();
  port.existing = { description: "Someone else's service" };
  const r = await runProvision(spec, { port, runId: 'ABC-1-provision' });
  assert.equal(r.ok, false);
  assert.match(r.text, /repo exists and was not created by J\.O\.B\.S/);
  assert.deepEqual(port.mutations(), []);
  assert.ok(r.needsYou.length > 0 && /not created by J\.O\.B\.S/.test(r.needsYou.join(' ')));
});

test('R0-2: a marker for ANOTHER ticket or run is foreign too; the marker for this run, or this ticket, is completed', async () => {
  const other = new Fake();
  other.existing = { description: 'A service | Written by J.O.B.S — run XYZ-9-provision' };
  assert.equal((await runProvision(spec, { port: other, runId: 'ABC-1-provision', ticket: 'ABC-1' })).ok, false);
  assert.deepEqual(other.mutations(), []);
  const same = new Fake();
  same.existing = { description: 'A service | Written by J.O.B.S — run ABC-1-provision' };
  const done = await runProvision(spec, { port: same, runId: 'ABC-1-provision' });
  assert.equal(done.ok, true, done.text);
  assert.ok(same.mutations().includes('clone'), 'a J.O.B.S-marked repo is completed as before');
  const sameTicket = new Fake();
  sameTicket.existing = { description: 'A service | Written by J.O.B.S — run ABC-1-earlier' };
  assert.equal((await runProvision(spec, { port: sameTicket, runId: 'ABC-1-later', ticket: 'ABC-1' })).ok, true);
});

test('R0-2: a long description cannot push the marker off the end', async () => {
  const long = specWith('x'.repeat(300));
  const port = new Fake();
  await runProvision(long, { port, runId: 'ABC-1-provision' });
  assert.match(port.existing!.description, /Written by J\.O\.B\.S — run ABC-1-provision$/);
  const again = await runProvision(long, { port, runId: 'ABC-1-provision' });
  assert.equal(again.ok, true, again.text);
});

test('R0-3: repo-create-asks is no longer a rule: not in RULE_IDS, not in the jobs.rules.warn enum; it is a structural entry', () => {
  assert.ok(!(RULE_IDS as readonly string[]).includes('repo-create-asks'));
  assert.ok(!HARDLINES.some((h) => h.id === 'repo-create-asks'));
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { contributes: { configuration: { properties: Record<string, { items?: { enum?: string[] } }> } } };
  assert.ok(!pkg.contributes.configuration.properties['jobs.rules.warn']!.items!.enum!.includes('repo-create-asks'));
  assert.ok((STRUCTURAL_IDS as readonly string[]).includes('repo-create-asks'));
  assert.ok(STRUCTURAL_HARDLINES.some((h) => h.id === 'repo-create-asks' && h.kind === 'structural'));
});

test('R0-3: a warn value naming repo-create-asks is ignored with one amber line and the question is still asked', () => {
  const lines: string[] = [];
  hardlines.configure({ warn: () => ['repo-create-asks'], trace: (l) => lines.push(l) });
  try {
    assert.equal(hardlines.check('repo-create-asks', 'creating acme/svc'), 'refuse');
    assert.equal(hardlines.warnedRules().has('repo-create-asks'), false);
    assert.equal(lines.filter((l) => /repo-create-asks is structural and is ALWAYS enforced/.test(l)).length, 1);
  } finally {
    hardlines.reset();
  }
});
