// The recorded-contracts suite (Batch FO, "Recorded contracts"). Every external boundary has a contract; the real
// clients are replayed against it; a deliberately wrong client must FAIL against it; record mode scrubs at write time.
// Nothing here uses a hand-written mock of the client under test: the answers are the contracts' bytes.

import '../testEnv.js'; // J19: no tracker token from the shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BOUNDARIES, parseTapes, validateTape, type CommandInteraction, type McpInteraction, type Tape } from './format.js';
import { ContractViolation, RecordedCommandRunner, RecordedCopilotPort, contractsDir, loadContractDir, loadContractFile } from './replay.js';
import { NEUTRAL_CLIENT_VERSION, neutralClientVersion, LM_PROBE_PROMPT, MCP_PROBE_METHODS, MCP_PROBE_TOOLS, ReadOnlyViolation, RecordingGhRunner, isReadOnlyGh, pairTranscript, recordContracts } from './record.js';
import { Scrubber, emptyKnown, findLeaks } from './scrub.js';
import { openRecordedMcp } from './nodeRecord.js';
import { NodeMcpLauncher } from '../wizard/mcpClient.js';
import { JsonRpcConnection } from '../rpc.js';
import { initializeMcp, proveConfluenceSpaces } from '../wizard/atlassianStep.js';
import { detectGh } from '../wizard/ghStatus.js';
import { proveGhRepoView, proveGithub } from '../wizard/githubStep.js';
import { listCopilotModels, proveCopilot } from '../wizard/copilotStep.js';
import { FakeCommandRunner } from '../wizard/fakePorts.js';
import { GhCodingAgent } from '../live/codingAgent.js';
import { GuardedRunner } from '../live/allowList.js';
import { FixedStopCheck, RecordingSleeper } from '../live/fakePorts.js';

const dir = contractsDir();
const replayServer = path.resolve(__dirname, '..', '..', 'test-fixtures', 'mock-mcp', 'replay-server.mjs');
const mockServer = path.resolve(__dirname, '..', '..', 'test-fixtures', 'mock-mcp', 'server.mjs');
const node = process.execPath;

const seed = (name: string): { file: string; tape: Tape } => {
  const file = path.join(dir, `${name}.seed.jsonl`);
  return { file, tape: loadContractFile(file)[0]! };
};

// ------------------------------------------------------------------ M1/M2: the files themselves

test('every boundary has a contract, each well formed, each seed citing its sources', () => {
  const all = loadContractDir(dir);
  for (const b of BOUNDARIES) assert.ok(all.some((x) => x.tape.header.boundary === b), `no contract for ${b}`);
  for (const { file, tape } of all) {
    assert.deepEqual(validateTape(tape), [], path.basename(file));
    if (tape.header.provenance === 'spec') assert.ok(tape.header.sources.every((s) => /^https:\/\//.test(s)), `${path.basename(file)} cites URLs`);
  }
});

test('a spec tape that breaks the transport rules is rejected by the validator', () => {
  const bad = parseTapes(fs.readFileSync(path.join(dir, 'mcp-atlassian.seed.jsonl'), 'utf8'))[0]!;
  const first = bad.interactions[0] as McpInteraction;
  first.request.raw = `Content-Length: 12\r\n\r\n${first.request.raw}`;
  (bad.interactions[1] as McpInteraction).response.raw = '{"jsonrpc":"2.0"}\n{"jsonrpc":"2.0"}\n';
  const problems = validateTape(bad);
  assert.ok(problems.some((p) => /Content-Length/.test(p)));
  assert.ok(problems.some((p) => /exactly one line/.test(p)));
});

test('every gh and copilot tape replays its own recorded bytes verbatim, and refuses what it never recorded', async () => {
  for (const { tape } of loadContractDir(dir)) {
    if (tape.header.boundary === 'gh') {
      const runner = new RecordedCommandRunner(tape);
      for (const i of tape.interactions as CommandInteraction[]) {
        const argv = i.request.argv.map((a) => (a === '*' ? 'any generated text' : a));
        assert.deepEqual(await runner.run('gh', argv, { env: i.request.env }), { code: i.response.exitCode, stdout: i.response.stdout, stderr: i.response.stderr });
      }
      assert.deepEqual(runner.unused(), []);
      await assert.rejects(runner.run('gh', ['pr', 'merge', '1']), ContractViolation);
      await assert.rejects(runner.run('git', ['status']), ContractViolation);
    }
    if (tape.header.boundary === 'copilot-lm') {
      await assert.rejects(new RecordedCopilotPort(tape).testRequest('a prompt nobody recorded'), ContractViolation);
    }
  }
});

// ------------------------------------------------------------------ the gh boundary

const ghSeed = (): Tape => seed('gh').tape;

test('gh: the wizard detects the account, and the GitHub Enterprise repo is asked for as host/owner/repo', async () => {
  const runner = new RecordedCommandRunner(ghSeed());
  const state = await detectGh(runner);
  assert.equal(state.kind, 'signed-in');
  assert.equal(state.kind === 'signed-in' && state.account, 'monalisa');

  const ghe = await proveGithub(new RecordedCommandRunner(ghSeed()), 'https://ghe.example.com/ExampleOrg/example-repo.git');
  assert.equal(ghe.ok, true, ghe.detail);
  const direct = await proveGhRepoView(new RecordedCommandRunner(ghSeed()), 'ghe.example.com/ExampleOrg/example-repo');
  assert.equal(direct.ok, true, direct.detail);
  assert.equal((await proveGhRepoView(new RecordedCommandRunner(ghSeed()), 'ExampleOrg/example-repo')).ok, true);
});

test('gh: the coding agent lists then creates an issue exactly as gh answers, and reads the URL gh prints', async () => {
  const runner = new RecordedCommandRunner(ghSeed());
  const agent = new GhCodingAgent(new GuardedRunner(runner), new RecordingSleeper(), new FixedStopCheck(false));
  const ticket = { id: 'EXAMPLE-42', title: 'Add a health check', description: 'd', repo: 'ExampleOrg/example-repo', labels: [] };
  const plan = { milestones: [{ name: 'Implement', breakpoint: 'files exist' }], planned_files: ['src/health.ts'] };
  const { handle } = await agent.assign(ticket, plan, 'live-r1');
  assert.equal(handle, 'ExampleOrg/example-repo#123');
  assert.deepEqual(runner.unused().filter((id) => id.startsWith('issue')), []);
});

test('WRONG CLIENT: reading `host/Repo` as owner/repo (the old GHE bug) fails against the gh contract', async () => {
  // The bug: the remote's host was taken as the owner and the real owner as the repo.
  const legacyArg = (remote: string): string => {
    const parts = remote.replace(/^https?:\/\//, '').replace(/\.git$/, '').split('/');
    return `${parts[0]}/${parts[1]}`; // 'ghe.example.com/ExampleOrg'
  };
  const wrong = new RecordedCommandRunner(ghSeed());
  await assert.rejects(wrong.run('gh', ['repo', 'view', legacyArg('https://ghe.example.com/ExampleOrg/example-repo.git')]), (e: Error) => e instanceof ContractViolation && /no recording for: gh repo view ghe\.example\.com\/ExampleOrg\b/.test(e.message));
});

// ------------------------------------------------------------------ the MCP boundary (a real child process)

interface RawRun {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** A hand-rolled client that writes exactly the bytes given, then closes stdin: the shape a wrong client has. */
function rawClient(server: string, env: Record<string, string>, writes: string[]): Promise<RawRun> {
  return new Promise((resolve) => {
    const child = spawn(node, [server], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.stdin.on('error', () => {});
    const killer = setTimeout(() => child.kill(), 5000);
    child.on('close', (code) => {
      clearTimeout(killer);
      resolve({ stdout, stderr, code });
    });
    for (const w of writes) child.stdin.write(w);
    child.stdin.end();
  });
}

const mcpEnv = (file: string): Record<string, string> => ({ MCP_CONTRACT_FILE: file });
const mcpSeedFile = path.join(dir, 'mcp-atlassian.seed.jsonl');
const mcpLine = (id: string): string => (seed('mcp-atlassian').tape.interactions.find((i) => i.id === id) as McpInteraction).request.raw;

test('mcp: the real client (NodeMcpLauncher) completes the handshake and both proofs against the recorded bytes', async () => {
  const connection = await new NodeMcpLauncher(node, [replayServer]).launch(mcpEnv(mcpSeedFile));
  try {
    await initializeMcp(connection);
    assert.equal((await proveConfluenceSpaces(connection)).ok, true);
  } finally {
    connection.close();
  }
});

test('mcp: the replay answers with the recorded bytes only, one JSON-RPC line each, ids echoed', async () => {
  const run = await rawClient(replayServer, mcpEnv(mcpSeedFile), [mcpLine('initialize'), mcpLine('initialized-notification'), mcpLine('jira-get-all-projects').replace('"id":3', '"id":77')]);
  assert.equal(run.code, 0, run.stderr);
  const lines = run.stdout.split('\n').filter(Boolean);
  assert.equal(lines.length, 2, 'a notification gets no answer');
  assert.deepEqual(lines.map((l) => (JSON.parse(l) as { id: number }).id), [1, 77]);
  const recorded = seed('mcp-atlassian').tape.interactions as McpInteraction[];
  assert.equal(lines[0] + '\n', recorded.find((i) => i.id === 'initialize')!.response.raw);
});

test('mcp: clientInfo.version is our own release version and is not matched (a bump touches no contract)', async () => {
  const init = mcpLine('initialize');
  assert.ok(!/1\.\d+\.\d+/.test(JSON.parse(init).params.clientInfo.version), 'the seed pins no real release version');
  const bumped = init.replace(`"version":"${NEUTRAL_CLIENT_VERSION}"`, '"version":"9.9.9"');
  assert.notEqual(bumped, init);
  const run = await rawClient(replayServer, mcpEnv(mcpSeedFile), [bumped]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, (seed('mcp-atlassian').tape.interactions.find((i) => i.id === 'initialize') as McpInteraction).response.raw);
});

test('WRONG CLIENT: a different clientInfo.name still fails, whatever the version', async () => {
  const wrong = mcpLine('initialize').replace('"name":"jobs"', '"name":"not-jobs"').replace(`"version":"${NEUTRAL_CLIENT_VERSION}"`, '"version":"9.9.9"');
  const run = await rawClient(replayServer, mcpEnv(mcpSeedFile), [wrong]);
  assert.equal(run.code, 3);
  assert.match(run.stderr, /no recording for request/);
});

test('record mode writes a version-neutral initialize request', () => {
  const live = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'jobs', version: '1.1.1' } } }) + '\n';
  const out = neutralClientVersion(live);
  assert.equal((JSON.parse(out) as { params: { clientInfo: { name: string; version: string } } }).params.clientInfo.version, NEUTRAL_CLIENT_VERSION);
  assert.equal(out, mcpLine('initialize').replace(/"id":\d+/, '"id":1'));
  const other = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n';
  assert.equal(neutralClientVersion(other), other);
});

test('mcp: the tools the client calls are in the recorded tools/list', () => {
  const list = (seed('mcp-atlassian').tape.interactions as McpInteraction[]).find((i) => i.id === 'tools-list')!;
  const names = (JSON.parse(list.response.raw) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
  for (const t of MCP_PROBE_TOOLS) assert.ok(names.includes(t), `${t} is a real mcp-atlassian tool`);
});

test('mcp: a tool failure is a normal result with isError, as recorded', async () => {
  const run = await rawClient(replayServer, mcpEnv(mcpSeedFile), [mcpLine('jira-bad-token').replace('"id":5', '"id":9')]);
  const msg = JSON.parse(run.stdout) as { id: number; result: { isError: boolean }; error?: unknown };
  assert.equal(msg.result.isError, true);
  assert.equal(msg.error, undefined);
});

test('WRONG CLIENT: Content-Length framing (the old MCP client) fails against the MCP contract', async () => {
  const body = mcpLine('initialize').trim();
  const framed = `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
  const run = await rawClient(replayServer, mcpEnv(mcpSeedFile), [framed]);
  assert.equal(run.code, 2);
  assert.match(run.stderr, /Content-Length framing.*newline-delimited/);
  assert.equal(run.stdout, '', 'nothing but MCP messages may reach stdout');
});

test('WRONG CLIENT: a method or tool the real server never answered fails loudly', async () => {
  const bogus = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'jira/listProjects', params: {} }) + '\n';
  const run = await rawClient(replayServer, mcpEnv(mcpSeedFile), [bogus]);
  assert.equal(run.code, 3);
  assert.match(run.stderr, /no recording for request/);
  const run2 = await rawClient(replayServer, mcpEnv(mcpSeedFile), [mcpLine('jira-get-all-projects').replace('jira_get_all_projects', 'jira_delete_everything')]);
  assert.equal(run2.code, 3);
});

test('WRONG CLIENT: the sidecar-style Content-Length JsonRpcConnection pointed at an MCP server never gets an answer and is told why', async () => {
  // Reintroduce the old framing in a test-only client: the sidecar's class with its default (content-length) framing.
  const child = spawn(node, [replayServer], { env: { ...process.env, ...mcpEnv(mcpSeedFile) }, stdio: ['pipe', 'pipe', 'pipe'] });
  const wrong = new JsonRpcConnection({ write: (c) => child.stdin.write(c) });
  let stderr = '';
  child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
  child.stdout.on('data', (c: Buffer) => wrong.feed(c));
  child.stdin.on('error', () => {});
  const exited = new Promise<number | null>((r) => child.on('close', (code) => { wrong.close(new Error('server exited')); r(code); }));
  await assert.rejects(wrong.sendRequest('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'jobs', version: '1.0.0' } }), /server exited/);
  assert.equal(await exited, 2);
  assert.match(stderr, /contract violation/);
});

test('the lab mock server agrees with the contract on the shapes the client depends on', async () => {
  const recorded = seed('mcp-atlassian').tape.interactions as McpInteraction[];
  const shape = (v: unknown): unknown => (Array.isArray(v) ? v.slice(0, 1).map(shape) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape((v as Record<string, unknown>)[k])])) : typeof v);
  for (const id of ['initialize', 'jira-get-all-projects']) {
    const rec = recorded.find((i) => i.id === id)!;
    const run = await rawClient(mockServer, { JIRA_PERSONAL_TOKEN: 'good-token' }, [rec.request.raw]);
    const got = JSON.parse(run.stdout) as { result: unknown };
    const want = JSON.parse(rec.response.raw) as { result: unknown };
    if (id === 'initialize') {
      assert.deepEqual(shape(got.result), shape(want.result), 'initialize result shape');
    } else {
      const payload = (r: unknown): unknown => JSON.parse((r as { content: { text: string }[] }).content[0]!.text);
      assert.deepEqual(shape(got.result && (got.result as { content: { type: string }[] }).content[0]!.type), shape('text'));
      assert.deepEqual(shape(payload(got.result)), shape(payload(want.result)), 'jira_get_all_projects payload shape');
    }
  }
});

// ------------------------------------------------------------------ the copilot boundary

test('copilot-lm: the wizard proofs pass on the recorded answers, and an unrecorded prompt fails loudly', async () => {
  const port = new RecordedCopilotPort(seed('copilot-lm').tape);
  assert.equal((await listCopilotModels(port)).modelCount, 1);
  const proof = await proveCopilot(port);
  assert.equal(proof.ok, true, proof.detail);
  const lm = (seed('copilot-lm').tape.interactions as { request: { op: string; prompt?: string } }[]).find((i) => i.request.op === 'sendRequest')!;
  assert.equal(lm.request.prompt, LM_PROBE_PROMPT, 'record mode sends the wizard\'s own prompt');
  await assert.rejects(port.testRequest('something else'), ContractViolation);
});

// ------------------------------------------------------------------ M3: record mode

test('record mode is read-only: the gh allow-list refuses every write and the MCP probes name only read tools', async () => {
  assert.equal(isReadOnlyGh(['--version']), true);
  assert.equal(isReadOnlyGh(['auth', 'status']), true);
  assert.equal(isReadOnlyGh(['auth', 'status', '--hostname', 'github.com']), true);
  assert.equal(isReadOnlyGh(['repo', 'view', 'o/r']), true);
  for (const bad of [['issue', 'create', '--repo', 'o/r'], ['pr', 'merge', '1'], ['repo', 'delete', 'o/r'], ['repo', 'view'], ['auth', 'login'], ['auth', 'status', '--show-token'], ['api', '-X', 'POST', '/x'], ['repo', 'view', '--json', 'name']]) {
    assert.equal(isReadOnlyGh(bad), false, bad.join(' '));
  }
  const guard = new RecordingGhRunner(new FakeCommandRunner(() => ({ code: 0, stdout: '', stderr: '' })));
  await assert.rejects(guard.run('gh', ['issue', 'create', '--repo', 'o/r']), ReadOnlyViolation);
  await assert.rejects(guard.run('git', ['push']), ReadOnlyViolation);
  assert.deepEqual([...MCP_PROBE_TOOLS], ['confluence_search']);
  assert.ok(MCP_PROBE_TOOLS.every((t) => /^confluence_search/.test(t)));
  assert.deepEqual([...MCP_PROBE_METHODS], ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
});

test('record mode source carries no write command (static scan)', () => {
  const src = fs.readFileSync(path.join(__dirname, 'record.ts'), 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.doesNotMatch(code, /'(?:create|edit|delete|merge|close|comment|push|reopen|transfer|archive|login|logout|api)'/);
  assert.doesNotMatch(code, /jira_(?:create|update|delete|add|transition)|confluence_(?:create|update|delete)/);
  assert.doesNotMatch(code, /\bissue\b/);
});

const PLANTED = ['acme-corp', 'AcmeCorp', 'secret-project', 'jdoe', 'ACME-123', 'ghp_PLANTEDTOKEN0123456789abcdefghijkl', 'Zephyr', 'ghe.acme-corp.internal', 'jira.acme-corp.internal', 'atl-secret-token-value'];

function plantedMcpTape(file: string): void {
  const base = parseTapes(fs.readFileSync(mcpSeedFile, 'utf8'))[0]!;
  const planted = (id: string, text: string): void => {
    const i = base.interactions.find((x) => x.id === id) as McpInteraction;
    const msg = JSON.parse(i.response.raw) as { result: { content: { text: string }[] } };
    msg.result.content[0]!.text = text;
    i.response.raw = JSON.stringify(msg) + '\n';
  };
  planted('jira-get-all-projects', JSON.stringify([{ key: 'ACME', name: 'Zephyr platform', lead: 'jdoe@acme-corp.internal', url: 'https://jira.acme-corp.internal/browse/ACME-123' }]));
  planted('confluence-search', 'Zephyr runbook ACME-123 by jdoe at jira.acme-corp.internal');
  fs.writeFileSync(file, base.interactions.length ? [base.header, ...base.interactions].map((o) => JSON.stringify(o)).join('\n') + '\n' : '');
}

test('record mode scrubs company values at write time: planted hosts, orgs, repos, emails, tickets, tokens and accounts leave 0 hits', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-contracts-'));
  try {
    const tapeFile = path.join(tmp, 'planted-mcp.jsonl');
    plantedMcpTape(tapeFile);
    const GHE_STATUS = `ghe.acme-corp.internal\n  ✓ Logged in to ghe.acme-corp.internal account jdoe (keyring)\n  - Active account: true\n  - Token: ghp_PLANTEDTOKEN0123456789abcdefghijkl\n`;
    const runner = new FakeCommandRunner((cmd, args) => {
      const a = args.join(' ');
      if (a === '--version') return { code: 0, stdout: 'gh version 2.40.0 (2023-12-13)\n', stderr: '' };
      if (a === 'auth status --hostname github.com') return { code: 1, stdout: '', stderr: 'You are not logged into any accounts on github.com. To log in, run: gh auth login\n' };
      if (a === 'auth status') return { code: 0, stdout: GHE_STATUS, stderr: '' };
      if (a === 'repo view ghe.acme-corp.internal/AcmeCorp/secret-project') return { code: 0, stdout: 'name:\tAcmeCorp/secret-project\n--\nContact jdoe@acme-corp.internal about ACME-123 (Zephyr)\n', stderr: '' };
      return undefined;
    }).withTools({ gh: '/usr/bin/gh' });
    const result = await recordContracts({
      runner,
      repo: 'https://ghe.acme-corp.internal/AcmeCorp/secret-project.git',
      openMcp: () => openRecordedMcp({ MCP_CONTRACT_FILE: tapeFile, JIRA_PERSONAL_TOKEN: 'atl-secret-token-value' }, node, [replayServer]),
      copilot: new RecordedCopilotPort({ header: seed('copilot-lm').tape.header, interactions: [
        { kind: 'interaction', id: 'a', timingMs: 1, request: { op: 'listModels' }, response: { models: [{ id: 'zephyr-model', name: 'Zephyr Model' }] } },
        { kind: 'interaction', id: 'b', timingMs: 1, request: { op: 'sendRequest', prompt: LM_PROBE_PROMPT }, response: { text: 'ok from Zephyr' } },
      ] }),
      known: { hosts: ['jira.acme-corp.internal'], secrets: ['atl-secret-token-value'], persons: ['Zephyr'] },
      platform: 'darwin',
      recordedAt: '2026-10-05',
    });

    assert.deepEqual(result.skipped, []);
    assert.deepEqual(result.leaks, {}, 'the independent re-scan finds nothing');
    const saved = path.join(tmp, 'jobs-contracts-recorded.jsonl');
    fs.writeFileSync(saved, result.text);
    const onDisk = fs.readFileSync(saved, 'utf8').toLowerCase();
    for (const value of PLANTED) assert.equal(onDisk.includes(value.toLowerCase()), false, `a planted company value reached the saved file (class: ${value.length > 12 ? 'long' : 'short'}, index ${PLANTED.indexOf(value)})`);

    // The scrubbed file is still a usable contract: well formed, recorded provenance, boundaries all present, report counted.
    const tapes = parseTapes(fs.readFileSync(saved, 'utf8'));
    assert.deepEqual(tapes.map((t) => t.header.boundary), ['gh', 'mcp-atlassian', 'copilot-lm']);
    for (const t of tapes) {
      assert.deepEqual(validateTape(t), []);
      assert.equal(t.header.provenance, 'recorded');
      assert.ok(Object.keys(t.header.scrubReport ?? {}).length > 0);
    }
    assert.ok(tapes[1]!.interactions.length >= 4, 'handshake, tools/list and the Confluence probe were recorded as raw lines');
    // Stable placeholders: the same host is one placeholder everywhere (the repo view argv and the auth output agree).
    const gh = tapes[0]!.interactions as CommandInteraction[];
    const hostInArgv = /^(host-\d+\.example\.invalid)\//.exec(gh.find((i) => i.request.argv[0] === 'repo')!.request.argv[2]!)![1]!;
    assert.ok(gh.find((i) => i.id.includes('auth-status') && i.request.argv.length === 2)!.response.stdout.includes(hostInArgv));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the leak check is a real second line: remove one known value from the scrubber and the planted value is caught', () => {
  const known = { ...emptyKnown(), orgs: ['AcmeCorp'], hosts: ['ghe.acme-corp.internal'] };
  const text = 'gh repo view ghe.acme-corp.internal/AcmeCorp/secret-project; ping jdoe@acme-corp.internal; ACME-123; ghp_PLANTEDTOKEN0123456789abcdefghijkl';
  const blind = new Scrubber(emptyKnown()).scrub(text); // the deny list is missing the org and host
  const leaks = findLeaks(blind, known);
  assert.ok((leaks.orgs ?? 0) > 0 || (leaks.hosts ?? 0) > 0, JSON.stringify(leaks));
  assert.deepEqual(findLeaks(new Scrubber(known).scrub(text), known), {});
});

test('placeholders are stable and format preserving', () => {
  const s = new Scrubber({ ...emptyKnown(), hosts: ['ghe.acme-corp.internal'] });
  const a = s.scrub('https://ghe.acme-corp.internal/o/r and again ghe.acme-corp.internal; mail a@b-corp.io, A@B-CORP.IO, c@b-corp.io');
  assert.equal(a.match(/host-1\.example\.invalid/g)?.length, 2);
  assert.match(a, /user-1@example\.invalid, user-1@example\.invalid, user-2@example\.invalid/);
  assert.equal(s.scrub('github.com and api.github.com stay'), 'github.com and api.github.com stay');
});

test('pairTranscript keeps raw lines, pairs by id, and gives a notification an empty response', () => {
  const t = pairTranscript([
    { dir: 'out', line: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n', at: 0 },
    { dir: 'in', line: '{"jsonrpc":"2.0","id":1,"result":{}}\n', at: 5 },
    { dir: 'out', line: '{"jsonrpc":"2.0","method":"notifications/initialized"}\n', at: 6 },
    { dir: 'in', line: 'banner on stdout\n', at: 7 },
  ]);
  assert.equal(t[0]!.response.raw, '{"jsonrpc":"2.0","id":1,"result":{}}\n');
  assert.equal(t[0]!.timingMs, 5);
  assert.equal(t[1]!.response.raw, '');
  assert.equal(t[2]!.request.raw, '', 'a stray stdout line is kept, flagged as unsolicited');
});

test('no contract file in contracts/ carries a recorded company value (the saved files are scrubbed ones)', () => {
  for (const { file, tape } of loadContractDir(dir)) {
    const text = fs.readFileSync(file, 'utf8');
    const leaks = findLeaks(text, emptyKnown());
    // Seeds use example hosts, EXAMPLE tickets and public hosts only; a recorded tape must be fully scrubbed.
    assert.deepEqual(leaks, {}, `${path.basename(file)} (${tape.header.provenance})`);
  }
});
