import type { NativeLogEntry, NativeLogLevel } from './native-logs.ts';

const LEVELS: Record<string, NativeLogLevel> = {
  Debug: 'verbose',
  Info: 'info',
  Default: 'info',
  Error: 'error',
  Fault: 'error',
};

export type OsLogStreamLevel = 'default' | 'info' | 'debug';

/**
 * `log stream --level` for iOS native logs, from `NS_DEVTOOLS_NATIVE_LOG_LEVEL` (default `info`).
 * Debug lines show as verbose, which the Console hides by default, yet they count against the
 * rate limit and push out the lines it would show.
 */
export function osLogStreamLevel(env: NodeJS.ProcessEnv = process.env): OsLogStreamLevel {
  const value = env.NS_DEVTOOLS_NATIVE_LOG_LEVEL?.trim().toLowerCase();
  return value === 'debug' || value === 'default' ? value : 'info';
}

/**
 * The iOS runtime writes `console.*` to the default log handle (no subsystem) with a
 * `CONSOLE <LEVEL>` prefix (Console.cpp); the Console already shows those.
 */
const JS_CONSOLE = /^CONSOLE [A-Z]+( |:)/;

interface OsLogEvent {
  eventType?: string;
  messageType?: string;
  eventMessage?: string;
  subsystem?: string;
  category?: string;
  senderImagePath?: string;
  timestamp?: string;
}

/** One line of `log stream --style ndjson`. */
export function parseOsLogLine(line: string): NativeLogEntry | null {
  if (!line.startsWith('{')) return null;
  let event: OsLogEvent;
  try {
    event = JSON.parse(line) as OsLogEvent;
  } catch {
    return null;
  }
  if (event.eventType !== 'logEvent' || typeof event.eventMessage !== 'string') return null;
  if (!event.subsystem && JS_CONSOLE.test(event.eventMessage)) return null;
  const sender = event.senderImagePath?.split('/').pop();
  const origin = event.subsystem ? [event.subsystem, event.category].filter(Boolean).join(':') : sender;
  return {
    source: 'other',
    level: LEVELS[event.messageType ?? ''] ?? 'info',
    text: origin ? `[${origin}] ${event.eventMessage}` : event.eventMessage,
    timestamp: parseOsLogTimestamp(event.timestamp) ?? Date.now(),
  };
}

/** `2026-12-13 04:01:28.830520-0300` → epoch milliseconds. */
export function parseOsLogTimestamp(value: string | undefined): number | null {
  const match = value?.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))?([+-]\d{2})(\d{2})$/);
  if (!match) return null;
  const [, date, time, fraction = '0', tzHours, tzMinutes] = match;
  const ms = Date.parse(`${date}T${time}${tzHours}:${tzMinutes}`);
  return Number.isNaN(ms) ? null : ms + Math.floor(Number(`0.${fraction}`) * 1000);
}
