// One Claude status for the whole extension (PR 12.5), kept by the service
// worker while Model server is Claude, as src/llm/ollamaStatus.ts is for
// Ollama: fine, or a problem that every request would hit until the user
// fixes it, namely the helper is not installed, Claude Code is signed out, or
// the plan's usage limit is reached.
//
// It is learned from the result of every request (a click, a hover, Explain
// ahead, a chat question: `report`). While there is a problem, background
// work is paused (src/explain/prefetchQueue.ts) and every PR tab shows one
// banner with the fix (src/statusBanner.ts); for the usage limit it says
// when the limit resets and offers Use Ollama until then. It goes when a
// request succeeds, when the banner's Try again finds Claude Code ready
// (`check`, the helper's `status`, which sends no prompt), or when the limit
// has reset.
//
// The status is kept in chrome.storage.local, under CLAUDE_STATUS_KEY, with
// the banner's words already written, so the content script (which cannot
// share runtime code with the worker, see src/content.ts) only shows them.
//
// It knows nothing about Chrome: the worker passes in the check, the clock,
// the timer and the storage, so the tests drive it with fakes.

import type { StatusReply } from './claudeCodeClient';
import { llmErrorKind, resetText } from './describeLlmError';
import type { LlmErrorKind } from './types';

/** The problems the banner is for: each one stops every request until it is fixed. */
export const CLAUDE_PROBLEMS = ['helper-missing', 'claude-signed-out', 'usage-limit'] as const;
export type ClaudeProblem = (typeof CLAUDE_PROBLEMS)[number];

export type ClaudeStatus =
  | { state: 'ok' }
  | {
      state: ClaudeProblem;
      /** The banner's words. */
      message: string;
      fix: string;
      /** A command to run, shown as code after the fix. */
      command?: string;
      /** For usage-limit: when it resets (an ISO time), when Claude Code said. */
      resetsAt?: string;
    };

/** The chrome.storage.local key holding the status, which the content script follows. */
export const CLAUDE_STATUS_KEY = 'claudeStatus';

export const CLAUDE_OK: ClaudeStatus = Object.freeze({ state: 'ok' });

const isProblem = (kind: unknown): kind is ClaudeProblem =>
  (CLAUDE_PROBLEMS as readonly unknown[]).includes(kind);

/** The banner's status for a problem. */
export function claudeProblem(
  kind: ClaudeProblem,
  resetsAt?: string,
  now: Date = new Date(),
): ClaudeStatus {
  switch (kind) {
    case 'helper-missing':
      return {
        state: kind,
        message: 'The Claude Code helper is not installed.',
        fix: 'In the PR Explainer folder, run',
        command: 'npm run helper:install',
      };
    case 'claude-signed-out':
      return {
        state: kind,
        message: 'Claude Code is not signed in.',
        fix: 'Sign in with your Claude account, then press Try again:',
        command: 'claude auth login',
      };
    case 'usage-limit':
      return {
        state: kind,
        message: "You have reached your Claude plan's usage limit.",
        fix: resetText(resetsAt, now),
        ...(validTime(resetsAt) && { resetsAt }),
      };
  }
}

/** Whether `value` is an ISO time the Date parser reads. */
function validTime(value: string | undefined): value is string {
  return typeof value === 'string' && !Number.isNaN(new Date(value).getTime());
}

/** The parts of an explain, hunk or chat result that say something about Claude. */
export interface ClaudeResultLike {
  status: string;
  kind?: LlmErrorKind;
  /** For usage-limit: when it resets. */
  resetsAt?: string;
  /** An explanation from the cache, which says nothing about Claude. */
  cached?: unknown;
  /** The model that answered a hunk (PR 10.5): set only when it was asked. */
  model?: string;
}

/** The kinds of error only a Claude request fails with. */
const CLAUDE_KINDS: readonly (LlmErrorKind | undefined)[] = [
  ...CLAUDE_PROBLEMS,
  'claude-unavailable',
  'claude-error',
];

/**
 * Whether a result came from a Claude request (review on #90): an answer
 * marked as sent to Anthropic, or a failure only Claude gives. The worker
 * tells the Claude status only these, and Ollama's only the others, so a
 * slow answer from before a switch never speaks for the server now picked.
 */
export function isClaudeResult(result: ClaudeResultLike & { sentTo?: unknown }): boolean {
  if (result.status === 'failed') return CLAUDE_KINDS.includes(result.kind);
  return result.sentTo === 'anthropic';
}

/**
 * Which status a finished request is told to (review on #90): Claude's for
 * a Claude result while Claude is in use, Ollama's for any other result
 * while it is not, and neither for a result from the server not in use,
 * such as a slow answer that started before a switch.
 */
export function statusFor(
  result: ClaudeResultLike & { sentTo?: unknown },
  usingClaude: boolean,
): 'claude' | 'ollama' | 'neither' {
  // A hunk nobody answered (too big to send, or all from the cache) came
  // from neither server (review on #90).
  if (result.status === 'hunk' && result.model === undefined) return 'neither';
  const claude = isClaudeResult(result);
  if (claude) return usingClaude ? 'claude' : 'neither';
  return usingClaude ? 'neither' : 'ollama';
}

/** What a request's result says about Claude: a problem, fine, or nothing. */
export function claudeStateOfResult(result: ClaudeResultLike): ClaudeProblem | 'ok' | undefined {
  if (result.status === 'failed') return isProblem(result.kind) ? result.kind : undefined;
  // A hunk's model is set only when the model answered (review on #90): one
  // answered from the cache, or too big to send, says nothing about Claude.
  if (result.status === 'hunk') return result.model !== undefined ? 'ok' : undefined;
  if (result.status === 'done') return result.cached === undefined ? 'ok' : undefined;
  return undefined;
}

/** What the helper's `status` (or its failure) says: a problem, or fine. */
export function claudeStateOfCheck(
  reply: StatusReply | undefined,
  error?: unknown,
): ClaudeProblem | 'ok' | undefined {
  if (error !== undefined) {
    const kind = llmErrorKind(error);
    return isProblem(kind) ? kind : undefined;
  }
  if (!reply) return undefined;
  if (reply.problem === null) return 'ok';
  return reply.problem === 'signed-out' ? 'claude-signed-out' : undefined;
}

/** A stored status read back, or undefined when it is not one (it is checked, not trusted). */
export function toClaudeStatus(value: unknown): ClaudeStatus | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (v.state === 'ok') return CLAUDE_OK;
  if (!isProblem(v.state) || typeof v.message !== 'string' || typeof v.fix !== 'string') {
    return undefined;
  }
  return {
    state: v.state,
    message: v.message,
    fix: v.fix,
    ...(typeof v.command === 'string' && v.command && { command: v.command }),
    ...(typeof v.resetsAt === 'string' && validTime(v.resetsAt) && { resetsAt: v.resetsAt }),
  };
}

/** The part of chrome.storage.local this code uses. */
export interface ClaudeStatusStorage {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface ClaudeStatusDeps {
  storage: ClaudeStatusStorage;
  /** The helper's `status`: sends no prompt. */
  check(): Promise<StatusReply>;
  /** Clock in milliseconds. */
  now?: () => number;
  /** Runs `run` after `ms`; returns a way to cancel it. Defaults to setTimeout. */
  later?: (run: () => void, ms: number) => () => void;
  /** Hears each change of status, including one read back from storage on start. */
  onChange?(status: ClaudeStatus): void;
}

export interface ClaudeStatusTracker {
  current(): ClaudeStatus;
  /** What a Claude request's result found. */
  report(result: ClaudeResultLike): void;
  /**
   * The banner's Try again: asks the helper. A problem it cannot see (the
   * usage limit) stays until its reset time, or until a request succeeds.
   */
  check(): Promise<ClaudeStatus>;
  /** Forgets any problem: Model server moved off Claude. */
  clear(): void;
  /** Settles once what was stored before is read (for tests). */
  ready: Promise<void>;
}

/** The longest wait setTimeout takes; a later reset is checked again then. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export function createClaudeStatus(deps: ClaudeStatusDeps): ClaudeStatusTracker {
  const now = deps.now ?? Date.now;
  const later =
    deps.later ??
    ((run: () => void, ms: number) => {
      const id = setTimeout(run, ms);
      return () => clearTimeout(id);
    });
  let current: ClaudeStatus = CLAUDE_OK;
  let cancelReset: (() => void) | undefined;
  let changedSinceStart = false;
  // Bumped by clear(), so a check still running when Claude was left says nothing (review on #90).
  let generation = 0;

  /** A usage limit whose reset time has passed. */
  const expired = (status: ClaudeStatus) =>
    status.state === 'usage-limit' &&
    status.resetsAt !== undefined &&
    new Date(status.resetsAt).getTime() <= now();

  const set = (next: ClaudeStatus, store = true) => {
    if (expired(next)) next = CLAUDE_OK;
    cancelReset?.();
    cancelReset = undefined;
    if (next.state === 'usage-limit' && next.resetsAt) {
      const wait = Math.min(MAX_TIMER_MS, new Date(next.resetsAt).getTime() - now());
      cancelReset = later(() => set(current), Math.max(0, wait));
    }
    const same = JSON.stringify(next) === JSON.stringify(current);
    current = next;
    if (same) return;
    if (store) void deps.storage.set({ [CLAUDE_STATUS_KEY]: next }).catch(() => undefined);
    deps.onChange?.(next);
  };

  const found = (state: ClaudeProblem | 'ok' | undefined, resetsAt?: string) => {
    if (state === undefined) return;
    changedSinceStart = true;
    set(state === 'ok' ? CLAUDE_OK : claudeProblem(state, resetsAt, new Date(now())));
  };

  const ready = deps.storage.get([CLAUDE_STATUS_KEY]).then(
    (stored) => {
      const status = toClaudeStatus(stored[CLAUDE_STATUS_KEY]);
      if (!status || changedSinceStart) return;
      // A limit that reset while the worker was stopped goes for every tab.
      if (expired(status)) {
        void deps.storage.set({ [CLAUDE_STATUS_KEY]: CLAUDE_OK }).catch(() => undefined);
      }
      set(status, false);
    },
    () => undefined,
  );

  return {
    current: () => current,
    report: (result) => found(claudeStateOfResult(result), result.resetsAt),
    async check() {
      if (current.state === 'ok') return current;
      const asked = generation;
      let state: ClaudeProblem | 'ok' | undefined;
      try {
        state = claudeStateOfCheck(await deps.check());
      } catch (error) {
        state = claudeStateOfCheck(undefined, error);
      }
      if (asked !== generation) return current;
      // The helper cannot see the usage limit: one with a reset time stays
      // until then; without one, the next request says if it is still reached.
      if (current.state === 'usage-limit' && current.resetsAt !== undefined && state === 'ok') {
        set(current);
        return current;
      }
      found(state);
      return current;
    },
    clear: () => {
      generation++;
      changedSinceStart = true;
      set(CLAUDE_OK);
    },
    ready,
  };
}
