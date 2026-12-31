// PR 12.1: `npm run helper:install` and `npm run helper:uninstall`.
//
// Registers the Claude Code helper (claudeHost.ts) with Chrome for this user,
// as Chrome's native messaging asks:
// - macOS and Linux: a manifest file in Chrome's NativeMessagingHosts folder.
// - Windows: a manifest file anywhere, and a registry key under
//   HKEY_CURRENT_USER that points at it.
// The manifest lets only this extension's ID (from the `key` in
// public/manifest.json) start the helper. Chrome starts it through a small
// launcher (a shell script, or a .cmd file on Windows) that runs this Node on
// claudeHost.ts.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, posix, resolve, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HOST_NAME, findClaude } from './claudeHost.ts';

/** The ID Chrome gives an extension with this manifest `key` (base64 of its public key). */
export function extensionIdFromKey(key: string): string {
  const hash = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex');
  return [...hash.slice(0, 32)].map((h) => String.fromCharCode(97 + parseInt(h, 16))).join('');
}

export interface InstallPlan {
  platform: NodeJS.Platform;
  /** The native messaging manifest Chrome reads. */
  manifestPath: string;
  manifest: {
    name: string;
    description: string;
    path: string;
    type: 'stdio';
    allowed_origins: string[];
  };
  /** The program Chrome starts, and what it holds. */
  launcherPath: string;
  launcher: string;
  /** The folder that holds the launcher (and, on Windows, the manifest); removed when empty. */
  dataDir: string;
  /** Windows only: the registry key whose default value is the manifest's path. */
  registryKey?: string;
}

export interface PlanInput {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  nodePath: string;
  hostScript: string;
  extensionId: string;
}

/** Quotes a path for a POSIX shell. */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Where everything goes on each system, and what each file holds. */
export function planInstall(input: PlanInput): InstallPlan {
  const { platform, home, env, nodePath, hostScript, extensionId } = input;
  const base = {
    name: HOST_NAME,
    description: 'PR Explainer: runs your own Claude Code for explanations and chat',
    type: 'stdio' as const,
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? win32.join(home, 'AppData', 'Local');
    const dataDir = win32.join(local, 'PR Explainer');
    const launcherPath = win32.join(dataDir, 'claude-host.cmd');
    return {
      platform,
      dataDir,
      manifestPath: win32.join(dataDir, `${HOST_NAME}.json`),
      manifest: { ...base, path: launcherPath },
      launcherPath,
      launcher: `@echo off\r\n"${nodePath}" "${hostScript}" %*\r\n`,
      registryKey: `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
    };
  }
  const hostsDir =
    platform === 'darwin'
      ? posix.join(
          home,
          'Library',
          'Application Support',
          'Google',
          'Chrome',
          'NativeMessagingHosts',
        )
      : posix.join(
          env.XDG_CONFIG_HOME ?? posix.join(home, '.config'),
          'google-chrome',
          'NativeMessagingHosts',
        );
  const dataDir =
    platform === 'darwin'
      ? posix.join(home, 'Library', 'Application Support', 'PR Explainer')
      : posix.join(env.XDG_DATA_HOME ?? posix.join(home, '.local', 'share'), 'pr-explainer');
  const launcherPath = posix.join(dataDir, 'claude-host');
  return {
    platform,
    dataDir,
    manifestPath: posix.join(hostsDir, `${HOST_NAME}.json`),
    manifest: { ...base, path: launcherPath },
    launcherPath,
    launcher: `#!/bin/sh\nexec ${shQuote(nodePath)} ${shQuote(hostScript)} "$@"\n`,
  };
}

/** `reg` arguments that point Chrome at the manifest. */
export function registryAddArgs(plan: InstallPlan): string[] {
  return ['add', plan.registryKey!, '/ve', '/t', 'REG_SZ', '/d', plan.manifestPath, '/f'];
}

export function registryDeleteArgs(plan: InstallPlan): string[] {
  return ['delete', plan.registryKey!, '/f'];
}

/** Runs `reg` with these arguments and returns its exit code. Swapped out in tests. */
export type RunReg = (args: string[]) => number;

const realReg: RunReg = (args) =>
  spawnSync('reg', args, { stdio: 'ignore', windowsHide: true }).status ?? 1;

export function install(plan: InstallPlan, runReg: RunReg = realReg): void {
  mkdirSync(plan.dataDir, { recursive: true });
  writeFileSync(plan.launcherPath, plan.launcher, 'utf8');
  if (plan.platform !== 'win32') chmodSync(plan.launcherPath, 0o755);
  mkdirSync(dirname(plan.manifestPath), { recursive: true });
  writeFileSync(plan.manifestPath, `${JSON.stringify(plan.manifest, null, 2)}\n`, 'utf8');
  if (plan.registryKey && runReg(registryAddArgs(plan)) !== 0) {
    throw new Error(`Could not write the registry key ${plan.registryKey}`);
  }
}

/** Removes what install wrote. Returns false when nothing was installed. */
export function uninstall(plan: InstallPlan, runReg: RunReg = realReg): boolean {
  const found = existsSync(plan.manifestPath) || existsSync(plan.launcherPath);
  rmSync(plan.manifestPath, { force: true });
  rmSync(plan.launcherPath, { force: true });
  try {
    rmdirSync(plan.dataDir);
  } catch {
    // Not empty (something else of ours is there) or already gone.
  }
  // `reg delete` fails when the key is not there, which is fine.
  if (plan.registryKey) runReg(registryDeleteArgs(plan));
  return found;
}

const root = resolve(import.meta.dirname, '..');

/** The plan for this computer, this Node and this checkout. */
export function planForThisComputer(): InstallPlan {
  const manifest = JSON.parse(readFileSync(resolve(root, 'public', 'manifest.json'), 'utf8')) as {
    key: string;
  };
  return planInstall({
    platform: process.platform,
    home: homedir(),
    env: process.env,
    nodePath: process.execPath,
    hostScript: resolve(root, 'helper', 'claudeHost.ts'),
    extensionId: extensionIdFromKey(manifest.key),
  });
}

function main(command: string | undefined): void {
  const plan = planForThisComputer();
  if (command === 'install') {
    install(plan);
    const id = plan.manifest.allowed_origins[0];
    console.log(`Registered the Claude Code helper (${HOST_NAME}) with Chrome.`);
    console.log(`  Manifest: ${plan.manifestPath}`);
    if (plan.registryKey) console.log(`  Registry: ${plan.registryKey}`);
    console.log(`  Launcher: ${plan.launcherPath}`);
    console.log(`  Allowed extension: ${id}`);
    const claude = findClaude(process.env);
    console.log(
      claude
        ? `  Claude Code: ${claude.command}`
        : '  Claude Code was not found. Install it from https://code.claude.com, then run claude auth login.',
    );
  } else if (command === 'uninstall') {
    const found = uninstall(plan);
    console.log(
      found
        ? `Removed the Claude Code helper (${HOST_NAME}) from Chrome.`
        : 'The Claude Code helper was not registered; nothing to remove.',
    );
  } else {
    console.error('Usage: node helper/install.ts install | uninstall');
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]);
}
