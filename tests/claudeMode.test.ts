import {
  claudeModeOfStored,
  CLAUDE_MODE_KEY,
  followClaudeMode,
  NOT_CLAUDE,
} from '../src/claudeMode';
import {
  CLAUDE_MODE_KEY as WORKER_KEY,
  claudeModeOf,
  DEFAULT_SETTINGS,
  serverSettings,
} from '../src/settings';
import type { StorageChangedEvent } from '../src/enabledState';

function events() {
  const listeners: Parameters<StorageChangedEvent['addListener']>[0][] = [];
  return {
    addListener: (l: (typeof listeners)[number]) => void listeners.push(l),
    fire: (value: unknown, area = 'local') =>
      listeners.forEach((l) => l({ [CLAUDE_MODE_KEY]: { newValue: value } }, area)),
  };
}
const settle = () => new Promise((done) => setTimeout(done, 0));

describe("Claude's Explain on hover and Explain ahead in the page (PR 12.5)", () => {
  it('uses the same key as the service worker, which writes what it reads', () => {
    expect(CLAUDE_MODE_KEY).toBe(WORKER_KEY);
    const claude = {
      ...DEFAULT_SETTINGS,
      modelServer: 'claude' as const,
      claudeExplainAhead: 'pr' as const,
    };
    for (const consent of [{}, { claude: true }, { claude: true, background: true }]) {
      const mode = claudeModeOf(serverSettings(claude, consent));
      expect(claudeModeOfStored(structuredClone(mode))).toEqual(mode);
    }
  });

  it("is off for Claude by default, Ollama's own otherwise", async () => {
    const changes = events();
    const mode = followClaudeMode(
      { get: async () => ({ [CLAUDE_MODE_KEY]: { using: false } }) },
      changes,
    );
    await settle();
    expect(mode.hover(true)).toBe(true);
    expect(mode.ahead('pr')).toBe('pr');

    changes.fire({ using: true, explainOnHover: false, explainAhead: 'off' });
    expect(mode.hover(true)).toBe(false);
    expect(mode.ahead('pr')).toBe('off');

    // Turned on for Claude: Claude's own, whatever Ollama's are.
    changes.fire({ using: true, explainOnHover: true, explainAhead: 'screen' });
    expect(mode.hover(false)).toBe(true);
    expect(mode.ahead('off')).toBe('screen');
  });

  it('sends nothing in the background before it knows, and when the read fails', async () => {
    const mode = followClaudeMode({ get: () => Promise.reject(new Error('x')) }, events());
    expect(mode.hover(true)).toBe(false);
    await settle();
    expect(mode.hover(true)).toBe(false);
    expect(mode.ahead('pr')).toBe('off');
  });

  it('tells of each change, and a change that comes first wins over the read', async () => {
    const changes = events();
    const heard = vi.fn();
    let answer!: (value: Record<string, unknown>) => void;
    const mode = followClaudeMode(
      { get: () => new Promise((done) => (answer = done)) },
      changes,
      heard,
    );
    changes.fire({ using: false });
    answer({ [CLAUDE_MODE_KEY]: { using: true, explainOnHover: true, explainAhead: 'pr' } });
    await settle();
    expect(mode.current()).toEqual(NOT_CLAUDE);
    expect(heard).toHaveBeenCalledTimes(1);
    // Synced changes are not this computer's mode.
    changes.fire({ using: true }, 'sync');
    expect(mode.current()).toEqual(NOT_CLAUDE);
  });

  it('checks what is stored', () => {
    expect(claudeModeOfStored(null)).toEqual(NOT_CLAUDE);
    expect(claudeModeOfStored({ using: 'yes', explainOnHover: true })).toEqual(NOT_CLAUDE);
    expect(claudeModeOfStored({ using: true, explainOnHover: 1, explainAhead: 'all' })).toEqual({
      using: true,
      explainOnHover: false,
      explainAhead: 'off',
    });
  });
});
