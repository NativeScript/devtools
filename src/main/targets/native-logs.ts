import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export type NativeLogLevel = 'verbose' | 'info' | 'warning' | 'error';

/** A CDP `Log.LogEntry`. */
export interface NativeLogEntry {
  source: 'other';
  level: NativeLogLevel;
  text: string;
  /** Milliseconds since the epoch. */
  timestamp: number;
}

export interface NativeLogStream {
  onEntry(listener: (entry: NativeLogEntry) => void): void;
  stop(): void;
}

export const MAX_LINE_LENGTH = 4000;
export const MAX_ENTRIES_PER_WINDOW = 200;
export const RATE_WINDOW_MS = 1000;

/** `NS_DEVTOOLS_NATIVE_LOGS=0` turns native logs off. */
export function nativeLogsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.NS_DEVTOOLS_NATIVE_LOGS?.trim().toLowerCase();
  return !(value === '0' || value === 'false' || value === 'off' || value === 'no');
}

export function truncate(text: string, max = MAX_LINE_LENGTH): string {
  return text.length > max ? `${text.slice(0, max)}… (${text.length - max} more characters)` : text;
}

/**
 * Passes at most `max` entries per window; the first entry after a window that dropped some
 * is preceded by a notice saying how many. The notice is `info` so that it doesn't count as a
 * warning in the Console.
 */
export class LogRateLimiter {
  private windowStart = -Infinity;
  private count = 0;
  private dropped = 0;
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(options: { max?: number; windowMs?: number; now?: () => number } = {}) {
    this.max = options.max ?? MAX_ENTRIES_PER_WINDOW;
    this.windowMs = options.windowMs ?? RATE_WINDOW_MS;
    this.now = options.now ?? Date.now;
  }

  admit(entry: NativeLogEntry): NativeLogEntry[] {
    const now = this.now();
    const out: NativeLogEntry[] = [];
    if (now - this.windowStart >= this.windowMs) {
      this.windowStart = now;
      this.count = 0;
      const notice = this.flush();
      if (notice) out.push(notice);
    }
    if (this.count < this.max) {
      this.count += 1;
      out.push(entry);
    } else {
      this.dropped += 1;
    }
    return out;
  }

  /** The pending "dropped" notice, if any lines were dropped since the last one. */
  flush(): NativeLogEntry | null {
    if (this.dropped === 0) return null;
    const notice: NativeLogEntry = {
      source: 'other',
      level: 'info',
      text: `${this.dropped} native log lines dropped (more than ${this.max} per ${this.windowMs} ms)`,
      timestamp: this.now(),
    };
    this.dropped = 0;
    return notice;
  }
}

/** Runs a log command and turns each stdout line into entries via `parse`, rate-limited. */
export function spawnLogStream(
  command: string,
  args: string[],
  parse: (line: string) => NativeLogEntry | null,
  label: string,
): NativeLogStream {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const listeners: ((entry: NativeLogEntry) => void)[] = [];
  const limiter = new LogRateLimiter();
  let stopped = false;
  const emit = (entry: NativeLogEntry) => {
    for (const listener of listeners) listener(entry);
  };
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (stopped) return;
    const entry = parse(line);
    if (entry) for (const admitted of limiter.admit({ ...entry, text: truncate(entry.text) })) emit(admitted);
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderr.length < 2000) stderr += chunk.toString();
  });
  child.on('error', (error) => console.log(`[logs] ${label}: ${error.message}`));
  child.on('exit', (code, signal) => {
    if (!stopped) console.log(`[logs] ${label}: log stream ended (${signal ?? code}) ${stderr.trim()}`);
  });
  return {
    onEntry: (listener) => listeners.push(listener),
    stop: () => {
      if (stopped) return;
      const notice = limiter.flush();
      if (notice) emit(notice);
      stopped = true;
      child.kill();
    },
  };
}
