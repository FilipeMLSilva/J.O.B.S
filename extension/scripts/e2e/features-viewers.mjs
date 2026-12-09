// The Refresh button and the live filter of the PRs Viewer and the Ticket Viewer, as steps of F09 and F10 (same open panel).
// Refresh: one click, one fresh fetch in the stand-in journal (conditional requests answer 304), and "Last updated" moves.
// Filter: typed live (150 ms debounce, no re-fetch), `A || B`, a regex, a key typo with a clickable suggestion, a related
// (semantic) result with its label and relevance bar, and Esc clears.
import { sleep, waitFor, journalLines } from './rig.mjs';
import { typeInto } from './ui.mjs';

const UPDATED = "document.querySelector('[data-updated]').textContent.replace(/\\s+/g, ' ').trim()";
const VISIBLE = "[...document.querySelectorAll('[data-fid]')].filter((r) => !r.hidden && r.closest('[hidden]') === null).map((r) => r.getAttribute('data-fid'))";
const COUNT = "document.querySelector('[data-filter-count]').textContent.trim()";
const gh = (w, since) => journalLines(w.journal).slice(since).filter((e) => e.who === 'gh');

/** Press Refresh once and check what it cost. `kind` is 'prs' or 'tickets'. */
export async function refreshSteps(ctx, f, sid, kind) {
  const { rig, w } = ctx;
  f.step(`${kind}: press Refresh once`);
  const before = await rig.eval(sid, UPDATED);
  f.check(/^Last updated \d\d:\d\d:\d\d/.test(before), 'the header shows a "Last updated" time', before);
  const rowsBefore = await rig.eval(sid, VISIBLE);
  const j0 = journalLines(w.journal).length;
  await sleep(1300); // so the clock shows a different second
  await rig.clickIn(sid, '[data-refresh]');
  const after = await waitFor(async () => {
    const t = await rig.eval(sid, UPDATED);
    return /^Last updated \d\d:\d\d:\d\d/.test(t) && t !== before ? t : null;
  }, `${kind}: the "Last updated" time to change`, 60000, 400);
  f.check(after !== before, 'the "Last updated" time changed after Refresh', `${before} -> ${after}`);
  const btn = await rig.eval(sid, "(() => { const b = document.querySelector('[data-refresh]'); return { disabled: b.disabled, spin: !b.querySelector('.spin').hidden }; })()");
  f.check(btn.disabled === false && btn.spin === false, 'when it ends the button is enabled again and the spinner is gone', JSON.stringify(btn));
  const fresh = journalLines(w.journal).slice(j0);
  if (kind === 'prs') {
    const polls = fresh.filter((e) => e.who === 'gh' && /api .*notifications/.test((e.argv ?? []).join(' ')));
    f.check(polls.length === 1, 'the stand-in journal shows exactly one fresh notifications poll', `${polls.length}`);
    const free = fresh.filter((e) => e.who === 'gh' && e.status === 304);
    f.check(free.length >= 1, 'unchanged reads were sent as conditional requests and answered 304 (free)', `${free.length} x 304 of ${fresh.filter((e) => e.who === 'gh').length} gh calls`);
  } else {
    const reads = fresh.filter((e) => e.who === 'mcp');
    f.check(reads.length >= 1, 'the stand-in journal shows a fresh read of the Jira board', reads.map((e) => e.tool).join(', '));
    f.check(!reads.some((e) => e.write), 'Refresh wrote nothing to Jira');
  }
  const rowsAfter = await rig.eval(sid, VISIBLE);
  f.check(JSON.stringify(rowsAfter) === JSON.stringify(rowsBefore), 'nothing changed on the page: the same rows', `${rowsAfter.length} rows`);
  const errs = await rig.eval(sid, "[...document.querySelectorAll('.fail')].filter((e) => !e.hidden && e.textContent.trim()).map((e) => e.textContent.trim())");
  f.check(errs.length === 0, 'no failure is shown', errs.join(' | '));
  return fresh.length;
}

async function type(rig, sid, text) {
  await typeInto(rig, sid, '[data-filter-input]', text);
}

/** `cases` names the keys and queries that fit this viewer's world. */
export async function filterSteps(ctx, f, sid, cases) {
  const { rig, w } = ctx;
  const total = (await rig.eval(sid, "document.querySelectorAll('[data-fid]').length"));
  const label = (ids) => ids.map((i) => i.split('#').pop()).sort().join(', ');
  const wantIds = (ids) => async () => {
    const v = await rig.eval(sid, VISIBLE);
    return JSON.stringify(v.map((x) => x).sort()) === JSON.stringify([...ids].sort()) ? v : null;
  };
  const j0 = journalLines(w.journal).length;

  f.step(`filter: type ${cases.or.query}`);
  await type(rig, sid, cases.or.query);
  await waitFor(wantIds(cases.or.ids), `exactly ${label(cases.or.ids)} to show`, 20000, 250);
  f.check(true, `${cases.or.query} shows exactly ${cases.or.ids.length} rows`, label(cases.or.ids));
  const c1 = await rig.eval(sid, COUNT);
  f.check(c1 === `${cases.or.ids.length} of ${total}`, 'the count reads "N of M"', c1);
  f.check(journalLines(w.journal).length === j0, 'typing re-fetched nothing (the stand-in journal did not move)');

  f.step(`filter: a regex, ${cases.regex.query}`);
  await type(rig, sid, cases.regex.query);
  await waitFor(wantIds(cases.regex.ids), `the regex to show ${label(cases.regex.ids)}`, 20000, 250);
  f.check(true, 'a /regex/ filters live', label(cases.regex.ids));
  await type(rig, sid, '/(/');
  const bad = await waitFor(async () => {
    const t = await rig.eval(sid, "(() => { const e = document.querySelector('[data-filter-error]'); return e && !e.hidden ? e.textContent : ''; })()");
    return /Invalid regex/.test(t) ? t : null;
  }, 'the invalid-regex message', 15000, 250);
  f.check(true, 'an invalid regex is shown inline, never thrown', bad);
  f.check((await rig.eval(sid, VISIBLE)).length === total, 'and it hides nothing');

  f.step(`filter: a key typo, ${cases.typo.query}, then click the suggestion`);
  await type(rig, sid, cases.typo.query);
  const sug = await waitFor(() => rig.eval(sid, `(() => { const b = document.querySelector('[data-suggest-q="${cases.typo.suggest}"]'); return b && !b.closest('[hidden]') ? b.textContent : null; })()`), `the suggestion ${cases.typo.suggest}`, 20000, 250);
  f.check((await rig.eval(sid, VISIBLE)).length === 0, 'the typo matches nothing exactly', cases.typo.query);
  f.check(sug === cases.typo.suggest, `"Did you mean" offers ${cases.typo.suggest}`, sug);
  await rig.clickIn(sid, `[data-suggest-q="${cases.typo.suggest}"]`);
  await waitFor(wantIds(cases.typo.ids), `the suggestion to show ${label(cases.typo.ids)}`, 20000, 250);
  f.check((await rig.eval(sid, "document.querySelector('[data-filter-input]').value")) === cases.typo.suggest, 'a click applied the suggested query', cases.typo.suggest);

  f.step(`filter: nothing matches exactly, ${cases.related.query}: related items`);
  await type(rig, sid, cases.related.query);
  // The label arrives with the host's answer; the rows of the earlier query may still be on screen until it does.
  const lab = await waitFor(async () => {
    const t = await rig.eval(sid, "(() => { const e = document.querySelector('[data-suggest-label]'); return e ? e.textContent : ''; })()");
    const v = await rig.eval(sid, VISIBLE);
    return /No exact matches/.test(t) && cases.related.ids.every((i) => v.includes(i)) ? t : null;
  }, `the related ${label(cases.related.ids)} to show under the related label`, 20000, 250).catch(() => rig.eval(sid, "(document.querySelector('[data-suggest-label]') || {}).textContent || ''"));
  f.check(/No exact matches: showing related \(semantic\)/.test(lab), 'the page says "No exact matches: showing related (semantic)"', lab);
  const bar = await rig.eval(sid, `[...document.querySelectorAll('[data-rel]')].filter((b) => !b.hidden && b.closest('[data-fid]') && !b.closest('[hidden]')).length`);
  f.check(bar >= 1, 'each related row carries a relevance bar', `${bar} bar(s)`);

  f.step('filter: Esc clears it');
  await rig.eval(sid, "(() => { const i = document.querySelector('[data-filter-input]'); i.focus(); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true; })()");
  await waitFor(async () => ((await rig.eval(sid, VISIBLE)).length === total ? true : null), 'every row to come back', 20000, 250);
  f.check((await rig.eval(sid, "document.querySelector('[data-filter-input]').value")) === '', 'Esc empties the box and shows every row', `${total} rows`);
  f.check((await rig.eval(sid, COUNT)) === `${total}`, 'the count is the total again');
}
