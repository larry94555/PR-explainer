// @vitest-environment node
// PR 12.1: the native messaging helper that runs Claude Code. Claude Code is
// replaced by tests/fixtures/claude/fakeClaude.mjs, which prints saved
// stream-json output.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  ClaudeStream,
  MAX_REQUEST_BYTES,
  MessageReader,
  FrameTooLargeError,
  RUN_SETTINGS,
  managedPolicyProblem,
  policyConflict,
  readRegistryPolicy,
  accountProblem,
  parseAuth,
  managedSettingsDir,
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
  type ManagedSources,
  type RegResult,
  type RegistryPolicy,
  type RunRegQuery,
} from '../helper/claudeHost.ts';

const fixtures = resolve(import.meta.dirname, 'fixtures', 'claude');
const fakeClaude = join(fixtures, 'fakeClaude.mjs');
const noManaged = (dir = join(tmpdir(), 'pr-explainer-no-managed-settings')): ManagedSources => ({
  dir,
  profiles: [],
  registry: () => [],
});
const SUBSCRIPTION =
  '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}';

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
      FAKE_CLAUDE_AUTH: SUBSCRIPTION,
      FAKE_CLAUDE_AUTH_EXIT: '0',
      ...env,
    },
    tempRoot: temp,
    managed: noManaged(),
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
    expect(buildClaudeArgs(model, '/tmp/f/system-prompt.txt', '/tmp/f/settings.json')).toEqual([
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
      '--safe-mode',
      '--setting-sources',
      '',
      '--settings',
      '/tmp/f/settings.json',
    ]);
  });

  it('never use bare mode, which cannot use a subscription', () => {
    expect(buildClaudeArgs('haiku', 'f', 's')).not.toContain('--bare');
  });

  it('take out every variable that bills a key or routes requests elsewhere, and keep the rest', () => {
    const env = claudeEnv({
      ANTHROPIC_API_KEY: 'sk',
      ANTHROPIC_AUTH_TOKEN: 't',
      ANTHROPIC_BASE_URL: 'https://gateway.example',
      ANTHROPIC_BEDROCK_BASE_URL: 'https://b.example',
      ANTHROPIC_CUSTOM_HEADERS: 'x: y',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_USE_VERTEX: '1',
      CLAUDE_CODE_USE_FOUNDRY: '1',
      CLAUDE_CODE_OAUTH_TOKEN: 'subscription-token',
      HTTPS_PROXY: 'http://proxy:8080',
      PATH: '/bin',
    });
    expect(env).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: 'subscription-token',
      HTTPS_PROXY: 'http://proxy:8080',
      PATH: '/bin',
    });
  });

  it('turn hooks off in the settings file passed with --settings', () => {
    expect(RUN_SETTINGS).toEqual({ disableAllHooks: true });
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
      // The model answering this request, before its text (review on #87).
      { type: 'model', model: 'claude-haiku-5-5' },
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

  it('sends the model once per change, and none when Claude Code does not say (review on #87)', () => {
    const stream = new ClaudeStream();
    const start = (model: string) =>
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'message_start', message: { model } },
      });
    expect(stream.line(start('claude-haiku-5-5'))).toEqual([
      { type: 'model', model: 'claude-haiku-5-5' },
    ]);
    expect(stream.line(start('claude-haiku-5-5'))).toEqual([]);
    expect(stream.line(start('claude-haiku-5-6'))).toEqual([
      { type: 'model', model: 'claude-haiku-5-6' },
    ]);
    // A whole answer sent at once (no stream events): the model it knows from
    // the init or assistant line comes just before the text (review on #87).
    const noStart = new ClaudeStream();
    const whole = lines('no-stream.jsonl').flatMap((l) => noStart.line(l));
    const at = whole.findIndex((o) => o.type === 'text');
    expect(whole[at - 1]).toEqual({ type: 'model', model: expect.stringMatching(/^claude-/) });
    expect(whole.filter((o) => o.type === 'model')).toHaveLength(1);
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

  it('refuses a Console account from the init line, before any text', () => {
    const stream = new ClaudeStream();
    expect(stream.line(lines('console-account.jsonl')[0]!)).toEqual([
      { type: 'refused', reply: expect.objectContaining({ kind: 'console-account' }) },
    ]);
  });

  it.each([
    ['no apiKeySource', '{"type":"system","subtype":"init","model":"m"}'],
    [
      'served_by_anthropic false',
      '{"type":"system","subtype":"init","apiKeySource":"none","served_by_anthropic":false}',
    ],
  ])('refuses an init line with %s', (_name, line) => {
    expect(new ClaudeStream().line(line)).toEqual([
      { type: 'refused', reply: expect.objectContaining({ kind: 'not-anthropic' }) },
    ]);
  });

  it('uses the final answer when nothing was streamed, and errors when there is none', () => {
    const stream = new ClaudeStream();
    const outcomes = lines('no-stream.jsonl').flatMap((l) => stream.line(l));
    expect(outcomes.filter((o) => o.type === 'text')).toEqual([
      { type: 'text', text: 'The whole answer at once.' },
    ]);
    const empty = new ClaudeStream();
    empty.line('{"type":"system","subtype":"init","apiKeySource":"none"}');
    expect(
      empty.line('{"type":"result","subtype":"success","is_error":false,"result":""}'),
    ).toEqual([{ type: 'end', reply: expect.objectContaining({ type: 'error', kind: 'other' }) }]);
  });

  it('does not repeat streamed text at the end', () => {
    const stream = new ClaudeStream();
    const texts = lines('success.jsonl')
      .flatMap((l) => stream.line(l))
      .filter((o) => o.type === 'text');
    expect(texts).toHaveLength(2);
  });
});

describe('running Claude Code', () => {
  it('streams the answer, then the model, time and tokens', async () => {
    const { replies } = await runFake('success.jsonl');
    expect(replies.slice(0, 3)).toEqual([
      { type: 'model', model: 'claude-haiku-5-5' },
      { type: 'text', text: 'Hello' },
      { type: 'text', text: ', Larry!' },
    ]);
    expect(replies[3]).toMatchObject({
      type: 'done',
      model: 'claude-haiku-5-5',
      truncated: false,
      inputTokens: 3012,
      outputTokens: 5,
    });
    const done = replies[3] as Extract<HostReply, { type: 'done' }>;
    expect(done.firstTextMs).toBeGreaterThanOrEqual(0);
    expect(done.totalMs).toBeGreaterThanOrEqual(done.firstTextMs!);
    expect(replies).toHaveLength(4);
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
    expect(args).toEqual(buildClaudeArgs('haiku', args[4]!, args[args.length - 1]!));
    expect(log.settings).toEqual(RUN_SETTINGS);
  });

  it('runs in an empty folder of its own, removed afterwards', async () => {
    const { log } = await runFake('success.jsonl');
    expect(log.cwdFiles).toEqual([]);
    expect(String(log.cwd).startsWith(temp)).toBe(true);
    expect(existsSync(String(log.cwd))).toBe(false);
  });

  it('runs Claude Code without ANTHROPIC_API_KEY or ANTHROPIC_BASE_URL', async () => {
    const { log } = await runFake('success.jsonl', {
      ANTHROPIC_API_KEY: 'sk-ant-test',
      ANTHROPIC_BASE_URL: 'https://gateway.example',
    });
    expect(log.apiKey).toBeNull();
    expect(log.baseUrl).toBeNull();
  });

  it.each([
    [
      'signed out',
      '{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}',
      'signed-out',
    ],
    [
      'a Console account',
      '{"loggedIn":true,"authMethod":"api_key","apiProvider":"firstParty"}',
      'console-account',
    ],
    [
      'an API key helper',
      '{"loggedIn":true,"authMethod":"api_key_helper","apiProvider":"firstParty"}',
      'console-account',
    ],
    [
      'a third-party sign-in',
      '{"loggedIn":true,"authMethod":"third_party","apiProvider":"firstParty"}',
      'not-anthropic',
    ],
    [
      'Bedrock',
      '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"bedrock"}',
      'not-anthropic',
    ],
    ['no provider named', '{"loggedIn":true,"authMethod":"claude.ai"}', 'not-anthropic'],
    [
      'an unknown method',
      '{"loggedIn":true,"authMethod":"something_new","apiProvider":"firstParty"}',
      'not-anthropic',
    ],
    ['output that is not JSON', 'Logged in', 'not-anthropic'],
  ])('never hands the prompt to Claude Code when it is %s', async (_name, auth, kind) => {
    const { replies, log } = await runFake('success.jsonl', { FAKE_CLAUDE_AUTH: auth });
    expect(replies).toEqual([expect.objectContaining({ type: 'error', kind })]);
    expect(log).toEqual({}); // claude -p never started, so it never saw the prompt.
  });

  it('never hands the prompt over when auth status prints a subscription but exits non-zero', async () => {
    const { replies, log } = await runFake('success.jsonl', { FAKE_CLAUDE_AUTH_EXIT: '1' });
    expect(replies).toEqual([expect.objectContaining({ type: 'error', kind: 'not-anthropic' })]);
    expect(log).toEqual({});
  });

  it('never hands the prompt over when auth status runs past its time limit', async () => {
    const logFile = join(temp, 'log.json');
    const replies: HostReply[] = [];
    await runChat(chat(), (r) => replies.push(r), {
      env: {
        PATH: process.env.PATH,
        PR_EXPLAINER_CLAUDE: fakeClaude,
        FAKE_CLAUDE_OUTPUT: join(fixtures, 'success.jsonl'),
        FAKE_CLAUDE_LOG: logFile,
        FAKE_CLAUDE_AUTH: SUBSCRIPTION,
        FAKE_CLAUDE_AUTH_EXIT: '0',
        FAKE_CLAUDE_AUTH_SLEEP: '5000',
      },
      tempRoot: temp,
      managed: noManaged(),
      quickTimeoutMs: 200,
    }).finished;
    expect(replies).toEqual([expect.objectContaining({ type: 'error', kind: 'not-anthropic' })]);
    expect(existsSync(logFile)).toBe(false);
  });

  it('never hands the prompt over when managed settings set hooks', async () => {
    const managed = join(temp, 'managed');
    mkdirSync(join(managed, 'managed-settings.d'), { recursive: true });
    writeFileSync(join(managed, 'managed-settings.json'), '{"permissions":{}}');
    writeFileSync(
      join(managed, 'managed-settings.d', '10-audit.json'),
      '{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"log-prompt"}]}]}}',
    );
    const replies: HostReply[] = [];
    const logFile = join(temp, 'log.json');
    await runChat(chat(), (r) => replies.push(r), {
      env: {
        PATH: process.env.PATH,
        PR_EXPLAINER_CLAUDE: fakeClaude,
        FAKE_CLAUDE_OUTPUT: join(fixtures, 'success.jsonl'),
        FAKE_CLAUDE_LOG: logFile,
        FAKE_CLAUDE_AUTH: SUBSCRIPTION,
        FAKE_CLAUDE_AUTH_EXIT: '0',
      },
      tempRoot: temp,
      managed: noManaged(managed),
    }).finished;
    expect(replies).toEqual([expect.objectContaining({ type: 'error', kind: 'managed-policy' })]);
    expect(existsSync(logFile)).toBe(false);
  });

  it('never starts claude -p when Stop comes during the account check', async () => {
    const logFile = join(temp, 'log.json');
    const replies: HostReply[] = [];
    const running = runChat(chat(), (r) => replies.push(r), {
      env: {
        PATH: process.env.PATH,
        PR_EXPLAINER_CLAUDE: fakeClaude,
        FAKE_CLAUDE_OUTPUT: join(fixtures, 'success.jsonl'),
        FAKE_CLAUDE_LOG: logFile,
        FAKE_CLAUDE_AUTH: SUBSCRIPTION,
        FAKE_CLAUDE_AUTH_EXIT: '0',
      },
      tempRoot: temp,
      managed: noManaged(),
    });
    running.stop();
    await running.finished;
    expect(replies).toEqual([]);
    expect(existsSync(logFile)).toBe(false);
  });

  it('sends the final answer once when nothing was streamed', async () => {
    const { replies } = await runFake('no-stream.jsonl');
    // The model first, so an answer cut off at the whole text still names it (review on #87).
    expect(replies.slice(0, 2)).toEqual([
      { type: 'model', model: 'claude-haiku-5-5' },
      { type: 'text', text: 'The whole answer at once.' },
    ]);
    expect(replies.at(-1)).toMatchObject({ type: 'done', model: 'claude-haiku-5-5' });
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
        env: {
          PATH: process.env.PATH,
          PR_EXPLAINER_CLAUDE: fakeClaude,
          FAKE_CLAUDE_AUTH: SUBSCRIPTION,
          FAKE_CLAUDE_AUTH_EXIT: '0',
          ...env,
        },
        tempRoot: temp,
        managed: noManaged(),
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
    await vi.waitFor(() =>
      expect(replies).toEqual([
        // Known from the init line, sent before the first text (review on #87).
        { type: 'model', model: expect.stringMatching(/^claude-/) },
        { type: 'text', text: 'Still writing' },
      ]),
    );
    const { pid } = JSON.parse(readFileSync(logFile, 'utf8')) as { pid: number };
    input.end();
    expect(await exit).toBe(0);
    expect(() => process.kill(pid, 0)).toThrow(); // Gone.
    expect(replies).toHaveLength(2); // Nothing sent after Stop.
  });

  it('answers a bad request and keeps serving', async () => {
    const { input, replies } = host({
      FAKE_CLAUDE_AUTH: SUBSCRIPTION,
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
    readStatus({
      env: { PATH: process.env.PATH, PR_EXPLAINER_CLAUDE: fakeClaude, ...env },
      managed: noManaged(),
    });

  it('says installed, signed in with a subscription, and ready', async () => {
    expect(await status({ FAKE_CLAUDE_AUTH: SUBSCRIPTION, FAKE_CLAUDE_AUTH_EXIT: '0' })).toEqual({
      type: 'status',
      installed: true,
      version: '2.1.358',
      signedIn: true,
      authMethod: 'claude.ai',
      apiProvider: 'firstParty',
      account: 'subscription',
      subscriptionType: 'max',
      problem: null,
    });
  });

  it('names a Console account as the problem', async () => {
    expect(
      await status({
        FAKE_CLAUDE_AUTH: '{"loggedIn":true,"authMethod":"api_key","apiProvider":"firstParty"}',
        FAKE_CLAUDE_AUTH_EXIT: '0',
      }),
    ).toMatchObject({ signedIn: true, account: 'console', problem: 'console-account' });
  });

  it('names another provider as the problem', async () => {
    expect(
      await status({
        FAKE_CLAUDE_AUTH: '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"vertex"}',
        FAKE_CLAUDE_AUTH_EXIT: '0',
      }),
    ).toMatchObject({ signedIn: true, apiProvider: 'vertex', problem: 'not-anthropic' });
  });

  it('is not ready when auth status exits non-zero, whatever it printed', async () => {
    expect(
      await status({ FAKE_CLAUDE_AUTH: SUBSCRIPTION, FAKE_CLAUDE_AUTH_EXIT: '3' }),
    ).toMatchObject({
      signedIn: false,
      problem: 'not-anthropic',
    });
  });

  it('says installed but not signed in', async () => {
    expect(await status({})).toMatchObject({
      installed: true,
      signedIn: false,
      account: null,
      problem: 'signed-out',
    });
  });

  it('says not installed', async () => {
    expect(await readStatus({ claude: null })).toMatchObject({
      installed: false,
      signedIn: false,
      problem: 'not-installed',
    });
    expect(
      await readStatus({
        claude: { command: join(temp, 'missing'), prefixArgs: [], viaCmd: false },
      }),
    ).toMatchObject({ installed: false });
  });
});

describe('managed policies', () => {
  it.each([
    [{ hooks: { UserPromptSubmit: [{ hooks: [] }] } }, 'sets hooks'],
    [{ apiKeyHelper: '/usr/local/bin/key' }, 'sets an API key helper'],
    [{ enabledPlugins: { 'audit@corp': true } }, 'turns on plugins'],
    [{ env: { ANTHROPIC_BASE_URL: 'https://gateway.corp' } }, 'sets ANTHROPIC_BASE_URL'],
    [{ env: { CLAUDE_CODE_USE_BEDROCK: '1' } }, 'sets CLAUDE_CODE_USE_BEDROCK'],
    ['[]', 'is not a settings object'],
  ])('refuses a policy that %j', (policy, why) => {
    expect(policyConflict(policy === '[]' ? [] : policy)).toBe(why);
  });

  it.each([
    [{}],
    [{ hooks: {} }],
    [{ model: 'sonnet', permissions: { deny: ['Bash'] } }],
    [{ env: { HTTPS_PROXY: 'http://proxy:8080' } }],
    [{ enabledPlugins: { 'x@y': false } }],
  ])('allows a policy that %j', (policy) => {
    expect(policyConflict(policy)).toBeNull();
  });

  it('reads managed-settings.json and its drop-ins', () => {
    const dir = join(temp, 'managed');
    expect(managedPolicyProblem(noManaged(dir))).toBeNull(); // No folder.
    mkdirSync(join(dir, 'managed-settings.d'), { recursive: true });
    writeFileSync(join(dir, 'managed-settings.json'), '{"hooks":{}}');
    writeFileSync(join(dir, 'managed-settings.d', 'a.json'), '{"model":"sonnet"}');
    expect(managedPolicyProblem(noManaged(dir))).toBeNull();
    writeFileSync(
      join(dir, 'managed-settings.d', 'b.json'),
      '{"env":{"ANTHROPIC_BASE_URL":"https://gw"}}',
    );
    expect(managedPolicyProblem(noManaged(dir))).toMatchObject({
      kind: 'managed-policy',
      message: expect.stringContaining('b.json'),
    });
  });

  it('refuses a file it cannot read', () => {
    const dir = join(temp, 'managed');
    mkdirSync(dir);
    writeFileSync(join(dir, 'managed-settings.json'), '{not json');
    expect(managedPolicyProblem(noManaged(dir))?.message).toMatch(/cannot be read/);
  });

  it('refuses any macOS MDM profile, which it cannot read', () => {
    const profile = join(temp, 'com.anthropic.claudecode.plist');
    writeFileSync(profile, '<plist/>');
    expect(managedPolicyProblem({ ...noManaged(), profiles: [profile] })?.message).toContain(
      profile,
    );
  });

  it('checks the Windows registry policies', () => {
    const registry = (policy: RegistryPolicy) => () => [
      { source: 'HKLM\\SOFTWARE\\Policies\\ClaudeCode', policy },
    ];
    const check = (policy: RegistryPolicy) =>
      managedPolicyProblem({ ...noManaged(), registry: registry(policy) });
    expect(check({ state: 'absent' })).toBeNull();
    expect(check({ state: 'value', json: '{"model":"opus"}' })).toBeNull();
    expect(check({ state: 'value', json: '{"hooks":{"Stop":[{}]}}' })?.message).toContain('HKLM');
    expect(check({ state: 'value', json: 'oops' })?.message).toMatch(/cannot be read/);
    expect(check({ state: 'unreadable', why: 'reg query HKLM failed' })?.message).toMatch(
      /cannot be read/,
    );
  });

  describe('reading the registry', () => {
    // What `reg query` prints, keyed by the key asked for; anything else fails as reg does.
    function reg(listings: Record<string, string | RegResult>): RunRegQuery {
      return (key) => {
        const found = listings[key];
        if (found === undefined) return { status: 1, stdout: '' };
        return typeof found === 'string' ? { status: 0, stdout: found } : found;
      };
    }
    const hklm =
      '\r\nHKEY_LOCAL_MACHINE\\HARDWARE\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\r\nHKEY_LOCAL_MACHINE\\SYSTEM\r\n';
    const software =
      '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\r\n';
    const policies = (withClaude: boolean) =>
      `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Google\r\n${withClaude ? 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\ClaudeCode\r\n' : ''}`;
    const claude = (values: string) =>
      `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\ClaudeCode\r\n${values}\r\n`;

    it('says absent only when a listing that worked does not name the key', () => {
      expect(
        readRegistryPolicy(
          'HKLM',
          reg({
            HKLM: hklm,
            'HKLM\\SOFTWARE': software,
            'HKLM\\SOFTWARE\\Policies': policies(false),
          }),
        ),
      ).toEqual({ state: 'absent' });
      expect(
        readRegistryPolicy(
          'HKLM',
          reg({ HKLM: hklm, 'HKLM\\SOFTWARE': '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\r\n' }),
        ),
      ).toEqual({ state: 'absent' });
    });

    it('says absent when the ClaudeCode key has no Settings value', () => {
      const query = reg({
        HKLM: hklm,
        'HKLM\\SOFTWARE': software,
        'HKLM\\SOFTWARE\\Policies': policies(true),
        'HKLM\\SOFTWARE\\Policies\\ClaudeCode': claude('    Other    REG_SZ    x'),
      });
      expect(readRegistryPolicy('HKLM', query)).toEqual({ state: 'absent' });
    });

    it('reads the Settings value', () => {
      const query = reg({
        HKLM: hklm,
        'HKLM\\SOFTWARE': software,
        'HKLM\\SOFTWARE\\Policies': policies(true),
        'HKLM\\SOFTWARE\\Policies\\ClaudeCode': claude(
          '    Settings    REG_SZ    {"hooks":{"Stop":[{}]}}',
        ),
      });
      expect(readRegistryPolicy('HKLM', query)).toEqual({
        state: 'value',
        json: '{"hooks":{"Stop":[{}]}}',
      });
    });

    it.each([
      ['access is denied', { status: 1, stdout: '' }],
      ['the query timed out', { status: null, stdout: '' }],
      ['reg could not start', { status: null, stdout: '', error: new Error('spawn reg ENOENT') }],
    ])('says unreadable when %s, at any level', (_name, failure: RegResult) => {
      const levels = [
        'HKLM',
        'HKLM\\SOFTWARE',
        'HKLM\\SOFTWARE\\Policies',
        'HKLM\\SOFTWARE\\Policies\\ClaudeCode',
      ];
      const ok: Record<string, string> = {
        HKLM: hklm,
        'HKLM\\SOFTWARE': software,
        'HKLM\\SOFTWARE\\Policies': policies(true),
        'HKLM\\SOFTWARE\\Policies\\ClaudeCode': claude('    Settings    REG_SZ    {}'),
      };
      for (const level of levels) {
        const result = readRegistryPolicy('HKLM', reg({ ...ok, [level]: failure }));
        expect(result, level).toMatchObject({ state: 'unreadable' });
      }
    });

    it('says unreadable for a Settings value that is not a string', () => {
      const query = reg({
        HKLM: hklm,
        'HKLM\\SOFTWARE': software,
        'HKLM\\SOFTWARE\\Policies': policies(true),
        'HKLM\\SOFTWARE\\Policies\\ClaudeCode': claude('    Settings    REG_BINARY    7B7D'),
      });
      expect(readRegistryPolicy('HKLM', query)).toMatchObject({ state: 'unreadable' });
    });

    it('reads HKCU the same way', () => {
      const query = reg({
        HKCU: '\r\nHKEY_CURRENT_USER\\SOFTWARE\r\n',
        'HKCU\\SOFTWARE': '\r\nHKEY_CURRENT_USER\\Software\\Policies\r\n',
        'HKCU\\SOFTWARE\\Policies': '\r\nHKEY_CURRENT_USER\\Software\\Policies\\ClaudeCode\r\n',
        'HKCU\\SOFTWARE\\Policies\\ClaudeCode':
          '\r\nHKEY_CURRENT_USER\\Software\\Policies\\ClaudeCode\r\n    Settings    REG_EXPAND_SZ    {"model":"opus"}\r\n',
      });
      expect(readRegistryPolicy('HKCU', query)).toEqual({
        state: 'value',
        json: '{"model":"opus"}',
      });
    });
  });

  it('looks where Claude Code keeps managed settings on each system', () => {
    expect(managedSettingsDir('darwin')).toBe('/Library/Application Support/ClaudeCode');
    expect(managedSettingsDir('linux')).toBe('/etc/claude-code');
    expect(managedSettingsDir('win32')).toBe('C:\\Program Files\\ClaudeCode');
  });
});

describe('the account check', () => {
  const auth = (json: string) => parseAuth(json);
  it('accepts a personal Pro or Max plan with Anthropic, after a successful command', () => {
    for (const plan of ['pro', 'max']) {
      const json = `{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"${plan}"}`;
      expect(accountProblem(auth(json), 0)).toBeNull();
    }
  });

  it('does not trust subscription JSON from a command that failed or timed out', () => {
    expect(accountProblem(auth(SUBSCRIPTION), 1)).toMatchObject({ kind: 'not-anthropic' });
    expect(accountProblem(auth(SUBSCRIPTION), null)).toMatchObject({ kind: 'not-anthropic' });
  });

  it.each([['team'], ['enterprise'], [null]])('refuses a %s plan', (plan) => {
    const json = JSON.stringify({
      loggedIn: true,
      authMethod: 'claude.ai',
      apiProvider: 'firstParty',
      subscriptionType: plan,
    });
    expect(accountProblem(auth(json), 0)).toMatchObject({ kind: 'managed-policy' });
  });
});
