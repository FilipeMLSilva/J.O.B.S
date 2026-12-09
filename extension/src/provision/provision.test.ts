// Repository provisioning against a FAKE GitHub port (no network). (a) a full run in order, branch protection last; (b) a re-run is idempotent; (c) a failure mid-way stops and names what
// exists; (d) never public without explicit confirmation; (e) a changed spec after approval asks again; (f) autonomy cannot approve; (g) secret values are never sent; (h) the devActions route replaces
// "not supported yet".

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LmToolDeps } from '../lmtools/core.js';
import { lmToolActionPorts } from '../lmtools/devActionPorts.js';
import { territoryOf } from '../devagent/conductor/territory.js';
import { createsFor, effectiveSubPlan, planForTest } from '../devagent/pipeline/devTestKit.js';
import { executeActions, validateActions, type ActionScope } from '../devagent/pipeline/devActions.js';
import type { PlanCreate } from '../devagent/pipeline/planContract.js';
import { hardlines } from '../hardlines/index.js';
import { runProvision, type ProvisionPort, type RepoRef } from './executor.js';
import { clearProvisioned, provisionedLines, provisionedSection, recordProvisioned } from './handover.js';
import { GhProvisionPort } from './ghPort.js';
import { approvalHash, parseProvisionSpec, type ProvisionSpec } from './spec.js';
import { provisionAddTeamArgs, provisionCreateEnvironmentArgs, provisionCreateLabelArgs, provisionCreateRepoArgs, provisionProtectionArgs } from '../github/gh.js';

class FakePort implements ProvisionPort {
  calls: string[] = [];
  repos = new Map<string, { visibility: string; description?: string }>();
  clones = new Set<string>();
  routed = new Set<string>();
  teams: string[] = [];
  labels: string[] = [];
  envs: string[] = [];
  secrets: string[] = [];
  protection = false;
  failOn: string | undefined;
  createdVisibility: string | undefined;
  private hit(c: string): void {
    this.calls.push(c);
    if (this.failOn === c.split(' ')[0]) throw new Error(`${c} exploded`);
  }
  private k = (r: RepoRef): string => `${r.owner}/${r.name}`;
  async getRepo(r: RepoRef) {
    this.calls.push('getRepo');
    const x = this.repos.get(this.k(r));
    return x ? { url: `https://github.example/${this.k(r)}`, visibility: x.visibility, defaultBranch: 'main', description: x.description ?? '' } : undefined;
  }
  async createRepo(r: RepoRef, o: { visibility: string; description: string }) {
    this.hit(`createRepo ${o.description}`);
    this.createdVisibility = o.visibility;
    this.repos.set(this.k(r), { visibility: o.visibility, description: o.description });
    return { url: `https://github.example/${this.k(r)}`, defaultBranch: 'main' };
  }
  async findClone(r: RepoRef) {
    return this.clones.has(this.k(r)) ? `/w/${r.name}` : undefined;
  }
  async clone(r: RepoRef) {
    this.hit('clone');
    this.clones.add(this.k(r));
    return `/w/${r.name}`;
  }
  async routingHas(r: RepoRef) {
    return this.routed.has(this.k(r));
  }
  async routingAdd(r: RepoRef) {
    this.hit('routingAdd');
    this.routed.add(this.k(r));
  }
  async listTeams() {
    return this.teams.map((name) => ({ name, permission: 'push' }));
  }
  async addTeam(_r: RepoRef, t: string) {
    this.hit(`addTeam ${t}`);
    this.teams.push(t);
  }
  async listLabels() {
    return this.labels;
  }
  async createLabel(_r: RepoRef, l: { name: string }) {
    this.hit(`createLabel ${l.name}`);
    this.labels.push(l.name);
  }
  async listEnvironments() {
    return this.envs;
  }
  async createEnvironment(_r: RepoRef, n: string) {
    this.hit(`createEnvironment ${n}`);
    this.envs.push(n);
  }
  async listSecretNames() {
    return this.secrets;
  }
  async hasProtection() {
    return this.protection;
  }
  async setProtection() {
    this.hit('setProtection');
    this.protection = true;
  }
  mutations = (): string[] => this.calls.filter((c) => c !== 'getRepo');
}

const SPEC_INPUT = {
  owner: 'acme',
  name: 'new-svc',
  description: 'The new service',
  teams: [{ name: 'backend', permission: 'push' }],
  labels: [{ name: 'service', color: 'aabbcc' }],
  environments: ['staging'],
  secretNames: ['API_TOKEN'],
  branchProtection: { branch: 'main', requiredReviews: 1, requiredChecks: ['ci'] },
};
const specOf = (over: Record<string, unknown> = {}): ProvisionSpec => {
  const p = parseProvisionSpec({ ...SPEC_INPUT, ...over });
  assert.ok(p.ok, p.ok ? '' : p.reason);
  return p.spec;
};

test('(a) a full run goes in order: repository, clone, routing, teams, labels, environments, secret names, branch protection LAST', async () => {
  const port = new FakePort();
  const r = await runProvision(specOf(), { port, runId: 'ABC-1-x' });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(port.mutations().map((c) => c.split(' ')[0]), ['createRepo', 'clone', 'routingAdd', 'addTeam', 'createLabel', 'createEnvironment', 'setProtection']);
  assert.equal(port.mutations().at(-1), 'setProtection', 'protection is last');
  assert.match(port.calls.find((c) => c.startsWith('createRepo'))!, /Written by J\.O\.B\.S — run ABC-1-x/, 'the description carries the provenance marker');
  assert.equal(r.url, 'https://github.example/acme/new-svc');
  assert.deepEqual(r.needsYou.length, 1, 'the missing secret NAME is the person\'s');
  assert.match(r.needsYou[0]!, /API_TOKEN/);
});

test('(b) a re-run is idempotent: it finds the existing pieces and makes no create call', async () => {
  const port = new FakePort();
  await runProvision(specOf(), { port, runId: 'r1' });
  port.calls = [];
  const again = await runProvision(specOf(), { port, runId: 'r1' });
  assert.equal(again.ok, true);
  assert.deepEqual(port.mutations(), [], 'no duplicate calls');
  assert.ok(again.steps.filter((s) => s.step !== 'secret API_TOKEN').every((s) => s.status === 'existed'), JSON.stringify(again.steps));
});

test('(b2) a re-run after a partial run does only what is missing', async () => {
  const port = new FakePort();
  port.failOn = 'createLabel';
  const first = await runProvision(specOf(), { port, runId: 'r1' });
  assert.equal(first.ok, false);
  port.failOn = undefined;
  port.calls = [];
  const second = await runProvision(specOf(), { port, runId: 'r1' });
  assert.equal(second.ok, true);
  assert.deepEqual(port.mutations().map((c) => c.split(' ')[0]), ['createLabel', 'createEnvironment', 'setProtection']);
});

test('(c) a failure mid-way stops (no later step runs, protection untouched) and names what exists, with a Needs-you item', async () => {
  const port = new FakePort();
  port.failOn = 'createEnvironment';
  const lines: string[] = [];
  const r = await runProvision(specOf(), { port, runId: 'r1', record: { append: async (e: { action: string }) => void lines.push(e.action) } as never });
  assert.equal(r.ok, false);
  assert.ok(!port.calls.includes('setProtection'), 'protection never ran');
  assert.equal(port.protection, false);
  assert.match(r.text, /STOPPED/);
  assert.match(r.text, /What exists now: .*repository acme\/new-svc.*team backend.*label service/);
  assert.equal(r.steps.at(-1)!.status, 'failed');
  assert.ok(r.needsYou.some((n) => /environments failed/.test(n)));
  assert.ok(lines.includes('provision:repository') && lines.includes('provision:environments'), `every step is recorded: ${lines.join(',')}`);
});

test('(d) never public without explicit confirmation: private by default; public or internal without the confirmation creates NOTHING', async () => {
  const port = new FakePort();
  assert.equal(specOf().visibility, 'private', 'private is the default');
  await runProvision(specOf(), { port, runId: 'r1' });
  assert.equal(port.createdVisibility, 'private');
  const p2 = new FakePort();
  const r = await runProvision(specOf({ visibility: 'public' }), { port: p2, runId: 'r1' });
  assert.equal(r.ok, false);
  assert.deepEqual(p2.calls, [], 'no call at all');
  assert.match(r.text, /explicit confirmation/);
  const r3 = await runProvision(specOf({ visibility: 'internal' }), { port: new FakePort(), runId: 'r1' });
  assert.equal(r3.ok, false);
  const p4 = new FakePort();
  const r4 = await runProvision(specOf({ visibility: 'public' }), { port: p4, runId: 'r1', confirmedVisibility: true });
  assert.equal(r4.ok, true);
  assert.equal(p4.createdVisibility, 'public');
});

test('(d2) the playbook gives the default visibility and a different one in the action is refused', () => {
  const pb = { name: 'new-svc', owner: 'acme', visibility: 'private' };
  assert.ok(parseProvisionSpec({}, { playbook: pb }).ok);
  const bad = parseProvisionSpec({ visibility: 'public' }, { playbook: pb });
  assert.ok(!bad.ok && /playbook's is private/.test(bad.reason));
});

test('(g) secret values are never sent: the spec has no field for one, and the port has no call that could carry one', async () => {
  for (const bad of [{ secrets: { API_TOKEN: 'hunter2' } }, { secretValues: { A: 'b' } }, { secretNames: [{ name: 'A', value: 'b' }] }, { secretNames: ['A=hunter2'] }, { secretNames: ['has space'] }]) {
    assert.equal(parseProvisionSpec({ ...SPEC_INPUT, ...bad }).ok, false, JSON.stringify(bad));
  }
  const port = new FakePort();
  const r = await runProvision(specOf(), { port, runId: 'r1' });
  assert.ok(!JSON.stringify(port.calls).includes('hunter2'));
  assert.ok(!r.text.includes('hunter2'));
  const writes = Object.getOwnPropertyNames(GhProvisionPort.prototype).filter((n) => /secret/i.test(n));
  assert.deepEqual(writes, ['listSecretNames'], 'the production port can only LIST secret names');
  const argv = [provisionCreateRepoArgs('h', 'o', 'n', 'private', 'd', false), provisionAddTeamArgs('h', 'o', 'n', 't', 'push'), provisionCreateLabelArgs('h', 'o', 'n', { name: 'l' }), provisionCreateEnvironmentArgs('h', 'o', 'n', 'e'), provisionProtectionArgs('h', 'o', 'n', { branch: 'main', requiredReviews: 1, requiredChecks: ['ci'] })].flat();
  assert.ok(!argv.some((a) => /secret/i.test(a)), 'no argv builder touches secrets');
  assert.ok(!argv.some((a) => /DELETE|PATCH|transfer|rename/i.test(a)), 'no delete, rename, patch or transfer');
});

test('spec parsing is strict: unknown fields, permissions and name patterns are rejected with the reason', () => {
  const rej = (x: Record<string, unknown>, re: RegExp, opts = {}): void => {
    const p = parseProvisionSpec({ ...SPEC_INPUT, ...x }, opts);
    assert.ok(!p.ok && re.test(p.reason), p.ok ? 'accepted' : p.reason);
  };
  rej({ deleteAfter: true }, /no field "deleteAfter"/);
  rej({ teams: [{ name: 'a', permission: 'root' }] }, /permission "root"/);
  rej({ name: '../x' }, /not a plain repository name/);
  rej({}, /configured name pattern/, { namePattern: /^acme\/(svc|team)-[a-z0-9-]+$/ });
  rej({ branchProtection: { branch: 'main', force: true } }, /unknown field "force"/);
  assert.ok(parseProvisionSpec({ ...SPEC_INPUT, name: 'svc-new' }, { namePattern: /^acme\/(svc|team)-[a-z0-9-]+$/ }).ok);
  const host = parseProvisionSpec({ ...SPEC_INPUT, owner: 'ghe.example.test/acme' });
  assert.ok(host.ok && host.spec.host === 'ghe.example.test' && host.spec.owner === 'acme');
});

// ---- the approval and the route (e, f, h) ------------------------------------------------------------------------------------------------------

const REPO_CREATE: PlanCreate = { kind: 'repo', tool: 'jobs_provisionRepo', spec: { name: 'new-svc' }, criterion: 1, playbook: { name: 'new-svc', owner: 'acme', visibility: 'private', purpose: 'p', initialContent: 'readme', branchProtection: 'main', noSecrets: 'none' } };
function scope(): ActionScope {
  const plan = planForTest(['repo.provision'], [REPO_CREATE]);
  return { territory: territoryOf(effectiveSubPlan(plan)), creates: createsFor(plan), key: 'ABC-1' };
}
const action = (args: Record<string, unknown> = {}) => ({ tool: 'jobs_provisionRepo', createRef: 0, args: { ...SPEC_INPUT, ...args } });
const deps = { sidecar: { request: async <T,>(m: string) => (m === 'control/status' ? { stopped: false } : { mode: 'dev' }) as T }, degraded: () => undefined, storagePath: '/s', trace: () => undefined } as unknown as LmToolDeps;

function wired(answer: (text: string, hash: string) => Promise<boolean>) {
  const port = new FakePort();
  const asked: { text: string; hash: string }[] = [];
  const results: string[] = [];
  const ports = lmToolActionPorts({ defs: [], deps, provision: { port, ask: (text, hash) => (asked.push({ text, hash }), answer(text, hash)), onResult: (t, r) => results.push(`${t}:${r.repo}`) } });
  return { port, asked, ports, results };
}

test('(h) the devActions route replaces "not supported yet": a valid repo create is accepted, approved by the person, then the fixed executor runs it', async () => {
  const v = validateActions([action()], scope());
  assert.deepEqual(v.refused, []);
  assert.equal(v.accepted.length, 1);
  assert.equal(v.accepted[0]!.input.visibility, 'private');
  const w = wired(async () => true);
  const out = await executeActions([action()], scope(), w.ports);
  assert.deepEqual(out.map((o) => o.status), ['ran'], JSON.stringify(out));
  assert.equal(w.asked.length, 1, 'ONE approval');
  assert.match(w.asked[0]!.text, /CREATE the repository acme\/new-svc/);
  assert.match(w.asked[0]!.text, /Visibility: PRIVATE/);
  assert.equal(w.port.mutations().at(-1), 'setProtection');
  assert.deepEqual(w.results, ['ABC-1:acme/new-svc']);
  assert.ok(!JSON.stringify(out).includes('not supported yet'));
});

test('(h2) an invalid spec in an action is refused at validation with the reason, and goes back to Development', async () => {
  const v = validateActions([action({ secretValue: 'x' })], scope());
  assert.equal(v.accepted.length, 0);
  assert.match(v.refused[0]!.reason, /no field "secretValue"/);
  const w = wired(async () => true);
  const out = await executeActions([action({ visibility: 'public' })], scope(), w.ports);
  assert.equal(out[0]!.status, 'refused');
  assert.match(out[0]!.reason!, /playbook's is private/);
  assert.equal(w.asked.length, 0);
});

test('a "no" from the person creates nothing', async () => {
  const w = wired(async () => false);
  const out = await executeActions([action()], scope(), w.ports);
  assert.equal(out[0]!.status, 'declined');
  assert.deepEqual(w.port.mutations(), []);
});

test('(e) a changed spec after approval asks again: the approval is tied to the hash of the spec and the state that was read', async () => {
  const a = specOf();
  const b = specOf({ environments: ['staging', 'prod'] });
  assert.notEqual(approvalHash(a, { exists: false }), approvalHash(b, { exists: false }));
  assert.notEqual(approvalHash(a, { exists: false }), approvalHash(a, { exists: true, visibility: 'private' }), 'a repo that appeared since the read is a different question');
  const w = wired(async () => true);
  await executeActions([action()], scope(), w.ports);
  assert.equal(w.asked.length, 1);
  const s2 = scope();
  await executeActions([action({ environments: ['staging', 'prod'] })], s2, w.ports);
  assert.equal(w.asked.length, 2, 'the changed spec was asked again');
  assert.notEqual(w.asked[0]!.hash, w.asked[1]!.hash);
});

test('(e2) a repository that appears between the approval and the run asks again, and a "no" then creates nothing', async () => {
  let n = 0;
  const w = wired(async () => ++n === 1);
  const gate = await w.ports.gate('jobs_provisionRepo', { ...action().args, ticket: 'ABC-1', why: 'x' });
  assert.equal(gate.kind, 'wait');
  assert.deepEqual(await (gate as { settled: Promise<unknown> }).settled, { approved: true });
  w.port.repos.set('acme/new-svc', { visibility: 'private' }); // someone created it meanwhile
  const ran = await w.ports.run('jobs_provisionRepo', { ...action().args, ticket: 'ABC-1', why: 'x' });
  assert.equal(w.asked.length, 2, 'asked again');
  assert.equal(ran.ok, false);
  assert.match(ran.text, /changed since it was approved/);
  assert.deepEqual(w.port.mutations(), []);
});

test('(f) autonomy cannot approve: no input flag, no Warn, and no missing wiring ever runs it without the person; the gate is always a wait for the person', async () => {
  const w = wired(async () => false);
  const flagged = { ...action().args, confirmedByPerson: true, autonomous: true, 'skip.repoCreate': true, ticket: 'ABC-1', why: 'x' };
  const g = await w.ports.gate('jobs_provisionRepo', flagged);
  assert.equal(g.kind, 'refuse', 'an unknown flag is not a field: it is refused, not obeyed');
  const clean = { ...action().args, ticket: 'ABC-1', why: 'x' };
  assert.equal((await w.ports.gate('jobs_provisionRepo', clean)).kind, 'wait');
  const lines: string[] = [];
  hardlines.configure({ warn: () => ['repo-create-asks'], trace: (l) => lines.push(l) });
  try {
    const gw = await w.ports.gate('jobs_provisionRepo', clean);
    assert.equal(gw.kind, 'wait', 'Warn does not remove the question');
    assert.ok(lines.some((l) => /repo-create-asks/.test(l)), 'Warn leaves an amber line');
  } finally {
    hardlines.reset();
  }
  const bare = lmToolActionPorts({ defs: [], deps });
  assert.equal((await bare.gate('jobs_provisionRepo', clean)).kind, 'refuse');
  assert.equal((await bare.run('jobs_provisionRepo', clean)).ok, false);
  const { RULE_IDS, STRUCTURAL_IDS } = await import('../hardlines/registry.js');
  assert.ok(!(RULE_IDS as readonly string[]).includes('repo-create-asks'), 'R0: not a switchable rule any more');
  assert.ok((STRUCTURAL_IDS as readonly string[]).includes('repo-create-asks'), 'R0: an always-ask structural entry');
});

test('the Provisioned handover: the repo URL, what was set, what was skipped, in submission.md and in the handoff context', async () => {
  clearProvisioned();
  const port = new FakePort();
  const r = await runProvision(specOf({ branchProtection: 'none' }), { port, runId: 'r1' });
  recordProvisioned('abc-1', r);
  const md = provisionedLines('ABC-1').join('\n');
  assert.match(md, /^## Provisioned/);
  assert.match(md, /acme\/new-svc \(https:\/\/github\.example\/acme\/new-svc\): provisioned/);
  assert.match(md, /Set: .*repository \(created\).*label service \(created\)/);
  assert.match(md, /Skipped: branch protection: the plan names none/);
  assert.match(md, /Needs you: set the value of secret API_TOKEN/);
  assert.match(provisionedSection('ABC-1'), /^provisioned \(J\.O\.B\.S's own record/);
  assert.equal(provisionedSection('ABC-2'), '');
  clearProvisioned();
});
