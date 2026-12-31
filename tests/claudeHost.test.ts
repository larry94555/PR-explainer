// @vitest-environment node
// PR 12.1: the native messaging helper that runs Claude Code. Claude Code is
// replaced by tests/fixtures/claude/fakeClaude.mjs, which prints saved
// stream-json output.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  ClaudeStream,
  MAX_REQUEST_BYTES,
  MessageReader,
  FrameTooLargeError,
  buildClaudeArgs,
  buildPrompt,
  classifyError,
  claudeEnv,
  cmdLine,
  encodeMessage,
  findClaude,
  parseRequest,
  readStatus,
  runChat,
  serve,
  type HostReply,
  type HostRequest,
} from '../helper/claudeHost.ts';

const fixtures = resolve(import.meta.dirname, 'fixtures', 'claude');
const fakeClaude = join(fixtures, 'fakeClaude.mjs');

let temp: string;
beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'claude-host-test-'));
});
afterEach(() => {
  rmSync(temp, { recursive: true, force: true });
});

function frame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

const chat = (over: Partial<Extract<HostRequest, { type: 'chat' }>> = {}) =>
  ({
    type: 'chat',
    model: 'haiku',
    system: 'You explain code.',
    messages: [{ role: 'user', content: 'Explain `x += 1`' }],
    ...over,
  }) as Extract<HostRequest, { type: 'chat' }>;

/** Runs one chat against the fake Claude Code and collects every reply. */
async function runFake(
  output: string,
  env: Record<string, string> = {},
  request = chat(),
): Promise<{ replies: HostReply[]; log: Record<string, unknown> }> {
  const logFile = join(temp, 'log.json');
  const replies: HostReply[] = [];
  const running = runChat(request, (r) => replies.push(r), {
    env: {
      PATH: process.env.PATH,
      PR_EXPLAINER_CLAUDE: fakeClaude,
      FAKE_CLAUDE_OUTPUT: join(fixtures, output),
      FAKE_CLAUDE_LOG: logFile,
      ...env,
    },
    tempRoot: temp,
  });
  await running.finished;
  const log = existsSync(logFile) ? JSON.parse(readFileSync(logFile, 'utf8')) : {};
  return { replies, log };
}

describe('message framing', () => {
  it('writes a 4-byte little-endian length before the JSON', () => {
    const bytes = encodeMessage({ type: 'text', text: 'hé' });
    const body = JSON.stringify({ type: 'text', text: 'hé' });
    expect(bytes.readUInt32LE(0)).toBe(Buffer.byteLength(body));
    expect(bytes.subarray(4).toString('utf8')).toBe(body);
  });

  it('refuses to write a reply over Chrome’s 1 MB limit', () => {
    expect(() => encodeMessage({ text: 'x'.repeat(1024 * 1024) })).toThrow(/1 MB/);
  });

  it('reads a message split across reads', () => {
    const reader = new MessageReader();
    const bytes = frame({ type: 'status' });
    expect(reader.push(bytes.subarray(0, 2))).toEqual([]);
    expect(reader.push(bytes.subarray(2, 9))).toEqual([]);
    expect(reader.push(bytes.subarray(9))).toEqual([{ type: 'status' }]);
  });

  it('reads two messages in one read', () => {
    const reader = new MessageReader();
    const both = Buffer.concat([frame({ a: 1 }), frame({ b: 2 })]);
    expect(reader.push(both)).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('refuses a message over 1 MB from its length alone', () => {
    const header = Buffer.alloc(4);
    header.writeUInt32LE(MAX_REQUEST_BYTES + 1);
    expect(() => new MessageReader().push(header)).toThrow(FrameTooLargeError);
  });

  it('round-trips what it writes', () => {
    const reply = { type: 'done', model: 'claude-haiku-5-5' };
    expect(new MessageReader().push(encodeMessage(reply))).toEqual([reply]);
  });
});

describe('requests', () => {
  it('accepts a chat for each model and a status', () => {
    for (const model of ['opus', 'sonnet', 'haiku'] as const) {
      expect(parseRequest(chat({ model }))).toEqual(chat({ model }));
    }
    expect(parseRequest({ type: 'status' })).toEqual({ type: 'status' });
  });

  it.each([
    [null, /not an object/],
    [{ type: 'run', command: 'rm -rf /' }, /Unknown request type/],
    [{ ...chat(), model: 'claude-opus-4' }, /Unknown model/],
    [{ ...chat(), model: '--dangerously-skip-permissions' }, /Unknown model/],
    [{ ...chat(), system: 3 }, /system/],
    [{ ...chat(), messages: [] }, /messages/],
    [{ ...chat(), messages: [{ role: 'system', content: 'x' }] }, /messages/],
    [{ ...chat(), messages: [{ role: 'assistant', content: 'x' }] }, /last message/],
  ])('refuses %j', (request, error) => {
    expect(parseRequest(request)).toMatch(error);
  });

  it('sends one question as it is, and a chat with its earlier turns', () => {
    expect(buildPrompt([{ role: 'user', content: 'Why?' }])).toBe('Why?');
    const prompt = buildPrompt([
      { role: 'user', content: 'What does it do?' },
      { role: 'assistant', content: 'It adds one.' },
      { role: 'user', content: 'Why?' },
    ]);
    expect(prompt).toContain('<user>\nWhat does it do?\n</user>');
    expect(prompt).toContain('<assistant>\nIt adds one.\n</assistant>');
    expect(prompt.trimEnd().endsWith('<user>\nWhy?\n</user>')).toBe(true);
  });
});

describe('Claude Code arguments', () => {
  it.each(['opus', 'sonnet', 'haiku'] as const)('are exact for %s', (model) => {
    expect(buildClaudeArgs(model, '/tmp/f/system-prompt.txt')).toEqual([
      '-p',
      '--model',
      model,
      '--system-prompt-file',
      '/tmp/f/system-prompt.txt',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--tools',
      '',
      '--strict-mcp-config',
      '--permission-mode',
      'dontAsk',
      '--max-turns',
      '1',
      '--no-session-persistence',
    ]);
  });

  it('never use bare mode, which cannot use a subscription', () => {
    expect(buildClaudeArgs('haiku', 'f')).not.toContain('--bare');
  });

  it('take ANTHROPIC_API_KEY out of the environment and keep the rest', () => {
    const env = claudeEnv({ ANTHROPIC_API_KEY: 'sk', ANTHROPIC_AUTH_TOKEN: 't', PATH: '/bin' });
    expect(env).toEqual({ PATH: '/bin' });
  });

  it('quote for cmd.exe, keeping an empty argument', () => {
    expect(cmdLine('C:\\npm\\claude.cmd', ['--tools', '', 'a b'])).toBe(
      '""C:\\npm\\claude.cmd" "--tools" "" "a b""',
    );
  });
});

describe('finding Claude Code', () => {
  it('looks in PATH, then the usual install folders', () => {
    const found = findClaude({ PATH: '/usr/bin:/opt/x', HOME: '/home/l' }, 'linux', (p) =>
      ['/home/l/.local/bin/claude'].includes(p),
    );
    expect(found).toEqual({ command: '/home/l/.local/bin/claude', prefixArgs: [], viaCmd: false });
  });

  it('prefers claude.exe on Windows, and runs claude.cmd through cmd.exe', () => {
    const env = { PATH: 'C:\\bin;C:\\npm', USERPROFILE: 'C:\\Users\\l' };
    expect(findClaude(env, 'win32', (p) => p === 'C:\\npm\\claude.cmd')).toMatchObject({
      command: 'C:\\npm\\claude.cmd',
      viaCmd: true,
    });
    expect(
      findClaude(env, 'win32', (p) =>
        ['C:\\npm\\claude.cmd', 'C:\\Users\\l\\.local\\bin\\claude.exe'].includes(p),
      ),
    ).toMatchObject({ command: 'C:\\Users\\l\\.local\\bin\\claude.exe', viaCmd: false });
  });

  it('returns null when it is not installed', () => {
    expect(findClaude({ PATH: '/nowhere', HOME: '/h' }, 'darwin', () => false)).toBeNull();
  });
});

describe('reading stream-json', () => {
  const lines = (file: string) => readFileSync(join(fixtures, file), 'utf8').trim().split('\n');

  it('takes text from stream_event deltas and the end from the result line', () => {
    const stream = new ClaudeStream();
    const outcomes = lines('success.jsonl').flatMap((l) => stream.line(l));
    expect(outcomes).toEqual([
      { type: 'text', text: 'Hello' },
      { type: 'text', text: ', Larry!' },
      {
        type: 'end',
        reply: {
          type: 'done',
          model: 'claude-haiku-5-5',
          truncated: false,
          durationMs: 1210,
          apiDurationMs: 980,
          inputTokens: 3012,
          outputTokens: 5,
        },
      },
    ]);
  });

  it('ignores lines that are not JSON', () => {
    expect(new ClaudeStream().line('warning: something')).toEqual([]);
  });

  it.each([
    ['signed-out.jsonl', { kind: 'signed-out', message: 'Not logged in · Please run /login' }],
    [
      'usage-limit.jsonl',
      { kind: 'usage-limit', resetsAt: new Date(1767272400 * 1000).toISOString() },
    ],
    [
      'usage-limit-old.jsonl',
      { kind: 'usage-limit', resetsAt: new Date(1767272400 * 1000).toISOString() },
    ],
    ['model-not-found.jsonl', { kind: 'model-not-found' }],
    ['other-error.jsonl', { kind: 'other', message: 'API Error: 500 Internal server error' }],
  ])('maps an is_error result in %s to its kind', (file, expected) => {
    const stream = new ClaudeStream();
    const end = lines(file)
      .flatMap((l) => stream.line(l))
      .find((o) => o.type === 'end');
    expect(end).toMatchObject({ type: 'end', reply: { type: 'error', ...expected } });
  });

  it('classifies by the words when there is no error code', () => {
    expect(classifyError(null, 'Invalid API key · Please run /login').kind).toBe('signed-out');
    expect(classifyError(null, 'Claude usage limit reached').kind).toBe('usage-limit');
    expect(classifyError(null, '').message).toMatch(/stopped without an answer/);
  });

  it('says when the answer was cut off', () => {
    const stream = new ClaudeStream();
    const end = lines('max-tokens.jsonl')
      .flatMap((l) => stream.line(l))
      .find((o) => o.type === 'end');
    expect(end).toMatchObject({ reply: { type: 'done', truncated: true } });
  });

  it('spots a Console account before any text', () => {
    const stream = new ClaudeStream();
    expect(stream.line(lines('console-account.jsonl')[0]!)).toEqual([{ type: 'console-account' }]);
  });
});

describe('running Claude Code', () => {
  it('streams the answer, then the model, time and tokens', async () => {
    const { replies } = await runFake('success.jsonl');
    expect(replies.slice(0, 2)).toEqual([
      { type: 'text', text: 'Hello' },
      { type: 'text', text: ', Larry!' },
    ]);
    expect(replies[2]).toMatchObject({
      type: 'done',
      model: 'claude-haiku-5-5',
      truncated: false,
      inputTokens: 3012,
      outputTokens: 5,
    });
    const done = replies[2] as Extract<HostReply, { type: 'done' }>;
    expect(done.firstTextMs).toBeGreaterThanOrEqual(0);
    expect(done.totalMs).toBeGreaterThanOrEqual(done.firstTextMs!);
    expect(replies).toHaveLength(3);
  });

  it('passes the prompt on stdin and the system prompt in a file, never as arguments', async () => {
    const question = 'Explain `secret_token = load()`';
    const { log } = await runFake(
      'success.jsonl',
      {},
      chat({
        messages: [{ role: 'user', content: question }],
      }),
    );
    expect(log.stdin).toBe(question);
    expect(log.systemPrompt).toBe('You explain code.');
    const args = log.args as string[];
    expect(args.join(' ')).not.toContain('secret_token');
    expect(args.join(' ')).not.toContain('You explain code');
    expect(args).toEqual(buildClaudeArgs('haiku', args[4]!));
  });

  it('runs in an empty folder of its own, removed afterwards', async () => {
    const { log } = await runFake('success.jsonl');
    expect(log.cwdFiles).toEqual([]);
    expect(String(log.cwd).startsWith(temp)).toBe(true);
    expect(existsSync(String(log.cwd))).toBe(false);
  });

  it('runs Claude Code without ANTHROPIC_API_KEY', async () => {
    const { log } = await runFake('success.jsonl', { ANTHROPIC_API_KEY: 'sk-ant-test' });
    expect(log.apiKey).toBeNull();
  });

  it('passes on an error as one reply', async () => {
    const { replies } = await runFake('signed-out.jsonl');
    expect(replies).toEqual([
      { type: 'error', kind: 'signed-out', message: 'Not logged in · Please run /login' },
    ]);
  });

  it('stops a Console account before it writes anything', async () => {
    const { replies } = await runFake('console-account.jsonl');
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ type: 'error', kind: 'console-account' });
  });

  it('says Claude Code is not installed when it cannot be started', async () => {
    const replies: HostReply[] = [];
    await runChat(chat(), (r) => replies.push(r), { claude: null }).finished;
    expect(replies).toEqual([expect.objectContaining({ type: 'error', kind: 'not-installed' })]);
    const missing: HostReply[] = [];
    await runChat(chat(), (r) => missing.push(r), {
      claude: { command: join(temp, 'no-such-claude'), prefixArgs: [], viaCmd: false },
      tempRoot: temp,
    }).finished;
    expect(missing).toEqual([expect.objectContaining({ type: 'error', kind: 'not-installed' })]);
  });
});

describe('the program Chrome starts', () => {
  function host(env: Record<string, string>) {
    const input = new PassThrough();
    const replies: HostReply[] = [];
    const reader = new MessageReader(Infinity);
    let exited: (code: number) => void;
    const exit = new Promise<number>((r) => (exited = r));
    serve({
      input,
      write: (bytes) => replies.push(...(reader.push(bytes) as HostReply[])),
      exit: (code) => exited(code),
      options: {
        env: { PATH: process.env.PATH, PR_EXPLAINER_CLAUDE: fakeClaude, ...env },
        tempRoot: temp,
      },
    });
    return { input, replies, exit };
  }

  it('ends Claude Code when the extension closes the connection (Stop)', async () => {
    const logFile = join(temp, 'log.json');
    const { input, replies, exit } = host({
      FAKE_CLAUDE_OUTPUT: join(fixtures, 'partial.jsonl'),
      FAKE_CLAUDE_HANG: '1',
      FAKE_CLAUDE_LOG: logFile,
    });
    input.write(frame(chat()));
    await vi.waitFor(() => expect(replies).toEqual([{ type: 'text', text: 'Still writing' }]));
    const { pid } = JSON.parse(readFileSync(logFile, 'utf8')) as { pid: number };
    input.end();
    expect(await exit).toBe(0);
    expect(() => process.kill(pid, 0)).toThrow(); // Gone.
    expect(replies).toHaveLength(1); // Nothing sent after Stop.
  });

  it('answers a bad request and keeps serving', async () => {
    const { input, replies } = host({
      FAKE_CLAUDE_AUTH: '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}',
      FAKE_CLAUDE_AUTH_EXIT: '0',
    });
    input.write(Buffer.concat([frame({ type: 'nope' }), frame({ type: 'status' })]));
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(replies[0]).toMatchObject({ type: 'error', kind: 'bad-request' });
    expect(replies[1]).toMatchObject({ type: 'status', signedIn: true });
    input.end();
  });

  it('refuses an oversized message and exits', async () => {
    const { input, replies, exit } = host({});
    const header = Buffer.alloc(4);
    header.writeUInt32LE(MAX_REQUEST_BYTES + 1);
    input.write(header);
    expect(await exit).toBe(1);
    expect(replies).toEqual([expect.objectContaining({ type: 'error', kind: 'bad-request' })]);
  });
});

describe('status', () => {
  const status = (env: Record<string, string>) =>
    readStatus({ env: { PATH: process.env.PATH, PR_EXPLAINER_CLAUDE: fakeClaude, ...env } });

  it('says installed and signed in with a subscription', () => {
    expect(
      status({
        FAKE_CLAUDE_AUTH: '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}',
        FAKE_CLAUDE_AUTH_EXIT: '0',
      }),
    ).toEqual({
      type: 'status',
      installed: true,
      version: '2.1.358',
      signedIn: true,
      authMethod: 'claude.ai',
      account: 'subscription',
      subscriptionType: 'pro',
    });
  });

  it('names a Console account', () => {
    expect(
      status({
        FAKE_CLAUDE_AUTH: '{"loggedIn":true,"authMethod":"api_key"}',
        FAKE_CLAUDE_AUTH_EXIT: '0',
      }),
    ).toMatchObject({ signedIn: true, account: 'console' });
  });

  it('says installed but not signed in', () => {
    expect(status({})).toMatchObject({ installed: true, signedIn: false, account: null });
  });

  it('says not installed', () => {
    expect(readStatus({ claude: null })).toMatchObject({ installed: false, signedIn: false });
    expect(
      readStatus({ claude: { command: join(temp, 'missing'), prefixArgs: [], viaCmd: false } }),
    ).toMatchObject({ installed: false });
  });
});
