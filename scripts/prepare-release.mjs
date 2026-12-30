#!/usr/bin/env node
// Bumps package.json and package-lock.json and adds the release's section to CHANGELOG.md, both
// from the Conventional Commits since the last v* tag (git-cliff, configured in cliff.toml).
// It commits nothing; RELEASING.md has the rest of the steps.
//
//   node scripts/prepare-release.mjs            # next version from the commits
//   node scripts/prepare-release.mjs 1.2.0      # or an explicit one (also 1.2.0-rc.1)
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const run = (cmd, args) => execFileSync(cmd, args, { cwd: repo, encoding: 'utf8' }).trim();
const cliff = (...args) => run(path.join(repo, 'node_modules', '.bin', 'git-cliff'), args);
const fail = (message) => {
  console.error(`[prepare-release] ${message}`);
  process.exit(1);
};

if (run('git', ['status', '--porcelain'])) fail('the working tree has changes; commit or stash them first');

const requested = process.argv[2]?.replace(/^v/, '');
const version = requested ?? cliff('--bumped-version').replace(/^v/, '');
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) fail(`not a version: ${version}`);
if (run('git', ['tag', '--list', `v${version}`])) fail(`v${version} is already tagged`);

const section = cliff('--unreleased', '--tag', `v${version}`, '--strip', 'header');
if (!/^### /m.test(section)) fail('no feat, fix, perf or frontend-pin commits since the last release');

const changelogPath = path.join(repo, 'CHANGELOG.md');
const changelog = readFileSync(changelogPath, 'utf8');
const firstRelease = changelog.search(/^## /m);
if (firstRelease < 0) fail('CHANGELOG.md has no release section to insert above');
writeFileSync(changelogPath, `${changelog.slice(0, firstRelease)}${section}\n\n${changelog.slice(firstRelease)}`);

run('npm', ['version', version, '--no-git-tag-version', '--ignore-scripts']);

console.log(`[prepare-release] ${version}: package.json, package-lock.json and CHANGELOG.md updated`);
console.log(section);
