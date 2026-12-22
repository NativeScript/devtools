#!/usr/bin/env node
// Installs a packed @nativescript/devtools tarball into a temporary project and checks it as a
// user would get it from npm:
// - nothing in the install declares install scripts, and Electron is not installed;
// - the sim-capture helper, when the package has it, is an executable universal Mach-O binary.
//   It must be there on macOS, or when the checkout pins a release in sim-capture.json;
// - `nativescript-devtools --no-open` serves the launcher, /json/list and the bundled frontend,
//   and stops cleanly on Ctrl+C;
// - `--electron` without Electron exits non-zero with install instructions;
// - with --electron-from <dir> (a directory whose node_modules has Electron), `--electron` run
//   from there starts the Electron app on the bundled frontend and quits on Ctrl+C.
//
//   node scripts/smoke-package.mjs <package.tgz> [--electron-from <dir>] [--keep]
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { machOArchs } from './lib/mach-o.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { 'electron-from': { type: 'string' }, keep: { type: 'boolean', default: false } },
});
if (positionals.length !== 1) {
  console.error('Usage: node scripts/smoke-package.mjs <package.tgz> [--electron-from <dir>] [--keep]');
  process.exit(2);
}
const tarball = path.resolve(positionals[0]);
const PACKAGE = '@nativescript/devtools';
const START_TIMEOUT_MS = 20000;
const STOP_TIMEOUT_MS = 10000;
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare'];

function log(message) {
  console.log(`[smoke-package] ${message}`);
}

function check(condition, message) {
  if (!condition) throw new Error(message);
  log(`ok: ${message}`);
}

// Under the OS temp dir, so module resolution from the project can't walk up into a checkout's
// node_modules/electron. The real path, because that is what the CLI and Electron report and run.
const project = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ns-devtools-package-')));
// An empty global prefix, so `npm root -g` in the CLI can't find a globally installed Electron.
const emptyPrefix = path.join(project, '.empty-npm-prefix');
mkdirSync(emptyPrefix);
const children = new Set();

try {
  writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'smoke', private: true }));
  log(`installing ${tarball} into ${project}`);
  execFileSync('npm', ['install', '--no-audit', '--no-fund', tarball], {
    cwd: project,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });

  const modules = path.join(project, 'node_modules');
  const installed = path.join(modules, PACKAGE);
  check(!existsSync(path.join(modules, 'electron')), 'electron is not installed');
  const withScripts = installedPackages(modules).filter(({ manifest, dir }) => {
    return INSTALL_SCRIPTS.some((name) => manifest.scripts?.[name]) || existsSync(path.join(dir, 'binding.gyp'));
  });
  check(withScripts.length === 0, `no installed package has install scripts${withScripts.length ? `: ${withScripts.map(({ dir }) => dir).join(', ')}` : ''}`);
  check(existsSync(path.join(installed, 'vendor', 'devtools-frontend', 'ns_app.html')), 'the frontend is in the package');
  check(!existsSync(path.join(installed, 'src')), 'the TypeScript sources are not in the package');

  const simCapture = path.join(installed, 'out', 'native', 'sim-capture');
  const pinned = existsSync(path.join(import.meta.dirname, '..', 'sim-capture.json'));
  if (existsSync(simCapture) || process.platform === 'darwin' || pinned) {
    check(existsSync(simCapture) && (statSync(simCapture).mode & 0o111) !== 0, 'sim-capture is in the package and executable');
    const archs = machOArchs(simCapture) ?? [];
    check(archs.includes('arm64') && archs.includes('x86_64'), `sim-capture is a universal Mach-O binary (${archs.join(' ') || 'not Mach-O'})`);
  } else {
    log('sim-capture is not in the package: no sim-capture.json pin, and packed off macOS');
  }

  const bin = path.join(modules, '.bin', process.platform === 'win32' ? 'nativescript-devtools.cmd' : 'nativescript-devtools');
  const env = { ...process.env, npm_config_prefix: emptyPrefix };
  delete env.NS_DEVTOOLS_FRONTEND_PATH;
  delete env.NS_DEVTOOLS_PORT;

  const port = await freePort();
  const cli = start(bin, ['--no-open', '--port', String(port)], { cwd: project, env });
  const base = `http://127.0.0.1:${port}`;
  await waitFor(() => fetchOk(`${base}/json/list`), START_TIMEOUT_MS, `${base}/json/list`);
  const targets = await (await fetch(`${base}/json/list`)).json();
  check(Array.isArray(targets), `/json/list answers (${targets.length} targets)`);
  const version = await (await fetch(`${base}/json/version`)).json();
  check(version.Browser === 'NativeScript DevTools', '/json/version answers');
  const launcher = await fetch(`${base}/launcher/`);
  check(launcher.ok && (await launcher.text()).includes('<html'), '/launcher/ serves the launcher UI');
  const frontend = await fetch(`${base}/frontend/ns_app.html`);
  check(frontend.ok && (await frontend.text()).includes('<html'), '/frontend/ns_app.html serves the bundled frontend');
  check(!/not built|no DevTools frontend build found/.test(cli.output()), 'the CLI found the launcher and the frontend');
  cli.interrupt();
  const code = await cli.exited(STOP_TIMEOUT_MS);
  check(code === 0, `Ctrl+C (SIGINT to its process group) stops the CLI (exit ${code})`);

  const electronMissing = start(bin, ['--electron'], { cwd: project, env });
  const missingCode = await electronMissing.exited(STOP_TIMEOUT_MS);
  check(missingCode !== 0 && /npm i -g electron@\d+/.test(electronMissing.output()), `--electron without Electron exits ${missingCode} with install instructions`);

  if (values['electron-from']) await smokeElectron(bin, path.resolve(values['electron-from']), installed, env);
  log('passed');
} finally {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  // Electron runs in a process group of its own, so killing the CLI doesn't take it along.
  for (const { pid } of processesUnder(project)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  if (values.keep) log(`kept ${project}`);
  else rmSync(project, { recursive: true, force: true });
}

async function smokeElectron(bin, cwd, installed, env) {
  const port = await freePort();
  const userData = path.join(project, 'electron-user-data');
  const app = start(bin, ['--electron', '--port', String(port)], { cwd, env: { ...env, NS_DEVTOOLS_USER_DATA_DIR: userData } });
  await waitFor(() => fetchOk(`http://127.0.0.1:${port}/json/list`), START_TIMEOUT_MS * 3, `Electron app on port ${port}`);
  const frontendLine = app.output().match(/\[proxy\] frontend: (.*)/)?.[1] ?? '';
  check(frontendLine.startsWith(path.join(installed, 'vendor', 'devtools-frontend')), `the Electron app uses the bundled frontend (${frontendLine})`);
  app.interrupt();
  const code = await app.exited(STOP_TIMEOUT_MS);
  check(code === 0, `Ctrl+C (SIGINT to its process group) quits the Electron app (exit ${code})`);
  await delay(500);
  const leftovers = processesUnder(installed);
  check(leftovers.length === 0, `no process from the package is left running${leftovers.map(({ command }) => `\n${command}`).join('')}`);
}

function processesUnder(dir) {
  if (process.platform === 'win32') return [];
  return execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter((match) => match && match[2].includes(dir) && Number(match[1]) !== process.pid)
    .map((match) => ({ pid: Number(match[1]), command: match[2] }));
}

function installedPackages(modules) {
  const dirs = [];
  for (const name of readdirSync(modules)) {
    if (name.startsWith('.')) continue;
    if (name.startsWith('@')) {
      for (const scoped of readdirSync(path.join(modules, name))) dirs.push(path.join(modules, name, scoped));
    } else {
      dirs.push(path.join(modules, name));
    }
  }
  return dirs.flatMap((dir) => {
    const manifestPath = path.join(dir, 'package.json');
    if (!existsSync(manifestPath)) return [];
    const nested = path.join(dir, 'node_modules');
    return [{ dir, manifest: JSON.parse(readFileSync(manifestPath, 'utf8')) }, ...(existsSync(nested) ? installedPackages(nested) : [])];
  });
}

function start(command, args, options) {
  let output = '';
  // Its own process group, so `interrupt` can signal the whole group the way a terminal's Ctrl+C does.
  const child = spawn(command, args, {
    ...options,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
    detached: process.platform !== 'win32',
  });
  children.add(child);
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      output += chunk;
      process.stdout.write(chunk);
    });
  }
  const exit = new Promise((resolve) => child.on('exit', (code, signal) => resolve(code ?? signal)));
  return {
    child,
    output: () => output,
    interrupt: () => (process.platform === 'win32' ? child.kill('SIGINT') : process.kill(-child.pid, 'SIGINT')),
    exited: (timeoutMs) =>
      Promise.race([
        exit,
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error(`${command} ${args.join(' ')} did not exit within ${timeoutMs} ms`)), timeoutMs).unref();
        }),
      ]),
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function fetchOk(url) {
  try {
    return (await fetch(url)).ok;
  } catch {
    return false;
  }
}

async function waitFor(condition, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await delay(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
