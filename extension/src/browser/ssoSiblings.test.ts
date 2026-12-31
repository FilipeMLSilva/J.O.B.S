import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerSsoSibling, ssoSignedIn } from './ssoSiblings.js';

test('A sign-in through the SSO runs the other services\' quiet sign-ins, not its own, and a failing one does not stop the rest', async () => {
  const ran: string[] = [];
  const regs = [
    registerSsoSibling('ServiceNow', async () => void ran.push('ServiceNow')),
    registerSsoSibling('portal', async () => {
      ran.push('portal');
      throw new Error('no tab');
    }),
    registerSsoSibling('other', async () => void ran.push('other')),
  ];
  try {
    await ssoSignedIn('ServiceNow');
    assert.deepEqual(ran, ['portal', 'other']);
  } finally {
    for (const r of regs) r.dispose();
  }
});

test('A quiet sign-in that itself signs in does not start another round', async () => {
  const ran: string[] = [];
  const regs = [
    registerSsoSibling('a', async () => {
      ran.push('a');
      await ssoSignedIn('a');
    }),
    registerSsoSibling('b', async () => void ran.push('b')),
  ];
  try {
    await ssoSignedIn('b');
    assert.deepEqual(ran, ['a']);
  } finally {
    for (const r of regs) r.dispose();
  }
});
