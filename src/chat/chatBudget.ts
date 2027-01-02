// Claude's prompt budget for chat questions (PR 12.5, review on #90). Ollama
// gets the context size as num_ctx and trims a long chat itself; Claude Code
// takes no such limit, so the service worker keeps a Claude chat within the
// budget before it is sent.
//
// What is kept: the system prompt, the code the chat is about and its
// explanation (the first two turns, src/chat/chatSession.ts), and the
// question being asked, with any code added for it. What goes: the oldest
// earlier questions and answers, a question and its answer together, until
// the rest fits. When even what is kept does not fit, nothing is sent.

import { estimateTokens } from '../explain/tokenBudget';
import type { ChatMessage } from '../llm/types';

/** The messages as sent, and how many earlier turns were left out. */
export interface FittedChat {
  messages: ChatMessage[];
  dropped: number;
}

/** The estimated tokens of `messages`, with a little for each message's framing. */
export function chatTokens(messages: readonly ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + estimateTokens(m.content) + 4, 0);
}

/**
 * `messages` within `budget` tokens, or null when the system prompt, the
 * code, its explanation and the question alone are over it.
 */
export function fitChatToBudget(
  messages: readonly ChatMessage[],
  budget: number,
): FittedChat | null {
  const head = messages[0]?.role === 'system' ? 1 : 0;
  // The code and its explanation, when the chat starts with them.
  const kept = Math.min(messages.length - 1, head + 2);
  const start = messages.slice(0, kept);
  const question = messages.slice(-1);
  let middle = messages.slice(kept, -1);
  let dropped = 0;
  while (chatTokens([...start, ...middle, ...question]) > budget && middle.length > 0) {
    // An earlier question and its answer go together, so turns keep taking turns.
    middle = middle.slice(2);
    dropped++;
  }
  const fitted = [...start, ...middle, ...question];
  return chatTokens(fitted) > budget ? null : { messages: fitted, dropped };
}
