// PR 12.1: talks to the registered Claude Code helper the way Chrome does,
// to check it works before the extension uses it.
//
//   node scripts/helperSmoke.ts haiku "Say hello"
//   node scripts/helperSmoke.ts status
//
// It finds the helper where Chrome would (the manifest file, or on Windows
// the registry key that names it), starts the program the manifest names,
// sends one request with a 4-byte length in front, and prints the replies.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import {
  CLAUDE_MODELS,
  MessageReader,
  encodeMessage,
  type ClaudeModel,
  type HostReply,
} from '../helper/claudeHost.ts';
import { planForThisComputer } from '../helper/install.ts';

/** The registered manifest's path, or null when Chrome would not find the helper. */
function registeredManifest(): string | null {
  const plan = planForThisComputer();
  if (plan.registryKey) {
    const query = spawnSync('reg', ['query', plan.registryKey, '/ve'], { encoding: 'utf8' });
    if (query.status !== 0) return null;
    const path = /REG_SZ\s+(.+)$/m.exec(query.stdout)?.[1]?.trim();
    return path && existsSync(path) ? path : null;
  }
  return existsSync(plan.manifestPath) ? plan.manifestPath : null;
}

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
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    path: string;
    allowed_origins: string[];
  };
  const origin = manifest.allowed_origins[0] ?? '';
  // Chrome passes the caller's origin as the first argument; Windows runs a .cmd through cmd.exe.
  const child =
    process.platform === 'win32'
      ? spawn('cmd.exe', ['/d', '/s', '/c', `""${manifest.path}" ${origin}"`], {
          windowsVerbatimArguments: true,
        })
      : spawn(manifest.path, [origin]);
  child.stderr.pipe(process.stderr);

  const started = Date.now();
  let firstText: number | null = null;
  const reader = new MessageReader();
  child.stdout.on('data', (chunk: Buffer) => {
    for (const raw of reader.push(chunk)) {
      const reply = raw as HostReply;
      if (reply.type === 'text') {
        firstText ??= Date.now() - started;
        process.stdout.write(reply.text);
      } else if (reply.type === 'done') {
        process.stdout.write('\n\n');
        console.log(`Model: ${reply.model}${reply.truncated ? ' (cut off)' : ''}`);
        console.log(`First word after: ${firstText ?? '-'} ms (helper: ${reply.firstTextMs} ms)`);
        console.log(`Whole answer after: ${Date.now() - started} ms`);
        console.log(`Tokens: ${reply.inputTokens} in, ${reply.outputTokens} out`);
        child.stdin.end();
      } else if (reply.type === 'error') {
        console.error(`\nError (${reply.kind}): ${reply.message}`);
        if (reply.resetsAt) console.error(`Resets at ${new Date(reply.resetsAt).toLocaleString()}`);
        process.exitCode = 1;
        child.stdin.end();
      } else {
        console.log(JSON.stringify(reply, null, 2));
        child.stdin.end();
      }
    }
  });
  child.stdin.write(encodeMessage(request));
}

main(process.argv.slice(2));
