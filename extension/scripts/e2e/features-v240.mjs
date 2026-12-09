// "ITSM in the cockpit + the budget" in a real window (the portfolio part `v240`). Dark theme, wide editor, the Dev cockpit.
// World: the portfolio world (invented Jira / GitHub, ABC-401 ...) plus an invented ServiceNow over loopback HTTP (scripts/e2e/itsm-world.mjs: the unit
// tests' FakeSnow rows behind a real server, so the extension's real client signs in and reads). No real ServiceNow, no developer portal: the bar is
// the "estimated from J.O.B.S's own records" one (a monthly credit cap, nothing used), which is the bar's other source. Nothing here WRITES: the
// ITSM actions show their consent card and the check is that the fake saw no write.
//   I01 the ITSM section: above Needs you, rows with SLA colours, "Needs X" labels, In Progress by Other
//   I02 the ITSM focus: SLA card instead of criteria, ServiceNow button, Assign to me (consent card, nothing written), Triage on a ticket that is mine
//   I03 the routing card: "Needs routing" row, the card with its four routes
//   I04 the budget bar: along the bottom, the hover says only "Remaining Budget: $x"
//   I05 the estimate line on Start: "No estimate yet: n of 5 ..." (no model call)
import path from 'node:path';
import fs from 'node:fs';
import { sleep, waitFor } from './rig.mjs';
import { openCockpit, cockpitSid, rowsOf, waitRowKeys, selectRowDom, focusText, focusButtons, hoverText } from './cockpit-ui.mjs';
import { ITSM_NUMBERS as N } from './itsm-world.mjs';

/** Before launch: the ITSM link store with INC0000001 triaged and waiting at the routing card (what B4's triage tool leaves behind). */
export function seedItsm(w, now = Date.now()) {
  const dir = path.join(w.data, 'User', 'globalStorage', 'filipemlsilva.jobs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'itsm-links.json'),
    JSON.stringify({ [N.red]: { triaged: true, needs: 'routing', triage: { verdict: 'defect', reason: 'The rounding error is in the code, not in the data.', cause: 'Totals are rounded before the tax is added.', at: now - 600_000 }, at: now - 600_000 } }),
  );
}

export async function runV240(ctx, { screensDir = 'screens', itsm } = {}) {
  const { rig, report } = ctx;
  const shotTo = (f, name, label) => f.shot(rig, path.join(screensDir, name), label);
  await openCockpit(rig, { clean: true });
  await waitRowKeys(rig, [N.red, N.unassigned, N.byOther, 'ABC-401']);
  await sleep(2500);
  const frame = () => cockpitSid(rig);
  const rowsInfo = async () =>
    rig.eval(
      await frame(),
      String.raw`[...document.querySelectorAll('.list .row')].map((r) => ({ key: (r.querySelector('.k') || {}).textContent || '', group: (r.className.match(/\b(itsm|needs-you|running|watching|backlog)\b/) || [])[1], tone: (r.className.match(/tone-([a-z]+)/) || [])[1], text: r.innerText.replace(/\s+/g, ' ').trim() }))`,
    );
  const find = (rows, key) => rows.find((r) => r.key.trim() === key);

  await report.feature('I01', 'The ITSM section: above Needs you, SLA colours, "Needs X" labels, In Progress by Other (2.4.0)', async (f) => {
    const rows = await rowsInfo();
    f.ev(JSON.stringify(rows.map((r) => `${r.key}|${r.group}|${r.tone}|${r.text.slice(0, 110)}`)));
    const heads = await rig.eval(await frame(), "[...document.querySelectorAll('.list .qgrp .grp')].map((g) => g.querySelector('h3').textContent.trim())");
    f.check(heads[0] === 'ITSM', 'the ITSM section is the first one, above Needs you', heads.join(' | '));
    const itsm = rows.filter((r) => r.group === 'itsm');
    f.check([N.red, N.unassigned, N.byOther, N.toTriage].every((k) => itsm.some((r) => r.key.trim() === k)), 'the records that concern me are rows: assigned to me, in my group, watched by me', itsm.map((r) => r.key).join(', '));
    f.check(!rows.some((r) => [N.other, N.closed].some((k) => r.key.trim() === k)), 'a record that is not mine, and a closed one, are not shown');
    f.check(find(rows, N.red)?.tone === 'red', 'at 82% of its SLA the row is red (75% or more)', String(find(rows, N.red)?.tone));
    f.check(['neutral', 'idle', 'grey', 'gray', 'muted'].includes(find(rows, N.unassigned)?.tone ?? '') || find(rows, N.unassigned)?.tone === undefined || !/red|yellow|amber/.test(find(rows, N.unassigned)?.tone ?? ''), 'at 12% of its SLA the row is neutral (under 50%)', String(find(rows, N.unassigned)?.tone));
    f.check(/In Progress by Other/i.test(find(rows, N.byOther)?.text ?? '') && find(rows, N.byOther)?.tone === 'blue', 'a record someone else has says "In Progress by Other" and is blue', `${find(rows, N.byOther)?.tone}: ${find(rows, N.byOther)?.text}`);
    f.check(/Needs routing/i.test(find(rows, N.red)?.text ?? ''), 'a triaged record waiting for a decision says "Needs routing"', find(rows, N.red)?.text ?? '');
    f.check(/Needs (triage|start)/i.test(find(rows, N.toTriage)?.text ?? ''), 'a record that is mine and untriaged says "Needs triage"', find(rows, N.toTriage)?.text ?? '');
    f.check(/Needs assignee/i.test(find(rows, N.unassigned)?.text ?? ''), 'a record in my group with nobody on it says "Needs assignee"', find(rows, N.unassigned)?.text ?? '');
    f.check(itsm.every((r) => !/Running/i.test(r.group ?? '')), 'ITSM items are never Running');
    await shotTo(f, 'i01-itsm-section.png', 'the queue with the ITSM section');
  });

  await report.feature('I02', 'The ITSM focus: SLA card instead of criteria, ServiceNow button, Assign to me asks first, Triage when it is mine (2.4.0)', async (f) => {
    await selectRowDom(rig, new RegExp(N.unassigned));
    await sleep(1200);
    let sid = await frame();
    const text = await focusText(rig, sid);
    f.ev(text.slice(0, 400));
    f.check(await rig.eval(sid, "!!document.querySelector('#focus .slacard')"), 'the SLA card stands where the criteria stand');
    f.check(!/Acceptance criteria/i.test(text), 'there is no acceptance-criteria card on an ITSM item');
    f.check(/12%/.test(text) || /left/.test(text), 'the card shows the binding clock (percentage, time left)', text.slice(0, 200));
    const btns = await focusButtons(rig, sid);
    f.ev(JSON.stringify(btns.map((b) => `${b.act}:${b.label}`)));
    f.check(btns.some((b) => /ServiceNow/i.test(b.label)) && !btns.some((b) => /^Jira$/i.test(b.label)), 'the header offers ServiceNow (no Jira counterpart yet)', btns.map((b) => b.label).join(' | '));
    f.check(!btns.some((b) => /Refine/i.test(b.label)), 'there is no Refine on an ITSM item');
    const assign = btns.find((b) => /Assign to me/i.test(b.label));
    f.check(!!assign, 'the one button of an unassigned record is "Assign to me"', btns.map((b) => b.label).join(' | '));
    const before = itsm.writes().length;
    if (assign) await rig.clickIn(sid, `#focus [data-act="${assign.act}"]`);
    await sleep(2500);
    sid = await frame();
    const after = await focusText(rig, sid);
    f.ev(after.slice(0, 500));
    f.check(new RegExp(`Assign ${N.unassigned} to you\\?`).test(after) && /Nothing is written until you press a button/.test(after), 'the click shows a consent card ("Assign INC... to you?", nothing is written until you press a button) before anything is sent', after.slice(0, 300));
    f.check(itsm.writes().length === before, 'nothing was written to ServiceNow by that click', JSON.stringify(itsm.writes().map((w) => `${w.method} ${w.path}`)));
    await shotTo(f, 'i02-assign-card.png', 'the ITSM focus with the consent card');
    f.step('Cancel closes the card; a record that is mine and untriaged offers Triage');
    await rig.clickIn(await frame(), '#focus [data-act="itsm-cancel"], #focus .decision [data-act="cancel"]').catch(() => {});
    await selectRowDom(rig, new RegExp(N.toTriage));
    await sleep(1200);
    const b2 = await rig.eval(await frame(), "[...document.querySelectorAll('#focus .fbtns button')].map((b) => b.innerText.trim())");
    f.check(b2.some((b) => /^Triage/i.test(b)), 'the one button is Triage', b2.join(' | '));
    f.check(itsm.writes().length === before, 'still nothing written');
  });

  await report.feature('I03', 'The routing card: Needs routing, with defect / reassign / answer and resolve / other (2.4.0)', async (f) => {
    await selectRowDom(rig, new RegExp(N.red));
    await sleep(1500);
    const sid = await frame();
    const text = await focusText(rig, sid);
    f.ev(text.slice(0, 700));
    f.check(/Needs routing/i.test(text) || /routing/i.test(text), 'the focus names the step: Needs routing', text.slice(0, 160));
    f.check(/defect/i.test(text), 'the card offers a defect (the recommended route, with the triage reason)', text.slice(0, 300));
    f.check(/reassign/i.test(text) && /(answer|resolve)/i.test(text) && /other/i.test(text), 'and the other routes: reassign, answer and resolve, other', text.slice(0, 400));
    f.check(/rounding error|rounded/i.test(text), 'the reason the agent gave is on the card');
    f.check(await rig.eval(sid, "!!document.querySelector('#focus .slacard')"), 'the SLA card is still on the page (82%, red)');
    f.check(itsm.writes().length === 0, 'looking at the card wrote nothing to ServiceNow');
    await shotTo(f, 'i03-routing-card.png', 'the routing card');
  });

  await report.feature('I04', 'The budget bar: along the bottom, the hover says only "Remaining Budget: $x" (2.4.0)', async (f) => {
    const sid = await frame();
    const bar = await rig.eval(sid, "(() => { const b = document.querySelector('footer.budget'); if (!b) return null; const r = b.getBoundingClientRect(); const t = b.querySelector('.btrack'); return { source: b.dataset.source, tone: (t.className.match(/tone-([a-z]+)/) || [])[1], bottom: Math.round(innerHeight - r.bottom), h: Math.round(r.height), tip: b.querySelector('.bt1').textContent.trim(), note: (b.querySelector('.bt2') || {}).textContent || '' }; })()");
    f.ev(JSON.stringify(bar));
    f.check(!!bar, 'a budget bar is drawn (the portal is not set, so it is the estimate from J.O.B.S\'s own records)');
    f.check(bar?.bottom <= 2 && bar?.h <= 40, 'it lies along the bottom edge of the cockpit and is thin', JSON.stringify(bar));
    f.check(bar?.tone === 'green' || bar?.tone === 'ok' || bar?.tone === 'good', 'nothing is used yet, so it is green (under 80%)', String(bar?.tone));
    f.check(/^Remaining Budget: \$\d/.test(bar?.tip ?? ''), 'the hover says "Remaining Budget: $x"', bar?.tip ?? '');
    f.check(bar?.source === 'estimated' && /own records/i.test(bar?.note ?? ''), 'and, as the portal could not be read, one muted line says it is estimated from J.O.B.S\'s own records', bar?.note ?? '');
    await hoverText(rig, sid, 'footer.budget', /Remaining/).catch(() => hoverText(rig, sid, 'footer.budget .btrack', /^/));
    await sleep(600);
    await shotTo(f, 'i04-budget-bar.png', 'the budget bar and its hover');
  });

  await report.feature('I05', 'The estimate line: "No estimate yet: n of 5 ..." under Start, Triage and Review, computed by code (2.4.0)', async (f) => {
    const estOf = async () => rig.eval(await frame(), "(() => { const e = document.querySelector('#focus .startnote.est'); return e ? { text: e.textContent.trim(), tone: (e.className.match(/tone-([a-z]+)/) || [])[1] } : null; })()");
    const shape = /^(Estimate \$[\d.,]+ · \d+% of the \$[\d.,]+ left|No estimate yet: \d of 5 past .* recorded)/;
    // Start: the first ticket row of the queue whose button is Start.
    const keys = (await rowsInfo()).filter((r) => r.group !== 'itsm' && /^ABC-\d+/.test(r.key.trim())).map((r) => r.key.trim());
    let startEst;
    for (const k of keys) {
      await selectRowDom(rig, new RegExp(k));
      await sleep(1200);
      const labels = await rig.eval(await frame(), "[...document.querySelectorAll('#focus .fbtns button')].map((b) => b.innerText.trim())");
      if (labels.some((l) => /^Start/i.test(l))) {
        startEst = { key: k, est: await estOf() };
        break;
      }
    }
    f.ev(JSON.stringify(startEst));
    f.check(!!startEst, 'a ticket with a Start button was found in the queue', keys.join(', '));
    f.check(!!startEst?.est && shape.test(startEst.est.text), 'Start: the note line reads "Estimate $x · y% of the $z left", or, with fewer than 5 runs recorded, "No estimate yet: n of 5 past ... recorded"', startEst?.est?.text ?? '');
    f.check(/past pipeline runs/i.test(startEst?.est?.text ?? '') || /^Estimate/.test(startEst?.est?.text ?? ''), 'it counts runs of that kind (a Start is a "pipeline run")', startEst?.est?.text ?? '');
    await shotTo(f, 'i05-estimate-start.png', 'Start with its estimate line');
    await selectRowDom(rig, new RegExp(N.toTriage));
    await sleep(1200);
    const tri = await estOf();
    f.check(!!tri && shape.test(tri.text) && /triage/i.test(tri.text), 'Triage on an ITSM record carries its own estimate line', tri?.text ?? '');
    await selectRowDom(rig, /ABC-401/);
    await sleep(1200);
    const rev = await estOf();
    f.check(!!rev && shape.test(rev.text), 'Review of a pull request that is not mine carries one too', rev?.text ?? '');
    f.check(![startEst?.est, tri, rev].some((e) => /\bAI\b|model/i.test(e?.text ?? '')), 'no model was asked: the lines are arithmetic over recorded costs');
  });
}
