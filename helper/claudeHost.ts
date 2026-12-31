// PR 12.1: the native messaging helper that runs the user's own Claude Code.
//
// A Chrome extension cannot start programs, and it must not hold a Claude
// subscription's credentials. Chrome's native messaging lets it talk to this
// small program instead, which Chrome starts for each `connectNative` port.
// The helper runs `claude -p`, which the user has signed in to through
// Anthropic's own flow (`claude auth login`), so no token, key or password
// passes through the extension or this program.
//
// Chrome talks to the helper over stdin and stdout: each message is JSON with
// its length in front, as a 4-byte unsigned integer in the machine's byte order.
//
// Requests (extension to helper):
//   { type: "chat", model: "opus" | "sonnet" | "haiku", system, messages }
//   { type: "status" }
// Replies (helper to extension):
//   { type: "model", model }                  the model answering this request, as
//                                             soon as Claude Code says (review on #87)
//   { type: "text", text }                    a piece of the answer, as written
//   { type: "done", model, truncated, ... }   the end of an answer
//   { type: "error", kind, message, resetsAt? }
//   { type: "status", installed, signedIn, account, ... }
//
// Run by Node straight from this .ts file (type stripping), so it uses only
// syntax Node can strip and only Node's own modules.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The name the helper is registered under with Chrome. */
export const HOST_NAME = 'com.pr_explainer.claude_code';

/**
 * The largest request the helper reads. Chrome allows up to 64 MiB, but an
 * explanation or a chat is far smaller, and a bad length should not make the
 * helper wait for, or hold, that much.
 */
export const MAX_REQUEST_BYTES = 1024 * 1024;

/** Chrome refuses a message from a native host over 1 MB. */
export const MAX_REPLY_BYTES = 1024 * 1024;

/** Claude Code's model aliases; each follows the newest version Claude Code offers. */
export const CLAUDE_MODELS = ['opus', 'sonnet', 'haiku'] as const;
export type ClaudeModel = (typeof CLAUDE_MODELS)[number];

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export type HostRequest =
  { type: 'chat'; model: ClaudeModel; system: string; messages: ChatTurn[] } | { type: 'status' };

export type ClaudeErrorKind =
  | 'not-installed'
  | 'signed-out'
  | 'console-account'
  | 'usage-limit'
  | 'not-anthropic'
  | 'managed-policy'
  | 'model-not-found'
  | 'bad-request'
  | 'other';

export interface ErrorReply {
  type: 'error';
  kind: ClaudeErrorKind;
  message: string;
  /** When a usage limit resets, as an ISO time, if Claude Code said. */
  resetsAt?: string;
}

export interface DoneReply {
  type: 'done';
  /** The model Claude Code reports, such as "claude-haiku-5-5". */
  model: string;
  /** True when the answer stopped at the model's length limit. */
  truncated: boolean;
  /** From starting Claude Code to the first piece of text, in ms. */
  firstTextMs: number | null;
  /** From starting Claude Code to the end, in ms. */
  totalMs: number;
  /** Claude Code's own time for the request, and the part spent waiting on the API, in ms. */
  durationMs: number | null;
  apiDurationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
}

export type AccountKind = 'subscription' | 'console' | 'other';

export interface StatusReply {
  type: 'status';
  installed: boolean;
  /** Claude Code's version, such as "2.1.358". */
  version: string | null;
  signedIn: boolean;
  /** Claude Code's `authMethod`, such as "claude.ai" or "api_key". */
  authMethod: string | null;
  /** Claude Code's `apiProvider`: "firstParty" is Anthropic itself. */
  apiProvider: string | null;
  account: AccountKind | null;
  /** The plan, such as "pro" or "max", when Claude Code says. */
  subscriptionType: string | null;
  /** What would stop an answer now, or null when Claude is ready to use. */
  problem: ClaudeErrorKind | null;
}

/**
 * The model answering this request, such as "claude-haiku-5-5", from
 * Claude Code's `message_start`, sent before the answer's text so an answer
 * the extension cuts off early still names its own model.
 */
export interface ModelReply {
  type: 'model';
  model: string;
}

export type HostReply =
  ModelReply | { type: 'text'; text: string } | DoneReply | ErrorReply | StatusReply;

// ---------------------------------------------------------------------------
// Message framing

/** One message as Chrome expects it: a 4-byte length, then UTF-8 JSON. */
export function encodeMessage(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length > MAX_REPLY_BYTES) {
    throw new Error(`Reply of ${body.length} bytes is over Chrome's 1 MB limit`);
  }
  const header = Buffer.alloc(4);
  // Chrome uses native byte order; every platform Chrome runs on is little-endian.
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

export class FrameTooLargeError extends Error {
  readonly size: number;
  constructor(size: number) {
    super(`Request of ${size} bytes is over the helper's ${MAX_REQUEST_BYTES}-byte limit`);
    this.size = size;
  }
}

/**
 * Collects stdin chunks into whole messages. A message can arrive split
 * across reads, and one read can hold several.
 */
export class MessageReader {
  private buffered: Buffer = Buffer.alloc(0);
  private readonly limit: number;

  constructor(limit = MAX_REQUEST_BYTES) {
    this.limit = limit;
  }

  /** Adds a chunk and returns every message it completes. Throws on an oversized or bad message. */
  push(chunk: Buffer): unknown[] {
    this.buffered = this.buffered.length ? Buffer.concat([this.buffered, chunk]) : chunk;
    const messages: unknown[] = [];
    while (this.buffered.length >= 4) {
      const size = this.buffered.readUInt32LE(0);
      if (size > this.limit) throw new FrameTooLargeError(size);
      if (this.buffered.length < 4 + size) break;
      const body = this.buffered.subarray(4, 4 + size).toString('utf8');
      this.buffered = this.buffered.subarray(4 + size);
      messages.push(JSON.parse(body));
    }
    return messages;
  }
}

// ---------------------------------------------------------------------------
// Requests

function isTurn(value: unknown): value is ChatTurn {
  const turn = value as ChatTurn;
  return (
    typeof turn === 'object' &&
    turn !== null &&
    (turn.role === 'user' || turn.role === 'assistant') &&
    typeof turn.content === 'string'
  );
}

/** Checks a request from the extension; returns an error message when it is not one. */
export function parseRequest(value: unknown): HostRequest | string {
  const request = value as Record<string, unknown> | null;
  if (typeof request !== 'object' || request === null) return 'Request is not an object';
  if (request.type === 'status') return { type: 'status' };
  if (request.type !== 'chat') return `Unknown request type ${JSON.stringify(request.type)}`;
  const { model, system, messages } = request;
  if (!CLAUDE_MODELS.includes(model as ClaudeModel)) {
    return `Unknown model ${JSON.stringify(model)}; expected opus, sonnet or haiku`;
  }
  if (typeof system !== 'string') return 'system must be a string';
  if (!Array.isArray(messages) || messages.length === 0 || !messages.every(isTurn)) {
    return 'messages must be a list of user and assistant messages';
  }
  if (messages[messages.length - 1]!.role !== 'user') return 'The last message must be the user’s';
  return { type: 'chat', model: model as ClaudeModel, system, messages };
}

/**
 * The text sent to Claude Code on stdin. `claude -p` takes one prompt, so a
 * chat's earlier turns are written out above the newest question.
 */
export function buildPrompt(messages: ChatTurn[]): string {
  if (messages.length === 1) return messages[0]!.content;
  const turns = messages.map((m) => `<${m.role}>\n${m.content}\n</${m.role}>`).join('\n\n');
  return (
    'Here is our conversation so far, oldest first. Reply to the last user message, ' +
    'as the assistant, without repeating the tags.\n\n' +
    turns
  );
}

/**
 * Settings passed with `--settings`, from a file so that no JSON has to be
 * quoted for cmd.exe. They outrank the user's own settings for this run.
 */
export const RUN_SETTINGS = { disableAllHooks: true };

/**
 * Claude Code's arguments for one answer. The prompt is not among them: it
 * goes in on stdin, so it never shows in the process list or meets Windows'
 * command-line limit, and the system prompt is read from a file for the same
 * reason. No `--bare`, because bare mode signs in only with an API key.
 */
export function buildClaudeArgs(
  model: ClaudeModel,
  systemPromptFile: string,
  settingsFile: string,
): string[] {
  return [
    '-p',
    '--model',
    model,
    '--system-prompt-file',
    systemPromptFile,
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    // No tools: Claude cannot read files or run commands.
    '--tools',
    '',
    // No MCP servers from the user's or any project's configuration.
    '--strict-mcp-config',
    '--permission-mode',
    'dontAsk',
    '--max-turns',
    '1',
    '--no-session-persistence',
    // None of the user's customizations: no CLAUDE.md, skills, plugins, hooks,
    // MCP servers, agents or output styles. Sign-in still works.
    '--safe-mode',
    // No user, project or local settings files, so their `env` cannot send
    // the request elsewhere (such as an ANTHROPIC_BASE_URL) and their hooks,
    // plugins and API key helpers do not load. Managed settings still apply;
    // see managedPolicyProblem().
    '--setting-sources',
    '',
    // And hooks off, outranking any settings file that is still read.
    '--settings',
    settingsFile,
  ];
}

/**
 * Whether an environment variable could make Claude Code bill something
 * other than the subscription, or send the prompt somewhere other than
 * Anthropic: every ANTHROPIC_* variable (API keys and tokens, ANTHROPIC_BASE_URL,
 * the Bedrock, Vertex and Foundry addresses, custom headers) and the
 * CLAUDE_CODE_USE_* switches for cloud providers. CLAUDE_CODE_OAUTH_TOKEN, a
 * subscription's own long-lived sign-in, is kept.
 */
export function isRoutingVariable(name: string): boolean {
  return /^ANTHROPIC_/i.test(name) || /^CLAUDE_CODE_USE_/i.test(name);
}

/**
 * Claude Code's environment: the helper's own, without the variables that
 * would bill an API key or route requests anywhere but Anthropic.
 */
export function claudeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (!isRoutingVariable(name)) out[name] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Finding Claude Code

export interface ClaudeCommand {
  command: string;
  /** Put before Claude Code's own arguments, as for a fake Claude Code run by Node in tests. */
  prefixArgs: string[];
  /** On Windows, an npm-installed `claude.cmd` has to be run through cmd.exe. */
  viaCmd: boolean;
}

/**
 * Where Claude Code is. Chrome starts the helper with a short PATH on macOS
 * (from the Dock, not a terminal), so the usual install folders are searched
 * too. `PR_EXPLAINER_CLAUDE` names it outright, for tests and unusual installs.
 */
export function findClaude(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): ClaudeCommand | null {
  const override = env.PR_EXPLAINER_CLAUDE;
  if (override) {
    // A .js or .mjs file is a fake Claude Code run by this Node.
    if (/\.m?js$/.test(override)) {
      return { command: process.execPath, prefixArgs: [override], viaCmd: false };
    }
    return { command: override, prefixArgs: [], viaCmd: /\.cmd$/i.test(override) };
  }
  const home = env.HOME ?? env.USERPROFILE ?? '';
  const pathDirs = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : delimiter);
  const join2 = (dir: string, name: string) =>
    platform === 'win32' ? `${dir.replace(/[\\/]+$/, '')}\\${name}` : `${dir}/${name}`;
  if (platform === 'win32') {
    const extra = [
      home && join2(home, '.local\\bin'),
      env.APPDATA && join2(env.APPDATA, 'npm'),
    ].filter(Boolean) as string[];
    const dirs = [...pathDirs, ...extra].filter(Boolean);
    for (const name of ['claude.exe', 'claude.cmd']) {
      for (const dir of dirs) {
        const path = join2(dir, name);
        if (exists(path)) return { command: path, prefixArgs: [], viaCmd: name.endsWith('.cmd') };
      }
    }
    return null;
  }
  const extra = [
    home && `${home}/.local/bin`,
    home && `${home}/.claude/local`,
    home && `${home}/.npm-global/bin`,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ].filter(Boolean) as string[];
  for (const dir of [...pathDirs, ...extra].filter(Boolean)) {
    const path = join2(dir, 'claude');
    if (exists(path)) return { command: path, prefixArgs: [], viaCmd: false };
  }
  return null;
}

/** Quotes arguments for cmd.exe; ours hold no quotes, and "" keeps an empty one. */
export function cmdLine(command: string, args: string[]): string {
  return `"${[command, ...args].map((a) => `"${a.replace(/"/g, '')}"`).join(' ')}"`;
}

function spawnClaude(
  claude: ClaudeCommand,
  args: string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv },
): ChildProcess {
  const all = [...claude.prefixArgs, ...args];
  if (claude.viaCmd) {
    return spawn('cmd.exe', ['/d', '/s', '/c', cmdLine(claude.command, all)], {
      ...options,
      windowsVerbatimArguments: true,
      windowsHide: true,
    });
  }
  return spawn(claude.command, all, { ...options, windowsHide: true });
}

/** Ends Claude Code and, on Windows, whatever it started (cmd.exe runs node). */
export function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
  } else {
    child.kill('SIGTERM');
  }
}

// ---------------------------------------------------------------------------
// Reading Claude Code's stream-json output

/** Turns a reset time from Claude Code (seconds or ms since 1970) into an ISO time. */
function resetTime(value: unknown): string | undefined {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return undefined;
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();
}

/**
 * The error kind for a failed answer, from the error Claude Code put on the
 * assistant message (such as "authentication_failed") or, failing that, the
 * words of its result.
 */
export function classifyError(
  assistantError: string | null,
  text: string,
  resetsAt?: string,
): ErrorReply {
  const message = text.trim() || assistantError || 'Claude Code stopped without an answer';
  const oldReset = /usage limit reached\|(\d+)/i.exec(text);
  if (
    assistantError === 'rate_limit' ||
    /usage limit|hit your limit|limit reached|out of extra usage/i.test(text)
  ) {
    const reset = resetsAt ?? resetTime(oldReset?.[1]);
    return {
      type: 'error',
      kind: 'usage-limit',
      message: oldReset ? 'Claude usage limit reached' : message,
      ...(reset ? { resetsAt: reset } : {}),
    };
  }
  if (
    assistantError === 'authentication_failed' ||
    /not (logged|signed) in|please run \/login|invalid api key|authentication/i.test(text)
  ) {
    return { type: 'error', kind: 'signed-out', message };
  }
  if (assistantError === 'model_not_found' || /model.*(not found|not available)/i.test(text)) {
    return { type: 'error', kind: 'model-not-found', message };
  }
  return { type: 'error', kind: 'other', message };
}

interface StreamLine {
  type?: string;
  subtype?: string;
  model?: string;
  apiKeySource?: string;
  served_by_anthropic?: boolean;
  event?: {
    type?: string;
    message?: { model?: string };
    delta?: { type?: string; text?: string; stop_reason?: string | null };
  };
  message?: {
    model?: string;
    stop_reason?: string | null;
    content?: { type?: string; text?: string }[];
  };
  error?: string;
  rate_limit_info?: { status?: string; resetsAt?: number };
  is_error?: boolean;
  result?: string;
  errors?: string[];
  stop_reason?: string | null;
  duration_ms?: number;
  duration_api_ms?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

export type StreamOutcome =
  | ModelReply
  | { type: 'text'; text: string }
  | { type: 'end'; reply: Omit<DoneReply, 'firstTextMs' | 'totalMs'> | ErrorReply }
  /** Claude Code is not using the subscription through Anthropic: stop it. */
  | { type: 'refused'; reply: ErrorReply };

const CONSOLE_MESSAGE =
  'Claude Code is signed in with a Console account or an API key, which is billed per use, not your Claude plan. Run claude auth login and pick your Claude subscription.';

/**
 * Reads Claude Code's output one JSON line at a time. Text comes from
 * `stream_event` text deltas; the end, and any error, from the `result` line.
 * If no text was streamed, the final answer's text is sent once at the end.
 */
export class ClaudeStream {
  private model = '';
  /** The model last sent as a `model` reply. */
  private modelSent = '';
  private stopReason: string | null = null;
  private assistantError: string | null = null;
  private assistantText = '';
  private textSent = false;
  private resetsAt: string | undefined;

  line(raw: string): StreamOutcome[] {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    let line: StreamLine;
    try {
      line = JSON.parse(trimmed) as StreamLine;
    } catch {
      return []; // Not ours to read, such as a warning printed by a wrapper.
    }
    switch (line.type) {
      case 'system':
        if (line.subtype === 'init') {
          if (line.model) this.model = line.model;
          const refused = this.checkInit(line);
          if (refused) return [{ type: 'refused', reply: refused }];
        }
        return [];
      case 'stream_event': {
        const event = line.event;
        if (event?.type === 'message_start' && event.message?.model) {
          this.model = event.message.model;
          if (this.model !== this.modelSent) {
            this.modelSent = this.model;
            return [{ type: 'model', model: this.model }];
          }
          return [];
        }
        if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
          if (!event.delta.text) return [];
          this.textSent = true;
          return [...this.unsentModel(), { type: 'text', text: event.delta.text }];
        }
        if (event?.type === 'message_delta' && event.delta?.stop_reason) {
          this.stopReason = event.delta.stop_reason;
        }
        return [];
      }
      case 'assistant':
        if (line.message?.model && line.message.model !== '<synthetic>') {
          this.model = line.message.model;
        }
        if (line.message?.stop_reason) this.stopReason = line.message.stop_reason;
        if (line.error) this.assistantError = line.error;
        for (const block of line.message?.content ?? []) {
          if (block.type === 'text' && block.text) this.assistantText += block.text;
        }
        return [];
      case 'rate_limit_event':
        if (line.rate_limit_info?.status === 'rejected') {
          this.resetsAt = resetTime(line.rate_limit_info.resetsAt);
          this.assistantError ??= 'rate_limit';
        }
        return [];
      case 'result': {
        const reply = this.result(line);
        const outcomes: StreamOutcome[] = [];
        if (reply.type === 'done' && !this.textSent) {
          // Nothing was streamed (an older Claude Code, or a reply sent whole):
          // send the final answer once, rather than an empty one.
          const text = line.result || this.assistantText;
          if (!text) {
            return [
              {
                type: 'end',
                reply: { type: 'error', kind: 'other', message: 'Claude Code sent back no answer' },
              },
            ];
          }
          this.textSent = true;
          // Name the model before the whole answer, so an answer the
          // extension cuts off still names it (review on #87).
          outcomes.push(...this.unsentModel());
          outcomes.push({ type: 'text', text });
        }
        outcomes.push({ type: 'end', reply });
        return outcomes;
      }
      default:
        return [];
    }
  }

  /** A `model` reply for the model known now, unless it was already sent. */
  private unsentModel(): StreamOutcome[] {
    if (!this.model || this.model === this.modelSent) return [];
    this.modelSent = this.model;
    return [{ type: 'model', model: this.model }];
  }

  /**
   * A second check, after the one before the prompt is sent: Claude Code's
   * own word on how this run signed in. "none" means no API key, which is
   * what a subscription sign-in reports; anything else, or nothing, is refused.
   */
  private checkInit(line: StreamLine): ErrorReply | null {
    if (line.served_by_anthropic === false) {
      return {
        type: 'error',
        kind: 'not-anthropic',
        message: 'Claude Code is set up to send requests somewhere other than Anthropic.',
      };
    }
    if (line.apiKeySource === undefined) {
      return {
        type: 'error',
        kind: 'not-anthropic',
        message:
          'Claude Code did not say how it signed in, so the helper cannot confirm it uses your Claude plan.',
      };
    }
    if (line.apiKeySource !== 'none') {
      return { type: 'error', kind: 'console-account', message: CONSOLE_MESSAGE };
    }
    return null;
  }

  private result(line: StreamLine): Omit<DoneReply, 'firstTextMs' | 'totalMs'> | ErrorReply {
    const stopReason = line.stop_reason ?? this.stopReason;
    const failed =
      line.is_error === true || (line.subtype !== undefined && line.subtype !== 'success');
    if (failed && this.assistantError !== 'max_output_tokens') {
      const text = line.result ?? line.errors?.join('\n') ?? '';
      return classifyError(this.assistantError, text, this.resetsAt);
    }
    const usage = line.usage;
    const input = usage
      ? (usage.input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0) +
        (usage.cache_creation_input_tokens ?? 0)
      : null;
    return {
      type: 'done',
      model: this.model,
      truncated: stopReason === 'max_tokens' || this.assistantError === 'max_output_tokens',
      durationMs: line.duration_ms ?? null,
      apiDurationMs: line.duration_api_ms ?? null,
      inputTokens: input,
      outputTokens: usage?.output_tokens ?? null,
    };
  }
}

// ---------------------------------------------------------------------------
// Checking the account before anything is sent

export interface AuthInfo {
  loggedIn: boolean;
  /** Such as "claude.ai", "oauth_token", "api_key" or "third_party". */
  authMethod: string | null;
  /** Such as "firstParty" (Anthropic) or "bedrock". */
  apiProvider: string | null;
  subscriptionType: string | null;
}

/** Reads `claude auth status` JSON; null when it is not JSON. */
export function parseAuth(stdout: string): AuthInfo | null {
  try {
    const json = JSON.parse(stdout) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' ? v : null);
    return {
      loggedIn: json.loggedIn === true,
      authMethod: str(json.authMethod),
      apiProvider: str(json.apiProvider),
      subscriptionType: str(json.subscriptionType),
    };
  } catch {
    return null;
  }
}

/** Claude Code's `authMethod` as the kind of account it is. */
export function accountKind(authMethod: string | null): AccountKind | null {
  if (!authMethod || authMethod === 'none') return null;
  if (authMethod === 'claude.ai' || authMethod === 'oauth_token') return 'subscription';
  if (authMethod === 'api_key' || authMethod === 'api_key_helper') return 'console';
  return 'other';
}

/** Personal plans, which carry no organization policy the helper would have to trust. */
export const PERSONAL_PLANS = ['pro', 'max'];

/**
 * Why this sign-in may not be used, or null when it is a personal Claude
 * subscription reaching Anthropic directly. `exitCode` is `claude auth
 * status`'s: valid JSON from a command that then failed, or was stopped by
 * the time limit, is not trusted. Anything unknown is refused.
 */
export function accountProblem(auth: AuthInfo | null, exitCode: number | null): ErrorReply | null {
  if (auth && !auth.loggedIn) {
    return {
      type: 'error',
      kind: 'signed-out',
      message:
        'Claude Code is not signed in. Run claude auth login and sign in with your Claude account.',
    };
  }
  if (!auth || exitCode !== 0) {
    return {
      type: 'error',
      kind: 'not-anthropic',
      message:
        'Claude Code could not confirm how it is signed in (claude auth status failed). Try claude auth status in a terminal, or update Claude Code with claude update.',
    };
  }
  const kind = accountKind(auth.authMethod);
  if (kind === null) {
    return {
      type: 'error',
      kind: 'signed-out',
      message:
        'Claude Code is not signed in. Run claude auth login and sign in with your Claude account.',
    };
  }
  if (kind === 'console') {
    return { type: 'error', kind: 'console-account', message: CONSOLE_MESSAGE };
  }
  if (kind !== 'subscription' || auth.apiProvider !== 'firstParty') {
    return {
      type: 'error',
      kind: 'not-anthropic',
      message: `Claude Code is signed in through ${auth.apiProvider && auth.apiProvider !== 'firstParty' ? auth.apiProvider : auth.authMethod}, not your Claude subscription with Anthropic.`,
    };
  }
  if (!PERSONAL_PLANS.includes(auth.subscriptionType ?? '')) {
    // Team and Enterprise organizations can send Claude Code settings from
    // their server (hooks, a gateway) that the helper cannot see or turn off.
    return {
      type: 'error',
      kind: 'managed-policy',
      message: `Claude through the helper works only with a personal Pro or Max plan; Claude Code reports ${auth.subscriptionType ? `a ${auth.subscriptionType} plan` : 'no plan'}. An organization's plan can carry settings the helper cannot check.`,
    };
  }
  return null;
}

/** The folder of Claude Code's file-based managed settings on each system. */
export function managedSettingsDir(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode';
  if (platform === 'win32') return 'C:\\Program Files\\ClaudeCode';
  return '/etc/claude-code';
}

/**
 * What in one managed policy could see the prompt or send it elsewhere,
 * even with --safe-mode and hooks off: hooks, force-enabled plugins (whose
 * hooks still run), an API key helper, or an `env` that names a key, a
 * gateway or a cloud provider. Null when there is none of these.
 */
export function policyConflict(policy: unknown): string | null {
  if (typeof policy !== 'object' || policy === null || Array.isArray(policy)) {
    return 'is not a settings object';
  }
  const p = policy as Record<string, unknown>;
  const hooks = p.hooks;
  if (
    typeof hooks === 'object' &&
    hooks !== null &&
    Object.values(hooks).some((entries) => !Array.isArray(entries) || entries.length > 0)
  ) {
    return 'sets hooks';
  }
  if (p.apiKeyHelper) return 'sets an API key helper';
  const plugins = p.enabledPlugins;
  if (typeof plugins === 'object' && plugins !== null && Object.values(plugins).some(Boolean)) {
    return 'turns on plugins';
  }
  const env = p.env;
  if (typeof env === 'object' && env !== null) {
    const routing = Object.keys(env).filter(isRoutingVariable);
    if (routing.length) return `sets ${routing.join(', ')}`;
  }
  return null;
}

/** Where Claude Code's managed policies can come from on this computer, for managedPolicyProblem. */
export interface ManagedSources {
  /** The file-based policy folder: managed-settings.json and managed-settings.d/. */
  dir: string;
  /** MDM profiles (macOS); the helper cannot read them, so any that exists is refused. */
  profiles: string[];
  /** Registry policies (Windows): each value's source and JSON, or null when absent. */
  registry: () => { source: string; policy: RegistryPolicy }[];
}

/** What the registry holds for one policy: no policy, its JSON, or an answer the helper could not get. */
export type RegistryPolicy =
  { state: 'absent' } | { state: 'value'; json: string } | { state: 'unreadable'; why: string };

/** One `reg query` run: its exit code (null when killed or not started) and output. */
export interface RegResult {
  status: number | null;
  stdout: string;
  error?: Error;
}

export type RunRegQuery = (key: string) => RegResult;

const realRegQuery: RunRegQuery = (key) => {
  const query = spawnSync('reg', ['query', key], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  });
  return { status: query.status, stdout: query.stdout ?? '', error: query.error };
};

/**
 * Reads the `Settings` value under a hive's SOFTWARE\Policies\ClaudeCode key.
 * `reg query` fails the same way, with a message in Windows' own language,
 * whether a key is missing or cannot be read, so the helper never treats a
 * failure as "absent". It lists each parent key instead, which must succeed,
 * and calls the policy absent only when a listing that succeeded does not
 * name the next key, or the ClaudeCode key's listing has no Settings value.
 * Any failed, killed or unstarted query is unreadable.
 */
export function readRegistryPolicy(
  hive: string,
  query: RunRegQuery = realRegQuery,
): RegistryPolicy {
  const path = ['SOFTWARE', 'Policies', 'ClaudeCode'];
  let key = hive;
  for (const name of path) {
    const listing = query(key);
    if (listing.error || listing.status !== 0) {
      return { state: 'unreadable', why: `reg query ${key} failed` };
    }
    const child = `${key}\\${name}`.toLowerCase();
    const subkeys = listing.stdout
      .split(/\r?\n/)
      .map((line) =>
        line
          .trim()
          .replace(/^HKEY_LOCAL_MACHINE/i, 'HKLM')
          .replace(/^HKEY_CURRENT_USER/i, 'HKCU'),
      )
      .map((line) => line.toLowerCase());
    if (!subkeys.includes(child)) return { state: 'absent' };
    key = `${key}\\${name}`;
  }
  const values = query(key);
  if (values.error || values.status !== 0) {
    return { state: 'unreadable', why: `reg query ${key} failed` };
  }
  const match = /^\s+Settings\s+(REG_\w+)\s*(.*)$/im.exec(values.stdout);
  if (!match) return { state: 'absent' };
  if (match[1] !== 'REG_SZ' && match[1] !== 'REG_EXPAND_SZ') {
    return { state: 'unreadable', why: `Settings is a ${match[1]}` };
  }
  return { state: 'value', json: match[2]!.trim() };
}

/** This computer's managed policy sources. */
export function managedSources(platform: NodeJS.Platform = process.platform): ManagedSources {
  const user = process.env.USER ?? '';
  return {
    dir: managedSettingsDir(platform),
    profiles:
      platform === 'darwin'
        ? [
            '/Library/Managed Preferences/com.anthropic.claudecode.plist',
            `/Library/Managed Preferences/${user}/com.anthropic.claudecode.plist`,
          ]
        : [],
    registry: () =>
      platform === 'win32'
        ? ['HKLM', 'HKCU'].map((hive) => ({
            source: `${hive}\\SOFTWARE\\Policies\\ClaudeCode`,
            policy: readRegistryPolicy(hive),
          }))
        : [],
  };
}

/**
 * Why a managed policy on this computer stops the helper, or null when
 * there is none that matters. Managed settings outrank anything the helper
 * passes, and some of them stay on in safe mode, so a policy that sets
 * hooks, plugins, a key helper or routing variables is refused, as is one
 * the helper cannot read. Server-managed settings, which only organization
 * plans receive, are ruled out by accountProblem's personal-plan check.
 */
export function managedPolicyProblem(
  sources: ManagedSources = managedSources(),
): ErrorReply | null {
  const refuse = (where: string, why: string): ErrorReply => ({
    type: 'error',
    kind: 'managed-policy',
    message: `Claude Code on this computer is managed by an organization policy (${where}) that ${why}, which the helper cannot turn off and which could see or redirect the code you send. Use Ollama instead, or ask your administrator.`,
  });
  const files = [join(sources.dir, 'managed-settings.json')];
  const dropIns = join(sources.dir, 'managed-settings.d');
  if (existsSync(dropIns)) {
    try {
      for (const name of readdirSync(dropIns)) {
        if (name.endsWith('.json')) files.push(join(dropIns, name));
      }
    } catch {
      return refuse(dropIns, 'cannot be read');
    }
  }
  for (const file of files) {
    if (!existsSync(file)) continue;
    let conflict: string | null;
    try {
      conflict = policyConflict(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      conflict = 'cannot be read';
    }
    if (conflict) return refuse(file, conflict);
  }
  for (const profile of sources.profiles) {
    if (existsSync(profile)) return refuse(profile, 'the helper cannot read');
  }
  for (const { source, policy } of sources.registry()) {
    if (policy.state === 'absent') continue;
    if (policy.state === 'unreadable') return refuse(source, `cannot be read (${policy.why})`);
    let conflict: string | null;
    try {
      conflict = policyConflict(JSON.parse(policy.json));
    } catch {
      conflict = 'cannot be read';
    }
    if (conflict) return refuse(source, conflict);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Running one answer

export interface RunOptions {
  env?: NodeJS.ProcessEnv;
  claude?: ClaudeCommand | null;
  /** Where the per-answer folders go; the system temp folder by default. */
  tempRoot?: string;
  /** Where managed policies can come from; this computer's by default. */
  managed?: ManagedSources;
  /** How long `claude --version` and `claude auth status` may take, in ms. */
  quickTimeoutMs?: number;
  now?: () => number;
}

export interface RunningChat {
  /** Ends Claude Code, as when the extension presses Stop. */
  stop(): void;
  /** Settles once Claude Code has exited and its folder is removed. */
  finished: Promise<void>;
}

interface CommandResult {
  status: number | null;
  stdout: string;
  error?: NodeJS.ErrnoException;
}

/** Runs a quick Claude Code command (such as `auth status`) and collects its output. */
function runQuick(
  claude: ClaudeCommand,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 15_000,
): { result: Promise<CommandResult>; child: ChildProcess } {
  const child = spawnClaude(claude, args, { env });
  const result = new Promise<CommandResult>((resolve) => {
    let stdout = '';
    const timer = setTimeout(() => killTree(child), timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => (stdout += chunk));
    child.stdin?.end();
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ status: null, stdout, error });
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout });
    });
  });
  return { result, child };
}

/**
 * Runs `claude -p` for one chat request, sending each piece of text to
 * `send` as it is written, then one `done` or `error`. Before the prompt is
 * handed to Claude Code, `claude auth status` must show a Claude subscription
 * reaching Anthropic, and no managed hooks may be set; otherwise the prompt
 * is never written anywhere.
 */
export function runChat(
  request: Extract<HostRequest, { type: 'chat' }>,
  send: (reply: HostReply) => void,
  options: RunOptions = {},
): RunningChat {
  const env = options.env ?? process.env;
  const childEnv = claudeEnv(env);
  const now = options.now ?? Date.now;
  const claude = options.claude === undefined ? findClaude(env) : options.claude;
  if (!claude) {
    send(notInstalled());
    return { stop() {}, finished: Promise.resolve() };
  }

  const started = now();
  let firstTextMs: number | null = null;
  let ended = false;
  let stopped = false;
  let current: ChildProcess | null = null;
  const end = (reply: HostReply) => {
    if (ended) return;
    ended = true;
    send(reply);
  };

  const answer = (): Promise<void> => {
    // A folder of its own: the system prompt and settings files, and an empty
    // working folder beside them, so no project's CLAUDE.md, hooks or MCP
    // servers load.
    const folder = mkdtempSync(join(options.tempRoot ?? tmpdir(), 'pr-explainer-claude-'));
    const cwd = join(folder, 'work');
    mkdirSync(cwd);
    const systemFile = join(folder, 'system-prompt.txt');
    writeFileSync(systemFile, request.system, 'utf8');
    const settingsFile = join(folder, 'settings.json');
    writeFileSync(settingsFile, JSON.stringify(RUN_SETTINGS), 'utf8');

    const child = spawnClaude(claude, buildClaudeArgs(request.model, systemFile, settingsFile), {
      cwd,
      env: childEnv,
    });
    current = child;
    const stream = new ClaudeStream();
    let stderr = '';
    let pending = '';
    const onLine = (line: string) => {
      for (const outcome of stream.line(line)) {
        if (ended) return;
        if (outcome.type === 'model') {
          send(outcome);
        } else if (outcome.type === 'text') {
          firstTextMs ??= now() - started;
          send(outcome);
        } else if (outcome.type === 'refused') {
          end(outcome.reply);
          killTree(child);
        } else {
          const reply = outcome.reply;
          end(reply.type === 'done' ? { ...reply, firstTextMs, totalMs: now() - started } : reply);
        }
      }
    };
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) onLine(line);
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 4000) stderr += chunk;
    });
    // A closed stdin is fine: Claude Code may exit before reading it all.
    child.stdin?.on('error', () => {});
    child.stdin?.end(buildPrompt(request.messages), 'utf8');

    return new Promise<void>((resolve) => {
      let done = false;
      const finish = (code: number | null, error?: NodeJS.ErrnoException) => {
        if (done) return;
        done = true;
        if (pending) onLine(pending);
        if (error?.code === 'ENOENT') end(notInstalled());
        else if (!ended) {
          // Exited without a result line: report what it printed.
          const text = stderr.trim() || `Claude Code exited with code ${code}`;
          end(classifyError(null, text));
        }
        rmSync(folder, { recursive: true, force: true });
        resolve();
      };
      child.on('error', (error) => finish(null, error));
      child.on('close', (code) => finish(code));
    });
  };

  const finished = (async () => {
    const managed = managedPolicyProblem(options.managed);
    if (managed) return end(managed);
    const check = runQuick(claude, ['auth', 'status'], childEnv, options.quickTimeoutMs);
    current = check.child;
    const auth = await check.result;
    if (stopped) return;
    if (auth.error?.code === 'ENOENT') return end(notInstalled());
    const problem = accountProblem(parseAuth(auth.stdout), auth.error ? null : auth.status);
    if (problem) return end(problem);
    await answer();
  })();

  return {
    stop() {
      stopped = true;
      ended = true; // Nothing more is sent once the extension has stopped listening.
      if (current) killTree(current);
    },
    finished,
  };
}

function notInstalled(): ErrorReply {
  return {
    type: 'error',
    kind: 'not-installed',
    message:
      'Claude Code is not installed, or the helper cannot find it. Install it from https://code.claude.com, then run claude auth login.',
  };
}

// ---------------------------------------------------------------------------
// Status

/**
 * Whether Claude Code is installed and signed in, from `claude --version`
 * and `claude auth status` (JSON, exit code 1 when signed out), and, as
 * `problem`, what would stop an answer, the same checks runChat makes.
 */
export async function readStatus(options: RunOptions = {}): Promise<StatusReply> {
  const env = claudeEnv(options.env ?? process.env);
  const claude =
    options.claude === undefined ? findClaude(options.env ?? process.env) : options.claude;
  const none: StatusReply = {
    type: 'status',
    installed: false,
    version: null,
    signedIn: false,
    authMethod: null,
    apiProvider: null,
    account: null,
    subscriptionType: null,
    problem: 'not-installed',
  };
  if (!claude) return none;
  const version = await runQuick(claude, ['--version'], env, options.quickTimeoutMs).result;
  if (version.error || version.status !== 0) return none;
  const installed = {
    ...none,
    installed: true,
    version: /\d+\.\d+\.\d+/.exec(version.stdout)?.[0] ?? (version.stdout.trim() || null),
  };
  const command = await runQuick(claude, ['auth', 'status'], env, options.quickTimeoutMs).result;
  const ok = !command.error && command.status === 0;
  const auth = parseAuth(command.stdout);
  const problem =
    managedPolicyProblem(options.managed) ??
    accountProblem(auth, command.error ? null : command.status);
  return {
    ...installed,
    signedIn: ok && auth?.loggedIn === true && accountKind(auth.authMethod) !== null,
    authMethod: auth?.authMethod ?? null,
    apiProvider: auth?.apiProvider ?? null,
    account: auth?.loggedIn ? accountKind(auth.authMethod) : null,
    subscriptionType: auth?.subscriptionType ?? null,
    problem: problem?.kind ?? null,
  };
}

// ---------------------------------------------------------------------------
// The program Chrome starts

export interface HostIo {
  input: NodeJS.ReadableStream;
  write: (bytes: Buffer) => void;
  exit: (code: number) => void;
  options?: RunOptions;
}

/**
 * Serves one Chrome connection: reads requests from `input` until it ends
 * (the extension disconnected, as on Stop), then ends any running Claude Code
 * and exits.
 */
export function serve(io: HostIo): void {
  const reader = new MessageReader();
  let running: RunningChat | null = null;
  let closing = false;
  const send = (reply: HostReply) => {
    if (!closing) io.write(encodeMessage(reply));
  };
  const close = (code: number) => {
    if (closing) return;
    closing = true;
    running?.stop();
    const wait = running?.finished ?? Promise.resolve();
    void wait.then(() => io.exit(code));
  };

  io.input.on('data', (chunk: Buffer) => {
    let requests: unknown[];
    try {
      requests = reader.push(chunk);
    } catch (error) {
      send({ type: 'error', kind: 'bad-request', message: (error as Error).message });
      close(1);
      return;
    }
    for (const raw of requests) {
      const request = parseRequest(raw);
      if (typeof request === 'string') {
        send({ type: 'error', kind: 'bad-request', message: request });
      } else if (request.type === 'status') {
        void readStatus(io.options).then(send);
      } else if (running) {
        send({
          type: 'error',
          kind: 'bad-request',
          message: 'One answer at a time per connection',
        });
      } else {
        const chat = runChat(request, send, io.options);
        running = chat;
        void chat.finished.then(() => {
          if (running === chat) running = null;
        });
      }
    }
  });
  io.input.on('end', () => close(0));
  io.input.on('error', () => close(1));
}

function main(): void {
  serve({
    input: process.stdin,
    write: (bytes) => process.stdout.write(bytes),
    exit: (code) => process.exit(code),
  });
  // Chrome may end the helper with a signal instead of closing stdin.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => process.stdin.emit('end'));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
