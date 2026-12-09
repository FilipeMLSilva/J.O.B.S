//
import '../../src/testEnv';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { AcceptanceFieldResolver, acceptanceSection, fieldText } from '../../src/live/acceptanceField';
import { FakeJira, restIssue } from '../../src/jira/fakeJira';
import { JiraTicketSource } from '../../src/live/ticketSource';

const root = path.join(__dirname, '..', '..');
const repos = { resolveRepo: async () => 'acme/widget-api' };

test('the setting is declared, empty by default', () => {
  type Props = { properties: Record<string, { default?: unknown }> };
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { contributes: { configuration: Props | Props[] } };
  const blocks = Array.isArray(pkg.contributes.configuration) ? pkg.contributes.configuration : [pkg.contributes.configuration];
  const prop = blocks.map((b) => b.properties['jobs.jira.acceptanceCriteriaField']).find(Boolean);
  assert.ok(prop, 'jobs.jira.acceptanceCriteriaField is declared');
  assert.equal(prop.default, '');
});

test('a configured field NAME is looked up in the field list each time, and the default name is remembered', async () => {
  const jira = new FakeJira({ fields: [{ id: 'customfield_7', name: 'Definition of Done', custom: true }, { id: 'customfield_8', name: 'Acceptance Criteria (old)', custom: true }] });
  let setting: string | undefined = 'Definition of Done';
  const r = new AcceptanceFieldResolver(jira, () => setting);
  assert.equal(await r.fieldId(), 'customfield_7');
  assert.equal(await r.fieldId(), 'customfield_7');
  assert.equal(jira.of('fields').length, 2, 'a named field is not cached by the resolver');
  // Unset: the default name is looked up once, then remembered.
  setting = undefined;
  assert.equal(await r.fieldId(), 'customfield_8');
  assert.equal(await r.fieldId(), 'customfield_8');
  assert.equal(jira.of('fields').length, 3);
});

test('a REST issue (field under `fields`) and a flat one (field at the top level) both give the section', async () => {
  const mk = (issue: Record<string, unknown>) => {
    const jira = new FakeJira({ issues: { 'ABC-1': issue } });
    return new JiraTicketSource(jira, repos, new AcceptanceFieldResolver(jira, () => 'customfield_1'));
  };
  const rest = await mk(restIssue('ABC-1', { summary: 'S', description: 'Body', customfield_1: 'works' })).getTicket('ABC-1');
  const flat = await mk({ key: 'ABC-1', summary: 'S', description: 'Body', customfield_1: 'works' }).getTicket('ABC-1');
  assert.equal(rest.description, 'Body\n\n## Acceptance Criteria\n- works');
  assert.equal(flat.description, rest.description);
});

test('without a resolver the ticket is read exactly as before', async () => {
  const jira = new FakeJira({ issues: { 'ABC-1': restIssue('ABC-1', { summary: 'S', description: 'Body' }) } });
  const source = new JiraTicketSource(jira, repos);
  assert.equal((await source.getTicket('ABC-1')).description, 'Body');
  assert.deepEqual(jira.of('issue')[0]!.args.fields, ['summary', 'description', 'labels', 'issuetype']);
});

test('ADF paragraphs, a {value} option and a list flatten to bullets', () => {
  const adf = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'First' }, { type: 'hardBreak' }, { type: 'text', text: 'Second' }] }] };
  assert.equal(fieldText({ value: 'Pick me' }), 'Pick me');
  assert.equal(acceptanceSection(adf), '## Acceptance Criteria\n- First\n- Second');
  assert.equal(acceptanceSection(['a', '', 'b']), '## Acceptance Criteria\n- a\n- b');
  assert.equal(acceptanceSection('Given x\nthen y'), '## Acceptance Criteria\nGiven x\n- then y');
});

test('no redaction placeholder from the sanitised patch is left in the files it touched', () => {
  for (const rel of ['src/live/acceptanceField.ts', 'src/live/acceptanceField.test.ts', 'src/live/ticketSource.ts', 'src/live/panel.ts', 'src/inbox/panel.ts', 'package.json']) {
    let text = fs.readFileSync(path.join(root, rel), 'utf8');
    // The built-in budget portal's defaults are the organisation's own hosts; an improvement patch carries them as placeholders on purpose.
    if (rel === 'package.json') {
      const pkg = JSON.parse(text) as { contributes: { configuration: { properties: Record<string, { default?: unknown }> } } };
      for (const [k, v] of Object.entries(pkg.contributes.configuration.properties)) if (k.startsWith('jobs.budget.portal.')) delete v.default;
      text = JSON.stringify(pkg);
    }
    assert.doesNotMatch(text, /<(host|url|email|ip|path|secret|ticket|key|token)-\d+>/, rel);
  }
});
