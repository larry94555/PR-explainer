// PR 12.1: talks to the registered Claude Code helper the way Chrome does,
// to check it works before the extension uses it.
//
//   node scripts/helperSmoke.ts haiku "Say hello"
//   node scripts/helperSmoke.ts status
//
// It finds the helper where Chrome would (the manifest file, or on Windows
// the registry key that names it), starts the program the manifest names
// (both in scripts/helperRuntime.ts since PR 12.6), sends one request with a
// 4-byte length in front, and prints the replies.

import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  CLAUDE_MODELS,
  MessageReader,
  encodeMessage,
  type ClaudeModel,
  type HostReply,
} from '../helper/claudeHost.ts';
import { registeredManifest, startHelper } from './helperRuntime.ts';

function main(args: string[]): void {
  const [first, ...rest] = args;
  const request =
    first === 'status'
      ? { type: 'status' }
      : {
          type: 'chat',
          model: (first ?? 'haiku') as ClaudeModel,
          system: 'You are a helpful assistant. Answer briefly.',
          messages: [{ role: 'user', content: rest.join(' ') || 'Say hello' }],
        };
  if (request.type === 'chat' && !CLAUDE_MODELS.includes(request.model as ClaudeModel)) {
    console.error('Usage: node scripts/helperSmoke.ts <opus|sonnet|haiku> "prompt" | status');
    process.exit(2);
  }

  const manifestPath = registeredManifest();
  if (!manifestPath) {
    console.error('The helper is not registered with Chrome. Run npm run helper:install.');
    process.exit(1);
  }
  const child = startHelper(manifestPath);
  child.stderr.pipe(process.stderr);

  runSmoke(child, request).then((code) => process.exit(code));
}

/** Where runSmoke writes; the console by default. */
export interface SmokeOutput {
  text: (text: string) => void;
  log: (line: string) => void;
  error: (line: string) => void;
}

const consoleOutput: SmokeOutput = {
  text: (text) => process.stdout.write(text),
  log: (line) => console.log(line),
  error: (line) => console.error(line),
};

/**
 * Sends one request to a started helper and prints its replies. Resolves to
 * the exit code: 0 only after a `done` (or a `status`) reply and a clean
 * exit; 1 for an error reply, a helper that cannot start, crashes, exits
 * non-zero, or exits without a final reply.
 */
export function runSmoke(
  child: ChildProcessWithoutNullStreams,
  request: object,
  out: SmokeOutput = consoleOutput,
): Promise<number> {
  return new Promise((resolve) => {
    const started = Date.now();
    let firstText: number | null = null;
    let final: 'ok' | 'error' | null = null;
    let settled = false;
    const settle = (code: number) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    const reader = new MessageReader();
    child.stdout.on('data', (chunk: Buffer) => {
      let replies: unknown[];
      try {
        replies = reader.push(chunk);
      } catch (error) {
        out.error(`The helper sent something that is not a message: ${(error as Error).message}`);
        final = 'error';
        child.kill();
        return;
      }
      for (const raw of replies) {
        const reply = raw as HostReply;
        // The model answering, sent before the text (review on #87); the done line names it too.
        if (reply.type === 'model') continue;
        if (reply.type === 'text') {
          firstText ??= Date.now() - started;
          out.text(reply.text);
          continue;
        }
        if (reply.type === 'done') {
          out.text('\n\n');
          out.log(`Model: ${reply.model}${reply.truncated ? ' (cut off)' : ''}`);
          out.log(`First word after: ${firstText ?? '-'} ms (helper: ${reply.firstTextMs} ms)`);
          out.log(`Whole answer after: ${Date.now() - started} ms`);
          out.log(`Tokens: ${reply.inputTokens} in, ${reply.outputTokens} out`);
          final = 'ok';
        } else if (reply.type === 'error') {
          out.error(`\nError (${reply.kind}): ${reply.message}`);
          if (reply.resetsAt) out.error(`Resets at ${new Date(reply.resetsAt).toLocaleString()}`);
          final = 'error';
        } else {
          out.log(JSON.stringify(reply, null, 2));
          final = reply.problem ? 'error' : 'ok';
          if (reply.problem) out.error(`Not ready: ${reply.problem}`);
        }
        child.stdin.end();
      }
    });
    child.stdin.on('error', () => {}); // Reported through close below.
    child.on('error', (error) => {
      out.error(`Could not start the helper: ${error.message}`);
      settle(1);
    });
    child.on('close', (code, signal) => {
      if (final === null) {
        out.error(
          `\nThe helper exited (${signal ?? `code ${code}`}) without a final reply. Its messages, if any, are above.`,
        );
        return settle(1);
      }
      if (final === 'ok' && code !== 0) {
        out.error(`\nThe helper exited with code ${code}.`);
        return settle(1);
      }
      settle(final === 'ok' ? 0 : 1);
    });
    child.stdin.write(encodeMessage(request));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
