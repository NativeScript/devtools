import { resolve } from 'node:path';
import { defineConfig } from 'vite';

// The browser-mode CLI as one ES module for Node, with `ws` left as a runtime dependency. It must
// stay two levels below the package root (out/cli/main.js), like src/cli/main.ts, because the CLI
// finds the launcher, frontend and sim-capture relative to that.
export default defineConfig({
  build: {
    ssr: resolve(import.meta.dirname, 'src/cli/main.ts'),
    outDir: resolve(import.meta.dirname, 'out/cli'),
    emptyOutDir: true,
    target: 'node20.11',
    minify: false,
  },
});
