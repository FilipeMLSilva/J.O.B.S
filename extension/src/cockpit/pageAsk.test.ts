// A question J.O.B.S asks is a decision card IN the
// page (pageAsk.ts); natively only when the page is not showing, and then scalable (pageAskVscode.ts). Against a stand-in `vscode`.

import '../testEnv.js';
import { assertWired } from '../testWired.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_BUTTONS, PageAsks, renderAsk, type AskAnswer, type AskSpec } from './pageAsk.js';

const native: { kind: string; title: string; items: unknown[]; opts?: Record<string, unknown> }[] = [];
let nativeAnswer: unknown;
const fake: Record<string, unknown> = {
  window: {
    showWarningMessage: async (title: string, opts: unknown, ...items: unknown[]) => (native.push({ kind: 'modal', title, items, opts: opts as Record<string, unknown> }), nativeAnswer),
    showQuickPick: async (items: unknown[], opts: Record<string, unknown>) => (native.push({ kind: 'pick', title: String(opts.title), items, opts }), nativeAnswer),
    showInputBox: async (opts: Record<string, unknown>) => (native.push({ kind: 'input', title: String(opts.title), items: [], opts }), nativeAnswer),
    showInformationMessage: async (title: string, ...rest: unknown[]) => (native.push({ kind: 'info', title, items: rest }), nativeAnswer),
    showErrorMessage: async (title: string, ...rest: unknown[]) => (native.push({ kind: 'error', title, items: rest }), nativeAnswer),
  },
};
const mod = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const realLoad = mod._load;
mod._load = (request, ...rest) => (request === 'vscode' ? fake : realLoad.call(Module, request, ...rest));

const REPOS: AskSpec = { kind: 'pick', key: 'SHOP-47', title: 'Which repositories does SHOP-47 change?', multi: true, done: 'Research these', likely: ['shop-api'], options: Array.from({ length: 20 }, (_, n) => ({ id: `repo-${n}`, label: `repo-${n}` })).concat({ id: 'shop-api', label: 'shop-api' }) };

const buttons = (h: string): string[] => [...h.matchAll(/<button type="button" class="act[^"]*"[^>]*>([^<]+)<\/button>/g)].map((m) => m[1]!);

test('a page question: drawn as a decision card, answered once by the page; ticks, a pattern and Cancel decide what comes back', async () => {
  let draws = 0;
  const asks = new PageAsks(() => void draws++);
  const yes = asks.ask({ kind: 'confirm', title: 'Revert the merge of PR 12?', detail: 'J.O.B.S wants to: revert PR 12 on main', yes: 'Revert' });
  const many = asks.ask(REPOS);
  const text = asks.ask({ kind: 'input', title: 'Which board?', pattern: '^\\d{1,9}$', invalid: 'A board id is digits.' });
  assert.equal(asks.count, 3);
  assert.ok(draws >= 3, 'the page is drawn again with each question');
  const h = asks.html();
  assert.match(h, /<section class="decision tone-blue askcard" data-ask="ask1" data-ask-n="0" role="dialog" aria-label="Revert the merge of PR 12\?">/);
  assert.match(h, /J\.O\.B\.S wants to: revert PR 12 on main/, 'a consent shows exactly what will be done');
  assert.equal(asks.answer('ask1', 'opt', 'Revert'), false, 'a confirm has only its yes');
  assert.equal(asks.answer('ask2', 'done', undefined, []), false, 'nothing ticked is not an answer');
  assert.equal(asks.answer('ask3', 'done', 'twelve'), false);
  assert.match(asks.html(), /<p class="caution tone-yellow" role="status">A board id is digits\.<\/p>/, 'the field says why, the question stays');
  assert.equal(asks.answer('ask1', 'yes'), true);
  assert.equal(asks.answer('ask1', 'yes'), false, 'answered once');
  assert.equal(asks.answer('ask2', 'done', undefined, ['shop-api', 'repo-3', 'nope']), true);
  assert.equal(asks.answer('ask3', 'cancel'), true);
  assert.deepEqual(await yes, { ok: true, value: 'Revert', values: ['Revert'] });
  assert.deepEqual(await many, { ok: true, value: 'shop-api', values: ['shop-api', 'repo-3'] }, 'what is not an option is dropped');
  assert.deepEqual(await text, { ok: false });
  assert.equal(asks.html(), '');
});

test('never more than three answer buttons: a long choice and a list of repositories are a searchable list (the likely ones ticked) with Select / Cancel', () => {
  const few = renderAsk({ id: 'a', spec: { kind: 'choose', title: 'Attach how?', options: ['As a comment', 'As a link', 'Both'] } });
  assert.deepEqual(buttons(few), ['As a comment', 'As a link', 'Both', 'Cancel']);
  const long = renderAsk({ id: 'b', spec: { kind: 'choose', title: 'Which?', options: ['a', 'b', 'c', 'd', 'e'] } });
  assert.deepEqual(buttons(long), ['Cancel'], 'five answers: a list, Cancel alone');
  assert.equal([...long.matchAll(/class="mi" role="option"[^>]*data-data="opt"/g)].length, 5);
  const repos = renderAsk({ id: 'c', spec: REPOS });
  assert.ok(buttons(repos).length <= MAX_BUTTONS);
  assert.deepEqual(buttons(repos), ['Research these', 'Cancel']);
  assert.match(repos, /<div class="menu askmenu" role="listbox" aria-multiselectable="true"[^>]*><div class="askfind"><input class="pg-inp" data-po-search/);
  assert.match(repos, /class="mi on" role="option" aria-selected="true" data-act="ask" data-id="c" data-data="tick" data-value="shop-api"/, 'the likely one ticked');
  assert.equal([...repos.matchAll(/aria-selected="true"/g)].length, 1);
  const one = renderAsk({ id: 'd', spec: { kind: 'pick', title: 'Which project?', multi: false, options: [{ id: 'SHOP', label: 'SHOP' }, { id: 'BILL', label: 'BILL' }] } });
  assert.match(one, /data-data="one" data-value="BILL"/, 'one answer of a list is taken at its click');
  assert.deepEqual(buttons(one), ['Cancel']);
});

test('the page script answers in the page: ticks stay until Select, Enter in the field saves, Esc cancels, and the ticks survive a redraw', () => {
  const src = readFileSync(join(__dirname, 'render.ts'), 'utf8');
  assertWired(src, ['ask', 'tick', 'done']);
  assertWired(src, ['Enter', 'data-ask-input']);
  assertWired(src, ['data-ask', '[data-act="ask"][data-data="cancel"]', 'ask', 'cancel']);
  assert.match(src, /const akKeep = \[\.\.\.document\.querySelectorAll\('\[data-ask\]'\)\]/);
  const panel = readFileSync(join(__dirname, 'panel.ts'), 'utf8');
  assert.match(panel, /case 'ask': \{[\s\S]*?asks\.answer\(/, 'the host takes the answer');
  assert.match(panel, /focus: asks\.html\(\) \+|asks\.html\(\) \+ \(poFocus/, 'the questions are drawn over the focus column');
});

test('the page cannot be the place: natively, and scalable (one yes in a modal, a QuickPick with the likely ones picked for a list, an input box for text); a question left on a closing page is asked there', async () => {
  const { askPerson, askYes, setPageAsks } = await import('./pageAskVscode.js');
  let shown = true;
  const asks = new PageAsks(() => undefined);
  setPageAsks({ asks, shown: () => shown });
  const inPage = askYes('Merge 3 pull requests?', 'J.O.B.S wants to: merge 3', 'Merge');
  assert.equal(asks.count, 1, 'showing: in the page');
  assert.equal(native.length, 0);
  asks.answer('ask1', 'yes');
  assert.equal(await inPage, true);

  shown = false;
  native.length = 0;
  nativeAnswer = [{ id: 'shop-api', label: 'shop-api' }, { id: 'repo-2', label: 'repo-2' }];
  const a = (await askPerson(REPOS)) as AskAnswer & { ok: true };
  assert.deepEqual(a.values, ['shop-api', 'repo-2']);
  assert.equal(native[0]!.kind, 'pick');
  assert.equal(native[0]!.opts!.canPickMany, true);
  assert.deepEqual((native[0]!.items as { id: string; picked: boolean }[]).filter((i) => i.picked).map((i) => i.id), ['shop-api'], 'the likely one picked');

  native.length = 0;
  nativeAnswer = undefined;
  assert.equal(await askYes('Revert?', 'J.O.B.S wants to: revert', 'Revert'), false, 'a modal closed is a no');
  assert.deepEqual(native[0]!.items, ['Revert'], 'one answer button besides Cancel');
  nativeAnswer = 'd';
  await askPerson({ kind: 'choose', title: 'Which?', options: ['a', 'b', 'c', 'd'] });
  assert.equal(native[1]!.kind, 'pick', 'a choice of four is a QuickPick, not four buttons');
  nativeAnswer = 'x';
  await askPerson({ kind: 'choose', title: 'Fetch?', options: ['Fetch', 'Use what is there'] });
  assert.ok(native[2]!.kind === 'modal' && native[2]!.items.length <= MAX_BUTTONS - 1);

  shown = true;
  native.length = 0;
  nativeAnswer = 'Merge';
  const left = askYes('Merge?', undefined, 'Merge');
  setPageAsks(undefined);
  assert.equal(await left, true, 'the page closed: the question went to the modal and its answer came back');
  assert.equal(native.length, 1);
});

test('A page hidden with a question on it says so once, and the question stays in the page', async () => {
  const { tellWaiting } = await import('./pageAskVscode.js');
  const asks = new PageAsks(() => undefined);
  native.length = 0;
  nativeAnswer = 'Show';
  let back = 0;
  tellWaiting(asks, () => back++);
  assert.equal(native.length, 0, 'nothing waits: nothing is said');
  const answer = asks.ask({ kind: 'confirm', key: 'ABC-1', title: 'Merge?', yes: 'Merge' });
  void asks.ask({ kind: 'confirm', key: 'ABC-2', title: 'Revert?', yes: 'Revert' });
  tellWaiting(asks, () => back++);
  tellWaiting(asks, () => back++);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(native.map((n) => n.title), ['J.O.B.S waits for your answer: ABC-1: Merge? (and 1 more)']);
  assert.equal(back, 1);
  asks.answer('ask1', 'yes');
  assert.equal((await answer).ok, true);
});

test('The same question asked twice while open ("if I click twice it opens 2 focus panels"): one card, brought back into view, one answer for both; a different question stacks', async () => {
  let draws = 0;
  const asks = new PageAsks(() => void draws++);
  const spec: AskSpec = { kind: 'pick', subject: 'new-board', title: 'Which board should PO mode watch?', multi: false, options: [{ id: '7', label: 'Checkout' }] };
  const first = asks.ask(spec);
  const second = asks.ask({ ...spec });
  assert.equal(asks.count, 1, 'one card');
  assert.equal(second, first, 'the second call gets the same answer');
  assert.match(asks.html(), /data-ask="ask1" data-ask-n="1" data-ask-subject="new-board"/, 'asked again: the page brings it back into view');
  const other = asks.ask({ kind: 'confirm', title: 'Revert PR 12?', yes: 'Revert' });
  assert.equal(asks.count, 2, 'a different question stacks');
  asks.answer('ask1', 'done', undefined, ['7']);
  assert.deepEqual([await first, await second], [{ ok: true, value: '7', values: ['7'] }, { ok: true, value: '7', values: ['7'] }]);
  assert.doesNotMatch(asks.html(), /ask1/, 'answered: gone');
  asks.answer('ask2', 'cancel');
  await other;
  const src = readFileSync(join(__dirname, 'render.ts'), 'utf8');
  assertWired(src, ['button[data-ask-subject]', '[data-ask][data-ask-subject="'], 'the button that asked stays off while its card is open');
  const css = readFileSync(join(__dirname, '..', 'po', 'cockpit', 'css.ts'), 'utf8');
  assert.match(css, /\.askcard \{ margin: 0 0 12px; \}/, 'Dev\'s 12px between the card and what follows');
  const { renderWatchHome } = await import('../po/boards/render.js');
  assert.ok(typeof renderWatchHome === 'function');
  assert.match(readFileSync(join(__dirname, '..', 'po', 'boards', 'render.ts'), 'utf8'), /btn\('New board', \{[^}]*extra: ' data-ask-subject="new-board"' \}\)/);
  assert.match(readFileSync(join(__dirname, '..', 'po', 'cockpit', 'wire.ts'), 'utf8'), /askPerson\(\{ kind: 'pick', subject: 'new-board'/);
});

test('The same title with different words (detail, yes, options) is a different question: two cards, each caller gets its own answer', async () => {
  const asks = new PageAsks(() => undefined);
  const a = asks.ask({ kind: 'confirm', key: 'SHOP-1', title: 'Merge 2 pull requests of SHOP-1?', detail: 'shop-api#1, shop-api#2', yes: 'Merge' });
  const b = asks.ask({ kind: 'confirm', key: 'SHOP-1', title: 'Merge 2 pull requests of SHOP-1?', detail: 'shop-api#1, shop-api#3', yes: 'Merge' });
  assert.equal(asks.count, 2, 'two cards, never one answer for both');
  const c = asks.ask({ kind: 'choose', title: 'Which?', options: ['a', 'b'] });
  const d = asks.ask({ kind: 'choose', title: 'Which?', options: ['a', 'c'] });
  assert.equal(asks.count, 4);
  const ids = asks.html().match(/data-id="(ask\d+)"/g) ?? [];
  assert.ok(ids.length >= 4);
  assert.equal(asks.answer('ask1', 'yes'), true);
  assert.deepEqual(await a, { ok: true, value: 'Merge', values: ['Merge'] });
  assert.equal(asks.count, 3, 'the other caller is still waiting on its own card');
  asks.answer('ask2', 'cancel');
  asks.answer('ask3', 'cancel');
  asks.answer('ask4', 'cancel');
  assert.deepEqual(await b, { ok: false });
  await c;
  await d;
  // the identical question is still one card
  const e1 = asks.ask({ kind: 'confirm', title: 'Same?', detail: 'x', yes: 'Go' });
  const e2 = asks.ask({ kind: 'confirm', title: 'Same?', detail: 'x', yes: 'Go' });
  assert.equal(asks.count, 1);
  asks.answer('ask5', 'cancel');
  await Promise.all([e1, e2]);
});

test('The Popup Round: a note (one OK), a checked input, and the shapes of VS Code\'s popups (buttons, a list, text) asked in the page; natively they keep their shape', async () => {
  const { askButtons, askNote, askPick, askPickMany, askText, setPageAsks } = await import('./pageAskVscode.js');
  native.length = 0;
  let shown = true;
  const asks = new PageAsks(() => undefined);
  setPageAsks({ asks, shown: () => shown });
  const at = () => (asks as unknown as { pending: { id: string; spec: AskSpec; error?: string }[] }).pending.at(-1)!;

  const note = askNote('J.O.B.S: the model is not available.', { tone: 'error', detail: 'Pick another.' });
  assert.equal(at().spec.title, 'the model is not available.', 'the card says J.O.B.S already');
  assert.deepEqual(buttons(renderAsk(at())), ['OK'], 'one OK, no Cancel');
  assert.match(renderAsk(at()), /tone-red askcard/);
  assert.ok(asks.answer(at().id, 'yes'));
  await note;

  const text = askText('J.O.B.S: Run ticket', { prompt: 'Ticket key', validate: (v) => (/^[A-Z]+-\d+$/.test(v) ? undefined : 'A ticket key, like ABC-123.') });
  const t = at();
  assert.equal(asks.answer(t.id, 'done', 'nope'), false, 'refused by its check');
  assert.equal(at().error, 'A ticket key, like ABC-123.');
  assert.ok(asks.answer(t.id, 'done', ' ABC-1 '));
  assert.equal(await text, 'ABC-1');

  const items = [{ label: 'Today', description: 'since midnight', value: { p: 'today' } }, { label: 'Yesterday', value: { p: 'yesterday' }, picked: true }];
  const one = askPick('Which period?', items);
  assert.match(renderAsk(at()), /since midnight/);
  asks.answer(at().id, 'done', undefined, ['1']);
  assert.deepEqual(await one, { p: 'yesterday' }, 'the value of the entry, not its label');
  const many = askPickMany('Which?', items);
  assert.deepEqual((at().spec as AskSpec & { kind: 'pick' }).likely, ['1'], 'the picked ones ticked');
  asks.answer(at().id, 'done', undefined, ['0', '1']);
  assert.deepEqual(await many, [{ p: 'today' }, { p: 'yesterday' }]);

  const two = askButtons('J.O.B.S: Reload now?', ['Reload', 'Later'], { toast: true });
  assert.equal(at().spec.kind, 'choose');
  asks.answer(at().id, 'opt', 'Later');
  assert.equal(await two, 'Later');
  const yes = askButtons('Write the files?', ['Write files']);
  assert.equal(at().spec.kind, 'confirm');
  asks.answer(at().id, 'cancel');
  assert.equal(await yes, undefined, 'Cancel is no answer');
  assert.equal(native.length, 0, 'nothing native while the page shows');

  shown = false;
  native.length = 0;
  nativeAnswer = 'Reload';
  assert.equal(await askButtons('J.O.B.S: Reload now?', ['Reload'], { toast: true, warn: true }), 'Reload');
  assert.deepEqual([native[0]!.title, native[0]!.opts as unknown, native[0]!.items], ['J.O.B.S: Reload now?', 'Reload', []], 'a toast stays a toast: showWarningMessage(text, ...buttons), no modal options');
  nativeAnswer = undefined;
  await askNote('Done.', { tone: 'error' });
  assert.equal(native[1]!.kind, 'error');
  assert.deepEqual(native[1]!.items, [{ modal: true }]);
  nativeAnswer = 'x';
  await askText('Name?', { validate: (v) => (v ? undefined : 'Write one.') });
  const check = native[2]!.opts!.validateInput as (v: string) => string | undefined;
  assert.equal(check(''), 'Write one.');
  assert.equal(check('a'), undefined);
  setPageAsks(undefined);
});
