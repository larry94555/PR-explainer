// The settings page: the Ollama URL, a model dropdown filled from the server,
// temperature, max response length, context size, how long to keep the model
// loaded (PR 8.3), Explain on hover (PR 8.7, on by default from PR 11.2) and
// its Hover wait (PR 11.2), Explain ahead (PR 9.10; Off,
// Lines on screen or Whole PR from PR 10.6), Requests at once, Background
// work on battery (PR 11.3; Pause or Keep going), Let the
// model think (PR 9.5), the Debug section (Show prompt, PR 6.2, and Debug
// window, PR 9.3), Save (at the top too, with an Unsaved changes note, PR
// 11.14), and Test connection. Under the model, a line says
// whether it is a reasoning model and whether its thinking is on (PR 9.5). The
// Speed section (PR 8.6) says whether the picked model runs on the GPU, and its
// Speed test times each coding model and lets the user pick the fastest
// (src/llm/speedTest.ts). Chat model (PR 9.14) picks another model for chat
// questions, "Same as explanations" by default, with a note on the memory two
// loaded models need when another one is picked. Keep answers for (PR 10.9)
// sets how long answers are kept after Chrome closes, and Clear saved answers
// asks the service worker to empty them. Make Ollama faster (PR 11.7) lists
// Ollama settings that can speed it up, with the command for this computer,
// and its Measure button times the picked model and keeps the result, so a
// time from after a change shows next to the one from before. The Speed
// test table's Liked column (PR 11.12) shows how often each model's answers
// got 👍 (src/ratings.ts), overall and by kind, and Export ratings saves the
// ratings as a file that `npm run bench -- --ratings <file>` reads.
// Model server's third choice, Claude (your subscription) (PR 12.3), first
// shows a notice in the page that code will be sent to Anthropic, and is
// only saved once the user presses Use Claude; then the page shows Claude
// Code's state from the helper, and Model and Chat model pick Claude Opus,
// Sonnet or Haiku, kept apart from the Ollama models. The Ollama-only parts
// of the page are hidden while Claude is picked, and Ollama is not asked.
//
// All page logic lives here and takes its dependencies as parameters, so the
// tests can run it against options.html in jsdom with fakes. main.ts wires in
// the real settings module and LLM client.
//
// The page talks to the LLM directly instead of through the service worker.
// It is an extension page, so it has the same host permissions as the worker,
// and calling the client here keeps the typed LlmError (its `kind`), which
// describeLlmError turns into a message and a fix. Content scripts still never
// call the LLM.

import { availabilityText, type BuiltInAvailability } from '../llm/chromeAiClient';
import {
  claudeModelLabel,
  isClaudeModel,
  type ClaudeModel,
  type StatusReply,
} from '../llm/claudeCodeClient';
import { describeLlmError, type ErrorContext, type Platform } from '../llm/describeLlmError';
import { gpuStatus } from '../llm/gpuStatus';
import { MIN_NUM_CTX } from '../llm/numCtx';
import {
  compareMeasurements,
  fastestUnderGoal,
  measurementFrom,
  measurementsFor,
  rankResults,
  CLAUDE_SPEED_TEST_MODELS,
  CLAUDE_SPEED_TEST_WARNING,
  runSpeedTest,
  speedTestModels,
  type Measurement,
  type SpeedResult,
} from '../llm/speedTest';
import { commandShell, restartStep, setCommand, SPEED_TIPS } from '../llm/speedTips';
import { thinkOption } from '../llm/contextSize';
import {
  LATENCY_GOAL_MS,
  LATENCY_GOAL_SECONDS,
  SMALL_CODING_MODEL,
  TINY_CODING_MODEL,
} from '../llm/latencyGoal';
import { isSameModel, thinkingSupport, type LlmClient, type ThinkingSupport } from '../llm/types';
import {
  DEFAULT_SETTINGS,
  SettingsValidationError,
  validateSettings,
  hasOwnChatModel,
  type Settings,
  type SettingsField,
  type SettingsIssue,
} from '../settings';
import {
  formatLiked,
  formatLikedByKind,
  MIN_RATINGS_FOR_SHARE,
  modelLiked,
  ratingsExport,
  ratingsFileName,
  type Rating,
} from '../ratings';

export interface OptionsPageDeps {
  getSettings(): Promise<Settings>;
  saveSettings(update: Partial<Settings>): Promise<Settings>;
  createClient(settings: Pick<Settings, 'llmUrl'>): LlmClient;
  /** Milliseconds, for timing the test reply. Defaults to performance.now. */
  now?: () => number;
  /** Picks the right commands in error fixes. Defaults to "other". */
  platform?: Platform;
  /**
   * Empties the explanation cache and the answers saved on disk (PR 10.9),
   * in the service worker, which owns both.
   */
  clearSavedAnswers(): Promise<void>;
  /** Removes every answer rating (PR 11.11), in the service worker, which owns them. */
  clearRatings(): Promise<void>;
  /** Every saved rating (PR 11.12), for the Speed test's Liked column and Export ratings. */
  loadRatings(): Promise<Rating[]>;
  /** Offers `text` as a file named `name` for the user to save (Export ratings, PR 11.12). */
  saveFile(name: string, text: string): void;
  /** The saved Measure results, oldest first (PR 11.7). */
  loadMeasurements(): Promise<Measurement[]>;
  /** Saves one Measure result and returns the list as now kept. */
  saveMeasurement(measurement: Measurement): Promise<Measurement[]>;
  /** The time of a measurement, in milliseconds since 1970. Defaults to Date.now. */
  clock?: () => number;
  /**
   * Chrome's built-in model (PR 11.13), asked from this page: whether this
   * computer can use it, and its download, which Chrome starts only right
   * after a button press. Left out: this Chrome has none.
   */
  builtIn?: BuiltInModelPage;
  /** Claude through the user's own Claude Code (PR 12.3), reached through the helper. */
  claude: ClaudePage;
}

export interface ClaudePage {
  /** Whether Use Claude was pressed on this computer (chrome.storage.local, never synced). */
  consent(): Promise<boolean>;
  /** Keeps this computer's Use Claude. */
  accept(): Promise<void>;
  /**
   * Whether background work for Claude was accepted on this computer (PR
   * 12.5): the question asked when Explain on hover or Explain ahead is
   * first turned on for Claude. Left out: never accepted.
   */
  backgroundConsent?(): Promise<boolean>;
  /** Keeps this computer's yes to that question (PR 12.5). */
  acceptBackground?(): Promise<void>;
  /** Claude Code's state from the helper's `status`; sends no prompt. */
  status(): Promise<StatusReply>;
  /** The client Test connection asks. */
  client(): LlmClient;
}

export interface BuiltInModelPage {
  availability(): Promise<BuiltInAvailability>;
  /** Downloads the model; `onProgress` gets 0 to 1. */
  download(onProgress: (loaded: number) => void): Promise<void>;
}

export const TEST_PROMPT = 'Reply with OK';
/** Beside both Save buttons once a setting is changed and not yet saved (PR 11.14). */
export const UNSAVED_TEXT = 'Unsaved changes. Click Save to apply them.';
/** Beside both Save buttons after a save. */
export const SAVED_TEXT = 'Saved.';
// A test reply is only a sign of life; a short limit keeps it fast.
const TEST_MAX_TOKENS = 32;
// Long replies are cut so the status line stays readable.
const MAX_REPLY_CHARS = 200;

export interface OptionsPage {
  refreshModels(): Promise<void>;
  save(): Promise<void>;
  testConnection(): Promise<void>;
  /** Shows whether the picked model runs on the GPU (PR 8.6). */
  checkGpu(): Promise<void>;
  /** Shows whether the picked model is a reasoning model and its thinking is on (PR 9.5). */
  checkThinking(): Promise<void>;
  /**
   * Runs the Speed test (PR 8.6). Resolves when it finishes or is stopped.
   * With Claude (PR 12.6) it only shows the warning: runClaudeSpeedTest runs it.
   */
  speedTest(): Promise<void>;
  /** The warning's Run Speed test (PR 12.6): times Haiku, Sonnet and Opus. */
  runClaudeSpeedTest(): Promise<void>;
  /** Stops a running Speed test. */
  stopSpeedTest(): void;
  /** Clear saved answers (PR 10.9). */
  clearSavedAnswers(): Promise<void>;
  /** Clear ratings (PR 11.11). */
  clearRatings(): Promise<void>;
  /** Export ratings (PR 11.12). */
  exportRatings(): Promise<void>;
  /** Times the picked model and saves the result (PR 11.7). */
  measure(): Promise<void>;
  /** Shows whether this computer can use Chrome's built-in model (PR 11.13). */
  checkBuiltIn(): Promise<void>;
  /** The built-in model's Download button (PR 11.13). */
  downloadBuiltIn(): Promise<void>;
  /** Shows Claude Code's state (PR 12.3): Check again. */
  checkClaude(): Promise<void>;
  /** The notice's Use Claude (PR 12.3): saves Claude as the Model server. */
  acceptClaude(): Promise<void>;
  /** The notice's Cancel (PR 12.3): puts Model server back, saving nothing. */
  cancelClaude(): Promise<void>;
}

function el<T extends HTMLElement>(doc: Document, id: string): T {
  const found = doc.getElementById(id);
  if (!found) throw new Error(`options.html is missing #${id}`);
  return found as T;
}

/** Loads the saved settings into the form, fills the model list, and wires up the buttons. */
export async function initOptionsPage(doc: Document, deps: OptionsPageDeps): Promise<OptionsPage> {
  const now = deps.now ?? (() => performance.now());
  const form = el<HTMLFormElement>(doc, 'settings-form');
  const serverSelect = el<HTMLSelectElement>(doc, 'modelServer');
  const builtInPanel = el(doc, 'builtin-panel');
  const builtInStatus = el(doc, 'builtin-status');
  const builtInDownload = el<HTMLButtonElement>(doc, 'builtin-download');
  const builtInProgress = el<HTMLProgressElement>(doc, 'builtin-progress');
  const claudeNotice = el(doc, 'claude-notice');
  const claudeAccept = el<HTMLButtonElement>(doc, 'claude-accept');
  const claudeCancel = el<HTMLButtonElement>(doc, 'claude-cancel');
  const claudePanel = el(doc, 'claude-panel');
  const claudeStatus = el(doc, 'claude-status');
  const claudeCheckButton = el<HTMLButtonElement>(doc, 'claude-check');
  const claudeModelSelect = el<HTMLSelectElement>(doc, 'claudeModel');
  const claudeChatModelSelect = el<HTMLSelectElement>(doc, 'claudeChatModel');
  // Claude's own Context size, Explain on hover and Explain ahead (PR 12.5).
  const claudeContextInput = el<HTMLInputElement>(doc, 'claudeContextTokens');
  const claudeHoverInput = el<HTMLInputElement>(doc, 'claudeExplainOnHover');
  const claudeAheadSelect = el<HTMLSelectElement>(doc, 'claudeExplainAhead');
  const claudeBackgroundNotice = el(doc, 'claude-background-notice');
  const claudeBackgroundAccept = el<HTMLButtonElement>(doc, 'claude-background-accept');
  const claudeBackgroundCancel = el<HTMLButtonElement>(doc, 'claude-background-cancel');
  const urlInput = el<HTMLInputElement>(doc, 'llmUrl');
  const modelSelect = el<HTMLSelectElement>(doc, 'model');
  const chatModelSelect = el<HTMLSelectElement>(doc, 'chatModel');
  const chatModelNote = el(doc, 'chat-model-note');
  const chatPlaceSelect = el<HTMLSelectElement>(doc, 'chatOpensIn');
  const temperatureInput = el<HTMLInputElement>(doc, 'temperature');
  const temperatureValue = el<HTMLOutputElement>(doc, 'temperature-value');
  const maxTokensInput = el<HTMLInputElement>(doc, 'maxResponseTokens');
  const contextInput = el<HTMLInputElement>(doc, 'contextTokens');
  const keepAliveInput = el<HTMLInputElement>(doc, 'keepAliveMinutes');
  const hoverInput = el<HTMLInputElement>(doc, 'explainOnHover');
  const hoverWaitInput = el<HTMLInputElement>(doc, 'hoverWaitMs');
  const aheadSelect = el<HTMLSelectElement>(doc, 'explainAhead');
  const requestsInput = el<HTMLInputElement>(doc, 'requestsAtOnce');
  const batterySelect = el<HTMLSelectElement>(doc, 'backgroundOnBattery');
  const skipInput = el<HTMLTextAreaElement>(doc, 'skipInBackground');
  const keepAnswersInput = el<HTMLInputElement>(doc, 'keepAnswersDays');
  const clearButton = el<HTMLButtonElement>(doc, 'clear-answers');
  const clearStatus = el(doc, 'clear-status');
  const clearRatingsButton = el<HTMLButtonElement>(doc, 'clear-ratings');
  const exportRatingsButton = el<HTMLButtonElement>(doc, 'export-ratings');
  const ratingsStatus = el(doc, 'ratings-status');
  const thinkInput = el<HTMLInputElement>(doc, 'letModelThink');
  const streamInput = el<HTMLInputElement>(doc, 'streamAnswers');
  const thinkingLine = el(doc, 'thinking-status');
  const showPromptInput = el<HTMLInputElement>(doc, 'showPrompt');
  const debugWindowInput = el<HTMLInputElement>(doc, 'debugWindow');
  const refreshButton = el<HTMLButtonElement>(doc, 'refresh-models');
  const testButton = el<HTMLButtonElement>(doc, 'test-connection');
  const saveButton = el<HTMLButtonElement>(doc, 'save');
  const modelsStatus = el(doc, 'models-status');
  const saveStatus = el(doc, 'save-status');
  // Save at the top of the page too (PR 11.14), with its own status line.
  const saveTopButton = el<HTMLButtonElement>(doc, 'save-top');
  const saveTopStatus = el(doc, 'save-top-status');
  const testStatus = el(doc, 'test-status');
  const gpuLine = el(doc, 'gpu-status');
  const speedButton = el<HTMLButtonElement>(doc, 'speed-test');
  const stopButton = el<HTMLButtonElement>(doc, 'speed-stop');
  const speedStatus = el(doc, 'speed-status');
  const speedTable = el<HTMLTableElement>(doc, 'speed-results');
  // The warning before a Speed test with Claude (PR 12.6).
  const speedClaudeNotice = el(doc, 'speed-claude-notice');
  const speedClaudeRun = el<HTMLButtonElement>(doc, 'speed-claude-run');
  const speedClaudeCancel = el<HTMLButtonElement>(doc, 'speed-claude-cancel');
  el(doc, 'speed-claude-text').textContent = CLAUDE_SPEED_TEST_WARNING;
  const measureButton = el<HTMLButtonElement>(doc, 'measure');
  const measureStatus = el(doc, 'measure-status');
  const measureTable = el<HTMLTableElement>(doc, 'measure-results');
  const measureCompare = el(doc, 'measure-compare');

  // --- Reading and writing the form ---

  function fillForm(settings: Settings): void {
    serverSelect.value = settings.modelServer;
    urlInput.value = settings.llmUrl;
    setModelOptions(null, settings.model);
    setChatModelOptions(null, settings.chatModel);
    claudeModelSelect.value = settings.claudeModel;
    claudeChatModelSelect.value = settings.claudeChatModel;
    showClaudeAbout();
    fillClaudeBackground(settings);
    chatPlaceSelect.value = settings.chatOpensIn;
    temperatureInput.value = String(settings.temperature);
    temperatureValue.textContent = String(settings.temperature);
    maxTokensInput.value = String(settings.maxResponseTokens);
    // Automatic (0) shows as an empty box with "Automatic" as its placeholder.
    contextInput.value = settings.contextTokens > 0 ? String(settings.contextTokens) : '';
    keepAliveInput.value = String(settings.keepAliveMinutes);
    hoverInput.checked = settings.explainOnHover;
    hoverWaitInput.value = String(settings.hoverWaitMs);
    aheadSelect.value = settings.explainAhead;
    requestsInput.value = String(settings.requestsAtOnce);
    batterySelect.value = settings.backgroundOnBattery;
    skipInput.value = settings.skipInBackground;
    keepAnswersInput.value = String(settings.keepAnswersDays);
    thinkInput.checked = settings.letModelThink;
    streamInput.checked = settings.streamAnswers;
    showPromptInput.checked = settings.showPrompt;
    debugWindowInput.checked = settings.debugWindow;
  }

  function readForm(): Settings {
    const maxTokens = maxTokensInput.value.trim();
    const contextTokens = contextInput.value.trim();
    const keepAlive = keepAliveInput.value.trim();
    const requests = requestsInput.value.trim();
    const keepAnswers = keepAnswersInput.value.trim();
    const hoverWait = hoverWaitInput.value.trim();
    return {
      modelServer: serverSelect.value as Settings['modelServer'],
      llmUrl: urlInput.value.trim().replace(/\/+$/, ''),
      model: modelSelect.value,
      chatModel: chatModelSelect.value,
      claudeModel: claudeModelSelect.value as ClaudeModel,
      claudeChatModel: claudeChatModelSelect.value as ClaudeModel,
      claudeExplainOnHover: claudeHoverInput.checked,
      claudeExplainAhead: claudeAheadSelect.value as Settings['claudeExplainAhead'],
      // An empty box means 32000 (CLAUDE_CONTEXT_TOKENS).
      claudeContextTokens:
        claudeContextInput.value.trim() === '' ? 0 : Number(claudeContextInput.value.trim()),
      chatOpensIn: chatPlaceSelect.value as Settings['chatOpensIn'],
      temperature: Number(temperatureInput.value),
      // An empty box becomes NaN so validation reports it instead of using 0.
      maxResponseTokens: maxTokens === '' ? NaN : Number(maxTokens),
      // An empty box means automatic.
      contextTokens: contextTokens === '' ? 0 : Number(contextTokens),
      keepAliveMinutes: keepAlive === '' ? NaN : Number(keepAlive),
      explainOnHover: hoverInput.checked,
      hoverWaitMs: hoverWait === '' ? NaN : Number(hoverWait),
      explainAhead: aheadSelect.value as Settings['explainAhead'],
      requestsAtOnce: requests === '' ? NaN : Number(requests),
      backgroundOnBattery: batterySelect.value as Settings['backgroundOnBattery'],
      skipInBackground: skipInput.value,
      keepAnswersDays: keepAnswers === '' ? NaN : Number(keepAnswers),
      letModelThink: thinkInput.checked,
      streamAnswers: streamInput.checked,
      showPrompt: showPromptInput.checked,
      debugWindow: debugWindowInput.checked,
    };
  }

  function showIssues(issues: SettingsIssue[]): void {
    for (const p of doc.querySelectorAll<HTMLElement>('[data-error-for]')) {
      const field = p.dataset.errorFor as SettingsField;
      p.textContent = issues.find((i) => i.field === field)?.message ?? '';
    }
  }

  // Checks the form without saving. Returns the values, or null after showing
  // the problems.
  function validForm(fields: SettingsField[]): Settings | null {
    const values = readForm();
    const issues = validateSettings(values).filter((i) => fields.includes(i.field));
    showIssues(issues);
    return issues.length === 0 ? values : null;
  }

  // Lists `names` (null while the server's list is unknown), keeping `selected`
  // chosen. A saved model the server does not have stays in the list, marked,
  // so it is not silently replaced.
  function setModelOptions(names: string[] | null, selected: string): void {
    const options: HTMLOptionElement[] = [];
    if (!selected) options.push(new Option('Choose a model', ''));
    for (const name of names ?? []) options.push(new Option(name, name));
    if (selected && !names?.includes(selected)) {
      const label = names ? `${selected} (not installed)` : selected;
      options.push(new Option(label, selected));
    }
    modelSelect.replaceChildren(...options);
    modelSelect.value = selected;
  }

  // The Chat model list (PR 9.14): "Same as explanations" first, then the
  // same models as Model, keeping a saved one the server does not have.
  function setChatModelOptions(names: string[] | null, selected: string): void {
    const options = [new Option(SAME_AS_EXPLANATIONS, '')];
    for (const name of names ?? []) options.push(new Option(name, name));
    if (selected && !names?.includes(selected)) {
      const label = names ? `${selected} (not installed)` : selected;
      options.push(new Option(label, selected));
    }
    chatModelSelect.replaceChildren(...options);
    chatModelSelect.value = selected;
    showChatModelNote();
  }

  // The note under Chat model: what two loaded models cost, only while chat
  // has a model of its own.
  function showChatModelNote(): void {
    const model = modelSelect.value;
    const chatModel = chatModelSelect.value;
    const own = model !== '' && hasOwnChatModel({ model, chatModel });
    chatModelNote.hidden = !own;
    chatModelNote.textContent = own ? chatModelNoteText(model, chatModel) : '';
  }

  // Shows "<prefix> <message>" and, on its own line, the fix, with `commands`
  // as code so they are easy to spot and copy.
  function showLlmError(
    target: HTMLElement,
    prefix: string,
    error: unknown,
    context: ErrorContext,
  ): void {
    const { message, fix } = describeLlmError(error, { ...context, platform: deps.platform });
    const fixLine = doc.createElement('span');
    fixLine.className = 'fix';
    fixLine.append(...withCode(doc, fix));
    target.replaceChildren(`${prefix} ${message} `, fixLine);
  }

  // --- Actions ---

  // Each refresh gets a number so a slow, older reply cannot overwrite a newer one.
  let refreshCount = 0;
  async function refreshModels(): Promise<void> {
    // Counted before validating, so a bad URL also makes a pending load stale.
    const thisRefresh = ++refreshCount;
    const values = validForm(['llmUrl']);
    if (!values) {
      modelsStatus.textContent = 'Fix the URL to load models.';
      return;
    }
    modelsStatus.textContent = `Loading models from ${values.llmUrl}…`;
    try {
      const models = await deps.createClient(values).listModels();
      if (thisRefresh !== refreshCount) return;
      // Read the selection now, in case the user changed it while loading.
      const names = models.map((m) => m.name);
      setModelOptions(names, modelSelect.value);
      setChatModelOptions(names, chatModelSelect.value);
      modelsStatus.textContent =
        models.length === 0
          ? 'No models installed. Run `ollama pull qwen2.5-coder:7b`, then click Refresh.'
          : `${models.length} model${models.length === 1 ? '' : 's'} found.`;
      await Promise.all([checkGpu(), checkThinking()]);
    } catch (error) {
      if (thisRefresh !== refreshCount) return;
      showLlmError(modelsStatus, 'Could not load models.', error, { url: values.llmUrl });
    }
  }

  // Both Save buttons share one status, shown beside each of them.
  function showSaveStatus(text: string, unsaved = false): void {
    for (const status of [saveStatus, saveTopStatus]) {
      status.textContent = text;
      status.classList.toggle('unsaved', unsaved);
    }
  }
  function setSaving(saving: boolean): void {
    saveButton.disabled = saving;
    saveTopButton.disabled = saving;
  }

  // Any change in the form is only kept once Save is clicked (PR 11.14).
  // Counted, so a save can tell whether the form changed while it ran.
  let edits = 0;
  function markUnsaved(): void {
    edits++;
    showSaveStatus(UNSAVED_TEXT, true);
  }

  async function save(): Promise<void> {
    // Claude is only saved through the notice's Use Claude (PR 12.3).
    if (accepting) return;
    if (claudePending()) {
      showSaveStatus('Not saved. Press Use Claude to send code to Claude, or Cancel.', true);
      return;
    }
    // Background work for Claude waits for its question (PR 12.5).
    if (!claudeBackgroundNotice.hidden) {
      showSaveStatus('Not saved. Press Turn on or Keep off first.', true);
      return;
    }
    showSaveStatus('');
    setSaving(true);
    const editsBefore = edits;
    try {
      const saved = await deps.saveSettings(applicable(readForm()));
      showIssues([]);
      // A change made while saving was not saved (review on #83): keep it in
      // the form, and keep saying so.
      if (edits !== editsBefore) {
        showSaveStatus(UNSAVED_TEXT, true);
        return;
      }
      lastSaved = saved;
      urlInput.value = saved.llmUrl;
      contextInput.value = saved.contextTokens > 0 ? String(saved.contextTokens) : '';
      claudeContextInput.value =
        saved.claudeContextTokens > 0 ? String(saved.claudeContextTokens) : '';
      // With Claude, the hidden Ollama fields were not saved: show the saved ones again.
      if (saved.modelServer === 'claude') fillOllamaFields(saved);
      showSaveStatus(SAVED_TEXT);
      // The Speed test's In use follows what was saved, and Use this model's
      // note is out of date after a full save, whichever server it named;
      // anything the test wrote since stays (review on #91).
      if (modelNote !== null && speedStatus.textContent === modelNote) speedStatus.textContent = '';
      modelNote = null;
      showResults(lastResults);
    } catch (error) {
      if (error instanceof SettingsValidationError) {
        showIssues(error.issues);
        showSaveStatus('Not saved. Fix the problems above.', true);
      } else {
        showSaveStatus(`Not saved: ${errorMessage(error)}`, true);
      }
    } finally {
      setSaving(false);
    }
  }

  // Empties both caches (PR 10.9). The next click on any line asks the model.
  async function clearSavedAnswers(): Promise<void> {
    clearButton.disabled = true;
    clearStatus.textContent = 'Clearing…';
    try {
      await deps.clearSavedAnswers();
      clearStatus.textContent = 'Saved answers cleared. The next click on a line asks the model.';
    } catch (error) {
      clearStatus.textContent = `Could not clear saved answers: ${errorMessage(error)}`;
    } finally {
      clearButton.disabled = false;
    }
  }

  // Removes every 👍 and 👎 (PR 11.11).
  async function clearRatings(): Promise<void> {
    clearRatingsButton.disabled = true;
    ratingsStatus.textContent = 'Clearing…';
    try {
      await deps.clearRatings();
      ratingsStatus.textContent = 'Ratings cleared.';
      setRatings([]);
      showResults(lastResults);
    } catch (error) {
      ratingsStatus.textContent = `Could not clear ratings: ${errorMessage(error)}`;
    } finally {
      clearRatingsButton.disabled = false;
    }
  }

  // Saves every rating as JSON (PR 11.12), for `npm run bench -- --ratings`.
  async function exportRatings(): Promise<void> {
    exportRatingsButton.disabled = true;
    try {
      const read = ++ratingsRead;
      const list = await deps.loadRatings();
      if (read === ratingsRead) setRatings(list);
      showResults(lastResults);
      if (!list.length) {
        ratingsStatus.textContent = 'There are no ratings to export yet.';
        return;
      }
      const date = new Date((deps.clock ?? Date.now)());
      deps.saveFile(ratingsFileName(date), JSON.stringify(ratingsExport(list, date), null, 2));
      ratingsStatus.textContent = `Exported ${list.length} ${list.length === 1 ? 'rating' : 'ratings'}.`;
    } catch (error) {
      ratingsStatus.textContent = `Could not export ratings: ${errorMessage(error)}`;
    } finally {
      exportRatingsButton.disabled = false;
    }
  }

  // The ratings behind the Liked column (PR 11.12). A failure to read them
  // leaves the column as it was: it is a hint, not part of the test.
  let ratings: Rating[] = [];
  // Counts reads and changes, so a read that finishes after a newer read, a
  // Clear ratings or an export cannot put back an older list (review on #81).
  let ratingsRead = 0;
  function setRatings(list: Rating[]): void {
    ratingsRead++;
    ratings = list;
  }
  async function loadRatings(): Promise<void> {
    const read = ++ratingsRead;
    try {
      const list = await deps.loadRatings();
      if (read === ratingsRead) setRatings(list);
    } catch {
      // Keep what was there.
    }
  }

  function likedCell(model: string): HTMLTableCellElement {
    const liked = modelLiked(ratings, model, resultsClaude ? 'claude' : 'local');
    const td = cell(doc, formatLiked(liked.all), 'liked');
    const { liked: up, total } = liked.all;
    td.title =
      total === 0
        ? `No answers from ${model} have been rated yet.`
        : total < MIN_RATINGS_FOR_SHARE
          ? `${up} of ${total} rated answers liked. The share shows from ${MIN_RATINGS_FOR_SHARE} ratings.`
          : `${up} of ${total} rated answers liked.`;
    // One line for each kind with ratings, such as "Whole hunk – (4)".
    for (const kind of liked.byKind) {
      const line = doc.createElement('span');
      line.className = 'kind';
      line.textContent = formatLikedByKind({ all: liked.all, byKind: [kind] });
      td.append(line);
    }
    return td;
  }

  // Uses what is in the form, saved or not, so a setup can be tried before saving.
  async function testConnection(): Promise<void> {
    if (serverSelect.value === 'claude') return testClaude();
    const values = validForm(['llmUrl', 'temperature', 'maxResponseTokens', 'keepAliveMinutes']);
    if (!values) {
      testStatus.textContent = 'Fix the problems above, then test again.';
      return;
    }
    if (!values.model) {
      testStatus.textContent = 'Choose a model first.';
      return;
    }
    testButton.disabled = true;
    testStatus.textContent = `Asking ${values.model}…`;
    const started = now();
    try {
      const reply = await deps.createClient(values).chat([{ role: 'user', content: TEST_PROMPT }], {
        model: values.model,
        temperature: values.temperature,
        maxResponseTokens: Math.min(values.maxResponseTokens, TEST_MAX_TOKENS),
        keepAliveMinutes: values.keepAliveMinutes,
      });
      const ms = Math.round(now() - started);
      testStatus.textContent = `Reply from ${reply.model} in ${ms} ms: "${shorten(reply.content)}"`;
    } catch (error) {
      showLlmError(testStatus, 'Test failed.', error, {
        url: values.llmUrl,
        model: values.model,
      });
    } finally {
      testButton.disabled = false;
    }
  }

  // Each check gets a number so a slow, older reply cannot overwrite a newer one.
  let gpuCount = 0;
  async function checkGpu(): Promise<void> {
    const thisCheck = ++gpuCount;
    const values = validForm(['llmUrl']);
    const model = modelSelect.value;
    if (!values || !model) {
      gpuLine.replaceChildren();
      return;
    }
    let text: string, fix: string, className: string;
    try {
      const running = await deps.createClient(values).runningModels();
      const found = running.find((m) => isSameModel(m.name, model));
      if (!found) {
        text = `${model} is not loaded right now, so it is not known whether it runs on the GPU.`;
        fix = 'Click Speed test, or open a PR, to load it.';
        className = '';
      } else {
        const status = gpuStatus(found);
        text = `Runs on: ${status.processor}. ${status.message}`;
        fix = status.fix;
        className = status.kind === 'gpu' ? 'gpu-ok' : 'gpu-warn';
      }
    } catch {
      // Test connection and the model list already explain a server that is down.
      text = '';
      fix = '';
      className = '';
    }
    if (thisCheck !== gpuCount) return;
    gpuLine.className = className;
    const fixLine = doc.createElement('span');
    fixLine.className = 'fix';
    fixLine.append(...withCode(doc, fix));
    gpuLine.replaceChildren(text, ...(fix ? [fixLine] : []));
  }

  // Whether each model can think, by server and model, so ticking the box
  // does not ask again. Only answers the server gave are kept.
  const thinkingKnown = new Map<string, ThinkingSupport | null | undefined>();
  let thinkingCount = 0;
  async function checkThinking(): Promise<void> {
    const thisCheck = ++thinkingCount;
    const values = validForm(['llmUrl']);
    const model = modelSelect.value;
    if (!values || !model) {
      thinkingLine.replaceChildren();
      return;
    }
    const key = `${values.llmUrl} ${model}`;
    let thinks: ThinkingSupport | null | undefined;
    if (thinkingKnown.has(key)) thinks = thinkingKnown.get(key);
    else {
      try {
        thinks = thinkingSupport(await deps.createClient(values).modelContext(model));
        thinkingKnown.set(key, thinks);
      } catch {
        // Test connection and the model list already explain a server that is down.
        if (thisCheck === thinkingCount) thinkingLine.replaceChildren();
        return;
      }
    }
    if (thisCheck !== thinkingCount) return;
    thinkingLine.textContent = thinkingText(model, thinks, thinkInput.checked);
  }

  let speedRun: AbortController | null = null;
  // Whether the running test is Claude's (PR 12.6): a change of Model server
  // to or from Claude abandons it (review on #91).
  let speedRunClaude = false;
  let lastResults: SpeedResult[] = [];

  // The fastest is only marked once every model has been timed, not while the
  // test runs or after it is stopped.
  let resultsFinal = false;
  // Whether the results shown are Claude's (PR 12.6), which have other columns.
  let resultsClaude = false;
  function showResults(
    results: readonly SpeedResult[],
    final = resultsFinal,
    claude = resultsClaude,
  ): void {
    lastResults = [...results];
    resultsFinal = final;
    resultsClaude = claude;
    const pick = final ? fastestUnderGoal(results) : undefined;
    // In use only when the saved settings explain with this server and this
    // model; saved as the server's model while another server is saved, the
    // row says so (review on #91).
    const inUse = claude ? lastSaved.claudeModel : lastSaved.model;
    const active = claude ? lastSaved.modelServer === 'claude' : lastSaved.modelServer === 'ollama';
    const seconds = (ms: number | undefined) =>
      ms === undefined ? '–' : `${(ms / 1000).toFixed(1)} s`;
    const rows = rankResults(results).map((result) => {
      const row = doc.createElement('tr');
      const name = doc.createElement('td');
      name.textContent = claude ? claudeModelLabel(result.model) : result.model;
      if (result.status === 'done' && result.answeredBy) {
        name.title = `Answered by ${result.answeredBy}`;
      }
      if (result.model === pick) {
        row.className = 'pick';
        const badge = doc.createElement('span');
        badge.className = 'badge';
        badge.textContent = `Fastest under ${LATENCY_GOAL_SECONDS} s`;
        name.append(badge);
      }
      row.append(name);
      if (result.status === 'done') {
        if (claude) {
          row.append(
            cell(doc, seconds(result.firstWordMs), 'num'),
            cell(doc, seconds(result.totalMs), 'num'),
          );
        } else {
          row.append(
            cell(doc, seconds(result.totalMs), 'num'),
            cell(doc, result.tokensPerSecond?.toFixed(1) ?? '–', 'num'),
            cell(doc, result.gpu?.processor ?? '–'),
          );
          if (result.gpu && result.gpu.kind !== 'gpu') row.cells[3]!.title = result.gpu.message;
        }
        const action = doc.createElement('td');
        if (result.model === inUse) {
          const server = claude ? 'Claude' : 'Ollama';
          action.textContent = active ? 'In use' : `${server}'s model`;
          if (!active) {
            action.title = `Explanations use this once Model server on ${server} is saved.`;
          }
        } else {
          const use = doc.createElement('button');
          use.type = 'button';
          use.textContent = 'Use this model';
          use.addEventListener(
            'click',
            () =>
              void (claude ? useClaudeModel(result.model as ClaudeModel) : useModel(result.model)),
          );
          action.append(use);
        }
        row.append(likedCell(result.model), action);
      } else {
        const why = cell(doc, result.status === 'failed' ? `Failed: ${result.message}` : 'Stopped');
        why.colSpan = claude ? 2 : 3;
        row.append(why, likedCell(result.model), doc.createElement('td'));
      }
      return row;
    });
    speedTable.tBodies[0]!.replaceChildren(...rows);
    speedTable.hidden = rows.length === 0;
  }

  // Use this model with Claude (PR 12.6): saves only the explanation model,
  // so other unsaved changes stay unsaved. Claude has nothing to load.
  async function useClaudeModel(model: ClaudeModel): Promise<void> {
    const label = claudeModelLabel(model);
    let saved: Settings;
    try {
      saved = await deps.saveSettings({ claudeModel: model });
    } catch (error) {
      speedStatus.textContent = `Could not switch to ${label}: ${errorMessage(error)}`;
      return;
    }
    // The form first, so the baseline is compared with what it now shows (review on #91).
    claudeModelSelect.value = model;
    showClaudeAbout();
    afterPartialSave(saved);
    // Only Claude's model was saved: say whether explanations use it yet (review on #91).
    showModelNote(
      saved.modelServer === 'claude'
        ? `Now explaining with ${label}. Saved.`
        : `Saved ${label} as Claude's model. Explanations still use ${serverName(saved.modelServer)} until you save Model server as Claude.`,
    );
    showResults(lastResults);
  }

  // After Use this model saved one field (review on #91): that is the saved
  // baseline now, and the form's other changes stay unsaved.
  // What Use this model last said in the Speed test's status, until a full Save.
  let modelNote: string | null = null;
  function showModelNote(text: string): void {
    modelNote = text;
    speedStatus.textContent = text;
  }
  function afterPartialSave(saved: Settings): void {
    lastSaved = saved;
    if (formMatchesSaved()) showSaveStatus(SAVED_TEXT);
    else showSaveStatus(UNSAVED_TEXT, true);
  }

  // Saves only the model, so other unsaved changes in the form stay unsaved,
  // then loads it the way the warm-up does (PR 8.3), since the test unloaded
  // every model but the one picked before.
  async function useModel(model: string): Promise<void> {
    let saved: Settings;
    try {
      saved = await deps.saveSettings({ model });
    } catch (error) {
      speedStatus.textContent = `Could not switch to ${model}: ${errorMessage(error)}`;
      return;
    }
    if (![...modelSelect.options].some((o) => o.value === model)) {
      modelSelect.append(new Option(model, model));
    }
    modelSelect.value = model;
    afterPartialSave(saved);
    showModelNote(
      saved.modelServer === 'ollama'
        ? `Now using ${model}. Saved.`
        : `Saved ${model} as the Ollama model. Explanations still use ${serverName(saved.modelServer)} until you save Model server as Ollama.`,
    );
    showResults(lastResults);
    showMeasurements();
    if (saved.keepAliveMinutes > 0) {
      try {
        await deps.createClient(saved).loadModel(model, {
          keepAliveMinutes: saved.keepAliveMinutes,
          contextTokens: saved.contextTokens > 0 ? saved.contextTokens : MIN_NUM_CTX,
        });
      } catch {
        // The first click loads it instead.
      }
    }
    await Promise.all([checkGpu(), checkThinking()]);
  }

  function summary(
    results: readonly SpeedResult[],
    stopped: boolean,
    picked: { model: string; thinks: boolean } | undefined,
  ): string {
    const ranked = rankResults(results);
    const fastest = ranked[0];
    if (stopped) return 'Stopped.';
    // Every model failed, often out of memory on a laptop: a small model may still fit.
    if (fastest?.status !== 'done')
      return `No model answered. See the table for why. ${smallModelSuggestion(results)}`;
    const time = `${(fastest.totalMs / 1000).toFixed(1)} s`;
    if (fastest.totalMs < LATENCY_GOAL_MS)
      return `Fastest under ${LATENCY_GOAL_SECONDS} seconds: ${fastest.model} (${time}).`;
    const reasoning = picked?.thinks
      ? ` ${picked.model}, the model picked above, is a reasoning model: even with thinking off ` +
        'it is bigger and slower than a small coding model.'
      : '';
    return (
      `No model answered in under ${LATENCY_GOAL_SECONDS} seconds; the fastest was ${fastest.model} at ${time}. ` +
      `${smallModelSuggestion(results)}${reasoning}`
    );
  }

  // Whether the model picked in the settings is a reasoning model, from what
  // the line under the model already looked up (PR 9.5); no extra request.
  function pickedModel(llmUrl: string, model: string): { model: string; thinks: boolean } {
    const thinks = thinkingKnown.get(`${llmUrl} ${model}`);
    return { model, thinks: Boolean(thinks) };
  }

  async function speedTest(): Promise<void> {
    if (speedRun) return;
    if (serverSelect.value === 'claude') {
      // Three requests that count against the plan: say so first (PR 12.6).
      if (claudePending()) {
        speedStatus.textContent = 'Press Use Claude first.';
        return;
      }
      speedStatus.textContent = '';
      speedClaudeNotice.hidden = false;
      speedClaudeCancel.focus();
      return;
    }
    const values = validForm([
      'llmUrl',
      'temperature',
      'maxResponseTokens',
      'contextTokens',
      'keepAliveMinutes',
    ]);
    if (!values) {
      speedStatus.textContent = 'Fix the problems above, then try again.';
      return;
    }
    const run = new AbortController();
    speedRun = run;
    speedRunClaude = false;
    // Only the run still shown may write to the page (review on #91).
    const shown = () => speedRun === run;
    // Ratings given since the page opened count too.
    void loadRatings().then(() => showResults(lastResults));
    speedButton.disabled = true;
    measureButton.disabled = true;
    stopButton.hidden = false;
    showResults([], false);
    speedStatus.textContent = 'Listing models…';
    try {
      const client = deps.createClient(values);
      let models: string[];
      try {
        models = speedTestModels(await client.listModels({ signal: run.signal }));
      } catch (error) {
        if (!shown()) return;
        if (run.signal.aborted) {
          speedStatus.textContent = 'Stopped.';
        } else {
          showLlmError(speedStatus, 'Could not list models.', error, { url: values.llmUrl });
        }
        return;
      }
      if (!shown()) return;
      if (models.length === 0) {
        speedStatus.replaceChildren(
          ...withCode(
            doc,
            `No models installed. Run \`ollama pull ${SMALL_CODING_MODEL}\`, then try again.`,
          ),
        );
        return;
      }
      const results = await runSpeedTest({
        client,
        models,
        current: values.model,
        temperature: values.temperature,
        maxResponseTokens: values.maxResponseTokens,
        keepAliveMinutes: values.keepAliveMinutes,
        contextTokens: values.contextTokens,
        signal: run.signal,
        now,
        onProgress: (sofar, next) => {
          if (!shown()) return;
          showResults(sofar, false);
          if (next && !run.signal.aborted) {
            speedStatus.textContent = `Timing ${next} (${sofar.length + 1} of ${models.length})…`;
          }
        },
      });
      if (!shown()) return;
      showResults(results, !run.signal.aborted);
      speedStatus.replaceChildren(
        ...withCode(
          doc,
          summary(results, run.signal.aborted, pickedModel(values.llmUrl, values.model)),
        ),
      );
    } finally {
      if (shown()) endSpeedRun();
    }
    await checkGpu();
  }

  // The Speed test's buttons back as they were, with no test running.
  function endSpeedRun(): void {
    speedRun = null;
    speedButton.disabled = false;
    measureButton.disabled = false;
    stopButton.hidden = true;
  }

  // With Claude (PR 12.6): one short explanation on each of Haiku, Sonnet and
  // Opus through the helper, timed to the first word and to the whole answer.
  async function runClaudeSpeedTest(): Promise<void> {
    speedClaudeNotice.hidden = true;
    if (speedRun || serverSelect.value !== 'claude' || claudePending()) return;
    const values = validForm(['maxResponseTokens']);
    if (!values) {
      speedStatus.textContent = 'Fix the problems above, then try again.';
      return;
    }
    const run = new AbortController();
    speedRun = run;
    speedRunClaude = true;
    const shown = () => speedRun === run;
    void loadRatings().then(() => showResults(lastResults));
    speedButton.disabled = true;
    stopButton.hidden = false;
    showResults([], false, true);
    const models = CLAUDE_SPEED_TEST_MODELS;
    try {
      const results = await runSpeedTest({
        client: deps.claude.client(),
        models,
        claude: true,
        temperature: values.temperature,
        maxResponseTokens: values.maxResponseTokens,
        keepAliveMinutes: 0,
        contextTokens: 0,
        signal: run.signal,
        now,
        onProgress: (sofar, next) => {
          if (!shown()) return;
          showResults(sofar, false, true);
          if (next && !run.signal.aborted) {
            speedStatus.textContent = `Timing ${claudeModelLabel(next)} (${sofar.length + 1} of ${models.length})…`;
          }
        },
      });
      if (!shown()) return;
      showResults(results, !run.signal.aborted, true);
      speedStatus.textContent = claudeSummary(results, run.signal.aborted);
    } finally {
      if (shown()) endSpeedRun();
    }
  }

  function claudeSummary(results: readonly SpeedResult[], stopped: boolean): string {
    if (stopped) return 'Stopped.';
    const fastest = rankResults(results)[0];
    if (fastest?.status !== 'done') {
      const failed = results.find((r) => r.status === 'failed');
      return `No model answered. ${failed?.status === 'failed' ? failed.message : 'See the table for why.'}`;
    }
    const first =
      fastest.firstWordMs !== undefined
        ? `, first word after ${(fastest.firstWordMs / 1000).toFixed(1)} s`
        : '';
    return `Fastest: ${claudeModelLabel(fastest.model)} (${(fastest.totalMs / 1000).toFixed(1)} s${first}).`;
  }

  // --- Make Ollama faster (PR 11.7) ---

  const platform = deps.platform ?? 'other';
  el(doc, 'faster-shell').replaceChildren(...withCode(doc, commandShell(platform)));
  el(doc, 'faster-tips').replaceChildren(
    ...SPEED_TIPS.map((tip) => {
      const item = doc.createElement('li');
      const name = doc.createElement('strong');
      name.textContent = `${tip.name}=${tip.value}`;
      const pre = doc.createElement('pre');
      const code = doc.createElement('code');
      code.textContent = setCommand(tip, platform);
      pre.append(code);
      item.append(name, ` ${tip.what}`, pre);
      return item;
    }),
  );
  el(doc, 'faster-restart').replaceChildren(...withCode(doc, restartStep(platform)));

  let measurements: Measurement[] = [];
  let measuring = false;

  // The model's time before and its latest time, side by side, and how they compare.
  function showMeasurements(): void {
    const { previous, latest } = measurementsFor(measurements, modelSelect.value);
    const rows = [
      ...(previous ? [measurementRow('Before', previous)] : []),
      ...(latest ? [measurementRow(previous ? 'Latest' : 'Measured', latest)] : []),
    ];
    measureTable.tBodies[0]!.replaceChildren(...rows);
    measureTable.hidden = rows.length === 0;
    const comparison = previous && latest ? compareMeasurements(previous, latest) : undefined;
    measureCompare.textContent = comparison?.text ?? '';
    measureCompare.className = comparison?.kind ?? '';
  }

  function measurementRow(label: string, m: Measurement): HTMLTableRowElement {
    const row = doc.createElement('tr');
    const head = doc.createElement('th');
    head.scope = 'row';
    head.textContent = label;
    row.append(
      head,
      cell(doc, formatWhen(m.at)),
      cell(doc, `${(m.totalMs / 1000).toFixed(1)} s`, 'num'),
      cell(doc, m.tokensPerSecond?.toFixed(1) ?? '–', 'num'),
      cell(doc, m.processor ?? '–'),
    );
    return row;
  }

  async function measure(): Promise<void> {
    if (measuring || speedRun) return;
    const values = validForm([
      'llmUrl',
      'temperature',
      'maxResponseTokens',
      'contextTokens',
      'keepAliveMinutes',
    ]);
    if (!values) {
      measureStatus.textContent = 'Fix the problems above, then try again.';
      return;
    }
    if (!values.model) {
      measureStatus.textContent = 'Choose a model first.';
      return;
    }
    measuring = true;
    measureButton.disabled = true;
    speedButton.disabled = true;
    measureStatus.textContent = `Timing ${values.model}…`;
    try {
      const [result] = await runSpeedTest({
        client: deps.createClient(values),
        models: [values.model],
        current: values.model,
        temperature: values.temperature,
        maxResponseTokens: values.maxResponseTokens,
        keepAliveMinutes: values.keepAliveMinutes,
        contextTokens: values.contextTokens,
        now,
      });
      const measurement = result && measurementFrom(result, (deps.clock ?? Date.now)());
      if (!measurement) {
        const why = result?.status === 'failed' ? result.message : 'It was stopped.';
        measureStatus.textContent = `Could not time ${values.model}: ${why}`;
        return;
      }
      try {
        measurements = await deps.saveMeasurement(measurement);
        measureStatus.textContent = `Measured ${values.model}. Saved.`;
      } catch (error) {
        measurements = [...measurements, measurement];
        measureStatus.textContent = `Measured ${values.model}, but could not save it: ${errorMessage(error)}`;
      }
      showMeasurements();
    } finally {
      measuring = false;
      measureButton.disabled = false;
      speedButton.disabled = false;
    }
    await checkGpu();
  }

  function stopSpeedTest(): void {
    speedRun?.abort();
  }

  // Model server: Chrome built-in (PR 11.13). Each check gets a number so
  // an older answer cannot overwrite a newer one.
  let builtInCheck = 0;
  let downloading = false;
  function showBuiltIn(state: BuiltInAvailability): void {
    builtInPanel.dataset.state = state;
    const download =
      state === 'downloadable'
        ? ' Click Download to get it: Chrome downloads it once, a few gigabytes, and keeps it for every site and extension that uses it.'
        : state === 'downloading'
          ? ' Click Download to follow its progress.'
          : '';
    builtInStatus.replaceChildren(...withCode(doc, availabilityText(state) + download));
    builtInDownload.hidden = state !== 'downloadable' && state !== 'downloading';
    builtInDownload.disabled = downloading;
  }
  async function checkBuiltIn(): Promise<void> {
    const thisCheck = ++builtInCheck;
    builtInPanel.hidden = serverSelect.value !== 'chrome';
    if (builtInPanel.hidden || downloading) return;
    builtInStatus.textContent = 'Checking whether this computer can use it…';
    builtInDownload.hidden = true;
    const state: BuiltInAvailability = deps.builtIn
      ? await deps.builtIn.availability().catch(() => 'unavailable' as const)
      : 'unsupported';
    if (thisCheck !== builtInCheck) return;
    showBuiltIn(state);
  }
  async function downloadBuiltIn(): Promise<void> {
    if (!deps.builtIn || downloading) return;
    downloading = true;
    builtInDownload.disabled = true;
    builtInProgress.hidden = false;
    builtInProgress.value = 0;
    builtInStatus.textContent = "Downloading Chrome's built-in model… 0%";
    try {
      await deps.builtIn.download((loaded) => {
        builtInProgress.value = loaded;
        builtInStatus.textContent = `Downloading Chrome's built-in model… ${Math.round(loaded * 100)}%`;
      });
      downloading = false;
      builtInProgress.hidden = true;
      await checkBuiltIn();
    } catch (error) {
      downloading = false;
      builtInProgress.hidden = true;
      builtInDownload.disabled = false;
      builtInStatus.textContent = `Could not download it: ${
        error instanceof DOMException ? error.message : errorMessage(error)
      }`;
    }
  }

  // With Chrome built-in, the page does not ask Ollama for its models on its
  // own, so someone without Ollama sees no Ollama errors; the Ollama lines
  // say nothing until Ollama is picked again or Refresh is pressed (review on #82).
  function clearOllamaStatus(): void {
    refreshCount++;
    gpuCount++;
    thinkingCount++;
    modelsStatus.replaceChildren();
    gpuLine.replaceChildren();
    thinkingLine.replaceChildren();
  }
  function followServer(): Promise<void> {
    const server = serverSelect.value as Settings['modelServer'];
    // The Speed test's results and warning are one server's (PR 12.6). A
    // test still running for the other one is stopped, so no more of its
    // requests are sent, and whatever it answers late is not shown (review
    // on #91).
    speedClaudeNotice.hidden = true;
    const claudeNow = server === 'claude';
    if (speedRun && speedRunClaude !== claudeNow) {
      speedRun.abort();
      endSpeedRun();
    }
    if (
      !speedRun &&
      resultsClaude !== claudeNow &&
      (lastResults.length > 0 || speedStatus.textContent)
    ) {
      showResults([], false, claudeNow);
      speedStatus.textContent = '';
    }
    for (const part of doc.querySelectorAll<HTMLElement>('[data-ollama-only]')) {
      part.hidden = server === 'claude';
    }
    for (const part of doc.querySelectorAll<HTMLElement>('[data-claude-only]')) {
      part.hidden = server !== 'claude';
    }
    // With Claude, Explain on hover and Explain ahead are Claude's own
    // (PR 12.5); Ollama's stay as saved, hidden.
    if (server !== 'claude') {
      cancelBackgroundQuestion();
      claudeCheck++;
      claudeNotice.hidden = true;
      claudePanel.hidden = true;
      previousServer = server;
    }
    if (server === 'chrome') {
      clearOllamaStatus();
      return checkBuiltIn();
    }
    if (server === 'claude') {
      clearOllamaStatus();
      void checkBuiltIn();
      if (!claudeAccepted) {
        // The first pick (PR 12.3): nothing is asked or saved until Use Claude.
        claudeCheck++;
        claudePanel.hidden = true;
        claudeNotice.hidden = false;
        claudeCancel.focus();
        return Promise.resolve();
      }
      claudeNotice.hidden = true;
      previousServer = server;
      askForSyncedBackground();
      return checkClaude();
    }
    return Promise.all([checkBuiltIn(), refreshModels()]).then(() => {});
  }

  // --- Claude (PR 12.3) ---

  // Whether Use Claude has been pressed on this computer, now or before.
  let claudeAccepted = false;
  // Where Cancel puts Model server back to.
  let previousServer: Settings['modelServer'] = DEFAULT_SETTINGS.modelServer;
  // The settings as last loaded or saved, so Cancel can tell whether
  // anything else in the form is still unsaved.
  let lastSaved: Settings = { ...DEFAULT_SETTINGS };

  function claudePending(): boolean {
    return serverSelect.value === 'claude' && !claudeAccepted;
  }

  // With Claude, the hidden Ollama-only fields are left out of a save, so
  // a value there the user cannot see cannot stop it (review on #88); the
  // saved Ollama settings stay as they were.
  function applicable(values: Settings): Partial<Settings> {
    if (values.modelServer !== 'claude') return values;
    const update: Partial<Settings> = { ...values };
    for (const field of OLLAMA_ONLY_FIELDS) delete update[field];
    return update;
  }

  function fillOllamaFields(saved: Settings): void {
    urlInput.value = saved.llmUrl;
    setModelOptions(null, saved.model);
    setChatModelOptions(null, saved.chatModel);
    temperatureInput.value = String(saved.temperature);
    temperatureValue.textContent = String(saved.temperature);
    contextInput.value = saved.contextTokens > 0 ? String(saved.contextTokens) : '';
    keepAliveInput.value = String(saved.keepAliveMinutes);
    thinkInput.checked = saved.letModelThink;
    hoverInput.checked = saved.explainOnHover;
    aheadSelect.value = saved.explainAhead;
    showIssues([]);
  }

  // --- Explain on hover and Explain ahead for Claude (PR 12.5) ---

  // Whether this computer said yes to background work for Claude.
  let backgroundAccepted = false;
  // The changes the open question is about, each with its undo: Keep off
  // undoes them all, so no opt-in the user did not accept is saved (review on #90).
  let asking: (() => void)[] | undefined;

  function fillClaudeBackground(settings: Settings): void {
    claudeHoverInput.checked = settings.claudeExplainOnHover;
    claudeAheadSelect.value = settings.claudeExplainAhead;
    claudeAheadSelect.dataset.previous = settings.claudeExplainAhead;
    claudeContextInput.value =
      settings.claudeContextTokens > 0 ? String(settings.claudeContextTokens) : '';
  }

  /** Turning one on for Claude asks once on this computer, then remembers the yes. */
  function askBackground(undo: () => void): void {
    if (backgroundAccepted) return;
    asking = [...(asking ?? []), undo];
    claudeBackgroundNotice.hidden = false;
    claudeBackgroundCancel.focus();
  }

  /**
   * Claude's hover or Explain ahead is on (synced from another computer)
   * but this computer never said yes (review on #90): the service worker
   * treats them as off, so the page asks now, and Keep off turns them off.
   */
  function askForSyncedBackground(): void {
    if (backgroundAccepted || asking) return;
    const hoverOn = claudeHoverInput.checked;
    const aheadOn = claudeAheadSelect.value !== 'off';
    if (hoverOn) {
      askBackground(() => {
        claudeHoverInput.checked = false;
      });
    }
    if (aheadOn) {
      askBackground(() => {
        claudeAheadSelect.value = 'off';
        claudeAheadSelect.dataset.previous = 'off';
      });
    }
  }

  async function acceptBackground(): Promise<void> {
    if (!asking) return;
    claudeBackgroundAccept.disabled = true;
    try {
      await deps.claude.acceptBackground?.();
      backgroundAccepted = true;
      asking = undefined;
      claudeBackgroundNotice.hidden = true;
      // The change itself is saved with Save, like any other.
      markUnsaved();
    } catch (error) {
      showSaveStatus(`Not turned on: ${errorMessage(error)}`, true);
    } finally {
      claudeBackgroundAccept.disabled = false;
    }
  }

  /** Keep off: the control goes back to what it was. */
  function cancelBackgroundQuestion(): void {
    if (!asking) return;
    // Latest first, so each goes back to what it was before the question.
    for (const undo of asking.reverse()) undo();
    asking = undefined;
    claudeBackgroundNotice.hidden = true;
    if (formMatchesSaved()) showSaveStatus('');
    else showSaveStatus(UNSAVED_TEXT, true);
  }

  claudeHoverInput.addEventListener('change', () => {
    if (claudeHoverInput.checked) {
      askBackground(() => {
        claudeHoverInput.checked = false;
      });
    }
  });
  claudeAheadSelect.addEventListener('change', () => {
    const previous = (claudeAheadSelect.dataset.previous ?? 'off') as Settings['explainAhead'];
    const next = claudeAheadSelect.value;
    claudeAheadSelect.dataset.previous = next;
    if (next !== 'off' && previous === 'off') {
      askBackground(() => {
        claudeAheadSelect.value = previous;
        claudeAheadSelect.dataset.previous = previous;
      });
    }
  });
  claudeBackgroundAccept.addEventListener('click', () => void acceptBackground());
  claudeBackgroundCancel.addEventListener('click', cancelBackgroundQuestion);

  function formMatchesSaved(): boolean {
    const shown = applicable(readForm());
    const saved = Object.fromEntries(
      Object.keys(shown).map((field) => [field, lastSaved[field as SettingsField]]),
    );
    return JSON.stringify(shown) === JSON.stringify(saved);
  }

  // While Use Claude saves, nothing else may change the choice (review on
  // #88): Model server, Cancel, Save and Test connection wait.
  let accepting = false;
  function setAccepting(on: boolean): void {
    accepting = on;
    for (const control of [
      serverSelect,
      claudeAccept,
      claudeCancel,
      saveButton,
      saveTopButton,
      testButton,
    ]) {
      control.disabled = on;
    }
  }

  // The line under each Claude model dropdown, about the one picked.
  function showClaudeAbout(): void {
    for (const select of [claudeModelSelect, claudeChatModelSelect]) {
      const about = el(doc, `${select.id}-about`);
      const model = select.value;
      about.textContent = isClaudeModel(model)
        ? `${claudeModelLabel(model)}: ${CLAUDE_MODEL_ABOUT[model]}`
        : '';
    }
  }

  // Each check gets a number so an older answer cannot overwrite a newer one.
  let claudeCheck = 0;
  async function checkClaude(): Promise<void> {
    if (serverSelect.value !== 'claude' || !claudeAccepted) return;
    const thisCheck = ++claudeCheck;
    claudePanel.hidden = false;
    claudePanel.dataset.state = 'checking';
    claudeStatus.textContent = 'Checking Claude Code…';
    claudeCheckButton.disabled = true;
    let shown: ClaudeStatusText;
    try {
      shown = claudeStatusText(await deps.claude.status());
    } catch (error) {
      const { message, fix } = describeLlmError(error, { platform: deps.platform });
      shown = { state: 'problem', text: message, fix };
    }
    if (thisCheck !== claudeCheck) return;
    claudeCheckButton.disabled = false;
    claudePanel.dataset.state = shown.state;
    const fixLine = doc.createElement('span');
    fixLine.className = 'fix';
    fixLine.append(...withCode(doc, shown.fix));
    claudeStatus.replaceChildren(shown.text, ...(shown.fix ? [' ', fixLine] : []));
  }

  async function acceptClaude(): Promise<void> {
    if (accepting || !claudePending()) return;
    setAccepting(true);
    try {
      // This computer's consent first: Model server alone, synced, never sends code.
      await deps.claude.accept();
      claudeAccepted = true;
      lastSaved = await deps.saveSettings({ modelServer: 'claude' });
    } catch (error) {
      showSaveStatus(`Not saved: ${errorMessage(error)}`, true);
      return;
    } finally {
      setAccepting(false);
    }
    if (formMatchesSaved()) showSaveStatus(SAVED_TEXT);
    else showSaveStatus(UNSAVED_TEXT, true);
    await followServer();
  }

  async function cancelClaude(): Promise<void> {
    if (accepting) return;
    serverSelect.value = previousServer;
    // Picking Claude marked the form unsaved; with it put back, only other
    // changes still are.
    if (formMatchesSaved()) showSaveStatus('');
    await followServer();
    serverSelect.focus();
  }

  async function testClaude(): Promise<void> {
    if (claudePending()) {
      testStatus.textContent = 'Press Use Claude first.';
      return;
    }
    const model = claudeModelSelect.value as ClaudeModel;
    const maxTokens = Number(maxTokensInput.value);
    testButton.disabled = true;
    testStatus.textContent = `Asking ${claudeModelLabel(model)}…`;
    const started = now();
    try {
      const reply = await deps.claude.client().chat([{ role: 'user', content: TEST_PROMPT }], {
        model,
        maxResponseTokens: Math.min(maxTokens > 0 ? maxTokens : TEST_MAX_TOKENS, TEST_MAX_TOKENS),
      });
      const ms = Math.round(now() - started);
      testStatus.textContent = `Reply from ${reply.model} in ${ms} ms: "${shorten(reply.content)}"`;
    } catch (error) {
      showLlmError(testStatus, 'Test failed.', error, { model: claudeModelLabel(model) });
    } finally {
      testButton.disabled = false;
    }
  }

  // --- Start up ---

  serverSelect.addEventListener('change', () => void followServer());
  builtInDownload.addEventListener('click', () => void downloadBuiltIn());
  claudeAccept.addEventListener('click', () => void acceptClaude());
  claudeCancel.addEventListener('click', () => void cancelClaude());
  claudeCheckButton.addEventListener('click', () => void checkClaude());
  claudeModelSelect.addEventListener('change', showClaudeAbout);
  claudeChatModelSelect.addEventListener('change', showClaudeAbout);

  temperatureInput.addEventListener('input', () => {
    temperatureValue.textContent = temperatureInput.value;
  });
  urlInput.addEventListener('change', () => void refreshModels());
  refreshButton.addEventListener('click', () => void refreshModels());
  testButton.addEventListener('click', () => void testConnection());
  modelSelect.addEventListener('change', () => {
    showResults(lastResults);
    showMeasurements();
    showChatModelNote();
    void checkGpu();
    void checkThinking();
  });
  chatModelSelect.addEventListener('change', showChatModelNote);
  thinkInput.addEventListener('change', () => void checkThinking());
  speedButton.addEventListener('click', () => void speedTest());
  speedClaudeRun.addEventListener('click', () => void runClaudeSpeedTest());
  speedClaudeCancel.addEventListener('click', () => {
    speedClaudeNotice.hidden = true;
    speedButton.focus();
  });
  stopButton.addEventListener('click', stopSpeedTest);
  measureButton.addEventListener('click', () => void measure());
  clearButton.addEventListener('click', () => void clearSavedAnswers());
  clearRatingsButton.addEventListener('click', () => void clearRatings());
  exportRatingsButton.addEventListener('click', () => void exportRatings());
  form.addEventListener('input', markUnsaved);
  form.addEventListener('change', markUnsaved);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void save();
  });

  let settings: Settings;
  try {
    settings = await deps.getSettings();
  } catch (error) {
    settings = { ...DEFAULT_SETTINGS };
    saveStatus.textContent = `Could not load saved settings: ${errorMessage(error)}`;
  }
  fillForm(settings);
  lastSaved = settings;
  claudeAccepted = await deps.claude.consent().catch(() => false);
  backgroundAccepted = (await deps.claude.backgroundConsent?.().catch(() => false)) === true;
  await followServer();
  try {
    measurements = await deps.loadMeasurements();
  } catch {
    measurements = [];
  }
  showMeasurements();
  await loadRatings();

  return {
    refreshModels,
    save,
    testConnection,
    checkGpu,
    checkThinking,
    speedTest,
    runClaudeSpeedTest,
    stopSpeedTest,
    clearSavedAnswers,
    clearRatings,
    exportRatings,
    measure,
    checkBuiltIn,
    downloadBuiltIn,
    checkClaude,
    acceptClaude,
    cancelClaude,
  };
}

/** The fields that apply to Ollama only, hidden and not saved while Claude is picked. */
export const OLLAMA_ONLY_FIELDS: readonly SettingsField[] = [
  'llmUrl',
  'model',
  'chatModel',
  'temperature',
  'contextTokens',
  'keepAliveMinutes',
  'letModelThink',
  // Claude has its own (PR 12.5): Ollama's stay as saved.
  'explainOnHover',
  'explainAhead',
];

/** The line about each Claude model under Model and Chat model (PR 12.3). */
export const CLAUDE_MODEL_ABOUT: Readonly<Record<ClaudeModel, string>> = Object.freeze({
  haiku: 'the fastest, and the lightest on your plan’s usage limits.',
  sonnet: 'a good balance of speed and depth.',
  opus: 'the most thorough, the slowest, and the one that uses your limits fastest.',
});

export interface ClaudeStatusText {
  state: 'ready' | 'problem';
  text: string;
  /** What to do, with commands in backticks; empty when ready. */
  fix: string;
}

const CHECK_AGAIN = 'then click Check again.';

/** What the settings page says about Claude Code's state (PR 12.3), from the helper's `status`. */
export function claudeStatusText(status: StatusReply): ClaudeStatusText {
  const problem = (text: string, fix: string): ClaudeStatusText => ({
    state: 'problem',
    text,
    fix,
  });
  switch (status.problem) {
    case null: {
      const plan = status.subscriptionType
        ? `Claude ${status.subscriptionType[0]!.toUpperCase()}${status.subscriptionType.slice(1)} plan`
        : 'Claude subscription';
      const version = status.version ? ` ${status.version}` : '';
      return {
        state: 'ready',
        text: `Claude Code${version} is ready, signed in to your ${plan}.`,
        fix: '',
      };
    }
    case 'not-installed':
      return problem(
        'Claude Code is not installed on this computer.',
        `Install Claude Code, run \`claude auth login\`, ${CHECK_AGAIN}`,
      );
    case 'signed-out':
      return problem(
        'Claude Code is installed but not signed in.',
        `Run \`claude auth login\` and sign in with your Claude account, ${CHECK_AGAIN}`,
      );
    case 'console-account':
      return problem(
        'Claude Code is signed in with a Console account or an API key, which is billed per use rather than through your Claude plan.',
        `Run \`claude auth logout\`, then \`claude auth login\`, and pick your Claude Pro or Max subscription; ${CHECK_AGAIN}`,
      );
    case 'not-anthropic':
      return problem(
        `Claude Code is not signed in to your Claude subscription with Anthropic${
          status.apiProvider && status.apiProvider !== 'firstParty'
            ? ` (it uses ${status.apiProvider})`
            : status.authMethod
              ? ` (it signs in with ${status.authMethod})`
              : ''
        }.`,
        `Sign Claude Code in with your own Claude Pro or Max account (\`claude auth login\`), ${CHECK_AGAIN}`,
      );
    case 'managed-policy':
      return problem(
        status.subscriptionType && !['pro', 'max'].includes(status.subscriptionType)
          ? `Claude Code is signed in to a ${status.subscriptionType} plan. An organization's plan can carry settings the helper cannot check, so it refuses.`
          : 'Your organization manages Claude Code on this computer, with settings the helper cannot check, so it refuses.',
        'Claude through PR Explainer works only with a personal Pro or Max plan, on a computer where no organization manages Claude Code. Pick Ollama instead.',
      );
    default:
      return problem(
        `Claude Code cannot answer right now (${status.problem}).`,
        `Run \`claude auth status\` in a terminal to see why, ${CHECK_AGAIN}`,
      );
  }
}

/**
 * The line under the model (PR 9.5): whether `model` is a reasoning model
 * (`thinks`, null when it is not and undefined when Ollama does not say) and
 * whether it will think, from the `think` that requests will send.
 */
export function thinkingText(
  model: string,
  thinks: ThinkingSupport | null | undefined,
  letThink: boolean,
): string {
  if (thinks === undefined) {
    return `Ollama does not say whether ${model} is a reasoning model. Update Ollama to 0.9 or later so thinking can be turned off.`;
  }
  if (!thinks) return `${model} is not a reasoning model, so it answers without thinking.`;
  const think = thinkOption(thinks, letThink);
  if (letThink) return `${model} is a reasoning model. Thinking is on, so answers take longer.`;
  if (think === false)
    return `${model} is a reasoning model. Thinking is off, so it answers sooner.`;
  // Such as gpt-oss, which only takes "low", "medium" or "high" (PR 9.5).
  return typeof think === 'string'
    ? `${model} is a reasoning model that cannot turn thinking off, so it thinks as little as it can ("${think}").`
    : `${model} is a reasoning model that cannot turn thinking off.`;
}

/** The first choice under Chat model (PR 9.14): chat uses Model. */
export const SAME_AS_EXPLANATIONS = 'Same as explanations';

/**
 * The note under Chat model when chat has a model of its own (PR 9.14): two
 * models loaded at once need memory for both, and when Ollama holds only one,
 * every switch between explaining and chatting loads a model again.
 */
export function chatModelNoteText(model: string, chatModel: string): string {
  return (
    `Explanations use ${model} and chat uses ${chatModel}, so Ollama keeps both in memory ` +
    'and needs room for both. If it can hold only one (OLLAMA_MAX_LOADED_MODELS is 1, or there ' +
    'is too little memory), every switch between explaining and chatting loads a model again, ' +
    'which on a CPU can take 10 seconds or more.'
  );
}

/**
 * What to install when no model met the goal (PR 9.9): a small coding model by
 * name, with the command to get it, unless it was already timed.
 */
/** The Model server's name as the page shows it. */
function serverName(server: Settings['modelServer']): string {
  return server === 'claude' ? 'Claude' : server === 'chrome' ? 'Chrome built-in' : 'Ollama';
}

export function smallModelSuggestion(results: readonly SpeedResult[]): string {
  const timed = (name: string) => results.some((r) => isSameModel(r.model, name));
  if (!timed(SMALL_CODING_MODEL)) {
    return (
      `A small coding model is much faster: run \`ollama pull ${SMALL_CODING_MODEL}\` ` +
      `(or \`ollama pull ${TINY_CODING_MODEL}\` on a slow CPU), then run the Speed test again.`
    );
  }
  if (!timed(TINY_CODING_MODEL)) {
    return (
      `Try an even smaller one: run \`ollama pull ${TINY_CODING_MODEL}\`, then run the Speed test again. ` +
      'A model fully on the GPU would also be faster.'
    );
  }
  return 'A model fully on the GPU would be faster.';
}

function cell(doc: Document, text: string, className?: string): HTMLTableCellElement {
  const td = doc.createElement('td');
  td.textContent = text;
  if (className) td.className = className;
  return td;
}

// "Nov 5, 14:03": enough to tell a before from an after.
function formatWhen(at: number): string {
  return new Date(at).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Splits text on backticks: odd pieces become <code>, the rest stays text,
// with **bold** as <strong> (describeLlmError's fixes name settings so).
function withCode(doc: Document, text: string): (string | HTMLElement)[] {
  return text.split('`').flatMap((piece, i) => {
    if (i % 2 === 1) {
      const code = doc.createElement('code');
      code.textContent = piece;
      return [code];
    }
    return piece.split('**').map((part, j) => {
      if (j % 2 === 0) return part;
      const strong = doc.createElement('strong');
      strong.textContent = part;
      return strong;
    });
  });
}

function shorten(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_REPLY_CHARS ? `${trimmed.slice(0, MAX_REPLY_CHARS)}…` : trimmed;
}
