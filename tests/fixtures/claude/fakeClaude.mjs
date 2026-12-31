// A stand-in for Claude Code in claudeHost.test.ts. It behaves as the
// environment says:
//   FAKE_CLAUDE_OUTPUT     a .jsonl file printed for `claude -p`
//   FAKE_CLAUDE_HANG       "1": after printing, wait until killed (for Stop)
//   FAKE_CLAUDE_LOG        a file `claude -p` writes its arguments, folder, stdin,
//                          settings and environment to; absent if it never ran
//   FAKE_CLAUDE_AUTH       JSON printed for `claude auth status`
//   FAKE_CLAUDE_AUTH_EXIT  that command's exit code
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const env = process.env;

if (args[0] === '--version') {
  console.log('2.1.358 (Claude Code)');
  process.exit(0);
}

if (args[0] === 'auth' && args[1] === 'status') {
  console.log(env.FAKE_CLAUDE_AUTH ?? '{"loggedIn":false,"authMethod":"none"}');
  // FAKE_CLAUDE_AUTH_SLEEP: wait this many ms before exiting, to hit the time limit.
  setTimeout(
    () => process.exit(Number(env.FAKE_CLAUDE_AUTH_EXIT ?? 1)),
    Number(env.FAKE_CLAUDE_AUTH_SLEEP ?? 0),
  );
} else {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => (stdin += chunk));
  process.stdin.on('end', () => {
    const at = args.indexOf('--system-prompt-file');
    if (env.FAKE_CLAUDE_LOG) {
      writeFileSync(
        env.FAKE_CLAUDE_LOG,
        JSON.stringify({
          args,
          cwd: process.cwd(),
          cwdFiles: readdirSync(process.cwd()),
          stdin,
          systemPrompt: at >= 0 ? readFileSync(args[at + 1], 'utf8') : null,
          settings: JSON.parse(readFileSync(args[args.indexOf('--settings') + 1], 'utf8')),
          apiKey: env.ANTHROPIC_API_KEY ?? null,
          baseUrl: env.ANTHROPIC_BASE_URL ?? null,
          pid: process.pid,
        }),
      );
    }
    const output = env.FAKE_CLAUDE_OUTPUT ? readFileSync(env.FAKE_CLAUDE_OUTPUT, 'utf8') : '';
    // Split mid-line, as a pipe may deliver it.
    const half = Math.floor(output.length / 2);
    process.stdout.write(output.slice(0, half));
    setTimeout(() => {
      process.stdout.write(output.slice(half));
      if (env.FAKE_CLAUDE_HANG === '1') setInterval(() => {}, 1000);
    }, 20);
  });
}
