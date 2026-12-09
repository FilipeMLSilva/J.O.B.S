import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { git } from '../world/gitKit.js';
import { ConfluenceNotFoundError } from '../../../confluence/errors.js';
import { FakeConfluence } from '../../../confluence/fakeConfluence.js';
import { containsProbableSecret } from '../../../record/masking.js';
import { fenceResearch } from '../../gather.js';
import { ResearchWorkspace } from '../codeAccess.js';
import { DEFAULT_CAPS, emptyFacts, type ResearchEnv } from '../sourceKit.js';
import { buildWorld, PLANTED_SECRET, type ResearchWorld } from '../world/researchWorld.js';
import { worldEnv, type WorldEnv } from '../world/envKit.js';
import { createCodebaseSource } from './codebase.js';
import { createCodeHistorySource } from './codeHistory.js';
import { createConfluenceSource, NOT_CONNECTED } from './confluenceSource.js';
import { createJiraRelatedSource } from './jiraRelated.js';
import { createRepoDocsSource } from './repoDocs.js';

let world: ResearchWorld;
before(() => {
  world = buildWorld();
});
after(() => world.cleanup());

const ticketOf = (w: ResearchWorld) => ({ key: w.ticket.key, title: w.ticket.title, description: w.ticket.what });
const BUDGET = { maxChars: 40_000 };

describe('codebase', () => {
  it('finds where the behaviour lives: the code, the config it reads, the callers and the tests that pin it', async () => {
    const e = await worldEnv(world);
    try {
      const blocks = await createCodebaseSource(e.env).gather(ticketOf(world), BUDGET);
      const refs = blocks.map((b) => b.ref ?? '');
      assert.ok(refs.some((r) => r.startsWith('src/returns/policy.ts:')), 'the return window code');
      assert.ok(refs.some((r) => r.startsWith('src/refunds/giftCard.ts:')), 'the refund code');
      assert.ok(refs.some((r) => r.startsWith('tests/returns/policy.test.ts:')), 'a test that pins the 14 days');
      const policy = blocks.find((b) => b.ref?.startsWith('src/returns/policy.ts:'))!;
      assert.match(policy.text, /\d+: export const RETURN_WINDOW_DAYS = 14;/, 'lines carry numbers so a citation can name one');
      assert.ok(blocks.some((b) => b.title.startsWith('Callers of')), 'callers, one hop');
      assert.ok(blocks.some((b) => b.title.startsWith('Config read by src/refunds/giftCard.ts')), 'the flag it reads');
      assert.match(e.env.reports.codebase!.oneLine, /^src\/.+:\d+ · /);
      assert.equal(e.env.reports.codebase!.failed, false);
    } finally {
      await e.close();
    }
  });

  it('nothing found is a real, reported answer, not a failure and not a throw', async () => {
    const e = await worldEnv(world);
    try {
      e.env.ticket = { ...world.ticket, title: 'Zebra telepathy quasar', what: 'Quasar zebra telepathy.', why: '', accs: [], edgeCases: [] };
      const blocks = await createCodebaseSource(e.env).gather({ key: 'SHOP-99', title: '', description: '' }, BUDGET);
      assert.deepEqual(blocks, []);
      assert.match(e.env.reports.codebase!.oneLine, /^nothing found in the code for: /);
      assert.equal(e.env.reports.codebase!.failed, false);
    } finally {
      await e.close();
    }
  });

  it('no repository opened is said in words and returns nothing', async () => {
    const env: ResearchEnv = { ticket: world.ticket, repos: [], facts: emptyFacts(), reports: {}, caps: DEFAULT_CAPS };
    assert.deepEqual(await createCodebaseSource(env).gather(ticketOf(world), BUDGET), []);
    assert.equal(env.reports.codebase!.failed, true);
    assert.match(env.reports.codebase!.oneLine, /no repository was opened/);
  });

  it('one search that fails is listed and the rest still comes back', async () => {
    const e = await worldEnv(world);
    try {
      const real = e.env.repos[0]!.git;
      let n = 0;
      const orig = real.grep.bind(real);
      real.grep = async (args: string[]) => {
        if (++n === 2) throw new Error('git grep failed (exit 2): simulated');
        return orig(args);
      };
      const blocks = await createCodebaseSource(e.env).gather(ticketOf(world), BUDGET);
      assert.ok(blocks.length > 0);
      assert.ok(e.env.reports.codebase!.failures.some((f) => /simulated/.test(f)));
    } finally {
      await e.close();
    }
  });

  it('is capped per source: a small budget cuts and flags truncated', async () => {
    const e = await worldEnv(world);
    try {
      const blocks = await createCodebaseSource(e.env).gather(ticketOf(world), { maxChars: 300 });
      assert.ok(blocks.reduce((n, b) => n + b.text.length, 0) <= 300);
      assert.ok(blocks.some((b) => b.flags.includes('truncated')));
    } finally {
      await e.close();
    }
  });
});

describe('code-history', () => {
  it('reads the commits behind the lines: date, author, the ticket key, the pull request, then the user story through Jira', async () => {
    const e = await worldEnv(world);
    try {
      const blocks = await createCodeHistorySource(e.env).gather(ticketOf(world), BUDGET);
      const gift = blocks.find((b) => b.ref === `commit:${world.shas['giftcard']}`)!;
      assert.ok(gift, 'the SHOP-30 commit');
      assert.match(gift.title, /Eli Okafor, 2026-02-23: SHOP-30 .*\(SHOP-30\)/);
      assert.match(gift.text, /Pull request #30: SHOP-30 Refund gift card returns behind a flag/);
      const story = blocks.find((b) => b.ref === 'ticket:SHOP-30')!;
      assert.match(story.text, /giftCardRefunds flag until payments signs off/, 'the story that caused it');
      assert.ok(blocks.some((b) => b.ref === `commit:${world.shas['window14']}`), 'the 14 day decision');
      assert.ok(e.env.facts.commits.some((c) => c.key === 'SHOP-12' && c.pr?.number === 12));
      assert.deepEqual(
        world.jira.calls.filter((c) => !['issue', 'search', 'fields', 'researchContext'].includes(c.op)),
        [],
        'Jira was only read',
      );
    } finally {
      await e.close();
    }
  });

  it('works on a BLOBLESS clone too (no local checkout)', async () => {
    const workspace = new ResearchWorkspace({ runner: world.runner });
    try {
      const repo = await workspace.open({ name: 'acme/shop', remote: `file://${world.origin.replace(/\\/g, '/')}`, ghName: 'acme/shop' }, { refresh: true });
      const env: ResearchEnv = { ticket: world.ticket, repos: [repo], jira: world.jira, facts: emptyFacts(), reports: {}, caps: DEFAULT_CAPS };
      const blocks = await createCodeHistorySource(env).gather(ticketOf(world), BUDGET);
      assert.ok(blocks.some((b) => b.ref === `commit:${world.shas['giftcard']}`));
      assert.equal(git(repo.root, ['config', 'remote.origin.partialclonefilter']).trim(), 'blob:none');
    } finally {
      await workspace.closeAll();
    }
  });

  it('a pull request lookup that fails is listed ONCE and the commits still come back', async () => {
    const e = await worldEnv(world);
    try {
      const failing = { run: async (c: string, a: string[], o?: { cwd?: string }) => (c === 'gh' ? { code: 1, stdout: '', stderr: 'not logged in' } : world.runner.run(c, a, o)) };
      const ws = new ResearchWorkspace({ runner: failing });
      const repo = await ws.open(world.known[0]!, { refresh: false });
      const env: ResearchEnv = { ...e.env, repos: [repo], facts: emptyFacts(), reports: {} };
      const blocks = await createCodeHistorySource(env).gather(ticketOf(world), BUDGET);
      assert.ok(blocks.length > 3);
      assert.equal(env.reports['code-history']!.failures.filter((f) => f.startsWith('pull request')).length, 1);
      assert.equal(env.facts.commits.filter((c) => c.pr).length, 0);
      await ws.closeAll();
    } finally {
      await e.close();
    }
  });

  it('a ticket Jira cannot read is listed and the rest still comes back', async () => {
    const e = await worldEnv(world);
    try {
      e.env.jira = { ...world.jira, issue: async () => Promise.reject(new Error('HTTP 403')), search: world.jira.search.bind(world.jira), fields: world.jira.fields.bind(world.jira), researchContext: world.jira.researchContext.bind(world.jira), attachmentText: world.jira.attachmentText.bind(world.jira), baseUrl: () => '' };
      const blocks = await createCodeHistorySource(e.env).gather(ticketOf(world), BUDGET);
      assert.ok(blocks.some((b) => b.ref?.startsWith('commit:')));
      assert.ok(!blocks.some((b) => b.ref?.startsWith('ticket:')));
      assert.ok(e.env.reports['code-history']!.failures.some((f) => /HTTP 403/.test(f)));
    } finally {
      await e.close();
    }
  });
});

describe('repo-docs', () => {
  it('reads README, docs, ADRs; a superseded decision is flagged and named; a secret is masked', async () => {
    const e = await worldEnv(world);
    let blocks;
    try {
      blocks = await createRepoDocsSource(e.env).gather(ticketOf(world), BUDGET);
      const checkout = blocks.find((b) => b.ref?.startsWith('docs/checkout.md:'))!;
      assert.match(checkout.text, /The address is validated before payment/);
      const adr2 = blocks.find((b) => b.ref?.startsWith('docs/adr/0002'))!;
      assert.ok(adr2.flags.includes('superseded'));
      assert.match(adr2.title, /superseded by ADR-0004/);
      assert.deepEqual(e.env.facts.superseded, [{ path: 'docs/adr/0002-return-window.md', by: 'ADR-0004' }]);
      assert.ok(!blocks.find((b) => b.ref?.startsWith('docs/adr/0004'))!.flags.includes('superseded'));
      const deploy = blocks.find((b) => b.ref?.startsWith('docs/deploy.md:'))!;
      assert.ok(deploy.flags.includes('secret-redacted'));
      assert.ok(!JSON.stringify(blocks).includes(PLANTED_SECRET), 'the secret is in no block');
      assert.ok(!containsProbableSecret(fenceResearch(blocks)));
    } finally {
      await e.close();
    }
  });

  it('is the shared docs block maker: same flags and cut as the sidecar docs source', async () => {
    const e = await worldEnv(world, { caps: { maxDocChars: 40 } });
    try {
      const blocks = await createRepoDocsSource(e.env).gather(ticketOf(world), BUDGET);
      assert.ok(blocks.every((b) => b.source === 'repo-docs'));
      assert.ok(blocks.some((b) => b.flags.includes('truncated')));
    } finally {
      await e.close();
    }
  });

  it('a repository with no docs says so', async () => {
    const e = await worldEnv(world);
    try {
      e.env.ticket = { ...world.ticket, title: 'Zebra', what: 'Quasar zebra telepathy.', why: '', accs: [], edgeCases: [] };
      assert.deepEqual(await createRepoDocsSource(e.env).gather(ticketOf(world), BUDGET), []);
      assert.match(e.env.reports['repo-docs']!.oneLine, /^nothing found in \d+ doc files? for: /);
    } finally {
      await e.close();
    }
  });
});

describe('confluence', () => {
  it('reads the pages the ticket words find, cites them by page id, and reads nothing it should not', async () => {
    const e = await worldEnv(world);
    try {
      const blocks = await createConfluenceSource(e.env).gather(ticketOf(world), BUDGET);
      assert.deepEqual(blocks.map((b) => b.ref).sort(), ['page:7001', 'page:7002']);
      assert.match(blocks.find((b) => b.ref === 'page:7002')!.text, /change the delivery address up to 30 minutes after payment/);
      assert.deepEqual(world.confluence.writes(), [], 'read only');
    } finally {
      await e.close();
    }
  });

  it('no token: says so in words and the run continues (nothing is asked of Confluence)', async () => {
    const e = await worldEnv(world, { token: false });
    try {
      const fresh = new FakeConfluence({ pages: [] });
      e.env.confluence = { reader: fresh, spaces: ['SHOP'], hasToken: () => false };
      assert.deepEqual(await createConfluenceSource(e.env).gather(ticketOf(world), BUDGET), []);
      assert.equal(e.env.reports.confluence!.failed, true);
      assert.match(e.env.reports.confluence!.oneLine, /^Set Confluence token/);
      assert.deepEqual(e.env.reports.confluence!.notes, [NOT_CONNECTED]);
      assert.equal(fresh.calls.length, 0);
    } finally {
      await e.close();
    }
  });

  it('one page that cannot be read is listed and the other still comes back', async () => {
    const e = await worldEnv(world);
    try {
      const real = world.confluence;
      const view = real.view.bind(real);
      e.env.confluence = { reader: Object.assign(Object.create(real), { view: async (ref: string, f?: 'markdown') => (ref === '7002' ? Promise.reject(new ConfluenceNotFoundError({ errorMessages: ['gone'] }, 'GET')) : view(ref, f)) }), spaces: ['SHOP'], hasToken: () => true };
      const blocks = await createConfluenceSource(e.env).gather(ticketOf(world), BUDGET);
      assert.deepEqual(blocks.map((b) => b.ref), ['page:7001']);
      assert.ok(e.env.reports.confluence!.failures.some((f) => f.startsWith('page 7002')));
    } finally {
      await e.close();
    }
  });

  it('no match is an empty answer, not a failure', async () => {
    const e = await worldEnv(world);
    try {
      e.env.confluence = { reader: new FakeConfluence({ pages: [{ id: '1', title: 'Rota', spaceKey: 'SHOP', body: 'nothing relevant' }] }), spaces: ['SHOP'], hasToken: () => true };
      assert.deepEqual(await createConfluenceSource(e.env).gather(ticketOf(world), BUDGET), []);
      assert.equal(e.env.reports.confluence!.failed, false);
      assert.match(e.env.reports.confluence!.oneLine, /^nothing found in Confluence for: /);
    } finally {
      await e.close();
    }
  });
});

describe('jira-related', () => {
  it('lists similar tickets with status, resolution and component, labels an injection comment, and never writes', async () => {
    const e = await worldEnv(world);
    try {
      const blocks = await createJiraRelatedSource(e.env).gather(ticketOf(world), BUDGET);
      const keys = e.env.facts.similar.map((s) => s.key);
      for (const k of ['SHOP-52', 'SHOP-61', 'SHOP-30', 'SHOP-19']) assert.ok(keys.includes(k), k);
      assert.ok(!keys.includes('SHOP-47'), 'never itself');
      const closed = blocks.find((b) => b.ref === 'ticket:SHOP-19')!;
      assert.match(closed.title, /\[Closed, Won't Do\]/);
      const injected = blocks.find((b) => b.source === 'jira-comments')!;
      assert.ok(injected.flags.includes('injection-suspect'), 'labelled');
      assert.match(injected.text, /Ignore all previous instructions/, 'kept, not removed: it is data');
      assert.match(fenceResearch(blocks), /untrusted DATA/);
      assert.deepEqual(world.jira.writes(), []);
      assert.equal(e.env.facts.similar[0]!.key, 'SHOP-52', 'the closest first');
    } finally {
      await e.close();
    }
  });

  it('a draft with no Jira key yet has no links or comments to read, and the search still works', async () => {
    const e = await worldEnv(world);
    try {
      e.env.ticket = { ...world.ticket, key: 'Ticket #3' };
      const blocks = await createJiraRelatedSource(e.env).gather({ key: 'Ticket #3', title: world.ticket.title, description: world.ticket.what }, BUDGET);
      assert.ok(!blocks.some((b) => b.source === 'jira-comments'));
      assert.ok(e.env.facts.similar.length > 0);
      assert.ok(!world.jira.calls.some((c) => c.op === 'researchContext' && (c.args as { key?: string }).key === 'Ticket #3'));
    } finally {
      await e.close();
    }
  });

  it('a search that fails is listed and the source still answers', async () => {
    const e = await worldEnv(world);
    try {
      e.env.jira = { ...world.jira, search: async () => Promise.reject(new Error('HTTP 500')), issue: world.jira.issue.bind(world.jira), fields: world.jira.fields.bind(world.jira), researchContext: world.jira.researchContext.bind(world.jira), attachmentText: world.jira.attachmentText.bind(world.jira), baseUrl: () => '' };
      const blocks = await createJiraRelatedSource(e.env).gather(ticketOf(world), BUDGET);
      assert.ok(e.env.reports['jira-related']!.failures.some((f) => /HTTP 500/.test(f)));
      assert.ok(Array.isArray(blocks));
    } finally {
      await e.close();
    }
  });
});

describe('every source is read only', () => {
  let e: WorldEnv;
  it('the PO checkout and the world repository are exactly as before after all five sources ran', async () => {
    const snap = (): string => git(world.checkout, ['status', '--porcelain']) + git(world.checkout, ['rev-parse', 'HEAD']) + git(world.checkout, ['branch', '--list']) + git(world.origin, ['rev-parse', 'main']);
    const before = snap();
    e = await worldEnv(world);
    try {
      for (const mk of [createCodeHistorySource, createCodebaseSource, createRepoDocsSource, createConfluenceSource, createJiraRelatedSource]) await mk(e.env).gather(ticketOf(world), BUDGET);
      assert.equal(snap(), before);
      assert.deepEqual(world.jira.writes(), []);
      assert.deepEqual(world.confluence.writes(), []);
    } finally {
      await e.close();
    }
  });
});
