// close-out: the one "Filled from chat" tag. The frames (`v23-c-create-chat`, `v23-c-action-chat`) word it "Filled from chat · just now": a quiet chip that says
// where the text came from and how long ago, never only that it came from chat. Create, Batch and the focus panel all draw it from here.

import { esc } from '../cockpit/focus.js';
import type { FilledFromChat } from './cockpit/types.js';

/** "just now", "3 m", "2 h": how long ago the chat filled it. */
export function filledAge(at: number, now: number): string {
  const min = Math.floor(Math.max(0, now - at) / 60_000);
  return min < 1 ? 'just now' : min < 60 ? `${min} m ago` : `${Math.floor(min / 60)} h ago`;
}

/** The chip: `Filled from chat · just now`, the text of what changed in its title. */
export const filledTag = (f: FilledFromChat, now: number = Date.now()): string => `<span class="chip" title="${esc(f.text)}">Filled from chat · ${filledAge(f.at, now)}</span>`;
