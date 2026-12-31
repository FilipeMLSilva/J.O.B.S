import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEV_AGENT, isPoTool, offered, PO_AGENT, PO_TOOLS_KEY, SERVICE_WHEN, serviceOfTool, toolsForChat } from './agents.js';
import { PoTools } from './poTools.js';

const manifest = (JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as { contributes: { languageModelTools: { name: string; toolReferenceName: string; when?: string }[] } }).contributes.languageModelTools;

test('a developer chat is served every tool but the Product Owner ones; a PO chat is served all', () => {
  const tools = manifest.map((t) => ({ name: t.toolReferenceName }));
  const dev = toolsForChat('Dev - ABC-1', tools).map((t) => t.name);
  assert.ok(dev.includes('jobsStartPipeline') && dev.includes('jobsPostReview') && dev.includes('jobsRefineTicket'));
  assert.ok(!dev.some((n) => /^jobsPo[A-Z]/.test(n)));
  assert.equal(toolsForChat('PO - ABC-1', tools).length, tools.length);
  assert.equal(toolsForChat('Creating - Batch #2', tools).length, tools.length);
});

test('in the manifest the Product Owner tools and the tools of a service to set up, and only they, carry their condition', () => {
  for (const t of manifest) {
    const service = serviceOfTool(t.name);
    assert.equal(t.when, isPoTool(t.name) ? `${PO_TOOLS_KEY} != 'off'` : service ? SERVICE_WHEN[service] : undefined, t.name);
    assert.equal(serviceOfTool(t.toolReferenceName), service, 'both spellings of a name agree');
  }
});

test('the AWS and ServiceNow tools are offered only when that service is set up', () => {
  const tools = manifest.map((t) => ({ name: t.toolReferenceName }));
  const none = offered(tools, { aws: false, itsm: false }).map((t) => t.name);
  assert.ok(!none.some((n) => /^jobs(Aws|Itsm)/.test(n)) && none.includes('jobsStartPipeline'));
  assert.ok(offered(tools, { aws: true, itsm: false }).some((t) => t.name === 'jobsAwsRun'));
  assert.equal(offered(tools, { aws: true, itsm: true }).length, tools.length);
});

test('the tools are off in Dev mode, on in PO mode, and stay on once a PO chat opened in the window', () => {
  const set: string[] = [];
  let mode: 'dev' | 'po' | undefined;
  const p = new PoTools();
  p.opens({ agent: DEV_AGENT, title: 'Dev - ABC-1' });
  p.wire({ mode: () => mode, set: (v) => void set.push(v) });
  mode = 'po';
  p.update();
  mode = 'dev';
  p.update();
  p.update();
  p.opens({ title: 'PO - ABC-1' });
  p.opens({ agent: PO_AGENT });
  p.update();
  assert.deepEqual(set, ['off', 'on', 'off', 'on']);
});
