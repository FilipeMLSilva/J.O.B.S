import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { Recipe } from '../automations/model.js';
import { flowId } from './edit.js';
import { consentMark, parseFlow } from './file.js';
import { READY_MADE } from './page.js';
import { BASICS } from './lines.js';
import { FlowsPage, valueOf, type FlowsDesk, type Known, type World } from './pageHost.js';
import { FlowRunner } from './runner.js';
import { RunStore } from './runs.js';
import { FlowShelf } from './shelf.js';
import { stepDef } from './steps.js';

/** The page over the real shelf, runs and runner, on a folder of its own. */
async function desk(old?: FlowsDesk['old'], world?: () => World | undefined, more: Partial<ConstructorParameters<typeof FlowsPage>[0]> = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'flows-page-'));
  const w = { now: Date.UTC(2027, 0, 4, 12), did: [] as string[], copied: '', saved: '', file: undefined as string | undefined, stop: undefined as string | undefined };
  const shelf = new FlowShelf(dir, () => w.now, new Set(['write.comment']));
  const runs = new RunStore(dir, 'me', () => w.now);
  const runner = new FlowRunner({
    catalogue: stepDef, shelf, runs, claim: async () => true,
    act: async (def, v) => (w.did.push(`${def.id} ${String(v['text'] ?? '')}`.trim()), { way: def.ways[0]!, given: Object.fromEntries(Object.keys(def.out).map((k) => [k, `the ${k}`])) }),
    there: async () => undefined, hold: async () => w.stop, now: () => w.now, beat: () => () => undefined, notice: () => undefined, log: () => undefined,
  });
  const tried: string[] = [];
  const d: FlowsDesk = { ...(old ? { old } : {}), shelf, runs, runner, notYet: new Set(['write.comment']), cost: () => 'No estimate yet: 2 of 5 past reviews recorded', tryOut: { now: () => w.now, hold: async () => w.stop, read: async (def) => (tried.push(def.id), { way: 'done', given: { text: 'ABC-7 waits <b>for you</b>' } }) } };
  const page = new FlowsPage({ desk: () => d, ...(world ? { world } : {}), copy: async (t) => void (w.copied = t), saveAs: async (n, t) => ((w.saved = t), `C:/x/${n}`), choose: async () => w.file, openFile: async () => undefined, changed: () => undefined, now: () => w.now, ...more });
  await page.act('flows-open');
  const row = async (id: string) => (await shelf.all()).find((r) => r.id === id)!;
  return { w, dir, shelf, runs, runner, page, row, tried };
}

test('the first visit offers ready-made flows; each is whole, off, and can be tried', async () => {
  const x = await desk();
  assert.match(x.page.html(), /None yet\. Make a copy of a basic one/);
  for (const f of READY_MADE) {
    await x.page.act('flows-start-with', f.id);
    const r = await x.row(flowId(f.name, []));
    assert.deepEqual(r.problems, [], f.name);
    assert.equal(r.on, false, `${f.name} arrives switched off`);
    await x.page.act('flows-try');
    assert.match(x.page.html(), /Tried\. Only reading was real, nothing was written/);
  }
  assert.deepEqual(x.w.did, [], 'a try does nothing');
  const review = READY_MADE.find((f) => f.id === 'review-when-opened')!;
  await x.page.act('flows-start-with', review.id);
  await x.page.act('flows-sel', Object.keys(review.steps).find((id) => review.steps[id]!.use === 'do.review-draft')!);
  assert.match(x.page.html(), /No estimate yet: 2 of 5 past reviews recorded/, 'the step says what it has cost before');
});

test('Try it reads for real, and what came from outside is never markup', async () => {
  const x = await desk();
  await x.page.act('flows-start-with', 'morning-list');
  await x.page.act('flows-try');
  await x.page.act('flows-sel', 'myWork');
  assert.deepEqual(x.tried, ['get.my-work']);
  assert.match(x.page.html(), /ABC-7 waits &lt;b&gt;for you/);
  assert.doesNotMatch(x.page.html(), /<b>for you/);
  x.w.stop = 'Stop all is on.';
  await x.page.act('flows-try');
  assert.equal(x.tried.length, 1, 'with everything stopped nothing is read');
  assert.deepEqual(await x.runs.all(), [], 'nothing is kept of a try');
});

test('Learn by doing: each step is done by doing it, on a flow that stays', async () => {
  const x = await desk();
  const at = () => /<b>(\d of 4)\. /.exec(x.page.html())?.[1];
  await x.page.act('flows-tour');
  assert.equal(at(), '1 of 4');
  await x.page.act('flows-try');
  assert.equal(at(), '2 of 4');
  const first = Object.entries((await x.row('morning-list')).flow!.steps).find(([, s]) => s.use === 'on.time')![0];
  await x.page.act('flows-sel', first);
  await x.page.act(`flows-set|${first}|at`, '07:45');
  assert.equal(at(), '3 of 4');
  const last = Object.keys((await x.row('morning-list')).flow!.steps).at(-1)!;
  await x.page.act('flows-add', `${last}|done`);
  await x.page.act('flows-use', 'tell.notify');
  assert.equal(at(), '4 of 4', x.page.html().slice(0, 600));
  await x.page.act('flows-on', 'morning-list');
  await x.page.act('flows-agree');
  assert.match(x.page.html(), /Your first flow is on/);
  assert.equal((await x.row('morning-list')).on, true);
  await x.page.act('flows-tour-end');
  assert.doesNotMatch(x.page.html(), /Your first flow is on/);
});

test('it goes on only with the yes to what the page listed', async () => {
  const x = await desk();
  await x.page.act('flows-start-with', 'morning-list');
  await x.page.act('flows-on', 'morning-list');
  assert.match(x.page.html(), /This is what you say yes to[\s\S]*Reads what waits for you in Jira and GitHub[\s\S]*It never/);
  assert.equal((await x.row('morning-list')).on, false, 'the switch alone does not do it');
  // another hand changes the file while the consent is open
  const f = (await x.row('morning-list')).flow!;
  await x.shelf.save({ ...f, limits: { ...f.limits, runsPerHour: 50 } });
  await x.page.refresh();
  await x.page.act('flows-agree');
  assert.equal((await x.row('morning-list')).on, false);
  assert.match(x.page.html(), /It changed while you read/);
  await x.page.act('flows-on', 'morning-list');
  await x.page.act('flows-agree');
  assert.equal((await x.row('morning-list')).on, true);
});

test('a flow that is on keeps working as it was while it is changed', async () => {
  const x = await desk();
  await x.page.act('flows-start-with', 'morning-list');
  await x.page.act('flows-on', 'morning-list');
  await x.page.act('flows-agree');
  const before = (await x.row('morning-list')).flow!;
  await x.page.act('flows-set|time|at|t', '07:30');
  let r = await x.row('morning-list');
  assert.equal(r.on, true);
  assert.deepEqual(r.flow, before, 'the file that runs is untouched');
  assert.match(x.page.html(), /You changed it/);
  assert.match(x.page.html(), /value="07:30"|07:30/);
  // the other way: back to the one that works
  await x.page.act('flows-orig');
  assert.doesNotMatch(x.page.html(), /You changed it/);
  await x.page.act('flows-set|time|at|t', '07:30');
  await x.page.act('flows-side', 'on');
  await x.page.act('flows-agree');
  r = await x.row('morning-list');
  assert.equal(r.on, true);
  assert.equal(r.flow!.steps['time']!.with!['at'], '07:30');
  assert.equal(r.sw.mark, consentMark(r.flow!));
  // a name is not something it does: no new yes
  await x.page.act('flows-name', 'Early list');
  r = await x.row('morning-list');
  assert.deepEqual([r.on, r.flow!.name], [true, 'Early list']);
  await x.page.act('flows-set|time|at|t', '08:00');
  await x.page.act('flows-on', 'morning-list');
  r = await x.row('morning-list');
  assert.deepEqual([r.on, r.flow!.steps['time']!.with!['at']], [false, '08:00'], 'switched off there is one version: the one on the page');
});

test('steps are added, connected, taken out, and undone', async () => {
  const x = await desk();
  await x.page.act('flows-new');
  assert.match(x.page.html(), /What starts it\?/);
  await x.page.act('flows-use', 'on.pr-opened');
  await x.page.act('flows-add', 'prOpened|then');
  const pick = x.page.html();
  assert.match(pick, /data-data="do\.review-draft"/);
  assert.match(pick, /data-data="write\.post-review"[^>]* disabled>[\s\S]{0,400}It needs a text you approved/, 'what needs something first cannot be pressed, and says what');
  assert.match(pick, /Often next[\s\S]*Draft a review/);
  await x.page.act('flows-use', 'write.post-review');
  assert.equal(Object.keys((await x.row('new-flow')).draft!.steps).length, 1, 'nor through another way');
  await x.page.act('flows-add', 'prOpened|then');
  await x.page.act('flows-use', 'do.review-draft');
  await x.page.act('flows-add', 'reviewDraft|done');
  await x.page.act('flows-use', 'tell.report');
  let r = await x.row('new-flow');
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.flow!.links, ['prOpened -> reviewDraft', 'reviewDraft -> report']);
  await x.page.act('flows-del', 'reviewDraft');
  r = await x.row('new-flow');
  assert.deepEqual(r.draft!.links, ['prOpened -> report'], 'what was before goes on to what was after');
  await x.page.act('flows-undo');
  assert.equal(Object.keys((await x.row('new-flow')).flow!.steps).length, 3);
  await x.page.act('flows-redo');
  assert.equal(Object.keys((await x.row('new-flow')).draft!.steps).length, 2);
});

test('two quick changes both stay', async () => {
  const x = await desk();
  await x.page.act('flows-start-with', 'morning-list');
  await Promise.all([x.page.act('flows-set|time|at|t', '10:10'), x.page.act('flows-limit|runsPerHour', '3'), x.page.act('flows-name', 'Two')]);
  const f = (await x.row('morning-list')).flow!;
  assert.deepEqual([f.steps['time']!.with!['at'], f.limits.runsPerHour, f.name], ['10:10', 3, 'Two']);
});

test('a draft is approved with the words the person left in the box', async () => {
  const x = await desk();
  await x.page.act('flows-new');
  await x.page.act('flows-use', 'on.pr-opened');
  await x.page.act('flows-add', 'prOpened|then');
  await x.page.act('flows-use', 'do.review-draft');
  await x.page.act('flows-add', 'reviewDraft|done');
  await x.page.act('flows-use', 'ask.show-text');
  await x.page.act('flows-add', 'showText|approved');
  await x.page.act('flows-use', 'tell.report');
  await x.page.act('flows-set|report|text', '=showText.text');
  assert.deepEqual((await x.row('new-flow')).problems, []);
  assert.equal(await x.runner.runNow('new-flow', { pr: 'acme/widget#4', title: 'T' }), undefined);
  await x.runner.idle();
  await x.page.refresh();
  assert.match(x.page.asksHtml(), /acme\/widget#4[\s\S]*the review<\/textarea>/);
  const run = (await x.runs.all())[0]!.run;
  // the box says its text and the button is pressed right after
  void x.page.act(`flows-words|${run}|showText`, 'My own words');
  await x.page.act('flows-answer', `${run}|showText|approved`);
  await x.runner.idle();
  assert.equal(x.w.did.at(-1), 'tell.report My own words');
});

test('a question is answered once, and the run can be looked at', async () => {
  const x = await desk();
  await x.page.act('flows-new');
  const f = { ...(await x.row('new-flow')).draft!, steps: { a: { use: 'on.by-hand' }, g: { use: 'get.my-work' }, q: { use: 'ask.go-on', with: { question: 'Go on?' }, after: '1 day' }, n: { use: 'tell.notify', with: { text: '=g.text' } } }, links: ['a -> g', 'g -> q', 'q -> n'] };
  await x.shelf.save(f);
  await x.page.refresh();
  await x.page.act('flows-run');
  await x.runner.idle();
  await x.page.refresh();
  assert.equal(x.page.asks, 1);
  assert.match(x.page.asksHtml(), /Go on\?/);
  const run = (await x.runs.all())[0]!.run;
  await x.page.act('flows-answer', `${run}|q|yes`);
  await x.runner.idle();
  await x.page.refresh();
  assert.equal(x.page.asks, 0);
  assert.deepEqual(x.w.did, ['get.my-work', 'tell.notify the text']);
  await x.page.act('flows-answer', `${run}|q|yes`);
  assert.match(x.page.html(), /answered already/);
  // and the run can be looked at
  await x.page.act('flows-look', run);
  assert.match(x.page.html(), /Back to the flow/);
  assert.doesNotMatch(x.page.html(), /flows-del/, 'a run is not a place to change the flow');
});

test('a file goes out and comes in: shown before it is added, off, under a free name, and refused when it is not a flow', async () => {
  const x = await desk();
  await x.page.act('flows-start-with', 'morning-list');
  await x.page.act('flows-copy');
  assert.deepEqual(parseFlow(x.w.copied, stepDef).problems, []);
  await x.page.act('flows-import');
  await x.page.act('flows-import-text', x.w.copied);
  assert.match(x.page.html(), /Add it, switched off/);
  assert.equal((await x.shelf.all()).length, 1, 'looking adds nothing');
  await x.page.act('flows-import-add');
  assert.deepEqual((await x.shelf.all()).map((r) => [r.id, r.on]), [['morning-list', false], ['morning-list-2', false]]);
  await x.page.act('flows-import');
  x.w.file = '{"jobsFlow":1,"id":"<img src=x>","name":"x"}';
  await x.page.act('flows-import-file');
  assert.doesNotMatch(x.page.html(), /Add it, switched off|<img/);
});

test('a deleted flow can come back; a broken file is named and can be taken out', async () => {
  const x = await desk();
  await x.page.act('flows-start-with', 'standup-notes');
  await x.page.act('flows-remove');
  assert.deepEqual(await x.shelf.all(), []);
  assert.match(x.page.html(), /Standup notes deleted\.[\s\S]*>Undo</);
  await x.page.act('flows-back');
  assert.equal((await x.shelf.all())[0]!.flow!.name, 'Standup notes');
  await fs.writeFile(path.join(x.dir, 'flows', 'broken.json'), '{ not json');
  await x.page.refresh();
  await x.page.act('flows-pick', 'broken');
  assert.match(x.page.html(), /cannot be used as it is/);
  await x.page.act('flows-remove');
  assert.equal((await x.shelf.all()).length, 1);
});

test('the automations of before become flows: same work, same switch, never both at once', async () => {
  const recipe = (id: string, over: Partial<Recipe> = {}): Recipe => ({ id, name: `The ${id}`, paused: false, trigger: { type: 'time', at: '09:00', days: ['mon'], timezone: 'UTC' }, action: { behaviour: 'fetch-jira-tickets', params: {} }, output: { type: 'inbox' }, ...over });
  let list = [recipe('one'), recipe('two', { paused: true }), recipe('three', { action: { behaviour: 'docs-search', params: {} } })];
  const log: string[] = [];
  const x = await desk({
    list: () => list,
    setPaused: async (id, paused) => void (log.push(`${id} rests ${paused}, flow on: ${(await x.shelf.all()).some((r) => r.on && r.id === `the-${id}`)}`), (list = list.map((r) => (r.id === id ? { ...r, paused } : r)))),
    remove: async (id) => void (log.push(`${id} out`), (list = list.filter((r) => r.id !== id))),
  });
  assert.match(x.page.html(), /3 automations of before[\s\S]*<b>The three<\/b> stays as it is\. It has no words to search for/);
  await x.page.act('flows-old');
  assert.deepEqual((await x.shelf.all()).map((r) => [r.id, r.on]), [['the-one', true], ['the-two', false]]);
  assert.deepEqual(log, ['one rests true, flow on: false', 'one out', 'two out']);
  assert.deepEqual(list.map((r) => r.id), ['three'], 'what has no step yet goes on as it was');
});

test('what is typed is a text, what is chosen can be a connection', () => {
  const t = { kind: 'text', label: 'x' } as const;
  assert.equal(valueOf(t, '=a.b', true), '==a.b');
  assert.equal(valueOf(t, '=a.b', false), '=a.b');
  assert.equal(valueOf(t, '  ', true), undefined);
  assert.deepEqual(valueOf({ kind: 'days', label: 'd' }, 'Mon, tuesday wed', true), ['mon', 'tue', 'wed']);
  assert.equal(valueOf({ kind: 'number', label: 'n' }, '3', true), 3);
});

// ------------------------------------------------------------------------------------------------------------------ the four basic flows, and the queue

const NONE: World['options'] = { agents: ['go-expert'], models: ['Claude Opus 5.6'], statuses: ['In Progress'], labels: ['spike'], types: ['Bug', 'Story'], priorities: ['Low', 'High'], repos: ['acme/shop'] };
const ticket = (key: string, title: string, facts: Known['facts'] = {}): Known => ({ key, title, about: 'ticket', tags: ['ready'], facts: { title, ...facts } });
const world = (things: Known[], rows: World['rows'] = []): World => ({ things, rows, options: NONE });

test('a basic flow keeps its steps: who does them can be chosen, blocks go before and after, and it can always be as it came', async () => {
  const x = await desk();
  const dev = () => x.shelf.basic('development');
  await x.page.act('flows-pick', 'development');
  for (const [act, data] of [['flows-del', 'planning'], ['flows-twin', 'tests'], ['flows-swap', 'tests'], ['flows-unlink', 'planning|then|development'], ['flows-link', 'planning|then|tests'], ['flows-tag', 'start|blocked'], ['flows-name', 'Mine']] as const) {
    await x.page.act(act, data);
    assert.equal(await x.shelf.draft('development'), undefined, `${act} changes nothing`);
  }
  assert.match((await x.page.act('flows-del', 'planning'), x.page.html()), /keeps its own steps\. Make a copy to change them\.[\s\S]*Make a copy/);
  await x.page.act('flows-choose', 'planning|model|Claude Opus 5.6');
  assert.equal((await dev()).flow.steps['planning']!.with, undefined, 'it works the way it did until the yes');
  assert.match(x.page.html(), /You changed it/);
  await x.page.act('flows-add', 'merge|then');
  await x.page.act('flows-use', 'tell.notify');
  await x.page.act('flows-set|notify|text|t', 'Merged');
  await x.page.act('flows-side', 'on');
  await x.page.act('flows-agree');
  const mine = await dev();
  assert.deepEqual([mine.own, mine.on, mine.flow.steps['planning']!.with!['model'], mine.flow.steps['notify']!.with!['text']], [true, true, 'Claude Opus 5.6', 'Merged']);
  await x.page.act('flows-reset', 'development');
  assert.deepEqual([(await dev()).own, (await dev()).flow], [false, BASICS.development]);
  await x.page.act('flows-back');
  assert.equal((await dev()).flow.steps['planning']!.with!['model'], 'Claude Opus 5.6', 'and Undo brings the own version back, as it was agreed to');
  await x.page.act('flows-on', 'development');
  assert.equal((await dev()).on, false);
  await x.page.act('flows-reset', 'development');
  assert.deepEqual([(await dev()).own, (await dev()).on], [false, false], 'the original, and still off');
});

test('a copy of a basic flow is the person\'s: every step can go, it is off, and it can start again from where it came', async () => {
  const x = await desk();
  await x.page.act('flows-dup', 'development');
  const id = 'my-development';
  assert.equal((await x.row(id)).on, false);
  await x.page.act('flows-del', 'tests');
  let r = await x.row(id);
  assert.deepEqual(r.problems, []);
  assert.equal(r.flow!.steps['tests'], undefined);
  await x.page.act('flows-side', 'details');
  assert.match(x.page.html(), /Your copy of Development[\s\S]*Start again from Development/);
  await x.page.act('flows-reset', id);
  r = await x.row(id);
  assert.deepEqual([Object.keys(r.flow!.steps), r.flow!.name], [Object.keys(BASICS.development.steps), 'My development']);
  await x.page.act('flows-undo');
  assert.equal((await x.row(id)).flow!.steps['tests'], undefined);
});

test('several blocks become a flow of their own, which goes on with the one that runs it', async () => {
  const x = await desk();
  await x.page.act('flows-start-with', 'small-ones');
  const f = (await x.row('pick-up-the-small-ones')).flow!;
  const [assign, move] = ['write.assign-me', 'write.move'].map((u) => Object.keys(f.steps).find((s) => f.steps[s]!.use === u)!) as [string, string];
  await x.page.act('flows-sel', [Object.keys(f.steps)[0], move].join(','));
  await x.page.act('flows-group');
  assert.match(x.page.html(), /The start stays in this flow/);
  await x.page.act('flows-sel', `${assign},${move}`);
  await x.page.act('flows-group');
  const [outer, inner] = [await x.row('pick-up-the-small-ones'), await x.row('new-flow')];
  assert.deepEqual([outer.problems, inner.problems], [[], []]);
  assert.deepEqual(Object.values(inner.flow!.steps).map((s) => s.use), ['on.by-hand', 'write.assign-me', 'write.move']);
  await x.page.act('flows-on', 'pick-up-the-small-ones');
  await x.page.act('flows-agree');
  assert.deepEqual([(await x.row('pick-up-the-small-ones')).on, (await x.row('new-flow')).on], [true, true]);
  await x.page.act('flows-remove', 'new-flow');
  assert.match(x.page.html(), /runs inside Pick up the small ones\. Take it out of there first/);
});

test('the conditions of an If are changed part by part, and a Split keeps the blocks of the values that stay', async () => {
  const x = await desk();
  await x.page.act('flows-start-with', 'small-ones');
  const row = async () => (await x.row('pick-up-the-small-ones')).draft!;
  const id = Object.keys((await row()).steps).find((s) => s === 'ticket')!;
  const conditions = async () => (await row()).steps[id]!.with!['if'];
  await x.page.act(`flows-if|${id}|0|value`, 'Lowest');
  await x.page.act(`flows-if|${id}|1|field`, 'title');
  await x.page.act(`flows-if|${id}|1|value`, '[SPIKE]');
  assert.deepEqual(await conditions(), ['priority is Lowest', 'title contains [SPIKE]']);
  await x.page.act('flows-if-add', id);
  await x.page.act('flows-if-del', `${id}|0`);
  await x.page.act('flows-if-any', id);
  assert.deepEqual([await conditions(), (await row()).steps[id]!.with!['match']], [['title contains [SPIKE]', 'label is'], 'any']);
  await x.page.act('flows-swap', id);
  await x.page.act('flows-use', 'if.split');
  await x.page.act('flows-link', `${id}|b|flow`);
  const before = (await row()).links.filter((l) => l.startsWith(id));
  await x.page.act('flows-split', `${id}|Bug`);
  const after = await row();
  assert.deepEqual(after.steps[id]!.with!['values'], ['Story']);
  assert.ok(before.length === 2 && after.links.some((l) => l.startsWith(`${id} -> flow`) || l.startsWith(`${id}.a -> flow`)), JSON.stringify([before, after.links]));
});

test('what a flow would take is shown before the yes, without what a flow above it takes first', async () => {
  const small = ticket('ABC-1', 'A small one', { priority: 'Low', who: 'nobody' });
  const spike = ticket('ABC-2', '[SPIKE] <b>Look</b>', { priority: 'Low', who: 'nobody' });
  const big = ticket('ABC-3', 'A big one', { priority: 'High', who: 'me' });
  const x = await desk(undefined, () => world([small, spike, big], [{ key: 'ABC-9', title: 'At work', sub: [], flow: 'spikes', place: 'dev.tests', state: 'need', caption: 'Waits for you' }]));
  await x.page.act('flows-start-with', 'spikes');
  await x.page.act('flows-try');
  assert.match(x.page.html(), /Tried on 3: 1 goes in\. Nothing was changed/);
  await x.page.act('flows-on', 'spikes');
  assert.match(x.page.html(), /It takes now[\s\S]*ABC-2[\s\S]*&lt;b&gt;Look/);
  await x.page.act('flows-agree');
  assert.match(x.page.html(), /class="nc tone-yellow" title="ABC-9"/, 'a ticket in Tests stands on the block that runs Development');
  await x.page.act('flows-start-with', 'small-ones');
  await x.page.act('flows-side', 'on');
  const html = x.page.html();
  assert.match(html, /It takes now<\/h3><button[^>]*data-t="ABC-1"/);
  assert.match(html, /Another flow of yours takes<\/h3><button[^>]*data-t="ABC-2"/);
  await x.page.act('flows-light', 'ABC-3');
  assert.match(x.page.html(), /Not taken: &quot;If&quot; lets it go|Not taken: "If" lets it go/);
  // the order is the person's
  await x.page.act('flows-order', 'pick-up-the-small-ones|spikes|before');
  await x.page.act('flows-side', 'on');
  assert.doesNotMatch(x.page.html(), /Another flow of yours takes/);
});

test('J.O.B.S Flow proposes, and only the person keeps it; the steps of a basic flow are not its to take', async () => {
  const x = await desk();
  await x.page.act('flows-start-with', 'morning-list');
  const was = (await x.row('morning-list')).flow!;
  const next = { ...was, steps: { ...was.steps, [Object.keys(was.steps)[0]!]: { use: 'on.time', with: { at: '07:00', days: ['mon'] } } } };
  assert.equal(await x.page.propose(next, 'Mondays at seven <i>only</i>.'), undefined);
  assert.match(x.page.html(), /J\.O\.B\.S Flow proposes:<\/b> Mondays at seven &lt;i&gt;/);
  assert.deepEqual((await x.row('morning-list')).flow, was, 'nothing is written yet');
  await x.page.act('flows-discard');
  assert.doesNotMatch(x.page.html(), /proposes/);
  await x.page.propose(next, 'Mondays at seven.');
  await x.page.act('flows-keep');
  assert.equal((await x.row('morning-list')).flow!.steps[Object.keys(was.steps)[0]!]!.with!['at'], '07:00');
  assert.equal((await x.row('morning-list')).on, false);
  const { tests: _gone, ...steps } = BASICS.development.steps;
  assert.match((await x.page.propose({ ...BASICS.development, steps }, 'Without tests.')) ?? '', /keeps its own steps/);
});

test('J.O.B.S Flow reads what is on the canvas, its own proposal too; blocks keep their places; a new flow arrives switched off', async () => {
  const x = await desk();
  await x.page.act('flows-start-with', 'morning-list');
  const was = (await x.row('morning-list')).flow!;
  const [first, second] = Object.keys(was.steps) as [string, string];
  await x.shelf.save({ ...was, at: { [first]: [40, 60], [second]: [300, 60] } });
  const next = { ...was, at: { [first]: [1, 1] as const }, steps: { ...was.steps, [first]: { use: 'on.time', with: { at: '07:00', days: ['mon'] } } } };
  await x.page.propose(next, 'Mondays at seven.');
  const mine = (await x.page.seen()).find((f) => f.id === 'morning-list')!;
  assert.deepEqual([mine.proposed, mine.open, mine.flow!.steps[first]!.with!['at'], mine.flow!.at], ['Mondays at seven.', true, '07:00', { [first]: [40, 60], [second]: [300, 60] }]);
  await x.page.act('flows-discard');
  assert.equal((await x.page.seen()).find((f) => f.id === 'morning-list')!.proposed, undefined);
  const made = { ...was, id: 'friday-list', name: 'Friday list' };
  assert.equal(await x.page.propose(made, 'The list on Fridays.', true), undefined);
  assert.equal((await x.row('friday-list')).on, false);
  assert.match(x.page.html(), /J\.O\.B\.S Flow made this: The list on Fridays\. It is off until you switch it on\./);
  assert.match((await x.page.propose({ ...made, id: 'nope' }, 'x')) ?? '', /There is no flow "nope"/);
});

test('from a tag and from a ticket a flow begins with its start filled in', async () => {
  const x = await desk(undefined, () => world([ticket('ABC-2', 'Look', { labels: ['spike'] })]));
  await x.page.act('flows-when', 'ci-failed');
  let f = (await x.row('pipelines-failed')).draft!;
  assert.deepEqual(Object.values(f.steps)[0], { use: 'on.tag', with: { tags: ['ci-failed'] } });
  assert.match(x.page.html(), /class="pk menu"/, 'and it asks for the next block');
  await x.page.act('flows-like', 'ABC-2');
  f = (await x.row('spike-tickets')).draft!;
  assert.deepEqual(Object.values(f.steps).map((s) => s.with), [{ tags: ['ready'] }, { if: ['label is spike'] }]);
  await x.page.act('flows-when', 'needs-decision');
  assert.equal((await x.shelf.all()).length, 2, 'what is always the person\'s starts no flow');
});

test('by hand: a ticket is offered only the flows whose conditions it meets, for itself and for its pull request', async () => {
  const pr = (key: string, of: string, tags: string[]): Known => ({ key, title: 'Its change', about: 'pr', ticket: of, tags, facts: { title: 'Its change', who: 'me' } });
  const things = [ticket('ABC-1', 'A small one', { priority: 'Low', who: 'nobody' }), ticket('ABC-2', '[SPIKE] Look', { priority: 'High', who: 'me' }), { ...ticket('ABC-3', 'Refine me'), tags: ['needs-refinement'] }, { ...ticket('ABC-4', 'In work'), tags: [] }, pr('acme/shop#7', 'ABC-4', ['changes-requested']), { ...ticket('ABC-5', 'Done'), tags: [] }];
  const x = await desk(undefined, () => world(things, [{ key: 'ABC-4', title: 'In work', sub: [], flow: 'development', place: 'dev.people', state: 'run', caption: 'x' }]));
  const menu = () => [...(x.page.html().split('class="menu cm"')[1] ?? '').matchAll(/data-act="(flows-[a-z-]+)" data-data="([^"]*)"( disabled)?/g)].map((m) => `${m[1]} ${m[2]}${m[3] ?? ''}`);
  const offered = async (key: string) => (await x.page.act('flows-menu', `run|${key}`), menu().map((m) => m.replace('flows-run-on ', '')));
  await x.page.act('flows-start-with', 'spikes');
  assert.deepEqual(await offered('ABC-2'), ['development|ABC-2'], 'a flow of the person\'s that is off was not agreed to');
  await x.page.act('flows-on', 'spikes');
  await x.page.act('flows-agree');
  assert.deepEqual((await offered('ABC-2')).sort(), ['development|ABC-2', 'spikes|ABC-2']);
  assert.deepEqual(await offered('ABC-1'), ['development|ABC-1'], 'its title has no [SPIKE]');
  assert.deepEqual(await offered('ABC-3'), ['refinement|ABC-3']);
  assert.deepEqual(await offered('ABC-4'), ['address|acme/shop#7'], 'from the ticket, for what was asked on its pull request');
  await x.page.act('flows-menu', 'ticket|ABC-4');
  assert.equal(menu()[0], 'flows-menu run|ABC-4');
  await x.page.act('flows-menu', 'ticket|ABC-5');
  assert.equal(menu()[0], 'flows-menu run|ABC-5 disabled');
  assert.match(x.page.html(), /It meets the conditions of no flow now/);
  // the button of the flow asks which one, with the same conditions
  await x.page.act('flows-pick', 'spikes');
  assert.match(x.page.html(), /data-data="on\|spikes"[^>]*>Run it now/);
  await x.page.act('flows-menu', 'on|spikes');
  assert.deepEqual(menu(), ['flows-run-on spikes|ABC-2']);
  await x.page.act('flows-pick', 'address');
  assert.match(x.page.html(), /data-data="on\|address"[^>]*>Run it now/);
});

test('by hand: what changed since the menu opened is looked at again, and one that began is given to no other flow', async () => {
  const spike = ticket('ABC-2', '[SPIKE] Look', { who: 'me' });
  let now: Known[] = [spike];
  const handed: unknown[] = [];
  const x = await desk(undefined, () => world(now), { handed: async (...a) => void handed.push(a) });
  await x.page.act('flows-start-with', 'spikes');
  await x.page.act('flows-on', 'spikes');
  await x.page.act('flows-agree');
  const refused = async (words: RegExp, id = 'spikes') => {
    await x.page.act('flows-run-on', `${id}|ABC-2`);
    assert.match(x.page.html(), words);
    assert.deepEqual([await x.runs.all(), handed], [[], []]);
  };
  now = [{ ...spike, title: 'Look', facts: { ...spike.facts, title: 'Look' } }];
  await refused(/It did not start\. ABC-2 does not meet the conditions of &quot;Spikes&quot;|It did not start\. ABC-2 does not meet the conditions of "Spikes"/);
  now = [{ ...spike, tags: [] }];
  await refused(/does not start on ABC-2 as it is now/);
  now = [];
  await refused(/does not see ABC-2 in your lists now/);
  now = [spike];
  await x.page.act('flows-run-on', 'spikes|ABC-2');
  const [run] = await x.runs.all();
  const start = run!.lines[0] as { why: string; subject?: string; given: object };
  assert.deepEqual([start.why, start.subject, start.given], ['hand', 'ABC-2', { ticket: 'ABC-2', title: '[SPIKE] Look' }]);
  assert.deepEqual(handed, [['ABC-2', ['ready'], 'spikes']]);
  assert.match(x.page.html(), /has ABC-2\. It goes before new tickets\.[\s\S]*Show it/);
  await x.runner.idle();
});
