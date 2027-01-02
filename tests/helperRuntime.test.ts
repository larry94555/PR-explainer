// PR 12.6: Chrome's native messaging for Node scripts, which `npm run bench
// -- --server claude` gives the extension's own Claude Code client.
import { spawn } from 'node:child_process';
import { ClaudeCodeClient } from '../src/llm/claudeCodeClient';
import { LlmError } from '../src/llm/types';
import { nativeRuntime } from '../scripts/helperRuntime.ts';

// A stand-in helper: reads one framed request and answers it the way
// helper/claudeHost.ts does, naming the request's model in its reply.
const FAKE_HELPER = `
let buf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  if (buf.length < 4) return;
  const size = buf.readUInt32LE(0);
  if (buf.length < 4 + size) return;
  const request = JSON.parse(buf.subarray(4, 4 + size).toString('utf8'));
  const send = (m) => {
    const body = Buffer.from(JSON.stringify(m));
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length, 0);
    process.stdout.write(Buffer.concat([head, body]));
  };
  if (request.type === 'status') {
    send({ type: 'status', installed: true, version: '2.1.358', signedIn: true, problem: null });
  } else {
    const model = 'claude-' + request.model + '-5-5';
    send({ type: 'model', model });
    send({ type: 'text', text: 'Hello ' });
    send({ type: 'text', text: 'from ' + request.messages[0].content });
    send({ type: 'done', model, truncated: false, firstTextMs: 5, totalMs: 9, durationMs: 8,
      apiDurationMs: 6, inputTokens: 12, outputTokens: 3 });
  }
  process.stdin.on('end', () => process.exit(0));
});
`;

const startFake = (args: string[]) => () => {
  const child = spawn(process.execPath, ['-e', FAKE_HELPER]);
  args.push('started');
  return child;
};

describe('nativeRuntime (PR 12.6)', () => {
  it("answers through the extension's client, one helper for each request", async () => {
    const started: string[] = [];
    const runtime = nativeRuntime({
      manifest: () => '/fake/manifest.json',
      start: startFake(started),
    });
    const client = new ClaudeCodeClient({ runtime: () => runtime });

    const reply = await client.chat([{ role: 'user', content: 'the bench' }], { model: 'haiku' });
    expect(reply).toMatchObject({
      content: 'Hello from the bench',
      model: 'claude-haiku-5-5',
      timings: { totalMs: 8, promptTokens: 12, answerTokens: 3 },
    });
    const status = await client.status();
    expect(status).toMatchObject({ version: '2.1.358', problem: null });
    expect(started).toEqual(['started', 'started']);
  });

  it('streams the pieces as they come', async () => {
    const runtime = nativeRuntime({ manifest: () => '/fake/manifest.json', start: startFake([]) });
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    const pieces: string[] = [];
    const stream = client.chatStream([{ role: 'user', content: 'x' }], { model: 'opus' });
    let next = await stream.next();
    while (!next.done) {
      pieces.push(next.value);
      next = await stream.next();
    }
    expect(pieces).toEqual(['Hello ', 'from x']);
    expect(next.value.model).toBe('claude-opus-5-5');
  });

  it('says the helper is not installed when none is registered, as Chrome does', async () => {
    const start = vi.fn();
    const runtime = nativeRuntime({ manifest: () => null, start });
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    const failure = await client.status().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(LlmError);
    expect((failure as LlmError).kind).toBe('helper-missing');
    expect(start).not.toHaveBeenCalled();
    // lastError is only set while the listeners run.
    expect(runtime.lastError).toBeUndefined();
  });

  it('reports a helper that exits before it answers', async () => {
    const runtime = nativeRuntime({
      manifest: () => '/fake/manifest.json',
      start: () => spawn(process.execPath, ['-e', 'process.exit(3)']),
    });
    const client = new ClaudeCodeClient({ runtime: () => runtime });
    const failure = await client
      .chat([{ role: 'user', content: 'x' }], { model: 'haiku' })
      .catch((error: unknown) => error);
    expect((failure as LlmError).kind).toBe('claude-error');
    expect((failure as LlmError).message).toContain('stopped before it answered');
  });
});
