import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listCopilotModels, proveCopilot, provePromptShape } from './copilotStep.js';
import { FakeCopilotPort, FakeProbePromptPort } from './fakePorts.js';
import { SidecarProbePromptPort } from './sidecarPorts.js';

test('listCopilotModels reports the models and their count', async () => {
  const port = new FakeCopilotPort([
    { id: 'a', name: 'company Copilot default' },
    { id: 'b', name: 'gpt-4o' },
  ]);
  const result = await listCopilotModels(port);
  assert.equal(result.modelCount, 2);
  assert.deepEqual(result.models, ['company Copilot default', 'gpt-4o']);
});

test('proveCopilot: a real reply is a pass — this is the Kink #20 consent-triggering request', async () => {
  const port = new FakeCopilotPort(undefined, { text: 'ok', latencyMs: 800 });
  const proof = await proveCopilot(port);
  assert.equal(proof.ok, true);
  assert.equal(proof.stepId, 'copilot');
  assert.equal(port.calls, 1);
  assert.match(proof.detail, /reply in 0\.8 s/);
});

test('proveCopilot: an error from the model is reported, not thrown', async () => {
  const port = new FakeCopilotPort(undefined, new Error('no Copilot chat model is available'));
  const proof = await proveCopilot(port);
  assert.equal(proof.ok, false);
  assert.match(proof.detail, /no Copilot chat model is available/);
});

test('proveCopilot: an empty reply is a fail', async () => {
  const port = new FakeCopilotPort(undefined, { text: '', latencyMs: 10 });
  const proof = await proveCopilot(port);
  assert.equal(proof.ok, false);
});


const prompts = new FakeProbePromptPort();

test('provePromptShape: valid JSON is a pass and sends the literal production prompt shape', async () => {
  const port = new FakeCopilotPort(undefined, { text: '{"status": "ok"}', latencyMs: 900 });
  const proof = await provePromptShape(port, prompts);

  assert.equal(proof.ok, true);
  assert.equal(proof.stepId, 'copilot');
  assert.equal(proof.proofId, 'copilot-prompt-shape');
  assert.match(proof.detail, /valid JSON in 0\.9 s/);

  assert.equal(port.prompts.length, 1);
  assert.equal(port.prompts[0], 'FAKE-PROBE-PROMPT');
});

test('provePromptShape: a JSON object wrapped in prose/code fence still passes (liberal parse)', async () => {
  const port = new FakeCopilotPort(undefined, {
    text: 'Sure, here you go:\n```json\n{"status": "ok"}\n```\n',
    latencyMs: 400,
  });
  const proof = await provePromptShape(port, prompts);
  assert.equal(proof.ok, true);
});

test('provePromptShape: plain prose with no JSON object is a fail with the specific reason', async () => {
  const port = new FakeCopilotPort(undefined, { text: "Sure, I'm happy to help with that today!", latencyMs: 400 });
  const proof = await provePromptShape(port, prompts);
  assert.equal(proof.ok, false);
  assert.equal(proof.detail, 'model returned prose, not JSON');
});

test('provePromptShape: JSON missing the required field is a fail (strict validate)', async () => {
  const port = new FakeCopilotPort(undefined, { text: '{"note": "hi"}', latencyMs: 400 });
  const proof = await provePromptShape(port, prompts);
  assert.equal(proof.ok, false);
  assert.match(proof.detail, /missing the required 'status' field/);
});

test('provePromptShape: an empty reply is a fail', async () => {
  const port = new FakeCopilotPort(undefined, { text: '   ', latencyMs: 10 });
  const proof = await provePromptShape(port, prompts);
  assert.equal(proof.ok, false);
  assert.equal(proof.detail, 'empty reply');
});

test('provePromptShape: a declined consent prompt is reported as "consent not granted", not a raw stack', async () => {
  const port = new FakeCopilotPort(undefined, new Error('User declined consent to use Copilot models'));
  const proof = await provePromptShape(port, prompts);
  assert.equal(proof.ok, false);
  assert.equal(proof.detail, 'consent not granted');
});

test('provePromptShape: no available model is reported as "no models available"', async () => {
  const port = new FakeCopilotPort(undefined, new Error('no Copilot chat model is available (vscode.lm.selectChatModels returned none)'));
  const proof = await provePromptShape(port, prompts);
  assert.equal(proof.ok, false);
  assert.equal(proof.detail, 'no models available');
});

test('provePromptShape: a timed-out request is reported as "timeout", not misread as a JSON failure', async () => {
  const port = new FakeCopilotPort(undefined, new Error('Request timed out after 30000ms'));
  const proof = await provePromptShape(port, prompts);
  assert.equal(proof.ok, false);
  assert.equal(proof.detail, 'timeout');
});

// --- M1: the probe prompt comes from the sidecar over RPC ---------------

test('SidecarProbePromptPort asks the sidecar for wizard/probePrompt and the probe sends exactly that text', async () => {
  const calls: { method: string; params: unknown }[] = [];
  const sidecar = {
    async request<T>(method: string, params: unknown): Promise<T> {
      calls.push({ method, params });
      return { prompt: 'PROMPT-FROM-RUST' } as T;
    },
  };
  const port = new FakeCopilotPort(undefined, { text: '{"status": "ok"}', latencyMs: 100 });
  const proof = await provePromptShape(port, new SidecarProbePromptPort(() => sidecar));

  assert.equal(proof.ok, true);
  assert.deepEqual(calls.map((c) => c.method), ['wizard/probePrompt']);
  assert.deepEqual(port.prompts, ['PROMPT-FROM-RUST']);
});

test('provePromptShape: an unavailable sidecar is reported as such, with no fallback prompt and no model call', async () => {
  const port = new FakeCopilotPort(undefined, { text: '{"status": "ok"}', latencyMs: 100 });
  const proof = await provePromptShape(port, new SidecarProbePromptPort(() => undefined));

  assert.equal(proof.ok, false);
  assert.match(proof.detail, /sidecar unavailable/);
  assert.equal(port.calls, 0);
});

test('provePromptShape: a sidecar RPC error is reported as sidecar unavailable', async () => {
  const sidecar = {
    async request<T>(): Promise<T> {
      throw new Error('unknown method');
    },
  };
  const port = new FakeCopilotPort();
  const proof = await provePromptShape(port, new SidecarProbePromptPort(() => sidecar));
  assert.equal(proof.ok, false);
  assert.match(proof.detail, /sidecar unavailable.*unknown method/);
  assert.equal(port.calls, 0);
});
