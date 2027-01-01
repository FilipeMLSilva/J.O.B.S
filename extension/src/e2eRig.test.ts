// The real-window tests talk to VS Code over one socket. A call whose answer is lost must end: once it held a whole suite until the job's own limit.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

interface Cdp { send(method: string, params?: object, sessionId?: string): Promise<unknown>; on(fn: (m: { method: string }) => void): void; ws: FakeSocket }
class FakeSocket {
  readyState = 1;
  sent: { id: number; method: string }[] = [];
  onmessage: (e: { data: string }) => void = () => undefined;
  onclose: () => void = () => undefined;
  send(s: string): void {
    this.sent.push(JSON.parse(s) as { id: number; method: string });
  }
  say(m: object): void {
    this.onmessage({ data: JSON.stringify(m) });
  }
}

test('every call to the window ends: with its answer, with the page, with the window, or with the clock', async () => {
  const had = globalThis.WebSocket;
  (globalThis as { WebSocket: unknown }).WebSocket = FakeSocket;
  try {
    const { Cdp: Real } = (await import(pathToFileURL(path.join(__dirname, '..', 'scripts', 'e2e', 'rig.mjs')).href)) as { Cdp: new (url: string, ms?: number) => Cdp };
    const c = new Real('ws://x', 60);
    const heard: string[] = [];
    c.on((m) => heard.push(m.method));
    const answered = c.send('A');
    c.ws.say({ id: 1, result: { ok: 1 } });
    assert.deepEqual(await answered, { ok: 1 });

    const gone = c.send('B', {}, 's1');
    const other = c.send('C', {}, 's2');
    c.ws.say({ method: 'Target.detachedFromTarget', params: { sessionId: 's1' } });
    await assert.rejects(gone, /B: no answer, the page went away/);
    assert.deepEqual(heard, ['Target.detachedFromTarget'], 'the listeners still hear it');
    c.ws.say({ id: 3, result: 'still here' });
    assert.equal(await other, 'still here');

    await assert.rejects(c.send('D'), /D: no answer, waited 60 ms/);
    c.ws.say({ id: 4, result: 'late' }); // a late answer is nobody's

    const closing = c.send('Browser.close');
    c.ws.readyState = 3;
    c.ws.onclose();
    await assert.rejects(closing, /the window closed/);
    await assert.rejects(c.send('E'), /the window closed/);
  } finally {
    globalThis.WebSocket = had;
  }
});
