// What the change does beyond its criteria, kept only when the change shows it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findBeyond, type BeyondInput } from './beyond.js';

const INPUT: BeyondInput = {
  key: 'ABC-1',
  title: 'Failed saves are silent',
  criteria: ['ACC-1: a failed save shows an error'],
  diff: '+throw new InvalidFileError()',
  changed: ['src/ImageUploadForm.tsx', 'cypress/e2e/images.cy.ts'],
  ran: ['yarn test:e2e'],
};
const ask = (beyond: unknown, secret = false) => ({ ask: async () => ({ text: JSON.stringify({ beyond }) }), scan: async () => secret });

test('an item stands only on files the change touched; its test only when written or run here', async () => {
  const out = await findBeyond(ask([
    { what: 'An oversized file no longer shows the backend alert', detail: 'InvalidFileError is skipped in onError.', files: ['./src/ImageUploadForm.tsx'], test: 'cypress/e2e/images.cy.ts' },
    { what: 'Hardens the login', detail: 'x', files: ['src/Login.tsx'] },
    { what: 'Retries the upload', detail: 'y', files: ['src/ImageUploadForm.tsx'], test: 'cypress/e2e/retry.cy.ts' },
    { what: '', detail: 'z', files: ['src/ImageUploadForm.tsx'] },
  ]), INPUT);
  assert.deepEqual(out, [
    { what: 'An oversized file no longer shows the backend alert', detail: 'InvalidFileError is skipped in onError.', files: ['src/ImageUploadForm.tsx'], test: 'cypress/e2e/images.cy.ts' },
    { what: 'Retries the upload', detail: 'y', files: ['src/ImageUploadForm.tsx'] },
  ], 'a file the change did not touch drops the item; a test not written or run here is left out');
  assert.deepEqual(await findBeyond(ask([{ what: 'x', detail: 'y', files: ['src/ImageUploadForm.tsx'] }], true), INPUT), [], 'a secret: no model is asked');
  assert.deepEqual(await findBeyond({ ask: async () => ({ text: 'not json' }), scan: async () => false }, INPUT), []);
  assert.deepEqual(await findBeyond(ask([]), { ...INPUT, diff: '' }), [], 'no change, nothing to say');
});
