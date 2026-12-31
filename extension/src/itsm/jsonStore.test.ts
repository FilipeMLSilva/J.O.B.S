import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { FileItsmActivityStore, ITSM_ACTIVITY_FILE } from './activity.js';
import { FileItsmLinkStore, ITSM_LINKS_FILE, ItsmLinks } from './links.js';

test('a half-written link or activity file is kept aside, not silently overwritten by the next save', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-itsm-store-'));
  try {
    for (const name of [ITSM_LINKS_FILE, ITSM_ACTIVITY_FILE]) fs.writeFileSync(path.join(dir, name), '{"INC0012345":');
    new ItsmLinks(new FileItsmLinkStore(dir)).set('INC0099999', { jira: 'ABC-1' });
    assert.deepEqual(new FileItsmActivityStore(dir).load(), {});
    const files = fs.readdirSync(dir);
    for (const name of [ITSM_LINKS_FILE, ITSM_ACTIVITY_FILE]) {
      const kept = files.find((f) => f.startsWith(`${name}.corrupt-`));
      assert.equal(kept && fs.readFileSync(path.join(dir, kept), 'utf8'), '{"INC0012345":');
    }
    assert.equal(new FileItsmLinkStore(dir).load().INC0099999?.jira, 'ABC-1');
    assert.deepEqual(files.filter((f) => f.endsWith('.tmp')), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
