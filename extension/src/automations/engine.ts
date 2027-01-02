// E7 automation engine: evaluates recipes against the clock and runs them.
//
// Invariants (each has a test):
//  - A run happens at most once per due slot. The schedule is marked handled
//    BEFORE the action starts, so a crash, a retry or a second tick cannot run
//    it again. Any number of missed slots make up exactly one catch-up run,
//    and a catch-up always says so (a notice), never silently.
//  - Two windows on the same storage folder share the recipes, not the memory.
//    A due slot or an event is therefore CLAIMED in the store first, and only
//    the window that gets it runs it.
//  - A paused recipe never fires on a schedule or an event.
//  - A writing action (looked up in the catalog, never trusted from the
//    recipe) asks for approval at run time, whatever the trigger, and runs
//    only on an explicit yes. A declined, failed or missing approval runs
//    nothing.
//  - Every run goes through: kill switch, degraded mode, budget guard (when
//    the action costs a model call), then approval (when it writes), then the
//    action, then the output. Each step is traced. A failure writes an
//    incident report.
// Free of `vscode`.

import { actionById, type ActionDef } from './actions.js';
import type { AutomationEvent, Recipe, RecipesFile } from './model.js';
import { describeTrigger, dueRun } from './schedule.js';
import type { AutomationPorts, IncidentKind, IncidentStage, RecipeState, RunReason, RunRecord, StateFile } from './ports.js';

export const TICK_MS = 30_000;
const MAX_SEEN_EVENTS = 200;

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function triggerSignature(recipe: Recipe): string {
  return JSON.stringify(recipe.trigger);
}

export class AutomationEngine {
  private state: StateFile = {};
  private recipes: Recipe[] = [];
  private lastProblems = '';
  private readonly inFlight = new Set<string>();
  private stopTimer: (() => void) | undefined;
  private ticking = false;
  private editorOpenedFired = false;
  private started = false;

  constructor(private readonly ports: AutomationPorts) {}

  /** Starts the ticker. The first tick is the catch-up on open; then `editorOpened` recipes fire. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.state = await this.ports.store.loadState();
    await this.reload();
    await this.tick();
    await this.onEvent('editorOpened', 'session');
    this.stopTimer = this.ports.timer.every(TICK_MS, () => void this.tick());
  }

  stop(): void {
    this.stopTimer?.();
    this.stopTimer = undefined;
    this.started = false;
  }

  list(): Recipe[] {
    return this.recipes;
  }

  /** Reads the recipes file again (hand edits take effect on the next tick). */
  async reload(): Promise<void> {
    const loaded = await this.ports.store.loadRecipes();
    const problemKey = loaded.problems.join('|');
    if (problemKey && problemKey !== this.lastProblems) {
      this.ports.notice.warn(`J.O.B.S Automations: the recipes file has problems. ${loaded.problems.slice(0, 3).join('; ')}${loaded.problems.length > 3 ? ' ...' : ''}`);
      if (loaded.unreadable) await this.reportIncident('', 'trigger', 'recipe_unreadable');
    }
    this.lastProblems = problemKey;
    if (!loaded.unreadable) this.recipes = loaded.file.recipes;
  }

  private async saveState(): Promise<void> {
    await this.ports.store.saveState(this.state);
  }

  private stateFor(recipe: Recipe, now: number): RecipeState {
    let s = this.state[recipe.id];
    const sig = triggerSignature(recipe);
    if (!s) {
      s = { handledUpTo: now, seenEvents: [], sig };
      this.state[recipe.id] = s;
    } else if (s.sig !== sig) {
      // The schedule was edited: it starts from now, so an edit never fires a stale slot.
      s.handledUpTo = now;
      s.sig = sig;
    }
    return s;
  }

  /** Evaluates every time recipe against the clock. Safe to call as often as wanted. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.reload();
      const now = this.ports.now();
      let dirty = false;
      const toRun: { recipe: Recipe; reason: RunReason; slotMs: number; notice?: string }[] = [];
      for (const recipe of this.recipes) {
        const before = JSON.stringify(this.state[recipe.id]);
        const s = this.stateFor(recipe, now);
        if (recipe.trigger.type === 'time') {
          if (recipe.paused) {
            // Paused time is not "missed" time: resuming starts from now.
            s.handledUpTo = now;
          } else {
            const due = dueRun(recipe, s.handledUpTo, now);
            if (due) {
              s.handledUpTo = now; // marked BEFORE the run: at most once
              if (due.catchUp) {
                const when = new Date(due.slotMs).toISOString();
                const more = due.skipped > 0 ? ` ${due.skipped} earlier missed run(s) were skipped; only the latest runs, once.` : '';
                toRun.push({
                  recipe,
                  reason: 'catch-up',
                  slotMs: due.slotMs,
                  notice: `J.O.B.S Automations: "${recipe.name}" was due ${when} (${describeTrigger(recipe)}) while VS Code was not running. Running it now, once.${more}`,
                });
              } else toRun.push({ recipe, reason: 'schedule', slotMs: due.slotMs });
            }
          }
        }
        if (JSON.stringify(this.state[recipe.id]) !== before) dirty = true;
      }
      if (dirty) await this.saveState();
      for (const item of toRun) {
        if (!(await this.claim(item.recipe, `time|${item.recipe.id}|${triggerSignature(item.recipe)}|${item.slotMs}`))) continue; // another window has it
        if (item.notice) this.ports.notice.info(item.notice);
        await this.run(item.recipe, item.reason);
      }
    } catch (err) {
      this.ports.notice.error(`J.O.B.S Automations: the scheduler hit an error. ${message(err)}`);
    } finally {
      this.ticking = false;
    }
  }

  /** Takes this start for this window. When that cannot be told, this recipe says so and does not run; the others go on. */
  private async claim(recipe: Recipe, key: string): Promise<boolean> {
    try {
      return await this.ports.store.claim(key);
    } catch (err) {
      this.ports.notice.error(`J.O.B.S Automations: "${recipe.name}" did not run: it could not be checked whether another window already ran it. ${message(err)}`);
      return false;
    }
  }

  /** An event happened. Runs every active recipe listening for it, once per `key`. */
  async onEvent(event: AutomationEvent, key: string): Promise<void> {
    if (event === 'editorOpened') {
      if (this.editorOpenedFired) return;
      this.editorOpenedFired = true;
    }
    const now = this.ports.now();
    for (const recipe of this.recipes) {
      if (recipe.paused || recipe.trigger.type !== 'event' || recipe.trigger.event !== event) continue;
      const s = this.stateFor(recipe, now);
      if (event !== 'editorOpened') {
        if (s.seenEvents.includes(key)) continue;
        s.seenEvents.push(key);
        if (s.seenEvents.length > MAX_SEEN_EVENTS) s.seenEvents.splice(0, s.seenEvents.length - MAX_SEEN_EVENTS);
        await this.saveState();
        if (!(await this.claim(recipe, `event|${recipe.id}|${event}|${key}`))) continue; // another window has it
      }
      await this.run(recipe, 'event');
    }
  }

  /** `Run now`. Skips the trigger only; the guards and the approval for a writing action still apply. */
  async runNow(id: string): Promise<RunRecord | undefined> {
    const recipe = this.recipes.find((r) => r.id === id);
    if (!recipe) {
      this.ports.notice.warn(`J.O.B.S Automations: there is no recipe "${id}".`);
      return undefined;
    }
    return this.run(recipe, 'manual');
  }

  // --- managing recipes ------------------------------------------------------

  private async mutate(fn: (file: RecipesFile) => void): Promise<void> {
    const loaded = await this.ports.store.loadRecipes();
    if (loaded.unreadable) throw new Error(`the recipes file is not valid, fix it by hand first (${loaded.problems[0] ?? 'unreadable'})`);
    fn(loaded.file);
    await this.ports.store.saveRecipes(loaded.file);
    this.recipes = loaded.file.recipes;
  }

  async upsert(recipe: Recipe): Promise<void> {
    await this.mutate((file) => {
      const i = file.recipes.findIndex((r) => r.id === recipe.id);
      if (i >= 0) file.recipes[i] = recipe;
      else file.recipes.push(recipe);
    });
    // New or edited: the schedule starts from now.
    this.state[recipe.id] = { handledUpTo: this.ports.now(), seenEvents: [], sig: triggerSignature(recipe) };
    await this.saveState();
  }

  async setPaused(id: string, paused: boolean): Promise<void> {
    await this.mutate((file) => {
      const r = file.recipes.find((x) => x.id === id);
      if (r) r.paused = paused;
    });
    const s = this.state[id];
    if (s) s.handledUpTo = this.ports.now();
    await this.saveState();
  }

  async remove(id: string): Promise<void> {
    await this.mutate((file) => {
      file.recipes = file.recipes.filter((r) => r.id !== id);
    });
    delete this.state[id];
    await this.saveState();
  }

  // --- one run ----------------------------------------------------------------

  private async trace(runId: string, step: string, detail?: string): Promise<void> {
    try {
      await this.ports.store.appendTrace({ runId, step, detail, at: this.ports.now() });
    } catch {
      // The trace is best effort; a full disk must not run the action twice or hide the outcome.
    }
  }

  private async reportIncident(recipeId: string, stage: IncidentStage, kind: IncidentKind): Promise<string | undefined> {
    try {
      return await this.ports.incident.report({ recipeId, stage, kind });
    } catch (err) {
      this.ports.notice.warn(`J.O.B.S Automations: could not write the incident report. ${message(err)}`);
      return undefined;
    }
  }

  private async finish(recipe: Recipe, runId: string, reason: RunReason, status: RunRecord['status'], detail?: string, output?: string): Promise<RunRecord> {
    const record: RunRecord = { runId, recipeId: recipe.id, behaviour: recipe.action.behaviour, reason, at: this.ports.now(), status, detail, output };
    await this.trace(runId, `end:${status}`, detail);
    try {
      await this.ports.store.appendRun(record);
    } catch (err) {
      this.ports.notice.warn(`J.O.B.S Automations: could not record the run. ${message(err)}`);
    }
    return record;
  }

  private async run(recipe: Recipe, reason: RunReason): Promise<RunRecord | undefined> {
    if (this.inFlight.has(recipe.id)) {
      this.ports.notice.warn(`J.O.B.S Automations: "${recipe.name}" is already running.`);
      return undefined;
    }
    this.inFlight.add(recipe.id);
    const runId = this.ports.newRunId();
    try {
      await this.trace(runId, 'start', `${recipe.id} via ${reason}`);
      // The catalog decides what the action is. The recipe never gets to say "read-only".
      const action: ActionDef | undefined = actionById(recipe.action.behaviour);
      if (!action) {
        this.ports.notice.error(`J.O.B.S Automations: "${recipe.name}" names a behaviour that does not exist, so nothing was run.`);
        await this.reportIncident(recipe.id, 'trigger', 'action_failed');
        return await this.finish(recipe, runId, reason, 'failed', 'unknown behaviour');
      }

      // 1. Kill switch, degraded mode, budget guard.
      let refusal: string | undefined;
      try {
        refusal = (await this.ports.guard.killSwitch()) ?? this.ports.guard.degraded() ?? (await this.ports.guard.budget(action));
      } catch (err) {
        // A guard that cannot answer is a refusal, never a pass.
        this.ports.notice.error(`J.O.B.S Automations: could not check the guards for "${recipe.name}", so it did not run. ${message(err)}`);
        await this.reportIncident(recipe.id, 'guard', 'guard_error');
        return await this.finish(recipe, runId, reason, 'refused', 'guard unavailable');
      }
      await this.trace(runId, 'guard', refusal ?? 'clear');
      if (refusal) {
        this.ports.notice.warn(`J.O.B.S Automations: "${recipe.name}" did not run. ${refusal}`);
        return await this.finish(recipe, runId, reason, 'refused', refusal);
      }

      // 2. A writing action needs approval at run time, whatever the trigger.
      if (action.writes) {
        let approved = false;
        try {
          approved = await this.ports.approval.request({
            recipeId: recipe.id,
            recipeName: recipe.name,
            behaviour: action.id,
            label: action.label,
            reason,
            params: recipe.action.params,
          });
        } catch (err) {
          this.ports.notice.error(`J.O.B.S Automations: could not ask for approval for "${recipe.name}", so it did not run. ${message(err)}`);
          await this.reportIncident(recipe.id, 'approval', 'approval_error');
          return await this.finish(recipe, runId, reason, 'declined', 'approval unavailable');
        }
        await this.trace(runId, 'approval', approved ? 'approved' : 'declined');
        if (!approved) {
          this.ports.notice.info(`J.O.B.S Automations: "${recipe.name}" writes, and was not approved, so it did not run.`);
          return await this.finish(recipe, runId, reason, 'declined', 'not approved');
        }
      }

      // 3. The action.
      let result;
      try {
        result = await this.ports.executor.run(action, recipe.action.params);
      } catch (err) {
        await this.trace(runId, 'action', 'threw');
        this.ports.notice.error(`J.O.B.S Automations: "${recipe.name}" failed. ${message(err)}`);
        await this.reportIncident(recipe.id, 'action', 'action_failed');
        return await this.finish(recipe, runId, reason, 'failed', 'action failed');
      }
      await this.trace(runId, 'action', result.refused ? 'refused' : result.failed ? 'reported failure' : 'ok');
      if (result.refused) {
        this.ports.notice.warn(`J.O.B.S Automations: "${recipe.name}" did not run. ${result.refused}`);
        return await this.finish(recipe, runId, reason, 'refused', result.refused.slice(0, 200));
      }
      if (result.failed) {
        this.ports.notice.error(`J.O.B.S Automations: "${recipe.name}" did not complete. ${result.text.slice(0, 200)}`);
        await this.reportIncident(recipe.id, 'action', 'action_failed');
        return await this.finish(recipe, runId, reason, 'failed', 'action reported failure');
      }

      // 4. The output.
      let where: string;
      try {
        where = await this.ports.output.deliver(recipe, result, runId);
      } catch (err) {
        await this.trace(runId, 'output', 'threw');
        this.ports.notice.error(`J.O.B.S Automations: "${recipe.name}" ran but its output failed. ${message(err)}`);
        await this.reportIncident(recipe.id, 'output', 'output_failed');
        return await this.finish(recipe, runId, reason, 'failed', 'output failed');
      }
      await this.trace(runId, 'output', where);
      return await this.finish(recipe, runId, reason, 'ok', undefined, where);
    } finally {
      this.inFlight.delete(recipe.id);
    }
  }
}
