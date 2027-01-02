// The service worker's chat handler (PR 5.3): streams the model's answer to a
// chat question, passing each piece to `onChunk` so the chat panel can show
// it as it arrives.
//
// The content script's ChatSession (src/chat/chatSession.ts) builds the whole
// message list: the code, the explanation, earlier turns, and the new
// question. This handler only checks its shape, sends it to the local LLM
// with the user's settings, and returns the answer. Like the explain handler,
// an LLM failure comes back as a result with a message and a fix (from
// describeLlmError), not a thrown error, so the panel can show the fix.
//
// Like explanations, a reasoning model is asked not to think unless the Let
// the model think setting is on (PR 9.5). Thinking it returns in its own
// field is never part of the answer.
//
// Questions go to the Chat model (PR 9.14), or to Model when it is "Same as
// explanations". The settings are read with `model` set to that model
// (chatSettings), so the context size, the thinking check, the loaded window
// and any error message are all about the model the question is sent to.
//
// The window each question runs with is remembered (PR 9.7,
// src/llm/loadedWindow.ts), so the next explanation knows how the model is
// loaded without asking /api/ps.

import { fitChatToBudget } from './chatBudget';
import {
  promptBudget,
  thinkOption,
  type ContextSizer,
  type ThinkingCheck,
} from '../llm/contextSize';
import {
  describeLlmError,
  llmErrorKind,
  llmErrorResetsAt,
  type Platform,
} from '../llm/describeLlmError';
import type { LoadedWindowMemory } from '../llm/loadedWindow';
import { provenanceOf, sentToOf, type Provenance, type SentTo } from '../llm/sentTo';
import type { ChatMessage, LlmClient, LlmErrorKind } from '../llm/types';
import { createRoundTripLog, type RoundTripLog, type RoundTripSink } from '../net/roundTrips';
import { chatResponseTokens, chatSettings, type Settings } from '../settings';

export interface ChatPayload {
  /** The messages from ChatSession.messagesFor, ending with the question. */
  messages: ChatMessage[];
}

export type ChatResult =
  | {
      status: 'done';
      answer: string;
      model: string;
      /** Set when the question was sent to Anthropic (PR 12.4). */
      sentTo?: SentTo;
    }
  | {
      status: 'failed';
      message: string;
      fix: string;
      /** Why the model call failed (PR 11.6: tells Ollama is down). */
      kind?: LlmErrorKind;
      /** For usage-limit (PR 12.5): when the limit resets, when Claude Code said. */
      resetsAt?: string;
    };

export interface ChatStreamOptions {
  /** Called with each piece of the answer as the model writes it. */
  onChunk?(text: string, provenance?: Provenance): void;
  /** Cancels the request (the chat panel's Stop button, or the panel closing). */
  signal?: AbortSignal;
}

export interface ChatDeps {
  getSettings(): Promise<Settings>;
  /** `roundTrips` records each request the client makes (PR 9.3). */
  createClient(settings: Settings, options?: { roundTrips?: RoundTripLog }): LlmClient;
  platform: Platform;
  /**
   * The context window to run the model with (PR 6.2), the same one
   * explanations use, so switching between them does not reload the model.
   */
  contextTokens?: ContextSizer;
  /** Whether the model can think, and how (PR 9.5). Without it, `think` is never sent. */
  thinking?: ThinkingCheck;
  /** Gets each round trip as it starts, runs and ends, for the debug log (PR 9.3, 9.4). */
  onRoundTrip?: RoundTripSink;
  /** The window the model was last run with (PR 9.7), shared with explanations. */
  loadedWindow?: LoadedWindowMemory;
}

const ROLES = new Set(['system', 'user', 'assistant']);

/** True for a non-empty list of messages that ends with the user's question. */
export function isChatMessages(value: unknown): value is ChatMessage[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (m) =>
        typeof m === 'object' &&
        m !== null &&
        ROLES.has((m as ChatMessage).role) &&
        typeof (m as ChatMessage).content === 'string',
    ) &&
    (value.at(-1) as ChatMessage).role === 'user'
  );
}

export function createChatHandler(deps: ChatDeps) {
  return async (
    payload: ChatPayload,
    { onChunk, signal }: ChatStreamOptions = {},
  ): Promise<ChatResult> => {
    if (!isChatMessages(payload?.messages)) {
      throw new Error('chat needs a list of messages that ends with a question');
    }
    const settings = chatSettings(await deps.getSettings());
    // Each question's round trips are one group in the debug log (PR 9.3).
    const roundTrips = createRoundTripLog('chat', Date.now, { onUpdate: deps.onRoundTrip });
    const contextTokens = await deps.contextTokens?.(settings, signal, undefined, roundTrips);
    const think = thinkOption(
      await deps.thinking?.(settings, signal, undefined, roundTrips),
      settings.letModelThink,
    );
    // Claude Code takes no context size, so a Claude chat is kept within the
    // prompt budget here (review on #90, src/chat/chatBudget.ts).
    let messages = payload.messages;
    if (settings.modelServer === 'claude' && contextTokens !== undefined) {
      const fitted = fitChatToBudget(
        messages,
        promptBudget(contextTokens, chatResponseTokens(settings)),
      );
      if (!fitted) {
        return {
          status: 'failed',
          message: `This chat is too long for Claude's ${contextTokens}-token Context size.`,
          fix: 'Press **New chat** and ask again, or raise **Context size** in the settings.',
        };
      }
      messages = fitted.messages;
    }
    const windowTicket = deps.loadedWindow?.start(settings, contextTokens);
    try {
      const stream = deps.createClient(settings, { roundTrips }).chatStream(messages, {
        model: settings.model,
        temperature: settings.temperature,
        maxResponseTokens: chatResponseTokens(settings),
        ...(contextTokens !== undefined && { contextTokens }),
        keepAliveMinutes: settings.keepAliveMinutes,
        ...(think !== undefined && { think }),
        signal,
      });
      let answer = '';
      let next = await stream.next();
      while (!next.done) {
        // The first piece says where the question went (review on #89).
        const first = Boolean(next.value) && !answer;
        answer += next.value;
        onChunk?.(next.value, first ? provenanceOf(settings) : undefined);
        next = await stream.next();
      }
      // Without a window the server used its own, which is not known here.
      windowTicket?.done();
      return { status: 'done', answer, model: next.value.model, ...sentToOf(settings) };
    } catch (error) {
      windowTicket?.failed();
      const { message, fix } = describeLlmError(error, {
        url: settings.llmUrl,
        model: settings.model,
        platform: deps.platform,
      });
      const kind = llmErrorKind(error);
      const resetsAt = llmErrorResetsAt(error);
      return {
        status: 'failed',
        message,
        fix,
        ...(kind && { kind }),
        ...(resetsAt && { resetsAt }),
      };
    }
  };
}
