// Every changed name gets its OWN grep budget. The reader caps a grep at 100 hits; `usagesIn` used to build ONE pattern of all the changed
// names, so a common name that fills the 100 starved a rare one (its three real callers were never reached). Each name now has its own budget.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CheckoutReader } from './checkout.js';
import { usagesIn } from './integration.js';

test('a name with more than 100 matching lines does not starve a rare name: the rare one still gets its 3 hits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-b1-m3-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    // `a-common.ts` is read FIRST (sorted order) and alone holds 150 lines of the common name.
    writeFileSync(join(dir, 'src', 'a-common.ts'), Array.from({ length: 150 }, (_, i) => `commonName(${i});`).join('\n'));
    writeFileSync(join(dir, 'src', 'z-rare.ts'), 'rareName(1);\nconst x = 2;\nrareName(2);\nrareName(3);\n');
    const text = await usagesIn(new CheckoutReader([dir]), { names: ['commonName', 'rareName'], routes: [] }, new Set());
    const rare = text.slice(text.indexOf('rareName:'));
    assert.equal((rare.match(/z-rare\.ts:\d+:/g) ?? []).length, 3, `the rare name keeps its 3 hits; got:\n${rare}`);
    const common = text.slice(text.indexOf('commonName:'), text.indexOf('rareName:'));
    assert.equal((common.match(/a-common\.ts:\d+:/g) ?? []).length, 100, 'the common name is still capped at 100');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
