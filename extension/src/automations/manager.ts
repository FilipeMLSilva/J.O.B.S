// E7: the `J.O.B.S: Automations` quick-pick flows (add, edit, pause, delete,
// run now) and the workflow export. All prompting goes through `AutomationUi`
// so the flows are tested with a scripted double; panel.ts holds the real
// quick picks. Free of `vscode`.

import { ACTIONS, actionById } from './actions.js';
import type { AutomationEngine } from './engine.js';
import {
  ALL_DAYS,
  EVENTS,
  ID_PATTERN,
  OUTPUT_KINDS,
  TIME_PATTERN,
  WEEKDAYS,
  isValidTimezone,
  validateRecipe,
  type Day,
  type Recipe,
  type Trigger,
} from './model.js';
import type { RunRecord } from './ports.js';
import { describeTrigger, nextSlot } from './schedule.js';
import { WorkflowCompileError, compileWorkflow } from './workflow.js';

export interface PickItem<T> {
  label: string;
  description?: string;
  detail?: string;
  value: T;
}

export interface AutomationUi {
  pick<T>(title: string, items: PickItem<T>[]): Promise<T | undefined>;
  input(title: string, opts: { value?: string; placeHolder?: string; validate?: (v: string) => string | undefined }): Promise<string | undefined>;
  confirm(message: string, action: string): Promise<boolean>;
  info(message: string): void;
  warn(message: string): void;
  /** Saves generated text where the person chooses. Returns the saved path, or undefined when dismissed. */
  saveText(suggestedName: string, content: string): Promise<string | undefined>;
  openRecipesFile(): Promise<void>;
  showText(title: string, markdown: string): Promise<void>;
}

export interface ManagerDeps {
  engine: AutomationEngine;
  ui: AutomationUi;
  now: () => number;
  recentRuns: (limit: number) => Promise<RunRecord[]>;
}

const NEW = Symbol('new');
const FILE = Symbol('file');
const RUNS = Symbol('runs');

export function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return s || 'automation';
}

function uniqueId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) {
    const id = `${base}-${i}`;
    if (!taken.has(id)) return id;
  }
}

function statusText(r: Recipe): string {
  return r.paused ? 'paused' : 'active';
}

export function recipeLabel(r: Recipe): PickItem<Recipe> {
  const action = actionById(r.action.behaviour);
  return {
    label: `${r.paused ? '$(debug-pause)' : '$(play)'} ${r.name}`,
    description: `${statusText(r)} - ${describeTrigger(r)}`,
    detail: `${action?.label ?? r.action.behaviour}${action?.writes ? ' - asks approval each run' : ''} -> ${r.output.type}`,
    value: r,
  };
}

// --- prompts ----------------------------------------------------------------

async function promptTrigger(ui: AutomationUi, current?: Trigger): Promise<Trigger | undefined> {
  const kind = await ui.pick<'time' | 'event'>('When should it run?', [
    { label: 'At a time of day', description: 'on chosen days of the week', value: 'time' },
    { label: 'When something happens', description: 'editor opened, PR opened, ticket assigned', value: 'event' },
  ]);
  if (!kind) return undefined;
  if (kind === 'event') {
    const event = await ui.pick('Which event?', [
      { label: 'The editor opens', value: EVENTS[0] },
      { label: 'A pull request is opened', value: EVENTS[1] },
      { label: 'A ticket is assigned to me', value: EVENTS[2] },
    ]);
    return event ? { type: 'event', event } : undefined;
  }
  const at = await ui.input('Time of day (24-hour HH:MM)', {
    value: current?.type === 'time' ? current.at : '10:00',
    validate: (v) => (TIME_PATTERN.test(v.trim()) ? undefined : 'Use 24-hour HH:MM, for example 10:00 or 17:30.'),
  });
  if (at === undefined) return undefined;
  const days = await ui.pick<Day[]>('On which days?', [
    { label: 'Every day', value: [...ALL_DAYS] },
    { label: 'Monday to Friday', value: [...WEEKDAYS] },
    { label: 'Weekends', value: ['sat', 'sun'] },
    { label: 'Pick the days by hand...', value: [] },
  ]);
  if (!days) return undefined;
  let chosen = days;
  if (days.length === 0) {
    const text = await ui.input('Days (comma separated: mon,tue,wed,thu,fri,sat,sun)', {
      value: 'mon,wed,fri',
      validate: (v) => {
        const parts = v.split(',').map((p) => p.trim().toLowerCase()).filter(Boolean);
        return parts.length > 0 && parts.every((p) => (ALL_DAYS as readonly string[]).includes(p)) ? undefined : 'Use days like mon,wed,fri.';
      },
    });
    if (text === undefined) return undefined;
    chosen = [...new Set(text.split(',').map((p) => p.trim().toLowerCase()).filter(Boolean))] as Day[];
  }
  const tz = await ui.input('Time zone ("local" or an IANA name such as Europe/Lisbon)', {
    value: current?.type === 'time' ? current.timezone : 'local',
    validate: (v) => (isValidTimezone(v.trim()) ? undefined : 'Not a time zone. Use "local" or something like Europe/Lisbon.'),
  });
  if (tz === undefined) return undefined;
  return { type: 'time', at: at.trim(), days: chosen, timezone: tz.trim() };
}

async function promptAction(ui: AutomationUi): Promise<Recipe['action'] | undefined> {
  const id = await ui.pick(
    'What should it do?',
    ACTIONS.map((a) => ({ label: a.label, description: a.writes ? 'writes - asks approval every run' : a.costsModelCall ? 'read-only, uses the model' : 'read-only', value: a.id })),
  );
  if (!id) return undefined;
  const def = actionById(id)!;
  const params: Record<string, string> = {};
  for (const name of def.params) {
    const v = await ui.input(`${def.label}: ${name} (leave empty to skip)`, {
      validate: (x) => (x === '' || /^[A-Za-z0-9_@.:/#+-]{1,200}$/.test(x.trim()) ? undefined : 'Plain letters, digits and . _ @ : / # + - only.'),
    });
    if (v === undefined) return undefined;
    if (v.trim()) params[name] = v.trim();
  }
  return { behaviour: id, params };
}

async function promptOutput(ui: AutomationUi): Promise<Recipe['output'] | undefined> {
  const type = await ui.pick('Where should the result go?', [
    { label: 'The automations feed (inbox)', value: OUTPUT_KINDS[0] },
    { label: 'A notification', value: OUTPUT_KINDS[1] },
    { label: 'A report file in storage', value: OUTPUT_KINDS[2] },
  ]);
  return type ? { type } : undefined;
}

// --- the commands -----------------------------------------------------------------

export class AutomationManager {
  constructor(private readonly deps: ManagerDeps) {}

  /** `J.O.B.S: Automations` */
  async open(): Promise<void> {
    const { engine, ui } = this.deps;
    await engine.reload();
    const items: PickItem<Recipe | typeof NEW | typeof FILE | typeof RUNS>[] = [
      ...engine.list().map(recipeLabel),
      { label: '$(add) Add an automation', value: NEW },
      { label: '$(history) Recent runs', value: RUNS },
      { label: '$(json) Open the recipes file', description: 'hand-editable JSON', value: FILE },
    ];
    const chosen = await ui.pick('J.O.B.S: Automations', items);
    if (chosen === undefined) return;
    if (chosen === NEW) {
      await this.add();
      return;
    }
    if (chosen === FILE) return ui.openRecipesFile();
    if (chosen === RUNS) return this.showRuns();
    return this.manage(chosen);
  }

  private async manage(recipe: Recipe): Promise<void> {
    const { ui, engine } = this.deps;
    const action = await ui.pick<'run' | 'edit' | 'pause' | 'export' | 'delete'>(recipe.name, [
      { label: '$(play) Run now', description: actionById(recipe.action.behaviour)?.writes ? 'will ask for approval' : undefined, value: 'run' },
      { label: '$(edit) Edit', value: 'edit' },
      { label: recipe.paused ? '$(play-circle) Resume' : '$(debug-pause) Pause', value: 'pause' },
      { label: '$(github) Export as GitHub workflow', value: 'export' },
      { label: '$(trash) Delete', value: 'delete' },
    ]);
    if (!action) return;
    if (action === 'run') await engine.runNow(recipe.id);
    else if (action === 'pause') await this.setPaused(recipe, !recipe.paused);
    else if (action === 'delete') await this.remove(recipe);
    else if (action === 'edit') await this.edit(recipe);
    else await this.exportRecipe(recipe);
  }

  async add(): Promise<Recipe | undefined> {
    const { ui, engine } = this.deps;
    const name = await ui.input('Name this automation', { placeHolder: 'Fetch my Jira tickets', validate: (v) => (v.trim() ? undefined : 'A name is needed.') });
    if (!name?.trim()) return undefined;
    const trigger = await promptTrigger(ui);
    if (!trigger) return undefined;
    const action = await promptAction(ui);
    if (!action) return undefined;
    const output = await promptOutput(ui);
    if (!output) return undefined;
    const taken = new Set(engine.list().map((r) => r.id));
    const id = uniqueId(slugify(name), taken);
    const checked = validateRecipe({ id, name: name.trim(), paused: false, trigger, action, output });
    if (!checked.recipe || !ID_PATTERN.test(id)) {
      ui.warn(`J.O.B.S: that automation is not valid. ${checked.errors[0] ?? ''}`);
      return undefined;
    }
    await engine.upsert(checked.recipe);
    ui.info(`J.O.B.S: added "${checked.recipe.name}" - ${describeTrigger(checked.recipe)}. ${this.nextRunText(checked.recipe)}`);
    return checked.recipe;
  }

  async edit(recipe: Recipe): Promise<void> {
    const { ui, engine } = this.deps;
    const field = await ui.pick<'name' | 'trigger' | 'action' | 'output'>(`Edit "${recipe.name}"`, [
      { label: 'Name', value: 'name' },
      { label: 'When it runs', description: describeTrigger(recipe), value: 'trigger' },
      { label: 'What it does', description: recipe.action.behaviour, value: 'action' },
      { label: 'Where the result goes', description: recipe.output.type, value: 'output' },
    ]);
    if (!field) return;
    const next: Recipe = JSON.parse(JSON.stringify(recipe)) as Recipe;
    if (field === 'name') {
      const n = await ui.input('Name', { value: recipe.name, validate: (v) => (v.trim() ? undefined : 'A name is needed.') });
      if (!n?.trim()) return;
      next.name = n.trim();
    } else if (field === 'trigger') {
      const t = await promptTrigger(ui, recipe.trigger);
      if (!t) return;
      next.trigger = t;
    } else if (field === 'action') {
      const a = await promptAction(ui);
      if (!a) return;
      next.action = a;
    } else {
      const o = await promptOutput(ui);
      if (!o) return;
      next.output = o;
    }
    const checked = validateRecipe(next);
    if (!checked.recipe) {
      ui.warn(`J.O.B.S: that change is not valid. ${checked.errors[0] ?? ''}`);
      return;
    }
    await engine.upsert(checked.recipe);
    ui.info(`J.O.B.S: updated "${checked.recipe.name}". ${this.nextRunText(checked.recipe)}`);
  }

  async setPaused(recipe: Recipe, paused: boolean): Promise<void> {
    await this.deps.engine.setPaused(recipe.id, paused);
    this.deps.ui.info(paused ? `J.O.B.S: "${recipe.name}" is paused. It will not run until you resume it.` : `J.O.B.S: "${recipe.name}" is active. ${this.nextRunText({ ...recipe, paused: false })}`);
  }

  async remove(recipe: Recipe): Promise<void> {
    if (!(await this.deps.ui.confirm(`Delete the automation "${recipe.name}"?`, 'Delete'))) return;
    await this.deps.engine.remove(recipe.id);
    this.deps.ui.info(`J.O.B.S: deleted "${recipe.name}".`);
  }

  private nextRunText(recipe: Recipe): string {
    if (recipe.paused) return 'It is paused.';
    if (recipe.trigger.type !== 'time') return 'It runs when that happens while VS Code is open.';
    const next = nextSlot(recipe.trigger, this.deps.now());
    return next ? `Next run ${new Date(next).toLocaleString()} (only while VS Code is open; a missed run catches up once on open).` : '';
  }

  /** `J.O.B.S: Export automation as GitHub workflow` */
  async exportWorkflow(): Promise<void> {
    const { engine, ui } = this.deps;
    await engine.reload();
    const recipes = engine.list();
    if (recipes.length === 0) {
      ui.info('J.O.B.S: there are no automations to export yet. Add one first.');
      return;
    }
    const recipe = await ui.pick('Export which automation?', recipes.map(recipeLabel));
    if (recipe) await this.exportRecipe(recipe);
  }

  async exportRecipe(recipe: Recipe): Promise<void> {
    const { ui } = this.deps;
    try {
      const out = compileWorkflow(recipe, this.deps.now());
      const saved = await ui.saveText(out.fileName, out.yaml);
      if (!saved) return;
      ui.info(`J.O.B.S: wrote ${saved}. ${out.notes.join(' ')}`);
    } catch (err) {
      if (err instanceof WorkflowCompileError) ui.warn(`J.O.B.S: ${err.message}`);
      else throw err;
    }
  }

  async showRuns(): Promise<void> {
    const runs = await this.deps.recentRuns(30);
    const lines = runs.length
      ? runs
          .slice()
          .reverse()
          .map((r) => `- ${new Date(r.at).toLocaleString()} - ${r.recipeId} (${r.behaviour}) - ${r.status}${r.detail ? `: ${r.detail}` : ''} [${r.reason}]`)
      : ['No runs yet.'];
    await this.deps.ui.showText('J.O.B.S: Automation runs', `# Recent automation runs\n\n${lines.join('\n')}\n`);
  }
}
