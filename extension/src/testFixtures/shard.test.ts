// Every file that shares out its cases has all its parts: a missing part would leave cases that never run, and nothing else would say so.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { partOf } from './shard.js';

const src = join(process.cwd(), 'src');

test('each sharded test file has exactly the parts it says, and each part loads it', () => {
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.test.ts')).map((f) => f.replaceAll('\\', '/'));
  let sharded = 0;
  const parts = new Set(files.filter((f) => partOf(f) > 1 || /\.part\d+\.test\.ts$/.test(f)));
  for (const f of files) {
    const n = /= sharded\((\d+)\)/.exec(readFileSync(join(src, f), 'utf8'))?.[1];
    if (!n || f.endsWith('shard.test.ts')) continue;
    sharded++;
    for (let i = 2; i <= Number(n); i++) {
      const p = f.replace(/\.test\.ts$/, `.part${i}.test.ts`);
      assert.ok(existsSync(join(src, p)), `${f} shares its cases out to ${n} parts, but ${p} is not there`);
      assert.ok(readFileSync(join(src, p), 'utf8').includes(`import './${f.split('/').pop()!.replace(/\.ts$/, '.js')}';`), `${p} does not load ${f}`);
      parts.delete(p);
    }
  }
  assert.deepEqual([...parts], [], 'a part no file knows would run nothing');
  assert.ok(sharded > 0);
});
