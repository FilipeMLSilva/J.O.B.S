// The best Claude model of the Copilot list decides the cockpit's one banner: shown only when Sonnet is the best, hidden once
// dismissed for the same list, back when the list changes.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claudeTier, modelBanner, SONNET_BANNER } from './claudeTier.js';

const m = (id: string, name?: string) => ({ id, family: id, ...(name ? { name } : {}) });

test('the best Claude family: Opus over Sonnet over the rest; none when Copilot lists no Claude', () => {
  assert.equal(claudeTier([m('claude-sonnet-5.5'), m('claude-opus-5.5', 'Claude Opus 5.5'), m('gpt-6')]).tier, 'opus');
  assert.deepEqual(claudeTier([m('claude-sonnet-5', 'Claude Sonnet 5'), m('claude-sonnet-5.5', 'Claude Sonnet 5.5'), m('claude-haiku-5.5')]), { tier: 'sonnet', best: 'Claude Sonnet 5.5', signature: 'claude-haiku-5.5,claude-sonnet-5,claude-sonnet-5.5' });
  assert.equal(claudeTier([m('claude-haiku-5.5')]).tier, 'lower');
  assert.equal(claudeTier([m('gpt-6')]).tier, 'none');
  assert.equal(claudeTier([]).tier, 'none');
});

test('the banner shows only when Sonnet is the best; dismissed, it stays hidden until the Claude list changes', () => {
  const sonnet = claudeTier([m('claude-sonnet-5.5')]);
  assert.equal(modelBanner(sonnet, undefined), SONNET_BANNER);
  assert.match(SONNET_BANNER, /^Your Copilot plan offers Sonnet at best\. J\.O\.B\.S works best with Claude Opus: ask for advanced models if you can\.$/);
  assert.equal(modelBanner(sonnet, sonnet.signature), undefined);
  assert.equal(modelBanner(claudeTier([m('claude-sonnet-5.5'), m('claude-sonnet-6')]), sonnet.signature), SONNET_BANNER, 'a changed list shows it again');
  assert.equal(modelBanner(claudeTier([m('claude-opus-5.5')]), undefined), undefined);
  assert.equal(modelBanner(claudeTier([]), undefined), undefined, 'no list (signed out): no banner');
  assert.equal(modelBanner(undefined, undefined), undefined);
});
