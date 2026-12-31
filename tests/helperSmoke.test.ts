// @vitest-environment node
// PR 12.1 (review on #86): the smoke test passes only when the helper gives
// a final reply and exits cleanly. Each fake helper here is a short Node
// program.
import { spawn } from 'node:child_process';
import { runSmoke, type SmokeOutput } from '../scripts/helperSmoke.ts';

// Sends these replies, framed as the helper does, then exits with `code`.
function fakeHelper(replies: object[], code: number, crash = false) {
  const program = `
    process.stdin.once('data', () => {
      for (const r of ${JSON.stringify(replies)}) {
        const body = Buffer.from(JSON.stringify(r));
        const head = Buffer.alloc(4); head.writeUInt32LE(body.length);
        process.stdout.write(Buffer.concat([head, body]));
      }
      ${crash ? "throw new Error('parser crashed');" : `setTimeout(() => process.exit(${code}), 20);`}
    });`;
  return spawn(process.execPath, ['-e', program]);
}

function output(): SmokeOutput & { all: string[] } {
  const all: string[] = [];
  return { all, text: (t) => all.push(t), log: (l) => all.push(l), error: (l) => all.push(l) };
}

const chat = { type: 'chat', model: 'haiku', system: 's', messages: [] };
const done = {
  type: 'done',
  model: 'claude-haiku-5-5',
  truncated: false,
  firstTextMs: 900,
  totalMs: 1200,
};

describe('helper smoke test', () => {
  it('passes after an answer and a clean exit', async () => {
    const out = output();
    const helper = fakeHelper([{ type: 'text', text: 'Hello' }, done], 0);
    expect(await runSmoke(helper, chat, out)).toBe(0);
    expect(out.all).toContain('Model: claude-haiku-5-5');
  });

  it('fails on an error reply', async () => {
    const helper = fakeHelper([{ type: 'error', kind: 'signed-out', message: 'Not logged in' }], 0);
    expect(await runSmoke(helper, chat, output())).toBe(1);
  });

  it('fails when the helper crashes before replying', async () => {
    const out = output();
    expect(await runSmoke(fakeHelper([], 0, true), chat, out)).toBe(1);
    expect(out.all.join('\n')).toMatch(/without a final reply/);
  });

  it('fails when the helper exits cleanly with no final reply', async () => {
    expect(await runSmoke(fakeHelper([{ type: 'text', text: 'Hal' }], 0), chat, output())).toBe(1);
  });

  it('fails when the helper exits non-zero after its answer', async () => {
    expect(await runSmoke(fakeHelper([done], 2), chat, output())).toBe(1);
  });

  it('fails when the helper cannot be started', async () => {
    const out = output();
    const missing = spawn('/no/such/pr-explainer-helper');
    expect(await runSmoke(missing, chat, out)).toBe(1);
    expect(out.all.join('\n')).toMatch(/Could not start the helper|without a final reply/);
  });

  it('passes a ready status and fails one with a problem', async () => {
    const ready = { type: 'status', installed: true, problem: null };
    expect(await runSmoke(fakeHelper([ready], 0), { type: 'status' }, output())).toBe(0);
    const signedOut = { ...ready, problem: 'signed-out' };
    expect(await runSmoke(fakeHelper([signedOut], 0), { type: 'status' }, output())).toBe(1);
  });
});
