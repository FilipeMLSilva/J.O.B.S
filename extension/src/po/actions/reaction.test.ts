// The native Jira reaction behind "acknowledge". WHAT IS NOT PROVEN: the request that ADDS a reaction (jira/reactions.ts) is a best guess; no Jira
// instance was reachable, so nothing here shows that a real Jira takes it. These tests prove J.O.B.S's side only: the record, the consent, the probe, the failure words.

import '../../testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeJiraWire } from '../../jira/fakeJira.js';
import { REACTION_ADD_BEST_GUESS, REACTION_EMOJI } from '../../jira/reactions.js';
import { panelActDispatcher, poLmTools } from './adapters.js';
import { poRig } from './fakes.js';
import { JiraPoWriter } from './jiraWriter.js';
import { JiraReactions } from './jiraReactions.js';
import { consentFor, PoActionRegistry } from './registry.js';
import type { PoReactionPort } from './types.js';

const PARAMS = { key: 'SHOP-50', reaction: 'up', commentId: '77', reactInJira: true };
const YES = 'Add a thumbs up reaction to comment 77 on SHOP-50 in Jira, and record it in J.O.B.S (Jira\'s reaction request has not been tested on a live Jira)';

/** A rig whose writer is the real JiraPoWriter over the given reaction port, so the op really travels the one approval-gated writer. */
function withReactions(reactions: PoReactionPort | undefined) {
  const rig = poRig();
  const sent: string[] = [];
  const writer = new JiraPoWriter({ jira: new Proxy({}, { get: () => () => sent.push('NOT A REACTION') }) as never, ...(reactions ? { reactions } : {}), runId: () => 'run-1' });
  const registry = new PoActionRegistry({ ...rig.ports, writer, ...(reactions ? { reactions } : {}) });
  return { rig, registry, sent };
}
const port = (over: Partial<PoReactionPort> & { log?: string[] } = {}): PoReactionPort => ({
  available: over.available ?? (async () => true),
  add: over.add ?? (async (c, r) => void over.log?.push(`add ${c} ${r}`)),
});
const record = (rig: ReturnType<typeof poRig>) => rig.state.activity('SHOP-50').map((a) => a.text);

test('with consent for exactly that text the reaction is sent through the writer, and the record is made too; no comment is ever posted', async () => {
  const log: string[] = [];
  const { rig, registry, sent } = withReactions(port({ log }));
  const r = await registry.invoke('acknowledge', PARAMS, { origin: 'tool', consent: consentFor('tool-confirmation', YES) });
  assert.ok(r.ok && /added in Jira as a reaction/.test(r.message) && /untested on a live Jira/.test(r.message) && /No comment was posted/.test(r.message), r.message);
  assert.deepEqual(log, ['add 77 up']);
  assert.deepEqual(sent, [], 'nothing else was sent to Jira (no comment, no edit)');
  assert.ok(rig.state.acknowledgedAt('SHOP-50') !== undefined && record(rig).includes('You agreed (thumbs up)'));
});

test('no consent, or consent for other words: the record is made and the item cleared, nothing is sent, and the person is told', async () => {
  const log: string[] = [];
  const { rig, registry } = withReactions(port({ log }));
  const none = await registry.invoke('acknowledge', PARAMS, { origin: 'panel' });
  assert.ok(none.ok && /^Recorded in J\.O\.B\.S; Jira did not take the reaction: the person has not said yes/.test(none.message), none.message);
  const other = await registry.invoke('acknowledge', PARAMS, { origin: 'panel', consent: consentFor('panel-click', 'Record a thumbs up on SHOP-50 in J.O.B.S (nothing is sent to Jira)') });
  assert.match(other.message, /has not said yes to exactly that/);
  assert.deepEqual(log, []);
  assert.ok(rig.state.acknowledgedAt('SHOP-50') !== undefined, 'recorded and cleared');
});

test('without reactInJira nothing goes to Jira and no yes is needed; the record is made', async () => {
  const log: string[] = [];
  const { rig, registry } = withReactions(port({ log }));
  const r = await registry.invoke('acknowledge', { key: 'SHOP-50', reaction: 'down' }, { origin: 'tool' });
  assert.ok(r.ok && /thumbs down recorded in J\.O\.B\.S\. No comment was posted\./.test(r.message));
  assert.deepEqual(log, []);
  assert.ok(record(rig).includes('You disagreed (thumbs down)'));
});

test('the probe: available true is used; false (or no port) records only and says why; the kill switch stops the Jira part but not the record', async () => {
  const yes = consentFor('tool-confirmation', YES);
  for (const [name, p] of [['unavailable', port({ available: async () => false })], ['no port', undefined]] as const) {
    const log: string[] = [];
    const { rig, registry } = withReactions(p ? { ...p, add: async (c, r) => void log.push(`add ${c} ${r}`) } : undefined);
    const r = await registry.invoke('acknowledge', PARAMS, { origin: 'tool', consent: yes });
    assert.ok(r.ok && /^Recorded in J\.O\.B\.S; Jira did not take the reaction: this Jira does not offer comment reactions/.test(r.message), `${name}: ${r.message}`);
    assert.deepEqual(log, [], name);
    assert.ok(rig.state.acknowledgedAt('SHOP-50') !== undefined, `${name}: recorded`);
  }
  const log: string[] = [];
  const { rig, registry } = withReactions(port({ log }));
  rig.gate.stopped = true;
  const stopped = await registry.invoke('acknowledge', PARAMS, { origin: 'tool', consent: yes });
  assert.ok(stopped.ok && /kill switch/.test(stopped.message) && log.length === 0);
  assert.ok(rig.state.acknowledgedAt('SHOP-50') !== undefined, 'the record is made even when stopped');
});

test('a reaction Jira does not take: the person is told in the required words, the record stays, and nothing is retried', async () => {
  let calls = 0;
  const { rig, registry } = withReactions(port({ add: async () => { calls++; throw new Error('HTTP 404 Not Found'); } }));
  const r = await registry.invoke('acknowledge', PARAMS, { origin: 'tool', consent: consentFor('tool-confirmation', YES) });
  assert.ok(r.ok);
  assert.equal(r.message, 'Recorded in J.O.B.S; Jira did not take the reaction: HTTP 404 Not Found');
  assert.equal(calls, 1, 'no retry');
  assert.ok(rig.state.acknowledgedAt('SHOP-50') !== undefined, 'the record stays');
});

test('a bad comment id or a missing one is told, not sent; sideways is refused outright', async () => {
  const log: string[] = [];
  const { rig, registry } = withReactions(port({ log }));
  const text = (id: string) => `Add a thumbs up reaction to comment ${id} on SHOP-50 in Jira, and record it in J.O.B.S (Jira's reaction request has not been tested on a live Jira)`;
  const bad = await registry.invoke('acknowledge', { ...PARAMS, commentId: '7; DROP' }, { origin: 'tool', consent: consentFor('tool-confirmation', text('7; DROP')) });
  assert.match(bad.message, /no comment id was given/);
  assert.deepEqual(log, []);
  assert.ok(rig.state.acknowledgedAt('SHOP-50') !== undefined, 'the bad id still recorded the acknowledgement');
  const fresh = withReactions(port({ log }));
  const sideways = await fresh.registry.invoke('acknowledge', { ...PARAMS, reaction: 'sideways' }, { origin: 'tool', consent: consentFor('tool-confirmation', YES) });
  assert.ok(!sideways.ok && sideways.refusal === 'invalid');
  assert.equal(fresh.rig.state.acknowledgedAt('SHOP-50'), undefined, 'a refused call records nothing');
  assert.deepEqual(log, []);
});

test('the chat tool: its confirmation names the reaction and the untested request; with no reactInJira there is no card; the command and panel doors ask too', async () => {
  const log: string[] = [];
  const { registry, rig } = withReactions(port({ log }));
  const tool = poLmTools(() => registry).find((t) => t.name === 'jobs_poAcknowledge')!;
  assert.equal(tool.needsConfirmation!({ key: 'SHOP-50', reaction: 'up' }), false);
  assert.equal(tool.needsConfirmation!(PARAMS), true);
  const card = tool.confirmation!(PARAMS);
  assert.match(card.message, /thumbs up reaction to comment 77 on SHOP-50 in Jira/);
  assert.match(card.message, /not been tested on a live Jira/);
  assert.match(await tool.run(PARAMS, undefined as never), /added in Jira as a reaction/, 'Allow in the chat is the consent for that text');
  assert.deepEqual(log, ['add 77 up']);
  // the panel: the click counts only for the text the button showed
  const panel = panelActDispatcher(registry);
  log.length = 0;
  assert.match((await panel({ id: 'acknowledge', params: PARAMS })).message, /has not said yes/);
  assert.match((await panel({ id: 'acknowledge', params: PARAMS, confirmedText: YES })).message, /added in Jira/);
  assert.deepEqual(log, ['add 77 up']);
  assert.ok(rig.state.acknowledgedAt('SHOP-50') !== undefined);
});

test('the Jira side: probed once per session, fail-closed, and the add request is the one best-guess constant (marked untested)', async () => {
  const wire = new FakeJiraWire();
  const client = wire.client();
  let emojiReads = 0;
  const original = wire.send.bind(wire);
  wire.send = async (req) => {
    if (req.url.endsWith('/rest/internal/2/reactions/emojis')) {
      emojiReads++;
      return { status: 200, text: JSON.stringify([{ id: '1f44d', name: 'thumbs up' }, { id: '1f44e' }]), headers: { 'content-type': 'application/json' } };
    }
    return original(req);
  };
  const reactions = new JiraReactions(client);
  assert.equal(await reactions.available('up'), true);
  assert.equal(await reactions.available('down'), true);
  assert.equal(emojiReads, 1, 'one probe per session');
  await reactions.add('77', 'up', { runId: 'run-1' });
  const sent = wire.writes.at(-1)!;
  assert.equal(sent.method, REACTION_ADD_BEST_GUESS.method);
  assert.equal(sent.url, `https://jira.example.test${REACTION_ADD_BEST_GUESS.path}`);
  assert.deepEqual(sent.body, REACTION_ADD_BEST_GUESS.body('77', REACTION_EMOJI.up));
  assert.equal(sent.url.includes('/rest/api/2'), false, 'an internal path, not the public API');
  await assert.rejects(reactions.add('7x', 'up', { runId: 'run-1' }), /numeric id/);
  await assert.rejects(client.addReaction('77', '1f44d', { runId: '' }), /run id/i);

  // fail-closed: a failing read means unavailable for the whole session, and it is not read again
  let failReads = 0;
  const failing = new JiraReactions({ reactionEmojis: async () => { failReads++; throw new Error('HTTP 404'); }, addReaction: async () => undefined });
  assert.equal(await failing.available('up'), false);
  assert.equal(await failing.available('up'), false);
  assert.equal(failReads, 1);
  // an answer that does not list the emoji
  const other = new JiraReactions({ reactionEmojis: async () => ['1f600'], addReaction: async () => undefined });
  assert.equal(await other.available('up'), false);
  assert.equal(await new JiraReactions({}).available('up'), false, 'a client without the calls');
});
