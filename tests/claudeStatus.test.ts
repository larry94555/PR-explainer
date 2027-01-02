import {
  CLAUDE_OK,
  CLAUDE_STATUS_KEY,
  claudeProblem,
  claudeStateOfCheck,
  claudeStateOfResult,
  createClaudeStatus,
  isClaudeResult,
  statusFor,
  toClaudeStatus,
  type ClaudeStatus,
} from '../src/llm/claudeStatus';
import { CLAUDE_STATUS_KEY as BANNER_KEY, toClaudeBannerStatus } from '../src/statusBanner';
import { LlmError } from '../src/llm/types';
import type { StatusReply } from '../src/llm/claudeCodeClient';

const READY: StatusReply = {
  type: 'status',
  installed: true,
  version: '2.1.358',
  signedIn: true,
  authMethod: 'claude.ai',
  apiProvider: 'firstParty',
  account: 'subscription',
  subscriptionType: 'max',
  problem: null,
};

const NOW = Date.parse('2027-01-02T10:00:00Z');
const RESETS = '2027-01-02T13:00:00Z';

function setup(options: { stored?: unknown; check?: () => Promise<StatusReply> } = {}) {
  const data: Record<string, unknown> = {};
  if (options.stored !== undefined) data[CLAUDE_STATUS_KEY] = options.stored;
  const storage = {
    get: vi.fn(async (keys: string[]) =>
      Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, data[k]])),
    ),
    set: vi.fn(async (items: Record<string, unknown>) => void Object.assign(data, items)),
  };
  let clock = NOW;
  const timers: { run: () => void; at: number }[] = [];
  const changes: ClaudeStatus[] = [];
  const check = vi.fn(options.check ?? (async () => READY));
  const status = createClaudeStatus({
    storage,
    check,
    now: () => clock,
    later: (run, ms) => {
      const timer = { run, at: clock + ms };
      timers.push(timer);
      return () => void timers.splice(timers.indexOf(timer), 1);
    },
    onChange: (next) => changes.push(next),
  });
  const advance = (ms: number) => {
    clock += ms;
    for (const timer of [...timers]) {
      if (timer.at <= clock) {
        timers.splice(timers.indexOf(timer), 1);
        timer.run();
      }
    }
  };
  return { status, data, storage, changes, check, advance, timers };
}

describe('the Claude status (PR 12.5)', () => {
  it('uses the same storage key as the banner', () => {
    expect(BANNER_KEY).toBe(CLAUDE_STATUS_KEY);
  });

  it('writes the banner for each problem, with the fix', () => {
    expect(claudeProblem('helper-missing')).toMatchObject({
      message: 'The Claude Code helper is not installed.',
      command: 'npm run helper:install',
    });
    expect(claudeProblem('claude-signed-out')).toMatchObject({
      message: 'Claude Code is not signed in.',
      command: 'claude auth login',
    });
    const limit = claudeProblem('usage-limit', RESETS, new Date(NOW));
    expect(limit).toMatchObject({ state: 'usage-limit', resetsAt: RESETS });
    expect(limit.state === 'usage-limit' && limit.fix).toMatch(/^It resets at /);
    const unknown = claudeProblem('usage-limit', undefined);
    expect(unknown).not.toHaveProperty('resetsAt');
    expect(unknown.state === 'usage-limit' && unknown.fix).toContain('did not say when it resets');
  });

  it('learns from results: the three problems, and fine from any answer not from the cache', () => {
    for (const kind of ['helper-missing', 'claude-signed-out', 'usage-limit'] as const) {
      expect(claudeStateOfResult({ status: 'failed', kind })).toBe(kind);
    }
    // Other failures are the popup's to explain.
    for (const kind of ['claude-error', 'claude-unavailable', 'aborted'] as const) {
      expect(claudeStateOfResult({ status: 'failed', kind })).toBeUndefined();
    }
    expect(claudeStateOfResult({ status: 'done' })).toBe('ok');
    expect(claudeStateOfResult({ status: 'done', cached: {} })).toBeUndefined();
    // A hunk counts only when the model answered it (review on #90).
    expect(claudeStateOfResult({ status: 'hunk', model: 'haiku' })).toBe('ok');
    expect(claudeStateOfResult({ status: 'hunk' })).toBeUndefined();
  });

  it('keeps a problem when a hunk too big to send comes back with its lines missing (review on #90)', async () => {
    const { status } = setup();
    await status.ready;
    status.report({ status: 'failed', kind: 'usage-limit', resetsAt: RESETS });
    // As the hunk handler returns it: every line missing, no model, not sent.
    status.report({ status: 'hunk' });
    expect(status.current().state).toBe('usage-limit');
    // A hunk Claude answered does clear it.
    status.report({ status: 'hunk', model: 'haiku' });
    expect(status.current().state).toBe('ok');
  });

  it('keeps a problem for every tab and clears it once a request succeeds', async () => {
    const { status, data, changes } = setup();
    await status.ready;
    status.report({ status: 'failed', kind: 'helper-missing' });
    expect(status.current().state).toBe('helper-missing');
    expect(toClaudeStatus(data[CLAUDE_STATUS_KEY])?.state).toBe('helper-missing');
    // The same problem again changes nothing.
    status.report({ status: 'failed', kind: 'helper-missing' });
    expect(changes).toHaveLength(1);
    // A cached answer says nothing.
    status.report({ status: 'done', cached: {} });
    expect(status.current().state).toBe('helper-missing');
    status.report({ status: 'done' });
    expect(status.current()).toEqual(CLAUDE_OK);
    expect(data[CLAUDE_STATUS_KEY]).toEqual(CLAUDE_OK);
    expect(changes.map((c) => c.state)).toEqual(['helper-missing', 'ok']);
  });

  it('goes by itself when the usage limit resets', async () => {
    const { status, advance } = setup();
    await status.ready;
    status.report({ status: 'failed', kind: 'usage-limit', resetsAt: RESETS });
    expect(status.current()).toMatchObject({ state: 'usage-limit', resetsAt: RESETS });
    advance(2 * 3600_000);
    expect(status.current().state).toBe('usage-limit');
    advance(3600_000);
    expect(status.current()).toEqual(CLAUDE_OK);
  });

  it('Try again asks the helper, which clears a missing helper or a sign-in once fixed', async () => {
    let reply: StatusReply | Error = new LlmError('helper-missing', 'not installed');
    const { status, check } = setup({
      check: async () => {
        if (reply instanceof Error) throw reply;
        return reply;
      },
    });
    await status.ready;
    status.report({ status: 'failed', kind: 'helper-missing' });
    expect((await status.check()).state).toBe('helper-missing');
    reply = { ...READY, signedIn: false, problem: 'signed-out' };
    expect((await status.check()).state).toBe('claude-signed-out');
    reply = READY;
    expect(await status.check()).toEqual(CLAUDE_OK);
    // Nothing to check while fine.
    await status.check();
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('keeps a usage limit with a reset time through Try again, which the helper cannot see', async () => {
    const { status } = setup();
    await status.ready;
    status.report({ status: 'failed', kind: 'usage-limit', resetsAt: RESETS });
    expect((await status.check()).state).toBe('usage-limit');
    // Without a reset time, Try again lets the next request say.
    status.report({ status: 'failed', kind: 'usage-limit' });
    expect(await status.check()).toEqual(CLAUDE_OK);
  });

  it('reads back what was stored, dropping a limit that has reset', async () => {
    const kept = setup({ stored: claudeProblem('claude-signed-out') });
    await kept.status.ready;
    expect(kept.status.current().state).toBe('claude-signed-out');
    const old = setup({ stored: claudeProblem('usage-limit', '2027-01-02T09:00:00Z') });
    await old.status.ready;
    expect(old.status.current()).toEqual(CLAUDE_OK);
    expect(old.data[CLAUDE_STATUS_KEY]).toEqual(CLAUDE_OK);
  });

  it('tells Claude results from Ollama ones, so a slow answer from before a switch speaks for neither (review on #90)', () => {
    expect(isClaudeResult({ status: 'done', sentTo: 'anthropic' })).toBe(true);
    expect(isClaudeResult({ status: 'hunk', sentTo: 'anthropic', model: 'haiku' })).toBe(true);
    for (const kind of ['usage-limit', 'helper-missing', 'claude-error'] as const) {
      expect(isClaudeResult({ status: 'failed', kind })).toBe(true);
    }
    // An Ollama answer, an Ollama failure, or a failure that names no server.
    expect(isClaudeResult({ status: 'done' })).toBe(false);
    expect(isClaudeResult({ status: 'hunk', model: 'qwen' })).toBe(false);
    expect(isClaudeResult({ status: 'failed', kind: 'connection' })).toBe(false);
    expect(isClaudeResult({ status: 'failed' })).toBe(false);
  });

  it('tells a delayed result to neither status after a switch, in both directions (review on #90)', () => {
    const ollamaAnswer = { status: 'done' };
    const claudeLimit = { status: 'failed', kind: 'usage-limit' as const };
    const claudeAnswer = { status: 'done', sentTo: 'anthropic' };
    // A slow Ollama answer that ends after the switch to Claude cannot clear Claude's banner.
    expect(statusFor(ollamaAnswer, true)).toBe('neither');
    expect(statusFor(claudeLimit, true)).toBe('claude');
    // A slow Claude failure that ends after the switch to Ollama cannot pause Ollama's work.
    expect(statusFor(claudeLimit, false)).toBe('neither');
    expect(statusFor(claudeAnswer, false)).toBe('neither');
    expect(statusFor(ollamaAnswer, false)).toBe('ollama');
    expect(statusFor({ status: 'failed', kind: 'connection' as const }, false)).toBe('ollama');
    // A hunk no model answered (too big to send, or all cached) speaks for
    // neither, whichever server is in use when it comes back (review on #90).
    expect(statusFor({ status: 'hunk' }, true)).toBe('neither');
    expect(statusFor({ status: 'hunk' }, false)).toBe('neither');
    expect(statusFor({ status: 'hunk', model: 'qwen' }, false)).toBe('ollama');
    expect(statusFor({ status: 'hunk', model: 'haiku', sentTo: 'anthropic' }, true)).toBe('claude');
  });

  it('ignores a check still running when Claude was left (review on #90)', async () => {
    let answer!: (reply: StatusReply) => void;
    const { status, data } = setup({ check: () => new Promise((done) => (answer = done)) });
    await status.ready;
    status.report({ status: 'failed', kind: 'helper-missing' });
    const checking = status.check();
    status.clear();
    answer({ ...READY, problem: 'signed-out' });
    await checking;
    expect(status.current()).toEqual(CLAUDE_OK);
    expect(data[CLAUDE_STATUS_KEY]).toEqual(CLAUDE_OK);
  });

  it('clears on demand, for a move off Claude', async () => {
    const { status } = setup();
    await status.ready;
    status.report({ status: 'failed', kind: 'claude-signed-out' });
    status.clear();
    expect(status.current()).toEqual(CLAUDE_OK);
  });

  it('maps the helper status: ready, signed out, or nothing for other problems', () => {
    expect(claudeStateOfCheck(READY)).toBe('ok');
    expect(claudeStateOfCheck({ ...READY, problem: 'signed-out' })).toBe('claude-signed-out');
    expect(claudeStateOfCheck({ ...READY, problem: 'console-account' })).toBeUndefined();
    expect(claudeStateOfCheck(undefined, new LlmError('helper-missing', 'x'))).toBe(
      'helper-missing',
    );
    expect(claudeStateOfCheck(undefined, new Error('x'))).toBeUndefined();
  });

  it("checks a stored status, and the content script's copy agrees", () => {
    const samples: unknown[] = [
      CLAUDE_OK,
      claudeProblem('helper-missing'),
      claudeProblem('claude-signed-out'),
      claudeProblem('usage-limit', RESETS, new Date(NOW)),
      claudeProblem('usage-limit'),
      { state: 'usage-limit', message: 'm', fix: 'f', resetsAt: 'soon' },
      { state: 'claude-error', message: 'm', fix: 'f' },
      { state: 'helper-missing', message: 7, fix: 'f' },
      { state: 'helper-missing', message: '<b>m</b>', fix: 'f', command: '' },
      null,
      'ok',
    ];
    for (const sample of samples) {
      expect(toClaudeBannerStatus(sample)).toEqual(toClaudeStatus(sample) ?? CLAUDE_OK);
    }
  });
});
