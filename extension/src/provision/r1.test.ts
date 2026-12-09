// A real-GitHub check created a repo PUBLIC although the spec said private (`POST user/repos` ignores `visibility`; the user endpoint takes `private`), and the executor
// reported "private" from the SPEC. All against a FAKE port (no network). (a) a fake that IGNORES the visibility field and always creates public; the read-back must stop the run at
// create; (b) the argv per endpoint; (c) every reported outcome comes from what the port returned, not from the spec.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { provisionCreateRepoArgs } from '../github/gh.js';
import { runProvision, type ProvisionPort, type RepoRef } from './executor.js';
import { parseProvisionSpec } from './spec.js';

interface Stored {
  visibility: string;
  description: string;
  owner: string;
  name: string;
  defaultBranch: string;
}

class Fake implements ProvisionPort {
  calls: string[] = [];
  repo: Stored | undefined;
  /** The real bug: the visibility field is ignored and the repo is always created public. */
  ignoreVisibility = false;
  /** What the port says about itself, regardless of the spec. */
  reportAs: Partial<Stored> = {};
  async getRepo(_r: RepoRef) {
    this.calls.push('getRepo');
    const s = this.repo;
    return s ? { url: 'https://github.example/acme/svc', visibility: s.visibility, defaultBranch: s.defaultBranch, description: s.description, owner: s.owner, name: s.name } : undefined;
  }
  async createRepo(r: RepoRef, o: { visibility: string; description: string }) {
    this.calls.push('createRepo');
    this.repo = { visibility: this.ignoreVisibility ? 'public' : o.visibility, description: o.description, owner: r.owner, name: r.name, defaultBranch: 'main', ...this.reportAs };
    return { url: 'https://github.example/acme/svc', defaultBranch: this.repo.defaultBranch };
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

const parsed = parseProvisionSpec({ owner: 'acme', name: 'svc', description: 'A service', teams: [{ name: 'backend', permission: 'push' }], labels: [{ name: 'bug' }], environments: ['dev'], secretNames: [], branchProtection: 'none' });
assert.ok(parsed.ok);
const spec = parsed.spec;

test('R1-a: a port that ignores the visibility field (creates PUBLIC) stops the run at create, with no further mutating call, and the Needs-you text names PUBLIC', async () => {
  const port = new Fake();
  port.ignoreVisibility = true;
  const r = await runProvision(spec, { port, runId: 'ABC-1-provision' });
  assert.equal(r.ok, false, r.text);
  assert.deepEqual(port.mutations(), ['createRepo'], 'nothing after the create');
  const need = r.needsYou.join(' ');
  assert.match(need, /PUBLIC/);
  assert.match(need, /private/);
  assert.ok(!r.steps.some((s) => s.step === 'repository' && s.status === 'created' && /private/.test(s.detail)), 'never reports "created (private)" for a public repo');
});

test('R1-a: an existing J.O.B.S-made repo that is public is not completed either', async () => {
  const port = new Fake();
  port.repo = { visibility: 'public', description: 'A service | Written by J.O.B.S — run ABC-1-provision', owner: 'acme', name: 'svc', defaultBranch: 'main' };
  const r = await runProvision(spec, { port, runId: 'ABC-1-provision' });
  assert.equal(r.ok, false, r.text);
  assert.deepEqual(port.mutations(), []);
  assert.match(r.needsYou.join(' '), /PUBLIC/);
});

test('R1-a: a name or owner that differs from the spec also stops the run and names the difference', async () => {
  const port = new Fake();
  port.reportAs = { name: 'svc-2' };
  const r = await runProvision(spec, { port, runId: 'ABC-1-provision' });
  assert.equal(r.ok, false, r.text);
  assert.deepEqual(port.mutations(), ['createRepo']);
  assert.match(r.needsYou.join(' '), /svc-2/);
  const other = new Fake();
  other.reportAs = { owner: 'someone' };
  const r2 = await runProvision(spec, { port: other, runId: 'ABC-1-provision' });
  assert.equal(r2.ok, false);
  assert.match(r2.needsYou.join(' '), /someone/);
});

test('R1-a: a matching repo still runs to the end', async () => {
  const port = new Fake();
  const r = await runProvision(spec, { port, runId: 'ABC-1-provision' });
  assert.equal(r.ok, true, r.text);
  assert.ok(port.mutations().includes('addTeam'));
});

test('R1-b: the user endpoint gets private=true/false; the org endpoint gets visibility', () => {
  const user = provisionCreateRepoArgs(undefined, 'me', 'svc', 'private', 'd', true);
  assert.ok(user.includes('user/repos'));
  assert.ok(user.some((a, i) => /^private=true$/.test(a) && (user[i - 1] === '-F' || user[i - 1] === '-f')), user.join(' '));
  assert.ok(!user.some((a) => /^visibility=/.test(a)), 'the user endpoint has no visibility field');
  const pub = provisionCreateRepoArgs(undefined, 'me', 'svc', 'public', 'd', true);
  assert.ok(pub.includes('private=false'));
  const org = provisionCreateRepoArgs(undefined, 'acme', 'svc', 'private', 'd', false);
  assert.ok(org.includes('orgs/acme/repos'));
  assert.ok(org.includes('visibility=private'));
  assert.ok(!org.some((a) => /^private=/.test(a)));
});

test('R1-c: the reported outcome is what the port returned, not the spec', async () => {
  const port = new Fake();
  port.reportAs = { visibility: 'PRIVATE', defaultBranch: 'trunk' };
  const r = await runProvision(spec, { port, runId: 'ABC-1-provision' });
  assert.equal(r.ok, true, r.text);
  const repoStep = r.steps.find((s) => s.step === 'repository')!;
  assert.equal(repoStep.status, 'created');
  assert.equal(repoStep.detail, 'PRIVATE, default branch trunk');
});
