// Claude through the user's own subscription (PR 12.2), behind the same
// LlmClient interface as Ollama and Chrome's built-in model, so explanations,
// hunks, the chat, Explain ahead and the Speed test use it without knowing
// which one answers.
//
// The extension never talks to Anthropic itself. It talks to the helper from
// PR 12.1 (helper/claudeHost.ts) through Chrome's native messaging: one
// `connectNative` port per request. The helper runs the user's own Claude
// Code, which holds the sign-in; no token or key passes through here.
//
// Claude Code takes no temperature or reply limit, so neither is sent. Max
// response length is still kept, as for Chrome's built-in model: the read
// stops at about that many tokens (estimated as the prompt budget is,
// src/explain/tokenBudget.ts), even inside one piece, as when the helper
// sends a whole answer at once; the port is closed, which ends Claude Code,
// and the answer is reported as cut off (`doneReason: "length"`).
//
// Each answer names the model that wrote it, as the helper reports it for
// that request (such as "claude-haiku-5-5"). An answer cut off before the
// helper said keeps the alias (such as "haiku") rather than borrow another
// request's model.
//
// The Ollama-only calls (loaded models, loading one) return nothing and do
// nothing: Claude Code has no model to load.

import type {
  ClaudeErrorKind,
  ClaudeModel,
  DoneReply,
  ErrorReply,
  HostReply,
  HostRequest,
  StatusReply,
} from '../../helper/claudeHost.ts';
import { estimateTokens } from '../explain/tokenBudget';
import type { RoundTripLog, TrackedRoundTrip } from '../net/roundTrips';
import {
  LlmError,
  type ChatMessage,
  type ChatOptions,
  type ChatReply,
  type ChatStreamEnd,
  type LlmClient,
  type LlmTimings,
  type ModelContext,
  type ModelInfo,
} from './types';

export type { ClaudeModel, StatusReply };

/** The name the helper is registered under with Chrome (helper/claudeHost.ts HOST_NAME). */
export const CLAUDE_HOST_NAME = 'com.pr_explainer.claude_code';

/** Claude Code's model aliases, each following the newest version Claude Code offers. */
export const CLAUDE_MODELS: readonly ClaudeModel[] = ['opus', 'sonnet', 'haiku'];

const MODEL_LABELS: Record<ClaudeModel, string> = {
  opus: 'Claude Opus',
  sonnet: 'Claude Sonnet',
  haiku: 'Claude Haiku',
};

/**
 * Each model's context window, prompt and reply together, in tokens. Claude
 * Code does not say, so this is the standard window of each. The prompt
 * budget (PR 6.2) is worked out from it.
 */
export const CLAUDE_CONTEXT_TOKENS: Record<ClaudeModel, number> = {
  opus: 200_000,
  sonnet: 200_000,
  haiku: 200_000,
};

export function isClaudeModel(name: string): name is ClaudeModel {
  return (CLAUDE_MODELS as readonly string[]).includes(name);
}

/** "Claude Haiku" for `haiku`, and for a reply's full name such as "claude-haiku-5-5". */
export function claudeModelLabel(name: string): string {
  if (isClaudeModel(name)) return MODEL_LABELS[name];
  const family = CLAUDE_MODELS.find((model) => name.toLowerCase().includes(model));
  return family ? MODEL_LABELS[family] : name;
}

/** The part of a native messaging port this client uses. */
export interface NativePortLike {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: () => void): void };
}

/** The part of chrome.runtime this client uses. `lastError` says why Chrome closed a port. */
export interface NativeRuntime {
  connectNative(application: string): NativePortLike;
  lastError?: { message?: string };
}

/**
 * Chrome's words when the helper is not registered, or is registered for
 * another extension ID. Either way, `npm run helper:install` fixes it.
 */
const HELPER_MISSING = /not found|forbidden|no such native application/i;

/** The error for a port Chrome closed before the helper's last reply. */
export function disconnectError(chromeMessage: string | undefined): LlmError {
  if (chromeMessage && HELPER_MISSING.test(chromeMessage)) {
    return new LlmError('helper-missing', 'The Claude Code helper is not installed.', {
      cause: chromeMessage,
    });
  }
  return new LlmError(
    'claude-error',
    `The Claude Code helper stopped before it answered${chromeMessage ? ` (${chromeMessage})` : ''}.`,
    { cause: chromeMessage },
  );
}

const UNAVAILABLE: readonly ClaudeErrorKind[] = [
  'not-installed',
  'console-account',
  'not-anthropic',
  'managed-policy',
];

/** A helper error as an LlmError, so describeLlmError can explain it. */
export function helperError(reply: ErrorReply): LlmError {
  const details = { cause: reply, ...(reply.resetsAt && { resetsAt: reply.resetsAt }) };
  if (reply.kind === 'signed-out') return new LlmError('claude-signed-out', reply.message, details);
  if (reply.kind === 'usage-limit') return new LlmError('usage-limit', reply.message, details);
  if (UNAVAILABLE.includes(reply.kind)) {
    return new LlmError('claude-unavailable', reply.message, { ...details, reason: reply.kind });
  }
  return new LlmError('claude-error', reply.message, details);
}

/**
 * The longest start of `text` that keeps `written + text` within `limit`
 * estimated tokens. The estimate only grows as text is added, so a binary
 * search finds it.
 */
export function fitToLimit(written: string, text: string, limit: number): string {
  if (estimateTokens(written + text) <= limit) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(written + text.slice(0, mid)) <= limit) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low);
}

function aborted(signal: AbortSignal): LlmError {
  return new LlmError('aborted', 'The request was cancelled.', { cause: signal.reason });
}

/**
 * Opens a port to the helper, sends `request`, and yields each reply as it
 * comes. Ends only by throwing: an LlmError when Chrome closes the port, or
 * `aborted` when `signal` is. Leaving the loop early, or aborting, closes the
 * port, which has the helper end Claude Code (Stop).
 */
async function* exchange(
  runtime: NativeRuntime,
  request: HostRequest,
  signal?: AbortSignal,
): AsyncGenerator<HostReply, never, undefined> {
  if (signal?.aborted) throw aborted(signal);
  let port: NativePortLike;
  try {
    port = runtime.connectNative(CLAUDE_HOST_NAME);
  } catch (error) {
    // Chrome throws here when the manifest has no nativeMessaging permission.
    throw disconnectError(error instanceof Error ? error.message : String(error));
  }
  const queue: unknown[] = [];
  let closed: { message: string | undefined } | null = null;
  let wake: (() => void) | null = null;
  const nudge = () => wake?.();
  port.onMessage.addListener((message) => {
    queue.push(message);
    nudge();
  });
  port.onDisconnect.addListener(() => {
    // Read here, or Chrome logs it as unchecked.
    closed = { message: runtime.lastError?.message };
    nudge();
  });
  signal?.addEventListener('abort', nudge);
  try {
    port.postMessage(request);
    for (;;) {
      if (signal?.aborted) throw aborted(signal);
      const next = queue.shift();
      if (next !== undefined) {
        yield next as HostReply;
        continue;
      }
      if (closed) throw disconnectError((closed as { message: string | undefined }).message);
      await new Promise<void>((resolve) => (wake = resolve));
      wake = null;
    }
  } finally {
    signal?.removeEventListener('abort', nudge);
    if (!closed) {
      try {
        port.disconnect();
      } catch {
        // Already gone.
      }
    }
  }
}

/** The helper's end-of-answer numbers, as the rest of the extension names them. */
function timingsOf(done: DoneReply): LlmTimings {
  const totalMs = done.durationMs ?? done.totalMs;
  return {
    ...(typeof totalMs === 'number' && { totalMs }),
    ...(done.inputTokens !== null && { promptTokens: done.inputTokens }),
    ...(done.outputTokens !== null && { answerTokens: done.outputTokens }),
  };
}

/** The system prompt, and the rest as user and assistant turns, as the helper takes them. */
function splitMessages(messages: ChatMessage[]): {
  system: string;
  turns: { role: 'user' | 'assistant'; content: string }[];
} {
  const system = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');
  const turns = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }));
  return { system, turns };
}

export interface ClaudeCodeClientOptions {
  /** chrome.runtime, read on each request; a fake in tests. */
  runtime?: () => NativeRuntime;
  /** Records each request for the debug window (PR 9.2). */
  roundTrips?: RoundTripLog;
}

export class ClaudeCodeClient implements LlmClient {
  private readonly runtime: () => NativeRuntime;
  private readonly roundTrips: RoundTripLog | undefined;

  constructor(options: ClaudeCodeClientOptions = {}) {
    this.runtime = options.runtime ?? (() => chrome.runtime);
    this.roundTrips = options.roundTrips;
  }

  /**
   * Whether Claude Code is installed and signed in, and what would stop an
   * answer (PR 12.3, the settings page). Sends no prompt. Throws an LlmError,
   * such as `helper-missing`, when the helper cannot be reached.
   */
  async status(options: { signal?: AbortSignal } = {}): Promise<StatusReply> {
    for await (const reply of exchange(this.runtime(), { type: 'status' }, options.signal)) {
      if (reply.type === 'status') return reply;
      if (reply.type === 'error') throw helperError(reply);
    }
    // exchange() never ends without a reply or an error.
    throw new LlmError('claude-error', 'The Claude Code helper sent back no status.');
  }

  async listModels(): Promise<ModelInfo[]> {
    return CLAUDE_MODELS.map((name) => ({ name }));
  }

  // Claude Code has no models to load: these say nothing and do nothing.
  async loadedModels(): Promise<string[]> {
    return [];
  }

  async runningModels(): Promise<never[]> {
    return [];
  }

  async loadedContextTokens(): Promise<undefined> {
    return undefined;
  }

  async loadModel(): Promise<void> {}

  async modelContext(model: string): Promise<ModelContext> {
    if (!isClaudeModel(model)) return { capabilities: ['completion'] };
    const window = CLAUDE_CONTEXT_TOKENS[model];
    return { maxTokens: window, configuredTokens: window, capabilities: ['completion'] };
  }

  async chat(messages: ChatMessage[], options: ChatOptions): Promise<ChatReply> {
    const stream = this.chatStream(messages, options);
    let content = '';
    let next = await stream.next();
    while (!next.done) {
      content += next.value;
      next = await stream.next();
    }
    const { model, timings } = next.value;
    return { content, model, ...(timings && { timings }) };
  }

  async *chatStream(
    messages: ChatMessage[],
    options: ChatOptions,
  ): AsyncGenerator<string, ChatStreamEnd, undefined> {
    const { model, signal, maxResponseTokens } = options;
    if (!model) throw new LlmError('no-model', 'No model was given.');
    if (!isClaudeModel(model)) {
      throw new LlmError(
        'claude-error',
        `Claude can answer with Opus, Sonnet or Haiku, not "${model}".`,
      );
    }
    const { system, turns } = splitMessages(messages);
    const request: HostRequest = { type: 'chat', model, system, messages: turns };
    const trip = this.track(request, messages);
    let written = '';
    // The model answering this request, once the helper says (review on #87).
    let answering: string | undefined;
    try {
      for await (const reply of exchange(this.runtime(), request, signal)) {
        if (reply.type === 'model') {
          if (reply.model) answering = reply.model;
        } else if (reply.type === 'text') {
          if (!reply.text) continue;
          const piece = maxResponseTokens
            ? fitToLimit(written, reply.text, maxResponseTokens)
            : reply.text;
          if (piece) {
            written += piece;
            trip?.received(piece);
            yield piece;
          }
          if (
            piece !== reply.text ||
            (maxResponseTokens && estimateTokens(written) >= maxResponseTokens)
          ) {
            trip?.end('done');
            return { model: answering ?? model, doneReason: 'length' };
          }
        } else if (reply.type === 'done') {
          const timings = timingsOf(reply);
          trip?.end('done', { timings });
          return {
            // The model Claude Code used, such as "claude-haiku-5-5".
            model: reply.model || answering || model,
            doneReason: reply.truncated ? 'length' : 'stop',
            timings,
          };
        } else if (reply.type === 'error') {
          throw helperError(reply);
        }
      }
    } catch (error) {
      const failure =
        error instanceof LlmError ? error : new LlmError('claude-error', String(error));
      trip?.end(failure.kind === 'aborted' ? 'cancelled' : 'failed', { error: failure.message });
      throw failure;
    } finally {
      // Left early by the caller (the popup closed): the port is already closed.
      trip?.end('cancelled', { error: 'The reply was not read to the end.' });
    }
    // exchange() never ends without a reply or an error.
    throw new LlmError('claude-error', 'The Claude Code helper sent back no answer.');
  }

  private track(request: HostRequest, messages: ChatMessage[]): TrackedRoundTrip | undefined {
    if (!this.roundTrips || request.type !== 'chat') return undefined;
    return this.roundTrips.track({
      target: 'claude',
      method: 'native',
      endpoint: CLAUDE_HOST_NAME,
      model: claudeModelLabel(request.model),
      messages: messages.map(({ role, content }) => ({ role, content })),
      bytesSent: new TextEncoder().encode(JSON.stringify(request)).length,
    });
  }
}
