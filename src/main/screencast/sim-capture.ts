import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { ScreencastFrameDecoder, type ScreencastFrame } from './frames.ts';
import type { ScreencastOptions, ScreencastStream } from './source.ts';

const MAX_FPS = 30;

/**
 * The helper from `npm run build:native` in a checkout, else the universal build the npm package
 * ships (scripts/build-package.mjs). Without either, simulators get no screencast.
 */
export function simCaptureBinary(appRoot: string): string | null {
  const candidates = [
    process.env.NS_DEVTOOLS_SIM_CAPTURE,
    path.join(appRoot, 'native', 'sim-capture', '.build', 'release', 'sim-capture'),
    path.join(appRoot, 'out', 'native', 'sim-capture'),
  ];
  return candidates.find((candidate): candidate is string => Boolean(candidate) && existsSync(candidate!)) ?? null;
}

/** Streams a booted simulator's framebuffer through the sim-capture helper (native/sim-capture). */
export function startSimulatorScreencast(binary: string, udid: string, options: ScreencastOptions): ScreencastStream {
  const args = ['--udid', udid, '--fps', String(MAX_FPS)];
  if (options.maxWidth) args.push('--max-width', String(Math.round(options.maxWidth)));
  if (options.maxHeight) args.push('--max-height', String(Math.round(options.maxHeight)));
  if (options.quality !== undefined) args.push('--quality', String(Math.min(Math.max(options.quality, 0), 100) / 100));

  const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const decoder = new ScreencastFrameDecoder();
  const frameListeners: ((frame: ScreencastFrame) => void)[] = [];
  const endListeners: ((reason: string) => void)[] = [];
  let stderr = '';
  let ended = false;
  const end = (reason: string) => {
    if (ended) return;
    ended = true;
    for (const listener of endListeners) listener(reason);
  };

  child.stdout.on('data', (chunk: Buffer) => {
    for (const frame of decoder.push(chunk)) for (const listener of frameListeners) listener(frame);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-2000);
  });
  child.on('error', (error) => end(error.message));
  child.on('exit', (code, signal) => end(code === 0 || signal ? 'stopped' : `sim-capture exited with ${code}: ${stderr.trim()}`));
  // Its stdin closing is the helper's signal to stop, so it never outlives the shell.
  child.stdin.on('error', () => undefined);

  return {
    onFrame: (listener) => frameListeners.push(listener),
    onEnd: (listener) => endListeners.push(listener),
    stop: () => {
      child.stdin.end();
      child.kill('SIGTERM');
    },
  };
}
