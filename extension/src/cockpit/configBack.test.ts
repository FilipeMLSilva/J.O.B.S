// E2E 2026-10-26 (portfolio, X02): the crumb "<- Queue" of the Configuration sheet posts the page's `back` message, which only switched the
// narrow column and left `config` on: the sheet could not be left with the crumb. A `back` message now also leaves Configuration.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderTopLeft } from './render.js';

test('the Configuration crumb is a `back` control, and the panel\'s `back` message leaves Configuration', () => {
  const html = renderTopLeft({ sidecar: 'up', autonomous: false, unread: 0, version: '0', config: true });
  assert.match(html, /class="crumb"[^>]*><button[^>]*data-act="back"[^>]*>← Back<\/button>/, 'the crumb button is data-act="back"');
  const src = readFileSync(join(__dirname, 'panel.ts'), 'utf8').replace(/\r\n/g, '\n');
  const at = src.indexOf("case 'back':", src.indexOf("case 'select':\n            void select(m.id, { fromPage: true });"));
  assert.ok(at > 0, 'the page-message `back` case exists');
  const body = src.slice(at, src.indexOf('break;', at));
  assert.match(body, /if \(config\) \{\s*config = false;\s*schedule\([^)]*\);\s*\}/, 'back leaves Configuration and redraws (the field patch redraws from the top: schedule({ resetScroll: true }))');
});
