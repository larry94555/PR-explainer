// PR 12.6: Chrome's native messaging, for Node scripts. `npm run bench --
// --server claude` and `node scripts/helperSmoke.ts` talk to the registered
// Claude Code helper the way Chrome does: they find it where Chrome would
// (the manifest file, or on Windows the registry key that names it), start
// the program the manifest names with this extension's origin, and send and
// read messages with a 4-byte length in front.
//
// nativeRuntime() gives ClaudeCodeClient (src/llm/claudeCodeClient.ts) the
// same `connectNative` Chrome does, so the bench goes through the
// extension's own client: one helper per request, a port that reports the
// helper's replies, and `disconnect` to stop it, as Stop does in Chrome.

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { MessageReader, encodeMessage } from '../helper/claudeHost.ts';
import { planForThisComputer } from '../helper/install.ts';

/** The registered manifest's path, or null when Chrome would not find the helper. */
export function registeredManifest(): string | null {
  const plan = planForThisComputer();
  if (plan.registryKey) {
    const query = spawnSync('reg', ['query', plan.registryKey, '/ve'], { encoding: 'utf8' });
    if (query.status !== 0) return null;
    const path = /REG_SZ\s+(.+)$/m.exec(query.stdout)?.[1]?.trim();
    return path && existsSync(path) ? path : null;
  }
  return existsSync(plan.manifestPath) ? plan.manifestPath : null;
}

/** Starts the helper a registered manifest names, as Chrome does. */
export function startHelper(manifestPath: string): ChildProcessWithoutNullStreams {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    path: string;
    allowed_origins: string[];
  };
  const origin = manifest.allowed_origins[0] ?? '';
  // Chrome passes the caller's origin as the first argument; Windows runs a .cmd through cmd.exe.
  return process.platform === 'win32'
    ? spawn('cmd.exe', ['/d', '/s', '/c', `""${manifest.path}" ${origin}"`], {
        windowsVerbatimArguments: true,
      })
    : spawn(manifest.path, [origin]);
}

/** Chrome's words when no helper is registered, which ClaudeCodeClient reads as helper-missing. */
export const NOT_REGISTERED = 'Specified native messaging host not found.';

type Listener<T extends unknown[]> = (...args: T) => void;

/** The part of chrome.runtime that ClaudeCodeClient uses (its NativeRuntime). */
export interface NodeNativeRuntime {
  connectNative(application: string): {
    postMessage(message: unknown): void;
    disconnect(): void;
    onMessage: { addListener(listener: Listener<[unknown]>): void };
    onDisconnect: { addListener(listener: Listener<[]>): void };
  };
  lastError?: { message?: string };
}

/**
 * chrome.runtime's native messaging, for Node: each connectNative starts
 * the helper registered on this computer. `start` and `manifest` are fakes
 * in tests.
 */
export function nativeRuntime(
  options: {
    manifest?: () => string | null;
    start?: (manifestPath: string) => ChildProcessWithoutNullStreams;
  } = {},
): NodeNativeRuntime {
  const findManifest = options.manifest ?? registeredManifest;
  const start = options.start ?? startHelper;
  const runtime: NodeNativeRuntime = {
    connectNative() {
      const onMessage: Listener<[unknown]>[] = [];
      const onDisconnect: Listener<[]>[] = [];
      let open = true;
      // Chrome sets lastError only while the onDisconnect listeners run.
      const close = (message: string | undefined) => {
        if (!open) return;
        open = false;
        runtime.lastError = message === undefined ? undefined : { message };
        for (const listener of onDisconnect) listener();
        runtime.lastError = undefined;
      };
      const manifestPath = findManifest();
      let child: ChildProcessWithoutNullStreams | null = null;
      if (manifestPath) {
        child = start(manifestPath);
        const reader = new MessageReader();
        child.stdout.on('data', (chunk: Buffer) => {
          let replies: unknown[];
          try {
            replies = reader.push(chunk);
          } catch (error) {
            child?.kill();
            return close(`Error when communicating with the native messaging host. ${error}`);
          }
          for (const reply of replies) if (open) for (const listener of onMessage) listener(reply);
        });
        child.stdin.on('error', () => {}); // Reported through close below.
        child.on('error', (error) =>
          close(`Failed to start native messaging host. ${error.message}`),
        );
        child.on('close', () => close('Native host has exited.'));
      } else {
        // Chrome reports a missing helper once the caller is listening.
        queueMicrotask(() => close(NOT_REGISTERED));
      }
      return {
        postMessage(message) {
          if (open && child) child.stdin.write(encodeMessage(message));
        },
        disconnect() {
          // No onDisconnect for the side that disconnects, as in Chrome.
          open = false;
          child?.stdin.end();
          child?.kill();
        },
        onMessage: { addListener: (listener) => void onMessage.push(listener) },
        onDisconnect: { addListener: (listener) => void onDisconnect.push(listener) },
      };
    },
  };
  return runtime;
}
