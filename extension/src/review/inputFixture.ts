// Test fixture (not a test): a tiny repository in memory with a regression planted in a caller outside the diff and in a nested callee.
import { CheckoutReader, type CheckoutFs } from './checkout.js';

export const files: Record<string, string> = {
  'src/pricing.ts': ["import { applyDiscount } from './discount.js';", "import { toCents } from './money.js';", 'export function total(items: number[]): number {', '  const sum = items.map(toCents).reduce((a, b) => a + b, 0);', '  return applyDiscount(sum) * 100;', '}', ''].join('\n'),
  'src/cart.ts': ["import { total } from './pricing.js';", 'export function checkout(items: number[]): number {', '  const t = total(items);', '  return t + 0.5; // CALLER_REGRESSION: still adds dollars to cents', '}', ''].join('\n'),
  'src/discount.ts': ['export function applyDiscount(sum: number): number {', '  return roundTo(sum * 0.9, 2);', '}', 'function roundTo(n: number, digits: number): number {', '  return Math.floor(n); // NESTED_CALLEE_REGRESSION: digits ignored', '}', ''].join('\n'),
  'src/money.ts': ['export function toCents(n: number): number {', '  return n * 100; // CALLBACK_BODY', '}', ''].join('\n'),
  'src/cart.test.ts': ["import { checkout } from './cart.js';", "test('checkout', () => { assert.equal(checkout([1]), 1.5); }); // TEST_TOUCHING", ''].join('\n'),
  'docs/notes.md': '# notes\n'.repeat(5),
};
export const norm = (s: string): string => s.split(String.fromCharCode(92)).join('/');
export const fsOf = (map: Record<string, string>): CheckoutFs => ({
  readFile: async (abs) => {
    const k = Object.keys(map).find((p) => norm(abs).endsWith(`/r/${p}`));
    if (k === undefined) throw new Error('ENOENT');
    return map[k]!;
  },
  readdir: async (abs) => {
    const base = norm(abs).replace(/^.*\/r(?=\/|$)/, '').replace(/^\//, '');
    const seen = new Map<string, boolean>();
    for (const p of Object.keys(map)) {
      if (base && !p.startsWith(`${base}/`)) continue;
      const rest = base ? p.slice(base.length + 1) : p;
      const [head, ...tail] = rest.split('/');
      seen.set(head!, tail.length > 0);
    }
    return [...seen].map(([name, isDirectory]) => ({ name, isDirectory }));
  },
  realpath: async (abs) => abs,
});
export const reader = (map = files): CheckoutReader => new CheckoutReader(['/r'], fsOf(map));

export const DIFF = ['diff --git a/src/pricing.ts b/src/pricing.ts', '--- a/src/pricing.ts', '+++ b/src/pricing.ts', '@@ -3,5 +3,5 @@ export function total(items: number[]): number {', '   const sum = items.map(toCents).reduce((a, b) => a + b, 0);', '-  return applyDiscount(sum);', '+  return applyDiscount(sum) * 100;', ' }', ''].join('\n');
