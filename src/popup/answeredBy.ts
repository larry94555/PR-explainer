// Naming the model that wrote an answer, and saying when its code was sent
// to Anthropic (PR 12.4): the popup's header and the chat's line under its
// header. The service worker sets `sentTo` on a Claude answer
// (src/llm/sentTo.ts); this is the content script's and side panel's side,
// kept apart because the content script cannot share code with the worker.

import type { SentTo } from '../llm/sentTo';

export type { SentTo };

/** The model that wrote an answer, and where its code was sent. */
export interface AnsweredBy {
  model: string;
  sentTo?: SentTo;
}

export const SENT_TO_ANTHROPIC = 'sent to Anthropic';

/** The popup's tooltip on a Claude answer: what was sent. */
export const EXPLAIN_SENT_TITLE =
  'Sent to Anthropic through your Claude Code: the code you clicked, the lines around it, ' +
  "the function it sits in, and the PR's title and description. " +
  "Your Claude account's terms and privacy settings apply.";

/** Under the chat's header while any answer in it went to Anthropic (review on #89). */
export const CHAT_SENT_LINE = 'This chat was sent to Anthropic';

/** The chat's tooltip on a Claude answer: what was sent. */
export const CHAT_SENT_TITLE =
  'Sent to Anthropic through your Claude Code: your question, the code this chat is about, ' +
  'the explanation and the conversation so far. ' +
  "Your Claude account's terms and privacy settings apply.";

// A copy of claudeModelLabel (src/llm/claudeCodeClient.ts), which is the
// worker's. popup.test.ts checks they agree.
const CLAUDE_FAMILIES = [
  ['opus', 'Claude Opus'],
  ['sonnet', 'Claude Sonnet'],
  ['haiku', 'Claude Haiku'],
] as const;

/** "Claude Haiku" for `haiku` or a reply's full name such as "claude-haiku-5-5". */
export function claudeLabel(name: string): string {
  const lower = name.toLowerCase();
  return CLAUDE_FAMILIES.find(([family]) => lower.includes(family))?.[1] ?? name;
}

/**
 * The model as a header names it: "Claude Haiku · sent to Anthropic" for a
 * Claude answer, the model's own name otherwise.
 */
export function answeredByLabel({ model, sentTo }: AnsweredBy): string {
  return sentTo === 'anthropic' ? `${claudeLabel(model)} · ${SENT_TO_ANTHROPIC}` : model;
}

/** The label's tooltip: the model's full name, and for Claude what was sent (`sentTitle`). */
export function answeredByTitle({ model, sentTo }: AnsweredBy, sentTitle: string): string {
  return sentTo === 'anthropic' ? `${model}\n${sentTitle}` : model;
}

/** `value` as an AnsweredBy when it is well formed (from the page, for the side panel). */
export function readAnsweredBy(value: unknown): { answeredBy?: AnsweredBy } {
  if (typeof value !== 'object' || value === null) return {};
  const { model, sentTo } = value as { model?: unknown; sentTo?: unknown };
  if (typeof model !== 'string' || !model) return {};
  return {
    answeredBy: { model: model.slice(0, 200), ...(sentTo === 'anthropic' && { sentTo }) },
  };
}
