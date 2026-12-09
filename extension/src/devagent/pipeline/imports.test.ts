// The imports gate resolves the way TypeScript's ESM mode and tsconfig `paths` do, so J.O.B.S's own import style is no false positive.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { missingImports } from './imports.js';

async function withTree(files: Record<string, string>, fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'jobs-imports-'));
  try {
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), c);
    }
    await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('B3: ESM names the output file: ./x.js resolves to x.ts / x.tsx / x.d.ts, .mjs to .mts and .cjs to .cts, a folder index too (J.O.B.S\'s own import style: no false positive)', { timeout: 20_000 }, async () => {
  await withTree(
    {
      'src/a.ts': [
        "import { b } from './b.js';",
        "import type { C } from './c.js';",
        "import { d } from './d.mjs';",
        "import e = require('./e.cjs');",
        "import './side.js';",
        "export { t } from './types.js';",
        "import { i } from './dir/index.js';",
        "const lazy = await import('./b.js');",
        "import { nope } from './nope.js';",
        '',
      ].join('\n'),
      'src/b.ts': 'export const b = 1;\n',
      'src/c.tsx': 'export type C = number;\n',
      'src/d.mts': 'export const d = 1;\n',
      'src/e.cts': 'export = 1;\n',
      'src/side.ts': '\n',
      'src/types.d.ts': 'export const t: number;\n',
      'src/dir/index.ts': 'export const i = 1;\n',
    },
    async (root) => {
      const out = await missingImports(root, ['src/a.ts']);
      assert.deepEqual(out.map((m) => m.spec), ['./nope.js'], JSON.stringify(out));
      assert.equal(out[0]!.line, 9);
    },
  );
});

test('B3: a real JS project is unchanged: ./x.js is x.js, a platform file and a json file still resolve', { timeout: 20_000 }, async () => {
  await withTree(
    { 'a.js': "const x = require('./x.js'); const p = require('./pick'); const j = require('./data.json'); require('./gone');\n", 'x.js': '', 'pick.ios.js': '', 'data.json': '{}' },
    async (root) => {
      assert.deepEqual((await missingImports(root, ['a.js'])).map((m) => m.spec), ['./gone']);
    },
  );
});

test('B3: tsconfig `paths` (comments and trailing commas allowed) are honoured: an alias that resolves passes, one that points at nothing is named; bare packages are never judged', { timeout: 20_000 }, async () => {
  await withTree(
    {
      'tsconfig.json': '{\n  // aliases\n  "compilerOptions": { "baseUrl": ".", "paths": { "@app/*": ["src/*"], "~lib": ["lib/index.ts"], }, /* end */ },\n}\n',
      'src/screens/Home.tsx': ["import { A } from '@app/util/a';", "import { l } from '~lib';", "import { g } from '@app/util/ghost';", "import React from 'react';", "import { z } from '@other/pkg';", ''].join('\n'),
      'src/util/a.ts': 'export const A = 1;\n',
      'lib/index.ts': 'export const l = 1;\n',
    },
    async (root) => {
      const out = await missingImports(root, ['src/screens/Home.tsx']);
      assert.deepEqual(out.map((m) => m.spec), ['@app/util/ghost'], JSON.stringify(out));
      assert.equal(out[0]!.target, 'src/util/ghost');
    },
  );
});

test('B3: no tsconfig, or an unreadable one, claims nothing: a bare specifier is never reported', { timeout: 20_000 }, async () => {
  await withTree({ 'a.ts': "import x from '@app/x';\nimport y from 'lodash';\n", 'tsconfig.json': '{ not json' }, async (root) => {
    assert.deepEqual(await missingImports(root, ['a.ts']), []);
  });
});
