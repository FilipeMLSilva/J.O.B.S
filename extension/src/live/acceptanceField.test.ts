import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AcceptanceFieldResolver, acceptanceSection, pickFieldIds, withAcceptance } from './acceptanceField.js';
import { FakeJira, restIssue } from '../jira/fakeJira.js';
import { JiraTicketSource } from './ticketSource.js';

const adf = { type: 'doc', content: [{ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Limit is 100/min' }] }] }] }] };

test('plain lines, bullets and ADF all become a criteria section', () => {
  assert.equal(acceptanceSection('one\n- two\n3. three'), '## Acceptance Criteria\n- one\n- two\n3. three');
  assert.equal(acceptanceSection(adf), '## Acceptance Criteria\n- Limit is 100/min');
  assert.equal(acceptanceSection(null), '');
  assert.equal(withAcceptance('Body', ''), 'Body');
  assert.equal(withAcceptance('Body', 'x'), 'Body\n\n## Acceptance Criteria\n- x');
});

const repo = { resolveRepo: async () => 'o/r' };

test('the field is found by name in the site field list and read from the issue', async () => {
  const jira = new FakeJira({
    fields: [{ id: 'customfield_10100', name: 'Acceptance Criteria', custom: true }, { id: 'summary', name: 'Summary', custom: false }],
    issues: { 'A-1': restIssue('A-1', { summary: 'S', description: 'Do it', customfield_10100: 'it works' }) },
  });
  const ticket = await new JiraTicketSource(jira, repo, new AcceptanceFieldResolver(jira, () => undefined)).getTicket('A-1');
  assert.equal(ticket.description, 'Do it\n\n## Acceptance Criteria\n- it works');
  assert.deepEqual(jira.of('issue')[0]!.args.fields, ['summary', 'description', 'labels', 'issuetype', 'customfield_10100']);
});

test('a failed field lookup leaves the description alone', async () => {
  const jira = new FakeJira({ fail: { fields: new Error('HTTP 403') }, issues: { 'A-1': restIssue('A-1', { summary: 'S', description: 'Do it' }) } });
  const source = new JiraTicketSource(jira, repo, new AcceptanceFieldResolver(jira, () => undefined));
  assert.equal((await source.getTicket('A-1')).description, 'Do it');
});

test('a configured field id is used without a lookup', async () => {
  const jira = new FakeJira({ issues: { 'A-1': restIssue('A-1', { summary: 'S', description: '', customfield_9: 'a\nb' }) } });
  const source = new JiraTicketSource(jira, repo, new AcceptanceFieldResolver(jira, () => 'customfield_9'));
  assert.equal((await source.getTicket('A-1')).description, '## Acceptance Criteria\n- a\n- b');
  assert.deepEqual(jira.calls.map((c) => c.op), ['issue']);
});

test('a configured field NAME is looked up in the field list', async () => {
  const jira = new FakeJira({ fields: [{ id: 'customfield_77', name: 'Definition of Ready', custom: true }], issues: { 'A-1': restIssue('A-1', { summary: 'S', description: '', customfield_77: 'ready' }) } });
  const source = new JiraTicketSource(jira, repo, new AcceptanceFieldResolver(jira, () => 'Definition of Ready'));
  assert.equal((await source.getTicket('A-1')).description, '## Acceptance Criteria\n- ready');
});

test('a checklist proxy, then an empty legacy field: the reviewer reads the real checklist field', async () => {
  const jira = new FakeJira({
    fields: [
      { id: 'customfield_12000', name: 'Acceptance Criteria Checklist (board only)', custom: true, type: 'string', plugin: 'com.okapya.jira.checklist:checklistReadOnly' },
      { id: 'customfield_10202', name: 'Acceptance Criteria (old)', custom: true, type: 'string' },
      { id: 'customfield_11100', name: 'Acceptance Criteria Checklist', custom: true, type: 'array', plugin: 'com.okapya.jira.checklist:checklist' },
    ],
    issues: {
      'A-1': restIssue('A-1', {
        summary: 'S',
        description: 'Do it',
        customfield_12000: 'Proxy to Checklist Acceptance Criteria Checklist',
        customfield_10202: null,
        customfield_11100: [{ name: 'Head', checked: false, isHeader: true }, { name: 'First', checked: false, isHeader: false }, { name: 'Second', checked: true, isHeader: false }],
      }),
    },
  });
  const ticket = await new JiraTicketSource(jira, repo, new AcceptanceFieldResolver(jira, () => undefined)).getTicket('A-1');
  assert.equal(ticket.description, 'Do it\n\n## Acceptance Criteria\n- First\n- Second');
  assert.deepEqual(jira.of('issue')[0]!.args.fields, ['summary', 'description', 'labels', 'issuetype', 'customfield_11100', 'customfield_10202'], 'the proxy is never read; the checklist first');
  assert.equal(acceptanceSection('Proxy to Checklist Acceptance Criteria Checklist'), '');
});

// The criteria live in the Okapya checklist now; "Acceptance Criteria (old)" is the retired text field J.O.B.S wrote to by mistake.
test('field order: the checklist first, then the exact name, then the other "Acceptance Criteria ..." fields, a retired one last', () => {
  const site = [
    { id: 'customfield_10202', name: 'Acceptance Criteria (old)', custom: true, type: 'string' },
    { id: 'customfield_10300', name: 'Acceptance Criteria Notes', custom: true, type: 'string' },
    { id: 'customfield_12000', name: 'Acceptance Criteria Checklist (board only)', custom: true, type: 'string', plugin: 'com.okapya.jira.checklist:checklistReadOnly' },
    { id: 'customfield_10100', name: 'Acceptance Criteria', custom: true, type: 'string' },
    { id: 'customfield_11100', name: 'Acceptance Criteria Checklist', custom: true, type: 'array', plugin: 'com.okapya.jira.checklist:checklist' },
    { id: 'customfield_10400', name: 'Acceptance Criteria Legacy', custom: true, type: 'string' },
  ];
  assert.deepEqual(pickFieldIds(site, undefined), ['customfield_11100', 'customfield_10100', 'customfield_10300', 'customfield_10202', 'customfield_10400']);
  assert.deepEqual(pickFieldIds(site, 'Acceptance Criteria (old)'), ['customfield_10202'], 'a configured name is used as given, even a retired one');
});

test('with both the checklist and the (old) field filled, the checklist is what the reviewer reads', async () => {
  const jira = new FakeJira({
    fields: [
      { id: 'customfield_10202', name: 'Acceptance Criteria (old)', custom: true, type: 'string' },
      { id: 'customfield_11100', name: 'Acceptance Criteria Checklist', custom: true, type: 'array', plugin: 'com.okapya.jira.checklist:checklist' },
    ],
    issues: { 'A-1': restIssue('A-1', { summary: 'S', description: 'Do it', customfield_10202: 'old text', customfield_11100: [{ name: 'New one', checked: false, isHeader: false }] }) },
  });
  const ticket = await new JiraTicketSource(jira, repo, new AcceptanceFieldResolver(jira, () => undefined)).getTicket('A-1');
  assert.equal(ticket.description, 'Do it\n\n## Acceptance Criteria\n- New one');
});

test('The field ids are remembered per Jira instance (Alpha and Beta number their fields differently)', async () => {
  let url = 'https://alpha.example/jira';
  const lists: Record<string, { id: string; name: string; custom: boolean }[]> = {
    'https://alpha.example/jira': [{ id: 'customfield_11100', name: 'Acceptance Criteria', custom: true }],
    'https://beta.example/jira': [{ id: 'customfield_20500', name: 'Acceptance Criteria', custom: true }],
  };
  let reads = 0;
  const r = new AcceptanceFieldResolver({ baseUrl: () => url, fields: async () => (reads++, lists[url]!) }, () => undefined);
  assert.deepEqual(await r.fieldIds(), ['customfield_11100']);
  url = 'https://beta.example/jira';
  assert.deepEqual(await r.fieldIds(), ['customfield_20500']);
  url = 'https://alpha.example/jira';
  assert.deepEqual(await r.fieldIds(), ['customfield_11100']);
  assert.equal(reads, 2, 'each instance read once');
});
