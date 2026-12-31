// Turning the inspection's facts into ONE proposal (items 31-36). Pure; the only fake is the model picker.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyModelAnswer,
  buildProposal,
  draftFill,
  factsBlock,
  pickedValue,
  planWrites,
  proposeSetup,
  templateSummary,
  undecided,
  type ChoiceId,
  type ModelAnswer,
  type SetupFacts,
  type SetupPicker,
} from './setupProposal.js';

const NO_SETTINGS = { repo: '', githubHost: '', jiraUrl: '', jiraProject: '', acceptanceField: '', prsIgnore: [] as string[] };

function facts(over: Omit<Partial<SetupFacts>, 'settings'> & { settings?: Partial<SetupFacts['settings']> } = {}): SetupFacts {
  const { settings, ...rest } = over;
  return {
    gh: { kind: 'signed-in', hosts: ['github.com'], account: 'alice' },
    remotes: [],
    folders: [],
    adopted: {},
    jira: { tokenSaved: false, status: 'not-checked', projects: [], acceptanceFields: [] },
    ...rest,
    settings: { ...NO_SETTINGS, ...settings },
  };
}

const folder = (name: string, over: Partial<SetupFacts['folders'][number]> = {}): SetupFacts['folders'][number] => ({ path: `/work/${name}`, name, hasDependabot: false, hasRenovate: false, ticketKeys: {}, ...over });
const remote = (name: string, url: string, folderName = 'api'): SetupFacts['remotes'][number] => ({ folder: `/work/${folderName}`, name, url });
const choiceOf = (f: SetupFacts, id: ChoiceId) => buildProposal(f).choices.find((c) => c.id === id);

// --- 31. Repo ----------------------------------------------------------------------------------------------------------------

test('repo: a setting wins and is decisive', () => {
  const c = choiceOf(facts({ settings: { repo: 'acme/mine' }, folders: [folder('api')], remotes: [remote('origin', 'https://github.com/acme/other.git')] }), 'repo')!;
  assert.deepEqual([c.by, c.decisive, c.candidates.map((x) => x.value), c.picked], ['setting', true, ['acme/mine'], 0]);
});

test('repo: origin beats upstream in the same folder and stays decisive', () => {
  const c = choiceOf(facts({ folders: [folder('api')], remotes: [remote('upstream', 'https://github.com/acme/upstream-repo.git'), remote('origin', 'https://github.com/acme/widget-api.git')] }), 'repo')!;
  assert.deepEqual(c.candidates.map((x) => x.value), ['acme/widget-api', 'acme/upstream-repo']);
  assert.equal(c.decisive, true);
  assert.equal(c.by, 'rule');
  assert.match(c.candidates[0]!.reason, /the origin remote of api/);
});

test('repo: a host gh is signed in to beats one it is not', () => {
  const f = facts({
    gh: { kind: 'signed-in', hosts: ['ghe.example.test'] },
    folders: [folder('first'), folder('second')],
    remotes: [remote('origin', 'https://github.com/acme/public-one.git', 'first'), remote('origin', 'https://ghe.example.test/acme/inner.git', 'second')],
  });
  const c = choiceOf(f, 'repo')!;
  assert.equal(c.candidates[0]!.value, 'ghe.example.test/acme/inner');
  assert.equal(c.decisive, true, 'only one candidate sits on a signed-in host');
});

test('repo: two folders with different origins on the same host is undecided; one candidate is only-option', () => {
  const two = choiceOf(facts({ folders: [folder('a'), folder('b')], remotes: [remote('origin', 'https://github.com/acme/a.git', 'a'), remote('origin', 'https://github.com/acme/b.git', 'b')] }), 'repo')!;
  assert.deepEqual([two.decisive, two.by, two.candidates.length, two.picked], [false, 'rule', 2, 0]);
  const one = choiceOf(facts({ folders: [folder('a')], remotes: [remote('origin', 'https://github.com/acme/a.git', 'a'), remote('origin', 'git@github.com:acme/a.git', 'a')] }), 'repo')!;
  assert.deepEqual([one.decisive, one.by, one.candidates.length], [true, 'only-option', 1]);
  assert.match(one.candidates[0]!.reason, /origin remote of a/);
  const none = choiceOf(facts(), 'repo')!;
  assert.deepEqual([none.picked, none.by, none.decisive], [-1, 'none', true]);
});

// --- 32. Host ----------------------------------------------------------------------------------------------------------------

test('repo: an ssh host alias (no dot, gh not signed in to it) is not proposed as a GitHub or Enterprise host', () => {
  const f = facts({ gh: { kind: 'signed-in', hosts: ['github.com'] }, folders: [folder('api')], remotes: [remote('origin', 'git@github-work:acme/api.git')] });
  assert.equal(choiceOf(f, 'repo')!.picked, -1);
  assert.equal(choiceOf(f, 'githubHost')!.picked, -1);
  const own = facts({ gh: { kind: 'signed-in', hosts: ['ghe'] }, folders: [folder('api')], remotes: [remote('origin', 'git@ghe:acme/api.git')] });
  assert.equal(choiceOf(own, 'repo')!.candidates[0]!.value, 'ghe/acme/api', 'a dotless host gh is signed in to is real');
});

test('host: github.com is never proposed; the repository\'s Enterprise host is, decisively', () => {
  const f = facts({ gh: { kind: 'signed-in', hosts: ['github.com', 'ghe.example.test'] }, folders: [folder('api')], remotes: [remote('origin', 'https://ghe.example.test/acme/widget-api.git')] });
  const c = choiceOf(f, 'githubHost')!;
  assert.deepEqual([c.candidates.map((x) => x.value), c.decisive, c.by], [['ghe.example.test'], true, 'only-option']);
  const plain = choiceOf(facts({ folders: [folder('api')], remotes: [remote('origin', 'https://github.com/acme/widget-api.git')] }), 'githubHost')!;
  assert.deepEqual([plain.candidates, plain.picked, plain.by], [[], -1, 'none']);
});

test('host: two signed-in Enterprise hosts and no repository there is undecided; a setting wins', () => {
  const f = facts({ gh: { kind: 'signed-in', hosts: ['github.com', 'ghe-a.example.test', 'ghe-b.example.test'] } });
  const c = choiceOf(f, 'githubHost')!;
  assert.deepEqual([c.candidates.map((x) => x.value), c.decisive], [['ghe-a.example.test', 'ghe-b.example.test'], false]);
  const set = choiceOf({ ...f, settings: { ...NO_SETTINGS, githubHost: 'ghe-c.example.test' } }, 'githubHost')!;
  assert.deepEqual([set.by, set.decisive, set.candidates.map((x) => x.value)], ['setting', true, ['ghe-c.example.test']]);
  const decided = choiceOf({ ...f, folders: [folder('api')], remotes: [remote('origin', 'https://ghe-b.example.test/acme/x.git')] }, 'githubHost')!;
  assert.equal(decided.candidates[0]!.value, 'ghe-b.example.test', 'the repository\'s own host first');
  assert.equal(decided.decisive, true);
});

// --- 33. Jira address --------------------------------------------------------------------------------------------------------

test('Jira URL: setting, then the verified URL, the variable and the adopted one; trailing slashes merge', () => {
  const f = facts({
    settings: { jiraUrl: 'https://jira.example.test/' },
    envJiraUrl: 'https://jira.example.test',
    adopted: { jiraUrl: 'https://adopted.example.test' },
    jira: { url: 'https://jira.example.test', tokenSaved: true, status: 'ok', projects: [], acceptanceFields: [] },
  });
  const c = choiceOf(f, 'jiraUrl')!;
  assert.deepEqual(c.candidates.map((x) => x.value), ['https://jira.example.test/', 'https://adopted.example.test'], 'the three spellings of one address are one candidate');
  assert.match(c.candidates[0]!.reason, /already set in your settings; Jira answers there; the JOBS_JIRA_URL variable/);
  assert.equal(c.by, 'setting');
  assert.equal(c.decisive, true);
});

test('Jira URL: a corrected context path that answers goes first, ahead of the typed setting', () => {
  const f = facts({ settings: { jiraUrl: 'https://jira.example.test' }, envJiraUrl: 'https://env.example.test', jira: { url: 'https://jira.example.test/jira', tokenSaved: true, status: 'ok', projects: [], acceptanceFields: [] } });
  const c = choiceOf(f, 'jiraUrl')!;
  assert.deepEqual(c.candidates.map((x) => x.value), ['https://jira.example.test/jira', 'https://jira.example.test', 'https://env.example.test']);
  assert.equal(c.decisive, true, 'the one that answered is decisive');
});

test('Jira URL: without a check, several candidates in the order setting, variable, adopted are undecided; none set gives no choice', () => {
  const f = facts({ envJiraUrl: 'https://env.example.test', adopted: { jiraUrl: 'https://adopted.example.test' } });
  const c = choiceOf(f, 'jiraUrl')!;
  assert.deepEqual([c.candidates.map((x) => x.value), c.decisive, c.by], [['https://env.example.test', 'https://adopted.example.test'], false, 'rule']);
  assert.equal(choiceOf(facts(), 'jiraUrl')!.picked, -1);
});

// --- 34. Project and the acceptance field ----------------------------------------------------------------------------------

test('project: a setting wins; the adopted project goes first and is decisive', () => {
  const set = choiceOf(facts({ settings: { jiraProject: 'ABC' } }), 'jiraProject')!;
  assert.deepEqual([set.by, set.candidates.map((x) => x.value)], ['setting', ['ABC']]);
  const f = facts({ adopted: { projectKey: 'ZED' }, folders: [folder('a', { ticketKeys: { ABC: 9, XYZ: 1 } })] });
  const c = choiceOf(f, 'jiraProject')!;
  assert.deepEqual(c.candidates.map((x) => x.value), ['ZED', 'ABC', 'XYZ']);
  assert.equal(c.decisive, true);
});

test('project: keys seen are filtered to the visible projects; a clear majority (2x) is decisive, a tie is not', () => {
  const seen = { ticketKeys: { ABC: 6, XYZ: 3, HID: 40 } };
  const visible = choiceOf(facts({ folders: [folder('a', seen)], jira: { tokenSaved: true, status: 'ok', projects: ['ABC', 'XYZ'], acceptanceFields: [] } }), 'jiraProject')!;
  assert.deepEqual(visible.candidates.map((x) => x.value), ['ABC', 'XYZ'], 'HID is not visible to the token');
  assert.equal(visible.decisive, true, '6 >= 2 x 3');
  const tie = choiceOf(facts({ folders: [folder('a', { ticketKeys: { ABC: 5, XYZ: 4 } })] }), 'jiraProject')!;
  assert.deepEqual([tie.decisive, tie.candidates.map((x) => x.value)], [false, ['ABC', 'XYZ']]);
  const across = choiceOf(facts({ folders: [folder('a', { ticketKeys: { ABC: 2 } }), folder('b', { ticketKeys: { ABC: 3, XYZ: 1 } })] }), 'jiraProject')!;
  assert.equal(across.candidates[0]!.reason, 'named in 5 branches or commits', 'counts add up across folders');
  assert.equal(across.decisive, true);
  const single = choiceOf(facts({ folders: [folder('a', { ticketKeys: { ABC: 1 } })] }), 'jiraProject')!;
  assert.deepEqual([single.by, single.candidates[0]!.reason], ['only-option', 'named in 1 branch or commit']);
});

test('the acceptance field row exists only for 2+ fields (or a setting) and is never decisive', () => {
  const one = facts({ jira: { tokenSaved: true, status: 'ok', projects: [], acceptanceFields: [{ id: 'customfield_1', name: 'Acceptance Criteria' }] } });
  assert.equal(choiceOf(one, 'acceptanceField'), undefined);
  assert.equal(choiceOf(facts(), 'acceptanceField'), undefined);
  const two = facts({ jira: { tokenSaved: true, status: 'ok', projects: [], acceptanceFields: [{ id: 'customfield_1', name: 'Acceptance Criteria' }, { id: 'customfield_2', name: 'Definition of Done' }] } });
  const c = choiceOf(two, 'acceptanceField')!;
  assert.deepEqual([c.candidates.map((x) => [x.value, x.reason]), c.decisive], [[['customfield_1', 'Acceptance Criteria'], ['customfield_2', 'Definition of Done']], false]);
  const set = choiceOf(facts({ settings: { acceptanceField: 'customfield_9' } }), 'acceptanceField')!;
  assert.deepEqual([set.by, set.decisive], ['setting', true]);
});

// --- 35. proposeSetup --------------------------------------------------------------------------------------------------------

/** Two folders with different origins: the repository choice is undecided. */
const UNDECIDED = (): SetupFacts => facts({ folders: [folder('a'), folder('b')], remotes: [remote('origin', 'https://github.com/acme/a.git', 'a'), remote('origin', 'https://github.com/acme/b.git', 'b')] });

function picker(answer: ModelAnswer | 'throw'): SetupPicker & { calls: Record<string, string>[] } {
  const calls: Record<string, string>[] = [];
  return { calls, async ask(vars) { calls.push(vars); if (answer === 'throw') throw new Error('model down'); return answer; } };
}

test('the model is NOT called when nothing is undecided', async () => {
  const p = picker({ ok: true, text: '{}' });
  const decided = facts({ folders: [folder('a')], remotes: [remote('origin', 'https://github.com/acme/a.git', 'a')] });
  const out = await proposeSetup(decided, p);
  assert.equal(p.calls.length, 0);
  assert.equal(out.degraded, undefined);
  assert.equal(undecided(out).length, 0);
});

test('it is called once, with a FACTS_BLOCK listing only the undecided choices', async () => {
  const f = UNDECIDED();
  f.settings.jiraProject = 'ABC'; // decided
  const p = picker({ ok: true, text: JSON.stringify({ picks: { repo: 2 }, summary: 'Your code lives in the second repository and Jira is not set up yet.' }) });
  const out = await proposeSetup(f, p);
  assert.equal(p.calls.length, 1);
  const block = p.calls[0]!.FACTS_BLOCK!;
  assert.match(block, /^repo \(GitHub repository\):\n {2}1\. acme\/a - the origin remote of a\n {2}2\. acme\/b - the origin remote of b$/);
  assert.ok(!block.includes('jiraProject') && !block.includes('githubHost'));
  assert.equal(block, factsBlock(buildProposal(f)));
  assert.equal(pickedValue(out, 'repo'), 'acme/b');
  const repo = out.choices.find((c) => c.id === 'repo')!;
  assert.deepEqual([repo.by, repo.decisive], ['model', true]);
  assert.equal(out.summary, 'Your code lives in the second repository and Jira is not set up yet.');
  assert.equal(out.degraded, undefined);
});

test('a pick of 0, 99, 1.5, a string, or a choice that was not asked is ignored (the first candidate stands)', () => {
  const base = buildProposal(UNDECIDED());
  for (const pick of [0, 99, 1.5, '2', null, -1, true]) {
    const next = applyModelAnswer(base, JSON.stringify({ picks: { repo: pick } }));
    assert.equal(pickedValue(next, 'repo'), 'acme/a', JSON.stringify(pick));
    assert.equal(next.choices.find((c) => c.id === 'repo')!.by, 'rule', JSON.stringify(pick));
  }
  // A choice that was not asked (decisive) cannot be changed by a pick, even a valid-looking one.
  const decided = buildProposal(facts({ settings: { repo: 'acme/mine' } }));
  assert.equal(pickedValue(applyModelAnswer(decided, JSON.stringify({ picks: { repo: 1 } })), 'repo'), 'acme/mine');
  const twoCandidatesDecisive = buildProposal(facts({ folders: [folder('a')], remotes: [remote('origin', 'https://github.com/acme/a.git', 'a'), remote('upstream', 'https://github.com/acme/up.git', 'a')] }));
  const repo = twoCandidatesDecisive.choices.find((c) => c.id === 'repo')!;
  assert.deepEqual([repo.candidates.length, repo.decisive], [2, true]);
  const after = applyModelAnswer(twoCandidatesDecisive, JSON.stringify({ picks: { repo: 2 } }));
  assert.equal(pickedValue(after, 'repo'), 'acme/a', 'a decisive choice with several candidates is not the model\'s to change');
  assert.equal(after.choices.find((c) => c.id === 'repo')!.by, 'rule');
});

test('a summary under 20 or over 400 characters, or with backticks, falls back to the template', () => {
  const base = buildProposal(UNDECIDED());
  const template = (p: typeof base): string => templateSummary(p);
  for (const bad of ['too short', 'x'.repeat(401)]) {
    const next = applyModelAnswer(base, JSON.stringify({ picks: {}, summary: bad }));
    assert.equal(next.summary, template(next));
  }
  const ticks = applyModelAnswer(base, JSON.stringify({ picks: {}, summary: 'Run `rm -rf` to set everything up for you today.' }));
  assert.ok(!ticks.summary.includes('`'), 'backticks are stripped before the length check');
  const exact = 'y'.repeat(20);
  assert.equal(applyModelAnswer(base, JSON.stringify({ summary: exact })).summary, exact);
  assert.equal(applyModelAnswer(base, JSON.stringify({ summary: 'z'.repeat(400) })).summary.length, 400);
  assert.equal(applyModelAnswer(base, JSON.stringify({ summary: '  spaced   out   words  in a sentence here ' })).summary, 'spaced out words in a sentence here');
});

test('an unreadable answer, ok:false, a throw, or no picker: first candidates stand, degraded is set, report(model) once', async () => {
  const cases: [string, SetupPicker | undefined, RegExp][] = [
    ['unreadable', picker({ ok: true, text: 'I think the first one.' }), /could not be read/],
    ['ok false', picker({ ok: false, message: 'quota spent' }), /did not answer \(quota spent\)/],
    ['throws', picker('throw'), /model call failed \(model down\)/],
    ['no picker', undefined, /no model was available/],
  ];
  for (const [name, p, why] of cases) {
    const reports: string[] = [];
    const out = await proposeSetup(UNDECIDED(), p, (r) => { reports.push(r); });
    assert.match(out.degraded ?? '', why, name);
    assert.deepEqual(reports, ['model'], name);
    assert.equal(pickedValue(out, 'repo'), 'acme/a', name);
    assert.equal(out.choices.find((c) => c.id === 'repo')!.by, 'rule', name);
  }
  const out = await proposeSetup(UNDECIDED(), undefined, () => { throw new Error('disk full'); });
  assert.match(out.degraded ?? '', /no model/, 'a report that throws changes nothing');
});

// --- 36. planWrites, draftFill, ignore suggestions ---------------------------------------------------------------------------

test('planWrites skips values equal to the current setting; the acceptance field is written only for a tie', () => {
  const f = facts({
    settings: { repo: 'acme/a', jiraUrl: 'https://old.example.test' },
    envJiraUrl: 'https://new.example.test',
    jira: { url: 'https://jira.example.test', tokenSaved: true, status: 'ok', projects: [], acceptanceFields: [{ id: 'customfield_1', name: 'Acceptance Criteria' }] },
    folders: [folder('a', { ticketKeys: { ABC: 3 } })],
  });
  const p = buildProposal(f);
  const writes = planWrites(p, f.settings, { ignore: true });
  assert.deepEqual(writes.map((w) => w.key), ['jobs.jira.url', 'jobs.jira.projectKey'], 'repo equals the setting; one acceptance field is never saved');
  assert.deepEqual(writes[0]!.value, 'https://jira.example.test');
  const tie = facts({ jira: { tokenSaved: true, status: 'ok', projects: [], acceptanceFields: [{ id: 'customfield_1', name: 'Acceptance Criteria' }, { id: 'customfield_2', name: 'Definition of Done' }] } });
  assert.deepEqual(planWrites(buildProposal(tie), tie.settings, { ignore: true }).map((w) => [w.key, w.value]), [['jobs.jira.acceptanceCriteriaField', 'customfield_1']]);
});

test('ignore suggestions need file evidence and a pattern not already set; planWrites merges and never duplicates', () => {
  const f = facts({ folders: [folder('api', { hasDependabot: true }), folder('web', { hasRenovate: true }), folder('lib')], settings: { prsIgnore: ['author:me', 'author:dependabot[bot] || branch:dependabot/*'] } });
  const p = buildProposal(f);
  assert.deepEqual(p.ignore.map((i) => [i.label, i.evidence]), [['Renovate', 'Renovate is configured in web']], 'Dependabot is already set; no evidence of anything else');
  const writes = planWrites(p, f.settings, { ignore: true });
  const ignore = writes.find((w) => w.key === 'jobs.prs.ignore')!;
  assert.deepEqual(ignore.value, ['author:me', 'author:dependabot[bot] || branch:dependabot/*', 'author:renovate[bot] || branch:renovate/*']);
  assert.equal(ignore.display, 'Renovate: author:renovate[bot] || branch:renovate/*');
  const again = planWrites(p, { ...f.settings, prsIgnore: ignore.value as string[] }, { ignore: true });
  assert.deepEqual((again.find((w) => w.key === 'jobs.prs.ignore')!.value as string[]).length, 3, 'a second run adds no duplicate');
  assert.ok(!buildProposal(facts({ folders: [folder('lib')] })).ignore.length, 'no evidence, no suggestion');
});

test('ignore:false omits jobs.prs.ignore', () => {
  const f = facts({ folders: [folder('api', { hasDependabot: true })] });
  const p = buildProposal(f);
  assert.ok(planWrites(p, f.settings, { ignore: true }).some((w) => w.key === 'jobs.prs.ignore'));
  assert.ok(!planWrites(p, f.settings, { ignore: false }).some((w) => w.key === 'jobs.prs.ignore'));
});

test('draftFill fills only empty fields, drops an invalid project key, and keeps what was typed', () => {
  const f = facts({ settings: { jiraProject: 'ABC' }, envJiraUrl: 'https://jira.example.test', folders: [folder('a')], remotes: [remote('origin', 'https://github.com/acme/a.git', 'a')] });
  const p = buildProposal(f);
  assert.deepEqual(draftFill(p, { repo: '', jiraUrl: '', projectKey: '' }), { repo: 'acme/a', jiraUrl: 'https://jira.example.test', projectKey: 'ABC' });
  assert.deepEqual(draftFill(p, { repo: 'acme/typed', jiraUrl: '   ', projectKey: 'XYZ' }), { jiraUrl: 'https://jira.example.test' }, 'typed values are never overwritten, whitespace counts as empty');
  const bad = buildProposal(facts({ settings: { jiraProject: 'lower-case' } }));
  assert.deepEqual(draftFill(bad, { repo: '', jiraUrl: '', projectKey: '' }), {});
  assert.deepEqual(draftFill(buildProposal(facts()), { repo: '', jiraUrl: '', projectKey: '' }), {});
});

test('the template summary is plain: it names the repository, host, Jira and project, and says nothing when nothing was found', () => {
  assert.match(templateSummary(buildProposal(facts())), /^Nothing could be found/);
  const f = facts({ settings: { repo: 'ghe.example.test/acme/x', githubHost: 'ghe.example.test', jiraUrl: 'https://jira.example.test', jiraProject: 'ABC' }, folders: [folder('api', { hasDependabot: true })] });
  const s = buildProposal(f).summary;
  assert.match(s, /^Your code is on ghe\.example\.test\/acme\/x \(ghe\.example\.test\)\. Jira is at https:\/\/jira\.example\.test, project ABC\. Dependabot pull requests can be hidden\. Applying this saves/);
});
