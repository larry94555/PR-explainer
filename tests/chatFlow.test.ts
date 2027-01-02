import type { AnsweredBy } from '../src/popup/answeredBy';
import {
  chatSessionFor,
  CurrentChat,
  EMPTY_ANSWER,
  panelMessages,
  startChat,
} from '../src/chat/chatFlow';
import type { ChatResult } from '../src/chat/chatHandler';
import {
  CHAT_PANEL_ID,
  currentChatPanel,
  openChatPanel,
  STOPPED_EMPTY,
  STOPPED_NOTE,
} from '../src/chat/chatPanel';
import {
  ChatSession,
  ChatSessions,
  formatExplanation,
  type ChatSeed,
} from '../src/chat/chatSession';
import { SAMPLE_CONTEXT } from '../src/explain/sampleContext';
import type { ChatMessage } from '../src/llm/types';
import { RequestError } from '../src/messaging/client';

const SEED: ChatSeed = {
  context: SAMPLE_CONTEXT,
  explanation: {
    what: 'Defines the host names that count as this laptop.',
    why: 'The settings page only accepts a local LLM address.',
    concerns: '- `[::1]` needs brackets in a URL.',
  },
};
const SUBJECT = { filePath: 'src/settings.ts', startLine: 14 };
const MODEL = 'qwen2.5-coder:7b';

/** One request the fake service worker is answering; the test decides how it ends. */
interface FakeRequest {
  messages: ChatMessage[];
  chunk(text: string, answeredBy?: AnsweredBy): void;
  resolve(result: ChatResult): void;
  reject(error: unknown): void;
  stop: ReturnType<typeof vi.fn>;
}

/** Opens the real chat panel with a mocked client. */
function setup(session = new ChatSession(SEED), streamAnswers = false) {
  const requests: FakeRequest[] = [];
  const ask = vi.fn(
    (messages: ChatMessage[], onChunk: (text: string, answeredBy?: AnsweredBy) => void) => {
      let resolve!: (result: ChatResult) => void;
      let reject!: (error: unknown) => void;
      const result = new Promise<ChatResult>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      result.catch(() => {});
      const stop = vi.fn();
      requests.push({ messages, chunk: onChunk, resolve, reject, stop });
      return { result, stop };
    },
  );
  const panel = startChat(
    { ask, openPanel: (options) => openChatPanel({ ...options, streamAnswers }) },
    session,
    SUBJECT,
  );
  return { session, panel, ask, requests, last: () => requests.at(-1)! };
}

function root(): ShadowRoot {
  return document.getElementById(CHAT_PANEL_ID)!.shadowRoot!;
}

function send(question: string): void {
  const input = root().querySelector<HTMLTextAreaElement>('.input')!;
  input.value = question;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true }),
  );
}

const shown = () =>
  [...root().querySelectorAll<HTMLElement>('.message')].map((el) => el.textContent);
const lastAnswer = () => [...root().querySelectorAll<HTMLElement>('.message')].at(-1)!;
const sendDisabled = () => root().querySelector<HTMLButtonElement>('.send')!.disabled;
const stopButton = () => root().querySelector<HTMLButtonElement>('.stop')!;
const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  currentChatPanel()?.close();
  document.body.innerHTML = '';
});

describe('chat flow', () => {
  it('opens the panel with the explanation, about the clicked code', () => {
    setup();
    expect(root().querySelector('.subject')!.textContent).toBe('src/settings.tsline 14');
    expect(shown()).toEqual([
      expect.stringContaining('Defines the host names that count as this laptop.'),
    ]);
  });

  it('sends the code and the explanation with the first question, and shows the answer whole', async () => {
    const { session, last } = setup();
    send('How would I unit test this?');

    const { messages } = last();
    expect(messages[1]!.content).toContain(SAMPLE_CONTEXT.trimEnd());
    expect(messages[2]).toEqual({
      role: 'assistant',
      content: formatExplanation(SEED.explanation),
    });
    expect(messages.at(-1)).toEqual({ role: 'user', content: 'How would I unit test this?' });
    expect(sendDisabled()).toBe(true);
    expect(root().querySelector('.chat')!.getAttribute('data-busy')).toBe('true');

    // Kept back while it is written (PR 9.6): the answer stays empty ("Thinking…").
    last().chunk('Use **fake');
    last().chunk(' timers**.');
    expect(lastAnswer().textContent).toBe('');
    expect(lastAnswer().childNodes).toHaveLength(0);

    last().resolve({ status: 'done', answer: 'Use **fake timers**.', model: MODEL });
    await flush();
    expect(lastAnswer().querySelector('strong')!.textContent).toBe('fake timers');
    expect(root().querySelector('.chat')!.getAttribute('data-busy')).toBe('false');
    expect(session.turns).toEqual([
      {
        question: 'How would I unit test this?',
        answer: 'Use **fake timers**.',
        answeredBy: { model: MODEL },
      },
    ]);
  });

  describe('the whole answer once (PR 9.6)', () => {
    // Records every change to the answer's children from here on.
    const watch = (element: HTMLElement) => {
      const records: MutationRecord[] = [];
      const observer = new MutationObserver((batch) => records.push(...batch));
      observer.observe(element, { childList: true });
      return () => {
        records.push(...observer.takeRecords());
        observer.disconnect();
        return records;
      };
    };

    it('shows a streamed answer in exactly one update, the final answer', async () => {
      const { last } = setup();
      send('How would I unit test this?');
      const answer = lastAnswer();
      const changes = watch(answer);
      last().chunk('Use **fake');
      last().chunk(' timers**.');
      last().resolve({ status: 'done', answer: 'Use **fake timers**.', model: MODEL });
      await flush();
      expect(changes()).toHaveLength(1);
      expect(answer.textContent).toBe('Use fake timers.');
    });

    it('shows the final answer, not the streamed text, when they differ', async () => {
      const { last } = setup();
      send('Why?');
      last().chunk('<think>hmm</think>Because');
      last().resolve({ status: 'done', answer: 'Because.', model: MODEL });
      await flush();
      expect(lastAnswer().textContent).toBe('Because.');
    });

    it('never shows partial text before a failed answer: only the error, once', async () => {
      const { last } = setup();
      send('Why?');
      const answer = lastAnswer();
      const changes = watch(answer);
      last().chunk('Half an ');
      last().chunk('answer');
      last().resolve({ status: 'failed', message: 'It broke.', fix: 'Fix it.' });
      await flush();
      const records = changes();
      expect(records).toHaveLength(1);
      expect([...records[0]!.addedNodes].map((n) => n.textContent)).toEqual([
        'It broke.',
        'Fix it.',
      ]);
      expect(answer.textContent).not.toContain('Half');
      expect(root().querySelector('.chat')!.getAttribute('data-busy')).toBe('false');
    });

    it('never shows partial text before a request that throws', async () => {
      const { last } = setup();
      send('Why?');
      const answer = lastAnswer();
      const changes = watch(answer);
      last().chunk('Half an answer');
      last().reject(new Error('port closed'));
      await flush();
      expect(changes()).toHaveLength(1);
      expect(answer.dataset.status).toBe('failed');
      expect(answer.textContent).not.toContain('Half');
    });

    it('never shows partial text before an empty final answer', async () => {
      const { last } = setup();
      send('Why?');
      last().chunk('<think>only thinking</think>');
      last().resolve({ status: 'done', answer: '', model: MODEL });
      await flush();
      expect(lastAnswer().textContent).toBe(EMPTY_ANSWER.message + EMPTY_ANSWER.fix);
    });

    it('still shows the text so far when stopped', () => {
      const { last } = setup();
      send('Explain the regex');
      last().chunk('It matches');
      stopButton().click();
      expect(lastAnswer().textContent).toBe(`It matches${STOPPED_NOTE}`);
    });

    it('says how long a failed answer took', async () => {
      const { last } = setup();
      send('Why?');
      last().resolve({ status: 'failed', message: 'It broke.', fix: 'Fix it.' });
      await flush();
      expect(lastAnswer().nextElementSibling!.textContent).toMatch(/^Failed after /);
    });
  });

  it('streams the answer word by word with Show answers as they are written on (PR 9.6)', async () => {
    const { last } = setup(new ChatSession(SEED), true);
    send('How would I unit test this?');
    last().chunk('Use **fake');
    last().chunk(' timers**.');
    expect(lastAnswer().querySelector('strong')!.textContent).toBe('fake timers');
    last().resolve({ status: 'done', answer: 'Use **fake timers**.', model: MODEL });
    await flush();
    expect(lastAnswer().textContent).toBe('Use fake timers.');
  });

  it('includes earlier turns in a follow-up question', async () => {
    const { last } = setup();
    send('How would I unit test this?');
    last().resolve({ status: 'done', answer: 'Use fake timers.', model: MODEL });
    await flush();

    send('Can you show that in Jest?');
    expect(last().messages.slice(3)).toEqual([
      { role: 'user', content: 'How would I unit test this?' },
      { role: 'assistant', content: 'Use fake timers.' },
      { role: 'user', content: 'Can you show that in Jest?' },
    ]);
  });

  it('Stop ends the request, keeps the text so far, and the next question builds on it', async () => {
    const { session, last, requests } = setup();
    send('Explain the regex');
    last().chunk('It matches');
    stopButton().click();

    expect(requests[0]!.stop).toHaveBeenCalledOnce();
    expect(lastAnswer().textContent).toBe(`It matches${STOPPED_NOTE}`);
    expect(session.turns).toEqual([{ question: 'Explain the regex', answer: 'It matches' }]);

    // What the stopped request sends later changes nothing.
    requests[0]!.chunk(' localhost');
    requests[0]!.reject(new RequestError('Stopped by the user', 'AbortError'));
    await flush();
    expect(lastAnswer().textContent).toBe(`It matches${STOPPED_NOTE}`);

    expect(root().querySelector('.chat')!.getAttribute('data-busy')).toBe('false');
    send('Go on');
    expect(requests).toHaveLength(2);
    expect(last().messages.at(-2)).toEqual({ role: 'assistant', content: 'It matches' });
  });

  it('Stop before any text records nothing', () => {
    const { session } = setup();
    send('Explain the regex');
    stopButton().click();
    expect(lastAnswer().textContent).toBe(STOPPED_EMPTY);
    expect(session.turns).toEqual([]);
  });

  it('shows a failed answer with its fix, records nothing, and lets the user ask again', async () => {
    const { session, last, requests } = setup();
    send('Explain the regex');
    last().resolve({ status: 'failed', message: 'Ollama is not running.', fix: 'Start it.' });
    await flush();

    expect(lastAnswer().dataset.status).toBe('failed');
    expect(lastAnswer().querySelector('.error-message')!.textContent).toBe(
      'Ollama is not running.',
    );
    expect(lastAnswer().querySelector('.fix')!.textContent).toBe('Start it.');
    expect(session.turns).toEqual([]);

    send('Explain the regex');
    expect(requests).toHaveLength(2);
    expect(last().messages.filter((m) => m.role === 'user')).toHaveLength(2);
  });

  it('shows a friendly error when the service worker cannot be reached', async () => {
    const { session, last } = setup();
    send('Explain the regex');
    last().reject(
      new RequestError('Could not reach the service worker: Extension context invalidated.'),
    );
    await flush();
    expect(lastAnswer().textContent).toContain('Extension context invalidated');
    expect(lastAnswer().textContent).toContain('Reload this page');
    expect(session.turns).toEqual([]);
    expect(sendDisabled()).toBe(true); // Empty box, but no longer busy.
    expect(root().querySelector('.chat')!.getAttribute('data-busy')).toBe('false');
  });

  it('says so when the model finishes without an answer', async () => {
    const { session, last } = setup();
    send('Explain the regex');
    last().resolve({ status: 'done', answer: '  ', model: MODEL });
    await flush();
    expect(lastAnswer().textContent).toBe(EMPTY_ANSWER.message + EMPTY_ANSWER.fix);
    expect(session.turns).toEqual([]);
  });

  it('closing the panel stops the request', () => {
    const { panel, last } = setup();
    send('Explain the regex');
    panel.close();
    expect(last().stop).toHaveBeenCalledOnce();
  });

  it('reopening shows the earlier turns', async () => {
    const first = setup();
    send('How would I unit test this?');
    first.last().resolve({ status: 'done', answer: 'Use fake timers.', model: MODEL });
    await flush();
    first.panel.close();

    setup(first.session);
    expect(shown()).toHaveLength(3);
    expect(shown().slice(1)).toEqual(['How would I unit test this?', 'Use fake timers.']);
    expect(panelMessages(first.session)[0]!.text).toBe(formatExplanation(SEED.explanation));
  });
});

describe('chat across lines (PR 5.4)', () => {
  const OTHER = 'File: src/settings.ts\n  42 + return LOCAL_HOSTS.has(url.hostname);';
  const OTHER_SUBJECT = { filePath: 'src/settings.ts', startLine: 42 };
  const notes = () => [...root().querySelectorAll('.note')].map((el) => el.textContent);
  const header = () => root().querySelector('.subject')!.textContent;

  it('adds clicked code to the conversation and sends it with the next question', async () => {
    const { panel, session, last } = setup();
    send('What does this do?');
    last().resolve({ status: 'done', answer: 'It lists local hosts.', model: MODEL });
    await flush();

    expect(panel.addCode(OTHER, OTHER_SUBJECT)).toBe(true);
    expect(header()).toBe('src/settings.tsline 42');
    expect(notes()).toEqual(['Now looking at src/settings.ts line 42']);
    expect(root().activeElement).toBe(root().querySelector('.input'));

    send('How does this relate to the previous line?');
    const messages = last().messages;
    // The first code and the earlier answer are still there.
    expect(messages[1]!.content).toContain(SAMPLE_CONTEXT.trimEnd());
    expect(messages[4]).toEqual({ role: 'assistant', content: 'It lists local hosts.' });
    expect(messages.at(-1)!.content).toContain(OTHER);
    expect(messages.at(-1)!.content).toMatch(/How does this relate to the previous line\?$/);
    expect(session.entries.map((e) => e.kind)).toEqual(['turn', 'code']);
  });

  it('ignores the code the chat is already about, and refuses once closed', () => {
    const { panel, session } = setup();
    expect(panel.addCode(SEED.context, SUBJECT)).toBe(true);
    expect(notes()).toEqual([]);
    expect(session.entries).toEqual([]);

    panel.close();
    expect(panel.addCode(OTHER, OTHER_SUBJECT)).toBe(false);
    expect(session.entries).toEqual([]);
  });

  it('records code clicked while an answer is being written after that answer', async () => {
    const { panel, session, last } = setup();
    send('What does this do?');
    panel.addCode(OTHER, OTHER_SUBJECT);
    // Shown at once, below the answer being written.
    expect(root().querySelector('.messages')!.lastElementChild!.className).toBe('note');
    expect(session.entries).toEqual([]);

    last().resolve({ status: 'done', answer: 'It lists local hosts.', model: MODEL });
    await flush();
    expect(session.entries.map((e) => e.kind)).toEqual(['turn', 'code']);
    send('And this one?');
    expect(last().messages.at(-1)!.content).toContain(OTHER);
  });

  it('records queued code after a stopped or failed answer too', async () => {
    const { panel, session, last } = setup();
    send('First?');
    last().chunk('Partly');
    panel.addCode(OTHER, OTHER_SUBJECT);
    stopButton().click();
    expect(session.entries.map((e) => e.kind)).toEqual(['turn', 'code']);

    send('Second?');
    panel.addCode('File: b.ts\n  1 + b', { filePath: 'b.ts', startLine: 1 });
    last().resolve({ status: 'failed', message: 'Down', fix: 'Start it' });
    await flush();
    expect(session.entries.map((e) => e.kind)).toEqual(['turn', 'code', 'code']);
  });

  it('New chat stops the answer and clears the conversation back to the explanation', async () => {
    const { panel, session, last, requests } = setup();
    send('What does this do?');
    last().resolve({ status: 'done', answer: 'It lists local hosts.', model: MODEL });
    await flush();
    panel.addCode(OTHER, OTHER_SUBJECT);
    send('And this?');
    last().chunk('Half');

    root().querySelector<HTMLButtonElement>('.new-chat')!.click();
    expect(requests.at(-1)!.stop).toHaveBeenCalled();
    expect(session.entries).toEqual([]);
    expect(shown()).toEqual([expect.stringContaining('Defines the host names')]);
    expect(notes()).toEqual([]);
    expect(header()).toBe('src/settings.tsline 14');
    expect(sendDisabled()).toBe(true);
    expect(root().querySelector('.chat')!.getAttribute('data-busy')).toBe('false');

    // A late answer from the stopped request changes nothing.
    requests.at(-1)!.resolve({ status: 'done', answer: 'Late', model: MODEL });
    await flush();
    expect(session.entries).toEqual([]);
    send('Fresh question');
    expect(last().messages).toHaveLength(4);
  });

  describe('which model wrote each answer (PR 12.4, review on #89)', () => {
    const labels = () =>
      [...root().querySelectorAll<HTMLElement>('.answered-by')].map((el) => el.textContent);
    const sentLine = () => root().querySelector<HTMLElement>('.sent-to')!;
    const CLAUDE = { model: 'sonnet', sentTo: 'anthropic' as const };
    const CLAUDE_SEED: ChatSeed = {
      ...SEED,
      answeredBy: { model: 'claude-haiku-5-5', sentTo: 'anthropic' },
    };

    it("names the explanation's model, with sent to Anthropic for Claude", () => {
      setup(new ChatSession(CLAUDE_SEED));
      expect(labels()).toEqual(['Claude Haiku · sent to Anthropic']);
      expect(sentLine().hidden).toBe(false);
    });

    it('keeps each answer its own model when the server changes mid-chat', async () => {
      const { session, last } = setup(new ChatSession({ ...SEED, answeredBy: { model: MODEL } }));
      send('What does this do?');
      last().chunk('It lists', CLAUDE);
      // Named with the first text, before the answer is done.
      expect(labels()).toEqual([MODEL, 'Claude Sonnet · sent to Anthropic']);
      last().resolve({
        status: 'done',
        answer: 'It lists local hosts.',
        model: 'claude-sonnet-5-6',
        sentTo: 'anthropic',
      });
      await flush();
      send('And then?');
      last().chunk('Then', { model: MODEL });
      last().resolve({ status: 'done', answer: 'Then it returns.', model: MODEL });
      await flush();
      expect(labels()).toEqual([MODEL, 'Claude Sonnet · sent to Anthropic', MODEL]);
      expect(sentLine().hidden).toBe(false);
      expect(session.turns.map((turn) => turn.answeredBy)).toEqual([
        { model: 'claude-sonnet-5-6', sentTo: 'anthropic' },
        { model: MODEL },
      ]);
    });

    it('keeps a stopped Claude reply labelled after an Ollama answer, and on reopening', async () => {
      const { panel, session, last } = setup();
      send('First?');
      last().chunk('One', { model: MODEL });
      last().resolve({ status: 'done', answer: 'One.', model: MODEL });
      await flush();
      send('Second?');
      last().chunk('Half', CLAUDE);
      stopButton().click();
      expect(labels()).toEqual([MODEL, 'Claude Sonnet · sent to Anthropic']);
      expect(session.turns.at(-1)).toEqual({
        question: 'Second?',
        answer: 'Half',
        answeredBy: CLAUDE,
      });

      panel.close();
      setup(session);
      expect(labels()).toEqual([MODEL, 'Claude Sonnet · sent to Anthropic']);
      // New chat goes back to the explanation, which named no model here.
      root().querySelector<HTMLButtonElement>('.new-chat')!.click();
      expect(labels()).toEqual([]);
      expect(sentLine().hidden).toBe(true);
    });

    it('does not name a model for a reply stopped before any text', () => {
      const { session, last } = setup();
      send('Anything?');
      expect(last()).toBeDefined();
      stopButton().click();
      expect(labels()).toEqual([]);
      expect(session.turns).toEqual([]);
    });
  });

  it('reopening the chat names the code it moved on to in the header', () => {
    const { panel, session } = setup();
    panel.addCode(OTHER, OTHER_SUBJECT);
    panel.close();
    // Reopened from the first line's Ask a question: same session.
    setup(session);
    expect(header()).toBe('src/settings.tsline 42');
    expect(notes()).toEqual(['Now looking at src/settings.ts line 42']);
    // New chat still goes back to where the chat started.
    root().querySelector<HTMLButtonElement>('.new-chat')!.click();
    expect(header()).toBe('src/settings.tsline 14');
  });

  it('reopening the chat shows the notes for code moved on to', () => {
    const session = new ChatSession(SEED);
    session.addTurn('Q', 'A');
    session.addCode({ context: OTHER, about: '`src/settings.ts` line 42' });
    expect(panelMessages(session).map((m) => m.role)).toEqual([
      'assistant',
      'user',
      'assistant',
      'note',
    ]);
    setup(session);
    expect(notes()).toEqual(['Now looking at src/settings.ts line 42']);
  });
});

describe('CurrentChat (moving between PRs without a reload)', () => {
  const OTHER = 'File: b.ts\n  3 + b';
  const B_SUBJECT = { filePath: 'b.ts', startLine: 3 };

  it('adds clicked code only while the page is on the chat PR', () => {
    const { panel, session } = setup();
    const current = new CurrentChat();
    current.set(panel, 'o/r#1');
    expect(current.addCode('o/r#1', OTHER, B_SUBJECT)).toBe(true);
    expect(session.entries).toHaveLength(1);
  });

  it('closes a chat left open from another PR instead of adding its code', () => {
    const { panel, session, ask } = setup();
    const current = new CurrentChat();
    current.set(panel, 'o/r#1');
    // GitHub navigated to PR 2 (Turbo) and a line there was clicked.
    expect(current.addCode('o/r#2', OTHER, B_SUBJECT)).toBe(false);
    expect(panel.isOpen).toBe(false);
    expect(session.entries).toEqual([]);
    expect(ask).not.toHaveBeenCalled();
    // Nothing is held any more, so later clicks explain in the popup.
    expect(current.addCode('o/r#1', OTHER, B_SUBJECT)).toBe(false);
  });

  it('leave closes the chat on navigation away from its PR, and keeps it otherwise', () => {
    const { panel } = setup();
    const current = new CurrentChat();
    current.leave('o/r#1');
    current.set(panel, 'o/r#1');
    current.leave('o/r#1');
    expect(panel.isOpen).toBe(true);
    current.leave(undefined);
    expect(panel.isOpen).toBe(false);
  });

  it('refuses code once the chat panel was closed', () => {
    const { panel } = setup();
    const current = new CurrentChat();
    current.set(panel, 'o/r#1');
    panel.close();
    expect(current.addCode('o/r#1', OTHER, B_SUBJECT)).toBe(false);
  });
});

describe('chatSessionFor', () => {
  it('reuses the PR session for the same code and explanation', () => {
    const sessions = new ChatSessions();
    const one = chatSessionFor(sessions, 'o/r#1', SEED);
    expect(
      chatSessionFor(sessions, 'o/r#1', { ...SEED, explanation: { ...SEED.explanation } }),
    ).toBe(one);
  });

  it('starts a new session for other code or a regenerated explanation', () => {
    const sessions = new ChatSessions();
    const one = chatSessionFor(sessions, 'o/r#1', SEED);
    const other = chatSessionFor(sessions, 'o/r#1', { ...SEED, context: 'File: b.ts\n+x' });
    expect(other).not.toBe(one);
    expect(sessions.get('o/r#1')).toBe(other);
    const regenerated = { ...SEED, explanation: { ...SEED.explanation, what: 'New.' } };
    expect(chatSessionFor(sessions, 'o/r#1', regenerated)).not.toBe(other);
  });

  it('starts over after Regenerate even when the text is the same, and keeps turns otherwise', () => {
    const sessions = new ChatSessions();
    const first = chatSessionFor(sessions, 'o/r#1', SEED);
    first.addTurn('How would I unit test this?', 'Use fake timers.');
    // Closed and reopened without regenerating: the turns are still there.
    expect(chatSessionFor(sessions, 'o/r#1', SEED).turns).toHaveLength(1);

    const regenerated = chatSessionFor(sessions, 'o/r#1', SEED, { regenerated: true });
    expect(regenerated).not.toBe(first);
    expect(regenerated.turns).toEqual([]);
    // Asking again later (not regenerated) carries on the new conversation.
    expect(chatSessionFor(sessions, 'o/r#1', SEED)).toBe(regenerated);
  });

  it('starts a new session when the same text came from another model or server (review on #89)', () => {
    const sessions = new ChatSessions();
    const local = chatSessionFor(sessions, 'o/r#1', { ...SEED, answeredBy: { model: 'qwen' } });
    local.addTurn('Why?', 'Because.');
    const claude = chatSessionFor(sessions, 'o/r#1', {
      ...SEED,
      answeredBy: { model: 'haiku', sentTo: 'anthropic' },
    });
    expect(claude).not.toBe(local);
    expect(claude.turns).toEqual([]);
    expect(claude.answeredBy).toEqual({ model: 'haiku', sentTo: 'anthropic' });
    // The same Claude answer again carries on that chat.
    expect(
      chatSessionFor(sessions, 'o/r#1', {
        ...SEED,
        answeredBy: { model: 'haiku', sentTo: 'anthropic' },
      }),
    ).toBe(claude);
    // Another Ollama model starts over too.
    const other = chatSessionFor(sessions, 'o/r#1', { ...SEED, answeredBy: { model: 'llama' } });
    expect(other).not.toBe(claude);
  });

  it('does not keep a session without a PR', () => {
    const sessions = new ChatSessions();
    expect(chatSessionFor(sessions, undefined, SEED)).not.toBe(
      chatSessionFor(sessions, undefined, SEED),
    );
  });
});
