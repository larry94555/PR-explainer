// PR 12.2: Claude through the user's own Claude Code, over native messaging
// to the helper from PR 12.1. Chrome's connectNative is replaced by a fake
// port that answers with saved helper replies.
import { HOST_NAME, type HostReply } from '../helper/claudeHost.ts';
import {
  CLAUDE_CONTEXT_TOKENS,
  CLAUDE_HOST_NAME,
  ClaudeCodeClient,
  claudeModelLabel,
  disconnectError,
  fitToLimit,
  helperError,
  type NativePortLike,
  type NativeRuntime,
} from '../src/llm/claudeCodeClient';
import { estimateTokens } from '../src/explain/tokenBudget';
import { LlmError, type ChatMessage } from '../src/llm/types';
import { createRoundTripLog } from '../src/net/roundTrips';

const MESSAGES: ChatMessage[] = [
  { role: 'system', content: 'You explain code.' },
  { role: 'user', content: 'What does `x++` do?' },
];

const DONE: HostReply = {
  type: 'done',
  model: 'claude-haiku-5-5',
  truncated: false,
  firstTextMs: 900,
  totalMs: 2100,
  durationMs: 2000,
  apiDurationMs: 1500,
  inputTokens: 120,
  outputTokens: 12,
};

interface FakePort extends NativePortLike {
  sent: unknown[];
  disconnected: boolean;
  /** Sends a reply from the helper. */
  reply(message: HostReply): void;
  /** Chrome closes the port, with `lastError` set to `error`. */
  close(error?: string): void;
}

/**
 * A runtime whose ports answer each request with `script`'s replies, one
 * per tick. With `hold`, the replies wait until the test sends them.
 */
function fakeRuntime(
  script: HostReply[] = [],
  options: { hold?: boolean; closeWith?: string } = {},
) {
  const ports: FakePort[] = [];
  const runtime: NativeRuntime & { ports: FakePort[]; names: string[] } = {
    ports,
    names: [],
    lastError: undefined,
    connectNative(name) {
      runtime.names.push(name);
      const messageListeners: ((m: unknown) => void)[] = [];
      const disconnectListeners: (() => void)[] = [];
      const port: FakePort = {
        sent: [],
        disconnected: false,
        onMessage: { addListener: (l) => void messageListeners.push(l) },
        onDisconnect: { addListener: (l) => void disconnectListeners.push(l) },
        postMessage(message) {
          port.sent.push(message);
          if (options.hold) return;
          void (async () => {
            for (const reply of script) {
              await Promise.resolve();
              if (port.disconnected) return;
              port.reply(reply);
            }
            if (options.closeWith !== undefined) {
              await Promise.resolve();
              port.close(options.closeWith);
            }
          })();
        },
        disconnect() {
          port.disconnected = true;
        },
        reply(message) {
          for (const l of messageListeners) l(message);
        },
        close(error) {
          port.disconnected = true;
          runtime.lastError = error === undefined ? undefined : { message: error };
          for (const l of disconnectListeners) l();
          runtime.lastError = undefined;
        },
      };
      ports.push(port);
      return port;
    },
  };
  return runtime;
}

const text = (t: string): HostReply => ({ type: 'text', text: t });

async function collect(stream: AsyncGenerator<string, unknown>) {
  const pieces: string[] = [];
  let next = await stream.next();
  while (!next.done) {
    pieces.push(next.value);
    next = await stream.next();
  }
  return { pieces, end: next.value };
}

describe('ClaudeCodeClient (PR 12.2)', () => {
  it('talks to the helper by the name it is registered under', () => {
    expect(CLAUDE_HOST_NAME).toBe(HOST_NAME);
  });

  it('sends the system prompt and messages, and returns the whole answer', async () => {
    const runtime = fakeRuntime([text('It adds '), text('one.'), DONE]);
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    const reply = await client.chat(MESSAGES, {
      model: 'haiku',
      temperature: 0.2,
      maxResponseTokens: 500,
      keepAliveMinutes: 30,
    });
    expect(reply).toEqual({
      content: 'It adds one.',
      model: 'claude-haiku-5-5',
      timings: { totalMs: 2000, promptTokens: 120, answerTokens: 12 },
    });
    expect(runtime.names).toEqual([CLAUDE_HOST_NAME]);
    // No temperature or reply limit: Claude Code takes neither.
    expect(runtime.ports[0]!.sent).toEqual([
      {
        type: 'chat',
        model: 'haiku',
        system: 'You explain code.',
        messages: [{ role: 'user', content: 'What does `x++` do?' }],
      },
    ]);
    // The port is closed once the answer is in.
    expect(runtime.ports[0]!.disconnected).toBe(true);
  });

  it('streams the answer piece by piece, one port per request', async () => {
    const runtime = fakeRuntime([text('a'), text(''), text('b'), DONE]);
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    const first = await collect(client.chatStream(MESSAGES, { model: 'haiku' }));
    expect(first.pieces).toEqual(['a', 'b']);
    expect(first.end).toMatchObject({ model: 'claude-haiku-5-5', doneReason: 'stop' });
    await collect(client.chatStream(MESSAGES, { model: 'sonnet' }));
    expect(runtime.ports).toHaveLength(2);
    expect(runtime.ports[1]!.sent[0]).toMatchObject({ model: 'sonnet' });
  });

  it('keeps earlier chat turns, and reports an answer Claude Code cut off', async () => {
    const runtime = fakeRuntime([text('Yes.'), { ...DONE, truncated: true }]);
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    const chat: ChatMessage[] = [
      ...MESSAGES,
      { role: 'assistant', content: 'It adds one.' },
      { role: 'user', content: 'Always?' },
    ];
    const { end } = await collect(client.chatStream(chat, { model: 'opus' }));
    expect(end).toMatchObject({ doneReason: 'length' });
    expect(runtime.ports[0]!.sent[0]).toMatchObject({
      messages: [
        { role: 'user', content: 'What does `x++` do?' },
        { role: 'assistant', content: 'It adds one.' },
        { role: 'user', content: 'Always?' },
      ],
    });
  });

  it('stops reading at about Max response length, closes the port and says it was cut off', async () => {
    const long = 'word '.repeat(40); // about 50 tokens
    const runtime = fakeRuntime([text(long), text(long), text(long), DONE]);
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    const { pieces, end } = await collect(
      client.chatStream(MESSAGES, { model: 'haiku', maxResponseTokens: 80 }),
    );
    expect(pieces).toEqual([long, long]);
    expect(end).toMatchObject({ doneReason: 'length' });
    expect(runtime.ports[0]!.disconnected).toBe(true);
  });

  it('names the model this request reported when it cuts an answer off (review on #87)', async () => {
    const start = (model: string): HostReply => ({ type: 'model', model });
    const runtime = fakeRuntime([start('claude-sonnet-5-6'), text('word '.repeat(200)), DONE]);
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    // The first request since the worker started: no earlier answer to go by.
    const { end } = await collect(
      client.chatStream(MESSAGES, { model: 'sonnet', maxResponseTokens: 10 }),
    );
    expect(end).toMatchObject({ model: 'claude-sonnet-5-6', doneReason: 'length' });
  });

  it('names a new version when the alias moves to one, not the one before (review on #87)', async () => {
    const start = (model: string): HostReply => ({ type: 'model', model });
    const old = fakeRuntime([start('claude-haiku-5-5'), text('One.'), DONE]);
    await collect(
      new ClaudeCodeClient({ runtime: () => old }).chatStream(MESSAGES, { model: 'haiku' }),
    );
    const moved = fakeRuntime([start('claude-haiku-5-6'), text('word '.repeat(200))]);
    const { end } = await collect(
      new ClaudeCodeClient({ runtime: () => moved }).chatStream(MESSAGES, {
        model: 'haiku',
        maxResponseTokens: 10,
      }),
    );
    expect(end).toMatchObject({ model: 'claude-haiku-5-6', doneReason: 'length' });
  });

  it("keeps the alias, rather than borrow another answer's model, when the helper has not said", async () => {
    const earlier = fakeRuntime([text('One.'), { ...DONE, model: 'claude-haiku-5-5' }]);
    await collect(
      new ClaudeCodeClient({ runtime: () => earlier }).chatStream(MESSAGES, { model: 'haiku' }),
    );
    const runtime = fakeRuntime([text('word '.repeat(200)), DONE]);
    const { end } = await collect(
      new ClaudeCodeClient({ runtime: () => runtime }).chatStream(MESSAGES, {
        model: 'haiku',
        maxResponseTokens: 10,
      }),
    );
    expect(end).toMatchObject({ model: 'haiku', doneReason: 'length' });
  });

  it('cuts a whole answer sent at once to about Max response length (review on #87)', async () => {
    const whole = 'word '.repeat(2000); // about 2,000 tokens in one piece
    const runtime = fakeRuntime([text(whole), DONE]);
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    const { pieces, end } = await collect(
      client.chatStream(MESSAGES, { model: 'haiku', maxResponseTokens: 100 }),
    );
    expect(pieces).toHaveLength(1);
    expect(estimateTokens(pieces[0]!)).toBeLessThanOrEqual(100);
    expect(estimateTokens(pieces[0]!)).toBeGreaterThanOrEqual(99);
    expect(whole.startsWith(pieces[0]!)).toBe(true);
    expect(end).toMatchObject({ doneReason: 'length' });
    expect(runtime.ports[0]!.disconnected).toBe(true);
  });

  it('names the model when a whole answer sent at once is cut off before the end (review on #87)', async () => {
    // The helper's order for an answer that was not streamed: model, the whole text, done.
    const whole = 'word '.repeat(2000);
    const runtime = fakeRuntime([
      { type: 'model', model: 'claude-haiku-5-6' },
      text(whole),
      { ...DONE, model: 'claude-haiku-5-6' },
    ]);
    const { end } = await collect(
      new ClaudeCodeClient({ runtime: () => runtime }).chatStream(MESSAGES, {
        model: 'haiku',
        maxResponseTokens: 100,
      }),
    );
    expect(end).toMatchObject({ model: 'claude-haiku-5-6', doneReason: 'length' });
  });

  it('fits text to a limit', () => {
    expect(fitToLimit('', 'one two', 10)).toBe('one two');
    expect(estimateTokens(fitToLimit('a ', 'word '.repeat(50), 5))).toBeLessThanOrEqual(4);
    expect(fitToLimit('word '.repeat(10), 'more', 10)).toBe('');
  });

  it('closes the port on Stop, which ends Claude Code', async () => {
    const runtime = fakeRuntime([], { hold: true });
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    const controller = new AbortController();
    const stream = client.chatStream(MESSAGES, { model: 'haiku', signal: controller.signal });
    const first = stream.next();
    await Promise.resolve();
    runtime.ports[0]!.reply(text('Half'));
    expect((await first).value).toBe('Half');
    const second = stream.next();
    controller.abort();
    await expect(second).rejects.toMatchObject({ kind: 'aborted' });
    expect(runtime.ports[0]!.disconnected).toBe(true);
  });

  it('closes the port when the caller stops reading early', async () => {
    const runtime = fakeRuntime([text('a'), text('b'), DONE]);
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    for await (const piece of client.chatStream(MESSAGES, { model: 'haiku' })) {
      expect(piece).toBe('a');
      break;
    }
    expect(runtime.ports[0]!.disconnected).toBe(true);
  });

  it('does not connect when the request is already stopped', async () => {
    const runtime = fakeRuntime([DONE]);
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    const controller = new AbortController();
    controller.abort();
    await expect(
      client.chat(MESSAGES, { model: 'haiku', signal: controller.signal }),
    ).rejects.toMatchObject({ kind: 'aborted' });
    expect(runtime.ports).toHaveLength(0);
  });

  it.each([
    [{ kind: 'signed-out', message: 'Not signed in' }, 'claude-signed-out'],
    [
      { kind: 'usage-limit', message: 'Limit', resetsAt: '2026-12-31T22:00:00.000Z' },
      'usage-limit',
    ],
    [{ kind: 'not-installed', message: 'No Claude Code' }, 'claude-unavailable'],
    [{ kind: 'console-account', message: 'Console' }, 'claude-unavailable'],
    [{ kind: 'not-anthropic', message: 'Gateway' }, 'claude-unavailable'],
    [{ kind: 'managed-policy', message: 'Managed' }, 'claude-unavailable'],
    [{ kind: 'model-not-found', message: 'No such model' }, 'claude-error'],
    [{ kind: 'bad-request', message: 'Bad' }, 'claude-error'],
    [{ kind: 'other', message: 'Crashed' }, 'claude-error'],
  ] as const)('maps the helper error %o to %s', async (reply, kind) => {
    const runtime = fakeRuntime([{ type: 'error', ...reply }]);
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    const error = await client.chat(MESSAGES, { model: 'haiku' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect(error).toMatchObject({ kind, message: reply.message });
    if (kind === 'claude-unavailable') {
      expect((error as LlmError).details.reason).toBe(reply.kind);
    }
    if (reply.kind === 'usage-limit') {
      expect((error as LlmError).details.resetsAt).toBe('2026-12-31T22:00:00.000Z');
    }
  });

  it.each([
    'Specified native messaging host not found.',
    'Access to the specified native messaging host is forbidden.',
  ])('says the helper is missing when Chrome says "%s"', async (chromeMessage) => {
    const runtime = fakeRuntime([], { closeWith: chromeMessage });
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    await expect(client.chat(MESSAGES, { model: 'haiku' })).rejects.toMatchObject({
      kind: 'helper-missing',
    });
  });

  it('says the helper stopped when it exits without an answer', async () => {
    const runtime = fakeRuntime([text('Half')], { closeWith: 'Native host has exited.' });
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    await expect(client.chat(MESSAGES, { model: 'haiku' })).rejects.toMatchObject({
      kind: 'claude-error',
      message: 'The Claude Code helper stopped before it answered (Native host has exited.).',
    });
  });

  it('says the helper is missing when Chrome will not connect at all', async () => {
    const runtime: NativeRuntime = {
      connectNative: () => {
        throw new Error("Error in invocation: No such native application 'x'");
      },
    };
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    await expect(client.chat(MESSAGES, { model: 'haiku' })).rejects.toMatchObject({
      kind: 'helper-missing',
    });
  });

  it('refuses a model that is not Opus, Sonnet or Haiku without connecting', async () => {
    const runtime = fakeRuntime([DONE]);
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    await expect(client.chat(MESSAGES, { model: 'qwen2.5-coder:7b' })).rejects.toMatchObject({
      kind: 'claude-error',
    });
    await expect(client.chat(MESSAGES, { model: '' })).rejects.toMatchObject({ kind: 'no-model' });
    expect(runtime.ports).toHaveLength(0);
  });

  it('lists the three models, and gives each its context window from the table', async () => {
    const client = new ClaudeCodeClient({ runtime: () => fakeRuntime() });
    expect(await client.listModels()).toEqual([
      { name: 'opus' },
      { name: 'sonnet' },
      { name: 'haiku' },
    ]);
    expect(await client.modelContext('sonnet')).toEqual({
      maxTokens: CLAUDE_CONTEXT_TOKENS.sonnet,
      configuredTokens: CLAUDE_CONTEXT_TOKENS.sonnet,
      capabilities: ['completion'],
    });
    // Not a reasoning model as far as Ollama's `think` goes: none is sent.
    expect(await client.modelContext('gpt-oss')).toEqual({ capabilities: ['completion'] });
  });

  it('names each model', () => {
    expect(claudeModelLabel('opus')).toBe('Claude Opus');
    expect(claudeModelLabel('sonnet')).toBe('Claude Sonnet');
    expect(claudeModelLabel('claude-haiku-5-5')).toBe('Claude Haiku');
    expect(claudeModelLabel('something-else')).toBe('something-else');
  });

  it('does nothing for the Ollama-only calls, without connecting', async () => {
    const runtime = fakeRuntime();
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    expect(await client.loadedModels()).toEqual([]);
    expect(await client.runningModels()).toEqual([]);
    expect(await client.loadedContextTokens()).toBeUndefined();
    await expect(client.loadModel()).resolves.toBeUndefined();
    expect(runtime.ports).toHaveLength(0);
  });

  it('records each request for the debug window, with the model by name', async () => {
    const roundTrips = createRoundTripLog('click');
    const runtime = fakeRuntime([text('It adds one.'), DONE]);
    const client = new ClaudeCodeClient({ runtime: () => runtime, roundTrips });
    await client.chat(MESSAGES, { model: 'haiku' });
    const failing = fakeRuntime([{ type: 'error', kind: 'signed-out', message: 'Not signed in' }]);
    await new ClaudeCodeClient({ runtime: () => failing, roundTrips })
      .chat(MESSAGES, { model: 'haiku' })
      .catch(() => {});
    expect(roundTrips.list()).toEqual([
      expect.objectContaining({
        target: 'claude',
        endpoint: CLAUDE_HOST_NAME,
        purpose: 'explanation',
        model: 'Claude Haiku',
        status: 'done',
        reply: 'It adds one.',
        messages: MESSAGES,
      }),
      expect.objectContaining({ status: 'failed', error: 'Not signed in' }),
    ]);
  });

  it('maps errors without a port too', () => {
    expect(disconnectError(undefined).kind).toBe('claude-error');
    expect(helperError({ type: 'error', kind: 'other', message: 'x' }).kind).toBe('claude-error');
  });
});

describe('ClaudeCodeClient status (PR 12.3)', () => {
  const STATUS: HostReply = {
    type: 'status',
    installed: true,
    version: '2.1.358',
    signedIn: true,
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
    account: 'subscription',
    subscriptionType: 'pro',
    problem: null,
  };

  it('asks the helper for its status, sends no prompt, and closes the port', async () => {
    const runtime = fakeRuntime([STATUS]);
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    await expect(client.status()).resolves.toEqual(STATUS);
    expect(runtime.names).toEqual([CLAUDE_HOST_NAME]);
    expect(runtime.ports[0]!.sent).toEqual([{ type: 'status' }]);
    expect(runtime.ports[0]!.disconnected).toBe(true);
  });

  it('says the helper is missing when Chrome cannot find it', async () => {
    const runtime = fakeRuntime([], { closeWith: 'Specified native messaging host not found.' });
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    await expect(client.status()).rejects.toMatchObject({ kind: 'helper-missing' });
  });

  it('passes on an error the helper sends instead', async () => {
    const runtime = fakeRuntime([{ type: 'error', kind: 'bad-request', message: 'Bad' }]);
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    await expect(client.status()).rejects.toMatchObject({ kind: 'claude-error', message: 'Bad' });
  });
});
