import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Chromium-based browsers that take `--app` and `--user-data-dir`, in fallback order, with how each
 * platform names them: the macOS app and bundle id, the Windows install path and URL ProgId prefix,
 * and the Linux commands (also the `.desktop` names `xdg-settings` reports).
 */
const CHROMIUM_BROWSERS = [
  { mac: 'Google Chrome', bundleId: 'com.google.chrome', windows: 'Google\\Chrome\\Application\\chrome.exe', progId: 'ChromeHTML', linux: ['google-chrome', 'google-chrome-stable'] },
  { mac: 'Google Chrome Canary', bundleId: 'com.google.chrome.canary', windows: 'Google\\Chrome SxS\\Application\\chrome.exe', progId: 'ChromeSSHTM', linux: [] },
  { mac: 'Chromium', bundleId: 'org.chromium.chromium', windows: 'Chromium\\Application\\chrome.exe', progId: 'ChromiumHTM', linux: ['chromium', 'chromium-browser'] },
  { mac: 'Microsoft Edge', bundleId: 'com.microsoft.edgemac', windows: 'Microsoft\\Edge\\Application\\msedge.exe', progId: 'MSEdgeHTM', linux: ['microsoft-edge', 'microsoft-edge-stable'] },
  { mac: 'Brave Browser', bundleId: 'com.brave.browser', windows: 'BraveSoftware\\Brave-Browser\\Application\\brave.exe', progId: 'BraveHTML', linux: ['brave-browser', 'brave'] },
  { mac: 'Vivaldi', bundleId: 'com.vivaldi.vivaldi', windows: 'Vivaldi\\Application\\vivaldi.exe', progId: 'VivaldiHTM', linux: ['vivaldi', 'vivaldi-stable'] },
];
type ChromiumBrowser = (typeof CHROMIUM_BROWSERS)[number];

/**
 * Finds a Chromium-based browser: `override` if given, else the system's default browser when it
 * is one of `CHROMIUM_BROWSERS`, else the first of them that is installed.
 */
export function findChromium(override?: string): string | null {
  if (override) return existsSync(override) ? override : null;
  const preferred = defaultChromium();
  const browsers = preferred ? [preferred, ...CHROMIUM_BROWSERS.filter((browser) => browser !== preferred)] : CHROMIUM_BROWSERS;
  return browsers.flatMap(installCandidates).find((candidate) => existsSync(candidate)) ?? null;
}

function installCandidates(browser: ChromiumBrowser): string[] {
  if (process.platform === 'darwin') {
    return ['/Applications', path.join(os.homedir(), 'Applications')].map((dir) => path.join(dir, `${browser.mac}.app`, 'Contents', 'MacOS', browser.mac));
  }
  if (process.platform === 'win32') {
    const roots = [process.env.LOCALAPPDATA, process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']].filter(Boolean) as string[];
    return roots.map((root) => path.join(root, browser.windows));
  }
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  return browser.linux.flatMap((command) => dirs.map((dir) => path.join(dir, command)));
}

/** The system's default browser for https links, if it is one of `CHROMIUM_BROWSERS`. */
function defaultChromium(): ChromiumBrowser | null {
  try {
    if (process.platform === 'darwin') {
      const plist = path.join(os.homedir(), 'Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist');
      return chromiumForBundleId(macDefaultBrowserBundleId(execFileSync('plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8' })));
    }
    if (process.platform === 'win32') {
      const key = 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice';
      return chromiumForProgId(windowsDefaultBrowserProgId(execFileSync('reg', ['query', key, '/v', 'ProgId'], { encoding: 'utf8' })));
    }
    return chromiumForDesktopFile(execFileSync('xdg-settings', ['get', 'default-web-browser'], { encoding: 'utf8' }).trim());
  } catch {
    return null;
  }
}

/** The https handler's bundle id from `com.apple.launchservices.secure.plist`, as JSON. */
export function macDefaultBrowserBundleId(launchServicesJson: string): string | null {
  const handlers: { LSHandlerURLScheme?: string; LSHandlerRoleAll?: string }[] = JSON.parse(launchServicesJson).LSHandlers ?? [];
  return handlers.find((handler) => handler.LSHandlerURLScheme === 'https')?.LSHandlerRoleAll ?? null;
}

/** The `ProgId` value from `reg query …\\https\\UserChoice /v ProgId` output. */
export function windowsDefaultBrowserProgId(regQueryOutput: string): string | null {
  return /ProgId\s+REG_SZ\s+(\S+)/.exec(regQueryOutput)?.[1] ?? null;
}

export function chromiumForBundleId(bundleId: string | null): ChromiumBrowser | null {
  return CHROMIUM_BROWSERS.find((browser) => browser.bundleId === bundleId?.toLowerCase()) ?? null;
}

/** Some browsers suffix their ProgId per install (`VivaldiHTM.ABC123`). */
export function chromiumForProgId(progId: string | null): ChromiumBrowser | null {
  return (progId && CHROMIUM_BROWSERS.find((browser) => progId === browser.progId || progId.startsWith(`${browser.progId}.`))) || null;
}

export function chromiumForDesktopFile(desktopFile: string): ChromiumBrowser | null {
  const command = desktopFile.replace(/\.desktop$/, '');
  return CHROMIUM_BROWSERS.find((browser) => browser.linux.includes(command)) ?? null;
}

/** A browser profile of our own, so app windows never touch the user's profile or its extensions. */
export function browserProfileDir(): string {
  const base =
    process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support')
      : process.platform === 'win32'
        ? (process.env.LOCALAPPDATA ?? os.tmpdir())
        : (process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'));
  return path.join(base, 'nativescript-devtools', 'browser-profile');
}

export interface AppWindowOptions {
  width?: number;
  height?: number;
}

/**
 * Chromium treats a fully covered window as hidden (on macOS) and stops painting it and throttles
 * its timers, so the screencast and panels freeze behind other windows. These are browser-process
 * switches: only the launch that starts the browser on the profile applies them.
 */
const KEEP_COVERED_WINDOWS_LIVE = [
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
];

export function appWindowArgs(url: string, profileDir: string, { width = 1280, height = 820 }: AppWindowOptions = {}): string[] {
  return [
    `--app=${url}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    `--window-size=${width},${height}`,
    ...KEEP_COVERED_WINDOWS_LIVE,
  ];
}

/**
 * Opens `url` as a Chromium app window (no tabs or address bar). Launches after the first hand
 * their window to the already running browser and exit, so only the first process owns windows.
 */
export class AppWindowLauncher {
  private browserProcess: ChildProcess | null = null;
  readonly executable: string;
  readonly profileDir: string;

  constructor(executable: string, profileDir: string) {
    this.executable = executable;
    this.profileDir = profileDir;
  }

  open(url: string, options: AppWindowOptions = {}): void {
    mkdirSync(this.profileDir, { recursive: true });
    const child = spawn(this.executable, appWindowArgs(url, this.profileDir, options), { detached: true, stdio: 'ignore' });
    child.on('error', (error) => console.error(`[browser] could not start ${this.executable}: ${error.message}`));
    child.unref();
    if (!this.browserProcess || this.browserProcess.exitCode !== null || this.browserProcess.signalCode !== null) {
      this.browserProcess = child;
    }
  }

  /** Closes the windows this launcher opened, by quitting the browser instance on our profile. */
  close(): void {
    const browser = this.browserProcess;
    if (browser && browser.exitCode === null && browser.signalCode === null) browser.kill('SIGTERM');
  }
}
