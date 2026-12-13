import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAC_APPS = [
  'Google Chrome.app/Contents/MacOS/Google Chrome',
  'Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  'Chromium.app/Contents/MacOS/Chromium',
  'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];
const LINUX_COMMANDS = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable'];
const WINDOWS_PATHS = ['Google\\Chrome\\Application\\chrome.exe', 'Google\\Chrome SxS\\Application\\chrome.exe', 'Chromium\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe'];

/** Finds an installed Chromium-based browser: `override` if given, else Chrome, Chrome Canary, Chromium or Edge. */
export function findChromium(override?: string): string | null {
  if (override) return existsSync(override) ? override : null;
  const candidates: string[] = [];
  if (process.platform === 'darwin') {
    for (const dir of ['/Applications', path.join(os.homedir(), 'Applications')]) {
      candidates.push(...MAC_APPS.map((app) => path.join(dir, app)));
    }
  } else if (process.platform === 'win32') {
    const roots = [process.env.LOCALAPPDATA, process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']].filter(Boolean) as string[];
    for (const relative of WINDOWS_PATHS) candidates.push(...roots.map((root) => path.join(root, relative)));
  } else {
    const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
    for (const command of LINUX_COMMANDS) candidates.push(...dirs.map((dir) => path.join(dir, command)));
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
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

  open(url: string, { width = 1280, height = 820 }: AppWindowOptions = {}): void {
    mkdirSync(this.profileDir, { recursive: true });
    const child = spawn(
      this.executable,
      [`--app=${url}`, `--user-data-dir=${this.profileDir}`, '--no-first-run', '--no-default-browser-check', `--window-size=${width},${height}`],
      { detached: true, stdio: 'ignore' },
    );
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
