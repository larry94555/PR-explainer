// `npm run bench` (PR 8.2): times explanations on the local Ollama, so each
// latency change in Milestone 8 has a repeatable before and after.
//
//   npm run bench -- [model ...] [--runs N] [--url URL] [--no-save] [--ratings FILE] [--ahead | --parallel 1,2,4 | --by-hunk | --whole-pr]
//   npm run bench -- --server claude [haiku|sonnet|opus ...] [--runs N] [--no-save] [--ratings FILE]
//
// Sends the real explain prompt for each sample in bench/ to each model named
// (or the first installed model when none is), N times each (3 by default),
// prints progress and a table, and adds the table, with this computer's
// details, to the end of docs/latency.md. Node cannot read the extension's
// settings, so the model comes from the command line and every other setting
// is the extension's default.
//
// With --ratings FILE (PR 11.12) it reads a file saved with Export ratings on
// the settings page and adds a table of each model's median time next to how
// often its answers were liked.
//
// With --server claude (PR 12.6) it times Claude Haiku, Sonnet and Opus (or
// the ones named) through the Claude Code helper instead, the way the
// extension reaches them, one run of each sample unless --runs says more,
// since every request counts against the plan's usage limits. It checks
// Claude Code is installed and signed in first, and adds the same tables to
// docs/latency.md, so Claude's times sit beside the Ollama models'.
//
// With --ahead (PR 9.11) it runs the ahead mode instead: each added line of a
// saved GitHub diff page is explained ahead, as Explain ahead does, and then a
// click on each line is timed, to show how many clicks are answered within
// 2 seconds once Explain ahead has run.
//
// With --parallel 1,2,4 (PR 10.1) it sends the samples that many at a time,
// one level after another, and times a click sent while they run, to show
// whether more than one background request at once pays off on this computer.
//
// With --by-hunk (PR 10.5) it explains each added line of the same saved page
// on its own, then each hunk in one request, and compares the time per line,
// printing both answers for every line to check by hand.
//
// With --whole-pr (PR 10.8) it prefetches every changed line of a saved PR
// through the service worker's queue, as Whole PR does, and reports how long
// the whole PR took, the time per line (one at a time and by hunk), the share
// of clicks answered from the cache after 1, 5 and 15 minutes, and how long a
// click sent during the run waited.
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { runnerImport } from 'vite';
import type * as BenchExplain from './benchExplain.ts';
import { wholePrConclusion } from './latencyReport.ts';
import { parseRatingsExport, type Rating } from '../src/ratings.ts';
import { nativeRuntime } from './helperRuntime.ts';
import {
  appendReport,
  formatAheadReport,
  formatByHunkReport,
  formatWholePrReport,
  formatMs,
  formatParallelReport,
  benchModelLabel,
  formatReport,
  parseBenchArgs,
  parseSample,
  type BenchReport,
  type BenchSample,
  type MachineInfo,
  type ModelResult,
} from './benchStats.ts';

const root = resolve(import.meta.dirname, '..');
const LATENCY_DOC = join(root, 'docs', 'latency.md');

function loadSamples(): BenchSample[] {
  const dir = join(root, 'bench');
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => parseSample(JSON.parse(readFileSync(join(dir, name), 'utf8')), `bench/${name}`));
}

const run = promisify(execFile);

// Asks the system for graphics card names. Ollama's API does not name the
// GPU, so this is best effort: an empty list when the system cannot say.
async function gpuNames(): Promise<string[]> {
  const ask = async (file: string, args: string[]) =>
    (await run(file, args, { timeout: 10_000, windowsHide: true })).stdout;
  try {
    if (process.platform === 'win32') {
      const out = await ask('powershell', [
        '-NoProfile',
        '-Command',
        '(Get-CimInstance Win32_VideoController).Name',
      ]);
      return out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    }
    if (process.platform === 'darwin') {
      const out = await ask('system_profiler', ['SPDisplaysDataType']);
      return [...out.matchAll(/Chipset Model:\s*(.+)/g)].map((m) => m[1]!.trim());
    }
    const out = await ask('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader']);
    return out
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function getJson(url: string): Promise<unknown> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  }
}

async function machineInfo(llmUrl: string | null): Promise<MachineInfo> {
  const cpus = os.cpus();
  const version =
    llmUrl === null
      ? undefined
      : ((await getJson(`${llmUrl}/api/version`)) as { version?: unknown } | undefined);
  return {
    // os.version() names the edition on Windows ("Windows 11 Pro"); elsewhere it is a kernel build.
    os:
      process.platform === 'win32'
        ? `${os.version()} (${os.release()})`
        : `${os.type()} ${os.release()}`,
    cpu: `${cpus[0]?.model.trim() ?? 'unknown CPU'} (${cpus.length} threads)`,
    ramBytes: os.totalmem(),
    gpus: await gpuNames(),
    ...(typeof version?.version === 'string' && { ollamaVersion: version.version }),
  };
}

// How much of `model` sits in GPU memory, from /api/ps (what `ollama ps`
// shows as "100% GPU"). Undefined when Ollama does not say.
async function gpuShare(llmUrl: string, model: string): Promise<number | undefined> {
  const body = (await getJson(`${llmUrl}/api/ps`)) as { models?: unknown } | undefined;
  if (!Array.isArray(body?.models)) return undefined;
  const loaded = body.models.find(
    (m: { name?: unknown; model?: unknown }) => m?.name === model || m?.model === model,
  ) as { size?: unknown; size_vram?: unknown } | undefined;
  const { size, size_vram } = loaded ?? {};
  return typeof size === 'number' && size > 0 && typeof size_vram === 'number'
    ? size_vram / size
    : undefined;
}

async function main(): Promise<number> {
  const args = parseBenchArgs(process.argv.slice(2));
  // Read first, so a wrong path stops the run before any model is timed.
  let ratings: { file: string; list: Rating[] } | undefined;
  if (args.ratings !== undefined) {
    const file = resolve(args.ratings);
    let list: Rating[];
    try {
      list = parseRatingsExport(JSON.parse(readFileSync(file, 'utf8')));
    } catch (error) {
      throw new Error(
        `Could not read ${args.ratings}: ${error instanceof Error ? error.message : error}`,
        { cause: error },
      );
    }
    ratings = { file: basename(file), list };
    console.log(
      `Read ${list.length} ${list.length === 1 ? 'rating' : 'ratings'} from ${args.ratings}`,
    );
  }
  const { module: bench } = await runnerImport<typeof BenchExplain>(
    join(root, 'scripts', 'benchExplain.ts'),
    { configFile: false, root, logLevel: 'error' },
  );
  const settings = bench.DEFAULT_SETTINGS;
  const llmUrl = (args.llmUrl ?? settings.llmUrl).replace(/\/+$/, '');
  const platform =
    process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : 'other';
  if (args.server === 'claude') return benchClaude(bench, args, platform, ratings);
  const explainer = bench.createBench(llmUrl, platform);

  // Asked first, so a server that is not running or a misspelled model stops
  // the run at once instead of failing every request.
  let installed: string[];
  try {
    installed = (await explainer.listModels()).map((m) => m.name);
  } catch (error) {
    throw new Error(`Could not reach Ollama at ${llmUrl}. Is it running?`, { cause: error });
  }
  if (!installed.length) throw new Error('Ollama has no models. Run "ollama pull <model>" first.');
  const missing = args.models.filter((m) => !installed.includes(m));
  if (missing.length) {
    throw new Error(`Not installed: ${missing.join(', ')}. Installed: ${installed.join(', ')}.`);
  }
  let models = args.models;
  if (!models.length) {
    models = [installed[0]!];
    console.log(`No model named, so using the first installed one: ${models[0]}`);
  }
  const samples = loadSamples();
  const startedAt = new Date();
  const machine = await machineInfo(llmUrl);

  if (args.ahead) {
    console.log(`Explain ahead with ${models.join(', ')} at ${llmUrl}, on ${bench.AHEAD_PAGE}`);
    const aheadResults = await bench.runAhead(explainer, models, samples[0]!);
    const section = formatAheadReport({
      startedAt,
      machine,
      llmUrl,
      temperature: settings.temperature,
      maxResponseTokens: settings.maxResponseTokens,
      results: aheadResults,
    });
    console.log(`\n${section}`);
    if (!aheadResults.some((r) => r.lines.some((l) => l.click.ok))) {
      console.error('Every click failed, so docs/latency.md was not changed.');
      return 1;
    }
    if (args.save) {
      const existing = existsSync(LATENCY_DOC) ? readFileSync(LATENCY_DOC, 'utf8') : null;
      writeFileSync(LATENCY_DOC, appendReport(existing, section));
      console.log('Added to docs/latency.md');
    }
    return 0;
  }
  if (args.wholePr) {
    console.log(`Whole PR with ${models.join(', ')} at ${llmUrl}, on ${bench.WHOLE_PR_SAMPLE}`);
    const results = await bench.runWholePr(explainer, models, samples[0]!);
    const section = formatWholePrReport({
      startedAt,
      machine,
      llmUrl,
      temperature: settings.temperature,
      maxResponseTokens: settings.maxResponseTokens,
      maxMs: bench.WHOLE_PR_MAX_MS,
      results,
      conclusion: wholePrConclusion(results, {
        atOnce: bench.REQUESTS_AT_ONCE.default,
        maxPerPr: bench.AHEAD_MAX_PER_PR,
      }),
    });
    console.log(`\n${section}`);
    if (!results.some((r) => r.answered.length)) {
      console.error('No line was answered, so docs/latency.md was not changed.');
      return 1;
    }
    if (args.save) {
      const existing = existsSync(LATENCY_DOC) ? readFileSync(LATENCY_DOC, 'utf8') : null;
      writeFileSync(LATENCY_DOC, appendReport(existing, section));
      console.log('Added to docs/latency.md');
    }
    return 0;
  }
  if (args.byHunk) {
    console.log(`By hunk with ${models.join(', ')} at ${llmUrl}, on ${bench.AHEAD_PAGE}`);
    const results = await bench.runByHunk(explainer, models, samples[0]!);
    const section = formatByHunkReport({
      startedAt,
      machine,
      llmUrl,
      temperature: settings.temperature,
      maxResponseTokens: settings.maxResponseTokens,
      results,
    });
    console.log(`\n${section}`);
    if (!results.some((r) => r.hunks.some((h) => h.hunk.ok))) {
      console.error('Every hunk request failed, so docs/latency.md was not changed.');
      return 1;
    }
    if (args.save) {
      const existing = existsSync(LATENCY_DOC) ? readFileSync(LATENCY_DOC, 'utf8') : null;
      writeFileSync(LATENCY_DOC, appendReport(existing, section));
      console.log('Added to docs/latency.md');
    }
    return 0;
  }
  if (args.parallel) {
    const numParallel = process.env.OLLAMA_NUM_PARALLEL?.trim() || undefined;
    console.log(
      `Requests at once (${args.parallel.join(', ')}) with ${models.join(', ')} at ${llmUrl}; ` +
        `OLLAMA_NUM_PARALLEL ${numParallel ? `is ${numParallel}` : 'is not set'} in this shell`,
    );
    const results = await bench.runParallel(explainer, models, samples, args.parallel, args.runs);
    const section = formatParallelReport({
      startedAt,
      machine,
      llmUrl,
      temperature: settings.temperature,
      maxResponseTokens: settings.maxResponseTokens,
      ...(numParallel && { numParallel }),
      results,
    });
    console.log(`\n${section}`);
    if (!results.some((r) => r.levels.some((l) => l.answers.some((a) => a.run.ok)))) {
      console.error('Every request failed, so docs/latency.md was not changed.');
      return 1;
    }
    if (args.save) {
      const existing = existsSync(LATENCY_DOC) ? readFileSync(LATENCY_DOC, 'utf8') : null;
      writeFileSync(LATENCY_DOC, appendReport(existing, section));
      console.log('Added to docs/latency.md');
    }
    return 0;
  }
  console.log(
    `Benchmarking ${models.join(', ')} at ${llmUrl}: ${samples.length} samples × ${args.runs} runs`,
  );

  const results = await timeSamples(explainer, models, samples, args.runs, (model) =>
    gpuShare(llmUrl, model),
  );
  return saveReport(
    {
      startedAt,
      machine,
      llmUrl,
      runsPerSample: args.runs,
      temperature: settings.temperature,
      maxResponseTokens: settings.maxResponseTokens,
      models: results,
      ...(ratings && { ratings }),
    },
    args.save,
  );
}

type Explainer = ReturnType<typeof BenchExplain.createBench>;

// Each sample `runs` times on each model, one request at a time, printing each.
async function timeSamples(
  explainer: Explainer,
  models: readonly string[],
  samples: readonly BenchSample[],
  runs: number,
  gpuShareOf?: (model: string) => Promise<number | undefined>,
): Promise<ModelResult[]> {
  const results: ModelResult[] = [];
  for (const model of models) {
    const contextTokens = await explainer.contextTokens(model);
    const result: ModelResult = { model, rows: [], contextTokens };
    for (const sample of samples) {
      const row = { sample: sample.name, runs: [] as ModelResult['rows'][number]['runs'] };
      for (let i = 1; i <= runs; i++) {
        process.stdout.write(`  ${benchModelLabel(model)} · ${sample.name} · run ${i}/${runs} … `);
        const outcome = await explainer.explain(sample, model);
        row.runs.push(outcome);
        console.log(
          outcome.ok
            ? `${formatMs(outcome.totalMs)} (first token ${formatMs(outcome.firstTokenMs)}, ` +
                `load ${formatMs(outcome.timings?.loadMs)}, ` +
                `${outcome.timings?.answerTokens ?? '?'} answer tokens)`
            : `failed: ${outcome.error}`,
        );
      }
      result.rows.push(row);
    }
    const share = await gpuShareOf?.(model);
    if (share !== undefined) result.gpuShare = share;
    results.push(result);
  }
  return results;
}

// Prints the section and adds it to docs/latency.md, unless every run failed.
function saveReport(report: BenchReport, save: boolean): number {
  const section = formatReport(report);
  console.log(`\n${section}`);

  const anyFinished = report.models.some((m) => m.rows.some((r) => r.runs.some((x) => x.ok)));
  if (!anyFinished) {
    console.error('Every run failed, so docs/latency.md was not changed.');
    return 1;
  }
  if (save) {
    const existing = existsSync(LATENCY_DOC) ? readFileSync(LATENCY_DOC, 'utf8') : null;
    writeFileSync(LATENCY_DOC, appendReport(existing, section));
    console.log('Added to docs/latency.md');
  }
  return 0;
}

// `--server claude` (PR 12.6): the same timing run through the Claude Code
// helper, after checking Claude Code is ready, so no request is wasted.
async function benchClaude(
  bench: typeof BenchExplain,
  args: ReturnType<typeof parseBenchArgs>,
  platform: Parameters<typeof BenchExplain.createBench>[1],
  ratings: BenchReport['ratings'],
): Promise<number> {
  const settings = bench.DEFAULT_SETTINGS;
  const explainer = bench.createBench(settings.llmUrl, platform, {}, { runtime: nativeRuntime() });
  let status: Awaited<ReturnType<Explainer['claudeStatus']>>;
  try {
    status = await explainer.claudeStatus();
  } catch (error) {
    throw new Error(
      `Could not reach the Claude Code helper (${error instanceof Error ? error.message : error}). ` +
        'Run "npm run helper:install" first.',
      { cause: error },
    );
  }
  if (status?.problem) throw new Error(`Claude Code is not ready: ${status.problem}`);
  const samples = loadSamples();
  const requests = samples.length * args.runs * args.models.length;
  console.log(
    `Benchmarking ${args.models.map(benchModelLabel).join(', ')} through Claude Code` +
      `${status?.version ? ` ${status.version}` : ''}: ${samples.length} samples × ${args.runs} ` +
      `${args.runs === 1 ? 'run' : 'runs'}. This sends ${requests} requests to Anthropic, which ` +
      "count against your plan's usage limits.",
  );
  const startedAt = new Date();
  const machine = await machineInfo(null);
  const results = await timeSamples(explainer, args.models, samples, args.runs);
  return saveReport(
    {
      startedAt,
      machine,
      llmUrl: 'Claude Code helper',
      runsPerSample: args.runs,
      temperature: settings.temperature,
      maxResponseTokens: settings.maxResponseTokens,
      models: results,
      ...(ratings && { ratings }),
      claude: { ...(status?.version && { version: status.version }) },
    },
    args.save,
  );
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
