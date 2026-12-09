// Every text of the Dev and PO cockpit pages (the harness's cockpit views: queue, focus panes, the PO ticket focus and its Classification tab (and its Labels dropdown open), a question asked in the page, New
// ticket's source step and its Draft decision, the Create view, a batch (and one with a row open), both right-click menus) measured in a headless browser in Dark Modern, Light Modern and One Dark
// Pro Darker: 4.5:1 for text, 3:1 for large text (ui/pageContrast.ts). Skipped without a local Chrome/Edge.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allHarnessViews } from './harness.js';
import { findBrowser } from './measure.js';
import { measureTextContrast } from './pageContrast.js';

test('real pages: every visible text of the Dev and PO cockpit meets its WCAG contrast floor (measured in headless Chrome)', { skip: findBrowser() ? false : 'no local Chrome/Edge (set JOBS_BROWSER)', timeout: 180_000 }, async () => {
  const views = (await allHarnessViews()).filter((v) => v.id.startsWith('cockpit'));
  const rows = measureTextContrast(views);
  for (const id of ['cockpit-row-menu', 'cockpit-po-board-menu']) assert.ok(rows.some((r) => r.view === id && /wm-cap/.test(r.where)), `${id}: the menu was opened and measured`);
  // The creation page's What's left panel (a gap row, an open check with its fix), beside the sections
  assert.ok(rows.some((r) => r.view === 'cockpit-po-create-mid' && /^pl </.test(r.where)) && rows.some((r) => r.view === 'cockpit-po-create-mid' && /^pd </.test(r.where)), 'cockpit-po-create-mid: the What\'s left panel was measured');
  // The Jira ticket's "Ready to develop?" panel (its summary, an open check, the "passed" fold opened) and a tab's section card
  const checkTexts = (view: string): string[] => rows.filter((r) => r.view === view && /^pl </.test(r.where)).map((r) => r.text);
  assert.ok(checkTexts('cockpit-po-ticket').includes('Research done on the current text'), 'the ticket panel\'s open checks were measured');
  // A question asked in the page (the repositories research reads: its search, the ticked rows, Research these) and the research row's ended note
  assert.ok(rows.some((r) => r.view === 'cockpit-po-ticket-ask' && r.text === 'shop-shared-utilities'), 'cockpit-po-ticket-ask: the in-page question\'s list was measured');
  assert.ok(rows.some((r) => r.view === 'cockpit-po-ticket-ask' && r.text.startsWith('Research cancelled.')), 'cockpit-po-ticket-ask: the research row\'s note was measured');
  // The draft ready to create (the header's Create ticket and its line) and a Suggest running (the spinning button, the section's running line)
  assert.ok(rows.some((r) => r.view === 'cockpit-po-create-ready' && r.text.startsWith('Ready to create “')), 'cockpit-po-create-ready: the line under Create ticket was measured; seen: ' + JSON.stringify(rows.filter((r) => r.view === 'cockpit-po-create-ready').map((r) => r.text).slice(0, 40)));
  assert.ok(rows.some((r) => r.view === 'cockpit-po-create-busy' && r.text.startsWith('The agent is writing Acceptance criteria')), 'cockpit-po-create-busy: the running line was measured (a disabled button is exempt)');
  // The Classification's Labels dropdown, opened on the page: its title and its options
  assert.ok(rows.some((r) => r.view === 'cockpit-po-ticket-class-open' && /mlbl/.test(r.where)), 'cockpit-po-ticket-class-open: the picker was opened and measured');
  // New ticket's Draft decision ("This looks like 3 tickets"), and the batch page in line with the single one (its What's left with Shared by all, a
  // compact question, the summary pills, a selected row and an open row with the single page's sections)
  assert.ok(rows.some((r) => r.view === 'cockpit-po-new-source-decided' && r.text === 'This looks like 3 tickets'), 'cockpit-po-new-source-decided: the decision was measured');
  assert.ok(rows.some((r) => r.view === 'cockpit-po-batch-open' && r.text === 'Shared by all 4') && rows.some((r) => r.view === 'cockpit-po-batch-open' && r.text === '3 ready'), 'cockpit-po-batch-open: the panel and the summary were measured');
  assert.ok(rows.some((r) => r.view === 'cockpit-po-batch-open' && r.text === 'Acceptance criteria'), 'cockpit-po-batch-open: the open row\'s sections were measured');
  assert.ok(rows.some((r) => r.view === 'cockpit-po-batch-open' && /mlbl/.test(r.where) && r.text.startsWith('Epics in use')), 'cockpit-po-batch-open: the floating Epic list was measured');
  assert.ok(rows.some((r) => r.view === 'cockpit-po-create-defect' && r.text === 'Steps to reproduce') && rows.some((r) => r.view === 'cockpit-po-create-defect' && r.text === 'Place an order as a guest'), 'cockpit-po-create-defect: the Defect sections were measured');
  for (const id of ['cockpit-po-ticket', 'cockpit-po-ticket-class', 'cockpit-po-new-source', 'cockpit-po-new-source-decided', 'cockpit-po-create', 'cockpit-po-create-mid', 'cockpit-po-batch', 'cockpit-po-batch-open', 'cockpit-po-create-defect']) assert.ok(rows.some((r) => r.view === id), `${id} measured`);
  // The side panel at its narrowest: nothing crosses a row's edge (every measured page with a panel: ticket, creation, batch)
  assert.ok(rows.some((r) => r.view === 'cockpit-po-ticket' && r.text === 'Every edge case settled, or with the developers'), 'the long check title was drawn and measured');
  assert.deepEqual(rows.filter((r) => r.where === 'panel-overflow').map((r) => `${r.theme} · ${r.view} · ${r.text}`), [], 'no side-panel content runs past its row');
  const under = rows.filter((r) => r.ratio < r.min).map((r) => `${r.theme} · ${r.view} · ${r.where} "${r.text}" ${r.fontSize}: ${r.ratio} (< ${r.min})`);
  assert.deepEqual(under, []);
});

// CI ubuntu (wider fallback fonts than Windows) found the panel's two buttons running past their row. The same width is forced here with extra letter-spacing on those
// buttons, so the regression is caught on Windows and macOS too: the row must wrap or shrink, never overflow.
test('real pages: the side panel action rows still hold with wider text than the fonts of this machine (Linux fonts are wider)', { skip: findBrowser() ? false : 'no local Chrome/Edge (set JOBS_BROWSER)', timeout: 300_000 }, async () => {
  const views = (await allHarnessViews()).filter((v) => v.id.startsWith('cockpit-po'));
  const rows = measureTextContrast(views, undefined, undefined, '.cleft-acts .act { letter-spacing: 0.1em !important; }');
  assert.ok(rows.some((r) => r.view === 'cockpit-po-create-mid'), 'the creation page was measured');
  assert.deepEqual(rows.filter((r) => r.where === 'panel-overflow').map((r) => `${r.theme} · ${r.view} · ${r.text}`), [], 'no side-panel content runs past its row with wider text');
});
