// Claude's Explain on hover and Explain ahead in the content script (PR 12.5).
// With Claude picked, they are Claude's own settings, off by default and on
// only once this computer accepted background work for Claude; Ollama's stay
// as saved. The service worker works that out (serverSettings) and keeps the
// result in chrome.storage.local under CLAUDE_MODE_KEY, which this follows,
// so the page never reads Claude's consents itself. The worker's queue and
// handlers check the same again before anything is sent.
//
// The content script cannot import src/settings.ts (see src/content.ts), so
// this keeps its own copy of the key and the check; claudeMode.test.ts checks
// they agree.

import type { StorageChangedEvent } from './enabledState';
import type { AheadMode, ClaudeMode, CLAUDE_MODE_KEY as WORKER_MODE_KEY } from './settings';

export const CLAUDE_MODE_KEY: typeof WORKER_MODE_KEY = 'claudeMode';

const AHEAD: readonly AheadMode[] = ['off', 'screen', 'pr'];

/** Not Claude: the page uses Ollama's settings. Also what anything unreadable means. */
export const NOT_CLAUDE: ClaudeMode = Object.freeze({
  using: false,
  explainOnHover: false,
  explainAhead: 'off',
});

/** A stored mode read back (it is checked, not trusted). */
export function claudeModeOfStored(value: unknown): ClaudeMode {
  if (typeof value !== 'object' || value === null) return NOT_CLAUDE;
  const v = value as Record<string, unknown>;
  if (v.using !== true) return NOT_CLAUDE;
  return {
    using: true,
    explainOnHover: v.explainOnHover === true,
    explainAhead: AHEAD.includes(v.explainAhead as AheadMode)
      ? (v.explainAhead as AheadMode)
      : 'off',
  };
}

export interface ClaudeModeFollower {
  current(): ClaudeMode;
  /** Explain on hover as the page uses it: Claude's with Claude, else `ollama`. */
  hover(ollama: boolean): boolean;
  /** Explain ahead as the page uses it: Claude's with Claude, else `ollama`. */
  ahead(ollama: AheadMode): AheadMode;
}

/**
 * Reads the mode from chrome.storage.local, then hears about every change.
 * Until the read answers it is Claude with nothing on, so a page never sends
 * background work to Claude before it knows; a save that arrives first wins.
 */
export function followClaudeMode(
  storage: { get(keys: string[]): Promise<Record<string, unknown>> },
  events: StorageChangedEvent,
  onChange?: (mode: ClaudeMode) => void,
): ClaudeModeFollower {
  let current: ClaudeMode = { using: true, explainOnHover: false, explainAhead: 'off' };
  let changed = false;
  const update = (value: unknown) => {
    const next = claudeModeOfStored(value);
    const same = JSON.stringify(next) === JSON.stringify(current);
    current = next;
    if (!same) onChange?.(next);
  };
  events.addListener((changes, areaName) => {
    if (areaName !== 'local' || !Object.hasOwn(changes, CLAUDE_MODE_KEY)) return;
    changed = true;
    update(changes[CLAUDE_MODE_KEY]?.newValue);
  });
  storage.get([CLAUDE_MODE_KEY]).then(
    (stored) => {
      if (!changed) update(stored[CLAUDE_MODE_KEY]);
    },
    // Unread, it stays Claude with nothing on.
    () => undefined,
  );
  return {
    current: () => current,
    hover: (ollama) => (current.using ? current.explainOnHover : ollama),
    ahead: (ollama) => (current.using ? current.explainAhead : ollama),
  };
}
