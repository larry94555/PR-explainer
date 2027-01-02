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
//
// Code the user moved on to (PR 5.4) is sent at the start of the first
// question after it (ChatSession.messagesFor), not again after that. So when
// that question goes, its code is moved onto the question being asked,
// unless newer code is kept (review on #90): a chat is never sent without
// the code it is about now.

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

// One block of code moved on to, as ChatSession.messagesFor writes it:
// codeNote ("Now looking at ...") and "in the diff:", then the fenced code.
// chatHandler.test.ts checks it against a real ChatSession.
const CODE_BLOCK = /^Now looking at [^\n]* in the diff:\n\n```\n[\s\S]*?\n```(?:\n\n|$)/;

/** The blocks of code moved on to at the start of a question, or '' when it has none. */
export function codeOfQuestion(content: string): string {
  let rest = content;
  let code = '';
  for (let match = CODE_BLOCK.exec(rest); match; match = CODE_BLOCK.exec(rest)) {
    code += match[0];
    rest = rest.slice(match[0].length);
  }
  return code;
}

/**
 * `messages` within `budget` tokens, or null when the system prompt, the
 * code, its explanation and the question (with the code it is about) alone
 * are over it.
 */
export function fitChatToBudget(
  messages: readonly ChatMessage[],
  budget: number,
): FittedChat | null {
  const head = messages[0]?.role === 'system' ? 1 : 0;
  // The code and its explanation, when the chat starts with them.
  const kept = Math.min(messages.length - 1, head + 2);
  const start = messages.slice(0, kept);
  const question = messages.at(-1)!;
  let middle = messages.slice(kept, -1);
  // A question with code of its own is about that code: nothing is carried.
  const ownCode = codeOfQuestion(question.content) !== '';
  // The code moved on to last, once the question that held it went.
  let carried = '';
  const asked = (): ChatMessage =>
    carried
      ? { ...question, content: `${carried.replace(/\n+$/, '')}\n\n${question.content}` }
      : question;
  const hasCode = (list: readonly ChatMessage[]) =>
    list.some((m) => m.role === 'user' && codeOfQuestion(m.content) !== '');
  let dropped = 0;
  while (chatTokens([...start, ...middle, asked()]) > budget && middle.length > 0) {
    // An earlier question and its answer go together, so turns keep taking turns.
    const goes = middle[0]!;
    middle = middle.slice(2);
    dropped++;
    const code = codeOfQuestion(goes.content);
    // Newer code still kept is what the chat is about; it moves when it goes.
    if (code && !ownCode && !hasCode(middle)) carried = code;
  }
  const fitted = [...start, ...middle, asked()];
  return chatTokens(fitted) > budget ? null : { messages: fitted, dropped };
}
