import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const FORWARDED_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

export interface ElectronInstall {
  binary: string;
  version: string;
  dir: string;
}

/**
 * Finds an Electron the user installed, since the package doesn't depend on it: one this package
 * resolves (e.g. next to it in a project), then one in the working directory's project, then a
 * global one. `problems` collects installs that were found but couldn't be used.
 */
export function findElectron(packageRoot: string, problems: string[] = []): ElectronInstall | null {
  for (const base of [packageRoot, process.cwd(), globalNpmRoot()]) {
    if (!base) continue;
    const require = createRequire(path.join(base, 'noop.js'));
    let manifest: string;
    try {
      manifest = require.resolve('electron/package.json');
    } catch {
      continue;
    }
    try {
      // The electron package's main export is the path to its binary, downloaded on first use.
      const binary: string = require('electron');
      const { version } = JSON.parse(readFileSync(manifest, 'utf8'));
      return { binary, version, dir: path.dirname(manifest) };
    } catch (error) {
      problems.push(`${path.dirname(manifest)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return null;
}

function globalNpmRoot(): string | null {
  try {
    return execFileSync('npm', ['root', '-g'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: process.platform === 'win32',
    }).trim();
  } catch {
    return null;
  }
}

/** Only `^<major>.<minor>.<patch>` ranges are understood; package.json keeps the peer range in that form. */
export function inCaretRange(version: string, range: string): boolean {
  const wanted = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(range);
  const actual = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!wanted || !actual) return true;
  const [, wantedMajor, wantedMinor, wantedPatch] = wanted.map(Number);
  const [, major, minor, patch] = actual.map(Number);
  if (major !== wantedMajor) return false;
  return minor > wantedMinor || (minor === wantedMinor && patch >= wantedPatch);
}

/**
 * Runs the packaged Electron app (out/main) with the user's Electron and resolves with its exit
 * code. Electron is given the package root, not the main script: the app finds vendor/ and
 * sim-capture through `app.getAppPath()`, which is the script's directory when given a file.
 */
export function runElectronApp(electron: ElectronInstall, packageRoot: string, env: NodeJS.ProcessEnv): Promise<number> {
  const childEnv = { ...process.env, ...env };
  // Set, it makes Electron run as plain Node, which can't load the app.
  delete childEnv.ELECTRON_RUN_AS_NODE;
  // In a process group of its own, so a terminal's Ctrl+C reaches Electron once, through `forward`:
  // a second SIGINT kills it before it has cleaned up.
  const child = spawn(electron.binary, [packageRoot], { stdio: 'inherit', env: childEnv, detached: process.platform !== 'win32' });
  const forward = (signal: NodeJS.Signals) => child.kill(signal);
  // SIGHUP too: in its own group, Electron doesn't get the hangup when the terminal closes.
  for (const name of FORWARDED_SIGNALS) process.on(name, forward);
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      for (const name of FORWARDED_SIGNALS) process.off(name, forward);
      resolve(code ?? 128 + (signal ? os.constants.signals[signal] : 0));
    });
  });
}
