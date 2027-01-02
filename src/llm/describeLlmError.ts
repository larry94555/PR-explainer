// Turns a failed LLM call into words a user can act on: what went wrong and
// how to fix it. The client (ollamaClient.ts) says *what* failed with an
// LlmError kind; this file says *what to do about it*.
//
// Commands in a fix are wrapped in backticks so a page can show them as code.

import { LlmError, type LlmErrorKind } from './types';

export type Platform = 'windows' | 'mac' | 'other';

export interface ErrorContext {
  /** The server address that was called, for example "http://localhost:11434". */
  url?: string;
  /** The model that was asked for, used in the `ollama pull` hint. */
  model?: string;
  /** Picks the right OLLAMA_ORIGINS command. Defaults to "other". */
  platform?: Platform;
}

export interface ErrorDescription {
  /** One sentence: what went wrong. */
  message: string;
  /** One or two sentences: what to do about it. */
  fix: string;
}

const ORIGINS_VALUE = 'chrome-extension://*';

/** Guesses the platform from a user agent string, for the OLLAMA_ORIGINS hint. */
export function detectPlatform(userAgent: string): Platform {
  if (/Windows/i.test(userAgent)) return 'windows';
  if (/Mac OS X|Macintosh/i.test(userAgent)) return 'mac';
  return 'other';
}

function originsFix(platform: Platform): string {
  switch (platform) {
    case 'windows':
      return (
        `In Command Prompt, run \`setx OLLAMA_ORIGINS "${ORIGINS_VALUE}"\`, ` +
        'then quit Ollama from the system tray and open it again.'
      );
    case 'mac':
      return (
        `In Terminal, run \`launchctl setenv OLLAMA_ORIGINS "${ORIGINS_VALUE}"\`, ` +
        'then quit Ollama from the menu bar and open it again.'
      );
    default:
      return `Set \`OLLAMA_ORIGINS=${ORIGINS_VALUE}\` for Ollama and restart it.`;
  }
}

/** A short message and a fix for any error thrown by an LlmClient. */
export function describeLlmError(error: unknown, context: ErrorContext = {}): ErrorDescription {
  const where = context.url ? ` at ${context.url}` : '';
  if (!(error instanceof LlmError)) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      message: `Something went wrong: ${detail}`,
      fix: 'Try again. If it keeps happening, check that Ollama is running.',
    };
  }

  switch (error.kind) {
    case 'connection':
      return {
        message: `Ollama is not running${where}.`,
        fix:
          'Start Ollama (open the Ollama app, or run `ollama serve`), then try again. ' +
          'If Ollama uses another port, fix the URL.',
      };
    case 'model-not-found': {
      const model = context.model?.trim();
      return model
        ? {
            message: `The model "${model}" is not installed.`,
            fix: `Run \`ollama pull ${model}\`, then click Refresh.`,
          }
        : {
            message: 'That model is not installed.',
            fix: 'Run `ollama pull <model>`, then click Refresh.',
          };
    }
    case 'origin-blocked':
      return {
        message: 'Ollama blocked the request from this extension.',
        fix: originsFix(context.platform ?? 'other'),
      };
    case 'no-model':
      return {
        message: 'No model is selected.',
        fix: 'Choose a model in the list. If the list is empty, click Refresh.',
      };
    case 'bad-response':
      return {
        message: `The server${where} did not reply the way Ollama does.`,
        fix: 'Check that the URL points to Ollama (the default is `http://localhost:11434`).',
      };
    case 'http':
      return {
        message: `Ollama returned an error: ${error.message}`,
        fix: 'Check the Ollama logs for details, then try again.',
      };
    case 'aborted':
      return { message: 'The request was cancelled.', fix: 'Try again.' };
    case 'blocked':
      return {
        message: `Nothing was sent${where}: PR Explainer only sends code to an LLM on this computer.`,
        fix: 'Set the URL to a local address, such as `http://localhost:11434`.',
      };
    // Chrome's built-in model (PR 11.13): the client's message says which state it is in.
    case 'unavailable':
      return {
        message: error.message,
        fix:
          'In the PR Explainer settings, under **Model server**, click **Download** if it is ' +
          'offered, or pick **Ollama** instead.',
      };
    case 'built-in-error':
      return {
        message: `Chrome's built-in model failed: ${error.message}`,
        fix: 'Try again, or set **Model server** back to **Ollama** in the settings.',
      };
    // Claude through the user's own Claude Code (PR 12.2).
    case 'helper-missing':
      return {
        message: 'The Claude Code helper is not installed for this extension.',
        fix:
          'In the PR Explainer folder, run `npm run helper:install`, then try again. ' +
          'Or set **Model server** back to **Ollama** in the settings.',
      };
    case 'claude-signed-out':
      return {
        message: 'Claude Code is not signed in.',
        fix: 'Run `claude auth login` and sign in with your Claude account, then try again.',
      };
    case 'usage-limit':
      return {
        message: "You have reached your Claude plan's usage limit.",
        fix:
          `${resetText(error.details.resetsAt)} ` +
          'Until then, set **Model server** back to **Ollama** in the settings.',
      };
    case 'claude-unavailable':
      return {
        message: error.message,
        fix: unavailableFix(error.details.reason),
      };
    case 'claude-error':
      return {
        message: `Claude Code failed: ${error.message}`,
        fix: 'Try again, or set **Model server** back to **Ollama** in the settings.',
      };
  }
}

/** When a usage limit resets, in the user's own time, if Claude Code said. */
export function resetText(resetsAt: string | undefined, now: Date = new Date()): string {
  const at = resetsAt ? new Date(resetsAt) : undefined;
  // No promise of when: limits reset on different schedules (review on #87).
  if (!at || Number.isNaN(at.getTime())) {
    return 'Claude Code did not say when it resets; check your usage at claude.ai under Settings, Usage.';
  }
  const time = at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const sameDay = at.toDateString() === now.toDateString();
  const day = sameDay ? '' : ` on ${at.toLocaleDateString(undefined, { weekday: 'long' })}`;
  return `It resets at ${time}${day}.`;
}

/** What to do when the helper will not use Claude Code here (helper/claudeHost.ts kinds). */
function unavailableFix(reason: string | undefined): string {
  switch (reason) {
    case 'not-installed':
      return 'Install Claude Code, run `claude auth login`, then try again.';
    case 'console-account':
      return (
        'Run `claude auth logout`, then `claude auth login`, and sign in with your Claude ' +
        'Pro or Max account rather than a Console account.'
      );
    case 'managed-policy':
      return (
        'Claude through PR Explainer works only with a personal Pro or Max plan, on a ' +
        'computer where no organization manages Claude Code. Set **Model server** back to ' +
        '**Ollama** in the settings.'
      );
    default:
      return (
        'Sign Claude Code in with your own Claude Pro or Max account (`claude auth login`), ' +
        'or set **Model server** back to **Ollama** in the settings.'
      );
  }
}

/**
 * The kind of a failed LLM call, or undefined for any other error. Failed
 * results carry it so the service worker can tell Ollama is down or the
 * model is missing (PR 11.6, src/llm/ollamaStatus.ts).
 */
export function llmErrorKind(error: unknown): LlmErrorKind | undefined {
  return error instanceof LlmError ? error.kind : undefined;
}

/**
 * When a usage limit resets (PR 12.5), for a failed result, so the Claude
 * banner can say when and offer Use Ollama until then; undefined otherwise.
 */
export function llmErrorResetsAt(error: unknown): string | undefined {
  return error instanceof LlmError && error.kind === 'usage-limit'
    ? error.details.resetsAt
    : undefined;
}
