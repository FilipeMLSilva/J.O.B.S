// The steps that write for others to see. A review and a comment go up only with the text the person approved, word for word. The four small
// Jira writes (assign to me, label, flag, move) go by themselves in a flow that was switched on for them: only on a ticket that is the person's or nobody's,
// and only with a value a person typed. Each goes through the function its button uses. None is ever repeated: what an interrupted write may have left is
// looked for, and when that cannot be told the person is asked. Free of `vscode`.

import { createHash } from 'node:crypto';
import { isFlagged, setFlag, flagFieldId } from '../jira/flag.js';
import type { JiraPort } from '../jira/types.js';
import { jiraWrites } from '../jira/writeFunnel.js';
import type { StepResult } from './engine.js';
import type { StepDef, Value } from './types.js';

export interface WritePorts {
  jira(): JiraPort;
  /** The approved text, through the record of decisions every review goes through: staged, approved, claimed by one poster, posted. Never with a verdict. */
  postReview(r: { repo: string; number: number; body: string }): Promise<{ posted: boolean; message?: string }>;
  /** The texts of the reviews on a pull request. */
  reviewsOn(repo: string, number: number): Promise<readonly string[]>;
  /** The flow made this ticket the person's: that is no news for the flows that start when a ticket becomes theirs. */
  madeMine(ticket: string): Promise<void>;
}
type Rec = Record<string, unknown>;
const obj = (v: unknown): Rec => (v && typeof v === 'object' ? (v as Rec) : {});
const word = (v: unknown): string => (typeof v === 'string' ? v : '');
const text = (v: Value | undefined): string => (v === undefined ? '' : String(v));
const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();
const failed = (note: string): StepResult => ({ way: 'failed', note });
const done = (note: string): StepResult => ({ way: 'done', note });

/** One id per step of a run: it is the mark each text carries, and how the text is found again. */
export const writeId = (run: string, step: string): string => `${run.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 48)}.${createHash('sha256').update(`${run}|${step}`).digest('hex').slice(0, 10)}`;
const bare = (s: string): string => s.replace(/\s+/g, ' ').trim();

interface Ticket {
  status: string;
  /** Jira's own name or key of who has it; empty: nobody. */
  who: string[];
  labels: string[];
  flagged: boolean;
}
async function look(jira: JiraPort, key: string): Promise<Ticket> {
  const flag = await flagFieldId(jira);
  const f = obj((await jira.issue(key, ['status', 'assignee', 'labels', ...(flag ? [flag] : [])])).fields);
  const a = obj(f.assignee);
  return { status: word(obj(f.status).name), who: [a.name, a.key].map(word).filter(Boolean), labels: Array.isArray(f.labels) ? f.labels.map(word) : [], flagged: isFlagged(f, flag) };
}

const isMine = (t: Ticket, me: { name: string; key?: string }): boolean => t.who.some((w) => same(w, me.name) || (!!me.key && same(w, me.key)));

export const WRITES: ReadonlySet<string> = new Set(['write.post-review', 'write.comment', 'write.assign-me', 'write.label', 'write.unlabel', 'write.flag', 'write.move']);

export function writeOf(p: WritePorts): (def: StepDef, values: Record<string, Value>, at: { run: string; step: string }) => Promise<StepResult> {
  return async (def, v, at) => {
    const runId = writeId(at.run, at.step);
    if (def.id === 'write.post-review') {
      const [repo, number] = text(v['pr']).split('#') as [string, string];
      const r = await p.postReview({ repo, number: Number(number), body: text(v['text']) });
      return r.posted ? done(`On ${text(v['pr'])}`) : failed(r.message ?? 'The review was not posted.');
    }
    const jira = p.jira();
    const key = text(v['ticket']);
    if (def.id === 'write.comment') {
      await jiraWrites(jira).comment(key, text(v['text']), { runId });
      return done(`On ${key}`);
    }
    const me = await jira.myself();
    const t = await look(jira, key);
    const mine = isMine(t, me);
    if (t.who.length && !mine) return failed(`${key} is somebody else's, so nothing was written.`);
    switch (def.id) {
      case 'write.assign-me': {
        if (mine) return done('It was yours already');
        await jiraWrites(jira).assign(key, me.name, { runId });
        await p.madeMine(key);
        return done(`${key} is yours`);
      }
      case 'write.label': {
        const label = text(v['label']).trim();
        if (/\s/.test(label)) return failed('A Jira label has no spaces.');
        if (t.labels.some((l) => same(l, label))) return done('It had that label already');
        const w = jiraWrites(jira);
        if (!w.updateFields) return failed('This Jira connection cannot set labels, so nothing was changed.');
        await w.updateFields(key, { update: { labels: [{ add: label }] } }, { runId });
        return done(`${key}: ${label}`);
      }
      case 'write.unlabel': {
        const label = text(v['label']).trim();
        const had = t.labels.filter((l) => same(l, label));
        if (!had.length) return done('It did not have that label');
        const w = jiraWrites(jira);
        if (!w.updateFields) return failed('This Jira connection cannot set labels, so nothing was changed.');
        await w.updateFields(key, { update: { labels: had.map((l) => ({ remove: l })) } }, { runId });
        return done(`${key}: without ${label}`);
      }
      case 'write.flag': {
        if (t.flagged) return done('It was flagged already');
        const r = await setFlag(jira, key, true, { runId });
        return r.ok ? done(`${key} is flagged`) : failed(r.message);
      }
      case 'write.move': {
        const to = text(v['to']).trim();
        if (same(t.status, to)) return done(`It was in ${t.status} already`);
        // the person names the status; Jira names its moves, and both are taken, the status first
        const offered = await jira.transitions(key);
        const hit = offered.find((x) => same(x.to ?? '', to)) ?? offered.find((x) => same(x.name, to));
        if (!hit) return failed(`From ${t.status || 'here'}, Jira offers no move to ${to}. It offers: ${offered.map((x) => x.to ?? x.name).join(', ') || 'none'}.`);
        await jiraWrites(jira).transition(key, { id: hit.id }, { runId });
        return done(`${key} is in ${hit.to ?? to}`);
      }
      default:
        return failed(`"${def.name}" cannot run yet.`);
    }
  };
}

/** After an interruption: is what the write would have made there? `undefined`: it cannot be told, and the person is asked. */
export function thereOf(p: WritePorts): (def: StepDef, values: Record<string, Value>, at: { run: string; step: string }) => Promise<boolean | undefined> {
  return async (def, v, at) => {
    const id = writeId(at.run, at.step);
    if (def.id === 'write.post-review') {
      const [repo, number] = text(v['pr']).split('#') as [string, string];
      return (await p.reviewsOn(repo, Number(number))).some((x) => bare(x).includes(bare(text(v['text']))));
    }
    const jira = p.jira();
    const key = text(v['ticket']);
    if (def.id === 'write.comment') return (await jira.researchContext(key, { maxComments: 50 })).comments.some((c) => c.body.includes(id));
    if (!WRITES.has(def.id) || key === '') return undefined;
    const t = await look(jira, key);
    switch (def.id) {
      case 'write.assign-me': return isMine(t, await jira.myself());
      case 'write.label': return t.labels.some((l) => same(l, text(v['label'])));
      case 'write.unlabel': return !t.labels.some((l) => same(l, text(v['label'])));
      case 'write.flag': return t.flagged;
      case 'write.move': return same(t.status, text(v['to']));
      default: return undefined;
    }
  };
}
