// A green module proves nothing about the path that RUNS. These read the production wiring as text: the engine the extension builds is given the Developer slot, the action ports
// and the formatter; the tools' registration sets the real action ports; the session hands the writer its slot. Each is two-way (the mutation of the wiring is what they catch).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sessionSource } from '../testFixtures/sessionSource.js';

const src = (rel: string): string => readFileSync(join(__dirname, '..', rel), 'utf8').replace(/\r\n/g, '\n');

test('B8c wiring: the extension builds the engine with the Developer slot, the action ports, the formatter and the toolset schemas', () => {
  const host = src('devagent/vscodeHost.ts');
  assert.match(host, /new DevAgentEngine\(\{[\s\S]*proposer: developer,[\s\S]*actionPorts: lazyActionPorts,[\s\S]*formatter: buildFormatter\([\s\S]*toolSchema: manifestToolSchemas\(/);
  assert.match(host, /buildDeveloper\(sidecar, storagePath, join\(context\.extensionPath, 'agents'\)/);
  assert.match(host, /edit\.deleteFile\(uri/, 'the delete edit is applied through the editor');
});

test('B8c wiring: registering the tools sets the real action ports over the AWS and ITSM tools (through their live paths)', () => {
  const reg = src('lmtools/register.ts');
  // D5 (ON PURPOSE): the ports now also carry the Jira consent path (`jira`), so the pin names defs, deps AND jira.
  assert.match(reg, /setDevActionPorts\(\s*lmToolActionPorts\(\{\s*defs: \[\.\.\.AWS_TOOLS, \.\.\.ITSM_TOOLS\],\s*deps,\s*jira: \{/);
  const ports = src('lmtools/devActionPorts.ts');
  assert.match(ports, /liveGateOutcome\(def, input, o\.deps\)/);
  assert.match(ports, /refusalFor\(def, o\.deps\)/);
});

test('B8c wiring: the session hands the writer its slot, and refused actions go back through Self-Review', () => {
  const s = sessionSource();
  assert.match(s, /withPlan\(\{ \.\.\.e, \.\.\.\(slot && !e\.slot \? \{ slot \} : \{\}\) \}\)/);
  assert.match(s, /\.\.\.\(extra\.slot \? \{ slot: extra\.slot \} : \{\}\)/);
  assert.match(s, /if \(res\.actionNote\) actionNote = res\.actionNote;/);
  assert.match(s, /out\.task = \[out\.task, actionNote\]/);
  const e = src('devagent/engine.ts');
  assert.match(e, /const formatted = await this\.formatChanged\(/);
  assert.match(e, /const actions = asked\.length > 0 \? await this\.runActions\(/);
});

test('B8c: the Developer slot never calls a tool or the model loop itself: no tool-calling surface in developer.ts or devActions.ts', () => {
  for (const f of ['devagent/pipeline/developer.ts', 'devagent/pipeline/devActions.ts']) {
    const t = src(f).replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(t, /runSession|sendRequest|invokeTool|child_process|spawn\(/, f);
  }
  // the writer's single call is ONE runCall: no loop around it besides the one widened re-call
  const dev = src('devagent/pipeline/developer.ts');
  assert.equal((dev.match(/await call\(/g) ?? []).length, 3, 'exactly three call sites: the call, the ONE repeat of a malformed answer and the ONE widened re-call');
  assert.doesNotMatch(dev, /while\s*\(|for\s*\(;;\)/);
});
