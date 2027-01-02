import {
  CLAUDE_RETURN_ALARM,
  CLAUDE_RETURN_KEY,
  createClaudeReturn,
} from '../src/llm/claudeReturn';
import type { ModelServer } from '../src/settings';

const NOW = Date.parse('2027-01-02T10:00:00Z');
const RESETS = '2027-01-02T13:00:00Z';

function setup(server: ModelServer = 'claude') {
  const data: Record<string, unknown> = {};
  let modelServer = server;
  let clock = NOW;
  const alarms = { create: vi.fn(), clear: vi.fn() };
  const saveModelServer = vi.fn(async (next: ModelServer) => {
    modelServer = next;
  });
  const back = createClaudeReturn({
    storage: {
      get: async (keys) => Object.fromEntries(keys.map((k) => [k, data[k]])),
      set: async (items) => void Object.assign(data, items),
    },
    alarms,
    modelServer: async () => modelServer,
    saveModelServer,
    now: () => clock,
  });
  return {
    back,
    data,
    alarms,
    saveModelServer,
    server: () => modelServer,
    pick: (next: ModelServer) => (modelServer = next),
    advance: (ms: number) => (clock += ms),
  };
}

describe('Use Ollama until then (PR 12.5)', () => {
  it('switches to Ollama, and back to Claude when the limit resets', async () => {
    const env = setup();
    await expect(env.back.useOllamaUntil(RESETS)).resolves.toEqual({ returnsAt: RESETS });
    expect(env.server()).toBe('ollama');
    expect(env.data[CLAUDE_RETURN_KEY]).toBe(RESETS);
    expect(env.alarms.create).toHaveBeenCalledWith(CLAUDE_RETURN_ALARM, {
      when: Date.parse(RESETS),
    });
    // Too early: nothing changes.
    await expect(env.back.resume()).resolves.toBe(false);
    expect(env.server()).toBe('ollama');
    env.advance(3 * 3600_000);
    await expect(env.back.resume()).resolves.toBe(true);
    expect(env.server()).toBe('claude');
    expect(env.data[CLAUDE_RETURN_KEY]).toBeNull();
    // Once only.
    await expect(env.back.resume()).resolves.toBe(false);
  });

  it('only switches when Claude Code did not say when it resets', async () => {
    const env = setup();
    await expect(env.back.useOllamaUntil(undefined)).resolves.toEqual({ returnsAt: null });
    expect(env.server()).toBe('ollama');
    expect(env.alarms.create).not.toHaveBeenCalled();
    env.advance(24 * 3600_000);
    await expect(env.back.resume()).resolves.toBe(false);
    expect(env.server()).toBe('ollama');
  });

  it('does not go back when another Model server was picked in the meantime', async () => {
    const env = setup();
    await env.back.useOllamaUntil(RESETS);
    env.pick('chrome');
    env.advance(4 * 3600_000);
    await expect(env.back.resume()).resolves.toBe(false);
    expect(env.server()).toBe('chrome');
  });

  it('forgets the return', async () => {
    const env = setup();
    await env.back.useOllamaUntil(RESETS);
    await env.back.forget();
    expect(env.alarms.clear).toHaveBeenCalledWith(CLAUDE_RETURN_ALARM);
    env.advance(4 * 3600_000);
    await expect(env.back.resume()).resolves.toBe(false);
    expect(env.server()).toBe('ollama');
  });
});
