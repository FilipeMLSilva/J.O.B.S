// M5(c): every place that builds a ReviewEngine hands it the `review` research (through the one `reviewResearchFor`), so the Review panel,
// the Review dispatch and the review automation draft with the same context. Zero sources still means the old behaviour (reviewResearch.test.ts).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const src = (rel: string): string => readFileSync(join(__dirname, '..', rel), 'utf8');

test('review/panel.ts and automations/panel.ts give their ReviewEngine the review research', () => {
  for (const rel of ['review/panel.ts', 'automations/panel.ts']) {
    const text = src(rel);
    assert.match(text, /import \{ reviewResearchFor \} from '\.\.\/research\/researchVscode\.js'/, rel);
    assert.match(text, /new ReviewEngine\(\{[\s\S]{0,900}research: reviewResearchFor\(sidecar, storagePath,/, rel);
  }
});

test('no ReviewEngine is built anywhere without it', () => {
  const builders = ['review/panel.ts', 'automations/panel.ts', 'viewers/panel.ts', 'lmtools/register.ts'].filter((rel) => /new ReviewEngine\(/.test(src(rel)));
  for (const rel of builders) assert.match(src(rel), /research:/, `${rel} builds a ReviewEngine`);
});
