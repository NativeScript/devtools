#!/usr/bin/env node
// Points vendor/devtools-frontend at a local build of NativeScript/devtools-frontend instead of the
// pinned release, so `npm start` and `npm run dev` use it without env vars. Defaults to the sibling
// checkout ../ns-devtools-frontend/devtools-frontend.
import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const repo = path.resolve(import.meta.dirname, '..');
const { values } = parseArgs({
  options: {
    frontend: { type: 'string', default: path.resolve(repo, '../ns-devtools-frontend/devtools-frontend/out/Default/gen/front_end') },
  },
});

const links = [
  { name: 'devtools-frontend', target: path.resolve(values.frontend), marker: 'ns_app.html' },
];

mkdirSync(path.join(repo, 'vendor'), { recursive: true });
let failed = false;
for (const { name, target, marker } of links) {
  const link = path.join(repo, 'vendor', name);
  if (!existsSync(path.join(target, marker))) {
    console.error(`skip ${name}: ${path.join(target, marker)} not found`);
    failed = true;
    continue;
  }
  if (existsSync(link) || lstatSync(link, { throwIfNoEntry: false })) {
    if (!lstatSync(link).isSymbolicLink()) {
      console.error(`skip ${name}: ${link} exists and is not a symlink`);
      failed = true;
      continue;
    }
    rmSync(link);
  }
  symlinkSync(target, link, 'dir');
  console.log(`${link} -> ${target}`);
}
process.exitCode = failed ? 1 : 0;
