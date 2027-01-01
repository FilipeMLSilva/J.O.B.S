// The flows of this PC. One file per flow (`<storage>/flows/<id>.json`), which a person may also edit, share or bring from somewhere else; and one small
// file that says which are on. A flow is on only while what it does is exactly what the person agreed to: another step, another value or another limit, by
// whatever hand, and it waits for a new yes. Free of `vscode`.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { retry, withLock } from '../fileLock.js';
import { checkFlow, consentMark, parseFlow, writeFlow } from './file.js';
import { BASIC_IDS, BASIC_OF, BASICS, isBasic, recipeOf, type BasicId, type LineId, type Recipe } from './lines.js';
import { stepDef } from './steps.js';
import type { FlowFile, Link } from './types.js';

export interface Switch {
  /** What was agreed to (`consentMark`). Empty: off. */
  mark: string;
  /** Its times of the day are accounted for up to here. */
  upTo: number;
  /** Runs in a row that failed. */
  fails: number;
  /** Its place in the list: the flow above is asked first. */
  place?: number;
  /** A basic flow the person switched off: it needs no yes to go on again. */
  off?: true;
}

export interface ShelfFlow {
  id: string;
  /** Present when the file is whole. */
  flow?: FlowFile;
  /** As far as it can be drawn: also when it is not whole yet. */
  draft?: FlowFile;
  links: Link[];
  problems: string[];
  newer?: boolean;
  on: boolean;
  /** It was on, and then what it does changed. */
  changed: boolean;
  /** A basic flow: the version that works is the person's own, not the one that ships. */
  own?: boolean;
  sw: Switch;
}

/** A basic flow always has a version that works. */
export type BasicFlow = ShelfFlow & { flow: FlowFile; own: boolean };

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const OFF: Switch = { mark: '', upTo: 0, fails: 0 };

export class FlowShelf {
  constructor(
    private readonly storagePath: string,
    private readonly now: () => number = Date.now,
    /** Steps this J.O.B.S knows and cannot do yet: a flow with one is shown, and is not on. */
    private readonly notYet: ReadonlySet<string> = new Set(),
  ) {}

  private get dir(): string {
    return path.join(this.storagePath, 'flows');
  }
  file(id: string): string {
    if (!ID.test(id)) throw new Error(`not the name of a flow: ${id}`);
    return path.join(this.dir, `${id}.json`);
  }
  /** The changed version of a flow that is on. Its name is no flow's name, so nothing runs it. */
  private mine(id: string): string {
    return this.file(id).replace(/json$/, 'draft.json');
  }
  // not ".json": it is not a flow
  private get switchFile(): string {
    return path.join(this.dir, 'switches');
  }

  private async switches(): Promise<Record<string, Switch>> {
    const text = await fs.readFile(this.switchFile, 'utf8').catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? '{}' : Promise.reject(e)));
    const out: Record<string, Switch> = {};
    try {
      for (const [id, v] of Object.entries(JSON.parse(text) as Record<string, Partial<Switch>>))
        if (ID.test(id) && typeof v?.mark === 'string' && Number.isFinite(v.upTo)) out[id] = { mark: v.mark, upTo: v.upTo!, fails: Number.isInteger(v.fails) ? v.fails! : 0, ...(Number.isFinite(v.place) ? { place: v.place! } : {}), ...(v.off === true ? { off: true } : {}) };
    } catch {
      // damaged: every flow is off until the person switches it on again; never the other way round
    }
    return out;
  }

  private async write(file: string, text: string): Promise<void> {
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.mkdir(this.dir, { recursive: true });
    await fs.writeFile(tmp, text, 'utf8');
    await retry(() => fs.rename(tmp, file));
  }

  /** Looks at a switch and changes it, as one closed step for all windows. */
  async change(id: string, to: (s: Switch) => Switch | undefined): Promise<void> {
    await withLock(path.join(this.dir, 'switches.lock'), async () => {
      const all = await this.switches();
      const next = to(all[id] ?? OFF);
      if (next) all[id] = next;
      else delete all[id];
      await this.write(this.switchFile, `${JSON.stringify(all, null, 2)}\n`);
    });
  }

  async all(): Promise<ShelfFlow[]> {
    const names = (await fs.readdir(this.dir).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? [] : Promise.reject(e)))).filter((f) => f.endsWith('.json') && ID.test(f.slice(0, -5)) && !isBasic(f.slice(0, -5))); // the basic flows are always there: `basics`
    const switches = names.length ? await this.switches() : {};
    const out: ShelfFlow[] = [];
    for (const id of names.map((n) => n.slice(0, -5))) {
      const text = await fs.readFile(this.file(id), 'utf8').catch(() => undefined);
      if (text !== undefined) out.push(this.read(id, text, switches[id] ?? OFF));
    }
    return out.sort((a, b) => (a.sw.place ?? 1e6) - (b.sw.place ?? 1e6) || a.id.localeCompare(b.id));
  }
  /** The order they are asked in, as the person put them. */
  async arrange(ids: readonly string[]): Promise<void> {
    for (const [place, id] of ids.entries()) await this.change(id, (s) => ({ ...s, place }));
  }

  private read(id: string, text: string, sw: Switch): ShelfFlow {
    const c = parseFlow(text, stepDef);
    const problems = [...c.problems];
    const draft = c.flow ?? c.draft;
    if (c.flow && c.flow.id !== id) problems.push(`The file is called "${id}" and the flow inside "${c.flow.id}". They must be the same.`);
    for (const s of Object.values(c.flow?.steps ?? {})) if (this.notYet.has(s.use)) problems.push(`"${stepDef(s.use)!.name}" cannot run in a flow yet.`);
    const flow = problems.length ? undefined : c.flow;
    const same = !!flow && sw.mark === consentMark(flow);
    return { id, ...(flow ? { flow } : {}), ...(draft && draft.id === id ? { draft } : {}), links: c.links, problems, ...(c.newer ? { newer: true } : {}), on: same, changed: !!sw.mark && !same, sw };
  }

  /**
   * One of the three basic flows: the version the person agreed to, and without one the flow as it ships. A file that was changed by another hand, or that is not
   * whole, waits beside it for a yes. `own`: it is not the one that ships. `on`: it takes the tickets no other flow took.
   */
  async basic(id: BasicId): Promise<BasicFlow> {
    const text = await fs.readFile(this.file(id), 'utf8').catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? undefined : Promise.reject(e)));
    const sw = (await this.switches())[id] ?? OFF;
    const r = text === undefined ? undefined : this.read(id, text, sw);
    const off = sw.off === true;
    if (r?.flow && r.on) return { ...r, flow: r.flow, own: true, on: !off };
    const was = BASICS[id];
    return { id, links: r?.links ?? checkFlow(was, stepDef).links, problems: r?.problems ?? [], draft: r ? r.draft : was, flow: was, on: !off, changed: !!r, sw: { ...OFF, mark: consentMark(was), ...(off ? { off } : {}) }, own: false };
  }
  basics(): Promise<BasicFlow[]> {
    return Promise.all(BASIC_IDS.map((id) => this.basic(id)));
  }
  /** One flow, whichever kind it is. */
  async find(id: string): Promise<ShelfFlow | undefined> {
    return isBasic(id) ? this.basic(id) : (await this.all()).find((f) => f.id === id);
  }
  /** A basic flow does, or does not, take what no other flow took. What runs goes on. */
  setBasic(id: BasicId, on: boolean): Promise<void> {
    return this.change(id, ({ off: _o, ...s }) => ({ ...s, ...(on ? {} : { off: true as const }) }));
  }

  // ---- which flow works on a ticket: a run that is taken up again after a reload goes on the way it began
  private get ticketsFile(): string {
    return path.join(this.dir, 'tickets');
  }
  async working(): Promise<Record<string, string>> {
    try {
      const v: unknown = JSON.parse(await fs.readFile(this.ticketsFile, 'utf8'));
      return v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string' && ID.test(e[1]))) : {};
    } catch {
      return {}; // then a run goes the way of Development, as every run a person starts
    }
  }
  /** `undefined`: no flow of the person's, so Development. */
  async worksOn(ticket: string, flow: string | undefined): Promise<void> {
    await withLock(path.join(this.dir, 'tickets.lock'), async () => {
      const { [ticket.toUpperCase()]: had, ...rest } = await this.working();
      if (had === flow) return;
      const next = Object.entries({ ...rest, ...(flow ? { [ticket.toUpperCase()]: flow } : {}) }).slice(-400);
      await this.write(this.ticketsFile, `${JSON.stringify(Object.fromEntries(next), null, 2)}\n`);
    });
  }
  /** How the run of this ticket goes: as the flow that took it says, and else as Development does. */
  async recipe(ticket = '', line: LineId = 'dev'): Promise<Recipe> {
    const id = (await this.working())[ticket.toUpperCase()];
    const f = id && !isBasic(id) ? await this.find(id) : undefined;
    const r = f?.flow && recipeOf(f.flow, f.links, line);
    if (r) return r;
    const { flow } = await this.basic(BASIC_OF[line]);
    return recipeOf(flow, checkFlow(flow, stepDef).links, line)!;
  }

  /** `fresh`: it must not take the place of a flow that is there. */
  async save(flow: FlowFile, fresh = false): Promise<void> {
    const file = this.file(flow.id);
    if (fresh) {
      await fs.mkdir(this.dir, { recursive: true });
      await fs.writeFile(file, writeFlow(flow), { encoding: 'utf8', flag: 'wx' });
    } else await this.write(file, writeFlow(flow));
  }

  async draft(id: string): Promise<FlowFile | undefined> {
    const text = await fs.readFile(this.mine(id), 'utf8').catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? undefined : Promise.reject(e)));
    const c = text === undefined ? undefined : parseFlow(text, stepDef);
    const f = c?.flow ?? c?.draft;
    return f?.id === id ? f : undefined;
  }
  saveDraft(flow: FlowFile): Promise<void> {
    return this.write(this.mine(flow.id), writeFlow(flow));
  }
  dropDraft(id: string): Promise<void> {
    return fs.rm(this.mine(id), { force: true });
  }

  /** The yes of the person, for exactly this flow. Its times count from now: a time that has passed today does not start it. */
  turnOn(flow: FlowFile): Promise<void> {
    return this.change(flow.id, (s) => ({ ...s, mark: consentMark(flow), upTo: this.now(), fails: 0 }));
  }
  turnOff(id: string): Promise<void> {
    return this.change(id, (s) => ({ ...s, mark: '' }));
  }
  async remove(id: string): Promise<void> {
    await fs.rm(this.file(id), { force: true });
    await this.dropDraft(id);
    await this.change(id, () => undefined);
  }
}
