// The Mechanism view: exposed (from the exposed files) versus built-in (read-only), with the
// edited/default/fell-back markers, models, repos and code destinations. The rules the whole
// UI follows (no borders, colour only for state, no remote loads) are also checked on every
// harness page in ui/harness.test.ts; the two Mechanism pages are in that set.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HARNESS_UI, harnessPage, harnessViews } from '../ui/harness.js';
import { CANARY_VIEW_ID, findBrowser, measurePipeline } from '../ui/measure.js';
import { BUILT_IN_MECHANISM, EXPOSED_MECHANISM } from './fixtures.js';
import { tunableDef } from '../resilience/tunables.js';
import { buildMechanismHtml } from './html.js';
import { deriveMechanismView } from './model.js';
import { deriveApprovalRows } from './approvals.js';
import { MECHANISM_GROUPS } from './html.js';
import { buildDefs, mechanismAdvancedDefs, MECHANISM_ADVANCED_KEYS, type SettingState, type SettingsStore } from '../wizard/settingsModel.js';
import { mechanismHarness } from '../ui/harness.js';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createQueue, OwnWrites, recordingStore, OWN_WRITE_GRACE_MS } from './writeQueue.js';
import { join } from 'node:path';
import { assertWired } from '../testWired.js';

const exposed = buildMechanismHtml(deriveMechanismView(EXPOSED_MECHANISM), HARNESS_UI);
const builtIn = buildMechanismHtml(deriveMechanismView(BUILT_IN_MECHANISM), HARNESS_UI);

function stage(html: string, role: string): string {
  const m = new RegExp(`<div class="stage" data-role="${role}"[^>]*>.*?</div>(?=<div class="stage"|</div></section>)`, 's').exec(html);
  assert.ok(m, `stage for ${role}`);
  return m[0];
}

test('exposed: the pipeline stages per mode are listed, each role with its prompt file, model and state', () => {
  for (const mode of ['dev', 'po', 'other']) assert.ok(exposed.includes(`data-mode="${mode}"`), mode);
  for (const label of ['Research', 'Planning', 'Development', 'Validation', 'Refine the ticket', 'Check the story', 'Create a story', 'Generate docs']) {
    assert.ok(exposed.includes(label), label);
  }
  const refine = stage(exposed, 'dev-refine');
  assert.match(refine, /prompts\/dev-refine\.prompt\.md/);
  assert.match(refine, /claude-sonnet/, 'models.json pin shown');
  assert.match(refine, /data-state="edited"/);
  assert.match(refine, /class="pill t-working">edited</);
  const plain = stage(exposed, 'review-draft');
  assert.match(plain, /your pick/, 'user pick by default');
  assert.match(plain, /data-state="default"/);
  assert.match(plain, /class="pill">default</);
  assert.ok(exposed.includes('no model call'), 'stages without a model say so');
});

test('The Dev mode lists exactly the milestones (2.4.3: ten, with Self-Review), in order, ahead of the viewer rows; each names its tunables and settings that exist', () => {
  const dev = BUILT_IN_MECHANISM.modes.find((m) => m.id === 'dev')!;
  const ids = dev.stages.map((s) => s.id);
  // Nine (the Validation question ends Checks)
  assert.deepEqual(ids.slice(0, 9), ['research', 'planning', 'development', 'tests', 'self-review', 'checks', 'docs', 'commit-push', 'pr']);
  assert.deepEqual(dev.stages.slice(0, 9).map((s) => s.label), ['Research', 'Planning', 'Development', 'Tests', 'Self-Review', 'Checks', 'Documentation', 'Commit & Push', 'PR']);
  assert.match(dev.stages.find((s) => s.id === 'checks')!.note, /Validation folded in/);
  for (const label of ['Research', 'Planning', 'Commit & Push']) assert.ok(exposed.includes(label.replace('&', '&amp;')) && builtIn.includes(label.replace('&', '&amp;')), `${label} is drawn`);
  const st = dev.stages.find((s) => s.id === 'research')!;
  assert.equal(st.role, null);
  const keys = st.note.match(/(?:research|install)\.[A-Za-z.]+[A-Za-z]/g) ?? [];
  assert.ok(keys.length >= 7, `named tunables: ${keys.length}`);
  for (const k of keys) assert.ok(tunableDef(k), `${k} is a real tunable`);
  assert.match(st.note, /own git worktree/);
  assert.equal(dev.stages.find((x) => x.id === 'docs')!.role, null);
  assert.match(dev.stages.find((x) => x.id === 'docs')!.note, /docs\.maxFiles/);
  assert.ok(tunableDef('docs.maxFiles') && tunableDef('install.timeoutMs'));
  assert.ok(tunableDef('jobs.pipeline.cleanupWorktrees') === undefined, 'a VS Code setting is not a tunable');
  for (const [id, setting] of [['planning', 'jobs.autonomous.skip.planning'], ['checks', 'jobs.autonomous.skip.validation'], ['commit-push', 'jobs.autonomous.skip.commitPush'], ['pr', 'jobs.autonomous.skip.pr']] as const) {
    assert.ok(dev.stages.find((x) => x.id === id)!.note.includes(setting), `${id} names ${setting}`);
  }
  assert.match(dev.stages.find((x) => x.id === 'planning')!.note, /Opus/);
  assert.equal(dev.stages.find((x) => x.id === 'development')!.role, 'dev-agent');
});

test('exposed: a file that failed validation shows as fell back with its problem', () => {
  const chat = stage(exposed, 'chat-system');
  assert.match(chat, /data-state="fell-back"/);
  assert.match(chat, /class="pill t-degraded">fell back to built-in</);
  assert.match(chat, /required placeholder/);
  assert.match(exposed, /id="fellback"/);
  assert.match(exposed, /prompts\/chat-system\.prompt\.md/);
  assert.ok(!builtIn.includes('id="fellback"'));
});

test('exposed: repos -> profile -> model -> code destination, and agents with their edited state', () => {
  const repos = /<section class="section pg-sec" id="g-repos">.*?<\/section>/s.exec(exposed)![0];
  assert.match(repos, /acme\/api[\s\S]*repos\/acme__api\.md[\s\S]*your pick[\s\S]*coding agent/);
  assert.match(repos, /data-code="local"[\s\S]*acme\/web[\s\S]*repos\/acme__web\.md[\s\S]*gpt-x[\s\S]*local developer agent \(E2\)/);
  assert.match(repos, /no profile/);
  assert.match(repos, /Default repo: <span class="mono">acme\/api/);
  const agents = /<section class="section pg-sec" id="g-agents">.*?<\/section>/s.exec(exposed)![0];
  assert.match(agents, /agents\/dev\.agent\.md<\/span><span class="pill t-working">edited/);
  assert.match(agents, /agents\/po\.agent\.md<\/span><span class="pill">default/);
});

test('exposed: the always-visible marker and the headline are there', () => {
  assert.match(exposed, /<span class="mech-marker" role="status">Exposed mechanism: test environment<\/span>/);
  assert.match(exposed, /Running from the exposed files/);
  assert.match(exposed, /3 edited files/);
  assert.match(exposed, /data-action="folder"/);
});

test('built-in (contained): the same layout, definitions read-only, no edited markers, no repos table', () => {
  assert.match(builtIn, /Contained version: built-in, read-only/);
  assert.ok(!builtIn.includes('Exposed mechanism: test environment'));
  for (const mode of ['dev', 'po', 'other']) assert.ok(builtIn.includes(`data-mode="${mode}"`), mode);
  assert.match(stage(builtIn, 'dev-refine'), /prompts\/dev-refine\.prompt\.md/);
  assert.match(stage(builtIn, 'dev-refine'), /data-state="built-in"/);
  assert.match(stage(builtIn, 'dev-refine'), /your pick/);
  assert.ok(!/t-working|t-degraded">/.test(builtIn.replace(/<style>[\s\S]*?<\/style>/g, '')), 'no state colour on a built-in page');
  assert.ok(!builtIn.includes('data-action="folder"'), 'nothing to edit from here');
  assert.ok(!builtIn.includes('class="repo"'));
  assert.match(builtIn, /jobs\.routing\.repos setting/);
  // Same stage list in both modes.
  const labels = (h: string) => [...h.matchAll(/<span class="lbl">([^<]*)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(labels(builtIn), labels(exposed));
});

test('the Mechanism pages are in the UI harness, in both themes, and use no hex colours of their own', () => {
  const ids = harnessViews().map((v) => v.id);
  assert.ok(ids.includes('mechanism-exposed') && ids.includes('mechanism-built-in'));
  for (const id of ['mechanism-exposed', 'mechanism-built-in']) {
    const view = harnessViews().find((v) => v.id === id)!;
    for (const theme of ['dark', 'light'] as const) assert.ok(harnessPage(view, theme).includes(`vscode-${theme}`));
    const own = view.html.match(/<style>[\s\S]*?<\/style>/g)![1]!;
    assert.deepEqual(own.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [], [], `${id}: colour literals in the view's own styles`);
  }
});

// F1: every row shares one set of fixed column tracks, so the prompt and model cells start at the
// same x on every row, including EDITED and FELL BACK rows. Measured in the headless browser.
test('every stage row starts its prompt cell and its model cell at the same x (measured in headless Chrome)', { skip: findBrowser() ? false : 'no local Chrome/Edge (set JOBS_BROWSER)' }, () => {
  const views = harnessViews().filter((v) => v.id.startsWith('mechanism'));
  const results = measurePipeline(views, [1000, 760]).filter((r) => r.id !== CANARY_VIEW_ID);
  assert.equal(results.length, views.length * 2 * 2);
  for (const r of results) {
    assert.ok(r.columns.file.length >= 6, `${r.id}: prompt cells measured (${r.columns.file.length})`);
    assert.equal(r.columns.file.length, r.columns.model.length);
    for (const col of ['file', 'model'] as const) {
      const xs = r.columns[col];
      assert.ok(Math.max(...xs) - Math.min(...xs) <= 0.5, `${r.id}: ${col} column x varies between rows: ${[...new Set(xs.map((x) => x.toFixed(1)))].join(', ')}`);
    }
  }
  // The exposed page really has edited and fell-back rows among the measured ones.
  assert.ok(exposed.includes('data-state="edited"') && exposed.includes('data-state="fell-back"'));
});

test('a locally rebuilt J.O.B.S is marked "locally built from edited source" with the patch hash, and only that one', () => {
  const local = buildMechanismHtml(deriveMechanismView(EXPOSED_MECHANISM, { patchSha256: '0123456789abcdef0123' }), HARNESS_UI);
  assert.match(local, /Exposed mechanism: test environment; locally built from edited source \(patch sha256 0123456789ab\)/);
  assert.match(local, /compiled code, so they hold only as far as your edit keeps them/);
  assert.match(local, /Reinstalling the shipped VSIX is the way back/);
  assert.ok(!exposed.includes('locally built'), 'the shipped build carries no such mark');
  assert.ok(!buildMechanismHtml(deriveMechanismView(BUILT_IN_MECHANISM, { patchSha256: 'ab' }), HARNESS_UI).includes('locally built'), 'not exposed: no mark');
});

test('Stage H1: every approval step shows asks, autonomous or guard-blocked, and merge is only on your click', () => {
  const asks = buildMechanismHtml(deriveMechanismView(EXPOSED_MECHANISM), HARNESS_UI);
  assert.match(asks, /data-approval="git-commit" data-mode="asks"/);
  assert.match(asks, /data-approval="push" data-mode="asks"/);
  assert.match(asks, /data-approval="guards" data-mode="guard-blocked"/);
  assert.match(asks, /data-approval="merge" data-mode="click-only"/);
  const auto = buildMechanismHtml(deriveMechanismView(EXPOSED_MECHANISM, undefined, { autonomous: true }), HARNESS_UI);
  assert.match(auto, /data-approval="git-commit" data-mode="autonomous"/);
  assert.match(auto, /data-approval="review-post" data-mode="autonomous"/);
  assert.match(auto, /data-approval="merge" data-mode="click-only"/);
  const allow = buildMechanismHtml(deriveMechanismView(EXPOSED_MECHANISM, undefined, { autonomous: false, allowPushAndPr: true }), HARNESS_UI);
  assert.match(allow, /data-approval="push" data-mode="auto-allowed"/);
  assert.match(allow, /data-approval="git-commit" data-mode="asks"/);
});

test('The approvals section follows the per-gate switches: each pipeline question is autonomous only when ITS switch is on', async () => {
  const { deriveApprovalRows } = await import('./approvals.js');
  const { NONE_SKIPPED } = await import('../autonomy/perGate.js');
  const rows = (skips: typeof NONE_SKIPPED) => Object.fromEntries(deriveApprovalRows({ autonomous: false, skips }).map((r) => [r.id, r.mode]));
  const onlyPlan = rows({ ...NONE_SKIPPED, planning: true });
  assert.equal(onlyPlan['plan-approve'], 'autonomous');
  for (const id of ['validate', 'docs-commit', 'git-commit', 'pr', 'jira-transition']) assert.equal(onlyPlan[id], 'asks', id);
  const five = rows({ ...NONE_SKIPPED, planning: true, validation: true, docs: true, commitPush: true, pr: true });
  assert.equal(five['validate'], 'autonomous', 'each pipeline question still follows its own switch');
  assert.equal(five['jira-transition'], 'asks', 'five of seven is not autonomous mode: the other actions still ask');
  const all = rows({ ...NONE_SKIPPED, planning: true, validation: true, docs: true, commitPush: true, pr: true, reviews: true, decisions: true, openOnClick: true });
  assert.equal(all['validate'], 'autonomous');
  assert.equal(all['jira-transition'], 'autonomous', 'the master meaning (all of them) covers the other actions');
  assert.equal(all['choose-repo'], 'asks', 'the repo choice is never autonomous');
  assert.equal(all['merge'], 'click-only');
});

test('With jobs.autonomous.skip.decisions the two choices show "the agent decides (asks when it cannot)"; without it the repository choice asks, whatever the five switches say', () => {
  const on = deriveApprovalRows({ autonomous: false, decisions: true });
  for (const id of ['choose-repo', 'start-with-ambiguities']) assert.equal(on.find((r) => r.id === id)!.modeLabel, 'the agent decides (asks when it cannot)', id);
  const allFive = deriveApprovalRows({ autonomous: true });
  assert.equal(allFive.find((r) => r.id === 'choose-repo')!.modeLabel, 'asks');
});

// M3a: the Dev-mode pipeline steps on the Mechanism screen are derived from devagent/pipeline/steps.ts.
test('Mechanism\'s Dev-mode step list equals the pipeline steps (ids, labels, order), for the built-in and the exposed data, and for what the engine sends', async () => {
  const { STEP_DEFS } = await import('../devagent/pipeline/steps.js');
  const labels = STEP_DEFS.map((d) => d.label);
  for (const data of [BUILT_IN_MECHANISM, EXPOSED_MECHANISM]) {
    const dev = deriveMechanismView(data).modes.find((m) => m.id === 'dev')!;
    assert.deepEqual(dev.stages.slice(0, labels.length).map((s) => s.label), labels);
    assert.ok(dev.stages.length > labels.length, 'the other Dev stages (refine, viewers, notifications) still follow');
  }
  // an engine that sends the steps in another order, with a stale label, or lacking one: the screen still follows the pipeline
  const sent = { ...BUILT_IN_MECHANISM, modes: BUILT_IN_MECHANISM.modes.map((m) => (m.id === 'dev' ? { ...m, stages: m.stages.filter((s) => s.id !== 'checks').reverse().map((s) => (s.id === 'pr' ? { ...s, label: 'Pull request' } : s)) } : m)) };
  const dev = deriveMechanismView(sent).modes.find((m) => m.id === 'dev')!;
  assert.deepEqual(dev.stages.slice(0, labels.length).map((s) => s.label), labels);
});

test('A step added to the pipeline (Review, between Checks and Documentation) shows on the Mechanism screen with no change in src/mechanism', async () => {
  const { STEP_DEFS } = await import('../devagent/pipeline/steps.js');
  const at = STEP_DEFS.findIndex((d) => d.id === 'docs');
  const added = { id: 'code-review' as never, label: 'Review' };
  (STEP_DEFS as { id: string; label: string }[]).splice(at, 0, added);
  try {
    const dev = deriveMechanismView(BUILT_IN_MECHANISM).modes.find((m) => m.id === 'dev')!;
    const labels = dev.stages.map((s) => s.label);
    assert.deepEqual(labels.slice(labels.indexOf('Checks'), labels.indexOf('Checks') + 3), ['Checks', 'Review', 'Documentation']);
    assert.match(dev.stages.find((s) => s.label === 'Review')!.note, /not been written yet/);
  } finally {
    (STEP_DEFS as { id: string; label: string }[]).splice(at, 1);
  }
  assert.ok(!deriveMechanismView(BUILT_IN_MECHANISM).modes.find((m) => m.id === 'dev')!.stages.some((s) => s.label === 'Review'), 'and it is gone again');
});

test('The Mechanism header says the exposed mechanism ONCE, in the marker line that also carries LIVE; no second chip by the title', () => {
  const live = buildMechanismHtml(deriveMechanismView({ ...EXPOSED_MECHANISM, live: true }), HARNESS_UI);
  const top = /<div class="top">.*?<\/div>/s.exec(live)![0];
  assert.equal((top.match(/Exposed mechanism:/g) ?? []).length, 1, 'the marker line');
  assert.match(top, /Exposed mechanism: [^<]*LIVE/);
  assert.equal((top.match(/class="mech-marker/g) ?? []).length, 1, 'one chip in the header, not a name chip beside the title');
  assert.equal((live.match(/Hardline Mechanism</g) ?? []).length, 0, 'the name chip is gone');
  const contained = buildMechanismHtml(deriveMechanismView(BUILT_IN_MECHANISM), HARNESS_UI);
  assert.equal((/<div class="top">.*?<\/div>/s.exec(contained)![0].match(/class="mech-marker/g) ?? []).length, 1);
});

// ---- the left index and the Advanced section ----------------------------------------------------------------------------------------------

const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
const allDefs = buildDefs(pkg.contributes.configuration);
const advancedPage = mechanismHarness(deriveMechanismView(EXPOSED_MECHANISM));

test('M3: the left index lists Dev mode, PO mode, Everywhere else, Agents, Repos, Approvals, Advanced, and every entry points at a section with that board id', () => {
  const nav = /<nav class="pg-panel pg-idx"[\s\S]*?<\/nav>/.exec(advancedPage)?.[0] ?? '';
  assert.deepEqual([...nav.matchAll(/data-go="(g-[a-z]+)"[^>]*>(?:<span class="pg-dot pg-tb"><\/span>)?<span>([^<]+)<\/span>/g)].map((m) => `${m[1]}:${m[2]}`), ['g-dev:Dev mode', 'g-po:PO mode', 'g-else:Everywhere else', 'g-agents:Agents', 'g-repos:Repos', 'g-approvals:Approvals', 'g-advanced:Advanced']);
  assert.deepEqual(MECHANISM_GROUPS.map((g) => g.title), ['Dev mode', 'PO mode', 'Everywhere else', 'Agents', 'Repos', 'Approvals', 'Advanced']);
  for (const id of ['g-dev', 'g-po', 'g-else', 'g-agents', 'g-repos', 'g-approvals', 'g-advanced']) assert.equal(advancedPage.split(`id="${id}"`).length - 1, 1, `${id} is one section`);
  assert.match(advancedPage, /<section class="section pg-sec" id="g-else" data-mode="other">/);
});

test('M3: Advanced is titled Advanced with the board blurb and holds the board keys in board order, the four role models before summaryMaxChars', () => {
  const section = /<section[^>]*id="g-advanced"[\s\S]*?<\/section>/.exec(advancedPage)?.[0] ?? '';
  assert.match(section, /<h2 class="pg-t">Advanced<\/h2>/);
  assert.match(section, /For tuning\. The defaults are right for almost everyone\./);
  assert.ok(!advancedPage.includes('Advanced / Expose'));
  const keys = [...section.matchAll(/<div class="(?:set|kset) setting[^"]*" data-key="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(keys.slice(0, MECHANISM_ADVANCED_KEYS.length), [...MECHANISM_ADVANCED_KEYS]);
  assert.deepEqual(keys, mechanismAdvancedDefs(allDefs).map((d) => d.key), 'then every other key, none dropped');
  assert.ok(keys.indexOf('jobs.models.plan') === keys.indexOf('jobs.models.summaryMaxChars') - 1);
  // the page without settings has no Advanced section, but still the index
  assert.ok(!exposed.includes('id="g-advanced"'));
});

test('M3: a row edit on the Advanced section is handled over the Mechanism defs (the screen group, never the raw one), and the panel wiring pins it', async () => {
  const { handleSettingsMessage } = await import('../wizard/settingsCore.js');
  const user = new Map<string, unknown>();
  const store: SettingsStore = {
    read: (key): SettingState => ({ value: user.has(key) ? user.get(key) : allDefs.find((d) => d.key === key)?.schema.default, userSet: user.has(key), overridden: false }),
    write: async (key, value) => void (value === undefined ? user.delete(key) : user.set(key, value)),
  };
  const defs = mechanismAdvancedDefs(allDefs);
  const a = await handleSettingsMessage(defs, store, { type: 'edit', op: 'set', key: 'jobs.models.summaryMaxChars', raw: '1500' });
  assert.ok(a?.type === 'row' && a.html.includes('value="1500"') && a.html.includes('Saved'));
  assert.equal(user.get('jobs.models.summaryMaxChars'), 1500);
  // a key of another screen is not an Advanced row: refused, nothing written
  assert.equal(await handleSettingsMessage(defs, store, { type: 'edit', op: 'set', key: 'jobs.prs.ignore', raw: 'x' }), undefined);
  assert.equal(user.has('jobs.prs.ignore'), false);
  const reset = await handleSettingsMessage(defs, store, { type: 'edit', op: 'reset', key: 'jobs.models.summaryMaxChars' });
  assert.ok(reset?.type === 'row' && !user.has('jobs.models.summaryMaxChars'));
  const src = readFileSync(join(__dirname, 'panel.ts'), 'utf8');
  assert.match(src, /handleSettingsMessage\(adv\.defs, store, m, extras\)/, 'the panel passes the screen own defs');
  assert.doesNotMatch(src, /handleSettingsMessage\(buildDefs/, 'never the raw defs');
  assert.match(src, /mechanismAdvancedDefs\(buildDefs\(/);
  assert.equal((src.match(/= createQueue\(\)/g) ?? []).length, 1, 'one write queue');
  assertWired(src, ['queue', 'handleSettingsMessage']);
  assertWired(src, ['queue', 'handleReprobe']);
  assert.match(src, /e\.affectsConfiguration\(d\.key\)/, 'the config-change refresh covers the Advanced keys');
});


// ---- 2.5.1 M3-fix ----

test('M3-fix 4: the write queue serialises, a failed job rejects only its own caller and does not wedge the queue or leak an unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (r: unknown): void => void unhandled.push(r);
  process.on('unhandledRejection', onUnhandled);
  try {
    const queue = createQueue();
    const log: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const a = queue(async () => (log.push('a:start'), await gate, log.push('a:end'), 'A'));
    const b = queue(async () => (log.push('b'), 'B'));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(log, ['a:start'], 'b waits for a');
    release();
    assert.deepEqual([await a, await b], ['A', 'B']);
    assert.deepEqual(log, ['a:start', 'a:end', 'b']);
    // a failing job: its caller sees the error, the next job still runs
    const bad = queue(async () => { throw new Error('boom'); });
    const next = queue(async () => 'after');
    await assert.rejects(bad, /boom/);
    assert.equal(await next, 'after');
    // a failing job whose caller handles it is not an unhandled rejection of the queue's own tail
    const lone = queue(async () => { throw new Error('lone'); });
    lone.catch(() => undefined);
    assert.equal(await queue(async () => 'still alive'), 'still alive');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, [], 'no unhandled rejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('M3-fix 3: a change the page made itself does not re-render the page; a change from outside does (both directions)', async () => {
  let t = 1000;
  const own = new OwnWrites(() => t);
  const written: string[] = [];
  const store = recordingStore({ read: (_k: string) => 'x', write: async (k: string, _v: unknown) => void written.push(k) }, own);
  assert.equal(own.anyOutside(['jobs.expose.path']), true, 'nothing written by the page: a change is from outside');
  // during the page's own write
  own.begin('jobs.expose.path');
  assert.equal(own.anyOutside(['jobs.expose.path']), false, 'own write in flight');
  assert.equal(own.anyOutside(['jobs.expose.path', 'jobs.expose.live']), true, 'one key of the event is from outside');
  own.end('jobs.expose.path');
  // the change event can follow the write's promise: inside the grace it is still the page's own
  t += OWN_WRITE_GRACE_MS - 1;
  assert.equal(own.anyOutside(['jobs.expose.path']), false, 'event right after the write');
  t += 2;
  assert.equal(own.anyOutside(['jobs.expose.path']), true, 'later: from outside again (settings.json, another window)');
  // through the store the page passes to handleSettingsMessage
  await store.write('jobs.expose.live', true);
  assert.deepEqual(written, ['jobs.expose.live'], 'the write reaches the real store');
  assert.equal(own.anyOutside(['jobs.expose.live']), false);
  assert.equal(store.read('a'), 'x', 'reads pass through');
  const src = readFileSync(join(__dirname, 'panel.ts'), 'utf8');
  assert.match(src, /own\.anyOutside\(exposeKeys/, 'the panel re-renders only for a change from outside');
  assertWired(src, ['recordingStore', 'Store'], 'the page store records its own writes');
});

test('M3-fix 1+2: the panel opens inside a try/catch with a warning, and every queued job has a catch that answers the page', () => {
  const src = readFileSync(join(__dirname, 'panel.ts'), 'utf8');
  const open = src.slice(src.indexOf("registerCommand('jobs.openMechanism'"));
  const tryAt = open.indexOf('try {');
  assert.ok(tryAt > 0 && tryAt < open.indexOf("await import('../wizard/settingsPanel.js')"), 'the lazy import is inside the try');
  assert.ok(open.indexOf('await probeCopilotModels(port)') < open.indexOf('} catch (err)'), 'the probe is inside it too');
  assert.match(open, /catch \(err\) \{\s*void vscode\.window\.showWarningMessage\(`J\.O\.B\.S: could not open the mechanism/);
  const queued = [...open.matchAll(/queue\(\(\) => handle/g)].length;
  const caught = [...open.matchAll(/\.catch\(\(err: unknown\)/g)].length;
  assert.equal(queued, 2);
  assert.equal(caught, queued, 'each queued job has a catch');
  assert.match(open, /type: 'reprobe', text: `Could not probe/, 'a failed probe re-enables the button with a line');
  assert.match(open, /renderRow\(def, store\.read\(def\.key\), \{ error: text \}/, 'a failed edit shows its error on its row');
});

/** Run the page script of a Mechanism page against a stub DOM; returns what was registered. */
function runPageScript(html: string, withSettings: boolean): { registered: string[]; created: string[][] } {
  const registered: string[] = [];
  const created: string[][] = [];
  const el = (log: string[] = []): Record<string, unknown> => ({
    addEventListener: (ev: string) => void log.push(ev),
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    dataset: {}, style: {}, textContent: '', value: '', hidden: false,
    querySelectorAll: () => [], querySelector: () => null, closest: () => null, matches: () => false, getAttribute: () => null, setAttribute() {}, focus() {}, select() {}, scrollIntoView() {},
    getBoundingClientRect: () => ({ top: 0 }),
  });
  const generic = el();
  const doc = {
    getElementById: (id: string) => (id === 'settings' && !withSettings ? null : generic),
    querySelector: () => generic,
    querySelectorAll: () => [],
    createElement: () => { const log: string[] = []; created.push(log); return el(log); },
    addEventListener: (ev: string) => void registered.push('document:' + ev),
    body: { addEventListener: (ev: string) => void registered.push('body:' + ev) },
  };
  const win = { addEventListener: (ev: string) => void registered.push('window:' + ev) };
  const scripts = [...html.matchAll(/<script nonce="[^"]*">([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
  const page = scripts.find((x) => x.includes('acquireVsCodeApi()') && x.includes("getElementById('settings')"))!;
  assert.ok(page, 'the page script is in the html');
  vm.runInNewContext(page, { document: doc, window: win, acquireVsCodeApi: () => ({ postMessage() {} }), setTimeout, clearTimeout, Event: class {}, console });
  return { registered, created };
}

test('M3-fix 5: a Mechanism page without the settings block still registers its handlers (the script does not throw on a missing #settings)', () => {
  const noSettings = buildMechanismHtml(deriveMechanismView(EXPOSED_MECHANISM), HARNESS_UI);
  assert.ok(!noSettings.includes('id="settings"'), 'the page has no #settings');
  const { registered, created } = runPageScript(noSettings, false);
  assert.ok(registered.includes('body:click'), 'the Open exposed folder handler (body click) is registered');
  assert.ok(registered.includes('window:message'), 'the host message handler is registered');
  assert.ok(created.some((l) => l.includes('click')), 'the row handlers bind to the stand-in root');
  // and with settings the same script still runs
  runPageScript(mechanismHarness(deriveMechanismView(EXPOSED_MECHANISM)), true);
});

test('M3-fix 6: the index has no Advanced entry when the page has no Advanced section (and has it when it does)', () => {
  const nav = (html: string): string => /<nav class="pg-panel pg-idx"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? '';
  assert.ok(!nav(exposed).includes('data-go="g-advanced"'), 'no dead Advanced entry');
  assert.ok(!exposed.includes('id="g-advanced"'));
  assert.ok(nav(advancedPage).includes('data-go="g-advanced"'), 'with the section: the entry');
  assert.match(nav(advancedPage), /data-go="g-advanced"[^>]*>(?:<span class="pg-dot pg-tb"><\/span>)?<span>Advanced<\/span><span class="n">[1-9]\d*<\/span>/, 'its count is not 0');
});

test('M3-fix 7+8: the Re-probe bar follows the last model row, and the footer button says what it resets', () => {
  const section = /<section[^>]*id="g-advanced"[\s\S]*?<\/section>/.exec(advancedPage)?.[0] ?? '';
  const at = (needle: string): number => section.indexOf(needle);
  const bar = at('data-models-bar');
  assert.ok(bar > 0);
  assert.ok(bar > at('data-key="jobs.models.plan"'), 'after the plan model row');
  assert.ok(bar < at('data-key="jobs.models.summaryMaxChars"'), 'before the next row');
  assert.equal(section.split('data-models-bar').length - 1, 1, 'one bar');
  assert.ok(section.includes('Reset Advanced to defaults') && !section.includes('Reset all to defaults'));
  assert.ok(!advancedPage.includes('Reset all to defaults'), 'not in the page script either');
});

test('ruling 10: the push/PR key is not on Mechanism > Advanced (it is on Agents > Autonomy)', () => {
  assert.ok(!advancedPage.includes('data-key="jobs.dev.allowPushAndPrWithoutAsking"'));
  assert.ok(!mechanismAdvancedDefs(allDefs).some((d) => d.key === 'jobs.dev.allowPushAndPrWithoutAsking'));
  assert.ok(!MECHANISM_ADVANCED_KEYS.includes('jobs.dev.allowPushAndPrWithoutAsking'));
});

test('M3-fix2: the step explanation is its own row spanning the card; a long one folds behind More with a working toggle; a one-sentence one has no More', () => {
  assert.match(readFileSync(join(__dirname, 'html.ts'), 'utf8'), /\.stage \.expl \{ grid-column: 2 \/ -1;/, 'the explanation row spans from the name column to the card edge');
  const longNote = 'Reads the ticket and its linked pages in full. Then it collects every comment, sub-task and attachment the planner may need, and summarises them for the next step, so that the planner never has to go back to the tracker for anything it could have read once here.';
  const mk = (note: string): string => buildMechanismHtml(deriveMechanismView({ ...EXPOSED_MECHANISM, modes: EXPOSED_MECHANISM.modes.map((m, i) => (i === 0 ? { ...m, stages: m.stages.map((s, j) => (j === 0 ? { ...s, note } : s)) } : m)) }), HARNESS_UI);
  const long = mk(longNote);
  const row = /<div class="expl">.*?<\/div>/s.exec(long)![0];
  assert.match(row, /<span class="note">Reads the ticket and its linked pages in full\.<\/span>/, 'first sentence shown');
  assert.match(row, /<button type="button" class="pg-more" data-more-step aria-expanded="false">More<\/button><span class="pg-rest" hidden>Then it collects/, 'the rest is hidden behind a real button (keyboard works)');
  assert.ok(long.includes('closest(\'[data-more-step]\')') && long.includes("more.textContent = rest.hidden ? 'More' : 'Less'"), 'the page script toggles More/Less');
  assert.ok(!/ on[a-z]+="/.test(row), 'no inline handler');
  const short = mk('Reads the ticket.');
  const srow = /<div class="expl">.*?<\/div>/s.exec(short)![0];
  assert.ok(!srow.includes('data-more-step'), 'a one-sentence explanation renders no More');
});
