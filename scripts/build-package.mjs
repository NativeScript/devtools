#!/usr/bin/env node
// Builds everything the npm package ships (package.json `files`):
// - vendor/devtools-frontend: the frontend release pinned in frontend.json, downloaded again and
//   checked against its SHA-256;
// - out/main, out/preload, out/renderer: the Electron app and the launcher UI (electron-vite);
// - out/cli: the browser-mode CLI compiled for Node (vite.cli.config.ts);
// - out/native/sim-capture: a universal (arm64 + x86_64) build of native/sim-capture, on macOS
//   only. Elsewhere it is left out and simulators get no screencast.
//
// Runs as `prepack`, so `npm pack` and `npm publish` always ship a fresh build.
//   node scripts/build-package.mjs
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '..');

function fail(message) {
  console.error(`[build-package] ${message}`);
  process.exit(1);
}

function run(command, args) {
  console.log(`[build-package] ${[command, ...args].join(' ')}`);
  execFileSync(command, args, { cwd: repo, stdio: 'inherit' });
}

const frontend = path.join(repo, 'vendor', 'devtools-frontend');
// npm pack leaves symlinks out, so a linked local build would silently ship no frontend.
if (lstatSync(frontend, { throwIfNoEntry: false })?.isSymbolicLink()) {
  fail(`${frontend} links to a local frontend build. Package from a checkout without the link, such as a fresh git worktree.`);
}
run(process.execPath, ['scripts/fetch-frontend.mjs', '--force']);
const pin = JSON.parse(readFileSync(path.join(repo, 'frontend.json'), 'utf8'));
if (!readFileSync(path.join(frontend, 'BUILD_INFO'), 'utf8').split('\n').includes(`Tag: ${pin.release}`)) {
  fail(`${frontend} is not ${pin.release}`);
}

run(process.execPath, [path.join(repo, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js'), 'build']);
run(process.execPath, [path.join(repo, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--config', 'vite.cli.config.ts']);

const nativeOut = path.join(repo, 'out', 'native');
rmSync(nativeOut, { recursive: true, force: true });
if (process.platform === 'darwin') {
  const swiftArgs = ['build', '-c', 'release', '--arch', 'arm64', '--arch', 'x86_64', '--package-path', 'native/sim-capture'];
  run('swift', swiftArgs);
  const binDir = execFileSync('swift', [...swiftArgs, '--show-bin-path'], { cwd: repo, encoding: 'utf8' }).trim();
  mkdirSync(nativeOut, { recursive: true });
  const binary = path.join(nativeOut, 'sim-capture');
  copyFileSync(path.join(binDir, 'sim-capture'), binary);
  chmodSync(binary, 0o755);
  const archs = execFileSync('lipo', ['-archs', binary], { encoding: 'utf8' }).trim();
  if (!archs.includes('arm64') || !archs.includes('x86_64')) fail(`${binary} has architectures "${archs}", expected arm64 and x86_64`);
  console.log(`[build-package] sim-capture (${archs}): ${lstatSync(binary).size} bytes`);
} else {
  console.log('[build-package] not on macOS: the package will not include sim-capture');
}
