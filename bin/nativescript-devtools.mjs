#!/usr/bin/env node
// In a checkout this runs the TypeScript sources (Node's type stripping, Node >= 22.18). The
// published package has no src/ and runs the build in out/cli instead: Node refuses to strip types
// under node_modules.
import { existsSync } from 'node:fs';

const sources = new URL('../src/cli/main.ts', import.meta.url);
const { main } = await import(existsSync(sources) ? sources.href : '../out/cli/main.js');

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
