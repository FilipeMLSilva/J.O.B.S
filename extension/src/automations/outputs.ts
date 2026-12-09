// E7: where a run's result goes. `notification` shows it, `report` writes a
// markdown file under global storage, `inbox` adds it to the automations feed
// (read from the `J.O.B.S: Automations` picker) and tells the person.
// Free of `vscode`.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Recipe } from './model.js';
import type { ActionResult, NoticePort, OutputPort } from './ports.js';

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const MAX_TEXT = 6000;

export function cleanText(text: string, max = MAX_TEXT): string {
  const t = text.replace(CONTROL, '').trim();
  return t.length <= max ? t : `${t.slice(0, max)}\n[shortened to ${max} characters]`;
}

function firstLine(text: string, max = 240): string {
  const line = cleanText(text).split('\n').find((l) => l.trim()) ?? '';
  return line.length <= max ? line : `${line.slice(0, max)}...`;
}

export function reportFileName(recipeId: string, at: number): string {
  const stamp = new Date(at).toISOString().replace(/[:.]/g, '-');
  return `${recipeId}_${stamp}.report.md`;
}

export class FileOutput implements OutputPort {
  constructor(
    private readonly dataDir: string,
    private readonly now: () => number,
    private readonly notice: NoticePort,
  ) {}

  async deliver(recipe: Recipe, result: ActionResult, runId: string): Promise<string> {
    const body = cleanText(result.text);
    switch (recipe.output.type) {
      case 'notification': {
        this.notice.info(`J.O.B.S Automations - ${recipe.name}: ${firstLine(body)}`);
        return 'notification';
      }
      case 'report': {
        const dir = path.join(this.dataDir, 'reports');
        await fs.mkdir(dir, { recursive: true });
        const file = path.join(dir, reportFileName(recipe.id, this.now()));
        const md = `# ${recipe.name.replace(CONTROL, '')}\n\n_Run ${runId} at ${new Date(this.now()).toISOString()}_\n\n${body}\n`;
        await fs.writeFile(file, md, 'utf8');
        this.notice.info(`J.O.B.S Automations - ${recipe.name}: report saved to ${file}`);
        return file;
      }
      default: {
        await fs.mkdir(this.dataDir, { recursive: true });
        const entry = { at: this.now(), recipeId: recipe.id, name: recipe.name, runId, text: body };
        await fs.appendFile(path.join(this.dataDir, 'inbox-feed.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
        this.notice.info(`J.O.B.S Automations - ${recipe.name}: ${firstLine(body)} (added to the automations feed)`);
        return 'inbox';
      }
    }
  }
}

/** The latest feed entries, newest first. */
export async function readFeed(dataDir: string, limit: number): Promise<{ at: number; name: string; text: string }[]> {
  let text: string;
  try {
    text = await fs.readFile(path.join(dataDir, 'inbox-feed.jsonl'), 'utf8');
  } catch {
    return [];
  }
  const out: { at: number; name: string; text: string }[] = [];
  for (const line of text.split('\n').filter(Boolean).slice(-limit).reverse()) {
    try {
      const v = JSON.parse(line) as { at: number; name: string; text: string };
      out.push({ at: v.at, name: v.name, text: v.text });
    } catch {
      // skip a torn line
    }
  }
  return out;
}
