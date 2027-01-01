// The vocabulary of a flow. A step says what it takes, what it gives and how it can end; everything else (the list of steps, the fields, the check of a
// connection, the consent sentence, the dry run) is drawn from that one block. Free of `vscode`.

/**
 * Few types, and they protect. What came from outside (a ticket's text, a pull request's title) is `text`, and a `text` never fits a target (which pull
 * request, which ticket), so words inside a ticket can not choose where something is written. What is posted must be `approved`, which only the step that
 * shows the text to the person gives. A `word` (a label, a status), an agent, a model, a flow, tags and conditions are only ever chosen by a person: no step gives one.
 */
export const KINDS = ['pr', 'ticket', 'itsm', 'run', 'prs', 'tickets', 'draft', 'text', 'approved', 'word', 'agent', 'model', 'flow', 'tags', 'conditions', 'words', 'number', 'yesno', 'time', 'days', 'zone'] as const;
export type Kind = (typeof KINDS)[number];

export interface Field {
  kind: Kind;
  /** The name a person reads beside the field. */
  label: string;
  /** A field that may stay empty. */
  optional?: boolean;
  /** The values it may have, when they are a closed list. */
  oneOf?: readonly string[];
}

/** What a step does to the world. `read` and `local` are free to run again; a `write` never is. */
export type Effect = 'start' | 'read' | 'local' | 'ask' | 'write';
/** `yes`: goes by itself in a flow that is on. `consent`: goes by itself, and the consent names it. `never`: only with a yes for that very text. */
export type Alone = 'yes' | 'consent' | 'never';

export const GROUPS = ['Start', 'Decide', 'Work', 'Flows', 'Look up', 'Write', 'Tell', 'Person'] as const;
export type Group = (typeof GROUPS)[number];

export interface StepDef {
  id: string;
  group: Group;
  name: string;
  /** One sentence: what it does. It is also the line of the consent. */
  says: string;
  in: Readonly<Record<string, Field>>;
  out: Readonly<Record<string, Field>>;
  /** How it can end, the usual way first. A link without a name takes the first. */
  ways: readonly string[];
  effect: Effect;
  alone: Alone;
  /** It uses a model, so a limit and an estimate go with it. */
  spends?: boolean;
  /** It begins work that goes on by itself (a development, another flow). The run is looked at until that work ended, and takes nobody's place meanwhile. */
  outside?: boolean;
}

export type Value = string | number | boolean | readonly string[];

export interface FlowStep {
  use: string;
  with?: Record<string, Value>;
  /** An Ask gives up after this: "30 minutes", "1 day". Then it takes its `noAnswer` way. */
  after?: string;
  atMost?: { credits?: number };
}

export interface Limits {
  /** A start while the same one is running: leave it, or stop the old one and begin again. */
  again: 'skip' | 'replace';
  runsPerHour: number;
  /** How many runs of it go side by side, each on a ticket of its own. */
  atOnce?: number;
  creditsPerDay?: number;
}

export interface FlowFile {
  jobsFlow: number;
  id: string;
  name: string;
  about?: string;
  steps: Record<string, FlowStep>;
  links: string[];
  limits: Limits;
  /** Where a person put a block on the canvas. It changes nothing of what the flow does. */
  at?: Record<string, readonly [number, number]>;
  /** The basic flow it was copied from: it can start again from there. It changes nothing either. */
  from?: 'development' | 'review' | 'address' | 'refinement';
}

export interface Link {
  from: string;
  way: string;
  to: string;
}
