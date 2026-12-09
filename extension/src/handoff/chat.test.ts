// Item 12: a handoff opened in its OWN Copilot chat. The title format (`Review|Dev|PO|Check|Docs - KEY`, `PR-N`), the open order
// (newChat, then `/rename`, then the opener), the fallback chain, `/open` binding without a model call, the metadata round trip and the
// first-prompt fallback, a decision turn becoming ONE master entry with the master's own turn log untouched, and the open-failure
// toast + clipboard + report. The real functions over fakes; the VS Code seam is `OpenPorts`.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { handleChat, type ChatDeps, type ChatModelPort, type ChatTurn, type HistoryTurn } from '../chat/core.js';
import { chatTurn, makeRig, START, type Rig } from '../context/testRig.js';
import { NO_REPORTS, setResilienceSink, type ResilienceEvent } from '../resilience/report.js';
import { setTunableSource } from '../resilience/tunables.js';
import { CHAT_LABEL, chatTitle, conclusionOf, HandoffThreads, openerQuery, openHandoffChat, openInChatButton, parseOpenArgs, prKey, renameCommandIn, threadRefOf, type OpenPorts } from './chat.js';
import { targetOf } from './target.js';
import { HANDOFF_ROLES } from '../context/types.js';

let reports: ResilienceEvent[] = [];
afterEach(() => {
  setResilienceSink(NO_REPORTS);
  setTunableSource(undefined);
});
function capture(): void {
  reports = [];
  setResilienceSink({ report: (e) => void reports.push(e) });
}

// ---- titles ---------------------------------------------------------------------------------------------------------

test('the History titles are exactly Review, Dev and PO - KEY; checker and docs get a word of their own', () => {
  assert.equal(chatTitle('reviewer', 'PR-12'), 'Review - PR-12');
  assert.equal(chatTitle('dev-writer', 'ABC-101'), 'Dev - ABC-101');
  assert.equal(chatTitle('po-refiner', 'ABC-101'), 'PO - ABC-101');
  assert.equal(chatTitle('checker', 'ABC-101'), 'Check - ABC-101');
  assert.equal(chatTitle('docs', 'ABC-101'), 'Docs - ABC-101');
  assert.deepEqual(Object.keys(CHAT_LABEL).sort(), [...HANDOFF_ROLES].sort(), 'every role has a title word');
  assert.deepEqual(HANDOFF_ROLES.map((r) => CHAT_LABEL[r]), ['Dev', 'Check', 'Review', 'PO', 'Docs']);
});

test('a pull request with no Jira key is PR-<number>', () => {
  assert.equal(prKey(12), 'PR-12');
  assert.equal(chatTitle('reviewer', prKey(7)), 'Review - PR-7');
});

test('every master entry carries the Open in chat button for its handoff', () => {
  assert.deepEqual(openInChatButton({ id: 'h-1', role: 'reviewer', ticket: 'PR-12' }), { command: 'jobs.openHandoff', title: 'Open Review - PR-12 in its own chat', arguments: ['h-1'] });
});

test('the opener starts with @jobs, then /open, then the title, then the id and the pull request', () => {
  assert.equal(openerQuery({ role: 'reviewer', key: 'PR-12' }), '@jobs /open Review - PR-12');
  assert.equal(openerQuery({ role: 'dev-writer', key: 'ABC-101', id: 'h-dev-writer-ABC-101-x', goal: 'acme/widget-api#12' }), '@jobs /open Dev - ABC-101 h-dev-writer-ABC-101-x acme/widget-api#12');
});

test('/open arguments: the title with an optional id and pull request, or just an id; anything else is explained', () => {
  assert.deepEqual(parseOpenArgs('Review - PR-12'), { role: 'reviewer', key: 'PR-12' });
  assert.deepEqual(parseOpenArgs('dev - ABC-101 h-dev-writer-ABC-101-m2 acme/widget-api#12'), { role: 'dev-writer', key: 'ABC-101', id: 'h-dev-writer-ABC-101-m2', goal: 'acme/widget-api#12' });
  assert.deepEqual(parseOpenArgs('PO - ABC-101'), { role: 'po-refiner', key: 'ABC-101' });
  assert.deepEqual(parseOpenArgs('Check - ABC-1'), { role: 'checker', key: 'ABC-1' });
  assert.deepEqual(parseOpenArgs('Docs - ABC-1'), { role: 'docs', key: 'ABC-1' });
  assert.deepEqual(parseOpenArgs('h-reviewer-PR-12-abc'), { id: 'h-reviewer-PR-12-abc' });
  assert.match(parseOpenArgs('') as string, /Give the title of the handoff, for example `\/open Review - PR-12`/);
  assert.match(parseOpenArgs('Banana - X-1') as string, /Give the title/);
});

// ---- the open sequence ------------------------------------------------------------------------------------------------

interface OpenRig {
  ports: OpenPorts;
  calls: [string, ...unknown[]][];
  clipboard: string[];
  toasts: string[];
  slept: number[];
  trace: string[];
}

function openRig(opts: { failOn?: (command: string, args: unknown[]) => Error | undefined; commands?: string[]; clipboardFails?: boolean } = {}): OpenRig {
  const r: OpenRig = { ports: undefined as unknown as OpenPorts, calls: [], clipboard: [], toasts: [], slept: [], trace: [] };
  r.ports = {
    exec: async (command, ...args) => {
      r.calls.push([command, ...args]);
      const err = opts.failOn?.(command, args);
      if (err) throw err;
      return undefined;
    },
    commands: async () => opts.commands ?? [],
    clipboard: async (text) => {
      if (opts.clipboardFails) throw new Error('clipboard locked');
      r.clipboard.push(text);
    },
    toast: (m) => void r.toasts.push(m),
    sleep: async (ms) => void r.slept.push(ms),
    trace: (l) => void r.trace.push(l),
  };
  return r;
}

test('the open order: a NEW chat first, then /rename <title>, then the @jobs opener', async () => {
  const o = openRig();
  const out = await openHandoffChat(o.ports, { role: 'reviewer', key: 'PR-12', id: 'h-1', goal: 'acme/widget-api#12' });
  assert.deepEqual(o.calls, [
    ['workbench.action.chat.newChat'],
    ['workbench.action.chat.open', { query: '/rename Review - PR-12' }],
    ['workbench.action.chat.open', { query: '@jobs /open Review - PR-12 h-1 acme/widget-api#12' }],
  ]);
  assert.deepEqual(out, { ok: true, title: 'Review - PR-12', query: '@jobs /open Review - PR-12 h-1 acme/widget-api#12', naming: 'rename', mode: 'participant' });
  assert.ok(o.slept.length >= 2, 'it waits for the new session before sending into it');
  assert.deepEqual(o.toasts, []);
});

test('without a new chat first the turn would land in the master: newChat is always the first call', async () => {
  const o = openRig();
  for (const role of HANDOFF_ROLES) await openHandoffChat(o.ports, { role, key: 'ABC-1' });
  const firsts = o.calls.filter((_, i) => i % 3 === 0);
  assert.equal(firsts.length, 5);
  assert.ok(firsts.every((c) => c[0] === 'workbench.action.chat.newChat'));
});

test('a model selector (a host whose picker has no model) rides on both requests', async () => {
  const o = openRig();
  const sel = { vendor: 'copilot', id: 'claude-sonnet-5.5' };
  await openHandoffChat(o.ports, { role: 'dev-writer', key: 'ABC-101', modelSelector: sel });
  assert.deepEqual(o.calls.slice(1).map((c) => (c[1] as { modelSelector?: unknown }).modelSelector), [sel, sel]);
});

test('the fallback chain: /rename refused -> a rename command if this VS Code has one -> the opener\'s first line names the chat', async () => {
  const refuseRename = (command: string, args: unknown[]): Error | undefined => (command === 'workbench.action.chat.open' && String((args[0] as { query: string }).query).startsWith('/rename') ? new Error('unknown command') : undefined);
  // 1. a rename command exists
  const a = openRig({ failOn: refuseRename, commands: ['workbench.action.chat.open', 'workbench.action.chat.rename'] });
  const outA = await openHandoffChat(a.ports, { role: 'dev-writer', key: 'ABC-101' });
  assert.equal(outA.naming, 'command');
  assert.deepEqual(a.calls.map((c) => c[0]), ['workbench.action.chat.newChat', 'workbench.action.chat.open', 'workbench.action.chat.rename', 'workbench.action.chat.open']);
  assert.deepEqual(a.calls[2], ['workbench.action.chat.rename', 'Dev - ABC-101']);
  assert.equal((a.calls[3]![1] as { query: string }).query, '@jobs /open Dev - ABC-101', 'the opener still goes in, starting with the title');
  // 2. no rename command: the first line of the opener is the title
  const b = openRig({ failOn: refuseRename, commands: ['workbench.action.chat.open'] });
  const outB = await openHandoffChat(b.ports, { role: 'po-refiner', key: 'ABC-101' });
  assert.equal(outB.naming, 'first-line');
  assert.equal(outB.ok, true);
  assert.equal(b.calls.length, 3);
  assert.match(b.trace.join('\n'), /\/rename was refused \(unknown command\); the opener's first line names the chat/);
  // 3. the rename command itself fails: still the first line, still opened
  const c = openRig({ failOn: (cmd, args) => refuseRename(cmd, args) ?? (cmd === 'workbench.action.chat.setTitle' ? new Error('nope') : undefined), commands: ['workbench.action.chat.setTitle'] });
  const outC = await openHandoffChat(c.ports, { role: 'reviewer', key: 'PR-3' });
  assert.deepEqual([outC.ok, outC.naming], [true, 'first-line']);
  assert.equal(c.toasts.length, 0, 'a naming fallback is not an open failure');
});

test('a rename command is found by name, and only the real ones', () => {
  assert.equal(renameCommandIn(['a', 'workbench.action.chat.rename']), 'workbench.action.chat.rename');
  assert.equal(renameCommandIn(['workbench.action.chat.setTitle']), 'workbench.action.chat.setTitle');
  assert.equal(renameCommandIn(['workbench.action.chat.renameSession']), 'workbench.action.chat.renameSession');
  assert.equal(renameCommandIn(['workbench.action.chat.renameChat']), 'workbench.action.chat.renameChat');
  assert.equal(renameCommandIn(['workbench.action.chat.open', 'workbench.action.chat.renameFile', 'editor.rename']), undefined);
  assert.equal(renameCommandIn([]), undefined);
});

test('opening fails: a warning toast carrying the prompt, the prompt on the clipboard, and a breakage report', async () => {
  capture();
  const o = openRig({ failOn: (command) => (command === 'workbench.action.chat.newChat' ? new Error('chat view not available') : undefined) });
  const out = await openHandoffChat(o.ports, { role: 'reviewer', key: 'PR-12', id: 'h-1', goal: 'acme/widget-api#12' });
  assert.equal(out.ok, false);
  assert.equal(out.error, 'chat view not available');
  assert.deepEqual(o.clipboard, ['@jobs /open Review - PR-12 h-1 acme/widget-api#12']);
  assert.equal(o.toasts.length, 1);
  assert.match(o.toasts[0]!, /could not open "Review - PR-12" in its own chat \(chat view not available\)\. The prompt is on your clipboard: paste it into a new chat\. @jobs \/open Review - PR-12 h-1 acme\/widget-api#12/);
  assert.equal(reports.length, 1);
  assert.deepEqual([reports[0]!.kind, reports[0]!.outcome, reports[0]!.subject, reports[0]!.stage, reports[0]!.via], ['model_fallback', 'gave-up', 'handoff-chat-open', 'handoff-chat', 'none']);
  assert.equal(reports[0]!.sample, 'chat view not available');
});

test('the opener failing after the new chat is the same failure path; a clipboard that fails still leaves the toast', async () => {
  capture();
  const o = openRig({ clipboardFails: true, failOn: (command, args) => (command === 'workbench.action.chat.open' && String((args[0] as { query: string }).query).startsWith('@jobs') ? new Error('participant not found') : undefined) });
  const out = await openHandoffChat(o.ports, { role: 'dev-writer', key: 'ABC-101' });
  assert.deepEqual([out.ok, out.naming], [false, 'rename']);
  assert.deepEqual(o.clipboard, []);
  assert.equal(o.toasts.length, 1);
  assert.match(o.toasts[0]!, /@jobs \/open Dev - ABC-101/);
  assert.equal(reports.length, 1);
});

// ---- the argument of jobs.openHandoff ------------------------------------------------------------------------------------

test('the command takes a handoff id, a role and a key, or a pull request', () => {
  const known = (id: string) => (id === 'h-1' ? { role: 'reviewer' as const, ticket: 'PR-12', goal: 'acme/widget-api#12' } : undefined);
  assert.equal(targetOf(undefined, known), undefined);
  assert.deepEqual(targetOf('h-1', known), { role: 'reviewer', key: 'PR-12', id: 'h-1', goal: 'acme/widget-api#12' });
  assert.deepEqual(targetOf({ id: 'h-1' }, known), { role: 'reviewer', key: 'PR-12', id: 'h-1', goal: 'acme/widget-api#12' });
  assert.equal(targetOf('h-404', known), 'No handoff h-404 is known in this window.');
  assert.deepEqual(targetOf({ role: 'dev', key: 'ABC-101' }, known), { role: 'dev-writer', key: 'ABC-101' });
  assert.deepEqual(targetOf({ role: 'PO', key: 'ABC-101', goal: 'refine' }, known), { role: 'po-refiner', key: 'ABC-101', goal: 'refine' });
  assert.deepEqual(targetOf({ role: 'review', key: 'ABC-101' }, known), { role: 'reviewer', key: 'ABC-101' });
  assert.match(targetOf({ role: 'dev' }, known) as string, /needs a handoff id, or a role/);
  assert.match(targetOf({ role: 'banana', key: 'X-1' }, known) as string, /needs a handoff id, or a role/);
  assert.match(targetOf(42, known) as string, /takes a handoff id, or a role and a key/);
});

test('a pull request: its Jira key when the caller knows it, else the key an earlier review of it was filed under, else PR-<number>', () => {
  const none = () => undefined;
  assert.deepEqual(targetOf({ repo: 'acme/widget-api', number: 12 }, none), { role: 'reviewer', key: 'PR-12', goal: 'acme/widget-api#12' });
  assert.deepEqual(targetOf({ repo: 'acme/widget-api', number: 12, key: 'ABC-101' }, none), { role: 'reviewer', key: 'ABC-101', goal: 'acme/widget-api#12' });
  const byGoal = (goal: string) => (goal === 'acme/widget-api#12' ? { ticket: 'ABC-55' } : undefined);
  assert.equal((targetOf({ repo: 'acme/widget-api', number: 12 }, none, byGoal) as { key: string }).key, 'ABC-55');
  assert.equal((targetOf({ repo: 'acme/widget-api', number: 13 }, none, byGoal) as { key: string }).key, 'PR-13');
  // a non-integer number is not a pull request
  assert.match(targetOf({ repo: 'acme/widget-api', number: 1.5 }, none) as string, /needs a handoff id/);
});

test('modelSelector is carried only when given', () => {
  const sel = { vendor: 'copilot', id: 'x' };
  assert.deepEqual(targetOf({ role: 'dev', key: 'ABC-1', modelSelector: sel }, () => undefined), { role: 'dev-writer', key: 'ABC-1', modelSelector: sel });
  assert.deepEqual(targetOf({ role: 'dev', key: 'ABC-1' }, () => undefined), { role: 'dev-writer', key: 'ABC-1' });
});

// ---- which handoff a request belongs to: the metadata round trip and the first-prompt fallback ---------------------------

type H = { role: 'user' | 'assistant'; text: string; handoffId?: string | undefined };

test('a first /open in a chat with no turns opens a thread', () => {
  const r = threadRefOf({ command: 'open', prompt: 'Review - PR-12 h-1 acme/widget-api#12', history: [] });
  assert.deepEqual(r, { ref: { role: 'reviewer', key: 'PR-12', id: 'h-1', goal: 'acme/widget-api#12' }, opening: true });
});

test('/open in a chat that already has turns is NOT a thread: the master chat can never turn into a dedicated one', () => {
  const history: H[] = [{ role: 'user', text: 'hello' }, { role: 'assistant', text: 'hi' }];
  assert.equal(threadRefOf({ command: 'open', prompt: 'Review - PR-12', history }), undefined);
  // Blank turns are not turns.
  assert.ok(threadRefOf({ command: 'open', prompt: 'Review - PR-12', history: [{ role: 'user', text: '  ' }] }));
});

test('a malformed /open is explained, not opened', () => {
  assert.match(threadRefOf({ command: 'open', prompt: 'nonsense', history: [] }) as string, /Give the title of the handoff/);
});

test('the metadata round trip: a later turn stays on the handoff its earlier answer was stamped with, the newest stamp winning', () => {
  const history: H[] = [
    { role: 'user', text: '/open Review - PR-12' },
    { role: 'assistant', text: 'opened', handoffId: 'h-old' },
    { role: 'user', text: 'what changed?' },
    { role: 'assistant', text: 'files...', handoffId: 'h-1' },
  ];
  assert.deepEqual(threadRefOf({ prompt: 'and the tests?', history }), { ref: { id: 'h-1' }, opening: false });
});

test('the first-prompt fallback: with no stamp in the history, the first /open prompt names the handoff', () => {
  const history: H[] = [{ role: 'user', text: '/open Dev - ABC-101 h-dev-writer-ABC-101-x acme/widget-api#12' }, { role: 'assistant', text: 'opened' }];
  assert.deepEqual(threadRefOf({ prompt: 'status?', history }), { ref: { role: 'dev-writer', key: 'ABC-101', id: 'h-dev-writer-ABC-101-x', goal: 'acme/widget-api#12' }, opening: false });
});

test('a plain chat is not a thread, whatever it says; and a first prompt that is not /open does not bind', () => {
  assert.equal(threadRefOf({ prompt: 'hello', history: [] }), undefined);
  assert.equal(threadRefOf({ prompt: 'hello' }), undefined);
  assert.equal(threadRefOf({ prompt: 'more', history: [{ role: 'user', text: 'tell me about /open' }, { role: 'assistant', text: 'ok' }] }), undefined);
  assert.equal(threadRefOf({ prompt: 'more', history: [{ role: 'user', text: '/open nonsense' }, { role: 'assistant', text: 'ok' }] }), undefined);
});

// ---- the decision heuristic ------------------------------------------------------------------------------------------------

test('what counts as the person deciding or approving: their words, no model call', () => {
  for (const p of ['approve it', 'Go ahead and post the review', 'ship it', 'LGTM', 'looks good to me', "let's go with the small fix", 'decided: use the second option', 'agreed', 'sign off on this', 'do it', 'post it', 'merge it', 'I confirm']) {
    assert.ok(conclusionOf(p), p);
  }
  assert.equal(conclusionOf('go ahead and approve'), 'Decided: go ahead and approve');
  for (const p of ['what files did it change?', 'show me the diff', 'why did the check fail', 'unapproved changes are listed where?', '/status', '', '   ']) {
    assert.equal(conclusionOf(p), undefined, p);
  }
});

test('the conclusion is one short line, cut at handoff.chatConclusionChars', () => {
  const long = conclusionOf(`approve ${'very '.repeat(100)}long`)!;
  assert.equal(long.length, 160);
  setTunableSource((k) => (k === 'handoff.chatConclusionChars' ? 60 : undefined));
  assert.equal(conclusionOf(`approve ${'very '.repeat(100)}long`)!.length, 60);
  assert.equal(conclusionOf('approve\n\n  this   please'), 'Decided: approve this please', 'whitespace flattened');
});

// ---- HandoffThreads: loading the handoff from J.O.B.S's own store ------------------------------------------------------------

function threads(rig: Rig): HandoffThreads {
  return new HandoffThreads({ store: rig.store, now: () => rig.clock.t, templates: async () => rig.templates, transcripts: rig.transcripts, trace: (l) => void rig.trace.push(l) });
}

test('opening a handoff that does not exist yet creates it through the board, listed in the master, blocked, with nothing run', async () => {
  const rig = makeRig();
  const view = await threads(rig).open({ role: 'reviewer', key: 'PR-12', goal: 'acme/widget-api#12' });
  assert.equal(typeof view, 'object');
  const v = view as Exclude<typeof view, string>;
  assert.deepEqual([v.title, v.role, v.key, v.goal, v.created], ['Review - PR-12', 'reviewer', 'PR-12', 'acme/widget-api#12', true]);
  const h = rig.store.get().handoffs[0]!;
  assert.deepEqual([h.id, h.status, h.report, h.milestone, h.goal], [v.id, 'blocked', 'Opened in its own chat; nothing has run yet.', 'opened in its own chat', 'acme/widget-api#12']);
  assert.equal(rig.session.readout().inFlight, 0, 'an opened chat is not work in flight');
  assert.equal(h.chat?.title, 'Review - PR-12');
  assert.equal(h.chat?.turns, 0);
  assert.match(rig.transcripts.files.get(v.id)!, /opened in its own chat\n\n### Brief\n\nYou are the reviewer agent/);
  assert.match(v.markdown, /\*\*Review - PR-12\*\* is open in this chat: the reviewer handoff on PR-12 \(new: it is now listed in your handoffs too\)\. Status: blocked\./);
  assert.match(v.markdown, /Nothing has run on it yet\. `\/handoff` here, with no arguments, starts it/);
  assert.match(v.markdown, /what you decide or approve goes back to the @jobs chat that handed it over as one short entry/);
  assert.deepEqual(rig.store.get().links.map((l) => l.label), ['handoff reviewer PR-12']);
});

test('the same role and key reopen the same handoff, however old; a second chat is a new window onto the same entry', async () => {
  const rig = makeRig();
  const a = (await threads(rig).open({ role: 'dev-writer', key: 'ABC-101' })) as { id: string; created: boolean };
  rig.clock.t += 30 * 24 * 60 * 60_000; // a month later
  const b = (await threads(rig).open({ role: 'dev-writer', key: 'ABC-101' })) as { id: string; created: boolean };
  assert.equal(b.id, a.id);
  assert.equal(b.created, false);
  assert.equal(rig.store.get().handoffs.length, 1);
  const other = (await threads(rig).open({ role: 'po-refiner', key: 'ABC-101' })) as { id: string };
  assert.notEqual(other.id, a.id);
  assert.equal(rig.store.get().handoffs.length, 2);
});

test('an unknown id with no role to create it from is explained', async () => {
  const rig = makeRig();
  const r = await threads(rig).open({ id: 'h-nope' });
  assert.match(r as string, /No handoff h-nope is known in this window\. Open one from the cockpit, the PRs Viewer or a ticket card\./);
  assert.equal(rig.store.get().handoffs.length, 0);
});

test('the chat is bound to J.O.B.S\'s own record: the brief, the latest report and a bounded slice of the transcript, all fenced as data', async () => {
  const rig = makeRig();
  const t = threads(rig);
  const v = (await t.open({ role: 'reviewer', key: 'PR-12', goal: 'acme/widget-api#12' })) as { id: string; context: string };
  rig.transcripts.append(v.id, `\nOLD ${'o'.repeat(5000)}\nNEWEST LINE\n`);
  const again = (await t.open({ id: v.id })) as { context: string; markdown: string };
  assert.match(again.context, /^This is the dedicated chat of the reviewer handoff PR-12 \(Review - PR-12, id h-reviewer-PR-12-/);
  assert.match(again.context, /<<<HANDOFF_BRIEF\nYou are the reviewer agent[\s\S]*HANDOFF_BRIEF>>>/);
  assert.match(again.context, /Latest report \(status blocked, milestone "opened in its own chat"\):\n<<<HANDOFF_REPORT\nOpened in its own chat; nothing has run yet\.\nHANDOFF_REPORT>>>/);
  assert.match(again.context, /<<<HANDOFF_TRANSCRIPT\n\[earlier part left out\]\n/);
  assert.match(again.context, /NEWEST LINE/);
  assert.ok(!again.context.includes('OLD ooo' + 'o'.repeat(4000)), 'the oldest part is left out');
  const tail = again.context.split('<<<HANDOFF_TRANSCRIPT\n')[1]!.split('\nHANDOFF_TRANSCRIPT>>>')[0]!;
  assert.ok(tail.length <= 3000 + '[earlier part left out]\n'.length);
  setTunableSource((k) => (k === 'handoff.chatTranscriptChars' ? 0 : undefined));
  assert.doesNotMatch(((await t.open({ id: v.id })) as { context: string }).context, /HANDOFF_TRANSCRIPT/);
});

test('once something ran on the handoff, the opening reply no longer says nothing has run', async () => {
  const rig = makeRig();
  const v = (await threads(rig).open({ role: 'reviewer', key: 'PR-12', goal: 'a/b#1' })) as { id: string };
  rig.store.update((s) => void s.handoffs[0]!.milestones.push({ name: 'review drafted', at: START, note: '' }));
  const again = (await threads(rig).open({ id: v.id })) as { markdown: string };
  assert.doesNotMatch(again.markdown, /Nothing has run on it yet/);
});

// ---- inside the real chat entry point ----------------------------------------------------------------------------------------

interface Host {
  deps: ChatDeps;
  md: string[];
  buttons: string[];
  sent: ChatTurn[][];
  model: ChatModelPort;
  tools: string[];
  ask(req: { command?: string; prompt: string; history?: HistoryTurn[] }): ReturnType<typeof handleChat>;
}

function host(rig: Rig): Host {
  const md: string[] = [];
  const buttons: string[] = [];
  const sent: ChatTurn[][] = [];
  const tools: string[] = [];
  const answers: Record<string, unknown> = {
    'control/status': { stopped: false },
    'mode/get': { mode: 'dev' },
    'plan/list': { plans: [] },
    'budget/status': { requests: 0, runs: 0, inputChars: 0, outputChars: 0, breachesToday: 0, limits: { perRun: 7, perDay: 70 }, cost: 'unavailable' },
    'budget/record': { recorded: true },
  };
  const deps: ChatDeps = {
    sidecar: { request: async <T>(m: string) => (answers[m] ?? {}) as T },
    degraded: () => ({ refusalFor: () => undefined }),
    storagePath: '/store',
    trace: (l) => void rig.trace.push(l),
    tools: () => [],
    invokeTool: async (name) => {
      tools.push(name);
      return 'STATUS: done\nMILESTONE: review drafted\nSUMMARY: reviewed the pull request\nNEXT: post it';
    },
    waiting: () => 0,
    briefing: async () => undefined,
    master: rig.session,
  };
  const model: ChatModelPort = {
    id: 'sonnet-id',
    async send(turns) {
      sent.push(turns.map((t) => ({ ...t })));
      return (async function* () {
        yield { kind: 'text' as const, text: 'model answer' };
      })();
    },
  };
  const stream = { markdown: (t: string) => void md.push(t), button: (b: { command: string }) => void buttons.push(b.command), progress: () => undefined };
  return { deps, md, buttons, sent, model, tools, ask: (req) => handleChat(req, stream, deps, model) };
}

test('/open in a new chat binds it to the handoff and answers WITHOUT a model call; the master is not touched', async () => {
  const rig = makeRig();
  const h = host(rig);
  const out = await h.ask({ command: 'open', prompt: 'Review - PR-12 acme/widget-api#12', history: [] });
  assert.equal(out.kind, 'answered');
  assert.equal(h.sent.length, 0, 'no model request');
  assert.equal(rig.ask.calls.length, 0);
  assert.match(h.md.join(''), /\*\*Review - PR-12\*\* is open in this chat/);
  assert.ok(h.buttons.includes('jobs.context.show'));
  assert.match(out.handoffId ?? '', /^h-reviewer-PR-12-/, 'the reply is stamped so later turns stay on this handoff');
  const s = rig.store.get();
  assert.equal(s.handoffs.length, 1);
  assert.equal(s.turnLog.length, 0, 'the master turn log is untouched');
  assert.equal(s.injectPending, true, 'the master has not begun a turn');
  assert.equal(s.summary, undefined);
});

test('in the dedicated chat a question is answered from the handoff, not from the master state', async () => {
  const rig = makeRig();
  rig.store.noteTicket('ABC-9', 'coding'); // master state the dedicated chat must not see
  const h = host(rig);
  const first = await h.ask({ command: 'open', prompt: 'Review - PR-12 acme/widget-api#12', history: [] });
  const history: HistoryTurn[] = [{ role: 'user', text: '/open Review - PR-12 acme/widget-api#12' }, { role: 'assistant', text: h.md.join(''), handoffId: first.handoffId }];
  const out = await h.ask({ prompt: 'what did the review find?', history });
  assert.equal(out.kind, 'answered');
  assert.equal(h.sent.length, 1);
  const prompt = h.sent[0]!.map((t) => t.text ?? '').join('\n');
  assert.match(prompt, /dedicated chat of the reviewer handoff PR-12/);
  assert.match(prompt, /<<<HANDOFF_BRIEF/);
  assert.doesNotMatch(prompt, /ABC-9/, 'the master\'s tickets stay out of a dedicated chat');
  assert.equal(out.handoffId, first.handoffId);
  assert.equal(rig.store.get().handoffs[0]!.chat?.turns, 2);
});

test('a decision turn is ONE entry on the handoff, writes NO master decision (the master mirror is retired), and the base turn log stays untouched', async () => {
  const rig = makeRig();
  const h = host(rig);
  const first = await h.ask({ command: 'open', prompt: 'Review - PR-12 acme/widget-api#12', history: [] });
  const id = first.handoffId!;
  const history: HistoryTurn[] = [{ role: 'user', text: '/open Review - PR-12 acme/widget-api#12' }, { role: 'assistant', text: 'opened', handoffId: id }];
  await h.ask({ prompt: 'what files changed?', history });
  const before = rig.store.get().handoffs[0]!;
  assert.equal(before.milestones.filter((m) => m.name === 'decided in chat').length, 0, 'a question is not a decision');
  await h.ask({ prompt: 'looks good, approve it and post the review', history });
  const s = rig.store.get();
  const entry = s.handoffs[0]!;
  assert.equal(s.handoffs.length, 1, 'one entry, not a new one');
  assert.equal(entry.milestones.filter((m) => m.name === 'decided in chat').length, 1, 'exactly one milestone entry');
  assert.equal(entry.milestones.at(-1)!.note, 'Decided: looks good, approve it and post the review');
  assert.match(entry.report, /^Opened in its own chat; nothing has run yet\. Chat: Decided: looks good, approve it and post the review$/);
  assert.equal(s.decisions.length, 0, 'concludeInChat no longer mirrors the decision into the master list (2.0.0, stage U4)');
  // And the master's own record of ITS chat is exactly as it was.
  assert.deepEqual([s.turnLog.length, s.summary, s.compactions.length, s.historyLen, s.contextTokens], [0, undefined, 0, 0, 0]);
  assert.equal(s.injectPending, true);
  assert.equal(entry.chat?.turns, 3);
  // A second decision replaces the tail of the report (never stacks) and adds ONE more entry.
  await h.ask({ prompt: 'agreed, ship it', history });
  const e2 = rig.store.get().handoffs[0]!;
  assert.equal(e2.milestones.filter((m) => m.name === 'decided in chat').length, 2);
  assert.equal(e2.report, 'Opened in its own chat; nothing has run yet. Chat: Decided: agreed, ship it');
  assert.equal((e2.report.match(/ Chat: /g) ?? []).length, 1);
  assert.equal(rig.store.get().decisions.length, 0);
  // The turns are in the handoff's own transcript.
  assert.match(rig.transcripts.files.get(id)!, /chat turn\n\nPerson: looks good, approve it and post the review\n\nJ\.O\.B\.S: model answer/);
});

test('the master chat keeps working as before next to a dedicated chat: its own turns are logged, and /open there opens nothing', async () => {
  const rig = makeRig();
  const h = host(rig);
  const hist: HistoryTurn[] = [];
  const first = await h.ask({ prompt: 'hello master', history: hist });
  assert.equal(first.kind, 'answered');
  assert.equal(rig.store.get().turnLog.length, 2);
  const masterHistory: HistoryTurn[] = [{ role: 'user', text: 'hello master' }, { role: 'assistant', text: 'model answer' }];
  const open = await h.ask({ command: 'open', prompt: 'Review - PR-12', history: masterHistory });
  assert.equal(open.handoffId, undefined);
  assert.match(h.md.join(''), /`\/open` starts a NEW chat, and it only does that as the first message of a chat; this chat already has turns, so nothing was opened for "Review - PR-12"/);
  assert.ok(h.buttons.includes('jobs.openHandoff'));
  assert.equal(rig.store.get().handoffs.length, 0);
});

test('/handoff with no arguments inside the dedicated chat starts or resumes THAT handoff', async () => {
  const rig = makeRig();
  const h = host(rig);
  const first = await h.ask({ command: 'open', prompt: 'Review - PR-12 acme/widget-api#12', history: [] });
  const id = first.handoffId!;
  const history: HistoryTurn[] = [{ role: 'user', text: '/open Review - PR-12 acme/widget-api#12' }, { role: 'assistant', text: 'opened', handoffId: id }];
  await h.ask({ command: 'handoff', prompt: '', history });
  assert.deepEqual(h.tools, ['jobs_reviewDraft']);
  const s = rig.store.get();
  assert.equal(s.handoffs.length, 1, 'bound to the same entry, not a second one');
  assert.equal(s.handoffs[0]!.id, id);
  assert.equal(s.handoffs[0]!.status, 'done');
  assert.match(s.handoffs[0]!.report, /^DONE at "review drafted": reviewed the pull request/);
  // A command turn is not a decision.
  assert.equal(s.handoffs[0]!.milestones.filter((m) => m.name === 'decided in chat').length, 0);
});

test('an unknown handoff id in /open is explained and nothing is created', async () => {
  const rig = makeRig();
  const h = host(rig);
  const out = await h.ask({ command: 'open', prompt: 'h-reviewer-PR-1-zzz', history: [] });
  assert.equal(out.kind, 'refused');
  assert.match(h.md.join(''), /No handoff h-reviewer-PR-1-zzz is known in this window/);
  assert.equal(rig.store.get().handoffs.length, 0);
});

test('a master that has no handoff chats (an older window) leaves /open as a plain explanation', async () => {
  const rig = makeRig();
  const h = host(rig);
  delete (rig.session.hooks as { openThread?: unknown }).openThread;
  const bare: ChatDeps = { ...h.deps, master: { ...rig.session, begin: rig.session.begin.bind(rig.session), end: rig.session.end.bind(rig.session), describe: rig.session.describe.bind(rig.session), compactNow: rig.session.compactNow.bind(rig.session), handoff: rig.session.handoff.bind(rig.session) } as never };
  const md: string[] = [];
  const out = await handleChat({ command: 'open', prompt: 'Review - PR-12', history: [] }, { markdown: (t) => void md.push(t), button: () => undefined, progress: () => undefined }, bare, h.model);
  assert.equal(out.handoffId, undefined);
  assert.match(md.join(''), /starts a NEW chat/);
});

test('a chat turn before any master activity still works (the master logs nothing for a dedicated chat, so the first master turn injects the state)', async () => {
  const rig = makeRig();
  const h = host(rig);
  await h.ask({ command: 'open', prompt: 'Dev - ABC-101', history: [] });
  const plan = await chatTurn(rig, 'back in the master');
  assert.match(plan.context, /Open tickets and their pipeline state:/);
});

test('only what the person typed counts: the arguments of a slash command are not a decision', async () => {
  const rig = makeRig();
  const t = threads(rig);
  const v = (await t.open({ role: 'reviewer', key: 'PR-12', goal: 'a/b#1' })) as { id: string };
  t.end(v.id, { prompt: 'approve it', command: 'status', answer: 'status text' });
  assert.equal(rig.store.get().handoffs[0]!.milestones.filter((m) => m.name === 'decided in chat').length, 0);
  assert.equal(rig.store.get().decisions.length, 0);
  assert.equal(rig.store.get().handoffs[0]!.chat?.turns, 1, 'the turn is still counted and written to the transcript');
  t.end(v.id, { prompt: 'approve it', answer: 'ok' });
  assert.equal(rig.store.get().handoffs[0]!.milestones.filter((m) => m.name === 'decided in chat').length, 1);
});

test('a dedicated chat turn for a handoff that no longer exists changes nothing and does not throw', () => {
  const rig = makeRig();
  assert.doesNotThrow(() => threads(rig).end('h-gone', { prompt: 'approve it', answer: 'x' }));
  assert.equal(rig.store.get().decisions.length, 0);
});
