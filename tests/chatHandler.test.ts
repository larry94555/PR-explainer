import { chatTokens, codeOfQuestion, fitChatToBudget } from '../src/chat/chatBudget';
import { ChatSession } from '../src/chat/chatSession';
import { createChatHandler, isChatMessages } from '../src/chat/chatHandler';
import { createLlmClient } from '../src/llm/createClient';
import { createLoadedWindowMemory } from '../src/llm/loadedWindow';
import type { RoundTrip } from '../src/trace/types';
import {
  LlmError,
  type ChatMessage,
  type ChatOptions,
  type ChatStreamEnd,
  type LlmClient,
  type ThinkingSupport,
} from '../src/llm/types';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings';

const SETTINGS: Settings = { ...DEFAULT_SETTINGS, model: 'qwen2.5-coder:7b' };
const MESSAGES: ChatMessage[] = [
  { role: 'system', content: 'You help review a PR.' },
  { role: 'user', content: 'Explain this code.' },
  { role: 'assistant', content: '## What it does\nA.' },
  { role: 'user', content: 'How would I unit test this?' },
];

function setup(pieces: string[], error?: Error) {
  const chatStream = vi.fn<
    (messages: ChatMessage[], options: ChatOptions) => AsyncGenerator<string, ChatStreamEnd>
  >(async function* () {
    for (const piece of pieces) yield piece;
    if (error) throw error;
    return { model: SETTINGS.model, doneReason: 'stop' };
  });
  const client: LlmClient = {
    listModels: vi.fn(),
    loadedModels: vi.fn(),
    loadedContextTokens: vi.fn(async () => undefined),
    runningModels: vi.fn(async () => []),
    loadModel: vi.fn(),
    modelContext: vi.fn(),
    chat: vi.fn(),
    chatStream,
  };
  const handler = createChatHandler({
    getSettings: async () => SETTINGS,
    createClient: () => client,
    platform: 'windows',
  });
  return { handler, chatStream };
}

describe('chat handler', () => {
  it('streams the messages with the saved settings and returns the whole answer', async () => {
    const { handler, chatStream } = setup(['Use ', 'fake timers.']);
    const chunks: string[] = [];
    const signal = new AbortController().signal;
    const result = await handler(
      { messages: MESSAGES },
      { onChunk: (t) => chunks.push(t), signal },
    );
    expect(result).toEqual({ status: 'done', answer: 'Use fake timers.', model: SETTINGS.model });
    expect(chunks).toEqual(['Use ', 'fake timers.']);
    expect(chatStream).toHaveBeenCalledWith(MESSAGES, {
      model: SETTINGS.model,
      temperature: SETTINGS.temperature,
      // Chat answers may be longer than the explanation limit (PR 8.4).
      maxResponseTokens: 1024,
      // Keeps the model loaded between questions (PR 8.3).
      keepAliveMinutes: SETTINGS.keepAliveMinutes,
      signal,
    });
  });

  it('marks an answer from Claude as sent to Anthropic, and no other (PR 12.4)', async () => {
    for (const [modelServer, sent] of [
      ['claude', true],
      ['ollama', false],
      ['chrome', false],
    ] as const) {
      const { chatStream } = setup(['A.']);
      const handler = createChatHandler({
        getSettings: async () => ({ ...SETTINGS, modelServer }),
        createClient: () => ({
          listModels: vi.fn(),
          loadedModels: vi.fn(),
          loadedContextTokens: vi.fn(async () => undefined),
          runningModels: vi.fn(async () => []),
          loadModel: vi.fn(),
          modelContext: vi.fn(),
          chat: vi.fn(),
          chatStream,
        }),
        platform: 'windows',
      });
      const result = await handler({ messages: MESSAGES });
      expect(result.status).toBe('done');
      if (sent) expect(result).toMatchObject({ sentTo: 'anthropic' });
      else expect(result).not.toHaveProperty('sentTo');
    }
  });

  it('sends a higher answer limit as it is (PR 8.4)', async () => {
    const { chatStream } = setup(['A.']);
    const handler = createChatHandler({
      getSettings: async () => ({ ...SETTINGS, maxResponseTokens: 4000 }),
      createClient: () => ({
        listModels: vi.fn(),
        loadedModels: vi.fn(),
        loadedContextTokens: vi.fn(async () => undefined),
        runningModels: vi.fn(async () => []),
        loadModel: vi.fn(),
        modelContext: vi.fn(),
        chat: vi.fn(),
        chatStream,
      }),
      platform: 'windows',
    });
    await handler({ messages: MESSAGES });
    expect(chatStream.mock.calls[0]![1].maxResponseTokens).toBe(4000);
  });

  it('returns a message and fix when the LLM fails', async () => {
    const { handler } = setup(['Use '], new LlmError('connection', 'fetch failed'));
    const result = await handler({ messages: MESSAGES });
    expect(result.status).toBe('failed');
    expect(result.status === 'failed' && result.message).toContain(SETTINGS.llmUrl);
  });

  it('rejects messages that do not end with a question, without calling the model', async () => {
    const { handler, chatStream } = setup([]);
    await expect(handler({ messages: MESSAGES.slice(0, 3) })).rejects.toThrow(
      /ends with a question/,
    );
    await expect(handler({ messages: [] })).rejects.toThrow();
    await expect(
      handler({ messages: [{ role: 'tool', content: 'x' }] as unknown as ChatMessage[] }),
    ).rejects.toThrow();
    expect(chatStream).not.toHaveBeenCalled();
  });

  it('isChatMessages checks every message', () => {
    expect(isChatMessages(MESSAGES)).toBe(true);
    expect(isChatMessages('hello')).toBe(false);
    expect(isChatMessages([{ role: 'user', content: 3 }])).toBe(false);
    expect(isChatMessages([null])).toBe(false);
  });

  it('runs the model with the same context size as explanations (PR 6.2)', async () => {
    const { chatStream } = setup(['OK']);
    const client: LlmClient = {
      listModels: vi.fn(),
      loadedModels: vi.fn(),
      loadedContextTokens: vi.fn(async () => undefined),
      runningModels: vi.fn(async () => []),
      loadModel: vi.fn(),
      modelContext: vi.fn(),
      chat: vi.fn(),
      chatStream,
    };
    const handler = createChatHandler({
      getSettings: async () => SETTINGS,
      createClient: () => client,
      platform: 'other',
      contextTokens: async () => 2048,
    });
    await handler({ messages: MESSAGES });
    expect(chatStream.mock.calls[0]![1].contextTokens).toBe(2048);
  });

  it('records its round trips for the debug log, as a chat group (PR 9.3)', async () => {
    const ended: { trip: RoundTrip; cause: string; group: string }[] = [];
    const reply = JSON.stringify({ message: { content: 'Use fake timers.' } }) + '\n';
    const done = JSON.stringify({ done: true, model: SETTINGS.model, done_reason: 'stop' }) + '\n';
    const fetch = vi.fn(async () => new Response(reply + done));
    const handler = createChatHandler({
      getSettings: async () => SETTINGS,
      createClient: (settings, options) => createLlmClient(settings, { fetch, ...options }),
      platform: 'other',
      onRoundTrip: (trip, log) => {
        if (trip.status !== 'running') ended.push({ trip, cause: log.cause, group: log.group });
      },
    });
    const result = await handler({ messages: MESSAGES });
    expect(result).toMatchObject({ status: 'done', answer: 'Use fake timers.' });
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({
      cause: 'chat',
      trip: {
        purpose: 'chat answer',
        cause: 'chat',
        messages: MESSAGES,
        reply: 'Use fake timers.',
      },
    });
  });

  describe('thinking (PR 9.5)', () => {
    async function ask(thinks: ThinkingSupport | null | undefined, letModelThink: boolean) {
      const { chatStream } = setup(['A.']);
      const handler = createChatHandler({
        getSettings: async () => ({ ...SETTINGS, letModelThink }),
        createClient: () => ({
          listModels: vi.fn(),
          loadedModels: vi.fn(),
          loadedContextTokens: vi.fn(async () => undefined),
          runningModels: vi.fn(async () => []),
          loadModel: vi.fn(),
          modelContext: vi.fn(),
          chat: vi.fn(),
          chatStream,
        }),
        platform: 'windows',
        thinking: async () => thinks,
      });
      const result = await handler({ messages: MESSAGES });
      return { result, options: chatStream.mock.calls[0]![1] };
    }

    it('follows the same setting as explanations', async () => {
      expect((await ask({}, false)).options.think).toBe(false);
      expect((await ask({}, true)).options.think).toBe(true);
      expect((await ask({ values: ['low', 'high'] }, false)).options.think).toBe('low');
      expect((await ask(null, true)).options).not.toHaveProperty('think');
      expect((await ask(undefined, false)).options).not.toHaveProperty('think');
    });

    it('answers with only the answer, never the thinking', async () => {
      expect((await ask({}, true)).result).toEqual({
        status: 'done',
        answer: 'A.',
        model: SETTINGS.model,
      });
    });
  });
});

describe('chat handler and the remembered window (PR 9.7)', () => {
  function withMemory(error?: Error, contextTokens?: number) {
    const client = {
      chatStream: vi.fn(async function* () {
        yield 'Answer.';
        if (error) throw error;
        return { model: SETTINGS.model, doneReason: 'stop' } as ChatStreamEnd;
      }),
    } as unknown as LlmClient;
    const loadedWindow = createLoadedWindowMemory();
    const handler = createChatHandler({
      getSettings: async () => SETTINGS,
      createClient: () => client,
      platform: 'windows',
      ...(contextTokens !== undefined && { contextTokens: async () => contextTokens }),
      loadedWindow,
    });
    return { handler, loadedWindow };
  }

  it('remembers the window a question ran with, so the next click need not ask', async () => {
    const { handler, loadedWindow } = withMemory(undefined, 8192);
    await handler({ messages: MESSAGES });
    expect(loadedWindow.known(SETTINGS)).toBe(8192);
  });

  it("forgets after a question sent with the server's own window, or a failed one", async () => {
    const plain = withMemory();
    plain.loadedWindow.start(SETTINGS, 4096).done();
    await plain.handler({ messages: MESSAGES });
    expect(plain.loadedWindow.known(SETTINGS)).toBeUndefined();

    const failed = withMemory(new LlmError('connection', 'down'), 8192);
    failed.loadedWindow.start(SETTINGS, 4096).done();
    const result = await failed.handler({ messages: MESSAGES });
    expect(result.status).toBe('failed');
    expect(failed.loadedWindow.known(SETTINGS)).toBeUndefined();
  });
});

describe('chat handler with a Chat model of its own (PR 9.14)', () => {
  const OWN: Settings = { ...SETTINGS, model: 'qwen2.5-coder:1.5b', chatModel: 'qwen2.5-coder:7b' };

  function withChatModel(settings: Settings, error?: Error) {
    const chatStream = vi.fn<
      (messages: ChatMessage[], options: ChatOptions) => AsyncGenerator<string, ChatStreamEnd>
    >(async function* (_messages, options) {
      yield 'Answer.';
      if (error) throw error;
      return { model: options.model, doneReason: 'stop' };
    });
    const client = { chatStream } as unknown as LlmClient;
    const contextTokens = vi.fn<(settings: Settings) => Promise<number>>(async () => 8192);
    const thinking = vi.fn<(settings: Settings) => Promise<null>>(async () => null);
    const loadedWindow = createLoadedWindowMemory();
    const handler = createChatHandler({
      getSettings: async () => settings,
      createClient: () => client,
      platform: 'windows',
      contextTokens,
      thinking,
      loadedWindow,
    });
    return { handler, chatStream, contextTokens, thinking, loadedWindow };
  }

  it('sends questions to the Chat model', async () => {
    const { handler, chatStream } = withChatModel(OWN);
    const result = await handler({ messages: MESSAGES });
    expect(chatStream.mock.calls[0]![1].model).toBe('qwen2.5-coder:7b');
    expect(result).toEqual({ status: 'done', answer: 'Answer.', model: 'qwen2.5-coder:7b' });
  });

  it('sends them to Model when it is "Same as explanations"', async () => {
    const { handler, chatStream } = withChatModel({ ...OWN, chatModel: '' });
    await handler({ messages: MESSAGES });
    expect(chatStream.mock.calls[0]![1].model).toBe('qwen2.5-coder:1.5b');
  });

  it("looks up the Chat model's context size and thinking, not the explanation model's", async () => {
    const { handler, contextTokens, thinking } = withChatModel(OWN);
    await handler({ messages: MESSAGES });
    expect(contextTokens.mock.calls[0]![0]).toMatchObject({ model: 'qwen2.5-coder:7b' });
    expect(thinking.mock.calls[0]![0]).toMatchObject({ model: 'qwen2.5-coder:7b' });
  });

  it("remembers the Chat model's window without forgetting the explanation model's", async () => {
    const { handler, loadedWindow } = withChatModel(OWN);
    loadedWindow.start(OWN, 2048).done();
    await handler({ messages: MESSAGES });
    expect(loadedWindow.known({ ...OWN, model: 'qwen2.5-coder:7b' })).toBe(8192);
    expect(loadedWindow.known(OWN)).toBe(2048);
  });

  it('names the Chat model in an error', async () => {
    const { handler } = withChatModel(
      OWN,
      new LlmError('model-not-found', 'model "qwen2.5-coder:7b" not found'),
    );
    const result = await handler({ messages: MESSAGES });
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result)).toContain('qwen2.5-coder:7b');
    expect(JSON.stringify(result)).not.toContain('1.5b');
  });
});

describe('Claude chat within the prompt budget (PR 12.5, review on #90)', () => {
  const long = (words: number) => 'word '.repeat(words);
  // A chat about code, then 30 long earlier turns, then the question.
  const chat = (turns: number, questionWords = 5): ChatMessage[] => [
    { role: 'system', content: 'You help review a PR.' },
    { role: 'user', content: 'Explain this code.' },
    { role: 'assistant', content: '## What it does\nA.' },
    ...Array.from({ length: turns }, (_, i): ChatMessage[] => [
      { role: 'user', content: `Question ${i}. ${long(800)}` },
      { role: 'assistant', content: `Answer ${i}. ${long(800)}` },
    ]).flat(),
    { role: 'user', content: `The question now. ${long(questionWords)}` },
  ];

  function claudeSetup(contextTokens: number, modelServer: Settings['modelServer'] = 'claude') {
    const chatStream = vi.fn<
      (messages: ChatMessage[], options: ChatOptions) => AsyncGenerator<string, ChatStreamEnd>
    >(async function* () {
      yield 'ok';
      return { model: 'haiku', doneReason: 'stop' };
    });
    const client = { chatStream } as unknown as LlmClient;
    const handler = createChatHandler({
      getSettings: async () => ({ ...DEFAULT_SETTINGS, modelServer, model: 'haiku' }),
      createClient: () => client,
      platform: 'windows',
      contextTokens: async () => contextTokens,
    });
    return { handler, chatStream };
  }

  it('keeps the code, its explanation and the question, and leaves out the oldest turns', async () => {
    const messages = chat(30);
    expect(chatTokens(messages)).toBeGreaterThan(32_000);
    const { handler, chatStream } = claudeSetup(32_000);
    await expect(handler({ messages })).resolves.toMatchObject({ status: 'done' });
    const sent = chatStream.mock.calls[0]![0];
    expect(chatTokens(sent)).toBeLessThanOrEqual(32_000 - 1024);
    expect(sent.slice(0, 3)).toEqual(messages.slice(0, 3));
    expect(sent.at(-1)).toEqual(messages.at(-1));
    // The newest earlier turns are kept, the oldest go, and turns still alternate.
    expect(sent.at(-2)!.content).toMatch(/^Answer 29\./);
    expect(sent.some((m) => m.content.startsWith('Question 0.'))).toBe(false);
    sent.slice(1).forEach((m, i) => expect(m.role).toBe(i % 2 === 0 ? 'user' : 'assistant'));
  });

  it('sends a short chat whole, and a raised Context size keeps more', async () => {
    const short = chat(2);
    const a = claudeSetup(32_000);
    await a.handler({ messages: short });
    expect(a.chatStream.mock.calls[0]![0]).toEqual(short);
    const b = claudeSetup(200_000);
    await b.handler({ messages: chat(30) });
    expect(b.chatStream.mock.calls[0]![0]).toHaveLength(chat(30).length);
  });

  it('sends nothing when the question alone is over the budget', async () => {
    const { handler, chatStream } = claudeSetup(32_000);
    const result = await handler({ messages: chat(0, 40_000) });
    expect(result).toMatchObject({
      status: 'failed',
      message: expect.stringContaining('too long'),
    });
    expect(chatStream).not.toHaveBeenCalled();
  });

  it('leaves an Ollama chat to Ollama, which trims it with num_ctx', async () => {
    const { handler, chatStream } = claudeSetup(4096, 'ollama');
    await handler({ messages: chat(30) });
    expect(chatStream.mock.calls[0]![0]).toEqual(chat(30));
    expect(fitChatToBudget(chat(1), 1_000_000)?.dropped).toBe(0);
  });
});

describe('the code a trimmed Claude chat is about (review on #90)', () => {
  const long = (words: number) => 'word '.repeat(words);
  const explanation = { what: 'A.', why: 'B.', concerns: 'C.' };

  it('moves the code moved on to onto the question when its first question is left out', () => {
    const session = new ChatSession({ context: 'const a = 1; // code A', explanation });
    session.addTurn(`About A. ${long(50)}`, `A answer. ${long(50)}`);
    session.addCode({ context: 'const b = 2; // code B', about: '`b.ts` line 2' });
    session.addTurn(`About B. ${long(800)}`, `B answer. ${long(800)}`);
    for (let i = 0; i < 20; i++)
      session.addTurn(`More ${i}. ${long(800)}`, `Reply ${i}. ${long(800)}`);
    const messages = session.messagesFor('And now?');
    // The first question about B carries its code; later ones do not.
    expect(codeOfQuestion(messages.find((m) => m.content.includes('About B.'))!.content)).toContain(
      'code B',
    );
    expect(codeOfQuestion(messages.at(-1)!.content)).toBe('');

    const fitted = fitChatToBudget(messages, 20_000)!;
    expect(fitted.dropped).toBeGreaterThan(1);
    expect(fitted.messages.some((m) => m.content.includes('About B.'))).toBe(false);
    // The question now starts with B's code, so the chat is not sent with only A's.
    const asked = fitted.messages.at(-1)!.content;
    expect(asked).toContain('code B');
    expect(asked.endsWith('And now?')).toBe(true);
    expect(chatTokens(fitted.messages)).toBeLessThanOrEqual(20_000);
  });

  it('leaves the code where it is while its question is kept, and does not add old code over newer', () => {
    const session = new ChatSession({ context: 'code A', explanation });
    session.addCode({ context: 'code B', about: 'B' });
    session.addTurn(`About B. ${long(800)}`, `B answer. ${long(800)}`);
    session.addCode({ context: 'code C', about: 'C' });
    session.addTurn(`About C. ${long(50)}`, `C answer. ${long(50)}`);
    const messages = session.messagesFor('Next?');
    const fitted = fitChatToBudget(messages, 1_500)!;
    // B's turn went, C's is kept with its code: the question gets nothing.
    expect(fitted.messages.some((m) => m.content.includes('About B.'))).toBe(false);
    expect(fitted.messages.some((m) => m.content.includes('code C'))).toBe(true);
    expect(fitted.messages.at(-1)!.content).toBe('Next?');
    // A question with code of its own keeps it, and nothing older is added.
    session.addCode({ context: 'code D', about: 'D' });
    const withD = fitChatToBudget(session.messagesFor('D?'), 1_500)!;
    expect(withD.messages.at(-1)!.content).toContain('code D');
    expect(withD.messages.at(-1)!.content).not.toContain('code C');
  });
});
