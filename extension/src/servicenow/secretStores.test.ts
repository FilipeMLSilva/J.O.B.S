// The session and the token live in SecretStorage stamped with the boot time; one from another boot is discarded ("signed in
// until the PC shuts down"). The extension path touches no file, so no file mode matters.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BOOT_TOLERANCE_MS, currentBootTime, readStamped, sameBoot, stampValue } from './bootStamp.js';
import { forgetLegacySignIn, LEGACY_SIGNIN_KEYS, secretSessionStore, secretTokenStore, SNOW_SESSION_KEY, SNOW_USER_TOKEN_KEY, type SecretsRW } from './secretStores.js';

class Mem implements SecretsRW {
  readonly map = new Map<string, string>();
  async get(k: string) {
    return this.map.get(k);
  }
  async store(k: string, v: string) {
    this.map.set(k, v);
  }
  async delete(k: string) {
    this.map.delete(k);
  }
}

const SESSION = { cookie: 'JSESSIONID=A', userToken: 'tok', host: 'h', capturedAt: 5 };
const TOKEN = { accessToken: 'a', expiresAt: 9e12, tokenUrl: 'https://x/oauth_token.do', clientId: 'c' };

test('the boot time is now minus uptime, and two reads of one boot agree within the tolerance', () => {
  assert.equal(currentBootTime(() => 10_000_000, () => 1000), 9_000_000);
  assert.ok(sameBoot(9_000_000, 9_000_000 + BOOT_TOLERANCE_MS));
  assert.ok(!sameBoot(9_000_000, 9_000_000 + BOOT_TOLERANCE_MS + 1));
  assert.ok(!sameBoot(NaN, 1));
});

test('a session stamped with this boot is read back; the stamp is in the stored text', async () => {
  const m = new Mem();
  const s = secretSessionStore(m, () => 5_000_000);
  await s.set(SESSION);
  assert.deepEqual(await s.get(), SESSION);
  assert.match(m.map.get(SNOW_SESSION_KEY)!, /"boot":5000000/);
});

test('a session from another boot is discarded, and deleted from SecretStorage', async () => {
  const m = new Mem();
  await secretSessionStore(m, () => 5_000_000).set(SESSION);
  const afterRestart = secretSessionStore(m, () => 5_000_000 + 3_600_000);
  assert.equal(await afterRestart.get(), undefined);
  assert.equal(m.map.has(SNOW_SESSION_KEY), false, 'gone, not merely ignored');
});

test('the token is boot-stamped the same way', async () => {
  const m = new Mem();
  await secretTokenStore(m, () => 1_000_000).set(TOKEN);
  assert.deepEqual(await secretTokenStore(m, () => 1_000_000 + 30_000).get(), TOKEN, 'clock jitter inside the tolerance is the same boot');
  assert.equal(await secretTokenStore(m, () => 9_000_000).get(), undefined);
  assert.equal(m.map.has(SNOW_USER_TOKEN_KEY), false);
});

test('an unstamped or unreadable value (an old file-era secret) counts as stale', async () => {
  const m = new Mem();
  m.map.set(SNOW_SESSION_KEY, JSON.stringify(SESSION)); // the pre-2.4.0 shape: no stamp
  assert.equal(await secretSessionStore(m, () => 1).get(), undefined);
  m.map.set(SNOW_SESSION_KEY, 'not json');
  assert.equal(await secretSessionStore(m, () => 1).get(), undefined);
  assert.deepEqual(readStamped(stampValue({ a: 1 }, 7), 7), { value: { a: 1 }, stale: false });
  assert.deepEqual(readStamped(undefined, 7), { stale: false });
});

test('The username and PIN an older sign-in kept are deleted; the session and token stay', async () => {
  const m = new Mem();
  m.map.set(LEGACY_SIGNIN_KEYS[0], 'user777');
  m.map.set(LEGACY_SIGNIN_KEYS[1], '1111');
  m.map.set(SNOW_SESSION_KEY, 'kept');
  await forgetLegacySignIn(m);
  assert.deepEqual([...m.map.keys()], [SNOW_SESSION_KEY]);
});
