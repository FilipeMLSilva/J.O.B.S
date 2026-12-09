//

import '../testEnv.js'; // J19: no tracker token from the shell
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { EMPTY_OUTPUT_ATTEMPTS, retryEmptyOutput } from '../modelProvider.js';
import { TRACKER_TOKEN_VARS, clearTrackerEnv } from '../testEnv.js';
import { REQUIRED_TOOLS, countAtlassianTools, explainProofError, missingToolsMessage } from './atlassianStep.js';
import { provePromptShape } from './copilotStep.js';
import { DEFAULT_MCP_TIMEOUTS, atlassianOptionsFrom, initializeTimeoutMessage } from './mcpStages.js';
import { FakeCopilotPort, FakeMcpConnection, FakeProbePromptPort, mcpToolResponder } from './fakePorts.js';

const jobsRoot = path.resolve(__dirname, '..', '..', '..');
// ---- J13: empty output ----------------------------------------------------------------------------------------

test('J13: the language-model path asks again after a blank stream, at most 3 attempts, and never retries an error', async () => {
  assert.equal(EMPTY_OUTPUT_ATTEMPTS, 3);
  let n = 0;
  assert.equal(await retryEmptyOutput(async () => (++n < 3 ? '   ' : 'answer'), 'the Copilot chat model'), 'answer');
  assert.equal(n, 3);

  n = 0;
  await assert.rejects(retryEmptyOutput(async () => (++n, ''), 'the Copilot chat model'), /the Copilot chat model returned no assistant output in 3 attempts/);
  assert.equal(n, 3, 'no fourth call');

  n = 0;
  await assert.rejects(
    retryEmptyOutput(async () => {
      ++n;
      throw new Error('quota exceeded');
    }, 'the Copilot chat model'),
    /quota exceeded/,
  );
  assert.equal(n, 1, 'an error is a real failure, not an empty answer');
});

// ---- J14: no extraction or repair from nothing ----------------------------------------------------------------

test('J14: a blank or whitespace probe reply fails at once ("empty reply") with exactly one model request and no extraction', async () => {
  for (const reply of ['', '   ', '\n\t\n']) {
    const port = new FakeCopilotPort(undefined, { text: reply, latencyMs: 5 });
    const proof = await provePromptShape(port, new FakeProbePromptPort());
    assert.equal(proof.ok, false);
    assert.match(proof.detail, /empty reply/);
    assert.equal(port.calls, 1, 'nothing re-asks the model to extract or repair');
  }
});

/** Every non-test call of a model client in the Rust crates: one per place, and none that re-asks. A new one must be
 * added here on purpose, with the J14 rule in mind: an empty or marker answer fails at once, and a malformed one is
 * reported, never re-fed to the model (the error text becomes the model's input and it invents the content). */
const MODEL_CALL_SITES: Record<string, number> = {
  'jobs-core/src/devagent_rpc.rs': 2, // developer agent: parse_answer fails on "not a JSON object"; no retry. Checker (devagent/validate): parse_verdicts fails the same way and reports "unreadable"; no retry
  'jobs-core/src/research_rpc.rs': 1, // docs generate: parse_response needs both sections or reports "unreadable"
  'jobs-core/src/review_rpc.rs': 1, // review draft: parse_response needs a JSON object or reports "unreadable"
  'jobs-core/src/models_rpc.rs': 1, // the role models' one ask (summaries, the addressed pre-screen): asked once, a bad answer falls back to the deterministic path, never re-asked
  'jobs-core/src/viewers_rpc.rs': 1, // the viewers' one ask (re-check, ticket match, ticket draft): asked once, a bad answer is reported, never re-asked
  'jobs-pipeline/src/dev/refine.rs': 1, // refine: an empty or failed answer degrades to the ticket's own text
  'jobs-pipeline/src/po/create.rs': 1, // story draft: no JSON object falls back to the person's own idea text
  'jobs-pipeline/src/po/propose.rs': 1, // edge cases: malformed JSON is rejected with its reason
  // decorators that pass the same call through (budget, context cap, trace recorder)
  'jobs-core/src/research_frame.rs': 2, // Stage R: puts the research text in front of the prompt; one pass-through call per branch (with or without research), no retry
  'jobs-audit/src/budget.rs': 1,
  'jobs-context/src/cap.rs': 1,
  'jobs-trace/src/record.rs': 1,
};

function rustFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'target' || name === 'node_modules' || name === 'tests') continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) rustFiles(full, out);
    else if (name.endsWith('.rs')) out.push(full);
  }
  return out;
}

test('J14: the model is called from the pinned places only, once each, so no path can re-ask it to repair or extract', () => {
  const found: Record<string, number> = {};
  for (const crate of readdirSync(jobsRoot).filter((n) => n.startsWith('jobs-'))) {
    const src = path.join(jobsRoot, crate, 'src');
    try {
      if (!statSync(src).isDirectory()) continue;
    } catch {
      continue;
    }
    for (const file of rustFiles(src)) {
      const text = readFileSync(file, 'utf8');
      const code = text.split(/#\[cfg\(test\)\]/)[0] ?? text;
      const n = (code.match(/\.complete\(/g) ?? []).length;
      if (n > 0) found[path.relative(jobsRoot, file).replace(/\\/g, '/')] = n;
    }
  }
  assert.deepEqual(found, MODEL_CALL_SITES);
  // The extension has exactly two places that talk to a model for the sidecar and the CLI has one (both retry only blanks).
  for (const [file, re] of [
    ['extension/src/models/routing.ts', /retryEmptyOutput/],
    ['headless/src/transport.ts', /retryEmptyOutput/],
  ] as const) assert.match(readFileSync(path.join(jobsRoot, file), 'utf8'), re, file);
});

// ---- J17: the probe requires the tool the work needs ----------------------------------------------------------

test('J17 (2.4.3: the wizard no longer uses the connector; the library keeps its rule): the tool list is judged on Confluence tools only', async () => {
  assert.deepEqual(Object.keys(REQUIRED_TOOLS), ['Confluence']);
  const none = await countAtlassianTools(new FakeMcpConnection(mcpToolResponder({ 'tools/list': () => ({ tools: [] }) })));
  assert.deepEqual(none, { confluence: 0, confluenceReady: false });
});

test('J17: Confluence counts as connected only if confluence_get_page or confluence_search is listed', async () => {
  assert.deepEqual([...REQUIRED_TOOLS.Confluence], ['confluence_get_page', 'confluence_search']);
  const other = await countAtlassianTools(new FakeMcpConnection(mcpToolResponder({ 'tools/list': () => ({ tools: [{ name: 'jira_get_issue' }, { name: 'confluence_get_space' }] }) })));
  assert.equal(other?.confluenceReady, false);
  for (const tool of ['confluence_get_page', 'confluence_search']) {
    const ok = await countAtlassianTools(new FakeMcpConnection(mcpToolResponder({ 'tools/list': () => ({ tools: [{ name: 'jira_get_issue' }, { name: tool }] }) })));
    assert.equal(ok?.confluenceReady, true, tool);
  }
  assert.match(missingToolsMessage('Confluence', 'win32'), /confluence_get_page or confluence_search/);
});

// ---- J18: one initialize-timeout source, a named-timeout message ----------------------------------------------

test('J18: the initialize limit is one value (mcpStages), pinned above the 13 s a cold start takes, and the package default agrees', () => {
  assert.ok(DEFAULT_MCP_TIMEOUTS.initializeMs > 13_000, `initializeMs ${DEFAULT_MCP_TIMEOUTS.initializeMs} must exceed the measured 13 s cold start`);
  assert.ok(DEFAULT_MCP_TIMEOUTS.downloadMs > 13_000);
  const pkg = JSON.parse(readFileSync(path.join(jobsRoot, 'extension', 'package.json'), 'utf8')) as { contributes: { configuration: { properties: Record<string, { default: number; minimum?: number }> } } };
  const props = pkg.contributes.configuration.properties;
  assert.equal((props['jobs.atlassian.initializeTimeoutSeconds']?.default ?? 0) * 1000, DEFAULT_MCP_TIMEOUTS.initializeMs, 'package.json default is the same number');
  assert.equal((props['jobs.atlassian.downloadTimeoutSeconds']?.default ?? 0) * 1000, DEFAULT_MCP_TIMEOUTS.downloadMs);
  assert.equal(atlassianOptionsFrom(() => undefined).timeouts.initializeMs, DEFAULT_MCP_TIMEOUTS.initializeMs, 'an unset setting is the shared default');
  // No other file in the wizard or the live path invents its own initialize limit.
  for (const dir of ['wizard', 'live', 'contracts', 'inbox', 'po', 'standup']) {
    for (const f of readdirSync(path.join(jobsRoot, 'extension', 'src', dir)).filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts') && n !== 'mcpStages.ts')) {
      const code = readFileSync(path.join(jobsRoot, 'extension', 'src', dir, f), 'utf8');
      assert.ok(!/initializeMs\s*[:=]\s*\d/.test(code), `${dir}/${f} declares its own initialize limit`);
    }
  }
});

test('J18: a timeout names its value and its setting, says retry, and is never presented as a credentials failure', async () => {
  const message = initializeTimeoutMessage(10_000, '');
  assert.match(message, /within 10 s/);
  assert.match(message, /jobs\.atlassian\.initializeTimeoutSeconds = 10 s/);
  assert.match(message, /try again/);
  assert.match(message, /not a problem with your token or address/);
  // The proof step keeps the message whole instead of re-labelling it "refused the token" or "could not be reached".
  assert.equal(explainProofError('Jira', message), message);
  assert.doesNotMatch(explainProofError('Jira', message), /refused the token|could not be reached/);
});

// ---- J19: tests do not depend on the shell's tracker tokens ---------------------------------------------------

test('J19: clearTrackerEnv removes JIRA_PERSONAL_TOKEN, CONFLUENCE_PERSONAL_TOKEN and every JOBS_*TOKEN variable', () => {
  const env: NodeJS.ProcessEnv = { JIRA_PERSONAL_TOKEN: 'a', CONFLUENCE_PERSONAL_TOKEN: 'b', JOBS_ATLASSIAN_TOKEN: 'c', JOBS_CONFLUENCE_TOKEN: 'd', JOBS_SOMETHING_TOKEN: 'e', PATH: '/bin', JOBS_BUDGET_MAXMODELREQUESTSPERRUN: '5' };
  const removed = clearTrackerEnv(env);
  assert.deepEqual(env, { PATH: '/bin', JOBS_BUDGET_MAXMODELREQUESTSPERRUN: '5' });
  assert.equal(removed.length, 5);
  // And importing the module already did it to this very process.
  for (const name of TRACKER_TOKEN_VARS) assert.equal(process.env[name], undefined, name);
});

test('J19: every test that launches a connector, builds a headless config or names a tracker token imports testEnv', () => {
  const offenders: string[] = [];
  const scan = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules') continue;
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) scan(full);
      else if (name.endsWith('.test.ts')) {
        const text = readFileSync(full, 'utf8');
        const sensitive = /JIRA_PERSONAL_TOKEN|CONFLUENCE_PERSONAL_TOKEN|JOBS_ATLASSIAN_TOKEN|JOBS_CONFLUENCE_TOKEN|NodeMcpLauncher|HeadlessHost\.start|loadConfig\(/.test(text);
        if (sensitive && !/import '[./]*(extension\/src\/)?testEnv\.js'/.test(text) && !/from '[./]*(extension\/src\/)?testEnv\.js'/.test(text)) offenders.push(path.relative(jobsRoot, full));
      }
    }
  };
  scan(path.join(jobsRoot, 'extension', 'src'));
  scan(path.join(jobsRoot, 'headless', 'src'));
  assert.deepEqual(offenders, []);
});
