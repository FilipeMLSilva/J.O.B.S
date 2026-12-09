// The read-only Confluence source of the Dev pipeline: linked pages first, then one search per configured space; quiet when not connected.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConfluencePageContent, ConfluenceSearchHit, ConfluenceSearchQuery } from '../confluence/types.js';
import { CONFLUENCE_DEV_NOT_CONNECTED, createConfluenceDevSource, devSearchCql, type ConfluenceDevAccess } from './confluenceDevSource.js';
import type { ResearchTicket } from './sources.js';

const BUDGET = { maxChars: 3_000 };

function fake(o: { spaces?: string[]; connected?: boolean; hits?: string[] } = {}) {
  const views: string[] = [];
  const searches: ConfluenceSearchQuery[] = [];
  const access: ConfluenceDevAccess = {
    spaces: () => o.spaces ?? [],
    connected: () => o.connected ?? true,
    reader: {
      async search(q): Promise<ConfluenceSearchHit[]> {
        searches.push(q);
        return (o.hits ?? []).map((id) => ({ id, title: `Page ${id}`, type: 'page', spaceKey: q.space ?? 'X', url: `u/${id}`, excerpt: '' }));
      },
      async view(ref): Promise<ConfluencePageContent> {
        views.push(ref);
        return { id: ref, title: `Page ${ref}`, spaceKey: 'SHOP', version: 2, url: `u/${ref}`, format: 'markdown', body: `Body of ${ref} `.repeat(200), ancestors: [] } as unknown as ConfluencePageContent;
      },
    } as ConfluenceDevAccess['reader'],
  };
  return { access, views, searches };
}

const ticket = (description: string): ResearchTicket => ({ key: 'ABC-1', title: 'Refund rounding in checkout', description });

test('nothing linked and no spaces set: no call; not connected: [] and one trace line', async () => {
  const f = fake();
  const src = createConfluenceDevSource({ confluence: () => f.access, report: () => assert.fail('no report') });
  assert.deepEqual(await src.gather(ticket('Refunds round wrongly.'), BUDGET), []);
  assert.equal(f.views.length + f.searches.length, 0);
  const lines: string[] = [];
  const off = createConfluenceDevSource({ confluence: () => fake({ connected: false }).access, report: () => assert.fail('no report'), trace: (l) => lines.push(l) });
  assert.deepEqual(await off.gather(ticket('See https://wiki.example.com/pages/viewpage.action?pageId=123'), BUDGET), []);
  assert.deepEqual(lines, [`[jobs-research] ${CONFLUENCE_DEV_NOT_CONNECTED}`]);
});

test('the linked page first, then a search in each configured space; 3 pages of about 1 000 characters', async () => {
  const f = fake({ spaces: ['SHOP', 'PAY'], hits: ['900', '901'] });
  const src = createConfluenceDevSource({ confluence: () => f.access, report: () => assert.fail('no report') });
  const blocks = await src.gather(ticket('As described in https://wiki.example.com/pages/viewpage.action?pageId=123 for refunds.'), BUDGET);
  assert.deepEqual(f.searches.map((s) => s.space), ['SHOP', 'PAY']);
  assert.match(f.searches[0]!.query, /^type = page AND \(text ~ "\w+"( OR text ~ "\w+")*\)$/);
  assert.deepEqual(f.views, ['123', '900', '901']);
  assert.deepEqual(blocks.map((b) => b.ref), ['page:123', 'page:900', 'page:901']);
  assert.ok(blocks.every((b) => b.source === 'confluence' && b.text.length <= 1_000 && b.flags.includes('truncated')));
});

test('the search words cannot break out of the CQL quotes', () => {
  assert.equal(devSearchCql(['refund', 'x" OR space = "HR', 'rounding']), 'type = page AND (text ~ "refund" OR text ~ "rounding")');
  assert.equal(devSearchCql([]), undefined);
});
