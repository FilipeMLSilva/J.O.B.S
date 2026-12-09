// E7 (the design notes Stage E): an automation is a small recipe,
// trigger -> action -> output, kept in one hand-editable JSON file in global
// storage. This file is the model, the validator (the file may be edited by
// hand, so nothing is trusted) and the JSON Schema written next to the file.
// Free of `vscode`.

import { ACTIONS, actionById } from './actions.js';

export const RECIPES_VERSION = 1;

export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Day = (typeof DAYS)[number];
export const ALL_DAYS: readonly Day[] = DAYS;
export const WEEKDAYS: readonly Day[] = ['mon', 'tue', 'wed', 'thu', 'fri'];

export const EVENTS = ['editorOpened', 'prOpened', 'ticketAssigned'] as const;
export type AutomationEvent = (typeof EVENTS)[number];

export const OUTPUT_KINDS = ['inbox', 'notification', 'report'] as const;
export type OutputKind = (typeof OUTPUT_KINDS)[number];

export interface TimeTrigger {
  type: 'time';
  /** 24-hour "HH:MM" in `timezone`. */
  at: string;
  /** Days of the week it runs on. */
  days: Day[];
  /** `local` (this machine's zone) or an IANA name such as `Europe/Lisbon`. */
  timezone: string;
}

export interface EventTrigger {
  type: 'event';
  event: AutomationEvent;
}

export type Trigger = TimeTrigger | EventTrigger;

export interface Recipe {
  id: string;
  name: string;
  /** A paused recipe never fires, on a schedule or on an event. Run now still works. */
  paused: boolean;
  trigger: Trigger;
  action: { behaviour: string; params: Record<string, string> };
  output: { type: OutputKind };
}

export interface RecipesFile {
  $schema?: string;
  version: number;
  recipes: Recipe[];
}

export const SCHEMA_FILE = 'automations.schema.json';
export const RECIPES_FILE = 'automations.json';

export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const PARAM_NAME = /^[a-zA-Z][a-zA-Z0-9-]{0,31}$/;
const PARAM_VALUE = /^[A-Za-z0-9_@.:\/#+-]{1,200}$/;

export function isValidTimezone(tz: string): boolean {
  if (tz === 'local') return true;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The seeded example (paused): "Fetch my Jira tickets - 10:00, Mon-Fri". */
export function seedRecipe(): Recipe {
  return {
    id: 'fetch-my-jira-tickets',
    name: 'Fetch my Jira tickets',
    paused: true,
    trigger: { type: 'time', at: '10:00', days: [...WEEKDAYS], timezone: 'local' },
    action: { behaviour: 'fetch-jira-tickets', params: {} },
    output: { type: 'inbox' },
  };
}

export function emptyFile(): RecipesFile {
  return { $schema: `./${SCHEMA_FILE}`, version: RECIPES_VERSION, recipes: [] };
}

export function seededFile(): RecipesFile {
  return { ...emptyFile(), recipes: [seedRecipe()] };
}

export interface ValidationResult {
  recipe?: Recipe;
  errors: string[];
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Validates one recipe read from the file. Never throws. */
export function validateRecipe(raw: unknown, where = 'recipe'): ValidationResult {
  const errors: string[] = [];
  if (!isObject(raw)) return { errors: [`${where}: must be an object`] };
  const id = raw.id;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) errors.push(`${where}: "id" must be lowercase letters, digits and hyphens (max 64)`);
  const name = raw.name;
  if (typeof name !== 'string' || !name.trim() || name.length > 120) errors.push(`${where}: "name" must be a short non-empty string`);
  const paused = raw.paused === undefined ? false : raw.paused;
  if (typeof paused !== 'boolean') errors.push(`${where}: "paused" must be true or false`);

  let trigger: Trigger | undefined;
  const t = raw.trigger;
  if (!isObject(t)) errors.push(`${where}: "trigger" must be an object`);
  else if (t.type === 'time') {
    const at = t.at;
    if (typeof at !== 'string' || !TIME_PATTERN.test(at)) errors.push(`${where}: trigger.at must be "HH:MM" (24-hour)`);
    let days: Day[] = [...ALL_DAYS];
    if (t.days !== undefined) {
      if (!Array.isArray(t.days) || t.days.length === 0 || !t.days.every((d) => typeof d === 'string' && (DAYS as readonly string[]).includes(d))) {
        errors.push(`${where}: trigger.days must be a non-empty list of ${DAYS.join(', ')}`);
      } else days = [...new Set(t.days as Day[])];
    }
    const tz = t.timezone === undefined ? 'local' : t.timezone;
    if (typeof tz !== 'string' || !isValidTimezone(tz)) errors.push(`${where}: trigger.timezone must be "local" or an IANA zone such as Europe/Lisbon`);
    if (typeof at === 'string' && TIME_PATTERN.test(at) && typeof tz === 'string' && isValidTimezone(tz)) trigger = { type: 'time', at, days, timezone: tz };
  } else if (t.type === 'event') {
    if (typeof t.event !== 'string' || !(EVENTS as readonly string[]).includes(t.event)) errors.push(`${where}: trigger.event must be one of ${EVENTS.join(', ')}`);
    else trigger = { type: 'event', event: t.event as AutomationEvent };
  } else errors.push(`${where}: trigger.type must be "time" or "event"`);

  let action: Recipe['action'] | undefined;
  const a = raw.action;
  if (!isObject(a)) errors.push(`${where}: "action" must be an object`);
  else {
    const b = a.behaviour;
    if (typeof b !== 'string' || !actionById(b)) errors.push(`${where}: action.behaviour is not a known behaviour`);
    const params: Record<string, string> = {};
    if (a.params !== undefined) {
      if (!isObject(a.params)) errors.push(`${where}: action.params must be an object of text values`);
      else
        for (const [k, v] of Object.entries(a.params)) {
          if (!PARAM_NAME.test(k) || typeof v !== 'string' || !PARAM_VALUE.test(v)) errors.push(`${where}: action.params "${k}" must be a plain name and a plain text value`);
          else params[k] = v;
        }
    }
    if (typeof b === 'string' && actionById(b)) action = { behaviour: b, params };
  }

  let output: Recipe['output'] | undefined;
  const o = raw.output;
  if (!isObject(o) || typeof o.type !== 'string' || !(OUTPUT_KINDS as readonly string[]).includes(o.type)) errors.push(`${where}: output.type must be one of ${OUTPUT_KINDS.join(', ')}`);
  else output = { type: o.type as OutputKind };

  if (errors.length > 0 || !trigger || !action || !output) return { errors };
  return { recipe: { id: id as string, name: (name as string).trim(), paused: paused as boolean, trigger, action, output }, errors };
}

export interface ParsedFile {
  file: RecipesFile;
  /** Problems found; a bad recipe is dropped from `file` and named here, never silently. */
  problems: string[];
  /** True when the text was not usable JSON at all (the caller must not overwrite it). */
  unreadable: boolean;
}

export function parseRecipesFile(text: string): ParsedFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { file: emptyFile(), problems: [`the file is not valid JSON (${err instanceof Error ? err.message : String(err)})`], unreadable: true };
  }
  if (!isObject(raw) || !Array.isArray(raw.recipes)) {
    return { file: emptyFile(), problems: ['the file must be an object with a "recipes" list'], unreadable: true };
  }
  const problems: string[] = [];
  const recipes: Recipe[] = [];
  const seen = new Set<string>();
  raw.recipes.forEach((r, i) => {
    const res = validateRecipe(r, `recipes[${i}]`);
    if (!res.recipe) problems.push(...res.errors);
    else if (seen.has(res.recipe.id)) problems.push(`recipes[${i}]: duplicate id "${res.recipe.id}"`);
    else {
      seen.add(res.recipe.id);
      recipes.push(res.recipe);
    }
  });
  return { file: { $schema: typeof raw.$schema === 'string' ? raw.$schema : `./${SCHEMA_FILE}`, version: RECIPES_VERSION, recipes }, problems, unreadable: false };
}

/** The JSON Schema written beside the recipes file, so a hand edit gets completion and checks. */
export function recipesSchema(): Record<string, unknown> {
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'J.O.B.S automations',
    type: 'object',
    required: ['version', 'recipes'],
    properties: {
      $schema: { type: 'string' },
      version: { const: RECIPES_VERSION },
      recipes: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'name', 'trigger', 'action', 'output'],
          additionalProperties: false,
          properties: {
            id: { type: 'string', pattern: ID_PATTERN.source },
            name: { type: 'string', minLength: 1, maxLength: 120 },
            paused: { type: 'boolean', default: false, description: 'A paused recipe never fires. Run now still works.' },
            trigger: {
              oneOf: [
                {
                  type: 'object',
                  required: ['type', 'at'],
                  additionalProperties: false,
                  properties: {
                    type: { const: 'time' },
                    at: { type: 'string', pattern: TIME_PATTERN.source, description: '24-hour HH:MM in the timezone.' },
                    days: { type: 'array', minItems: 1, uniqueItems: true, items: { enum: [...DAYS] }, default: [...DAYS] },
                    timezone: { type: 'string', default: 'local', description: '"local" or an IANA zone such as Europe/Lisbon.' },
                  },
                },
                {
                  type: 'object',
                  required: ['type', 'event'],
                  additionalProperties: false,
                  properties: { type: { const: 'event' }, event: { enum: [...EVENTS] } },
                },
              ],
            },
            action: {
              type: 'object',
              required: ['behaviour'],
              additionalProperties: false,
              properties: {
                behaviour: { enum: ACTIONS.map((a) => a.id) },
                params: { type: 'object', additionalProperties: { type: 'string', pattern: PARAM_VALUE.source } },
              },
            },
            output: { type: 'object', required: ['type'], additionalProperties: false, properties: { type: { enum: [...OUTPUT_KINDS] } } },
          },
        },
      },
    },
  };
}
