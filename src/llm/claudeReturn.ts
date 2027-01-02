// Use Ollama until then (PR 12.5): the Claude banner's button for a reached
// usage limit. It sets Model server to Ollama, and when the limit resets it
// sets it back to Claude, with a chrome.alarms alarm (which needs the
// `alarms` permission, with no install warning). Without a reset time it
// only switches to Ollama.
//
// The time is kept in chrome.storage.local, so a worker that Chrome stopped,
// or a browser that was closed when the alarm was due, still goes back once
// it starts (`resume`). It goes back only if Model server is still Ollama:
// the user picking Chrome built-in or Claude in the meantime forgets it.
//
// It knows nothing about Chrome: the worker passes in the alarms, storage and
// settings, so the tests drive it with fakes.

import type { ModelServer } from '../settings';

/** The chrome.storage.local key of the time to go back to Claude, an ISO time. */
export const CLAUDE_RETURN_KEY = 'claudeReturnAt';
/** The alarm's name. */
export const CLAUDE_RETURN_ALARM = 'claude-return';

/** The part of chrome.alarms this code uses. */
export interface AlarmsLike {
  create(name: string, info: { when: number }): unknown;
  clear(name: string): unknown;
}

export interface ClaudeReturnDeps {
  storage: {
    get(keys: string[]): Promise<Record<string, unknown>>;
    set(items: Record<string, unknown>): Promise<void>;
  };
  alarms: AlarmsLike;
  modelServer(): Promise<ModelServer>;
  saveModelServer(server: ModelServer): Promise<unknown>;
  now?: () => number;
}

export interface ClaudeReturn {
  /** Switches to Ollama, and back to Claude at `resetsAt` when it is known. */
  useOllamaUntil(resetsAt: string | undefined): Promise<{ returnsAt: string | null }>;
  /** The alarm rang, or the worker started: goes back to Claude if it is time. */
  resume(): Promise<boolean>;
  /** Forgets the return: the user picked another Model server. */
  forget(): Promise<void>;
}

export function createClaudeReturn(deps: ClaudeReturnDeps): ClaudeReturn {
  const now = deps.now ?? Date.now;
  const forget = async () => {
    await deps.storage.set({ [CLAUDE_RETURN_KEY]: null });
    await deps.alarms.clear(CLAUDE_RETURN_ALARM);
  };
  return {
    async useOllamaUntil(resetsAt) {
      const when = resetsAt ? new Date(resetsAt).getTime() : NaN;
      // Saved first, so the change of Model server it causes does not forget it.
      if (Number.isFinite(when) && when > now()) {
        await deps.storage.set({ [CLAUDE_RETURN_KEY]: resetsAt });
        await deps.alarms.create(CLAUDE_RETURN_ALARM, { when });
      } else {
        await forget();
      }
      await deps.saveModelServer('ollama');
      return { returnsAt: Number.isFinite(when) && when > now() ? resetsAt! : null };
    },
    async resume() {
      const stored = (await deps.storage.get([CLAUDE_RETURN_KEY]))[CLAUDE_RETURN_KEY];
      if (typeof stored !== 'string' || stored === '') return false;
      const when = new Date(stored).getTime();
      if (Number.isFinite(when) && when > now()) {
        // Not yet: make sure the alarm is set (it is kept across restarts, but cheap to set).
        await deps.alarms.create(CLAUDE_RETURN_ALARM, { when });
        return false;
      }
      await forget();
      if ((await deps.modelServer()) !== 'ollama') return false;
      await deps.saveModelServer('claude');
      return true;
    },
    forget,
  };
}
