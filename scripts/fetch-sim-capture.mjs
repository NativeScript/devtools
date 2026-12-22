#!/usr/bin/env node
// Puts the sim-capture release pinned in sim-capture.json into out/native/sim-capture, checking
// its SHA-256. The release comes from .github/workflows/sim-capture-release.yml.
//
// NativeScript/devtools is private, so the download needs GitHub credentials, tried in order:
// - GH_TOKEN or GITHUB_TOKEN, through the GitHub API (GITHUB_API_URL, default api.github.com);
// - the gh CLI, if it is installed and logged in;
// - the GitHub API without a token, which works once the repository is public.
// NS_DEVTOOLS_SIM_CAPTURE_ARCHIVE=<file> uses a local copy of the release's sim-capture.tar.gz
// instead of downloading it. Its SHA-256 is still checked.
//
//   node scripts/fetch-sim-capture.mjs
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '..');
const ASSET = 'sim-capture.tar.gz';
const pinFile = path.join(repo, 'sim-capture.json');
const target = path.join(repo, 'out', 'native', 'sim-capture');

function fail(message) {
  console.error(`[fetch-sim-capture] ${message}`);
  process.exit(1);
}

function log(message) {
  console.log(`[fetch-sim-capture] ${message}`);
}

if (!existsSync(pinFile)) fail(`no ${pinFile}: no sim-capture release is pinned`);
const pin = JSON.parse(readFileSync(pinFile, 'utf8'));
for (const key of ['repository', 'release', 'sha256']) {
  if (typeof pin[key] !== 'string' || !pin[key]) fail(`${pinFile} has no "${key}"`);
}

async function downloadWithApi(token) {
  const api = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
  const headers = { 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'nativescript-devtools-fetch-sim-capture' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const releaseUrl = `${api}/repos/${pin.repository}/releases/tags/${encodeURIComponent(pin.release)}`;
  log(`downloading ${ASSET} from ${releaseUrl}${token ? '' : ' without a token'}`);
  const release = await fetch(releaseUrl, { headers: { ...headers, Accept: 'application/vnd.github+json' } });
  if (!release.ok) {
    const hint = token ? '' : '. Without credentials only a public repository can be read: set GH_TOKEN (or GITHUB_TOKEN), or log in to gh (`gh auth login`)';
    fail(`${releaseUrl}: HTTP ${release.status}${hint}`);
  }
  const asset = (await release.json()).assets?.find((candidate) => candidate.name === ASSET);
  if (!asset) fail(`${pin.repository} release ${pin.release} has no ${ASSET}`);
  // The asset redirects to signed storage, which must not get the GitHub token.
  let response = await fetch(asset.url, { headers: { ...headers, Accept: 'application/octet-stream' }, redirect: 'manual' });
  const location = response.headers.get('location');
  if (response.status >= 300 && response.status < 400 && location) {
    response = await fetch(new URL(location, asset.url));
  }
  if (!response.ok) fail(`${asset.url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

function downloadWithGh() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ns-sim-capture-'));
  try {
    const file = path.join(dir, ASSET);
    log(`downloading ${ASSET} with gh release download ${pin.release} --repo ${pin.repository}`);
    execFileSync('gh', ['release', 'download', pin.release, '--repo', pin.repository, '--pattern', ASSET, '--output', file], {
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    return readFileSync(file);
  } catch (error) {
    log(error.code === 'ENOENT' ? 'gh is not installed' : 'gh release download failed (see above)');
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function download() {
  const local = process.env.NS_DEVTOOLS_SIM_CAPTURE_ARCHIVE;
  if (local) {
    log(`using ${local} (NS_DEVTOOLS_SIM_CAPTURE_ARCHIVE)`);
    return readFileSync(local);
  }
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (token) return downloadWithApi(token);
  return downloadWithGh() ?? downloadWithApi(null);
}

const archive = await download();
const sha256 = createHash('sha256').update(archive).digest('hex');
if (sha256 !== pin.sha256) {
  fail(`${pin.repository} ${pin.release} ${ASSET}: SHA-256 ${sha256}, but sim-capture.json pins ${pin.sha256}`);
}

mkdirSync(path.dirname(target), { recursive: true });
// Extracted next to the target, so the final rename never crosses file systems.
const staging = mkdtempSync(path.join(path.dirname(target), '.sim-capture-'));
let extracted;
try {
  execFileSync('tar', ['-xzf', '-', '-C', staging], { input: archive });
  extracted = lstatSync(path.join(staging, 'sim-capture'), { throwIfNoEntry: false })?.isFile();
  if (extracted) {
    chmodSync(path.join(staging, 'sim-capture'), 0o755);
    rmSync(target, { force: true });
    renameSync(path.join(staging, 'sim-capture'), target);
  }
} finally {
  rmSync(staging, { recursive: true, force: true });
}
if (!extracted) fail(`${ASSET} has no sim-capture file at its root`);
log(`${pin.release} -> ${target}`);
