// Regression guard: a webview whose CSP `script-src` does not carry the exact
// nonce on every <script> tag runs no script at all, and the page looks fine
// but is dead. Checked for every webview builder, on the real (no-fake) HTML.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harnessViews } from './harness.js';
import { freshNonce } from './theme.js';

function cspOf(html: string): string {
  const m = /<meta http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html);
  assert.ok(m, 'page has a Content-Security-Policy meta tag');
  return m[1];
}

for (const nonce of [undefined, freshNonce()]) {
  for (const view of harnessViews(nonce ? { nonce } : undefined)) {
    test(`CSP: ${view.id} script-src nonce matches every <script> tag${nonce ? ' (custom nonce)' : ''}`, () => {
      const csp = cspOf(view.html);
      const scriptSrc = /(?:^|;)\s*script-src ([^;]*)/.exec(csp);
      assert.ok(scriptSrc, `script-src present in: ${csp}`);
      const allowed = [...scriptSrc[1].matchAll(/'nonce-([^']+)'/g)].map((m) => m[1]);
      assert.equal(allowed.length, 1, 'exactly one nonce in script-src');
      assert.ok(!/'unsafe-inline'|\*/.test(scriptSrc[1]), 'script-src does not fall back to unsafe-inline or a wildcard');
      const tags = [...view.html.matchAll(/<script\b([^>]*)>/g)];
      assert.ok(tags.length >= 1, 'page has a script');
      for (const t of tags) {
        const n = /\bnonce="([^"]*)"/.exec(t[1]);
        assert.ok(n, `<script${t[1]}> has a nonce`);
        assert.equal(n[1], allowed[0], 'script nonce equals the CSP nonce');
      }
      assert.ok(!/\son(click|change|input|submit|load)\s*=/i.test(view.html), 'no inline event handlers (blocked by the CSP)');
      assert.ok(!/<script[^>]*\ssrc=/i.test(view.html), 'no external script');
      if (nonce && view.id !== 'inbox') assert.equal(allowed[0], nonce, 'builder honours the nonce it was given');
    });
  }
}
