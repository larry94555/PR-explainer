import type { BuiltInAvailability } from '../src/llm/chromeAiClient';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addMeasurement, type Measurement } from '../src/llm/speedTest';
import type { StatusReply } from '../src/llm/claudeCodeClient';
import { LlmError, type LlmClient, type ModelInfo } from '../src/llm/types';
import {
  initOptionsPage,
  TEST_PROMPT,
  UNSAVED_TEXT,
  type OptionsPageDeps,
} from '../src/options/optionsPage';
import type { Rating } from '../src/ratings';
import {
  EXPLAIN_NOT_SET_NOTE,
  initShortcuts,
  NOT_SET,
  SHORTCUT_ROWS,
  SHORTCUTS_URL,
  type CommandInfo,
} from '../src/options/shortcuts';
import {
  DEFAULT_SETTINGS,
  DEFAULT_SKIP_PATTERNS,
  SettingsValidationError,
  validateSettings,
  type Settings,
} from '../src/settings';

const html = readFileSync(resolve(import.meta.dirname, '../src/options.html'), 'utf8');

const SAVED: Settings = {
  modelServer: 'ollama',
  llmUrl: 'http://localhost:11434',
  model: 'qwen2.5-coder:7b',
  chatModel: '',
  claudeModel: 'haiku',
  claudeChatModel: 'sonnet',
  claudeExplainOnHover: false,
  claudeExplainAhead: 'off',
  claudeContextTokens: 0,
  chatOpensIn: 'page',
  temperature: 0.4,
  maxResponseTokens: 512,
  contextTokens: 0,
  keepAliveMinutes: 30,
  explainOnHover: false,
  hoverWaitMs: 300,
  explainAhead: 'off',
  requestsAtOnce: 1,
  backgroundOnBattery: 'pause',
  skipInBackground: DEFAULT_SETTINGS.skipInBackground,
  keepAnswersDays: 7,
  letModelThink: false,
  streamAnswers: false,
  showPrompt: false,
  debugWindow: false,
};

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

const MODELS: ModelInfo[] = [{ name: 'llama3.2:3b' }, { name: 'qwen2.5-coder:7b' }];

function fakeClient(overrides: Partial<LlmClient> = {}): LlmClient {
  return {
    listModels: vi.fn(async () => MODELS),
    modelContext: vi.fn(async () => ({})),
    loadedModels: vi.fn(async () => []),
    loadedContextTokens: vi.fn(async () => undefined),
    runningModels: vi.fn(async () => []),
    loadModel: vi.fn(async () => {}),
    chat: vi.fn(async (_messages, options) => ({ content: 'OK', model: options.model })),
    chatStream: vi.fn(),
    ...overrides,
  };
}

// Like the real saveSettings: rejects invalid fields, otherwise returns the
// stored settings.
function fakeDeps(
  client: LlmClient,
  saved: Settings = SAVED,
  kept: Measurement[] = [],
  rated: Rating[] = [],
  claudeClient: LlmClient = fakeClient(),
  consented = false,
) {
  let stored = { ...saved };
  let consent = consented;
  let backgroundConsent = false;
  let measured = [...kept];
  const deps = {
    getSettings: vi.fn(async () => ({ ...stored })),
    saveSettings: vi.fn(async (update: Partial<Settings>) => {
      const next = { ...stored, ...update };
      const issues = validateSettings(next);
      if (issues.length > 0) throw new SettingsValidationError(issues);
      stored = next;
      return { ...stored };
    }),
    createClient: vi.fn<OptionsPageDeps['createClient']>(() => client),
    now: vi.fn().mockReturnValueOnce(1000).mockReturnValueOnce(1250),
    clearSavedAnswers: vi.fn<OptionsPageDeps['clearSavedAnswers']>(async () => {}),
    clearRatings: vi.fn<OptionsPageDeps['clearRatings']>(async () => {}),
    loadRatings: vi.fn<OptionsPageDeps['loadRatings']>(async () => [...rated]),
    saveFile: vi.fn<OptionsPageDeps['saveFile']>(),
    loadMeasurements: vi.fn<OptionsPageDeps['loadMeasurements']>(async () => [...measured]),
    saveMeasurement: vi.fn<OptionsPageDeps['saveMeasurement']>(async (m) => {
      measured = addMeasurement(measured, m);
      return [...measured];
    }),
    claude: {
      consent: vi.fn<OptionsPageDeps['claude']['consent']>(async () => consent),
      accept: vi.fn<OptionsPageDeps['claude']['accept']>(async () => {
        consent = true;
      }),
      backgroundConsent: vi.fn(async () => backgroundConsent),
      acceptBackground: vi.fn(async () => {
        backgroundConsent = true;
      }),
      status: vi.fn<OptionsPageDeps['claude']['status']>(async () => READY),
      client: vi.fn<OptionsPageDeps['claude']['client']>(() => claudeClient),
    },
  } satisfies OptionsPageDeps;
  return deps;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const text = (id: string) => $(id).textContent ?? '';
const errorFor = (field: string) =>
  document.querySelector(`[data-error-for="${field}"]`)?.textContent ?? '';
const modelOptions = () =>
  [...$<HTMLSelectElement>('model').options].map((o) => [o.value, o.textContent]);

beforeEach(() => {
  document.documentElement.innerHTML = html;
});

describe('options page', () => {
  it('loads the saved settings into the form', async () => {
    await initOptionsPage(document, fakeDeps(fakeClient()));

    expect($<HTMLInputElement>('llmUrl').value).toBe('http://localhost:11434');
    expect($<HTMLSelectElement>('model').value).toBe('qwen2.5-coder:7b');
    expect($<HTMLInputElement>('temperature').value).toBe('0.4');
    expect(text('temperature-value')).toBe('0.4');
    expect($<HTMLInputElement>('maxResponseTokens').value).toBe('512');
    // Automatic shows as an empty box with a placeholder.
    expect($<HTMLInputElement>('contextTokens').value).toBe('');
    expect($<HTMLInputElement>('contextTokens').placeholder).toBe('Automatic');
    expect($<HTMLInputElement>('keepAliveMinutes').value).toBe('30');
    expect($<HTMLInputElement>('explainOnHover').checked).toBe(false);
    expect($<HTMLInputElement>('showPrompt').checked).toBe(false);
  });

  it('loads and saves Explain on hover (PR 8.7)', async () => {
    const deps = fakeDeps(fakeClient());
    await deps.saveSettings({ explainOnHover: true });
    const page = await initOptionsPage(document, deps);
    expect($<HTMLInputElement>('explainOnHover').checked).toBe(true);

    $<HTMLInputElement>('explainOnHover').checked = false;
    await page.save();
    expect(await deps.getSettings()).toMatchObject({ explainOnHover: false });
    $<HTMLInputElement>('explainOnHover').checked = true;
    await page.save();
    expect(await deps.getSettings()).toMatchObject({ explainOnHover: true });
  });

  it('shows Explain on hover ticked and a 300 ms Hover wait for someone who never saved them (PR 11.2)', async () => {
    await initOptionsPage(document, fakeDeps(fakeClient(), { ...DEFAULT_SETTINGS }));
    expect($<HTMLInputElement>('explainOnHover').checked).toBe(true);
    expect($<HTMLInputElement>('hoverWaitMs').value).toBe('300');
    expect(document.querySelector('label[for="hoverWaitMs"]')!.textContent!.trim()).toBe(
      'Hover wait (ms)',
    );
    const input = $<HTMLInputElement>('hoverWaitMs');
    expect([input.min, input.max]).toEqual(['150', '2000']);
  });

  it('loads and saves Hover wait, and rejects values out of range (PR 11.2)', async () => {
    const deps = fakeDeps(fakeClient());
    await deps.saveSettings({ hoverWaitMs: 600 });
    const page = await initOptionsPage(document, deps);
    const input = $<HTMLInputElement>('hoverWaitMs');
    expect(input.value).toBe('600');

    input.value = '1000';
    await page.save();
    expect(await deps.getSettings()).toMatchObject({ hoverWaitMs: 1000 });

    for (const bad of ['100', '2500', '', '300.5']) {
      input.value = bad;
      await page.save();
      expect(errorFor('hoverWaitMs')).toBe('Hover wait must be a whole number from 150 to 2000.');
      expect(text('save-status')).toBe('Not saved. Fix the problems above.');
    }
    expect(await deps.getSettings()).toMatchObject({ hoverWaitMs: 1000 });
  });

  it('loads and saves Skip in background, the default patterns first (PR 11.4)', async () => {
    const deps = fakeDeps(fakeClient());
    const page = await initOptionsPage(document, deps);
    const box = $<HTMLTextAreaElement>('skipInBackground');
    expect(box.tagName).toBe('TEXTAREA');
    expect(box.value.split('\n')).toEqual([...DEFAULT_SKIP_PATTERNS]);
    expect(document.querySelector('label[for="skipInBackground"]')!.textContent!.trim()).toBe(
      'Skip in background',
    );
    const hint = box.closest('.field')!.querySelector('.hint')!.textContent!;
    expect(hint).toMatch(/linguist-generated/);
    expect(hint).toMatch(/clicking a line in one still explains it/i);

    // Remove the lockfiles and add a pattern (settings.test.ts checks that
    // saving drops spaces and blank lines).
    box.value = '*.min.js\ngenerated/\n!keep.min.js';
    await page.save();
    expect(await deps.getSettings()).toMatchObject({
      skipInBackground: '*.min.js\ngenerated/\n!keep.min.js',
    });
    await initOptionsPage(document, deps);
    expect($<HTMLTextAreaElement>('skipInBackground').value).toBe(
      '*.min.js\ngenerated/\n!keep.min.js',
    );

    // Too long for chrome.storage.sync is refused.
    $<HTMLTextAreaElement>('skipInBackground').value = 'a'.repeat(4001);
    await page.save();
    expect(errorFor('skipInBackground')).toBe(
      'Skip in background must be at most 4000 characters.',
    );
  });

  it('loads and saves Background work on battery: Pause by default, or Keep going (PR 11.3)', async () => {
    const deps = fakeDeps(fakeClient());
    const page = await initOptionsPage(document, deps);
    const select = $<HTMLSelectElement>('backgroundOnBattery');
    expect(select.value).toBe('pause');
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      ['pause', 'Pause'],
      ['keep', 'Keep going'],
    ]);
    expect(document.querySelector('label[for="backgroundOnBattery"]')!.textContent!.trim()).toBe(
      'Background work on battery',
    );
    const hint = select.closest('.field')!.querySelector('.hint')!.textContent!;
    expect(hint).toMatch(/clicks and chat questions always run/i);

    select.value = 'keep';
    await page.save();
    expect(await deps.getSettings()).toMatchObject({ backgroundOnBattery: 'keep' });
    await initOptionsPage(document, deps);
    expect($<HTMLSelectElement>('backgroundOnBattery').value).toBe('keep');

    $<HTMLSelectElement>('backgroundOnBattery').value = 'pause';
    await page.save();
    expect(await deps.getSettings()).toMatchObject({ backgroundOnBattery: 'pause' });
  });

  it('loads and saves Explain ahead: Off by default, Lines on screen or Whole PR (PR 10.6)', async () => {
    const deps = fakeDeps(fakeClient());
    const page = await initOptionsPage(document, deps);
    const select = $<HTMLSelectElement>('explainAhead');
    expect(select.value).toBe('off');
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      ['off', 'Off'],
      ['screen', 'Lines on screen'],
      ['pr', 'Whole PR'],
    ]);
    expect(document.querySelector('label[for="explainAhead"]')!.textContent!.trim()).toBe(
      'Explain ahead',
    );
    const hint = select.closest('.field')!.querySelector('.hint')!.textContent!;
    expect(hint).toMatch(/at most 30 lines\s+per\s+page/i);
    expect(hint).toMatch(/at most 500 lines\s+per\s+PR/i);

    select.value = 'pr';
    await page.save();
    expect(await deps.getSettings()).toMatchObject({ explainAhead: 'pr' });
    await initOptionsPage(document, deps);
    expect($<HTMLSelectElement>('explainAhead').value).toBe('pr');

    $<HTMLSelectElement>('explainAhead').value = 'screen';
    await page.save();
    expect(await deps.getSettings()).toMatchObject({ explainAhead: 'screen' });
  });

  it('loads and saves Requests at once, 1 by default, and rejects other values (PR 10.6)', async () => {
    const deps = fakeDeps(fakeClient());
    const page = await initOptionsPage(document, deps);
    const input = $<HTMLInputElement>('requestsAtOnce');
    expect(input.value).toBe('1');
    expect([input.min, input.max, input.step]).toEqual(['1', '4', '1']);
    expect(input.closest('.field')!.querySelector('.hint')!.textContent).toMatch(
      /only helps when Ollama is\s+set to run several.*GPU/s,
    );

    input.value = '2';
    await page.save();
    expect(await deps.getSettings()).toMatchObject({ requestsAtOnce: 2 });
    await initOptionsPage(document, deps);
    expect($<HTMLInputElement>('requestsAtOnce').value).toBe('2');

    for (const bad of ['5', '0', '1.5', '']) {
      $<HTMLInputElement>('requestsAtOnce').value = bad;
      await page.save();
      expect(text('save-status')).not.toBe('Saved.');
      expect(document.querySelector('[data-error-for="requestsAtOnce"]')!.textContent).toBe(
        'Requests at once must be a whole number from 1 to 4.',
      );
    }
    expect(await deps.getSettings()).toMatchObject({ requestsAtOnce: 2 });
  });

  it('loads and saves Keep answers for, 7 days by default, and rejects other values (PR 10.9)', async () => {
    const deps = fakeDeps(fakeClient());
    const page = await initOptionsPage(document, deps);
    const input = $<HTMLInputElement>('keepAnswersDays');
    expect(input.value).toBe('7');
    expect([input.min, input.max, input.step]).toEqual(['0', '365', '1']);
    expect(document.querySelector('label[for="keepAnswersDays"]')!.textContent!.trim()).toBe(
      'Keep answers for (days)',
    );
    const hint = input.closest('.field')!.querySelector('.hint')!.textContent!;
    expect(hint).toMatch(/after Chrome closes/);
    expect(hint).toMatch(/0 keeps them only until Chrome closes/);

    input.value = '0';
    await page.save();
    expect(await deps.getSettings()).toMatchObject({ keepAnswersDays: 0 });
    await initOptionsPage(document, deps);
    expect($<HTMLInputElement>('keepAnswersDays').value).toBe('0');

    for (const bad of ['-1', '366', '2.5', '']) {
      $<HTMLInputElement>('keepAnswersDays').value = bad;
      await page.save();
      expect(text('save-status')).not.toBe('Saved.');
      expect(errorFor('keepAnswersDays')).toBe(
        'Keep answers for must be a whole number from 0 to 365.',
      );
    }
    expect(await deps.getSettings()).toMatchObject({ keepAnswersDays: 0 });
  });

  it('Clear saved answers asks the service worker to empty the caches and says so (PR 10.9)', async () => {
    const deps = fakeDeps(fakeClient());
    await initOptionsPage(document, deps);
    const button = $<HTMLButtonElement>('clear-answers');
    expect(button.textContent).toBe('Clear saved answers');
    expect(button.type).toBe('button');

    let finish!: () => void;
    deps.clearSavedAnswers.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    button.click();
    expect(button.disabled).toBe(true);
    expect(text('clear-status')).toBe('Clearing…');
    finish();
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    expect(deps.clearSavedAnswers).toHaveBeenCalledTimes(1);
    expect(text('clear-status')).toBe(
      'Saved answers cleared. The next click on a line asks the model.',
    );
    // It does not save the form.
    expect(deps.saveSettings).not.toHaveBeenCalled();

    deps.clearSavedAnswers.mockRejectedValueOnce(new Error('No answer from the extension.'));
    button.click();
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    expect(text('clear-status')).toBe(
      'Could not clear saved answers: No answer from the extension.',
    );
  });

  it('Clear ratings asks the service worker to remove every rating and says so (PR 11.11)', async () => {
    const deps = fakeDeps(fakeClient());
    await initOptionsPage(document, deps);
    const button = $<HTMLButtonElement>('clear-ratings');
    expect(button.textContent).toBe('Clear ratings');
    expect(button.type).toBe('button');

    let finish!: () => void;
    deps.clearRatings.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    button.click();
    expect(button.disabled).toBe(true);
    expect(text('ratings-status')).toBe('Clearing…');
    finish();
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    expect(deps.clearRatings).toHaveBeenCalledTimes(1);
    expect(text('ratings-status')).toBe('Ratings cleared.');
    // Neither the form nor the saved answers are touched.
    expect(deps.saveSettings).not.toHaveBeenCalled();
    expect(deps.clearSavedAnswers).not.toHaveBeenCalled();

    deps.clearRatings.mockRejectedValueOnce(new Error('No answer from the extension.'));
    button.click();
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    expect(text('ratings-status')).toBe('Could not clear ratings: No answer from the extension.');
  });

  it('Export ratings saves every rating as a JSON file and says how many (PR 11.12)', async () => {
    const rated: Rating[] = [
      {
        id: 'a',
        rating: 'up',
        model: 'qwen2.5-coder:7b',
        kind: 'hunk',
        length: 300,
        elapsedMs: 2100,
        key: 'ab12',
        ratedAt: 5,
      },
    ];
    const deps = {
      ...fakeDeps(fakeClient(), SAVED, [], rated),
      clock: () => Date.UTC(2026, 10, 5, 9, 30),
    };
    await initOptionsPage(document, deps);
    const button = $<HTMLButtonElement>('export-ratings');
    expect(button.textContent).toBe('Export ratings');
    expect(button.type).toBe('button');

    button.click();
    await vi.waitFor(() => expect(text('ratings-status')).toBe('Exported 1 rating.'));
    expect(deps.saveFile).toHaveBeenCalledTimes(1);
    const [name, body] = deps.saveFile.mock.calls[0]!;
    expect(name).toBe('pr-explainer-ratings-2026-11-05.json');
    expect(JSON.parse(body)).toEqual({
      app: 'pr-explainer',
      kind: 'ratings',
      version: 1,
      exportedAt: '2026-11-05T09:30:00.000Z',
      ratings: rated,
    });
    expect(button.disabled).toBe(false);
  });

  it('Export ratings saves nothing when there are no ratings, and says why it failed', async () => {
    const deps = fakeDeps(fakeClient());
    const page = await initOptionsPage(document, deps);
    await page.exportRatings();
    expect(text('ratings-status')).toBe('There are no ratings to export yet.');
    expect(deps.saveFile).not.toHaveBeenCalled();

    deps.loadRatings.mockRejectedValueOnce(new Error('storage broke'));
    await page.exportRatings();
    expect(text('ratings-status')).toBe('Could not export ratings: storage broke');
    expect(deps.saveFile).not.toHaveBeenCalled();
  });

  it('loads and saves Let the model think (PR 9.5)', async () => {
    const deps = fakeDeps(fakeClient());
    await deps.saveSettings({ letModelThink: true });
    const page = await initOptionsPage(document, deps);
    expect($<HTMLInputElement>('letModelThink').checked).toBe(true);

    $<HTMLInputElement>('letModelThink').checked = false;
    await page.save();
    expect(await deps.getSettings()).toMatchObject({ letModelThink: false });
  });

  it('loads and saves Show answers as they are written, off by default (PR 9.6)', async () => {
    const deps = fakeDeps(fakeClient());
    const page = await initOptionsPage(document, deps);
    const box = $<HTMLInputElement>('streamAnswers');
    expect(box.checked).toBe(false);
    expect(box.closest('label')!.textContent!.trim()).toBe('Show answers as they are written');

    box.checked = true;
    await page.save();
    expect(await deps.getSettings()).toMatchObject({ streamAnswers: true });
    await initOptionsPage(document, deps);
    expect($<HTMLInputElement>('streamAnswers').checked).toBe(true);
  });

  describe('reasoning model line (PR 9.5)', () => {
    const capabilities: Record<string, string[] | undefined> = {
      'deepseek-r1:7b': ['completion', 'thinking'],
      'qwen2.5-coder:7b': ['completion', 'insert'],
      'gpt-oss:20b': ['completion', 'thinking'],
      'old:1b': undefined,
    };
    const client = () =>
      fakeClient({
        listModels: vi.fn(async () => Object.keys(capabilities).map((name) => ({ name }))),
        modelContext: vi.fn(async (model: string) => {
          const found = capabilities[model];
          if (!found) return {};
          return model.startsWith('gpt-oss')
            ? { capabilities: found, thinkValues: ['low', 'medium', 'high'] }
            : { capabilities: found };
        }),
      });
    const pick = async (model: string) => {
      $<HTMLSelectElement>('model').value = model;
      $<HTMLSelectElement>('model').dispatchEvent(new Event('change'));
      await vi.waitFor(() => expect(text('thinking-status')).toContain(model));
    };

    it('says a reasoning model thinks only when the box is ticked', async () => {
      const llm = client();
      await initOptionsPage(document, fakeDeps(llm));
      await pick('deepseek-r1:7b');
      expect(text('thinking-status')).toBe(
        'deepseek-r1:7b is a reasoning model. Thinking is off, so it answers sooner.',
      );
      const box = $<HTMLInputElement>('letModelThink');
      box.checked = true;
      box.dispatchEvent(new Event('change'));
      await vi.waitFor(() => expect(text('thinking-status')).toContain('Thinking is on'));
      // Ticking the box does not ask the server again.
      expect(llm.modelContext).toHaveBeenCalledTimes(2);
    });

    it('says when a reasoning model cannot turn thinking off', async () => {
      await initOptionsPage(document, fakeDeps(client()));
      await pick('gpt-oss:20b');
      expect(text('thinking-status')).toBe(
        'gpt-oss:20b is a reasoning model that cannot turn thinking off, so it thinks as little as it can ("low").',
      );
    });

    it('says when a model is not a reasoning model, or Ollama does not say', async () => {
      await initOptionsPage(document, fakeDeps(client()));
      await vi.waitFor(() =>
        expect(text('thinking-status')).toBe(
          'qwen2.5-coder:7b is not a reasoning model, so it answers without thinking.',
        ),
      );
      await pick('old:1b');
      expect(text('thinking-status')).toContain('Update Ollama to 0.9 or later');
    });

    it('says nothing when the server cannot be asked', async () => {
      await initOptionsPage(
        document,
        fakeDeps(
          fakeClient({
            modelContext: vi.fn(async () => {
              throw new LlmError('connection', 'down');
            }),
          }),
        ),
      );
      expect(text('thinking-status')).toBe('');
    });
  });

  it('loads and saves how long to keep the model loaded (PR 8.3)', async () => {
    const deps = fakeDeps(fakeClient());
    await deps.saveSettings({ keepAliveMinutes: 90 });
    const page = await initOptionsPage(document, deps);
    expect($<HTMLInputElement>('keepAliveMinutes').value).toBe('90');

    $<HTMLInputElement>('keepAliveMinutes').value = '0';
    await page.save();
    expect(await deps.getSettings()).toMatchObject({ keepAliveMinutes: 0 });
  });

  it.each(['', '-1', '1441', '2.5'])(
    'shows a bad keep-loaded time "%s" next to its box and does not save',
    async (value) => {
      const deps = fakeDeps(fakeClient());
      const page = await initOptionsPage(document, deps);
      $<HTMLInputElement>('keepAliveMinutes').value = value;
      await page.save();
      expect(errorFor('keepAliveMinutes')).toBe(
        'Keep model loaded must be a whole number from 0 to 1440.',
      );
      expect(text('save-status')).toBe('Not saved. Fix the problems above.');
      expect(await deps.getSettings()).toMatchObject({ keepAliveMinutes: 30 });
    },
  );

  it('loads and saves Debug window, in the Debug section with Show prompt (PR 9.3)', async () => {
    const deps = fakeDeps(fakeClient());
    let page = await initOptionsPage(document, deps);
    const box = $<HTMLInputElement>('debugWindow');
    expect(box.checked).toBe(false);
    const section = box.closest('fieldset');
    expect(section?.querySelector('legend')?.textContent).toBe('Debug');
    expect(section?.contains($('showPrompt'))).toBe(true);

    box.checked = true;
    await page.save();
    expect(await deps.getSettings()).toMatchObject({ debugWindow: true });

    // Opening the page again shows it ticked.
    document.documentElement.innerHTML = html;
    page = await initOptionsPage(document, deps);
    expect($<HTMLInputElement>('debugWindow').checked).toBe(true);
    $<HTMLInputElement>('debugWindow').checked = false;
    await page.save();
    expect(await deps.getSettings()).toMatchObject({ debugWindow: false });
  });

  it('loads and saves a set context size and Show prompt (PR 6.2)', async () => {
    const deps = fakeDeps(fakeClient());
    await deps.saveSettings({ contextTokens: 8192, showPrompt: true });
    const page = await initOptionsPage(document, deps);
    expect($<HTMLInputElement>('contextTokens').value).toBe('8192');
    expect($<HTMLInputElement>('showPrompt').checked).toBe(true);

    $<HTMLInputElement>('contextTokens').value = '2048';
    $<HTMLInputElement>('showPrompt').checked = false;
    await page.save();
    expect(await deps.getSettings()).toMatchObject({ contextTokens: 2048, showPrompt: false });

    // An empty box goes back to automatic.
    $<HTMLInputElement>('contextTokens').value = '';
    await page.save();
    expect(await deps.getSettings()).toMatchObject({ contextTokens: 0 });
  });

  it('shows a bad context size next to its box and does not save', async () => {
    const deps = fakeDeps(fakeClient());
    const page = await initOptionsPage(document, deps);
    $<HTMLInputElement>('contextTokens').value = '100';
    await page.save();
    expect(errorFor('contextTokens')).toContain('or 0 for automatic');
    expect(text('save-status')).toBe('Not saved. Fix the problems above.');
  });

  it('fills the model dropdown from the server', async () => {
    const deps = fakeDeps(fakeClient());
    await initOptionsPage(document, deps);

    expect(deps.createClient).toHaveBeenCalledWith(
      expect.objectContaining({ llmUrl: 'http://localhost:11434' }),
    );
    expect(modelOptions()).toEqual([
      ['llama3.2:3b', 'llama3.2:3b'],
      ['qwen2.5-coder:7b', 'qwen2.5-coder:7b'],
    ]);
    expect(text('models-status')).toBe('2 models found.');
  });

  it('asks for a choice when no model is saved yet', async () => {
    await initOptionsPage(document, fakeDeps(fakeClient(), { ...DEFAULT_SETTINGS }));

    expect(modelOptions()[0]).toEqual(['', 'Choose a model']);
    expect($<HTMLSelectElement>('model').value).toBe('');
  });

  it('keeps a saved model the server does not have, marked as not installed', async () => {
    await initOptionsPage(document, fakeDeps(fakeClient(), { ...SAVED, model: 'gone:1b' }));

    expect(modelOptions()).toContainEqual(['gone:1b', 'gone:1b (not installed)']);
    expect($<HTMLSelectElement>('model').value).toBe('gone:1b');
  });

  it('loads and saves Chat opens in, On the page by default (PR 11.8, PR 11.14)', async () => {
    const deps = fakeDeps(fakeClient());
    const page = await initOptionsPage(document, deps);
    const select = $<HTMLSelectElement>('chatOpensIn');
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      ['page', 'On the page'],
      ['sidepanel', 'Side panel'],
    ]);
    expect(select.value).toBe('page');
    select.value = 'sidepanel';
    await page.save();
    expect(await deps.getSettings()).toMatchObject({ chatOpensIn: 'sidepanel' });
    await initOptionsPage(document, deps);
    expect($<HTMLSelectElement>('chatOpensIn').value).toBe('sidepanel');
  });

  describe('Save at the top (PR 11.14)', () => {
    const changeSelect = (id: string, value: string) => {
      const select = $<HTMLSelectElement>(id);
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    };

    it('is a Save button for the whole form, before the first setting', async () => {
      await initOptionsPage(document, fakeDeps(fakeClient()));
      const top = $<HTMLButtonElement>('save-top');
      expect(top.type).toBe('submit');
      expect(top.form).toBe($('settings-form'));
      expect(
        top.compareDocumentPosition($('llmUrl')) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });

    it('saves every setting in the form, not only the one changed', async () => {
      const deps = fakeDeps(fakeClient());
      await initOptionsPage(document, deps);
      changeSelect('chatOpensIn', 'sidepanel');
      $<HTMLInputElement>('streamAnswers').checked = true;
      $<HTMLButtonElement>('save-top').click();
      await vi.waitFor(() => expect(text('save-top-status')).toBe('Saved.'));
      expect(deps.saveSettings).toHaveBeenCalledTimes(1);
      const update = vi.mocked(deps.saveSettings).mock.calls[0]![0];
      expect(update).toMatchObject({ chatOpensIn: 'sidepanel', streamAnswers: true });
      expect(Object.keys(update)).toEqual(
        expect.arrayContaining(['llmUrl', 'model', 'temperature']),
      );
      expect(text('save-status')).toBe('Saved.');
    });

    it('says a change is not saved yet beside both Save buttons, until Save', async () => {
      const page = await initOptionsPage(document, fakeDeps(fakeClient()));
      expect(text('save-top-status')).toBe('');
      changeSelect('chatOpensIn', 'sidepanel');
      expect(text('save-top-status')).toBe(UNSAVED_TEXT);
      expect(text('save-status')).toBe(UNSAVED_TEXT);
      expect($('save-top-status').classList.contains('unsaved')).toBe(true);
      await page.save();
      expect(text('save-top-status')).toBe('Saved.');
      expect($('save-top-status').classList.contains('unsaved')).toBe(false);
    });

    it('keeps saying Unsaved changes when the form changed while saving (review on #83)', async () => {
      const deps = fakeDeps(fakeClient());
      const page = await initOptionsPage(document, deps);
      const real = deps.saveSettings;
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => (finish = resolve));
      vi.mocked(deps.saveSettings).mockImplementationOnce(async (update) => {
        await gate;
        return real(update);
      });
      changeSelect('chatOpensIn', 'sidepanel');
      const saving = page.save();
      // Another change before the save finishes, with a value of its own.
      const url = $<HTMLInputElement>('llmUrl');
      url.value = 'http://127.0.0.1:11434';
      url.dispatchEvent(new Event('input', { bubbles: true }));
      finish();
      await saving;
      expect(text('save-top-status')).toBe(UNSAVED_TEXT);
      expect(text('save-status')).toBe(UNSAVED_TEXT);
      // The newer value is still in the form, and Save then keeps it.
      expect(url.value).toBe('http://127.0.0.1:11434');
      await page.save();
      expect(text('save-top-status')).toBe('Saved.');
      expect(await deps.getSettings()).toMatchObject({
        chatOpensIn: 'sidepanel',
        llmUrl: 'http://127.0.0.1:11434',
      });
    });

    it('shows a failed save beside the top button too', async () => {
      const page = await initOptionsPage(document, fakeDeps(fakeClient()));
      $<HTMLInputElement>('hoverWaitMs').value = '5';
      await page.save();
      expect(text('save-top-status')).toBe('Not saved. Fix the problems above.');
    });
  });

  describe('Chat model (PR 9.14)', () => {
    const chatOptions = () =>
      [...$<HTMLSelectElement>('chatModel').options].map((o) => [o.value, o.textContent]);
    const note = () => $('chat-model-note');

    it('lists "Same as explanations" first, then the installed models', async () => {
      await initOptionsPage(document, fakeDeps(fakeClient()));
      expect(chatOptions()).toEqual([
        ['', 'Same as explanations'],
        ['llama3.2:3b', 'llama3.2:3b'],
        ['qwen2.5-coder:7b', 'qwen2.5-coder:7b'],
      ]);
      expect($<HTMLSelectElement>('chatModel').value).toBe('');
      expect(note().hidden).toBe(true);
    });

    it('loads and saves a Chat model, and goes back to "Same as explanations"', async () => {
      const deps = fakeDeps(fakeClient());
      const page = await initOptionsPage(document, deps);
      $<HTMLSelectElement>('chatModel').value = 'llama3.2:3b';
      await page.save();
      expect(await deps.getSettings()).toMatchObject({
        model: 'qwen2.5-coder:7b',
        chatModel: 'llama3.2:3b',
      });

      await initOptionsPage(document, deps);
      expect($<HTMLSelectElement>('chatModel').value).toBe('llama3.2:3b');
      $<HTMLSelectElement>('chatModel').value = '';
      await page.save();
      expect(await deps.getSettings()).toMatchObject({ chatModel: '' });
    });

    it('keeps a saved Chat model the server does not have, marked as not installed', async () => {
      await initOptionsPage(document, fakeDeps(fakeClient(), { ...SAVED, chatModel: 'gone:1b' }));
      expect(chatOptions()).toContainEqual(['gone:1b', 'gone:1b (not installed)']);
      expect($<HTMLSelectElement>('chatModel').value).toBe('gone:1b');
    });

    it('notes the memory two models need only while chat has a model of its own', async () => {
      await initOptionsPage(
        document,
        fakeDeps(fakeClient(), { ...SAVED, chatModel: 'llama3.2:3b' }),
      );
      expect(note().hidden).toBe(false);
      expect(note().textContent).toContain(
        'Explanations use qwen2.5-coder:7b and chat uses llama3.2:3b',
      );
      expect(note().textContent).toContain('OLLAMA_MAX_LOADED_MODELS');
      expect(note().textContent).toMatch(/10 seconds or more/);

      // Picking the same model as Model, or "Same as explanations", hides it.
      const model = $<HTMLSelectElement>('model');
      model.value = 'llama3.2:3b';
      model.dispatchEvent(new Event('change'));
      expect(note().hidden).toBe(true);
      model.value = 'qwen2.5-coder:7b';
      model.dispatchEvent(new Event('change'));
      expect(note().hidden).toBe(false);
      const chat = $<HTMLSelectElement>('chatModel');
      chat.value = '';
      chat.dispatchEvent(new Event('change'));
      expect(note().hidden).toBe(true);
      expect(note().textContent).toBe('');
    });
  });

  it('says how to get a model when none are installed', async () => {
    await initOptionsPage(document, fakeDeps(fakeClient({ listModels: async () => [] })));

    expect(text('models-status')).toContain('ollama pull');
  });

  it('shows the error when the models cannot be loaded, keeping the saved model', async () => {
    const listModels = async () => {
      throw new LlmError('connection', 'Could not connect to http://localhost:11434.');
    };
    await initOptionsPage(document, fakeDeps(fakeClient({ listModels })));

    expect(text('models-status')).toContain(
      'Could not load models. Ollama is not running at http://localhost:11434.',
    );
    expect($('models-status').querySelector('.fix code')?.textContent).toBe('ollama serve');
    expect(modelOptions()).toEqual([['qwen2.5-coder:7b', 'qwen2.5-coder:7b']]);
  });

  it('reloads the models from a new URL when the URL changes', async () => {
    const deps = fakeDeps(fakeClient());
    await initOptionsPage(document, deps);

    const url = $<HTMLInputElement>('llmUrl');
    url.value = 'http://127.0.0.1:8080/';
    url.dispatchEvent(new Event('change'));
    await vi.waitFor(() =>
      expect(deps.createClient).toHaveBeenLastCalledWith(
        expect.objectContaining({ llmUrl: 'http://127.0.0.1:8080' }),
      ),
    );
  });

  it('ignores an older model list that arrives after a newer one', async () => {
    let finishSlow: (models: ModelInfo[]) => void = () => {};
    const slow = new Promise<ModelInfo[]>((r) => (finishSlow = r));
    const listModels = vi
      .fn<() => Promise<ModelInfo[]>>()
      .mockResolvedValueOnce(MODELS)
      .mockReturnValueOnce(slow)
      .mockResolvedValueOnce([{ name: 'newest:1b' }]);
    const page = await initOptionsPage(document, fakeDeps(fakeClient({ listModels })));

    const older = page.refreshModels();
    await page.refreshModels();
    finishSlow([{ name: 'stale:1b' }]);
    await older;

    expect(modelOptions().map(([value]) => value)).toContain('newest:1b');
    expect(modelOptions().map(([value]) => value)).not.toContain('stale:1b');
  });

  it('ignores a pending model list once the URL is changed to an invalid one', async () => {
    let finishSlow: (models: ModelInfo[]) => void = () => {};
    const slow = new Promise<ModelInfo[]>((r) => (finishSlow = r));
    const listModels = vi
      .fn<() => Promise<ModelInfo[]>>()
      .mockResolvedValueOnce(MODELS)
      .mockReturnValueOnce(slow);
    const page = await initOptionsPage(document, fakeDeps(fakeClient({ listModels })));

    const pending = page.refreshModels();
    $<HTMLInputElement>('llmUrl').value = 'http://example.com';
    await page.refreshModels();
    finishSlow([{ name: 'stale:1b' }]);
    await pending;

    expect(text('models-status')).toBe('Fix the URL to load models.');
    expect(modelOptions().map(([value]) => value)).not.toContain('stale:1b');
  });

  it('shows a validation error for a bad URL and does not load models', async () => {
    const deps = fakeDeps(fakeClient());
    const page = await initOptionsPage(document, deps);

    $<HTMLInputElement>('llmUrl').value = 'http://example.com';
    await page.refreshModels();

    expect(errorFor('llmUrl')).toContain('must point to this computer');
    expect(text('models-status')).toBe('Fix the URL to load models.');
    // Only the first load, its GPU check and its thinking check.
    expect(deps.createClient).toHaveBeenCalledTimes(3);
  });

  it('saves the form and clears old errors', async () => {
    const deps = fakeDeps(fakeClient());
    const page = await initOptionsPage(document, deps);

    $<HTMLSelectElement>('model').value = 'llama3.2:3b';
    $<HTMLInputElement>('temperature').value = '1.5';
    $<HTMLInputElement>('maxResponseTokens').value = '2048';
    await page.save();

    expect(deps.saveSettings).toHaveBeenCalledWith({
      modelServer: 'ollama',
      llmUrl: 'http://localhost:11434',
      model: 'llama3.2:3b',
      chatModel: '',
      claudeModel: 'haiku',
      claudeChatModel: 'sonnet',
      claudeExplainOnHover: false,
      claudeExplainAhead: 'off',
      claudeContextTokens: 0,
      chatOpensIn: 'page',
      temperature: 1.5,
      maxResponseTokens: 2048,
      contextTokens: 0,
      keepAliveMinutes: 30,
      explainOnHover: false,
      hoverWaitMs: 300,
      explainAhead: 'off',
      requestsAtOnce: 1,
      backgroundOnBattery: 'pause',
      skipInBackground: DEFAULT_SETTINGS.skipInBackground,
      keepAnswersDays: 7,
      letModelThink: false,
      streamAnswers: false,
      showPrompt: false,
      debugWindow: false,
    });
    expect(text('save-status')).toBe('Saved.');
    expect(await deps.getSettings()).toMatchObject({ model: 'llama3.2:3b' });
  });

  it('saves when the form is submitted with the Save button', async () => {
    const deps = fakeDeps(fakeClient());
    await initOptionsPage(document, deps);

    $<HTMLButtonElement>('save').click();

    await vi.waitFor(() => expect(text('save-status')).toBe('Saved.'));
    expect(deps.saveSettings).toHaveBeenCalledTimes(1);
  });

  it('shows each invalid field and saves nothing', async () => {
    const deps = fakeDeps(fakeClient());
    const page = await initOptionsPage(document, deps);

    $<HTMLInputElement>('llmUrl').value = 'http://example.com';
    $<HTMLInputElement>('maxResponseTokens').value = '';
    await page.save();

    expect(errorFor('llmUrl')).toContain('must point to this computer');
    expect(errorFor('maxResponseTokens')).toContain('whole number');
    expect(errorFor('temperature')).toBe('');
    expect(text('save-status')).toBe('Not saved. Fix the problems above.');
    expect(await deps.getSettings()).toEqual(SAVED);
  });

  it('tests the connection with the form values and shows the reply and time', async () => {
    const client = fakeClient();
    const page = await initOptionsPage(document, fakeDeps(client));

    $<HTMLSelectElement>('model').value = 'llama3.2:3b';
    await page.testConnection();

    expect(client.chat).toHaveBeenCalledWith([{ role: 'user', content: TEST_PROMPT }], {
      model: 'llama3.2:3b',
      temperature: 0.4,
      maxResponseTokens: 32,
      keepAliveMinutes: 30,
    });
    expect(text('test-status')).toBe('Reply from llama3.2:3b in 250 ms: "OK"');
    expect($<HTMLButtonElement>('test-connection').disabled).toBe(false);
  });

  it('shows a friendly message and fix when the test fails', async () => {
    const chat = async () => {
      throw new LlmError('model-not-found', 'Model "qwen2.5-coder:7b" is not installed.');
    };
    const page = await initOptionsPage(document, fakeDeps(fakeClient({ chat })));

    await page.testConnection();

    expect(text('test-status')).toBe(
      'Test failed. The model "qwen2.5-coder:7b" is not installed. ' +
        'Run ollama pull qwen2.5-coder:7b, then click Refresh.',
    );
    expect($('test-status').querySelector('.fix code')?.textContent).toBe(
      'ollama pull qwen2.5-coder:7b',
    );
  });

  it('uses the platform for the OLLAMA_ORIGINS fix', async () => {
    const chat = async () => {
      throw new LlmError('origin-blocked', 'The server refused this extension (Forbidden).');
    };
    const deps = { ...fakeDeps(fakeClient({ chat })), platform: 'windows' as const };
    const page = await initOptionsPage(document, deps);

    await page.testConnection();

    expect(text('test-status')).toContain('Ollama blocked the request from this extension.');
    expect($('test-status').querySelector('.fix code')?.textContent).toBe(
      'setx OLLAMA_ORIGINS "chrome-extension://*"',
    );
  });

  it('asks for a model before testing', async () => {
    const client = fakeClient();
    const page = await initOptionsPage(document, fakeDeps(client, { ...DEFAULT_SETTINGS }));

    await page.testConnection();

    expect(text('test-status')).toBe('Choose a model first.');
    expect(client.chat).not.toHaveBeenCalled();
  });
});

describe('options page privacy note (PR 7.4)', () => {
  const doc = new DOMParser().parseFromString(html, 'text/html');

  it('says code stays on this computer and links to PRIVACY.md', () => {
    const section = doc.querySelector<HTMLElement>('#privacy')!;
    expect(section.getAttribute('aria-labelledby')).toBe('privacy-title');
    expect(section.textContent).toContain('Your code stays on this computer');
    // The one exception, and how to tell (PR 12.4).
    expect(section.textContent).toMatch(
      /code you click and your chat questions are sent to\s+Anthropic/,
    );
    expect(section.textContent).toContain('every answer says "sent to Anthropic"');
    expect(section.textContent).toContain('sends nothing anywhere else');
    const link = section.querySelector<HTMLAnchorElement>('a')!;
    expect(link.getAttribute('href')).toMatch(/\/PRIVACY\.md$/);
    // Opens in a new tab without giving that page access to this one.
    expect(link.target).toBe('_blank');
    expect(link.rel).toContain('noopener');
  });

  it('is outside the form, so it is not a setting', () => {
    expect(doc.querySelector('#settings-form #privacy')).toBeNull();
  });
});

describe('options page Speed section (PR 8.6)', () => {
  const GB = 1_000_000_000;
  const rows = () =>
    [...$<HTMLTableElement>('speed-results').tBodies[0]!.rows].map((r) =>
      [...r.cells].map((c) => c.textContent),
    );

  // Each model answers after `ms` on the page's clock.
  function timedClient(times: Record<string, number>, overrides: Partial<LlmClient> = {}) {
    let t = 0;
    const client = fakeClient({
      listModels: vi.fn(async () => Object.keys(times).map((name) => ({ name }))),
      chat: vi.fn(async (_messages, options) => {
        t += times[options.model]!;
        return {
          content: 'ok',
          model: options.model,
          timings: { answerTokens: 100, answerMs: 2000 },
        };
      }),
      ...overrides,
    });
    return { client, now: () => t };
  }

  it('says the picked model runs fully on the GPU', async () => {
    const client = fakeClient({
      runningModels: vi.fn(async () => [
        { name: 'qwen2.5-coder:7b', sizeBytes: 5 * GB, vramBytes: 5 * GB },
      ]),
    });
    await initOptionsPage(document, fakeDeps(client));
    expect(text('gpu-status')).toBe('Runs on: 100% GPU. qwen2.5-coder:7b runs fully on the GPU.');
    expect($('gpu-status').className).toBe('gpu-ok');
  });

  it('warns when the picked model is partly on the CPU, with a fix', async () => {
    const client = fakeClient({
      runningModels: vi.fn(async () => [
        { name: 'qwen2.5-coder:7b', sizeBytes: 6 * GB, vramBytes: 3 * GB },
      ]),
    });
    await initOptionsPage(document, fakeDeps(client));
    expect(text('gpu-status')).toContain('Runs on: 50%/50% CPU/GPU.');
    expect($('gpu-status').className).toBe('gpu-warn');
    expect($('gpu-status').querySelector('.fix code')?.textContent).toBe('q4_K_M');
  });

  it('says when the picked model is not loaded, and checks again when the model changes', async () => {
    const runningModels = vi.fn(async () => [
      { name: 'llama3.2:3b', sizeBytes: 2 * GB, vramBytes: 0 },
    ]);
    await initOptionsPage(document, fakeDeps(fakeClient({ runningModels })));
    expect(text('gpu-status')).toContain('qwen2.5-coder:7b is not loaded right now');

    $<HTMLSelectElement>('model').value = 'llama3.2:3b';
    $('model').dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(text('gpu-status')).toContain('Runs on: 100% CPU.'));
  });

  it('shows nothing about the GPU when Ollama cannot be reached', async () => {
    const client = fakeClient({
      runningModels: vi.fn(async () => {
        throw new LlmError('connection', 'down');
      }),
    });
    await initOptionsPage(document, fakeDeps(client));
    expect(text('gpu-status')).toBe('');
  });

  it('times each coding model, fastest first, and marks the fastest under 2 s', async () => {
    const { client, now } = timedClient({
      'qwen2.5-coder:7b': 14_000,
      'qwen2.5-coder:3b': 1_500,
      'llama3.2:3b': 1_000,
    });
    const deps = { ...fakeDeps(client), now };
    const page = await initOptionsPage(document, deps);
    expect($('speed-results').hidden).toBe(true);

    await page.speedTest();

    // llama3.2 is not a coding model, so it is not timed.
    expect(rows()).toEqual([
      ['qwen2.5-coder:3bFastest under 2 s', '1.5 s', '50.0', '–', '–', 'Use this model'],
      ['qwen2.5-coder:7b', '14.0 s', '50.0', '–', '–', 'In use'],
    ]);
    expect($('speed-results').hidden).toBe(false);
    expect($('speed-results').querySelector('tr.pick')?.textContent).toContain('qwen2.5-coder:3b');
    expect(text('speed-status')).toBe('Fastest under 2 seconds: qwen2.5-coder:3b (1.5 s).');
  });

  it('switches and saves the model with Use this model', async () => {
    const { client, now } = timedClient({ 'qwen2.5-coder:7b': 14_000, 'qwen2.5-coder:3b': 4_200 });
    const deps = { ...fakeDeps(client), now };
    const page = await initOptionsPage(document, deps);
    await page.speedTest();
    // An unsaved change elsewhere in the form is not saved with it.
    $<HTMLInputElement>('maxResponseTokens').value = '999';

    $('speed-results').querySelector<HTMLButtonElement>('button')!.click();

    await vi.waitFor(() => expect(text('speed-status')).toBe('Now using qwen2.5-coder:3b. Saved.'));
    expect(deps.saveSettings).toHaveBeenCalledWith({ model: 'qwen2.5-coder:3b' });
    expect(await deps.getSettings()).toMatchObject({
      model: 'qwen2.5-coder:3b',
      maxResponseTokens: 512,
    });
    expect($<HTMLSelectElement>('model').value).toBe('qwen2.5-coder:3b');
    expect(rows().map((r) => r[5])).toEqual(['In use', 'Use this model']);
    // Loaded again (the test unloaded it), the way the warm-up loads a model.
    await vi.waitFor(() =>
      expect(client.loadModel).toHaveBeenLastCalledWith('qwen2.5-coder:3b', {
        keepAliveMinutes: 30,
        contextTokens: 2048,
      }),
    );
  });

  it('runs the test with the Context size in the form (automatic is 2048)', async () => {
    const { client, now } = timedClient({ 'qwen2.5-coder:7b': 1_000 });
    const page = await initOptionsPage(document, { ...fakeDeps(client), now });
    await page.speedTest();
    expect(client.chat).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ contextTokens: 2048 }),
    );

    $<HTMLInputElement>('contextTokens').value = '8192';
    await page.speedTest();
    expect(client.loadModel).toHaveBeenLastCalledWith(
      'qwen2.5-coder:7b',
      expect.objectContaining({ contextTokens: 8192 }),
    );
    expect(client.chat).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ contextTokens: 8192 }),
    );
  });

  it('does not run with a bad Context size', async () => {
    const { client, now } = timedClient({ 'qwen2.5-coder:7b': 1_000 });
    const page = await initOptionsPage(document, { ...fakeDeps(client), now });
    $<HTMLInputElement>('contextTokens').value = '100';
    await page.speedTest();
    expect(errorFor('contextTokens')).not.toBe('');
    expect(text('speed-status')).toBe('Fix the problems above, then try again.');
    expect(client.chat).not.toHaveBeenCalled();
  });

  it('says so when no model answers in under 2 seconds, and suggests a small model', async () => {
    const { client, now } = timedClient({ 'qwen2.5-coder:7b': 2_000 });
    const page = await initOptionsPage(document, { ...fakeDeps(client), now });
    await page.speedTest();
    expect($('speed-results').querySelector('.badge')).toBeNull();
    expect(text('speed-status')).toBe(
      'No model answered in under 2 seconds; the fastest was qwen2.5-coder:7b at 2.0 s. ' +
        'A small coding model is much faster: run ollama pull qwen2.5-coder:1.5b ' +
        '(or ollama pull qwen2.5-coder:0.5b on a slow CPU), then run the Speed test again.',
    );
    expect([...$('speed-status').querySelectorAll('code')].map((c) => c.textContent)).toEqual([
      'ollama pull qwen2.5-coder:1.5b',
      'ollama pull qwen2.5-coder:0.5b',
    ]);
  });

  it('suggests a small model when every model fails, keeping the reasons in the table', async () => {
    const { client, now } = timedClient({ 'qwen2.5-coder:7b': 1, 'codellama:7b': 1 });
    vi.mocked(client.loadModel).mockRejectedValue(new LlmError('http', 'out of memory'));
    const page = await initOptionsPage(document, { ...fakeDeps(client), now });
    await page.speedTest();
    expect(rows().map((r) => r[1])).toEqual(['Failed: out of memory', 'Failed: out of memory']);
    expect(text('speed-status')).toBe(
      'No model answered. See the table for why. ' +
        'A small coding model is much faster: run ollama pull qwen2.5-coder:1.5b ' +
        '(or ollama pull qwen2.5-coder:0.5b on a slow CPU), then run the Speed test again.',
    );
    expect([...$('speed-status').querySelectorAll('code')].map((c) => c.textContent)).toEqual([
      'ollama pull qwen2.5-coder:1.5b',
      'ollama pull qwen2.5-coder:0.5b',
    ]);
  });

  it('suggests the GPU when every model fails and both small models were tried', async () => {
    const { client, now } = timedClient({ 'qwen2.5-coder:1.5b': 1, 'qwen2.5-coder:0.5b': 1 });
    vi.mocked(client.loadModel).mockRejectedValue(new LlmError('http', 'out of memory'));
    const page = await initOptionsPage(document, { ...fakeDeps(client), now });
    await page.speedTest();
    expect(text('speed-status')).toBe(
      'No model answered. See the table for why. A model fully on the GPU would be faster.',
    );
  });

  it('suggests only the smaller model once the small one has been timed', async () => {
    const { client, now } = timedClient({
      'qwen2.5-coder:7b': 14_000,
      'qwen2.5-coder:1.5b': 2_500,
    });
    const page = await initOptionsPage(document, { ...fakeDeps(client), now });
    await page.speedTest();
    expect(text('speed-status')).toContain(
      'the fastest was qwen2.5-coder:1.5b at 2.5 s. Try an even smaller one: ' +
        'run ollama pull qwen2.5-coder:0.5b, then run the Speed test again.',
    );
    expect([...$('speed-status').querySelectorAll('code')].map((c) => c.textContent)).toEqual([
      'ollama pull qwen2.5-coder:0.5b',
    ]);
  });

  it('suggests the GPU once both small models have been timed', async () => {
    const { client, now } = timedClient({
      'qwen2.5-coder:1.5b': 2_500,
      'qwen2.5-coder:0.5b': 2_100,
    });
    const page = await initOptionsPage(document, { ...fakeDeps(client), now });
    await page.speedTest();
    expect(text('speed-status')).toBe(
      'No model answered in under 2 seconds; the fastest was qwen2.5-coder:0.5b at 2.1 s. ' +
        'A model fully on the GPU would be faster.',
    );
    expect($('speed-status').querySelector('code')).toBeNull();
  });

  it('says when the picked model is a reasoning model and none made 2 seconds', async () => {
    const { client, now } = timedClient(
      { 'deepseek-r1:7b': 9_000, 'qwen2.5-coder:7b': 6_000 },
      {
        modelContext: vi.fn(async (model: string) =>
          model.startsWith('deepseek-r1') ? { capabilities: ['completion', 'thinking'] } : {},
        ),
      },
    );
    const page = await initOptionsPage(document, {
      ...fakeDeps(client, { ...SAVED, model: 'deepseek-r1:7b' }),
      now,
    });
    await vi.waitFor(() => expect(text('thinking-status')).toContain('is a reasoning model'));
    await page.speedTest();
    expect(text('speed-status')).toContain(
      'deepseek-r1:7b, the model picked above, is a reasoning model: even with thinking off ' +
        'it is bigger and slower than a small coding model.',
    );
  });

  it('does not call a model that is not a reasoning model one', async () => {
    const { client, now } = timedClient({ 'qwen2.5-coder:7b': 6_000 });
    const page = await initOptionsPage(document, { ...fakeDeps(client), now });
    await page.speedTest();
    expect(text('speed-status')).not.toContain('reasoning');
  });

  it('shows where each model ran and why a model failed', async () => {
    const { client, now } = timedClient(
      { 'qwen2.5-coder:7b': 1_200, 'codellama:7b': 1 },
      {
        runningModels: vi.fn(async () => [
          { name: 'qwen2.5-coder:7b', sizeBytes: 6 * GB, vramBytes: 3 * GB },
        ]),
      },
    );
    vi.mocked(client.loadModel).mockImplementation(async (model) => {
      if (model === 'codellama:7b') throw new LlmError('http', 'out of memory');
    });
    const page = await initOptionsPage(document, { ...fakeDeps(client), now });
    await page.speedTest();
    expect(rows()).toEqual([
      ['qwen2.5-coder:7bFastest under 2 s', '1.2 s', '50.0', '50%/50% CPU/GPU', '–', 'In use'],
      ['codellama:7b', 'Failed: out of memory', '–', ''],
    ]);
  });

  it('stops the test with the Stop button, marking no model as fastest', async () => {
    const { client, now } = timedClient({ 'qwen2.5-coder:7b': 1, 'qwen2.5-coder:3b': 1 });
    let started: () => void = () => {};
    const waiting = new Promise<void>((r) => (started = r));
    // The 3b model answers; the 7b one (the picked model, so timed last) hangs.
    vi.mocked(client.chat).mockImplementation((_messages, options) =>
      options.model === 'qwen2.5-coder:3b'
        ? Promise.resolve({ content: 'ok', model: options.model })
        : new Promise((_resolve, reject) => {
            started();
            options.signal?.addEventListener('abort', () =>
              reject(new LlmError('aborted', 'cancelled')),
            );
          }),
    );
    const page = await initOptionsPage(document, { ...fakeDeps(client), now });

    const running = page.speedTest();
    await waiting;
    expect($<HTMLButtonElement>('speed-test').disabled).toBe(true);
    expect($('speed-stop').hidden).toBe(false);
    expect(text('speed-status')).toBe('Timing qwen2.5-coder:7b (2 of 2)…');
    // Not marked while the test is still running.
    expect(rows()).toEqual([['qwen2.5-coder:3b', '0.0 s', '–', '–', '–', 'Use this model']]);
    $('speed-stop').click();
    await running;

    expect(text('speed-status')).toBe('Stopped.');
    expect(rows()).toEqual([
      ['qwen2.5-coder:3b', '0.0 s', '–', '–', '–', 'Use this model'],
      ['qwen2.5-coder:7b', 'Stopped', '–', ''],
    ]);
    expect($('speed-results').querySelector('.badge')).toBeNull();
    expect($<HTMLButtonElement>('speed-test').disabled).toBe(false);
    expect($('speed-stop').hidden).toBe(true);
  });

  describe('Liked column (PR 11.12)', () => {
    let n = 0;
    // `up` 👍 and `down` 👎 for `model`, of one kind.
    const rate = (model: string, up: number, down: number, kind: Rating['kind'] = 'click') =>
      [...Array(up + down)].map((_, i): Rating => ({
        id: `r${n++}`,
        rating: i < up ? 'up' : 'down',
        model,
        kind,
        length: 200,
        elapsedMs: 1500,
        ratedAt: 1_000 + n,
      }));
    const liked = () =>
      [...$<HTMLTableElement>('speed-results').tBodies[0]!.rows].map((r) => {
        const td = r.querySelector<HTMLTableCellElement>('td.liked')!;
        return [
          r.cells[0]!.textContent,
          td.firstChild?.textContent,
          // One line per kind, joined here to compare.
          [...td.querySelectorAll('.kind')].map((k) => k.textContent).join(' · ') || undefined,
        ];
      });

    it('has a Liked column before the action', () => {
      // The columns Ollama shows; First word is Claude's (PR 12.6).
      const head = [...$<HTMLTableElement>('speed-results').tHead!.rows[0]!.cells]
        .filter((c) => !c.hasAttribute('data-claude-only'))
        .map((c) => c.textContent?.trim());
      expect(head.slice(4, 5)).toEqual(['Liked']);
    });

    it('shows the share of 👍 for each model, by kind, and – under 10 ratings', async () => {
      const { client, now } = timedClient({ 'qwen2.5-coder:7b': 3_000, 'qwen2.5-coder:3b': 1_500 });
      const ratings = [
        ...rate('qwen2.5-coder:7b', 7, 1, 'click'),
        ...rate('qwen2.5-coder:7b', 1, 1, 'hover'),
        ...rate('qwen2.5-coder:7b', 2, 2, 'hunk'),
        ...rate('qwen2.5-coder:3b', 2, 2, 'click'),
        // Another model's ratings are not counted.
        ...rate('llama3.2:3b', 9, 0),
      ];
      const page = await initOptionsPage(document, {
        ...fakeDeps(client, SAVED, [], ratings),
        now,
      });
      await page.speedTest();
      expect(liked()).toEqual([
        ['qwen2.5-coder:3bFastest under 2 s', '– (4)', 'Line – (4)'],
        ['qwen2.5-coder:7b', '71% (14)', 'Line 80% (10) · Whole hunk – (4)'],
      ]);
      const cells = $('speed-results').querySelectorAll<HTMLElement>('td.liked');
      expect(cells[0]!.title).toBe('2 of 4 rated answers liked. The share shows from 10 ratings.');
      expect(cells[1]!.title).toBe('10 of 14 rated answers liked.');
    });

    it('matches a model saved without a tag, and says when a model has no ratings', async () => {
      const { client, now } = timedClient({
        'qwen2.5-coder:latest': 1_000,
        'qwen2.5-coder:3b': 2_500,
      });
      const page = await initOptionsPage(document, {
        ...fakeDeps(client, SAVED, [], rate('qwen2.5-coder', 10, 0)),
        now,
      });
      await page.speedTest();
      expect(liked()).toEqual([
        ['qwen2.5-coder:latestFastest under 2 s', '100% (10)', 'Line 100% (10)'],
        ['qwen2.5-coder:3b', '–', undefined],
      ]);
      expect($('speed-results').querySelectorAll<HTMLElement>('td.liked')[1]!.title).toBe(
        'No answers from qwen2.5-coder:3b have been rated yet.',
      );
    });

    it('reads the ratings again for each Speed test, and empties the column on Clear ratings', async () => {
      const { client, now } = timedClient({ 'qwen2.5-coder:7b': 1_000 });
      const deps = { ...fakeDeps(client), now };
      const page = await initOptionsPage(document, deps);
      await page.speedTest();
      expect(liked()).toEqual([['qwen2.5-coder:7bFastest under 2 s', '–', undefined]]);

      deps.loadRatings.mockResolvedValue(rate('qwen2.5-coder:7b', 9, 3));
      await page.speedTest();
      await vi.waitFor(() =>
        expect(liked()).toEqual([
          ['qwen2.5-coder:7bFastest under 2 s', '75% (12)', 'Line 75% (12)'],
        ]),
      );

      await page.clearRatings();
      expect(liked()).toEqual([['qwen2.5-coder:7bFastest under 2 s', '–', undefined]]);
    });

    it('does not put cleared ratings back when an older read finishes late (review on #81)', async () => {
      const { client, now } = timedClient({ 'qwen2.5-coder:7b': 1_000 });
      const deps = { ...fakeDeps(client), now };
      const page = await initOptionsPage(document, deps);
      let finish!: (list: Rating[]) => void;
      deps.loadRatings.mockImplementationOnce(() => new Promise((r) => (finish = r)));
      await page.speedTest();

      await page.clearRatings();
      finish(rate('qwen2.5-coder:7b', 9, 3));
      await new Promise((r) => setTimeout(r, 0));
      expect(liked()).toEqual([['qwen2.5-coder:7bFastest under 2 s', '–', undefined]]);
    });

    it('keeps the newest read when an older one finishes after it', async () => {
      const { client, now } = timedClient({ 'qwen2.5-coder:7b': 1_000 });
      const deps = { ...fakeDeps(client), now };
      const page = await initOptionsPage(document, deps);
      let finishOld!: (list: Rating[]) => void;
      deps.loadRatings
        .mockImplementationOnce(() => new Promise((r) => (finishOld = r)))
        .mockResolvedValueOnce(rate('qwen2.5-coder:7b', 10, 0));
      await page.speedTest();
      await page.speedTest();
      await vi.waitFor(() => expect(liked()[0]![1]).toBe('100% (10)'));
      finishOld(rate('qwen2.5-coder:7b', 0, 10));
      await new Promise((r) => setTimeout(r, 0));
      expect(liked()[0]![1]).toBe('100% (10)');
    });

    it('keeps the table when the ratings cannot be read', async () => {
      const { client, now } = timedClient({ 'qwen2.5-coder:7b': 1_000 });
      const deps = { ...fakeDeps(client), now };
      deps.loadRatings.mockRejectedValue(new Error('storage broke'));
      const page = await initOptionsPage(document, deps);
      await page.speedTest();
      expect(liked()).toEqual([['qwen2.5-coder:7bFastest under 2 s', '–', undefined]]);
    });
  });

  it('says how to get a model when none is installed', async () => {
    const client = fakeClient({ listModels: vi.fn(async () => []) });
    const page = await initOptionsPage(document, fakeDeps(client));
    await page.speedTest();
    expect(text('speed-status')).toBe(
      'No models installed. Run ollama pull qwen2.5-coder:1.5b, then try again.',
    );
    expect($('speed-status').querySelector('code')?.textContent).toBe(
      'ollama pull qwen2.5-coder:1.5b',
    );
    expect(client.chat).not.toHaveBeenCalled();
  });

  it('explains a server that is down', async () => {
    const client = fakeClient();
    const page = await initOptionsPage(document, fakeDeps(client));
    vi.mocked(client.listModels).mockRejectedValue(new LlmError('connection', 'down'));
    await page.speedTest();
    expect(text('speed-status')).toContain('Could not list models.');
    expect(client.chat).not.toHaveBeenCalled();
  });
});

describe('options page Make Ollama faster (PR 11.7)', () => {
  const rows = () =>
    [...$<HTMLTableElement>('measure-results').tBodies[0]!.rows].map((r) =>
      [...r.cells].map((c) => c.textContent),
    );
  const commands = () =>
    [...document.querySelectorAll('#faster-tips pre')].map((c) => c.textContent);

  // The picked model answers after each of `times` in turn, on the page's clock.
  function timedClient(times: number[], overrides: Partial<LlmClient> = {}) {
    let t = 0;
    const client = fakeClient({
      chat: vi.fn(async (_messages, options) => {
        t += times.shift()!;
        return {
          content: 'ok',
          model: options.model,
          timings: { answerTokens: 100, answerMs: 2000 },
        };
      }),
      ...overrides,
    });
    return { client, now: () => t };
  }

  it('lists each setting with what it does and the Command Prompt line on Windows', async () => {
    await initOptionsPage(document, { ...fakeDeps(fakeClient()), platform: 'windows' });

    expect(text('faster-title')).toBe('Make Ollama faster');
    expect(text('faster-shell')).toBe('In Command Prompt, run:');
    expect(commands()).toEqual(['setx OLLAMA_FLASH_ATTENTION 1', 'setx OLLAMA_KV_CACHE_TYPE q8_0']);
    const tips = [...document.querySelectorAll('#faster-tips li')].map((li) => li.textContent);
    expect(tips[0]).toContain('flash attention');
    expect(tips[1]).toContain('Works only with OLLAMA_FLASH_ATTENTION set to 1');
    expect(text('faster-restart')).toContain('quit Ollama from its icon in the system tray');
  });

  it('gives the commands for macOS and Linux', async () => {
    await initOptionsPage(document, { ...fakeDeps(fakeClient()), platform: 'mac' });
    expect(commands()[0]).toBe('launchctl setenv OLLAMA_FLASH_ATTENTION 1');
    expect(text('faster-restart')).toContain('menu bar');

    document.documentElement.innerHTML = html;
    await initOptionsPage(document, fakeDeps(fakeClient()));
    expect(text('faster-shell')).toContain('sudo systemctl edit ollama.service');
    expect(commands()[1]).toBe('Environment="OLLAMA_KV_CACHE_TYPE=q8_0"');
    expect($('faster-restart').querySelector('code')?.textContent).toBe(
      'sudo systemctl restart ollama',
    );
  });

  it('is outside the form, so it is not a setting', () => {
    expect($('settings-form').contains($('faster'))).toBe(false);
  });

  it('times only the picked model with Measure, saves the result and shows it', async () => {
    const { client, now } = timedClient([3_200]);
    const deps = { ...fakeDeps(client), now, clock: () => Date.UTC(2026, 10, 5, 14, 3) };
    const page = await initOptionsPage(document, deps);
    expect($('measure-results').hidden).toBe(true);

    await page.measure();

    expect(client.chat).toHaveBeenCalledTimes(1);
    expect(vi.mocked(client.chat).mock.calls[0]![1].model).toBe('qwen2.5-coder:7b');
    // The picked model stays loaded, as it does after the Speed test.
    expect(vi.mocked(client.chat).mock.calls[0]![1].keepAliveMinutes).toBe(30);
    expect(deps.saveMeasurement).toHaveBeenCalledWith({
      model: 'qwen2.5-coder:7b',
      totalMs: 3_200,
      tokensPerSecond: 50,
      at: Date.UTC(2026, 10, 5, 14, 3),
    });
    expect(text('measure-status')).toBe('Measured qwen2.5-coder:7b. Saved.');
    expect($('measure-results').hidden).toBe(false);
    const [row] = rows();
    expect(row![0]).toBe('Measured');
    expect(row!.slice(2)).toEqual(['3.2 s', '50.0', '–']);
    expect(text('measure-compare')).toBe('');
  });

  it('shows the second result next to the previous one, with how much faster it is', async () => {
    const { client, now } = timedClient([3_200, 2_400]);
    const page = await initOptionsPage(document, { ...fakeDeps(client), now });

    await page.measure();
    await page.measure();

    expect(rows().map((r) => [r[0], r[2]])).toEqual([
      ['Before', '3.2 s'],
      ['Latest', '2.4 s'],
    ]);
    expect(text('measure-compare')).toBe('0.8 s faster than before (25% less time).');
    expect($('measure-compare').className).toBe('faster');
  });

  it('shows the saved results when the page opens, and those of the model picked', async () => {
    const kept: Measurement[] = [
      { model: 'qwen2.5-coder:7b', totalMs: 4_000, at: 1 },
      { model: 'qwen2.5-coder:7b', totalMs: 5_000, at: 2, processor: '100% CPU' },
      { model: 'llama3.2:3b', totalMs: 1_000, at: 3 },
    ];
    await initOptionsPage(document, fakeDeps(fakeClient(), SAVED, kept));
    expect(rows().map((r) => [r[0], r[2], r[4]])).toEqual([
      ['Before', '4.0 s', '–'],
      ['Latest', '5.0 s', '100% CPU'],
    ]);
    expect(text('measure-compare')).toBe('1.0 s slower than before (25% more time).');

    $<HTMLSelectElement>('model').value = 'llama3.2:3b';
    $('model').dispatchEvent(new Event('change'));
    expect(rows().map((r) => [r[0], r[2]])).toEqual([['Measured', '1.0 s']]);
    expect(text('measure-compare')).toBe('');
  });

  it('shows the results of the model picked with Use this model (review on #76)', async () => {
    const kept: Measurement[] = [
      { model: 'qwen2.5-coder:7b', totalMs: 9_000, at: 1 },
      { model: 'qwen2.5-coder:7b', totalMs: 8_000, at: 2 },
      { model: 'qwen2.5-coder:3b', totalMs: 3_000, at: 3 },
    ];
    let t = 0;
    const times: Record<string, number> = { 'qwen2.5-coder:7b': 8_000, 'qwen2.5-coder:3b': 3_000 };
    const client = fakeClient({
      listModels: vi.fn(async () => Object.keys(times).map((name) => ({ name }))),
      chat: vi.fn(async (_messages, options) => {
        t += times[options.model]!;
        return { content: 'ok', model: options.model };
      }),
    });
    const page = await initOptionsPage(document, {
      ...fakeDeps(client, SAVED, kept),
      now: () => t,
    });
    expect(rows().map((r) => r[0])).toEqual(['Before', 'Latest']);
    await page.speedTest();

    [...$('speed-results').querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.textContent === 'Use this model')!
      .click();

    await vi.waitFor(() => expect($<HTMLSelectElement>('model').value).toBe('qwen2.5-coder:3b'));
    expect(rows().map((r) => [r[0], r[2]])).toEqual([['Measured', '3.0 s']]);
    expect(text('measure-compare')).toBe('');
  });

  it('saves nothing when the model fails, and says why', async () => {
    const chat = vi.fn(async () => {
      throw new LlmError('http', 'model requires more system memory');
    });
    const deps = fakeDeps(fakeClient({ chat }));
    const page = await initOptionsPage(document, deps);

    await page.measure();

    expect(deps.saveMeasurement).not.toHaveBeenCalled();
    expect(text('measure-status')).toBe(
      'Could not time qwen2.5-coder:7b: model requires more system memory',
    );
    expect($('measure-results').hidden).toBe(true);
  });

  it('asks for a model before measuring', async () => {
    const client = fakeClient();
    const page = await initOptionsPage(document, fakeDeps(client, { ...SAVED, model: '' }));
    await page.measure();
    expect(text('measure-status')).toBe('Choose a model first.');
    expect(client.chat).not.toHaveBeenCalled();
  });

  it('shows the result even when saving it fails', async () => {
    const { client, now } = timedClient([3_000]);
    const deps = {
      ...fakeDeps(client),
      now,
      saveMeasurement: vi.fn(async () => {
        throw new Error('quota');
      }),
    };
    const page = await initOptionsPage(document, deps);
    await page.measure();
    expect(text('measure-status')).toBe('Measured qwen2.5-coder:7b, but could not save it: quota');
    expect(rows()).toHaveLength(1);
  });

  it('does not measure while the Speed test runs', async () => {
    let finish!: () => void;
    const chat = vi.fn(
      (_messages: unknown, options: { model: string }) =>
        new Promise<{ content: string; model: string }>((resolve) => {
          finish = () => resolve({ content: 'ok', model: options.model });
        }),
    );
    const client = fakeClient({
      listModels: vi.fn(async () => [{ name: 'qwen2.5-coder:7b' }]),
      chat,
    });
    const page = await initOptionsPage(document, fakeDeps(client));

    const running = page.speedTest();
    await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(1));
    expect($<HTMLButtonElement>('measure').disabled).toBe(true);
    await page.measure();
    expect(chat).toHaveBeenCalledTimes(1);

    finish();
    await running;
    expect($<HTMLButtonElement>('measure').disabled).toBe(false);
  });
});

describe('Keyboard shortcuts (PR 11.9)', () => {
  const flush = () => new Promise((done) => setTimeout(done, 0));
  beforeEach(() => {
    document.documentElement.innerHTML = html;
  });

  function setup(commands: CommandInfo[] | (() => Promise<CommandInfo[]>)) {
    const deps = {
      getAll: vi.fn(typeof commands === 'function' ? commands : async () => commands),
      openTab: vi.fn(async () => {}),
    };
    const shortcuts = initShortcuts(document, deps);
    const keyOf = (name: string) =>
      document.querySelector<HTMLElement>(`#shortcut-list dd[data-command="${name}"]`)!;
    return { deps, shortcuts, keyOf };
  }

  it('shows the key of each command, and Not set for one with none', async () => {
    const { keyOf } = setup([
      { name: 'explain', description: 'Explain', shortcut: 'Alt+E' },
      { name: 'open-chat', description: 'Open chat', shortcut: '' },
    ]);
    await flush();
    const terms = [...document.querySelectorAll('#shortcut-list dt')].map((dt) => dt.textContent);
    expect(terms).toEqual(SHORTCUT_ROWS.map((row) => row.label));
    expect(keyOf('explain').querySelector('kbd')!.textContent).toBe('Alt+E');
    expect(keyOf('open-chat').textContent).toBe(NOT_SET);
    expect(document.getElementById('shortcut-note')!.hidden).toBe(true);
  });

  it('says how to set Explain when Chrome could not give it Ctrl+Shift+E', async () => {
    setup([{ name: 'explain', shortcut: '' }, { name: 'open-chat' }]);
    await flush();
    const note = document.getElementById('shortcut-note')!;
    expect(note.hidden).toBe(false);
    expect(note.textContent).toBe(EXPLAIN_NOT_SET_NOTE);
    expect(note.textContent).toContain('Alt+E');
  });

  it('opens Chrome’s shortcuts page from Change shortcuts', () => {
    const { deps } = setup([]);
    document.getElementById('change-shortcuts')!.click();
    expect(deps.openTab).toHaveBeenCalledWith(SHORTCUTS_URL);
    expect(SHORTCUTS_URL).toBe('chrome://extensions/shortcuts');
  });

  it('reads the keys again when the page comes back into view', async () => {
    let key = 'Alt+E';
    const { keyOf, deps } = setup(async () => [{ name: 'explain', shortcut: key }]);
    await flush();
    key = 'Ctrl+Shift+Y';
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect(deps.getAll).toHaveBeenCalledTimes(2);
    expect(keyOf('explain').textContent).toBe('Ctrl+Shift+Y');
  });

  it('shows Unknown, and no note, when Chrome does not answer', async () => {
    const { keyOf } = setup(async () => Promise.reject(new Error('no commands')));
    await flush();
    expect(keyOf('explain').textContent).toBe('Unknown');
    expect(document.getElementById('shortcut-note')!.hidden).toBe(true);
  });

  it('mentions the right-click menu item', () => {
    expect(document.getElementById('shortcuts')!.textContent).toContain(
      'Explain with PR Explainer',
    );
  });
});

describe('options page Model server (PR 11.13)', () => {
  const builtIn = (
    state: BuiltInAvailability,
    download = vi.fn<(onProgress: (loaded: number) => void) => Promise<void>>(async () => {}),
  ) => ({
    availability: vi.fn(async () => state),
    download,
  });
  const panel = () => $('builtin-panel');
  const download = () => $<HTMLButtonElement>('builtin-download');

  it('is Ollama by default, with the built-in model hidden and not asked about', async () => {
    const deps = { ...fakeDeps(fakeClient()), builtIn: builtIn('available') };
    await initOptionsPage(document, deps);
    expect($<HTMLSelectElement>('modelServer').value).toBe('ollama');
    expect(panel().hidden).toBe(true);
    expect(deps.builtIn.availability).not.toHaveBeenCalled();
  });

  it.each([
    ['available', 'is ready on this computer', false],
    ['downloadable', 'not downloaded yet', true],
    ['downloading', 'still downloading', true],
    ['unavailable', 'cannot run on this computer', false],
  ] as const)('says when it is %s', async (state, says, offersDownload) => {
    const deps = {
      ...fakeDeps(fakeClient(), { ...SAVED, modelServer: 'chrome' }),
      builtIn: builtIn(state),
    };
    await initOptionsPage(document, deps);
    expect(panel().hidden).toBe(false);
    expect(panel().dataset.state).toBe(state);
    expect(text('builtin-status')).toContain(says);
    expect(download().hidden).toBe(!offersDownload);
  });

  it('does not ask Ollama with Chrome built-in, so a computer without Ollama shows no Ollama errors (review on #82)', async () => {
    const down = fakeClient({
      listModels: vi.fn(async () => {
        throw new LlmError('connection', 'fetch failed');
      }),
    });
    const deps = {
      ...fakeDeps(down, { ...SAVED, modelServer: 'chrome' }),
      builtIn: builtIn('available'),
    };
    const page = await initOptionsPage(document, deps);
    expect(down.listModels).not.toHaveBeenCalled();
    expect(text('models-status')).toBe('');
    expect(text('gpu-status')).toBe('');
    expect(text('builtin-status')).toContain('is ready on this computer');
    // The Ollama controls keep the saved model, and saving works.
    expect($<HTMLSelectElement>('model').value).toBe(SAVED.model);
    await page.save();
    expect(text('save-status')).toBe('Saved.');
  });

  it('clears the Ollama lines when Chrome built-in is picked, and asks Ollama again when it is picked back (review on #82)', async () => {
    const down = fakeClient({
      listModels: vi.fn(async () => {
        throw new LlmError('connection', 'fetch failed');
      }),
    });
    const deps = { ...fakeDeps(down), builtIn: builtIn('available') };
    await initOptionsPage(document, deps);
    expect(text('models-status')).toContain('Could not load models.');
    const select = $<HTMLSelectElement>('modelServer');
    select.value = 'chrome';
    select.dispatchEvent(new Event('change'));
    expect(text('models-status')).toBe('');
    await vi.waitFor(() => expect(panel().dataset.state).toBe('available'));
    expect(down.listModels).toHaveBeenCalledTimes(1);
    select.value = 'ollama';
    select.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(text('models-status')).toContain('Could not load models.'));
    expect(down.listModels).toHaveBeenCalledTimes(2);
  });

  it('keeps a slow Ollama answer from showing after Chrome built-in is picked (review on #82)', async () => {
    let answer!: (models: { name: string }[]) => void;
    const slow = fakeClient({
      listModels: vi.fn(() => new Promise<{ name: string }[]>((resolve) => (answer = resolve))),
    });
    const deps = { ...fakeDeps(slow), builtIn: builtIn('available') };
    const started = initOptionsPage(document, deps);
    await vi.waitFor(() => expect(slow.listModels).toHaveBeenCalled());
    const select = $<HTMLSelectElement>('modelServer');
    select.value = 'chrome';
    select.dispatchEvent(new Event('change'));
    answer([]);
    await started;
    expect(text('models-status')).toBe('');
  });

  it('says this Chrome has none when the page has no Prompt API', async () => {
    await initOptionsPage(document, fakeDeps(fakeClient(), { ...SAVED, modelServer: 'chrome' }));
    expect(panel().dataset.state).toBe('unsupported');
    expect(text('builtin-status')).toContain('Chrome 138 or later');
    expect(download().hidden).toBe(true);
  });

  it('checks when Chrome built-in is picked, and saves it with Save', async () => {
    const deps = { ...fakeDeps(fakeClient()), builtIn: builtIn('available') };
    const page = await initOptionsPage(document, deps);
    const select = $<HTMLSelectElement>('modelServer');
    select.value = 'chrome';
    select.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(panel().dataset.state).toBe('available'));
    await page.save();
    expect(deps.saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ modelServer: 'chrome' }),
    );
    select.value = 'ollama';
    select.dispatchEvent(new Event('change'));
    expect(panel().hidden).toBe(true);
  });

  it('downloads with progress, then shows the new state', async () => {
    let finish!: () => void;
    let progress!: (loaded: number) => void;
    const fetching = vi.fn(
      (onProgress: (loaded: number) => void) =>
        new Promise<void>((resolve) => {
          progress = onProgress;
          finish = resolve;
        }),
    );
    const api = builtIn('downloadable', fetching);
    const deps = { ...fakeDeps(fakeClient(), { ...SAVED, modelServer: 'chrome' }), builtIn: api };
    const page = await initOptionsPage(document, deps);
    download().click();
    expect(download().disabled).toBe(true);
    expect($('builtin-progress').hidden).toBe(false);
    progress(0.42);
    expect(text('builtin-status')).toContain('42%');
    expect($<HTMLProgressElement>('builtin-progress').value).toBeCloseTo(0.42);
    api.availability.mockResolvedValue('available');
    finish();
    await vi.waitFor(() => expect(panel().dataset.state).toBe('available'));
    expect($('builtin-progress').hidden).toBe(true);
    expect(download().hidden).toBe(true);
    await page.checkBuiltIn();
  });

  it('says why a download failed and offers it again', async () => {
    const api = builtIn(
      'downloadable',
      vi.fn(async () => {
        throw new DOMException('Not enough disk space.', 'NotAllowedError');
      }),
    );
    const deps = { ...fakeDeps(fakeClient(), { ...SAVED, modelServer: 'chrome' }), builtIn: api };
    const page = await initOptionsPage(document, deps);
    await page.downloadBuiltIn();
    expect(text('builtin-status')).toBe('Could not download it: Not enough disk space.');
    expect(download().disabled).toBe(false);
    expect(download().hidden).toBe(false);
  });
});

describe('options page Claude (PR 12.3)', () => {
  const flush = () => new Promise((done) => setTimeout(done, 0));
  const server = () => $<HTMLSelectElement>('modelServer');
  const notice = () => $('claude-notice');
  const panel = () => $('claude-panel');
  const ON_CLAUDE: Settings = { ...SAVED, modelServer: 'claude' };
  // Claude picked, with Use Claude pressed on this computer.
  const accepted = (saved: Settings = ON_CLAUDE, claude: LlmClient = fakeClient()) =>
    fakeDeps(fakeClient(), saved, [], [], claude, true);
  const pick = async (value: string) => {
    server().value = value;
    server().dispatchEvent(new Event('input', { bubbles: true }));
    server().dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
  };
  const shown = (selector: string) =>
    [...document.querySelectorAll<HTMLElement>(selector)].map((part) => !part.hidden);

  it('is the third choice, after Ollama and Chrome built-in', async () => {
    await initOptionsPage(document, fakeDeps(fakeClient()));
    expect([...server().options].map((o) => [o.value, o.textContent])).toEqual([
      ['ollama', 'Ollama'],
      ['chrome', 'Chrome built-in'],
      ['claude', 'Claude (your subscription)'],
    ]);
  });

  it('shows the notice on the first pick, and asks and saves nothing until Use Claude', async () => {
    const deps = fakeDeps(fakeClient());
    await initOptionsPage(document, deps);
    expect(notice().hidden).toBe(true);
    deps.createClient.mockClear();

    await pick('claude');
    expect(notice().hidden).toBe(false);
    expect(notice().getAttribute('role')).toBe('alertdialog');
    const says = (notice().textContent ?? '').replace(/\s+/g, ' ');
    for (const part of [
      'sent to Anthropic',
      'private repositories',
      "the PR's title and description",
      'your chat questions',
      'the conversation so far',
      'Explain on hover and Explain ahead are off',
      'privacy settings',
      'usage limits',
      'personal Claude Pro or Max plan',
      'organization does not manage Claude Code',
    ]) {
      expect(says).toContain(part);
    }
    expect(document.activeElement?.id).toBe('claude-cancel');
    expect(panel().hidden).toBe(true);
    expect(deps.claude.status).not.toHaveBeenCalled();
    expect(deps.createClient).not.toHaveBeenCalled();
    expect(deps.saveSettings).not.toHaveBeenCalled();
  });

  it('puts Model server back on Cancel, with nothing saved', async () => {
    const deps = fakeDeps(fakeClient(), { ...SAVED, modelServer: 'chrome' });
    await initOptionsPage(document, deps);
    await pick('claude');
    expect(text('save-top-status')).toBe(UNSAVED_TEXT);

    $<HTMLButtonElement>('claude-cancel').click();
    await flush();
    expect(server().value).toBe('chrome');
    expect(notice().hidden).toBe(true);
    expect(text('save-top-status')).toBe('');
    expect(deps.saveSettings).not.toHaveBeenCalled();
    expect(deps.claude.status).not.toHaveBeenCalled();
  });

  it('keeps other unsaved changes marked after Cancel', async () => {
    const deps = fakeDeps(fakeClient());
    const page = await initOptionsPage(document, deps);
    $<HTMLInputElement>('maxResponseTokens').value = '300';
    await pick('claude');
    await page.cancelClaude();
    expect(server().value).toBe('ollama');
    expect(text('save-top-status')).toBe(UNSAVED_TEXT);
  });

  it('will not save Claude with Save while the notice is open', async () => {
    const deps = fakeDeps(fakeClient());
    const page = await initOptionsPage(document, deps);
    await pick('claude');
    await page.save();
    expect(deps.saveSettings).not.toHaveBeenCalled();
    expect(text('save-status')).toContain('Press Use Claude');
  });

  it('saves Claude and the acceptance on Use Claude, then shows that Claude Code is ready', async () => {
    const deps = fakeDeps(fakeClient());
    await initOptionsPage(document, deps);
    await pick('claude');
    $<HTMLButtonElement>('claude-accept').click();
    await flush();

    expect(deps.claude.accept).toHaveBeenCalledTimes(1);
    expect(deps.saveSettings).toHaveBeenCalledWith({ modelServer: 'claude' });
    expect(await deps.claude.consent()).toBe(true);
    expect(await deps.getSettings()).toMatchObject({
      modelServer: 'claude',
      // The Ollama model stays saved.
      model: 'qwen2.5-coder:7b',
    });
    expect(notice().hidden).toBe(true);
    expect(panel().hidden).toBe(false);
    expect(panel().dataset.state).toBe('ready');
    expect(text('claude-status')).toBe(
      'Claude Code 2.1.358 is ready, signed in to your Claude Max plan.',
    );
    expect(text('save-top-status')).toBe('Saved.');
  });

  it('shows no notice once it has been accepted', async () => {
    const deps = accepted({ ...SAVED, modelServer: 'ollama' });
    await initOptionsPage(document, deps);
    await pick('claude');
    expect(notice().hidden).toBe(true);
    expect(panel().hidden).toBe(false);
    expect(deps.claude.status).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['not-installed', {}, 'Claude Code is not installed on this computer.', 'claude auth login'],
    ['signed-out', {}, 'Claude Code is installed but not signed in.', 'claude auth login'],
    [
      'console-account',
      { authMethod: 'api_key', account: 'console' },
      'billed per use rather than through your Claude plan',
      'claude auth logout',
    ],
    [
      'not-anthropic',
      { apiProvider: 'bedrock' },
      'not signed in to your Claude subscription with Anthropic (it uses bedrock)',
      'claude auth login',
    ],
    [
      'managed-policy',
      { subscriptionType: 'team' },
      'signed in to a team plan',
      'personal Pro or Max plan',
    ],
    ['managed-policy', {}, 'Your organization manages Claude Code', 'personal Pro or Max plan'],
  ] as const)('says when it is %s, with the fix', async (problem, more, says, fix) => {
    const deps = accepted();
    deps.claude.status.mockResolvedValue({ ...READY, ...more, problem });
    await initOptionsPage(document, deps);
    expect(panel().dataset.state).toBe('problem');
    expect(text('claude-status')).toContain(says);
    expect(document.querySelector('#claude-status .fix')?.textContent).toContain(fix);
  });

  it('says when the helper is not installed, with the command, and checks again', async () => {
    const deps = accepted();
    deps.claude.status.mockRejectedValueOnce(
      new LlmError('helper-missing', 'The Claude Code helper is not installed.'),
    );
    const page = await initOptionsPage(document, deps);
    expect(text('claude-status')).toContain('The Claude Code helper is not installed');
    expect(document.querySelector('#claude-status .fix code')?.textContent).toBe(
      'npm run helper:install',
    );
    // Bold setting names, not asterisks.
    expect(text('claude-status')).not.toContain('**');

    await page.checkClaude();
    expect(deps.claude.status).toHaveBeenCalledTimes(2);
    expect(panel().dataset.state).toBe('ready');
  });

  it('shows the Claude model dropdowns with Haiku and Sonnet by default, and a line on each', async () => {
    await initOptionsPage(document, accepted());
    const model = $<HTMLSelectElement>('claudeModel');
    const chat = $<HTMLSelectElement>('claudeChatModel');
    expect([...model.options].map((o) => o.textContent)).toEqual([
      'Claude Haiku',
      'Claude Sonnet',
      'Claude Opus',
    ]);
    expect(model.value).toBe('haiku');
    expect(chat.value).toBe('sonnet');
    expect(text('claudeModel-about')).toContain('Claude Haiku: the fastest');
    expect(text('claudeChatModel-about')).toContain('Claude Sonnet: a good balance');

    model.value = 'opus';
    model.dispatchEvent(new Event('change', { bubbles: true }));
    expect(text('claudeModel-about')).toContain('Claude Opus: the most thorough, the slowest');
  });

  it('hides the Ollama-only parts while Claude is picked, and shows them again for Ollama', async () => {
    await initOptionsPage(document, accepted());
    expect(shown('[data-ollama-only]').every((s) => !s)).toBe(true);
    expect(shown('[data-claude-only]').every(Boolean)).toBe(true);
    // Explain on hover and Explain ahead are Ollama's; Claude has its own (PR 12.5).
    for (const id of ['llmUrl', 'keepAliveMinutes', 'gpu-status', 'measure', 'explainOnHover']) {
      expect($(id).closest('[data-ollama-only]')).not.toBeNull();
    }
    // Hover wait, Max response length, Save and the Speed test (PR 12.6) stay.
    for (const id of ['hoverWaitMs', 'maxResponseTokens', 'save', 'speed-test', 'speed-results']) {
      expect($(id).closest('[data-ollama-only]')).toBeNull();
    }

    await pick('ollama');
    expect(shown('[data-ollama-only]').every(Boolean)).toBe(true);
    expect(shown('[data-claude-only]').some(Boolean)).toBe(false);
    expect(panel().hidden).toBe(true);
  });

  it('saves the Claude models with Save, keeping the Ollama models', async () => {
    const deps = accepted({ ...ON_CLAUDE, chatModel: 'llama3.2:3b' });
    const page = await initOptionsPage(document, deps);
    $<HTMLSelectElement>('claudeModel').value = 'opus';
    $<HTMLSelectElement>('claudeChatModel').value = 'haiku';
    await page.save();
    expect(await deps.getSettings()).toMatchObject({
      modelServer: 'claude',
      claudeModel: 'opus',
      claudeChatModel: 'haiku',
      model: 'qwen2.5-coder:7b',
      chatModel: 'llama3.2:3b',
    });
  });

  it('does not ask Ollama for anything while Claude is picked', async () => {
    const ollama = fakeClient();
    const deps = fakeDeps(ollama, ON_CLAUDE, [], [], fakeClient(), true);
    await initOptionsPage(document, deps);
    await flush();
    expect(deps.createClient).not.toHaveBeenCalled();
    expect(ollama.listModels).not.toHaveBeenCalled();
    expect(text('models-status')).toBe('');
  });

  it('tests the connection with the picked Claude model', async () => {
    const claude = fakeClient({
      chat: vi.fn(async () => ({ content: 'OK', model: 'claude-opus-5-6' })),
    });
    const deps = accepted(ON_CLAUDE, claude);
    const page = await initOptionsPage(document, deps);
    $<HTMLSelectElement>('claudeModel').value = 'opus';
    await page.testConnection();
    expect(claude.chat).toHaveBeenCalledWith([{ role: 'user', content: TEST_PROMPT }], {
      model: 'opus',
      maxResponseTokens: 32,
    });
    expect(deps.createClient).not.toHaveBeenCalled();
    expect(text('test-status')).toBe('Reply from claude-opus-5-6 in 250 ms: "OK"');
  });

  it('explains a failed Claude test with its fix', async () => {
    const claude = fakeClient({
      chat: vi.fn(async () => {
        throw new LlmError('claude-signed-out', 'Claude Code is not signed in.');
      }),
    });
    const page = await initOptionsPage(document, accepted(ON_CLAUDE, claude));
    await page.testConnection();
    expect(text('test-status')).toContain('Test failed. Claude Code is not signed in.');
    expect(document.querySelector('#test-status code')?.textContent).toBe('claude auth login');
  });

  it('will not test Claude before Use Claude', async () => {
    const claude = fakeClient();
    const page = await initOptionsPage(document, fakeDeps(fakeClient(), SAVED, [], [], claude));
    await pick('claude');
    await page.testConnection();
    expect(claude.chat).not.toHaveBeenCalled();
    expect(text('test-status')).toBe('Press Use Claude first.');
  });

  it('shows the notice when Claude was synced from another computer but not accepted on this one (review on #88)', async () => {
    const deps = fakeDeps(fakeClient(), ON_CLAUDE);
    await initOptionsPage(document, deps);
    expect(server().value).toBe('claude');
    expect(notice().hidden).toBe(false);
    expect(panel().hidden).toBe(true);
    expect(deps.claude.status).not.toHaveBeenCalled();

    $<HTMLButtonElement>('claude-accept').click();
    await flush();
    expect(deps.claude.accept).toHaveBeenCalledTimes(1);
    expect(panel().dataset.state).toBe('ready');
  });

  it('locks Model server, Cancel and Save while Use Claude saves (review on #88)', async () => {
    const deps = fakeDeps(fakeClient());
    let finish!: () => void;
    deps.claude.accept.mockImplementationOnce(() => new Promise<void>((done) => (finish = done)));
    const page = await initOptionsPage(document, deps);
    await pick('claude');
    const accepting = page.acceptClaude();
    for (const id of ['modelServer', 'claude-accept', 'claude-cancel', 'save', 'save-top']) {
      expect($<HTMLButtonElement>(id).disabled).toBe(true);
    }
    // Cancel and Save do nothing until it is done.
    await page.cancelClaude();
    await page.save();
    expect(server().value).toBe('claude');
    expect(deps.saveSettings).not.toHaveBeenCalled();

    finish();
    await accepting;
    expect(deps.saveSettings).toHaveBeenCalledWith({ modelServer: 'claude' });
    expect(server().value).toBe('claude');
    for (const id of ['modelServer', 'claude-cancel', 'save', 'save-top']) {
      expect($<HTMLButtonElement>(id).disabled).toBe(false);
    }
  });

  it('saves a Claude model even with invalid Ollama fields left hidden, keeping the saved ones (review on #88)', async () => {
    const deps = fakeDeps(fakeClient());
    const page = await initOptionsPage(document, deps);
    $<HTMLInputElement>('llmUrl').value = 'http://example.com:11434';
    $<HTMLInputElement>('contextTokens').value = '12';
    $<HTMLInputElement>('keepAliveMinutes').value = '';
    await pick('claude');
    await page.acceptClaude();
    $<HTMLSelectElement>('claudeModel').value = 'sonnet';
    await page.save();

    expect(text('save-status')).toBe('Saved.');
    expect(deps.saveSettings).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ llmUrl: expect.anything() }),
    );
    expect(await deps.getSettings()).toMatchObject({
      modelServer: 'claude',
      claudeModel: 'sonnet',
      llmUrl: 'http://localhost:11434',
      contextTokens: 0,
      keepAliveMinutes: 30,
    });
    // The hidden fields show the saved values again.
    expect($<HTMLInputElement>('llmUrl').value).toBe('http://localhost:11434');
    expect($<HTMLInputElement>('keepAliveMinutes').value).toBe('30');
    expect(errorFor('llmUrl')).toBe('');
  });

  describe('Explain on hover and Explain ahead for Claude (PR 12.5)', () => {
    const question = () => $('claude-background-notice');
    const hover = () => $<HTMLInputElement>('claudeExplainOnHover');
    const ahead = () => $<HTMLSelectElement>('claudeExplainAhead');
    const tick = async (input: HTMLInputElement) => {
      input.checked = !input.checked;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await flush();
    };
    const choose = async (select: HTMLSelectElement, value: string) => {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await flush();
    };

    it("shows Claude's own, off by default, with the usage line, and hides Ollama's, which are kept", async () => {
      const deps = accepted({ ...ON_CLAUDE, explainOnHover: true, explainAhead: 'pr' });
      const page = await initOptionsPage(document, deps);
      expect($('explainOnHover').closest<HTMLElement>('.field')!.hidden).toBe(true);
      expect($('explainAhead').closest<HTMLElement>('.field')!.hidden).toBe(true);
      expect(hover().closest<HTMLElement>('.field')!.hidden).toBe(false);
      expect(hover().checked).toBe(false);
      expect(ahead().value).toBe('off');
      expect(text('claude-hover-note')).toContain("counts against your plan's usage limits");
      expect(text('claude-ahead-note')).toContain("counts against your plan's usage limits");

      await page.save();
      const update = deps.saveSettings.mock.calls.at(-1)![0];
      expect(update).not.toHaveProperty('explainOnHover');
      expect(update).not.toHaveProperty('explainAhead');
      expect(await deps.getSettings()).toMatchObject({ explainOnHover: true, explainAhead: 'pr' });

      await pick('ollama');
      expect($<HTMLInputElement>('explainOnHover').checked).toBe(true);
      expect(hover().closest<HTMLElement>('.field')!.hidden).toBe(true);
    });

    it('asks once before turning one on, and Keep off puts it back', async () => {
      const deps = accepted();
      const page = await initOptionsPage(document, deps);
      expect(question().hidden).toBe(true);
      await tick(hover());
      expect(question().hidden).toBe(false);
      expect(text('claude-background-text')).toContain('sent to Anthropic');

      // Save waits for the answer.
      await page.save();
      expect(deps.saveSettings).not.toHaveBeenCalled();
      expect(text('save-status')).toContain('Turn on or Keep off');

      $('claude-background-cancel').click();
      await flush();
      expect(question().hidden).toBe(true);
      expect(hover().checked).toBe(false);
      expect(deps.claude.acceptBackground).not.toHaveBeenCalled();

      await choose(ahead(), 'screen');
      expect(question().hidden).toBe(false);
      $('claude-background-cancel').click();
      await flush();
      expect(ahead().value).toBe('off');
    });

    it('Turn on remembers the yes on this computer, and Save keeps the setting for Claude', async () => {
      const deps = accepted();
      const page = await initOptionsPage(document, deps);
      await tick(hover());
      $('claude-background-accept').click();
      await flush();
      expect(deps.claude.acceptBackground).toHaveBeenCalledTimes(1);
      expect(question().hidden).toBe(true);
      expect(hover().checked).toBe(true);

      // Asked once: Explain ahead turns on without asking again.
      await choose(ahead(), 'pr');
      expect(question().hidden).toBe(true);

      await page.save();
      expect(await deps.getSettings()).toMatchObject({
        claudeExplainOnHover: true,
        claudeExplainAhead: 'pr',
        explainOnHover: false,
        explainAhead: 'off',
      });
    });

    it('Keep off undoes every change the question was about (review on #90)', async () => {
      const deps = accepted();
      const page = await initOptionsPage(document, deps);
      await tick(hover());
      await choose(ahead(), 'pr');
      expect(question().hidden).toBe(false);
      $('claude-background-cancel').click();
      await flush();
      expect(hover().checked).toBe(false);
      expect(ahead().value).toBe('off');
      await page.save();
      expect(await deps.getSettings()).toMatchObject({
        claudeExplainOnHover: false,
        claudeExplainAhead: 'off',
      });
    });

    it('asks at once for settings synced on from a computer that said yes, and Keep off turns them off (review on #90)', async () => {
      const deps = accepted({
        ...ON_CLAUDE,
        claudeExplainOnHover: true,
        claudeExplainAhead: 'screen',
      });
      const page = await initOptionsPage(document, deps);
      expect(question().hidden).toBe(false);
      expect(hover().checked).toBe(true);
      await page.save();
      expect(deps.saveSettings).not.toHaveBeenCalled();
      $('claude-background-cancel').click();
      await flush();
      expect(hover().checked).toBe(false);
      expect(ahead().value).toBe('off');
      expect(text('save-status')).toContain('Unsaved changes');
      await page.save();
      expect(await deps.getSettings()).toMatchObject({
        claudeExplainOnHover: false,
        claudeExplainAhead: 'off',
      });
    });

    it('keeps synced settings as they are once Turn on is pressed here', async () => {
      const deps = accepted({ ...ON_CLAUDE, claudeExplainAhead: 'pr' });
      await initOptionsPage(document, deps);
      expect(question().hidden).toBe(false);
      $('claude-background-accept').click();
      await flush();
      expect(deps.claude.acceptBackground).toHaveBeenCalledTimes(1);
      expect(ahead().value).toBe('pr');
    });

    it('does not ask when this computer said yes before', async () => {
      const deps = accepted();
      deps.claude.backgroundConsent.mockResolvedValue(true);
      await initOptionsPage(document, deps);
      await tick(hover());
      expect(question().hidden).toBe(true);
    });

    it("keeps Claude's Context size, empty for 32000, and checks it", async () => {
      const deps = accepted({ ...ON_CLAUDE, claudeContextTokens: 64000 });
      const page = await initOptionsPage(document, deps);
      const input = $<HTMLInputElement>('claudeContextTokens');
      expect(input.value).toBe('64000');
      expect(input.closest<HTMLElement>('.field')!.hidden).toBe(false);
      input.value = '';
      await page.save();
      expect((await deps.getSettings()).claudeContextTokens).toBe(0);
      input.value = '1000';
      await page.save();
      expect(errorFor('claudeContextTokens')).toContain('32000');
    });
  });

  describe('Speed test with Claude (PR 12.6)', () => {
    const rows = () =>
      [...$<HTMLTableElement>('speed-results').tBodies[0]!.rows].map((r) =>
        [...r.cells].map((c) => c.textContent),
      );
    const columns = () =>
      [...$<HTMLTableElement>('speed-results').tHead!.rows[0]!.cells]
        .filter((c) => !c.hidden)
        .map((c) => c.textContent?.trim());
    const warning = () => $('speed-claude-notice');

    // Each Claude model writes its first word after `first` ms and ends after `total` ms.
    const TIMES: Record<string, { first: number; total: number; name: string }> = {
      haiku: { first: 1200, total: 2500, name: 'claude-haiku-5-5' },
      sonnet: { first: 1800, total: 5200, name: 'claude-sonnet-5-6' },
      opus: { first: 2600, total: 9100, name: 'claude-opus-5-6' },
    };
    function timedClaude() {
      let t = 0;
      const asked: string[] = [];
      const client = fakeClient({
        chatStream: vi.fn(async function* (_messages, options) {
          const model = options.model!;
          asked.push(model);
          const { first, total, name } = TIMES[model]!;
          const started = t;
          t = started + first;
          yield 'What: ';
          t = started + total;
          yield 'it works.';
          return { model: name, doneReason: 'stop' };
        }),
      });
      return { client, asked, now: () => t };
    }
    const setup = (rated: Rating[] = [], saved: Settings = ON_CLAUDE) => {
      const claude = timedClaude();
      const deps = {
        ...fakeDeps(fakeClient(), saved, [], rated, claude.client, true),
        now: claude.now,
      };
      return { deps, claude };
    };

    it('says it sends three requests before it sends any, and Cancel sends none', async () => {
      const { deps, claude } = setup();
      const page = await initOptionsPage(document, deps);
      expect($('speed-test').closest<HTMLElement>('section')!.hidden).toBe(false);
      expect(warning().hidden).toBe(true);

      await page.speedTest();
      expect(warning().hidden).toBe(false);
      expect(warning().getAttribute('role')).toBe('alertdialog');
      const says = (warning().textContent ?? '').replace(/\s+/g, ' ');
      for (const part of [
        'three requests to Anthropic',
        'Claude Haiku, Claude Sonnet and Claude Opus',
        'no code from your PRs',
        "count against your plan's usage limits",
      ]) {
        expect(says).toContain(part);
      }
      expect(document.activeElement?.id).toBe('speed-claude-cancel');
      expect(claude.asked).toEqual([]);

      $<HTMLButtonElement>('speed-claude-cancel').click();
      await flush();
      expect(warning().hidden).toBe(true);
      expect(claude.asked).toEqual([]);
      expect(deps.claude.client).not.toHaveBeenCalled();
      expect($('speed-results').hidden).toBe(true);
    });

    it('times Haiku, Sonnet and Opus to the first word and the whole answer', async () => {
      const { deps, claude } = setup();
      const page = await initOptionsPage(document, deps);
      deps.createClient.mockClear();
      await page.speedTest();
      await page.runClaudeSpeedTest();

      expect(warning().hidden).toBe(true);
      expect(claude.asked).toEqual(['haiku', 'sonnet', 'opus']);
      // Ollama is never asked.
      expect(deps.createClient).not.toHaveBeenCalled();
      expect(columns()).toEqual(['Model', 'First word', 'Time', 'Liked', 'Action']);
      expect(rows()).toEqual([
        ['Claude Haiku', '1.2 s', '2.5 s', '–', 'In use'],
        ['Claude Sonnet', '1.8 s', '5.2 s', '–', 'Use this model'],
        ['Claude Opus', '2.6 s', '9.1 s', '–', 'Use this model'],
      ]);
      const haiku = $<HTMLTableElement>('speed-results').tBodies[0]!.rows[0]!.cells[0]!;
      expect(haiku.title).toBe('Answered by claude-haiku-5-5');
      expect(text('speed-status')).toBe('Fastest: Claude Haiku (2.5 s, first word after 1.2 s).');
    });

    it('counts ratings named by the Claude model that wrote them in Liked', async () => {
      const rate = (model: string, up: number, down: number, server?: Rating['server']) =>
        [...Array(up + down)].map((_, i): Rating => ({
          id: `${model}-${server}-${i}`,
          rating: i < up ? 'up' : 'down',
          model,
          kind: 'click',
          length: 200,
          elapsedMs: 2000,
          ratedAt: 1_000 + i,
          ...(server && { server }),
        }));
      const { deps } = setup([
        ...rate('claude-haiku-5-5', 6, 2, 'claude'),
        // Cut off before Claude Code named its model, so it kept the alias.
        ...rate('haiku', 2, 0, 'claude'),
        // Saved before ratings said where they came from: the full name is clearly Claude's.
        ...rate('claude-sonnet-5-6', 3, 0),
        // A local model named haiku (review on #91), rated now and in an older export.
        ...rate('haiku', 0, 4, 'local'),
        ...rate('haiku', 0, 3),
        ...rate('qwen2.5-coder:7b', 9, 1, 'local'),
      ]);
      const page = await initOptionsPage(document, deps);
      await page.speedTest();
      await page.runClaudeSpeedTest();
      const liked = rows().map((r) => [r[0], r[3]]);
      expect(liked).toEqual([
        ['Claude Haiku', '80% (10)Line 80% (10)'],
        ['Claude Sonnet', '– (3)Line – (3)'],
        ['Claude Opus', '–'],
      ]);
    });

    it('Use this model saves only the explanation model', async () => {
      const { deps } = setup();
      const page = await initOptionsPage(document, deps);
      $<HTMLInputElement>('maxResponseTokens').value = '300';
      $('maxResponseTokens').dispatchEvent(new Event('input', { bubbles: true }));
      await page.speedTest();
      await page.runClaudeSpeedTest();
      const sonnetRow = $<HTMLTableElement>('speed-results').tBodies[0]!.rows[1]!;
      sonnetRow.querySelector('button')!.click();
      await flush();

      expect(deps.saveSettings).toHaveBeenCalledWith({ claudeModel: 'sonnet' });
      expect($<HTMLSelectElement>('claudeModel').value).toBe('sonnet');
      expect(text('speed-status')).toBe('Now explaining with Claude Sonnet. Saved.');
      expect(rows().map((r) => r[4])).toEqual(['Use this model', 'In use', 'Use this model']);
      // The other change is still unsaved.
      expect($<HTMLInputElement>('maxResponseTokens').value).toBe('300');
      expect(text('save-top-status')).toBe(UNSAVED_TEXT);
    });

    it('lists a failed model with why, and goes on to the next', async () => {
      const claude = timedClaude();
      const inner = claude.client.chatStream;
      claude.client.chatStream = vi.fn((messages, options) => {
        if (options.model === 'opus') {
          // eslint-disable-next-line require-yield
          return (async function* () {
            throw new LlmError('usage-limit', 'You have reached your usage limit.');
          })();
        }
        return inner(messages, options);
      }) as LlmClient['chatStream'];
      const deps = {
        ...fakeDeps(fakeClient(), ON_CLAUDE, [], [], claude.client, true),
        now: claude.now,
      };
      const page = await initOptionsPage(document, deps);
      await page.speedTest();
      await page.runClaudeSpeedTest();
      expect(rows().at(-1)).toEqual([
        'Claude Opus',
        'Failed: You have reached your usage limit.',
        '–',
        '',
      ]);
    });

    it("shows each server's own results: switching to Ollama clears Claude's", async () => {
      const { deps } = setup();
      const page = await initOptionsPage(document, deps);
      await page.speedTest();
      await page.runClaudeSpeedTest();
      expect($('speed-results').hidden).toBe(false);
      await pick('ollama');
      expect($('speed-results').hidden).toBe(true);
      expect(text('speed-status')).toBe('');
      expect(columns()).toEqual(['Model', 'Time', 'Tokens/s', 'Runs on', 'Liked', 'Action']);
    });

    // A request that answers only when the test says so (review on #91).
    function held() {
      let answer: () => void = () => {};
      const waiting = new Promise<void>((done) => (answer = done));
      return { waiting, answer: () => answer() };
    }

    it('stops a Claude test when Model server leaves Claude, and shows nothing it answers late', async () => {
      const gate = held();
      const asked: string[] = [];
      const claude = fakeClient({
        chatStream: vi.fn(async function* (_messages, options) {
          asked.push(options.model!);
          await gate.waiting;
          yield 'late';
          return { model: 'claude-haiku-5-5', doneReason: 'stop' };
        }),
      });
      const deps = fakeDeps(fakeClient(), ON_CLAUDE, [], [], claude, true);
      const page = await initOptionsPage(document, deps);
      await page.speedTest();
      const running = page.runClaudeSpeedTest();
      await flush();
      expect(asked).toEqual(['haiku']);
      expect($('speed-stop').hidden).toBe(false);

      await pick('ollama');
      expect(rows()).toEqual([]);
      expect($('speed-results').hidden).toBe(true);
      expect(text('speed-status')).toBe('');
      expect($<HTMLButtonElement>('speed-test').disabled).toBe(false);
      expect($('speed-stop').hidden).toBe(true);

      gate.answer();
      await running;
      // Sonnet and Opus were never sent, and Haiku's late answer is not shown.
      expect(asked).toEqual(['haiku']);
      expect(rows()).toEqual([]);
      expect(text('speed-status')).toBe('');
      expect(columns()).toEqual(['Model', 'Time', 'Tokens/s', 'Runs on', 'Liked', 'Action']);
    });

    it('stops an Ollama test when Model server turns to Claude, and shows nothing it answers late', async () => {
      const gate = held();
      const chat = vi.fn(async (_messages: unknown, options: { model: string }) => {
        await gate.waiting;
        return { content: 'ok', model: options.model };
      });
      const ollama = fakeClient({ chat: chat as LlmClient['chat'] });
      const claude = timedClaude();
      const deps = fakeDeps(ollama, SAVED, [], [], claude.client, true);
      const page = await initOptionsPage(document, deps);
      const running = page.speedTest();
      await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(1));

      await pick('claude');
      expect($('speed-results').hidden).toBe(true);
      expect($<HTMLButtonElement>('speed-test').disabled).toBe(false);

      gate.answer();
      await running;
      // The second Ollama model was never asked, and nothing of the test is shown under Claude.
      expect(chat).toHaveBeenCalledTimes(1);
      expect(rows()).toEqual([]);
      expect(text('speed-status')).toBe('');
      expect(columns()).toEqual(['Model', 'First word', 'Time', 'Liked', 'Action']);
      expect(claude.asked).toEqual([]);
    });

    it("says when Use this model saved only Claude's model, with Ollama still the saved server", async () => {
      const claude = timedClaude();
      // Claude was accepted on this computer before, but Ollama is saved.
      const deps = {
        ...fakeDeps(fakeClient(), SAVED, [], [], claude.client, true),
        now: claude.now,
      };
      const page = await initOptionsPage(document, deps);
      await pick('claude');
      await page.speedTest();
      await page.runClaudeSpeedTest();
      const sonnetRow = $<HTMLTableElement>('speed-results').tBodies[0]!.rows[1]!;
      sonnetRow.querySelector('button')!.click();
      await flush();

      expect(deps.saveSettings).toHaveBeenCalledWith({ claudeModel: 'sonnet' });
      expect(deps.saveSettings).not.toHaveBeenCalledWith(
        expect.objectContaining({ modelServer: 'claude' }),
      );
      expect(text('speed-status')).toBe(
        "Saved Claude Sonnet as Claude's model. Explanations still use Ollama until you save Model server as Claude.",
      );
      // Nothing is In use: the saved server is still Ollama.
      expect(rows().map((r) => r[4])).toEqual([
        'Use this model',
        "Claude's model",
        'Use this model',
      ]);
      // Model server is still an unsaved change; Claude's model is not.
      expect(text('save-top-status')).toBe(UNSAVED_TEXT);
      await page.save();
      expect(deps.saveSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({ modelServer: 'claude', claudeModel: 'sonnet' }),
      );
    });

    it('shows nothing unsaved after Use this model from a clean form (review on #91)', async () => {
      const { deps } = setup();
      const page = await initOptionsPage(document, deps);
      await page.speedTest();
      await page.runClaudeSpeedTest();
      expect(text('save-top-status')).toBe('');
      $<HTMLTableElement>('speed-results').tBodies[0]!.rows[1]!.querySelector('button')!.click();
      await flush();
      expect($<HTMLSelectElement>('claudeModel').value).toBe('sonnet');
      expect(text('save-top-status')).toBe('Saved.');
    });

    it('marks the model In use once Model server is saved as Claude (review on #91)', async () => {
      const claude = timedClaude();
      const deps = {
        ...fakeDeps(fakeClient(), SAVED, [], [], claude.client, true),
        now: claude.now,
      };
      const page = await initOptionsPage(document, deps);
      await pick('claude');
      await page.speedTest();
      await page.runClaudeSpeedTest();
      $<HTMLTableElement>('speed-results').tBodies[0]!.rows[1]!.querySelector('button')!.click();
      await flush();
      expect(rows().map((r) => r[4])).toEqual([
        'Use this model',
        "Claude's model",
        'Use this model',
      ]);

      await page.save();
      expect(rows().map((r) => r[4])).toEqual(['Use this model', 'In use', 'Use this model']);
      // The note that explanations still use Ollama is gone.
      expect(text('speed-status')).toBe('');
    });

    it("clears Use this model's note when another model is saved, with Claude already saved (review on #91)", async () => {
      const { deps } = setup();
      const page = await initOptionsPage(document, deps);
      await page.speedTest();
      await page.runClaudeSpeedTest();
      $<HTMLTableElement>('speed-results').tBodies[0]!.rows[1]!.querySelector('button')!.click();
      await flush();
      expect(text('speed-status')).toBe('Now explaining with Claude Sonnet. Saved.');

      const model = $<HTMLSelectElement>('claudeModel');
      model.value = 'opus';
      model.dispatchEvent(new Event('input', { bubbles: true }));
      await page.save();
      expect(text('speed-status')).toBe('');
      expect(rows().map((r) => r[4])).toEqual(['Use this model', 'Use this model', 'In use']);
    });

    it("clears Ollama's Use this model note on a later Save too (review on #91)", async () => {
      let t = 0;
      const ollama = fakeClient({
        listModels: vi.fn(async () => [
          { name: 'qwen2.5-coder:7b' },
          { name: 'qwen2.5-coder:1.5b' },
        ]),
        chat: vi.fn(async (_messages, options) => {
          t += options.model === 'qwen2.5-coder:1.5b' ? 900 : 1800;
          return { content: 'ok', model: options.model };
        }),
      });
      const deps = { ...fakeDeps(ollama), now: () => t };
      const page = await initOptionsPage(document, deps);
      await page.speedTest();
      const small = [...$<HTMLTableElement>('speed-results').tBodies[0]!.rows].find((r) =>
        r.cells[0]!.textContent!.startsWith('qwen2.5-coder:1.5b'),
      )!;
      small.querySelector('button')!.click();
      await vi.waitFor(() =>
        expect(text('speed-status')).toBe('Now using qwen2.5-coder:1.5b. Saved.'),
      );

      const select = $<HTMLSelectElement>('model');
      select.value = 'qwen2.5-coder:7b';
      select.dispatchEvent(new Event('input', { bubbles: true }));
      await page.save();
      expect(text('speed-status')).toBe('');
      const inUse = rows().find((r) => r[5] === 'In use');
      expect(inUse?.[0]).toBe('qwen2.5-coder:7b');
    });

    it('marks an Ollama model by what is saved, not by the form (review on #91)', async () => {
      let t = 0;
      const ollama = fakeClient({
        chat: vi.fn(async (_messages, options) => {
          t += options.model === 'llama3.2:3b' ? 900 : 1800;
          return { content: 'ok', model: options.model };
        }),
      });
      // Claude is saved; the form is switched to Ollama to time its models.
      const deps = { ...fakeDeps(ollama, ON_CLAUDE, [], [], fakeClient(), true), now: () => t };
      const page = await initOptionsPage(document, deps);
      await pick('ollama');
      await page.speedTest();
      // Only the coding model is timed; it is Ollama's saved model, but Claude is the saved server.
      expect(rows().map((r) => [r[0]!.replace(/Fastest.*/, ''), r[5]])).toEqual([
        ['qwen2.5-coder:7b', "Ollama's model"],
      ]);
    });

    it('clears Unsaved changes when Use this model saved the only change', async () => {
      const { deps } = setup();
      const page = await initOptionsPage(document, deps);
      await page.speedTest();
      await page.runClaudeSpeedTest();
      // Pick Sonnet in the form, unsaved, then save it through Use this model.
      const model = $<HTMLSelectElement>('claudeModel');
      model.value = 'sonnet';
      model.dispatchEvent(new Event('input', { bubbles: true }));
      expect(text('save-top-status')).toBe(UNSAVED_TEXT);
      $<HTMLTableElement>('speed-results').tBodies[0]!.rows[1]!.querySelector('button')!.click();
      await flush();
      expect(text('save-top-status')).toBe('Saved.');
    });

    it('waits for Use Claude before it offers to send anything', async () => {
      const deps = fakeDeps(fakeClient());
      const page = await initOptionsPage(document, deps);
      await pick('claude');
      await page.speedTest();
      expect(warning().hidden).toBe(true);
      expect(text('speed-status')).toBe('Press Use Claude first.');
      await page.runClaudeSpeedTest();
      expect(deps.claude.client).not.toHaveBeenCalled();
    });
  });
});
