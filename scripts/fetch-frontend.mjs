#!/usr/bin/env node
// Puts the DevTools frontend release pinned in frontend.json into vendor/devtools-frontend,
// checking its SHA-256. Does nothing when that release is already there, or when
// vendor/devtools-frontend is a symlink to a local build (`npm run link-builds`).
//
//   node scripts/fetch-frontend.mjs [--force]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const repo = path.resolve(import.meta.dirname, '..');
const { values } = parseArgs({ options: { force: { type: 'boolean', default: false } } });
const pin = JSON.parse(readFileSync(path.join(repo, 'frontend.json'), 'utf8'));
const target = path.join(repo, 'vendor', 'devtools-frontend');

const link = lstatSync(target, { throwIfNoEntry: false });
if (link?.isSymbolicLink()) {
  console.log(`[fetch-frontend] ${target} links to a local build; leaving it`);
  process.exit(0);
}

const buildInfo = path.join(target, 'BUILD_INFO');
if (!values.force && existsSync(buildInfo) && readFileSync(buildInfo, 'utf8').split('\n').includes(`Tag: ${pin.release}`)) {
  process.exit(0);
}

function fail(message) {
  console.error(`[fetch-frontend] ${message}`);
  process.exit(1);
}

const url = `https://github.com/${pin.repository}/releases/download/${pin.release}/devtools-frontend.tar.gz`;
console.log(`[fetch-frontend] downloading ${url}`);
const response = await fetch(url);
if (!response.ok) {
  fail(`${url}: HTTP ${response.status}`);
}
const archive = Buffer.from(await response.arrayBuffer());
const sha256 = createHash('sha256').update(archive).digest('hex');
if (sha256 !== pin.sha256) {
  fail(`${url}: SHA-256 ${sha256}, but frontend.json pins ${pin.sha256}`);
}

mkdirSync(path.dirname(target), { recursive: true });
// Extracted next to the target, so the final rename never crosses file systems.
const staging = mkdtempSync(path.join(path.dirname(target), '.devtools-frontend-'));
try {
  execFileSync('tar', ['-xzf', '-', '-C', staging], { input: archive });
  rmSync(target, { recursive: true, force: true });
  renameSync(path.join(staging, 'front_end'), target);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
console.log(`[fetch-frontend] ${pin.release} -> ${target}`);
