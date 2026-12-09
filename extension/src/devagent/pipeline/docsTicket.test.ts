//

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ticketBody, ticketDescription } from '../../viewers/handoff.js';
import { DocsTicketStore, docsTicketDraft, repoNameOf } from './docsTicket.js';

test('the repository\'s name: owner/name from its origin (https or ssh, with or without .git), else its folder', () => {
  assert.equal(repoNameOf('https://ghe.example.test/acme/widget-app.git\n', 'x'), 'acme/widget-app');
  assert.equal(repoNameOf(['git', 'ghe.example.test:acme/widget-app.git'].join('@'), 'x'), 'acme/widget-app', 'an SSH remote (built here: the sanitiser reads user@host as an address)');
  assert.equal(repoNameOf(undefined, 'widget-app'), 'widget-app');
  assert.equal(repoNameOf('not a remote', 'widget-app'), 'widget-app');
});

test('the documentation ticket stands on its own: why, what, edge cases (large repositories, tests, adopted docs, secrets), testable criteria', () => {
  const d = docsTicketDraft('acme/widget-app');
  assert.equal(d.title, 'Set up the documentation of acme/widget-app');
  const body = ticketBody(d);
  for (const h of ['## Why', '## What changes', '## Edge cases to settle in refinement']) assert.ok(body.includes(h), h);
  assert.match(body, /several runs of this ticket/);
  assert.match(body, /mirrors the source folders: kept and upheld/);
  assert.equal(d.criteria.length, 3);
  assert.match(ticketDescription(d), /## Acceptance Criteria\n- Every documentable source file of acme\/widget-app has its own document/);
});

test('the record: a repository\'s documentation ticket, whatever the case of its name or key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-docs-ticket-'));
  try {
    const store = new DocsTicketStore(dir);
    assert.equal(await store.ticketOf('acme/widget-app'), undefined);
    await store.record('Acme/Widget-App', 'abc-77');
    assert.equal(await store.ticketOf('acme/widget-app'), 'ABC-77');
    assert.equal(await store.isDocsTicket('ABC-77', 'acme/widget-app'), true);
    assert.equal(await store.isDocsTicket('ABC-78', 'acme/widget-app'), false);
    assert.equal(await new DocsTicketStore(dir).isDocsTicket('abc-77', 'ACME/widget-app'), true, 'read back from disk');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
