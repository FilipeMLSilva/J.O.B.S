// Which J.O.B.S bundle is loaded (path, build time, live or shipped), and which tools or commands a live source adds that
// the installed manifest does not contribute (those need the VSIX rebuilt).

import './testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildLine, describeBuild, driftMessage, manifestDrift, tooltipWithBuild } from './loadedBuild.js';

const SHIPPED = { bundlePath: 'C:\\Users\\example-user\\.vscode\\extensions\\filipemlsilva.jobs-2.4.3\\dist\\jobs.js', extensionPath: 'C:\\Users\\example-user\\.vscode\\extensions\\filipemlsilva.jobs-2.4.3', mtimeMs: Date.parse('2026-11-19T10:15:00Z'), version: '2.4.3' };
const LIVE = { bundlePath: 'C:\\Users\\example-user\\.copilot\\jobs\\source\\extension\\dist\\jobs.js', extensionPath: 'C:\\Users\\example-user\\.vscode\\extensions\\filipemlsilva.jobs-2.4.3', mtimeMs: Date.parse('2026-11-19T11:00:00Z'), version: '2.4.3' };

test('11c: a bundle inside the installed extension is shipped; one elsewhere is live', { timeout: 10_000 }, () => {
  assert.equal(describeBuild(SHIPPED).kind, 'shipped');
  assert.equal(describeBuild(LIVE).kind, 'live');
  assert.equal(describeBuild({ ...SHIPPED, bundlePath: SHIPPED.bundlePath.toUpperCase() }).kind, 'shipped', 'drive and case do not make a shipped bundle look live on Windows');
});

test('11c: the line says the kind, the path and the build time', { timeout: 10_000 }, () => {
  const line = buildLine(describeBuild(LIVE));
  assert.match(line, /live/i);
  assert.ok(line.includes(LIVE.bundlePath));
  assert.match(line, /2026-11-19 11:00/);
  assert.match(buildLine(describeBuild(SHIPPED)), /shipped/i);
});

const manifest = (tools: string[], commands: string[]) => ({ contributes: { languageModelTools: tools.map((name) => ({ name })), commands: commands.map((command) => ({ command })) } });

test('17.8: the tools and commands the source contributes that the installed manifest does not', { timeout: 10_000 }, () => {
  const d = manifestDrift(manifest(['a', 'b'], ['c1']), manifest(['a', 'b', 'new_tool'], ['c1', 'c2']));
  assert.deepEqual(d, { tools: ['new_tool'], commands: ['c2'] });
  assert.deepEqual(manifestDrift(manifest(['a'], ['c1']), manifest(['a'], ['c1'])), { tools: [], commands: [] });
  assert.deepEqual(manifestDrift(manifest(['a', 'gone'], []), manifest(['a'], [])), { tools: [], commands: [] }, 'only what the source ADDS needs a rebuild');
});

test('17.8: the message names them and says the VSIX must be rebuilt; no drift, no message', { timeout: 10_000 }, () => {
  assert.equal(driftMessage({ tools: [], commands: [] }), undefined);
  const m = driftMessage({ tools: ['jobs_x'], commands: ['jobs.y'] })!;
  assert.match(m, /jobs_x/);
  assert.match(m, /jobs\.y/);
  assert.match(m, /rebuild the VSIX/i);
});

test('F2b 11c: the budget tooltip carries the loaded build line, after the budget detail', { timeout: 10_000 }, () => {
  const b = describeBuild({ bundlePath: '/ext/dist/jobs.js', extensionPath: '/ext', mtimeMs: Date.parse('2026-11-20T08:00:00Z'), version: '2.4.3' });
  assert.equal(tooltipWithBuild(['Requests 3', 'Credits 1.2'], b), `Requests 3\nCredits 1.2\n\n${buildLine(b)}`);
  assert.equal(tooltipWithBuild(['Requests 3'], undefined), 'Requests 3');
});
