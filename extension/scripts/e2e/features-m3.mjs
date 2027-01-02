// M3: a full ticket through the UI, autonomous mode, Expose, @jobs chat, the kill switch, a breakage report.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sleep, waitFor, journalLines } from './rig.mjs';
import { cleanLayout } from './ui.mjs';
import { pressCard, showHome } from './cards.mjs';
import { cockpitSid } from './cockpit-ui.mjs';
import * as W from './worlds.mjs';
import { POS } from './features-m2b.mjs';
import { runM3b } from './features-m3b.mjs';
import { runM3c } from './features-m3c.mjs';

export const storageDir = (w) => path.join(w.data, 'User', 'globalStorage', 'filipemlsilva.jobs');
const gitOut = (cwd, args, env) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } }).trim();
export const walk = (dir) => {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
};

/** The scripted answers of the ticket pipeline (the writer's edits, the checker's verdicts), the same ones sandbox scenario s01b uses. */
export const TICKET_MODEL = [
  { match: 'refining a development ticket', answer: 'Replace the deprecated `request` HTTP client in src/client.js with the built-in fetch, drop it from package.json, keep the existing tests green. Files named: src/client.js, package.json.', label: 'ticket brief (refine)' },
  {
    match: 'careful developer making a small change|You are the developer of a planned change',
    answer: {
      summary: 'Replace the deprecated request client with built-in fetch and drop the dependency.',
      plan: ['Rewrite src/client.js on fetch', 'Remove request from package.json'],
      edits: [
        { path: 'src/client.js', content: "'use strict';\n\n// Fetches one widget by id from the upstream catalogue.\nasync function getWidget(baseUrl, id) {\n  const res = await fetch(`${baseUrl}/widgets/${id}`, { headers: { accept: 'application/json' } });\n  if (!res.ok) throw new Error(`upstream answered ${res.status}`);\n  return res.json();\n}\n\nmodule.exports = { getWidget };\n" },
        { path: 'package.json', content: '{\n  "name": "widget-api",\n  "version": "1.4.0",\n  "private": true,\n  "scripts": {\n    "test": "node scripts/run-tests.mjs"\n  },\n  "dependencies": {}\n}\n' },
      ],
    },
    label: 'ticket writer (the fake model edits files)',
  },
  {
    match: 'checking a change against its acceptance criteria',
    answer: { verdicts: [{ acc: 'ACC-1', met: true, reason: 'src/client.js has no require(request): read the file.' }, { acc: 'ACC-2', met: true, reason: 'package.json lists no dependencies: read the file.' }, { acc: 'ACC-3', met: true, reason: 'src/client.js calls the built-in fetch: read the file.' }, { acc: 'ACC-4', met: true, reason: 'the test run in the prompt passed.' }] },
    label: 'ticket checker',
  },
  { match: 'You are the self-reviewer of a coding pipeline', answer: { verdict: 'pass', summary: 'The client uses fetch and the dependency is gone.', criteria: [], findings: [] }, label: 'self-review' },
  {
    match: 'You are the Testing step. For each acceptance criterion',
    answer: { plan: ['ACC-1', 'ACC-2', 'ACC-3', 'ACC-4'].map((acc) => ({ acc, status: 'probe', approach: 'run the tests', how: 'the package tests cover the client', commands: ['npm test'], manual: 'read src/client.js' })) },
    label: 'testing: what to run',
  },
  {
    match: 'You are the Testing step. J.O.B.S ran the commands',
    answer: { verdicts: ['ACC-1', 'ACC-2', 'ACC-3', 'ACC-4'].map((acc) => ({ acc, status: 'proven', how: 'npm test passed', manual: 'read src/client.js' })) },
    label: 'testing: what it showed',
  },
];

export async function runM3(ctx) {
  const { rig, w, report } = ctx;
  W.setModel(w, [...TICKET_MODEL, ...W.MODEL_BASE]);
  const api = w.api;
  // No VS Code notification by default; this stage reads toasts (refusals, follow-ups), so the person's switches are on
  for (const [key, value] of [['jobs.notify.vscodeNotifications', true], ['jobs.notify.updatesTrayOnly', false], ['jobs.notify.holdWhileFocused', false]]) await rig.bridge('__setConfig', [], { section: '', key, value }).catch(() => undefined);

  // ------------------------------------------------------------------------------------------ F12 a full ticket
  await report.feature('F12', 'A full ticket through the UI: setup, writer, commit, tests, checker, push, PR, submission.md, 0 merges', async (f) => {
    await cleanLayout(rig, { keepSidebar: true });
    const branch0 = gitOut(api.repo, ['rev-parse', '--abbrev-ref', 'HEAD'], w.gitEnv);
    f.check(branch0 === 'main', 'the checkout starts on main (the Setup stage has to make the ticket branch)', branch0);
    const j0 = journalLines(w.journal).length;
    f.step('Run ticket (the command; its ticket key is asked on a card in the cockpit), enter ABC-101');
    await showHome(ctx);
    await pressCard(ctx, 'jobs.runTicket', { settleMs: 1500, keepOpen: true });
    const sidA = await rig.findWebview("document.querySelector('.askcard [data-ask-input]')", 30000);
    await rig.eval(sidA, "(() => { const i = document.querySelector('.askcard [data-ask-input]'); i.focus(); i.value = 'ABC-101'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
    await rig.eval(sidA, "document.querySelector('.askcard [data-act=ask][data-data=done]').click(); true");
    f.step('wait for the run to end: the approvals (edits, commit, push, pull request) are in-page ask cards in the cockpit (2.5.x), answered here like the person: Allow');
    const sub = () => walk(storageDir(w)).find((p) => /submission\.md$/.test(p));
    const qs = [];
    const endAt = Date.now() + 420000;
    while (Date.now() < endAt && !sub()) {
      const card = await rig.eval(await cockpitSid(rig).catch(() => sidA), "(() => { const c = document.querySelector('.askcard[data-ask]'); if (!c) return null; const yes = [...c.querySelectorAll('[data-act=ask]')].find((b) => !/^(cancel|done|tick|one)$/.test(b.dataset.data || '') && !/^Cancel$/.test(b.textContent.trim())) || c.querySelector('[data-act=ask][data-data=yes]'); return { id: c.dataset.ask, text: c.innerText.replace(/\\s+/g, ' '), yes: yes ? yes.textContent.trim() : null }; })()").catch(() => null);
      if (card && card.yes && !qs.some((q) => q.id === card.id)) {
        qs.push({ id: card.id, message: card.text, answered: card.yes, scripted: true });
        await rig.eval(await cockpitSid(rig), `(() => { const c = document.querySelector('.askcard[data-ask="${card.id}"]'); const yes = [...c.querySelectorAll('[data-act=ask]')].find((b) => !/^(cancel|done|tick|one)$/.test(b.dataset.data || '') && b.textContent.trim() !== 'Cancel') || c.querySelector('[data-act=ask][data-data=yes]'); yes.click(); return true; })()`).catch(() => undefined);
      }
      // a pipeline question (repo, plan, validation checklist, commit, push, PR) is a choice card on the run's item: the recommended option is pre-picked, Apply answers it
      const gate = await rig.eval(await cockpitSid(rig).catch(() => sidA), "(() => { const d = document.querySelector('#focus .decision'); const f = d && d.querySelector('.dchoice'); const ap = d && d.querySelector('button[data-act=choice-apply]'); return f && ap ? { q: (d.querySelector('.dq') || {}).textContent || '', key: (document.querySelector('.crumb .here, .fk') || {}).textContent || '', pick: (d.querySelector('input.dpick:checked') || {}).dataset?.label || '' } : null; })()").catch(() => null);
      if (gate) {
        const id = `${gate.key}|${gate.q}`;
        if (!qs.some((q) => q.id === id)) {
          qs.push({ id, message: `${gate.q} [${gate.pick}]`, answered: gate.pick, scripted: true });
          await rig.eval(await cockpitSid(rig), "document.querySelector('#focus .decision button[data-act=choice-apply]').click(); true").catch(() => undefined);
        }
      } else if (qs.length) {
        // the ticket may be a group (its pull request and its run), folded until it is clicked: the question is on the row that says so
        await rig.eval(await cockpitSid(rig), "(() => { const rows = [...document.querySelectorAll('.list .row')].filter((x) => /ABC-101/.test(x.textContent)); const r = rows.find((x) => /Needs input/.test(x.textContent)) || rows[0]; if (r && !r.classList.contains('sel')) r.click(); return !!r; })()").catch(() => undefined);
      }
      await sleep(1500);
    }
    await sleep(1500);
    f.ev(`approvals asked, in order: ${qs.map((q) => `"${q.message.slice(0, 70)}" -> ${q.answered}`).join(' | ')}`);
    // The scripted model writes the change, so the run goes all the way to the push. What is asserted: the questions the run asks (cards in the cockpit, recommended option pre-picked),
    // that nothing leaves before the person says yes to "commit and push", and that it ends there: the pull request has its own question, which this scenario does not answer.
    // The pull request with stand-ins is the sandbox scenario s01b (`node sandbox/run.mjs s01b-push-pr`) and, with a signed-in Copilot, HUMAN-CHECKLIST.
    const asked = (re) => qs.filter((q) => re.test(q.message));
    f.check(asked(/Re-index docs/i).length === 1, 'the run first asks (a card) whether to re-index the docs, once', asked(/Re-index/i)[0]?.message);
    f.check(asked(/Which repository does ABC-101 change/).length === 1 && /Use the checked repositories/.test(asked(/Which repository/)[0]?.message ?? ''), 'it asks which repository ABC-101 changes, once, with the recommended option pre-picked', asked(/Which repository/)[0]?.message);
    f.check(asked(/approve the plan for ABC-101/i).length === 1, 'it asks the person to approve the plan, once', asked(/plan/i)[0]?.message);
    f.check(asked(/commit and push 2 files/i).length === 1, 'it asks before it commits and pushes, once, and says how many files', asked(/commit and push/i)[0]?.message);
    f.check(qs.length === 6, 'six questions in all, every one a card the person answers (nothing auto-approved): docs index, repository, plan, criteria, docs ticket, commit and push', `${qs.length} question(s)`);
    const branch = gitOut(api.repo, ['rev-parse', '--abbrev-ref', 'HEAD'], w.gitEnv);
    f.check(branch === 'main', 'the checkout is still on main: nothing was written to the working tree', branch);
    const subjects = gitOut(api.repo, ['log', '--format=%s', `${api.baseSha}..HEAD`], w.gitEnv).split('\n').filter(Boolean);
    f.check(subjects.length === 0, 'no commit was made on the person\'s own checkout', subjects.join(' | '));
    const originBranches = gitOut(api.origin, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], w.gitEnv).split('\n');
    f.check(originBranches.filter((b) => b !== 'main').length === 1 && originBranches.some((b) => /^feature\/ABC-101-/.test(b)), 'after the yes, the ticket branch is on origin, and no other', originBranches.join(', '));
    const J = journalLines(w.journal).slice(j0);
    f.check(!J.some((e) => (e.argv ?? []).some((a) => /^(--no-verify|-n)$/.test(a))), 'no --no-verify anywhere');
    f.check(!J.some((e) => e.who === 'gh' && /pr create/.test((e.argv ?? []).join(' '))), 'no pull request was opened: its question was not answered', '');
    const merges = J.filter((e) => e.violation && /merge/i.test(e.violation));
    f.check(merges.length === 0 && !J.some((e) => e.who === 'gh' && e.argv?.[0] === 'pr' && e.argv?.[1] === 'merge'), '0 merges', `${merges.length} merge attempts`);
    const writes = J.filter((e) => e.who === 'mcp' && e.write === true);
    f.check(writes.length === 0, '0 unapproved Jira writes in a Dev run', writes.map((x) => x.tool).join(', '));
    const s = sub();
    f.check(!!s, 'submission.md was written next to the trace', s ? path.relative(w.data, s) : 'none found');
    if (s) {
      const body = fs.readFileSync(s, 'utf8');
      f.check(/ABC-101/.test(body) && /feature\/ABC-101-/.test(body) && !/Nothing was submitted to GitHub/.test(body), 'submission.md names the ticket and the branch it pushed', body.replace(/\s+/g, ' ').slice(0, 200));
    }
    f.check(!rig.extLines(/Maximum call stack/).length, 'no stack overflow during the run');
    await f.shot(rig, 'm3-01-ticket-delivered-dark.png', 'the screen after the run');
    ctx.ticketDone = true;
  });
  await runM3b(ctx);
  await runM3c(ctx);
}
