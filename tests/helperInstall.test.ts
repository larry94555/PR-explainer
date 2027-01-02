// @vitest-environment node
// PR 12.1: `npm run helper:install` registers the Claude Code helper with
// Chrome for this user, and `npm run helper:uninstall` removes it.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOST_NAME } from '../helper/claudeHost.ts';
import {
  install,
  planInstall,
  registryAddArgs,
  registryDeleteArgs,
  uninstall,
  type PlanInput,
} from '../helper/install.ts';

const ID = 'kpjpnmckhfhoegcdicafkolfiapiadll';

const input = (over: Partial<PlanInput>): PlanInput => ({
  platform: 'linux',
  home: '/home/larry',
  env: {},
  nodePath: '/usr/bin/node',
  hostScript: '/src/pr-explainer/helper/claudeHost.ts',
  extensionId: ID,
  ...over,
});

describe('where the helper is registered', () => {
  it('on macOS, in Chrome’s NativeMessagingHosts folder', () => {
    const plan = planInstall(input({ platform: 'darwin', home: '/Users/larry' }));
    expect(plan.manifestPath).toBe(
      `/Users/larry/Library/Application Support/Google/Chrome/NativeMessagingHosts/${HOST_NAME}.json`,
    );
    expect(plan.launcherPath).toBe(
      '/Users/larry/Library/Application Support/PR Explainer/claude-host',
    );
    expect(plan.registryKey).toBeUndefined();
  });

  it('on Linux, in ~/.config/google-chrome', () => {
    const plan = planInstall(input({}));
    expect(plan.manifestPath).toBe(
      `/home/larry/.config/google-chrome/NativeMessagingHosts/${HOST_NAME}.json`,
    );
    expect(plan.launcherPath).toBe('/home/larry/.local/share/pr-explainer/claude-host');
  });

  it('on Windows, in a registry key under HKEY_CURRENT_USER naming the manifest', () => {
    const plan = planInstall(
      input({
        platform: 'win32',
        home: 'C:\\Users\\larry',
        env: { LOCALAPPDATA: 'C:\\Users\\larry\\AppData\\Local' },
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        hostScript: 'C:\\src\\PR-explainer\\helper\\claudeHost.ts',
      }),
    );
    expect(plan.manifestPath).toBe(
      `C:\\Users\\larry\\AppData\\Local\\PR Explainer\\${HOST_NAME}.json`,
    );
    expect(plan.registryKey).toBe(
      `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
    );
    expect(registryAddArgs(plan)).toEqual([
      'add',
      plan.registryKey,
      '/ve',
      '/t',
      'REG_SZ',
      '/d',
      plan.manifestPath,
      '/f',
    ]);
    expect(registryDeleteArgs(plan)).toEqual(['delete', plan.registryKey, '/f']);
    // A .cmd wrapper that runs Node on the helper.
    expect(plan.launcherPath).toBe(
      'C:\\Users\\larry\\AppData\\Local\\PR Explainer\\claude-host.cmd',
    );
    expect(plan.launcher).toBe(
      '@echo off\r\n"C:\\Program Files\\nodejs\\node.exe" "C:\\src\\PR-explainer\\helper\\claudeHost.ts" %*\r\n',
    );
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'names the helper and allows only this extension on %s',
    (platform) => {
      const plan = planInstall(input({ platform }));
      expect(plan.manifest).toEqual({
        name: HOST_NAME,
        description: expect.any(String),
        path: plan.launcherPath,
        type: 'stdio',
        allowed_origins: [`chrome-extension://${ID}/`],
      });
    },
  );

  it('uses a name Chrome accepts', () => {
    // Lowercase letters, digits, underscores and dots, not starting or ending with a dot.
    expect(HOST_NAME).toMatch(/^[a-z0-9_]+(\.[a-z0-9_]+)*$/);
  });

  it('quotes paths with spaces and quotes in the shell launcher', () => {
    const plan = planInstall(
      input({ nodePath: '/opt/my node/bin/node', hostScript: "/src/it's/claudeHost.ts" }),
    );
    expect(plan.launcher).toBe(
      `#!/bin/sh\nexec '/opt/my node/bin/node' '/src/it'\\''s/claudeHost.ts' "$@"\n`,
    );
  });
});

describe('install and uninstall', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'helper-install-'));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it.each(['linux', 'darwin'] as const)('writes and then removes everything on %s', (platform) => {
    const plan = planInstall(input({ platform, home }));
    install(plan);
    expect(JSON.parse(readFileSync(plan.manifestPath, 'utf8'))).toEqual(plan.manifest);
    expect(readFileSync(plan.launcherPath, 'utf8')).toBe(plan.launcher);
    // Executable. Windows keeps no Unix permission bits, so this is only checked elsewhere.
    if (process.platform !== 'win32') expect(statSync(plan.launcherPath).mode & 0o111).toBe(0o111);

    expect(uninstall(plan)).toBe(true);
    expect(existsSync(plan.manifestPath)).toBe(false);
    expect(existsSync(plan.launcherPath)).toBe(false);
    expect(existsSync(plan.dataDir)).toBe(false);
    expect(uninstall(plan)).toBe(false); // Nothing left to remove.
  });

  it('adds the registry key on Windows and deletes it on uninstall', () => {
    const plan = { ...planInstall(input({ platform: 'win32', home })) };
    // Use real folders under the temp home, with this system's separators.
    plan.dataDir = join(home, 'PR Explainer');
    plan.manifestPath = join(plan.dataDir, `${HOST_NAME}.json`);
    plan.launcherPath = join(plan.dataDir, 'claude-host.cmd');
    const calls: string[][] = [];
    const reg = (args: string[]) => (calls.push(args), 0);
    install(plan, reg);
    expect(calls).toEqual([registryAddArgs(plan)]);
    expect(existsSync(plan.manifestPath)).toBe(true);
    expect(uninstall(plan, reg)).toBe(true);
    expect(calls).toEqual([registryAddArgs(plan), registryDeleteArgs(plan)]);
    expect(existsSync(plan.dataDir)).toBe(false);
  });

  it('says so when the registry key cannot be written', () => {
    const plan = { ...planInstall(input({ platform: 'win32', home })) };
    plan.dataDir = join(home, 'PR Explainer');
    plan.manifestPath = join(plan.dataDir, `${HOST_NAME}.json`);
    plan.launcherPath = join(plan.dataDir, 'claude-host.cmd');
    expect(() => install(plan, () => 1)).toThrow(/registry key/);
  });
});
