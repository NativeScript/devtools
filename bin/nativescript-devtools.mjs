#!/usr/bin/env node
// Runs the TypeScript sources directly (Node's type stripping), without Electron.
import { main } from '../src/cli/main.ts';

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
