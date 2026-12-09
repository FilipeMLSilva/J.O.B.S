// `likeRepo` (copy the readable settings of an existing repository into the unset fields) and the Planner's `provision` block. Driven through the real entries, as provision.test.ts does:
// the action ports (`lmToolActionPorts` through `executeActions`) for the copy and the approval card, `parseStructuredPlan` + `planChecks` for the plan block. A FAKE GitHub port: no network.
// Written, NOT run (the 2.5.1 round rules): tomorrow's --full runs them.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LmToolDeps } from '../lmtools/core.js';
import { lmToolActionPorts } from '../lmtools/devActionPorts.js';
import { territoryOf } from '../devagent/conductor/territory.js';
import { createsFor, effectiveSubPlan } from '../devagent/pipeline/devTestKit.js';
import { executeActions, type ActionScope } from '../devagent/pipeline/devActions.js';
import { parseStructuredPlan, planChecks, withToolsets, type PlanEnv } from '../devagent/pipeline/planContract.js';
import type { ProvisionPort, RepoRef } from './executor.js';
import { GhProvisionPort } from './ghPort.js';
import type { LikeRepoRead } from './likeRepo.js';
import { provisionMergeOptionsArgs, provisionTopicsArgs } from './ghWrites.js';
import { inputOfSpec, parseProvisionSpec, type MergeOptions } from './spec.js';

const key = (r: RepoRef): string => `${r.owner}/${r.name}`;

/** The reference repository as the fake account can read it. A field set to a string is UNREADABLE with that reason. */
interface Reference {
  visibility: string;
  defaultBranch: string;
  topics: string[];
  merge: MergeOptions;
  protection: { requiredReviews: number; requiredChecks: string[] } | undefined;
  teams: { name: string; permission: string }[];
  labels: { name: string; color?: string }[];
  environments: string[];
  unreadable: Partial<Record<'protection' | 'teams' | 'labels' | 'environments' | 'topics', string>>;
}
const REFERENCE = (over: Partial<Reference> = {}): Reference => ({
  visibility: 'private',
  defaultBranch: 'trunk',
  topics: ['service', 'python'],
  merge: { allowSquashMerge: true, allowMergeCommit: false, deleteBranchOnMerge: true },
  protection: { requiredReviews: 2, requiredChecks: ['ci'] },
  teams: [{ name: 'ref-team', permission: 'maintain' }],
  labels: [{ name: 'service', color: 'aabbcc' }],
  environments: ['staging', 'prod'],
  unreadable: {},
  ...over,
});

class FakePort implements ProvisionPort {
  calls: string[] = [];
  repos = new Map<string, { visibility: string; description?: string; topics: string[]; merge: MergeOptions }>();
  teams: string[] = [];
  labels: string[] = [];
  envs: string[] = [];
  protection: { branch: string; requiredReviews: number; requiredChecks: string[] } | undefined;
  constructor(readonly ref: Reference | undefined, readonly refName = 'acme/ref-svc') {}
  mutations = (): string[] => this.calls.filter((c) => !c.startsWith('read') && c !== 'getRepo');
  async readSettings(r: RepoRef): Promise<LikeRepoRead> {
    this.calls.push(`readSettings ${key(r)}`);
    const none = { ok: false as const, why: 'unread' };
    if (!this.ref || key(r) !== this.refName) return { found: false, whyNot: 'GitHub answers not found', visibility: none, defaultBranch: none, topics: none, mergeOptions: none, protection: none, teams: none, labels: none, environments: none };
    const f = this.ref;
    const field = <T,>(name: keyof Reference['unreadable'], value: T) => (f.unreadable[name] ? { ok: false as const, why: `${name}: ${f.unreadable[name]!}` } : { ok: true as const, value });
    return {
      found: true,
      visibility: { ok: true, value: f.visibility },
      defaultBranch: { ok: true, value: f.defaultBranch },
      topics: field('topics', f.topics),
      mergeOptions: { ok: true, value: f.merge },
      protection: field('protection', f.protection),
      teams: field('teams', f.teams),
      labels: field('labels', f.labels),
      environments: field('environments', f.environments),
    };
  }
  async getRepo(r: RepoRef) {
    this.calls.push('getRepo');
    const x = this.repos.get(key(r));
    return x ? { url: `https://github.example/${key(r)}`, visibility: x.visibility, defaultBranch: 'main', description: x.description ?? '', owner: r.owner, name: r.name } : undefined;
  }
  async createRepo(r: RepoRef, o: { visibility: string; description: string }) {
    this.calls.push(`createRepo ${key(r)}`);
    this.repos.set(key(r), { visibility: o.visibility, description: o.description, topics: [], merge: {} });
    return { url: `https://github.example/${key(r)}`, defaultBranch: 'main' };
  }
  cloned = new Set<string>();
  routed = new Set<string>();
  async findClone(r: RepoRef) {
    return this.cloned.has(key(r)) ? `/w/${r.name}` : undefined;
  }
  async clone(r: RepoRef) {
    this.calls.push('clone');
    this.cloned.add(key(r));
    return `/w/${r.name}`;
  }
  async routingHas(r: RepoRef) {
    return this.routed.has(key(r));
  }
  async routingAdd(r: RepoRef) {
    this.calls.push('routingAdd');
    this.routed.add(key(r));
  }
  async listTeams() {
    return this.teams.map((name) => ({ name, permission: 'push' }));
  }
  async addTeam(_r: RepoRef, t: string, perm: string) {
    this.calls.push(`addTeam ${t} ${perm}`);
    this.teams.push(t);
  }
  async listLabels() {
    return this.labels;
  }
  async createLabel(_r: RepoRef, l: { name: string }) {
    this.calls.push(`createLabel ${l.name}`);
    this.labels.push(l.name);
  }
  async listEnvironments() {
    return this.envs;
  }
  async createEnvironment(_r: RepoRef, n: string) {
    this.calls.push(`createEnvironment ${n}`);
    this.envs.push(n);
  }
  async listSecretNames() {
    return [];
  }
  async hasProtection() {
    return !!this.protection;
  }
  async setProtection(_r: RepoRef, p: { branch: string; requiredReviews: number; requiredChecks: string[] }) {
    this.calls.push(`setProtection ${p.branch} ${p.requiredReviews}`);
    this.protection = p;
  }
  async getSettings(r: RepoRef) {
    const x = this.repos.get(key(r))!;
    return { topics: x.topics, mergeOptions: x.merge };
  }
  async setTopics(r: RepoRef, topics: string[]) {
    this.calls.push(`setTopics ${topics.join(',')}`);
    this.repos.get(key(r))!.topics = topics;
  }
  async setMergeOptions(r: RepoRef, m: MergeOptions) {
    this.calls.push(`setMergeOptions ${JSON.stringify(m)}`);
    Object.assign(this.repos.get(key(r))!.merge, m);
  }
}

const deps = { sidecar: { request: async <T,>(m: string) => (m === 'control/status' ? { stopped: false } : { mode: 'dev' }) as T }, degraded: () => undefined, storagePath: '/s', trace: () => undefined } as unknown as LmToolDeps;

function wired(port: FakePort, answer: (text: string) => Promise<boolean> = async () => true) {
  const asked: string[] = [];
  const ports = lmToolActionPorts({ defs: [], deps, provision: { port, ask: (text) => (asked.push(text), answer(text)) } });
  return { asked, ports };
}

/** A plan with one provision entry, parsed through the Planner's contract; the scope is what Development runs against. */
const planJson = (entry: Record<string, unknown>, over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    plan: '## Files\nsrc/a.ts\n## Approach\nx\n## Criteria mapping\n1\n## Risks\nnone',
    items: [{ id: 'a', files: [{ path: 'src/a.ts' }], criterion: 1 }],
    criteriaMapping: [{ criterion: 1, items: ['a'] }],
    capabilities: ['read.worktree', 'edit.worktree', 'repo.provision'],
    risks: [],
    provision: { repos: [entry] },
    ...over,
  });
const ENTRY = { owner: 'acme', name: 'new-svc', description: 'The new service', likeRepo: 'acme/ref-svc', teams: [{ name: 'mine', permission: 'push' }], criterion: 1 };
const env: PlanEnv = { criteriaCount: 1, fileExists: async () => true };

function scopeOf(json: string): { scope: ActionScope; action: { tool: string; createRef: number; args: Record<string, unknown> } } {
  const parsed = parseStructuredPlan(json);
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error);
  const plan = withToolsets(parsed.value);
  const create = plan.creates![0]!;
  const input = create.spec as Record<string, unknown>;
  return { scope: { territory: territoryOf(effectiveSubPlan(plan)), creates: createsFor(plan), key: 'ABC-1' }, action: { tool: 'jobs_provisionRepo', createRef: 0, args: { ...input } } };
}

// ---- item 1: likeRepo ---------------------------------------------------------------------------------------------------------------------------------------------------------

test('likeRepo fills ONLY the unset fields: the person\'s teams win, the reference supplies environments, labels, topics, merge options and the protection, and the reference is never written', async () => {
  const port = new FakePort(REFERENCE());
  const w = wired(port);
  const { scope, action } = scopeOf(planJson(ENTRY));
  const out = await executeActions([action], scope, w.ports);
  assert.deepEqual(out.map((o) => o.status), ['ran'], JSON.stringify(out));
  assert.ok(port.calls.includes('addTeam mine push'), 'the person\'s team');
  assert.ok(!port.calls.some((c) => /ref-team/.test(c)), 'the reference\'s team was NOT copied over the person\'s');
  assert.deepEqual(port.envs, ['staging', 'prod'], 'unset environments come from the reference');
  assert.deepEqual(port.labels, ['service']);
  assert.ok(port.calls.includes('setTopics service,python'));
  assert.ok(port.calls.some((c) => c.startsWith('setMergeOptions') && /"allowSquashMerge":true/.test(c)));
  assert.equal(port.protection?.branch, 'trunk', 'the reference\'s default branch names the branch protection');
  assert.equal(port.protection?.requiredReviews, 2);
  assert.equal(port.calls.at(-1), 'setProtection trunk 2', 'protection stays LAST');
  assert.ok(!port.calls.some((c) => /createRepo acme\/ref-svc|acme\/ref-svc.*(add|create|set)/i.test(c)), 'the reference is only ever read');
  assert.equal(port.repos.get('acme/new-svc')!.visibility, 'private');
});

test('a field the person set is not even consulted: an explicit empty environments list stays empty, and an explicit protection wins', async () => {
  const port = new FakePort(REFERENCE());
  const w = wired(port);
  const { scope, action } = scopeOf(planJson({ ...ENTRY, environments: [], branchProtection: { branch: 'main', requiredReviews: 0, requiredChecks: [] } }));
  const out = await executeActions([action], scope, w.ports);
  assert.equal(out[0]!.status, 'ran', JSON.stringify(out));
  assert.deepEqual(port.envs, []);
  assert.equal(port.protection?.branch, 'main');
  assert.equal(port.protection?.requiredReviews, 0);
});

test('the approval card says which fields came from likeRepo, and tags none of the person\'s own', async () => {
  const port = new FakePort(REFERENCE());
  const w = wired(port, async () => false);
  const { scope, action } = scopeOf(planJson(ENTRY));
  await executeActions([action], scope, w.ports);
  assert.equal(w.asked.length, 1);
  const card = w.asked[0]!;
  assert.match(card, /Environments: staging, prod\. \[from likeRepo\]/);
  assert.match(card, /Labels: service\. \[from likeRepo\]/);
  assert.match(card, /Topics: service, python\. \[from likeRepo\]/);
  assert.match(card, /Branch protection on trunk .* \[from likeRepo\]/);
  assert.match(card, /Teams: mine \(push\)\.\n/, 'the person\'s teams carry no tag');
  assert.match(card, /Settings copied from acme\/ref-svc \(read-only; it is never changed\): (?=.*environments)(?=.*labels)/);
  assert.deepEqual(port.mutations(), [], 'a "no" changes nothing');
});

test('an unreadable field shows "not copied: <why>" and is never guessed; a wider visibility than private is never copied', async () => {
  const port = new FakePort(REFERENCE({ visibility: 'public', unreadable: { labels: '403 the account cannot read labels', protection: '403 admin rights needed' } }));
  const w = wired(port, async () => false);
  const { scope, action } = scopeOf(planJson(ENTRY));
  await executeActions([action], scope, w.ports);
  const card = w.asked[0]!;
  assert.match(card, /not copied: labels: labels: 403 the account cannot read labels/);
  assert.match(card, /not copied: branch protection: protection: 403 admin rights needed/);
  assert.match(card, /not copied: visibility: the reference is public/);
  assert.match(card, /Labels: none\./, 'nothing was guessed for the unreadable field');
  assert.match(card, /No branch protection is applied\./);
  assert.match(card, /Visibility: PRIVATE/, 'the spec stays private');
});

test('a likeRepo the account cannot find is refused with the reason, before anything is asked or created', async () => {
  const port = new FakePort(undefined);
  const w = wired(port);
  const { scope, action } = scopeOf(planJson(ENTRY));
  const out = await executeActions([action], scope, w.ports);
  assert.equal(out[0]!.status, 'refused');
  assert.match(out[0]!.reason ?? '', /likeRepo acme\/ref-svc was not found/);
  assert.equal(w.asked.length, 0);
  assert.deepEqual(port.mutations(), []);
});

test('the approval hash covers the FILLED spec: a reference that changed since the approval asks again', async () => {
  const ref = REFERENCE();
  const port = new FakePort(ref);
  let n = 0;
  const w = wired(port, async () => ++n === 1);
  const { action } = scopeOf(planJson(ENTRY));
  const input = { ...action.args, ticket: 'ABC-1', why: 'x' };
  const gate = await w.ports.gate('jobs_provisionRepo', input);
  assert.equal(gate.kind, 'wait');
  assert.deepEqual(await (gate as { settled: Promise<unknown> }).settled, { approved: true });
  ref.environments = ['staging', 'prod', 'extra']; // the reference changed meanwhile
  const ran = await w.ports.run('jobs_provisionRepo', input);
  assert.equal(w.asked.length, 2, 'asked again');
  assert.equal(ran.ok, false);
  assert.deepEqual(port.mutations(), []);
});

test('re-running a finished likeRepo provision is a no-op (topics and merge options read first)', async () => {
  const port = new FakePort(REFERENCE());
  const w = wired(port);
  const { scope, action } = scopeOf(planJson(ENTRY));
  await executeActions([action], scope, w.ports);
  const before = port.mutations().length;
  const s2 = scopeOf(planJson(ENTRY));
  await executeActions([s2.action], s2.scope, w.ports);
  assert.equal(port.mutations().length, before, 'no second write');
});

test('the topics and merge-option argv builders are write-only to what they name: topics are PUT, merge options PATCH only the keys given, and neither carries a secret, delete or visibility', () => {
  const t = provisionTopicsArgs('h', 'o', 'n', ['a', 'b']);
  assert.deepEqual(t, ['api', '--hostname', 'h', '-X', 'PUT', 'repos/o/n/topics', '-f', 'names[]=a', '-f', 'names[]=b']);
  const m = provisionMergeOptionsArgs(undefined, 'o', 'n', { allowSquashMerge: true, deleteBranchOnMerge: false });
  assert.deepEqual(m, ['api', '-X', 'PATCH', 'repos/o/n', '-F', 'allow_squash_merge=true', '-F', 'delete_branch_on_merge=false']);
  assert.ok(![...t, ...m].some((a) => /secret|^DELETE$|visibility|private|transfer|^name=/i.test(a))) // `delete_branch_on_merge` is a merge option the spec may set, not a delete;
});

test('spec parsing: likeRepo shape, the target itself, unknown merge options and bad topics are refused with the reason; inputOfSpec keeps unset fields unset', () => {
  const rej = (x: Record<string, unknown>, re: RegExp): void => {
    const p = parseProvisionSpec({ owner: 'acme', name: 'n', ...x });
    assert.ok(!p.ok && re.test(p.reason), p.ok ? 'accepted' : p.reason);
  };
  rej({ likeRepo: 'not a repo' }, /likeRepo must be an existing repository/);
  rej({ likeRepo: 'acme/n' }, /names the repository being created/);
  rej({ mergeOptions: { force: true } }, /unknown field "force"/);
  rej({ mergeOptions: { allowSquashMerge: 'yes' } }, /true or false/);
  rej({ topics: ['Has Space'] }, /a topic is lowercase/);
  const ok = parseProvisionSpec({ owner: 'acme', name: 'n', likeRepo: 'acme/ref', teams: [{ name: 'x' }] });
  assert.ok(ok.ok);
  const input = inputOfSpec(ok.spec);
  assert.deepEqual(Object.keys(input).sort(), ['likeRepo', 'name', 'owner', 'teams']);
});

// ---- item 2: the Planner's provision block ------------------------------------------------------------------------------------------------------------------------------------

test('the plan\'s provision block parses (strictly, with the provision spec) and is carried by creates, with its playbook filled by code', async () => {
  const parsed = parseStructuredPlan(planJson(ENTRY));
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error);
  assert.equal(parsed.value.provision?.repos[0]?.spec.likeRepo, 'acme/ref-svc');
  const c = parsed.value.creates?.[0];
  assert.equal(c?.tool, 'jobs_provisionRepo');
  assert.equal(c?.criterion, 1);
  assert.equal(c?.playbook?.name, 'new-svc');
  assert.equal(c?.playbook?.visibility, 'private');
  assert.deepEqual(await planChecks(parsed.value, env), [], 'a clean plan has no findings');
  // re-parsing the plan the parser produced does not duplicate the create
  const again = parseStructuredPlan(JSON.stringify({ ...JSON.parse(planJson(ENTRY)), creates: parsed.value.creates }));
  assert.ok(again.ok && again.value.creates?.length === 1);
});

test('a bad provision block refuses the whole plan with the provision parse error', () => {
  const refuse = (entry: Record<string, unknown>, re: RegExp, block?: unknown): void => {
    const r = parseStructuredPlan(block === undefined ? planJson(entry) : planJson(entry, { provision: block }));
    assert.ok(!r.ok && re.test(r.error), r.ok ? 'accepted' : r.error);
  };
  refuse({ ...ENTRY, secretValue: 'hunter2' }, /provision\.repos\[0\]: the provision spec has no field "secretValue"/);
  refuse({ ...ENTRY, secretNames: ['A=hunter2'] }, /provision\.repos\[0\]: secretNames\[0\]: a secret NAME only/);
  refuse({ ...ENTRY, visibility: 'everyone' }, /provision\.repos\[0\]: visibility "everyone"/);
  refuse({ ...ENTRY, name: '../x' }, /not a plain repository name/);
  refuse(ENTRY, /"provision" has no field "delete"/, { repos: [ENTRY], delete: true });
  refuse(ENTRY, /"provision.repos" must be a non-empty list/, { repos: [] });
});

test('a provision with no ticket requirement for the new repository is flagged in the plan check; so is a missing repo.provision capability', async () => {
  const { criterion: _c, ...noCriterion } = ENTRY;
  const p1 = parseStructuredPlan(planJson(noCriterion));
  assert.ok(p1.ok, p1.ok ? '' : p1.error);
  const f1 = (await planChecks(p1.value, env)).map((f) => f.text);
  assert.ok(f1.some((t) => /provision of acme\/new-svc names no ticket requirement/.test(t)), f1.join(' | '));
  // no written criteria: the requirement in the ticket's words is what counts
  const p2 = parseStructuredPlan(planJson({ ...noCriterion, requirement: 'The ticket asks for a separate service repository' }));
  assert.ok(p2.ok);
  assert.ok(!(await planChecks(p2.value, { criteriaCount: 0, fileExists: async () => true })).some((f) => /names no ticket requirement/.test(f.text)));
  const p3 = parseStructuredPlan(planJson(noCriterion));
  assert.ok(p3.ok);
  assert.ok((await planChecks(p3.value, { criteriaCount: 0, fileExists: async () => true })).some((f) => /names no ticket requirement/.test(f.text)), 'no criteria and no requirement text: flagged');
  const p4 = parseStructuredPlan(planJson(ENTRY, { capabilities: ['read.worktree', 'edit.worktree'] }));
  assert.ok(p4.ok);
  assert.ok((await planChecks(p4.value, env)).some((f) => /needs the capability "repo.provision"/.test(f.text)));
});

test('nothing executes before the approval: parsing and checking the plan make NO port call, a "no" creates nothing, and a "yes" asks exactly once', async () => {
  const port = new FakePort(REFERENCE());
  const parsed = parseStructuredPlan(planJson(ENTRY));
  assert.ok(parsed.ok);
  await planChecks(parsed.value, env);
  assert.deepEqual(port.calls, [], 'the plan path never touches GitHub');
  const no = wired(port, async () => false);
  const a = scopeOf(planJson(ENTRY));
  const declined = await executeActions([a.action], a.scope, no.ports);
  assert.equal(declined[0]!.status, 'declined');
  assert.deepEqual(port.mutations(), [], 'declined: nothing was created');
  const yes = wired(port, async () => true);
  const b = scopeOf(planJson(ENTRY));
  const ran = await executeActions([b.action], b.scope, yes.ports);
  assert.equal(ran[0]!.status, 'ran', JSON.stringify(ran));
  assert.equal(yes.asked.length, 1, 'one approval');
  assert.ok(port.mutations().some((c) => c.startsWith('createRepo')));
});

test('F3 #18: an empty read of the repository is an error, never "no topics": the topics PUT is not sent and the step says why', async () => {
  const empty = new GhProvisionPort({ runner: { run: async () => ({ code: 0, stdout: '', stderr: '' }) } as never, cloneRoot: '/c', exists: async () => false, routing: { has: async () => true, add: async () => undefined } });
  await assert.rejects(() => empty.getSettings({ owner: 'acme', name: 'new-svc' } as RepoRef), /no topics list, so the topics were not touched/);
  // through the production entry: the Developer's provision action, with the port's settings read failing like that
  class EmptyRead extends FakePort {
    override async getSettings(r: RepoRef): Promise<{ topics: string[]; mergeOptions: MergeOptions }> {
      return empty.getSettings(r);
    }
  }
  const port = new EmptyRead(REFERENCE());
  const w = wired(port);
  const { scope, action } = scopeOf(planJson({ ...ENTRY, likeRepo: undefined, topics: ['service'] }));
  const out = await executeActions([action], scope, w.ports);
  assert.ok(!port.calls.some((c) => c.startsWith('setTopics')), `no PUT: ${port.calls.join('|')}`);
  assert.match(JSON.stringify(out), /no topics list/, 'the step says why');
});
