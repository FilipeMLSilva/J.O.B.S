// The sign-in in VS Code's integrated browser captures the instance's cookies and the g_ck token. They go to the session
// store and nowhere else: no trace line, progress message, failure sentence, tool-style result or thrown error carries a secret value. The
// old in-window login pinned "in NO store and NO log"; this pins the same for the new capture, driven with fakes end to end
// (waitForSignIn -> the ServiceNow target -> BrowserLogin -> the client), with every sink collected.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as vm from 'node:vm';
import { waitForSignIn, wrapCapture, type EmbeddedBrowserPort, type EmbeddedSignIn, type SignInOutcome, type SignInTarget } from './embeddedSignIn.js';
import { snowSignInTarget } from '../servicenow/browserLogin.js';
import { createSnowClient } from '../servicenow/factory.js';
import { FakeSnow } from '../servicenow/fakeSnow.js';
import { memorySessionStore } from '../servicenow/session.js';

const ORIGIN = 'https://fake.service-now.test';
const SECRETS = ['g_ck-SECRET-7731', 'JSESSIONID-SECRET-4421', 'route-SECRET-9908'];

/** A page whose probe answers with the g_ck and whose cookies are the secrets, or whose cookie read fails with a message that quotes them. */
function page(failWith?: string): unknown {
  return {
    url: () => `${new FakeSnow({ tables: {} }).origin}/incident_list.do`,
    waitForFunction: async () => true,
    waitForTimeout: async () => undefined,
    evaluate: async () => ({ ck: SECRETS[0], status: 200 }),
    context: () => ({
      newCDPSession: async () => ({
        send: async () => {
          if (failWith) throw new Error(failWith);
          return { cookies: [{ name: 'JSESSIONID', value: SECRETS[1], domain: 'fake.service-now.test' }, { name: 'glide_user_route', value: SECRETS[2], domain: '.service-now.test' }] };
        },
        detach: async () => undefined,
      }),
    }),
    close: async () => undefined,
  };
}

/** VS Code's browser tools as a port: the tab is on the instance, the capture runs as VS Code runs it (a fresh vm context, `page` given). */
function port(p: unknown, sink: string[]): EmbeddedBrowserPort {
  return {
    open: async (url) => (sink.push(`open ${url}`), 'tab-1'),
    location: async () => `${new FakeSnow({ tables: {} }).origin}/incident_list.do?sysparm_limit=1`,
    evaluate: async (_id, code) => {
      const fn = vm.compileFunction(`return (async (page) => { ${code} })(page)`, ['page'], { parsingContext: vm.createContext() }) as (x: unknown) => Promise<unknown>;
      return JSON.stringify(await fn(p));
    },
    close: async (id) => void sink.push(`close ${id}`),
  };
}

function rig(failWith?: string) {
  const sinks: string[] = [];
  let t = 0;
  const clock = { now: () => t, sleep: async (ms: number) => void (t += ms) };
  const b = port(page(failWith), sinks);
  const embedded: EmbeddedSignIn = {
    available: () => true,
    unavailableReason: () => 'no browser tools',
    signIn: <T>(target: SignInTarget<T>): Promise<SignInOutcome<T>> =>
      waitForSignIn(b, target, { ...clock, timeoutMs: 20_000, pollMs: 1000, recheckMs: 5000, progress: (stage, url) => sinks.push(`progress ${stage} ${url ?? ''}`) }),
  };
  const fake = new FakeSnow({ tables: { incident: [] }, sessionCookie: 'JSESSIONID=x' });
  const store = memorySessionStore();
  const snow = createSnowClient({ env: {}, url: () => fake.origin, sessionStore: store, browserLauncher: { launch: () => assert.fail('no window is started') }, embedded, transport: fake, trace: (l) => sinks.push(`trace ${l}`), ...clock });
  return { sinks, snow, store };
}

const leaks = (sinks: readonly unknown[]): string[] => SECRETS.filter((s) => JSON.stringify(sinks).includes(s));

test('C-07: a sign-in that captures the cookies and g_ck keeps them in the session store only: no trace, progress line or tool-style result carries one', async () => {
  const { sinks, snow, store } = rig();
  const result = await snow.embeddedSignIn();
  assert.deepEqual(result, { ok: true });
  assert.ok(store.value?.cookie?.includes(SECRETS[1]!) && store.value.userToken === SECRETS[0], 'the session store is the one place they live');
  sinks.push(JSON.stringify(result));
  assert.ok(sinks.some((s) => s.startsWith('progress signed-in')), 'the sink collected the run');
  assert.deepEqual(leaks(sinks), [], 'no secret value in any sink');
});

test('C-07: a capture that fails with an error quoting the cookies says "did not complete" or times out in words, and the error text never reaches a sink', async () => {
  const quoted = `CDP refused Network.getCookies: JSESSIONID=${SECRETS[1]}; glide_user_route=${SECRETS[2]}; g_ck=${SECRETS[0]}`;
  const { sinks, snow, store } = rig(quoted);
  const result = await snow.embeddedSignIn();
  assert.equal(result.ok, false);
  sinks.push(JSON.stringify(result));
  assert.equal(store.value, undefined, 'nothing is stored from a failed capture');
  assert.deepEqual(leaks(sinks), [], 'neither the failure sentence nor the trace repeats the secrets');
});

test('C-07: the capture code itself never writes a cookie or token anywhere but its returned answer (no console, no trace call)', () => {
  const code = wrapCapture(snowSignInTarget(ORIGIN).captureCode);
  assert.doesNotMatch(code, /console\.|localStorage|sessionStorage|writeFile|trace\(/);
});
