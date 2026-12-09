// The ITSM poll. It runs in the same inbox polling as the PRs and the Jira board (the cockpit's RefreshController 'itsm', same cadence
// and freshness line) and is ALSO the ServiceNow session's keep-alive: a read every poll means the session never idles out.
//
//   - not configured (no address, no client, no user name): the section is simply absent and the reason is logged ONCE; nothing is raised.
//   - not signed in (the login is gone, refused or expired, or a sign-in page answers): the section is absent, the reason is logged once and the
//     error is thrown, so the existing failure channel (the refresh controller's `failed`, the resilience report, the freshness line) says it.
//   - any other failure (the network): thrown; the data on screen stays, as for the other sources.
//   - each poll is diffed against the last: new comment / work note, assignment, state and SLA colour changes become the usual notification and
//     an Activity line. The first poll is the baseline and tells nothing.

import { SnowAuthError, SnowHtmlError, SnowLoginNeeded, SnowNotConfigured, SnowTokenError } from '../servicenow/errors.js';
import type { SnowJournalEntry } from '../servicenow/types.js';
import type { ItsmActivity } from './activity.js';
import { journalChanges, membershipChanges, recordChanges, touched, type ItsmChange } from './diff.js';
import { ItsmNotConfigured, readItsm, type ChoiceCache, type ItsmReader } from './read.js';
import type { ItsmSnapshot } from './types.js';

export type ItsmClientPort = ItsmReader & { journal(sysId: string, max?: number, table?: string): Promise<SnowJournalEntry[]> };

export interface ItsmFeedPorts {
  /** The client, or undefined when this host has none. */
  client(): ItsmClientPort | undefined;
  /** `jobs.itsm.filter`, read at each poll: an encoded query ANDed with the base scope; '' or absent = no filter. */
  filter?(): string | undefined | Promise<string | undefined>;
  /** The usual notification for one change (cockpit/panel.ts raises it through the NotifyService). */
  notify?(c: ItsmChange): void;
  activity?: ItsmActivity;
  /** The trace / console log. */
  log(line: string): void;
  now(): number;
  /** Called when the snapshot or its absence changed (the cockpit redraws). */
  changed?(): void;
}

/** At most this many tickets have their journal read in one poll. */
export const JOURNAL_READS_PER_POLL = 12;

const notSignedIn = (e: unknown): boolean => e instanceof SnowAuthError || e instanceof SnowLoginNeeded || e instanceof SnowTokenError || e instanceof SnowHtmlError;
const notConfigured = (e: unknown): boolean => e instanceof ItsmNotConfigured || e instanceof SnowNotConfigured;

export class ItsmFeed {
  private snap: ItsmSnapshot | undefined;
  private readonly choices: ChoiceCache = new Map();
  private lastReason: string | undefined;
  private loginGone: string | undefined;
  /** The state labels already logged as unknown (once each). */
  private readonly unknownLogged = new Set<string>();
  /** How many polls ran, for the tests. */
  polls = 0;

  constructor(private readonly p: ItsmFeedPorts) {}

  get snapshot(): ItsmSnapshot | undefined {
    return this.snap;
  }

  /** Why the last poll found no usable ServiceNow sign-in (gone, refused, expired, or never made), until a poll works again. */
  get signInNeeded(): string | undefined {
    return this.loginGone;
  }

  /** Logs a reason once; a different reason, or the same one after a good poll, logs again. */
  private reason(line: string): void {
    if (this.lastReason === line) return;
    this.lastReason = line;
    this.p.log(`[jobs-itsm] ${line}`);
  }

  private absent(): void {
    if (this.snap) {
      this.snap = undefined;
      this.p.changed?.();
    }
  }

  /** Logs each unknown state label once (the queue reports them in `itsmUnknown`). */
  noteUnknownStates(labels: readonly string[]): void {
    for (const l of labels) {
      if (this.unknownLogged.has(l)) continue;
      this.unknownLogged.add(l);
      this.p.log(`[jobs-itsm] unknown ITSM state "${l}": shown as itself, neutral. Add its phase to src/itsm/model.ts stateKind.`);
    }
  }

  /** One poll. Throws only for a failure the failure channel must say (sign-in, network); "not configured" is a quiet absence. */
  async poll(): Promise<ItsmChange[]> {
    this.polls++;
    const client = this.p.client();
    if (!client) {
      this.reason('ServiceNow is not available on this host: no ITSM section.');
      this.loginGone = undefined;
      this.absent();
      return [];
    }
    let next: ItsmSnapshot;
    try {
      next = await readItsm(client, { now: this.p.now, choices: this.choices, filter: await this.p.filter?.() });
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      // The address is set but nothing can sign in (the session lapsed and could not be renewed, no login, no client): a sign-in to make.
      const noLogin = err instanceof SnowNotConfigured && err.missing !== 'url';
      if (notConfigured(err) && !noLogin) {
        this.loginGone = undefined;
        this.reason(`ITSM is off: ${why}`);
        this.absent();
        return [];
      }
      if (notSignedIn(err) || noLogin) {
        this.loginGone = why;
        this.reason(`ITSM is off, not signed in: ${why}`);
        this.absent();
        if (noLogin) return [];
      }
      throw err;
    }
    this.lastReason = undefined;
    this.loginGone = undefined;
    const prev = this.snap;
    this.snap = next;
    const changes = prev ? await this.diff(client, prev, next) : [];
    this.p.activity?.add(changes);
    for (const c of changes) {
      try {
        this.p.notify?.(c);
      } catch (err) {
        this.p.log(`[jobs-itsm] a notification could not be raised: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.p.changed?.();
    return changes;
  }

  private async diff(client: ItsmClientPort, prev: ItsmSnapshot, next: ItsmSnapshot): Promise<ItsmChange[]> {
    const now = this.p.now();
    const out: ItsmChange[] = [];
    const was = new Map(prev.records.map((r) => [r.sysId, r]));
    let reads = 0;
    for (const r of next.records) {
      const old = was.get(r.sysId);
      if (!old) continue;
      out.push(...recordChanges(old, r, now));
      if (touched(old, r) && reads < JOURNAL_READS_PER_POLL) {
        reads++;
        try {
          out.push(...journalChanges(old, r, await client.journal(r.sysId, 5, r.table), next.me, now));
        } catch (err) {
          // an ACL may hide the journal: the other changes still count
          this.p.log(`[jobs-itsm] the journal of ${r.number} could not be read: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    const { arrived, left } = membershipChanges(prev, next, now);
    return [...arrived, ...out, ...left];
  }
}
