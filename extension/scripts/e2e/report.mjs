// The E2E's feature runner and report. Every feature is a function that records steps and evidence; a thrown error or a failed
// check makes it FAIL, `skip(reason)` makes it SKIP. Nothing is ever weakened to get green: a FAIL is a finding.
import fs from 'node:fs';
import path from 'node:path';

/** What a check was given as evidence, as text: an object is JSON, never "[object Object]". */
const show = (v) => (typeof v === 'string' ? v : v === undefined ? '' : (() => { try { return JSON.stringify(v); } catch { return String(v); } })());

/**
 * The Evidence cell of a feature row. A PASS shows the first few things it saw. A FAIL (P2, 2026-10-16) shows EVERYTHING it captured:
 * each failed check with its values, then every evidence line in order, so a failing run can be read without re-running it.
 */
export function evidenceCell(row) {
  if (row.status === 'SKIP') return `skipped: ${row.skipReason}`;
  const fails = row.fails.map((x) => `FAIL: ${x}`);
  if (row.status === 'FAIL') return [...fails, ...row.evidence].join('; ').slice(0, 4000);
  return [...fails, ...row.evidence.slice(0, 6)].join('; ').slice(0, 900);
}

export class Report {
  constructor(outDir) {
    this.outDir = outDir;
    this.rows = [];
    this.bugs = [];
    this.notes = [];
    this.started = Date.now();
    this.shots = [];
    this.matrix = new Map();
  }
  /** One row of the command matrix: every CATALOGUE command, executed at least once (pass, fail or skip with a reason). */
  cmd(id, status, how, note = '') {
    const prev = this.matrix.get(id);
    // A PASS is never overwritten by a later SKIP; a FAIL always shows.
    if (prev && prev.status === 'PASS' && status === 'SKIP') return;
    this.matrix.set(id, { id, status, how, note });
  }
  note(text) {
    this.notes.push(text);
    console.log(`[e2e] ${text}`);
  }
  bug(text) {
    this.bugs.push(text);
    console.log(`[e2e] BUG: ${text}`);
  }

  /** Runs one feature. `fn(f)` gets a recorder: f.step, f.ev, f.check, f.shot, f.skip. */
  async feature(id, name, fn) {
    if (this.only?.length && !this.only.includes(id)) return undefined;
    if (this.prereqOf?.[id]) name = `${name} (prerequisite of ${this.prereqOf[id]})`;
    const t0 = Date.now();
    const row = { id, feature: name, steps: [], evidence: [], status: 'PASS', fails: [], ms: 0 };
    const skipSignal = Symbol('skip');
    const f = {
      step: (s) => {
        row.steps.push(s);
        console.log(`    - ${s}`);
      },
      ev: (e) => {
        row.evidence.push(e);
      },
      check: (ok, what, extraIn = '') => {
        const extra = show(extraIn);
        console.log(`    ${ok ? 'PASS' : 'FAIL'}  ${what}${extra ? ` - ${extra.slice(0, ok ? 200 : 600)}` : ''}`);
        if (ok) row.evidence.push(`ok: ${what}${extra ? ` (${extra.slice(0, 160)})` : ''}`);
        else {
          row.fails.push(`${what}${extra ? ` - ${extra.slice(0, 600)}` : ''}`);
          row.status = 'FAIL';
        }
        return ok;
      },
      shot: async (rig, file, label) => {
        const p = await rig.shot(path.join(this.outDir, file));
        this.shots.push(file);
        row.evidence.push(`screenshot ${file}${label ? ` (${label})` : ''}`);
        return p;
      },
      skip: (reason) => {
        row.status = 'SKIP';
        row.skipReason = reason;
        throw Object.assign(new Error(reason), { [skipSignal]: true });
      },
    };
    console.log(`\n== ${id} ${name}`);
    try {
      await fn(f);
    } catch (e) {
      if (e && e[skipSignal]) {
        console.log(`    SKIP  ${e.message}`);
      } else {
        row.status = 'FAIL';
        row.fails.push(`threw: ${String(e && e.message ? e.message : e).slice(0, 400)}`);
        console.log(`    FAIL  threw: ${e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e}`);
        // What the window showed when it gave up: the message alone rarely says why.
        if (this.rig) await f.shot(this.rig, `threw-${id}.png`, 'the window when it threw').catch(() => undefined);
      }
    }
    row.ms = Date.now() - t0;
    this.rows.push(row);
    return row;
  }

  counts() {
    const c = { PASS: 0, FAIL: 0, SKIP: 0 };
    for (const r of this.rows) c[r.status]++;
    return c;
  }

  markdown(meta) {
    const c = this.counts();
    const secs = ((Date.now() - this.started) / 1000).toFixed(0);
    const L = [];
    L.push('# J.O.B.S real-window E2E report', '');
    L.push(`Run: ${meta.utc} UTC | run time ${Math.floor(secs / 60)} min ${secs % 60} s | VS Code ${meta.vscode ?? '?'} | VSIX ${meta.vsix}${meta.overlay ? ' + freshly built dist overlay (source fixes not yet repackaged)' : ''}`, '');
    L.push(`Model path: ${meta.modelPath}`, '');
    L.push(`Window: ${meta.placement}`, '');
    L.push(`**${c.PASS} PASS, ${c.FAIL} FAIL, ${c.SKIP} SKIP** of ${this.rows.length} features.`, '');
    L.push('| # | Feature | Steps | Result | Evidence |', '|---|---|---|---|---|');
    const cell = (s) => String(s).replace(/\|/g, '/').replace(/\r?\n/g, ' ');
    for (const r of this.rows) {
      L.push(`| ${cell(r.id)} | ${cell(r.feature)} | ${cell(r.steps.join('; ').slice(0, 400))} | ${r.status} | ${cell(evidenceCell(r))} |`);
    }
    if (this.matrix.size) {
      const mc = { PASS: 0, FAIL: 0, SKIP: 0 };
      for (const m of this.matrix.values()) mc[m.status]++;
      L.push('', `## Command matrix (every command in CATALOGUE: ${mc.PASS} PASS, ${mc.FAIL} FAIL, ${mc.SKIP} SKIP)`, '', '| Command | Result | How it was run | What happened |', '|---|---|---|---|');
      for (const m of this.matrix.values()) L.push(`| ${m.id} | ${m.status} | ${cell(m.how)} | ${cell(m.note).slice(0, 300)} |`);
    }
    L.push('', '## Bugs found', '');
    if (!this.bugs.length) L.push('(none)');
    for (const b of this.bugs) L.push(`- ${b}`);
    L.push('', '## Notes', '');
    for (const n of this.notes) L.push(`- ${n}`);
    L.push('', '## Screenshots', '');
    for (const s of this.shots) L.push(`- ${s}`);
    L.push('');
    return L.join('\n');
  }

  write(meta) {
    fs.mkdirSync(this.outDir, { recursive: true });
    const file = path.join(this.outDir, 'E2E-REPORT.md');
    fs.writeFileSync(file, this.markdown(meta));
    return file;
  }
}
