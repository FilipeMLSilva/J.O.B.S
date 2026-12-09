// `jobs_writeAgent` as `vscode.lm` drives it: `prepareInvocation` (the card), then `invoke` (the guarded run), over the real write port
// (roster/scaffold.ts `makeScaffoldWrite`, the one roster/register.ts uses) and the real engine; and hostile names. M5a tested `confirmation()` and a copy of
// the write lambda, with inputs production never sends.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { invokeGuarded, LM_TOOLS, type LmToolDef, type LmToolDeps } from '../lmtools/core.js';
import { prepareConfirmed } from '../lmtools/prepareConfirm.js';
import { cleanAgentName } from './agentName.js';
import { RosterEngine, type RosterHost, type RosterSidecar } from './engine.js';
import { FakeFs } from './fakePorts.js';
import { makeScaffoldWrite, type ScaffoldToolPort } from './scaffold.js';

const DIR = '/h/.copilot/agents';
const tool = (name: string): LmToolDef => LM_TOOLS.find((t) => t.name === name)!;

function engineRig(): { engine: RosterEngine; fs: FakeFs } {
  const fs = new FakeFs();
  const sidecar: RosterSidecar = { request: async <T,>() => ({}) as T };
  const host: RosterHost = {
    homeDir: () => '/h',
    now: () => 'now',
    repos: () => [],
    readMap: () => undefined,
    writeMap: async () => undefined,
    fs,
    info: () => undefined,
    warn: () => undefined,
    blanket: () => ({ on: false, suppressed: [], noSwitch: [], unsupported: [] }),
    log: () => undefined,
  };
  return { engine: new RosterEngine(host, sidecar), fs };
}

function deps(port: ScaffoldToolPort | undefined): LmToolDeps {
  return { sidecar: { request: async <T,>() => ({}) as T }, degraded: () => undefined, storagePath: '/s', workspaceRoot: () => undefined, trace: () => undefined, scaffold: () => port } as unknown as LmToolDeps;
}

/** The port as roster/register.ts builds it: the engine's real write through `makeScaffoldWrite`; only the editor open is replaced. */
function realPort(r: { engine: RosterEngine }, opened: string[]): ScaffoldToolPort {
  return { open: async () => '', facts: (repo) => r.engine.repoFacts(repo), write: makeScaffoldWrite(r.engine, (file) => void opened.push(file.replaceAll('\\', '/'))) };
}

/** What `vscode.lm` does for a tool call: `prepareInvocation` (the card), then `invoke` (the guarded run). */
async function asLm(name: string, input: Record<string, unknown>, d: LmToolDeps): Promise<{ card: ReturnType<typeof prepareConfirmed>; out: string }> {
  const def = tool(name);
  const card = prepareConfirmed(def, input, d, () => false);
  return { card, out: await invokeGuarded(def, input, d) };
}

test('jobs_writeAgent through prepareInvocation and the real write port: the card is shown and never skipped, and the run never overwrites', async () => {
  const r = engineRig();
  r.fs.writeFile(`${DIR}/svc-agent.agent.md`, 'MINE, keep');
  const opened: string[] = [];
  const d = deps(realPort(r, opened));
  const md = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
  const card = prepareConfirmed(tool('jobs_writeAgent'), { name: 'svc-agent', markdown: md }, d, () => true);
  assert.equal(card.confirmationMessages?.title, 'Write the agent svc-agent?', 'a click-dispatched job is pre-approved; this tool is never pre-approved');
  assert.match(card.confirmationMessages!.message, /30 lines to ~\/\.copilot\/agents\/svc-agent\.agent\.md/);
  assert.match(card.confirmationMessages!.message, /nothing is overwritten/);
  assert.match(card.confirmationMessages!.message, /line 14/);
  assert.ok(!card.confirmationMessages!.message.includes('line 15'), 'only the start is previewed');
  assert.equal(tool('jobs_writeAgent').skipConfirmation, undefined, 'no setting skips it');
  const out = await invokeGuarded(tool('jobs_writeAgent'), { name: 'svc-agent', markdown: '---\nname: svc-agent\ndescription: d\n---\nbody' }, d);
  assert.match(out.replaceAll('\\', '/'), /Wrote \/h\/\.copilot\/agents\/svc-agent-2\.agent\.md \(the name svc-agent was taken, so svc-agent-2 was used\)/);
  assert.equal(r.fs.readFile(`${DIR}/svc-agent.agent.md`), 'MINE, keep', 'never overwritten');
  assert.deepEqual(opened, [`${DIR}/svc-agent-2.agent.md`]);
  assert.match(await invokeGuarded(tool('jobs_writeAgent'), { name: 'x' }, d), /Needs a name and the agent file text/);
  assert.match(await invokeGuarded(tool('jobs_writeAgent'), { name: 'x', markdown: '   ' }, d), /Needs a name/);
  assert.match(await invokeGuarded(tool('jobs_writeAgent'), { name: 'x', markdown: 'y' }, deps(undefined)), /not available in this window/);
});

test('jobs_writeAgent: the card names the SANITISED file the engine writes, not the raw name the model typed', async () => {
  // NOTE: needs the pending lmtools/core.ts edit (cleanAgentName in the confirmation); see the M5a-fix handover, "Pending edits for other territories".
  const r = engineRig();
  const opened: string[] = [];
  const { card, out } = await asLm('jobs_writeAgent', { name: 'My Agent!', markdown: '---\nname: x\n---\nbody' }, deps(realPort(r, opened)));
  assert.equal(cleanAgentName('My Agent!'), 'my-agent');
  assert.equal(card.confirmationMessages!.title, 'Write the agent my-agent?');
  assert.match(card.confirmationMessages!.message, /~\/\.copilot\/agents\/my-agent\.agent\.md/);
  assert.match(out.replaceAll('\\', '/'), /Wrote \/h\/\.copilot\/agents\/my-agent\.agent\.md/, 'the card and the file agree');
});

test('jobs_writeAgent with hostile names: the file lands directly in the agents folder under a clean name; a name with nothing usable is refused and writes nothing', async () => {
  const hostile = ['../x', '../../evil', '..\\..\\evil', 'C:\\Windows\\x', '/etc/passwd', 'a/b', 'a\\b', 'con', 'NUL', 'com1', 'lpt9', 'aux.agent', 'x'.repeat(200), 'un\u00ef\u202ecode', 'dev', 'jobs-dev'];
  for (const name of hostile) {
    const r = engineRig();
    const opened: string[] = [];
    const { out } = await asLm('jobs_writeAgent', { name, markdown: '---\nname: z\n---\nbody' }, deps(realPort(r, opened)));
    assert.match(out, /^Wrote /, `${JSON.stringify(name)}: ${out}`);
    assert.equal(opened.length, 1);
    const file = opened[0]!;
    assert.ok(file.startsWith(`${DIR}/`), `${JSON.stringify(name)} -> ${file}`);
    const base = file.slice(DIR.length + 1);
    assert.match(base, /^[a-z0-9-]+\.agent\.md$/, `a clean file name directly in the folder: ${base}`);
    assert.ok(!/^(con|prn|aux|nul|com\d|lpt\d)\./.test(base), `not a Windows device name: ${base}`);
    assert.deepEqual(r.fs.readdir(DIR), [base], 'one file, nothing written elsewhere');
  }
  for (const name of ['', '   ', '...', '///', '\\\\']) {
    const r = engineRig();
    const opened: string[] = [];
    const port = realPort(r, opened);
    const { out } = await asLm('jobs_writeAgent', { name, markdown: 'body' }, deps(port));
    assert.match(out, /[Nn]eeds a name/, JSON.stringify(name));
    await assert.rejects(port.write(name, 'body'), /needs a name/, 'the port itself refuses it too');
    assert.deepEqual(r.fs.readdir(DIR), [], 'nothing written');
    assert.deepEqual(opened, []);
  }
  assert.deepEqual(['con', 'nul', 'com1'].map((n) => engineRig().engine.writeAgentFile(n, 'b').name), ['my-con', 'my-nul', 'my-com1']);
});

test('writeAgentFile: a file with no front matter gets one with the free name; a front matter with no name: line gets the line', () => {
  const r = engineRig();
  const a = r.engine.writeAgentFile('plain', 'just text');
  assert.equal(r.fs.readFile(a.file), '---\nname: plain\n---\njust text\n');
  const b = r.engine.writeAgentFile('nameless', '---\ndescription: d\n---\nbody');
  assert.equal(r.fs.readFile(b.file), '---\nname: nameless\ndescription: d\n---\nbody\n');
});
