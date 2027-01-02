// Saying when code left the laptop (PR 12.4), the service worker's side.
// Ollama and Chrome's built-in model answer on this computer; with Claude
// picked, the code goes through the user's own Claude Code to Anthropic.
// Each answer carries where it was sent (`sentTo`), from the settings it was
// asked with, and the cache keeps it with the answer, so a Claude answer
// says so wherever it is shown, even after Model server is back on Ollama.
//
// The popup and chat name it with src/popup/answeredBy.ts (the content
// script cannot share code with the service worker).

/** Where an answer's code was sent, when it left the laptop. */
export type SentTo = 'anthropic';

/**
 * `{ sentTo: 'anthropic' }` for settings on Claude, otherwise nothing. Give
 * it the settings as the worker uses them (serverSettings), which read as
 * Ollama until the Claude notice is accepted on this computer.
 */
export function sentToOf(settings: { modelServer: string }): { sentTo?: SentTo } {
  return settings.modelServer === 'claude' ? { sentTo: 'anthropic' } : {};
}

/** `{ sentTo }` when stored `value` is a place the extension knows, otherwise nothing. */
export function readSentTo(value: unknown): { sentTo?: SentTo } {
  return value === 'anthropic' ? { sentTo: value } : {};
}

/** The toolbar button's first tooltip line while Claude is picked. */
export const TOOLBAR_CLAUDE_TITLE = 'Using Claude: code you click is sent to Anthropic';
